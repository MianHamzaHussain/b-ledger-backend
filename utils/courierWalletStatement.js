import { PAGE_SIZE } from './pageSize.js';
import mongoose from 'mongoose';
import JournalEntry from '../models/JournalEntry.js';
import Order from '../models/Order.js';
import Business from '../models/Business.js';
import CourierInvoice from '../models/CourierInvoice.js';
import { accountBalance, partyBalance } from './ledger.js';
import { accountByCode, CODES } from './chartOfAccounts.js';
import { invoiceCover } from './couriers/settledBy.js';
import { netOwed, chargeOf } from './courierWallet.js';
import { JOURNAL_SOURCES, ORDER_STATUS, PAYMENT_STATUS } from './constants.js';

/**
 * The courier's wallet read parcel by parcel — which tracking numbers were paid and for how much, which were
 * charged, and what is still to come. Every figure is one the books already hold (the wallet's own entries, and each
 * parcel's recorded charge); nothing is posted here.
 *
 *   paid            delivered, the courier paid it:   + COD − charges − taxes
 *   charge          taken off the wallet:             − the charge (a return, or a delivered parcel with no cash)
 *   owed            delivered, not paid yet:          + what it will pay (blank while the fee is not known)
 *   charge-pending  charged, not yet on the wallet:   − the charge
 *
 * Two reads, so a long history never loads at once: a light SUMMARY (where the wallet stands, and how many parcels
 * each tab holds) and a PAGE of parcels for one tab, newest first.
 */

const FIELDS = [
  'orderNumber',
  'courier',
  'customerName',
  'status',
  'codAmount',
  'deliveryChargePaisa',
  'returnChargePaisa',
  'saleEntry',
  'courierSettlement',
  'deliveredAt',
  'returnedAt',
  'trackingId',
  'courierBooking.trackingNumber',
  'courierBooking.walletPaisa',
  'courierBooking.settlementDate',
  'courierBooking.walletChargeEntry',
  'courierBooking.cprNumber',
  'courierBooking.tcsPaid',
  'courierBooking.tcsStatement',
  'courierBooking.fee',
  'courierBooking.tax'
];

const NO_CASH_CHARGE = [
  { status: ORDER_STATUS.RETURNED, returnChargePaisa: { $gt: 0 } },
  { status: ORDER_STATUS.DELIVERED, codAmount: { $lte: 0 }, deliveryChargePaisa: { $gt: 0 } }
];
// The same parcels before the courier has billed their charge (a blank, not a zero — zero is "no charge").
const NO_CASH_UNBILLED = [
  { status: ORDER_STATUS.RETURNED, returnChargePaisa: null },
  { status: ORDER_STATUS.DELIVERED, codAmount: { $lte: 0 }, deliveryChargePaisa: null }
];
// A tracking number counts whether the app booked the parcel or a person typed it in.
const HAS_TRACKING = [
  { 'courierBooking.trackingNumber': { $exists: true } },
  { trackingId: { $nin: [null, ''] } }
];

const toId = value => new mongoose.Types.ObjectId(String(value));
const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const trackingOf = o => o.courierBooking?.trackingNumber ?? o.trackingId ?? null;

/** The wallet's own entries — what separates "the wallet paid it" from a parcel settled some other way. */
const walletEntries = (business, wallet) =>
  JournalEntry.find({ business, 'lines.account': wallet._id }).select('_id date').lean();

/**
 * What each kind of parcel looks like in the orders collection. `invoiceOrders` are the parcels a courier invoice settled:
 * the ones whose money went to a bank (not onto the wallet) are history here — they change no total.
 */
const kindFilters = (ids, invoiceOrders = []) => ({
  paid: { courierSettlement: { $in: ids } },
  charges: { 'courierBooking.walletChargeEntry': { $in: ids } },
  invoice: { _id: { $in: invoiceOrders }, courierSettlement: { $nin: ids } },
  owed: {
    status: ORDER_STATUS.DELIVERED,
    paymentStatus: PAYMENT_STATUS.UNPAID,
    codAmount: { $gt: 0 },
    $or: HAS_TRACKING
  },
  pending: {
    'courierBooking.walletChargeEntry': { $exists: false },
    $and: [{ $or: HAS_TRACKING }, { $or: NO_CASH_CHARGE }]
  },
  expected: {
    'courierBooking.walletChargeEntry': { $exists: false },
    $and: [{ $or: HAS_TRACKING }, { $or: NO_CASH_UNBILLED }]
  }
});

const tabFilter = (tab, f) => {
  if (tab === 'paid') return { $or: [f.paid, f.invoice] };
  if (tab === 'charges') return f.charges;
  if (tab === 'upcoming') return { $or: [f.owed, f.pending, f.expected] };
  return { $or: [f.paid, f.invoice, f.charges, f.owed, f.pending, f.expected] };
};

/** The parcels this courier's invoices settled (recorded in the app). */
const invoiceOrdersOf = (business, courierId) =>
  CourierInvoice.distinct('codOrders', { business, courier: courierId });

const median = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};

/**
 * What a charge not billed yet will probably be, per kind: the courier's own figure for the parcel when it has given one,
 * else the median of this courier's last 20 charges of that kind. Never posted — it is "about", and the real figure from
 * the receipt or statement replaces it. `null` means nothing is known (counted, never shown as Rs 0).
 */
const chargeEstimator = async (business, courierId) => {
  const recent = async match => {
    const field =
      match.status === ORDER_STATUS.RETURNED ? 'returnChargePaisa' : 'deliveryChargePaisa';
    const docs = await Order.find({ business, courier: courierId, ...match, [field]: { $gt: 0 } })
      .sort({ _id: -1 })
      .limit(20)
      .select(field)
      .lean();
    return median(docs.map(d => d[field]));
  };
  const [returned, noCash] = await Promise.all([
    recent({ status: ORDER_STATUS.RETURNED }),
    recent({ status: ORDER_STATUS.DELIVERED, codAmount: { $lte: 0 } })
  ]);
  return order => {
    const booking = order.courierBooking ?? {};
    const own =
      booking.tcsPaid?.chargePaisa ??
      (booking.fee != null ? Math.round((booking.fee + (booking.tax ?? 0)) * 100) : null);
    if (own > 0) return own;
    return (order.status === ORDER_STATUS.RETURNED ? returned : noCash) ?? null;
  };
};

/**
 * Where the courier's Khata stands beside this wallet. `parcelsPaisa` is what the Khata holds for parcels, invoices,
 * receipts and TCS payments; the rest (an opening balance, hand entries) is not tied to any parcel.
 */
const khataBlock = async (business, courierId) => {
  const [khataPaisa, receivable] = await Promise.all([
    partyBalance(business, courierId),
    accountByCode(business, CODES.COD_RECEIVABLE)
  ]);
  const tied = await JournalEntry.aggregate([
    {
      $match: {
        business: toId(business),
        'lines.party': toId(courierId),
        'source.kind': {
          $in: [
            JOURNAL_SOURCES.ORDER,
            JOURNAL_SOURCES.COURIER_INVOICE,
            JOURNAL_SOURCES.COURIER_INVOICE_MONEY,
            JOURNAL_SOURCES.COURIER_RECEIPT,
            JOURNAL_SOURCES.COURIER_PAYMENT
          ]
        }
      }
    },
    { $unwind: '$lines' },
    { $match: { 'lines.party': toId(courierId), 'lines.account': receivable._id } },
    {
      $group: {
        _id: null,
        // A line missing one side counts it as 0, as the rest of the ledger does.
        net: {
          $sum: {
            $subtract: [
              { $ifNull: ['$lines.debitPaisa', 0] },
              { $ifNull: ['$lines.creditPaisa', 0] }
            ]
          }
        }
      }
    }
  ]);
  const parcelsPaisa = tied[0]?.net ?? 0;
  return { khataPaisa, parcelsPaisa, notOnParcelsPaisa: khataPaisa - parcelsPaisa };
};

/** A parcel recorded before its amount was kept is read back from its sale entry, as the recorder did. */
const saleEntriesFor = async orders => {
  const needed = orders.filter(o => o.saleEntry && !(o.courierBooking?.walletPaisa >= 0));
  if (!needed.length) return new Map();
  const sales = await JournalEntry.find({ _id: { $in: needed.map(o => o.saleEntry) } }).lean();
  return new Map(sales.map(e => [String(e._id), e]));
};

const expectedOf = (order, biz, sales) => Math.max(0, netOwed(order, biz?.codTax, sales));

/** Where the wallet stands: what is in it, what is still to come, what will be taken, and the tabs' counts. */
export const courierWalletSummary = async (business, wallet) => {
  const base = { business, courier: wallet.courier };
  const [entries, invoiceOrders] = await Promise.all([
    walletEntries(business, wallet),
    invoiceOrdersOf(business, wallet.courier)
  ]);
  const ids = entries.map(e => e._id);
  const f = kindFilters(ids, invoiceOrders);

  const [
    owedOrders,
    pendingOrders,
    expectedOrders,
    returningOrders,
    paidCount,
    invoiceCount,
    chargesCount,
    biz,
    walletPaisa,
    awaitingReceipt,
    estimate,
    khata
  ] = await Promise.all([
    Order.find({ ...base, ...f.owed })
      .select(FIELDS.join(' '))
      .lean(),
    Order.find({ ...base, ...f.pending })
      .select('status returnChargePaisa deliveryChargePaisa')
      .lean(),
    Order.find({ ...base, ...f.expected })
      .select('status courierBooking.tcsPaid courierBooking.fee courierBooking.tax')
      .lean(),
    // Parcels on their way back (the courier says so, or a person marked it): their return charge is still to come.
    Order.find({
      ...base,
      status: ORDER_STATUS.DISPATCHED,
      $or: [{ 'courierBooking.phase': 'returning' }, { 'comingBack.at': { $exists: true } }]
    })
      .select('status courierBooking.tcsPaid courierBooking.fee courierBooking.tax')
      .lean(),
    ids.length ? Order.countDocuments({ ...base, ...f.paid }) : 0,
    invoiceOrders.length ? Order.countDocuments({ ...base, ...f.invoice }) : 0,
    ids.length ? Order.countDocuments({ ...base, ...f.charges }) : 0,
    Business.findById(business).select('codTax').lean(),
    accountBalance(business, wallet._id),
    // PostEx says it paid these, but its receipt has not been added — the wallet page asks for it.
    Order.countDocuments({
      ...base,
      paymentStatus: PAYMENT_STATUS.UNPAID,
      'courierBooking.postexPaidOn': { $exists: true },
      'courierBooking.cprNumber': { $exists: false }
    }),
    chargeEstimator(business, wallet.courier),
    khataBlock(business, wallet.courier)
  ]);

  const sales = await saleEntriesFor(owedOrders);
  let owedPaisa = 0;
  let feeUnknown = 0;
  let feeUnknownPaisa = 0;
  for (const o of owedOrders) {
    // Without a known fee the figure would be overstated, so it is left out of "will get" and counted instead.
    if (o.deliveryChargePaisa == null) {
      feeUnknown += 1;
      feeUnknownPaisa += expectedOf(o, biz, sales);
    } else owedPaisa += expectedOf(o, biz, sales);
  }
  const pendingChargesPaisa = pendingOrders.reduce((sum, o) => sum + (chargeOf(o) ?? 0), 0);

  // Charges the courier has not billed yet: a figure only when one is known, never Rs 0.
  let expectedChargesPaisa = 0;
  let expectedUnknownCount = 0;
  for (const o of expectedOrders) {
    const about = estimate(o);
    if (about == null) expectedUnknownCount += 1;
    else expectedChargesPaisa += about;
  }
  let returningAboutPaisa = 0;
  for (const o of returningOrders)
    returningAboutPaisa += estimate({ ...o, status: ORDER_STATUS.RETURNED }) ?? 0;

  const counts = {
    paid: paidCount + invoiceCount,
    charges: chargesCount,
    upcoming: owedOrders.length + pendingOrders.length + expectedOrders.length
  };
  return {
    walletPaisa,
    owedPaisa,
    pendingChargesPaisa,
    expectedChargesPaisa,
    expectedChargesCount: expectedOrders.length - expectedUnknownCount,
    expectedUnknownCount,
    willGetPaisa: walletPaisa + owedPaisa - pendingChargesPaisa - expectedChargesPaisa,
    // True while any of it rests on an estimate or on a fee not known yet.
    willGetIsAbout: expectedChargesPaisa > 0 || expectedUnknownCount > 0 || feeUnknown > 0,
    returning: { count: returningOrders.length, aboutPaisa: returningAboutPaisa },
    feeUnknown,
    feeUnknownPaisa,
    awaitingReceipt,
    khata,
    counts: { ...counts, all: counts.paid + counts.charges + counts.upcoming }
  };
};

/** When a parcel was last settled, charged, returned or delivered — what "newest first" sorts on. */
const SORT_AT = {
  $ifNull: [
    '$courierBooking.codSettledAt',
    {
      $ifNull: [
        '$courierBooking.walletChargedAt',
        { $ifNull: ['$returnedAt', { $ifNull: ['$deliveredAt', '$createdAt'] }] }
      ]
    }
  ]
};

/**
 * One page of parcels for a tab, newest first. `search` matches the order number, the tracking number or the
 * customer's name. Returns `{ total, rows }`; amounts are paisa.
 */
export const courierWalletParcels = async (
  business,
  wallet,
  { tab = 'all', search = '', page = 1, limit = PAGE_SIZE } = {}
) => {
  const [entries, invoiceOrders] = await Promise.all([
    walletEntries(business, wallet),
    invoiceOrdersOf(business, wallet.courier)
  ]);
  const ids = entries.map(e => e._id);
  const dateOf = new Map(entries.map(e => [String(e._id), e.date]));
  const invoiceSet = new Set(invoiceOrders.map(String));
  const f = kindFilters(ids, invoiceOrders);

  const term = String(search).trim();
  const rx = term ? new RegExp(escapeRegex(term), 'i') : null;
  const match = {
    business: toId(business),
    courier: wallet.courier,
    $and: [
      tabFilter(tab, f),
      ...(rx
        ? [
            {
              $or: [
                { orderNumber: rx },
                { customerName: rx },
                { 'courierBooking.trackingNumber': rx },
                { trackingId: rx }
              ]
            }
          ]
        : [])
    ]
  };

  const [total, docs, biz, estimate] = await Promise.all([
    Order.countDocuments(match),
    Order.aggregate([
      { $match: match },
      { $addFields: { sortAt: SORT_AT } },
      { $sort: { sortAt: -1, _id: -1 } },
      { $skip: (page - 1) * limit },
      { $limit: limit },
      { $project: Object.fromEntries(FIELDS.map(name => [name, 1])) }
    ]),
    Business.findById(business).select('codTax').lean(),
    chargeEstimator(business, wallet.courier)
  ]);

  const sales = await saleEntriesFor(docs);
  // Which invoice paid a parcel that is history here, and where its money went.
  const cover = await invoiceCover({
    business,
    courier: { _id: wallet.courier },
    orders: docs.filter(o => invoiceSet.has(String(o._id)))
  });
  const rows = docs.map(o => {
    const isPaid = dateOf.has(String(o.courierSettlement));
    const chargeEntry = String(o.courierBooking?.walletChargeEntry);
    const isCharge = dateOf.has(chargeEntry);
    const isNoCash =
      o.status === ORDER_STATUS.RETURNED ||
      (o.status === ORDER_STATUS.DELIVERED && !(Number(o.codAmount) > 0));
    const invoice = !isPaid && invoiceSet.has(String(o._id)) ? (cover.of(o._id).cod ?? null) : null;
    const kind = isPaid
      ? 'paid'
      : isCharge
        ? 'charge'
        : invoice
          ? 'paid-invoice'
          : isNoCash
            ? (chargeOf(o) ?? 0) > 0
              ? 'charge-pending'
              : 'charge-expected'
            : 'owed';

    let amountPaisa;
    let about = false;
    if (kind === 'paid') amountPaisa = o.courierBooking?.walletPaisa ?? expectedOf(o, biz, sales);
    else if (kind === 'paid-invoice') amountPaisa = expectedOf(o, biz, sales);
    else if (kind === 'owed') {
      amountPaisa = o.deliveryChargePaisa == null ? null : expectedOf(o, biz, sales);
    } else if (kind === 'charge-expected') {
      // A figure only when one is known; it is "about" and never posted.
      const guess = estimate(o);
      amountPaisa = guess == null ? null : -guess;
      about = guess != null;
    } else amountPaisa = -(chargeOf(o) ?? 0);

    const date =
      kind === 'paid'
        ? dateOf.get(String(o.courierSettlement))
        : kind === 'charge'
          ? dateOf.get(chargeEntry)
          : kind === 'paid-invoice'
            ? (invoice?.date ?? o.deliveredAt)
            : kind === 'charge-pending' || kind === 'charge-expected'
              ? (o.returnedAt ?? o.deliveredAt)
              : o.deliveredAt;
    return {
      order: o._id,
      orderNumber: o.orderNumber,
      tracking: trackingOf(o),
      // The PostEx receipt that paid or charged this parcel, if one did.
      receipt:
        o.courierBooking?.cprNumber ??
        o.courierBooking?.tcsStatement?.cod ??
        o.courierBooking?.tcsStatement?.charge ??
        null,
      // Recorded from TCS's own figures and not yet finished by a statement.
      fromTcs:
        Boolean(o.courierBooking?.tcsPaid?.cod || o.courierBooking?.tcsPaid?.charge) &&
        !o.courierBooking?.tcsStatement?.cod &&
        !o.courierBooking?.tcsStatement?.charge,
      customerName: o.customerName,
      kind,
      about,
      // The courier invoice that recorded it, and where that money went (history rows only).
      invoice: invoice ? { number: invoice.number, into: invoice.into } : null,
      reason: kind.startsWith('charge')
        ? o.status === ORDER_STATUS.RETURNED
          ? 'returned'
          : 'no-cash'
        : undefined,
      date: date ?? null,
      settledOn: o.courierBooking?.settlementDate ?? null,
      codPaisa: Math.round((Number(o.codAmount) || 0) * 100),
      amountPaisa
    };
  });
  return { total, rows };
};

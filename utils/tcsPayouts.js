import Business from '../models/Business.js';
import CourierPayment from '../models/CourierPayment.js';
import JournalEntry from '../models/JournalEntry.js';
import Order from '../models/Order.js';
import Party from '../models/Party.js';
import { accountByCode, ensureChart, CODES } from './chartOfAccounts.js';
import { adapterFor } from './couriers/index.js';
import { openDateFor, postEntry } from './ledger.js';
import { courierWalletFor } from './moneyAccounts.js';
import { notify } from './notify.js';
import { toPaisa, fromPaisa } from './money.js';
import { pakistanDay } from './pakistanDay.js';
import {
  bookedChargeOf,
  chargePartPosting,
  codPartPosting,
  restoreUpdate,
  snapshot
} from './tcsStatements.js';
import {
  JOURNAL_SOURCES,
  NOTIFICATION_TYPES,
  ORDER_STATUS,
  PARTY_TYPES,
  PAYMENT_STATUS
} from './constants.js';
import logger from './logger.js';

/**
 * TCS's own payment figures, recorded by themselves — the "auto-paid" way (Round 25).
 *
 * TCS's Payment/status answers, per parcel, whether it billed the parcel, whether it paid the COD out, the gross COD, the
 * three withholdings it kept and the delivery + OSA + sales tax it charged. Those are TCS's own figures (checked against its
 * statement: the charge can be up to about Rs 1 under it), so when a business turns this on they go into TCS's wallet straight
 * away, parcel by parcel, with the same lines the statement uses (`codPartPosting` / `chargePartPosting`). The statement is
 * still the final word: it tops up whatever differs, to the paisa (utils/tcsStatements.js).
 *
 * One journal entry per TCS payout day, so the cash book reads like TCS's payouts. Nothing here ever changes an order's status.
 */
const PER_RUN = 40;
const RECHECK_MS = 3 * 60 * 60 * 1000;
const CLAIM_MS = 10 * 60 * 1000;
// TCS's API remembers a parcel for about this long; older ones are the statement's job.
const REACH_DAYS = 35;
const DELIVERED_ONCE = [ORDER_STATUS.DELIVERED, ORDER_STATUS.EXCHANGED, ORDER_STATUS.REFUNDED];
// A charge set by one of these was already paid in cash or on a paper — never moved onto the wallet again.
const SETTLED_BY = new Set([
  JOURNAL_SOURCES.COURIER_INVOICE,
  JOURNAL_SOURCES.COURIER_RECEIPT,
  JOURNAL_SOURCES.COURIER_PAYMENT
]);

/** Tests replace this to fail half-way and prove nothing is left behind. */
export const tcsPayoutDeps = { afterEntries: async () => {} };

const ago = (now, ms) => new Date(now.getTime() - ms);

const needsCod = order =>
  DELIVERED_ONCE.includes(order.status) &&
  order.paymentStatus === PAYMENT_STATUS.UNPAID &&
  !order.courierSettlement &&
  !order.courierBooking?.tcsStatement?.cod &&
  !order.courierBooking?.tcsPaid?.cod &&
  toPaisa(order.codAmount) > 0;

const needsCharge = order =>
  (DELIVERED_ONCE.includes(order.status) || order.status === ORDER_STATUS.RETURNED) &&
  !order.courierBooking?.walletChargeEntry &&
  !order.courierBooking?.tcsStatement?.charge &&
  !order.courierBooking?.tcsPaid?.charge;

/** The parcels worth asking TCS about: delivered or returned lately, with something still to come. */
const candidatesFor = async (party, now) =>
  Order.find({
    business: party.business,
    courier: party._id,
    'courierBooking.trackingNumber': { $exists: true },
    $and: [
      {
        $or: [
          {
            status: { $in: DELIVERED_ONCE },
            paymentStatus: PAYMENT_STATUS.UNPAID,
            codAmount: { $gt: 0 },
            'courierBooking.tcsStatement.cod': null,
            'courierBooking.tcsPaid.cod': null,
            courierSettlement: null
          },
          {
            status: { $in: [...DELIVERED_ONCE, ORDER_STATUS.RETURNED] },
            'courierBooking.walletChargeEntry': null,
            'courierBooking.tcsStatement.charge': null,
            'courierBooking.tcsPaid.charge': null
          }
        ]
      },
      {
        $or: [
          { deliveredAt: { $gte: ago(now, REACH_DAYS * 86400000) } },
          { returnedAt: { $gte: ago(now, REACH_DAYS * 86400000) } }
        ]
      },
      {
        $or: [
          { 'courierBooking.tcsCheckedAt': null },
          { 'courierBooking.tcsCheckedAt': { $lt: ago(now, RECHECK_MS) } }
        ]
      },
      {
        $or: [
          { 'courierBooking.tcsPayingAt': null },
          { 'courierBooking.tcsPayingAt': { $lt: ago(now, CLAIM_MS) } }
        ]
      }
    ]
  })
    .select('_id courierBooking.trackingNumber')
    .sort({ 'courierBooking.tcsCheckedAt': 1, deliveredAt: 1 })
    .limit(PER_RUN)
    .lean();

/** What one parcel becomes, given TCS's answer — up to a COD part and a charge part. Reads only. */
const planParcel = ({ order, answer, ctx }) => {
  const items = [];
  const returned = order.status === ORDER_STATUS.RETURNED;
  const tracking = order.courierBooking.trackingNumber;
  const when = answer.paid && answer.paymentDate ? new Date(answer.paymentDate) : null;

  let chargeItem = null;
  if (needsCharge(order) && answer.billed && answer.chargePaisa > 0) {
    const field = returned ? 'returnChargeEntry' : 'deliveryChargeEntry';
    const had = returned ? order.returnChargePaisa : order.deliveryChargePaisa;
    const setBy = had != null ? ctx.entryKinds.get(String(order[field])) : null;
    const saleBooked = String(order[field] ?? '') === String(order.saleEntry ?? '');
    if (!(had != null && !saleBooked && setBy && SETTLED_BY.has(setBy))) {
      const posting = chargePartPosting({
        order,
        tracking,
        chargePaisa: answer.chargePaisa,
        returned,
        accounts: ctx.accounts,
        walletId: ctx.wallet._id,
        courierId: ctx.party._id
      });
      if (posting) {
        chargeItem = {
          order,
          part: 'charge',
          when,
          lines: posting.lines,
          walletChange: posting.walletChange,
          previous: snapshot(order),
          update: entryId => ({
            $set: {
              'courierBooking.walletChargeEntry': entryId,
              'courierBooking.walletChargedAt': ctx.now,
              'courierBooking.tcsPaid.charge': true,
              'courierBooking.tcsPaid.chargePaisa': answer.chargePaisa,
              ...(when ? { 'courierBooking.tcsPaid.at': when } : {}),
              [posting.field.paisa]: answer.chargePaisa,
              ...(posting.kind === 'charge' ? { [posting.field.entry]: entryId } : {})
            }
          })
        };
      }
    }
  }

  if (needsCod(order) && answer.paid) {
    const orderPaisa = toPaisa(order.codAmount);
    if (answer.amountPaidPaisa !== orderPaisa) {
      return {
        mismatch: { tcsPaisa: answer.amountPaidPaisa, orderPaisa },
        items: chargeItem ? [chargeItem] : []
      };
    }
    const bookedCharge = bookedChargeOf(order, ctx.entryMap, ctx.accounts.DC);
    const money = codPartPosting({
      order,
      tracking,
      codPaisa: answer.amountPaidPaisa,
      gstWhPaisa: answer.gstWhPaisa,
      itWhPaisa: answer.itWhPaisa,
      extraWhPaisa: answer.extraWhPaisa,
      // Without a charge part of its own the cod part must not count on one.
      chargePaisa: chargeItem || bookedCharge === 0 ? answer.chargePaisa : 0,
      codTax: ctx.codTax,
      entryMap: ctx.entryMap,
      accounts: ctx.accounts,
      walletId: ctx.wallet._id,
      courierId: ctx.party._id,
      taxChoice: ctx.taxChoice
    });
    items.push({
      order,
      part: 'cod',
      when,
      lines: money.lines,
      walletChange: money.walletPaisa,
      previous: snapshot(order),
      update: entryId => ({
        $set: {
          paymentStatus: PAYMENT_STATUS.PAID,
          courierSettlement: entryId,
          'courierBooking.walletPaisa': money.walletPaisa,
          'courierBooking.settlementDate': when ?? ctx.now,
          'courierBooking.codSettledAt': ctx.now,
          'courierBooking.tcsPaid.cod': true,
          ...(when ? { 'courierBooking.tcsPaid.at': when } : {})
        },
        $unset: { 'courierBooking.tcsMismatch': 1 }
      })
    });
  }
  if (chargeItem) items.push(chargeItem);
  return { items };
};

const putBack = async (item, extra = {}) => {
  const restore = restoreUpdate(item.previous, item.part);
  await Order.updateOne(
    { _id: item.order },
    {
      $set: restore.$set,
      $unset: {
        ...restore.$unset,
        [`courierBooking.tcsPaid.${item.part}`]: 1,
        ...(item.part === 'charge' ? { 'courierBooking.tcsPaid.chargePaisa': 1 } : {}),
        ...extra
      }
    },
    { timestamps: false }
  );
};

const dayWords = date =>
  date.toLocaleDateString('en-PK', { day: 'numeric', month: 'short', timeZone: 'Asia/Karachi' });

/** One TCS courier: ask about the parcels that have something to come, then post what TCS says. */
const recordForCourier = async (party, now) => {
  const { api } = await adapterFor(party._id);
  const tally = { asked: 0, parcels: 0, paidPaisa: 0, entries: 0 };
  const candidates = await candidatesFor(party, now);
  const answers = new Map();
  for (const c of candidates) {
    try {
      // One at a time: TCS is asked per parcel, and a burst would trip its limits.
      // eslint-disable-next-line no-await-in-loop
      answers.set(String(c._id), await api.paymentStatus(c.courierBooking.trackingNumber));
      tally.asked += 1;
    } catch (err) {
      logger.warn(
        { tracking: c.courierBooking.trackingNumber, err: err.message },
        'tcs payment status not read'
      );
    }
  }
  await Order.updateMany(
    { _id: { $in: [...answers.keys()] } },
    { $set: { 'courierBooking.tcsCheckedAt': now } },
    { timestamps: false }
  );

  // Only parcels TCS has something to say about go on: billed (a charge) or paid (the COD).
  const worth = [...answers.entries()].filter(([, a]) => a.billed).map(([id]) => id);
  if (!worth.length) return tally;

  // Claim each parcel so two passes (or a statement being added) never post one twice.
  const claimIds = [];
  for (const id of worth) {
    // eslint-disable-next-line no-await-in-loop
    const r = await Order.updateOne(
      {
        _id: id,
        $or: [
          { 'courierBooking.tcsPayingAt': { $exists: false } },
          { 'courierBooking.tcsPayingAt': { $lt: ago(now, CLAIM_MS) } }
        ]
      },
      { $set: { 'courierBooking.tcsPayingAt': now } },
      { timestamps: false }
    );
    if (r.modifiedCount === 1) claimIds.push(id);
  }
  if (!claimIds.length) return tally;

  const posted = [];
  const entries = [];
  try {
    const orders = await Order.find({ _id: { $in: claimIds } });
    await ensureChart(party.business);
    const [biz, wallet, R, DC, RC, SALES_TAX, WHT_ASSET, WHT_COST] = await Promise.all([
      Business.findById(party.business).select('codTax').lean(),
      courierWalletFor(party.business, party, party.integration.recordPaymentsBy),
      accountByCode(party.business, CODES.COD_RECEIVABLE),
      accountByCode(party.business, CODES.DELIVERY_CHARGES),
      accountByCode(party.business, CODES.RETURN_CHARGES),
      accountByCode(party.business, CODES.SALES_TAX),
      accountByCode(party.business, CODES.WHT_RECEIVABLE),
      accountByCode(party.business, CODES.WITHHOLDING_TAX)
    ]);
    const codTax = biz?.codTax || {};
    const entryIds = [
      ...new Set(
        orders
          .flatMap(o => [
            o.saleEntry,
            o.courierSettlement,
            o.deliveryChargeEntry,
            o.returnChargeEntry
          ])
          .filter(Boolean)
          .map(String)
      )
    ];
    const found = entryIds.length ? await JournalEntry.find({ _id: { $in: entryIds } }).lean() : [];
    const ctx = {
      now,
      party,
      wallet,
      codTax,
      entryMap: new Map(found.map(e => [String(e._id), e])),
      entryKinds: new Map(found.map(e => [String(e._id), e.source?.kind])),
      accounts: {
        R,
        DC,
        RC,
        SALES_TAX,
        WHT_ASSET,
        WHT_COST,
        taxAccount: codTax.registered ? WHT_ASSET : WHT_COST
      },
      taxChoice: party.integration.extraTaxChoice ?? 'owed'
    };

    const items = [];
    const mismatches = [];
    for (const order of orders) {
      const answer = answers.get(String(order._id));
      const plan = planParcel({ order, answer, ctx });
      items.push(...plan.items);
      if (plan.mismatch) mismatches.push({ order, ...plan.mismatch });
    }

    // One entry per TCS payout day (a charge not yet paid goes with today).
    const groups = new Map();
    for (const item of items) {
      const key = item.when ? pakistanDay(item.when) : 'open';
      groups.set(key, [...(groups.get(key) ?? []), item]);
    }
    for (const [, group] of groups) {
      const when = group[0].when;
      const { date, movedFrom } = await openDateFor(party.business, when ?? now);
      const label = when ? dayWords(when) : 'billed, not paid yet';
      const parcels = new Set(group.map(i => String(i.order._id))).size;
      // eslint-disable-next-line no-await-in-loop
      const entry = await postEntry({
        business: party.business,
        date,
        memo: `TCS payment ${label} — ${parcels} parcel${parcels === 1 ? '' : 's'}${movedFrom ? ` — paid ${pakistanDay(movedFrom)}, books locked through ${pakistanDay(new Date(date.getTime() - 1))}` : ''}`,
        source: { kind: JOURNAL_SOURCES.COURIER_PAYMENT, ref: String(party._id) },
        lines: group.flatMap(i => i.lines),
        userId: party.integration.recordPaymentsBy
      });
      entries.push({ entry, group, when });
    }
    await tcsPayoutDeps.afterEntries();

    for (const { entry, group, when } of entries) {
      // eslint-disable-next-line no-await-in-loop
      await CourierPayment.create({
        business: party.business,
        courier: party._id,
        entry: entry._id,
        paymentDate: when ?? undefined,
        parcels: group.map(i => ({ order: i.order._id, part: i.part, previous: i.previous }))
      });
      // eslint-disable-next-line no-await-in-loop
      await Promise.all(
        group.map(async i => {
          await Order.updateOne({ _id: i.order._id }, i.update(entry._id), { timestamps: false });
          posted.push(i);
        })
      );
      tally.entries += 1;
    }
    tally.parcels = new Set(items.map(i => String(i.order._id))).size;
    tally.paidPaisa = items.filter(i => i.part === 'cod').reduce((s, i) => s + i.walletChange, 0);

    for (const m of mismatches) {
      const same = m.order.courierBooking?.tcsMismatch?.tcsPaisa === m.tcsPaisa;
      // eslint-disable-next-line no-await-in-loop
      await Order.updateOne(
        { _id: m.order._id },
        {
          $set: {
            'courierBooking.tcsMismatch': {
              at: now,
              tcsPaisa: m.tcsPaisa,
              orderPaisa: m.orderPaisa
            }
          }
        },
        { timestamps: false }
      );
      if (!same) {
        // eslint-disable-next-line no-await-in-loop
        await notify({
          business: party.business,
          type: NOTIFICATION_TYPES.COURIER_PAID,
          title: `TCS paid #${m.order.orderNumber} Rs ${fromPaisa(m.tcsPaisa)} — the order says Rs ${fromPaisa(m.orderPaisa)}`,
          body: 'Nothing was recorded for this parcel. Fix the order or check it with TCS.',
          link: `/orders/${m.order._id}`
        });
      }
    }

    if (tally.parcels) {
      await notify({
        business: party.business,
        type: NOTIFICATION_TYPES.COURIER_PAID,
        title: `TCS paid ${tally.parcels} parcel${tally.parcels === 1 ? '' : 's'} — Rs ${fromPaisa(tally.paidPaisa).toLocaleString('en-PK')} is in ${wallet.name}`,
        body: "From TCS's own figures. The statement, when you add it, makes them final.",
        link: `/finance/courier-wallet?account=${wallet._id}`
      });
    }
  } catch (err) {
    // Nothing else has seen these entries yet: take them away and put every parcel back as it was.
    await Promise.all(posted.map(i => putBack(i)));
    for (const { entry } of entries) {
      // eslint-disable-next-line no-await-in-loop
      await CourierPayment.deleteOne({ entry: entry._id });
      // eslint-disable-next-line no-await-in-loop
      await JournalEntry.deleteOne({ _id: entry._id });
    }
    // Ask again on the next pass rather than waiting three hours.
    await Order.updateMany(
      { _id: { $in: claimIds } },
      { $unset: { 'courierBooking.tcsCheckedAt': 1 } },
      { timestamps: false }
    );
    throw err;
  } finally {
    await Order.updateMany(
      { _id: { $in: claimIds } },
      { $unset: { 'courierBooking.tcsPayingAt': 1 } },
      { timestamps: false }
    );
  }
  return tally;
};

/** Every TCS courier with recording switched on. One courier's failure never stops the others. */
export const recordTcsPayouts = async ({ now = new Date() } = {}) => {
  const parties = await Party.find({
    type: PARTY_TYPES.COURIER,
    'integration.provider': 'tcs',
    'integration.isEnabled': true,
    'integration.recordPayments': true,
    'integration.needsReconnect': { $ne: true },
    'integration.recordPaymentsBy': { $exists: true }
  });
  const tally = { couriers: parties.length, asked: 0, parcels: 0, entries: 0, errors: 0 };
  for (const party of parties) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const t = await recordForCourier(party, now);
      tally.asked += t.asked;
      tally.parcels += t.parcels;
      tally.entries += t.entries;
    } catch (err) {
      tally.errors += 1;
      logger.error({ courier: String(party._id), err }, 'tcs payments not recorded');
    }
  }
  return tally;
};

/**
 * Called when an entry made from TCS's payment figures is reversed in Books: every parcel it touched goes back to exactly
 * what it was, and is asked about again on the next pass.
 */
export const undoTcsPayment = async entryId => {
  const doc = await CourierPayment.findOne({ entry: entryId });
  if (!doc) return false;
  await Promise.all(
    doc.parcels.map(p =>
      putBack(
        { order: p.order, part: p.part, previous: p.previous },
        { 'courierBooking.tcsCheckedAt': 1, 'courierBooking.tcsMismatch': 1 }
      )
    )
  );
  await CourierPayment.deleteOne({ _id: doc._id });
  return true;
};

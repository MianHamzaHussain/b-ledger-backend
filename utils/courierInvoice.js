import { PAGE_SIZE } from './pageSize.js';
import Order from '../models/Order.js';
import Business from '../models/Business.js';
import CourierInvoice from '../models/CourierInvoice.js';
import ErrorResponse from './errorResponse.js';
import { accountByCode, ensureChart, CODES } from './chartOfAccounts.js';
import { postEntry, reverseEntry } from './ledger.js';
import Account from '../models/Account.js';
import JournalEntry from '../models/JournalEntry.js';
import { courierWalletFor, resolveMoney } from './moneyAccounts.js';
import { parseBusinessDate } from './pakistanDay.js';
import { fromPaisa, toPaisa } from './money.js';
import { computeRemittance, orderLabel } from './orderPosting.js';
import { JOURNAL_SOURCES, ORDER_STATUS, PAYMENT_STATUS } from './constants.js';

/**
 * The courier's invoice — how COD and courier charges are actually settled.
 *
 * A courier bills per parcel (by tracking id) and pays weekly, and it may pay a
 * parcel's COD on one invoice and bill its charge on another (TCS deducts
 * charges one week, pays the COD the next). So each parcel has two things to
 * settle, independently:
 *
 *   • its COD      — a delivered order's cash, owed until an invoice pays it
 *   • its charges  — the delivery fee and/or the return (or exchange pickup) fee,
 *                    unknown until an invoice bills them
 *
 * A charge is OPEN while its amount on the order is unset; one entered at the
 * outcome, or by an earlier invoice, is already billed. Delivery booked the
 * sale with the COD owed net of FBR taxes (known rates) and no fee, so here:
 *
 *   Dr Money account (what arrived)         ┐
 *   Dr Delivery / Return charges (billed)   ├ Cr COD-receivable [courier]
 *                                           ┘   (received + charges)
 *
 * Whatever the courier paid short of (or over) the ticked items simply stays on
 * its balance, as with any courier payment.
 */

const formatRupees = paisa =>
  `Rs ${fromPaisa(paisa).toLocaleString('en-PK', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

const ITEM_FIELDS =
  'orderNumber trackingId customerName city status paymentStatus codAmount deliveryChargePaisa returnChargePaisa deliveredAt returnedAt exchangedAt createdAt';

/** COD owed on a delivered order, and its parts (paisa). */
const codParts = (order, codTax) => {
  const { whtPaisa, salesTaxPaisa, bankPaisa } = computeRemittance(
    toPaisa(order.codAmount),
    0,
    codTax
  );
  return { codPaisa: toPaisa(order.codAmount), whtPaisa, salesTaxPaisa, netPaisa: bankPaisa };
};

// An exchanged or refunded parcel was still delivered and its COD collected —
// the courier owes it until an invoice pays it.
const DELIVERED_ONCE = [ORDER_STATUS.DELIVERED, ORDER_STATUS.EXCHANGED, ORDER_STATUS.REFUNDED];
const isCodOpen = o =>
  DELIVERED_ONCE.includes(o.status) &&
  o.paymentStatus === PAYMENT_STATUS.UNPAID &&
  (o.codAmount || 0) > 0;
const isDeliveryChargeOpen = o =>
  DELIVERED_ONCE.includes(o.status) && o.deliveryChargePaisa == null;
const isReturnChargeOpen = o =>
  [ORDER_STATUS.RETURNED, ORDER_STATUS.EXCHANGED, ORDER_STATUS.REFUNDED].includes(o.status) &&
  o.returnChargePaisa == null;

/**
 * Everything still open with a courier, oldest first: each parcel with its COD
 * (if unpaid) and which of its charges are still to be billed.
 */
export const openCourierItems = async (business, courierId) => {
  const [orders, biz] = await Promise.all([
    Order.find({
      business,
      courier: courierId,
      status: {
        $in: [
          ORDER_STATUS.DELIVERED,
          ORDER_STATUS.RETURNED,
          ORDER_STATUS.EXCHANGED,
          ORDER_STATUS.REFUNDED
        ]
      }
    })
      .select(ITEM_FIELDS)
      .sort({ createdAt: -1, _id: -1 })
      .lean(),
    Business.findById(business).select('codTax').lean()
  ]);

  return orders
    .map(o => ({
      order: o._id,
      orderNumber: o.orderNumber,
      trackingId: o.trackingId,
      customerName: o.customerName,
      city: o.city,
      status: o.status,
      date: o.deliveredAt || o.returnedAt || o.exchangedAt || o.createdAt,
      cod: isCodOpen(o) ? codParts(o, biz?.codTax || {}) : null,
      deliveryChargeOpen: isDeliveryChargeOpen(o),
      returnChargeOpen: isReturnChargeOpen(o)
    }))
    .filter(i => i.cod || i.deliveryChargeOpen || i.returnChargeOpen);
};

/**
 * Record one courier invoice: the CODs it paid, the charges it billed, and what
 * actually arrived. Returns the entry and the expected-vs-received figures.
 */
export const recordCourierInvoice = async ({
  courier,
  invoiceNumber,
  invoiceDate,
  money,
  receivedPaisa,
  codOrderIds = [],
  charges = [],
  memo,
  userId
}) => {
  const business = courier.business;
  const number = invoiceNumber ? String(invoiceNumber).trim() : '';
  if (
    number &&
    (await CourierInvoice.exists({ business, courier: courier._id, invoiceNumber: number }))
  ) {
    throw new ErrorResponse(`Invoice ${number} from ${courier.name} is already recorded`, 400);
  }
  // How the entry reads — by number when there is one.
  const title = number ? `Invoice ${number}` : 'Courier invoice';
  if (codOrderIds.length === 0 && charges.length === 0) {
    throw new ErrorResponse('Tick the parcels this invoice covers', 400);
  }

  // Each order and charge once, and only what is still open with THIS courier.
  const uniqueCod = [...new Set(codOrderIds.map(String))];
  const chargeKeys = new Set(charges.map(c => `${c.order}:${c.kind}`));
  if (uniqueCod.length !== codOrderIds.length || chargeKeys.size !== charges.length) {
    throw new ErrorResponse('A parcel is listed twice', 400);
  }
  const ids = [...new Set([...uniqueCod, ...charges.map(c => String(c.order))])];
  const orders = await Order.find({ _id: { $in: ids }, business, courier: courier._id });
  const byId = new Map(orders.map(o => [String(o._id), o]));

  const codOrders = uniqueCod.map(id => {
    const o = byId.get(id);
    if (!o || !isCodOpen(o)) {
      throw new ErrorResponse(
        `Order ${o?.orderNumber ?? ''} has no unpaid COD with this courier`,
        400
      );
    }
    return o;
  });
  const chargeRows = charges.map(c => {
    const o = byId.get(String(c.order));
    const open = o && (c.kind === 'delivery' ? isDeliveryChargeOpen(o) : isReturnChargeOpen(o));
    if (!open) {
      throw new ErrorResponse(
        `Order ${o?.orderNumber ?? ''} has no open ${c.kind} charge with this courier`,
        400
      );
    }
    return { order: o, kind: c.kind, amountPaisa: toPaisa(c.amount) };
  });

  await ensureChart(business);
  const biz = await Business.findById(business).select('codTax').lean();
  const codNetPaisa = codOrders.reduce((s, o) => s + codParts(o, biz?.codTax || {}).netPaisa, 0);
  const chargesPaisa = chargeRows.reduce((s, c) => s + c.amountPaisa, 0);
  const expectedPaisa = codNetPaisa - chargesPaisa;
  // A COD must never be marked paid with no money behind it: that leaves the courier's Khata counting what is already
  // paid and the wallet short. (A week where only charges were billed may legitimately bring nothing.)
  if (codOrders.length && expectedPaisa > 0 && receivedPaisa <= 0) {
    throw new ErrorResponse(
      `This invoice pays ${formatRupees(expectedPaisa)} for ${codOrders.length} parcel${codOrders.length === 1 ? '' : 's'}. Enter what ${courier.name} paid out.`,
      400
    );
  }

  const acc = code => accountByCode(business, code);
  const lines = [];
  if (receivedPaisa > 0) lines.push({ account: money.account, debitPaisa: receivedPaisa });
  for (const c of chargeRows) {
    if (c.amountPaisa <= 0) continue;
    const isDelivery = c.kind === 'delivery';
    lines.push({
      account: (await acc(isDelivery ? CODES.DELIVERY_CHARGES : CODES.RETURN_CHARGES))._id,
      label: `${isDelivery ? 'Delivery charge' : 'Return charge'} · ${orderLabel(c.order)}`,
      debitPaisa: c.amountPaisa
    });
  }
  const creditPaisa = receivedPaisa + chargesPaisa;
  let entry = null;
  if (creditPaisa > 0) {
    lines.push({
      account: (await acc(CODES.COD_RECEIVABLE))._id,
      party: courier._id,
      label: title,
      creditPaisa
    });
    entry = await postEntry({
      business,
      date: invoiceDate,
      memo: memo || `${title} — ${courier.name}`,
      source: { kind: JOURNAL_SOURCES.COURIER_INVOICE, ref: String(courier._id) },
      lines,
      userId
    });
  }

  let invoice;
  try {
    invoice = await CourierInvoice.create({
      business,
      courier: courier._id,
      invoiceNumber: number || undefined,
      invoiceDate,
      entry: entry?._id,
      receivedPaisa,
      expectedPaisa,
      codOrders: codOrders.map(o => o._id),
      charges: chargeRows.map(c => ({
        order: c.order._id,
        kind: c.kind,
        amountPaisa: c.amountPaisa
      })),
      createdBy: userId
    });
  } catch (err) {
    // Someone recorded the same invoice a moment ago — undo ours.
    if (entry) await reverseEntry(entry._id, { userId, memo: `Duplicate of ${title}` });
    if (err?.code === 11000) {
      throw new ErrorResponse(`Invoice ${number} from ${courier.name} is already recorded`, 400);
    }
    throw err;
  }

  // The parcels it settled.
  if (codOrders.length) {
    await Order.updateMany(
      { _id: { $in: codOrders.map(o => o._id) }, paymentStatus: PAYMENT_STATUS.UNPAID },
      { $set: { paymentStatus: PAYMENT_STATUS.PAID, courierSettlement: entry?._id } }
    );
  }
  for (const c of chargeRows) {
    const set =
      c.kind === 'delivery'
        ? { deliveryChargePaisa: c.amountPaisa, deliveryChargeEntry: entry?._id }
        : { returnChargePaisa: c.amountPaisa, returnChargeEntry: entry?._id };
    await Order.updateOne({ _id: c.order._id }, { $set: set });
  }

  return {
    invoice,
    entry,
    expectedPaisa,
    receivedPaisa,
    differencePaisa: receivedPaisa - expectedPaisa,
    codCount: codOrders.length,
    chargeCount: chargeRows.length
  };
};

/**
 * Undo an invoice's effect on its parcels — called when its entry is reversed:
 * its CODs read as unpaid again, its charges as open, and its number is free to
 * be entered again correctly.
 */
export const undoCourierInvoice = async entryId => {
  // A parcel the courier wallet recorded as paid also kept what it put into the wallet and the settlement day;
  // reopened, it must not still look settled.
  await Order.updateMany(
    { courierSettlement: entryId },
    {
      $set: { paymentStatus: PAYMENT_STATUS.UNPAID },
      $unset: {
        courierSettlement: '',
        'courierBooking.walletPaisa': '',
        'courierBooking.settlementDate': '',
        'courierBooking.codSettledAt': ''
      }
    }
  );
  // A charge moved onto the wallet and then undone is open to be moved again, not still "charged".
  await Order.updateMany(
    { 'courierBooking.walletChargeEntry': entryId },
    { $unset: { 'courierBooking.walletChargeEntry': '', 'courierBooking.walletChargedAt': '' } }
  );
  await Order.updateMany(
    { deliveryChargeEntry: entryId },
    { $unset: { deliveryChargePaisa: '', deliveryChargeEntry: '' } }
  );
  await Order.updateMany(
    { returnChargeEntry: entryId },
    { $unset: { returnChargePaisa: '', returnChargeEntry: '' } }
  );
  await CourierInvoice.deleteOne({ entry: entryId });
};

/**
 * Where a courier invoice's money goes: always the courier's OWN wallet (money a courier has paid out is in its wallet
 * until Move money takes it to the bank — the same for every courier, connected or not). Another account is refused, so
 * no screen and no hand-made request can send courier money anywhere else.
 */
export const invoiceMoneyAccount = async (courier, account, userId) => {
  const wallet = await courierWalletFor(courier.business, courier, userId);
  if (account && String(account) !== String(wallet._id)) {
    throw new ErrorResponse(
      `Courier money goes into ${wallet.name} first. Use Move money when it reaches your bank.`,
      400
    );
  }
  return { account: wallet._id, name: wallet.name };
};

/** What a courier invoice settled, and what still has not been accounted for — the list on the courier's Khata page. */
export const listCourierInvoices = async ({ courier, page = 1, limit = PAGE_SIZE }) => {
  const filter = { business: courier.business, courier: courier._id };
  const [total, docs] = await Promise.all([
    CourierInvoice.countDocuments(filter),
    CourierInvoice.find(filter)
      .sort({ invoiceDate: -1, createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean()
  ]);
  const entryIds = docs
    .flatMap(d => [d.entry, ...(d.moneyEntries ?? []).map(m => m.entry)])
    .filter(Boolean);
  const entries = entryIds.length
    ? await JournalEntry.find({ _id: { $in: entryIds } })
        .select('lines.account lines.debitPaisa')
        .lean()
    : [];
  const entryById = new Map(entries.map(e => [String(e._id), e]));
  const accountIds = new Set();
  const moneyLinesOf = d => {
    const ids = [];
    for (const id of [d.entry, ...(d.moneyEntries ?? []).map(m => m.entry)]) {
      for (const l of entryById.get(String(id))?.lines ?? []) {
        if (l.debitPaisa > 0) ids.push(String(l.account));
      }
    }
    return ids;
  };
  for (const d of docs) for (const id of moneyLinesOf(d)) accountIds.add(id);
  const accounts = accountIds.size
    ? await Account.find({ _id: { $in: [...accountIds] }, moneyKind: { $exists: true } })
        .select('name')
        .lean()
    : [];
  const nameOf = new Map(accounts.map(a => [String(a._id), a.name]));

  const rows = docs.map(d => {
    const where = [
      ...new Set(
        moneyLinesOf(d)
          .map(id => nameOf.get(id))
          .filter(Boolean)
      )
    ];
    const hasCod = (d.codOrders ?? []).length > 0;
    return {
      _id: d._id,
      invoiceNumber: d.invoiceNumber ?? null,
      invoiceDate: d.invoiceDate ?? d.createdAt,
      codCount: (d.codOrders ?? []).length,
      chargeCount: (d.charges ?? []).length,
      expected: fromPaisa(d.expectedPaisa ?? 0),
      received: fromPaisa(d.receivedPaisa ?? 0),
      // Where it arrived (account names), or nowhere yet.
      accounts: where,
      // COD parcels were marked paid but NO money was recorded for them (an old invoice).
      moneyMissing: hasCod && (d.expectedPaisa ?? 0) > 0 && (d.receivedPaisa ?? 0) <= 0,
      // Less arrived than the invoice says (more than Rs 1): a short payment, or money still to record.
      short: hasCod && (d.expectedPaisa ?? 0) - (d.receivedPaisa ?? 0) > 100,
      missing: fromPaisa(Math.max(0, (d.expectedPaisa ?? 0) - (d.receivedPaisa ?? 0)))
    };
  });
  return { total, rows };
};

/**
 * "Money arrived for this invoice": record money that reached the business for an invoice that never said where it went.
 * Dr the account / Cr COD receivable [courier], dated a Pakistan day. Once only — `clientRef` makes a repeated tap answer
 * with the first record — and added to the invoice's received figure in one conditional write.
 */
export const recordInvoiceMoney = async ({
  courier,
  invoiceId,
  amountPaisa,
  account,
  date,
  clientRef,
  allowOver = false,
  userId,
  user
}) => {
  const business = courier.business;
  const invoice = await CourierInvoice.findOne({ _id: invoiceId, business, courier: courier._id });
  if (!invoice) throw new ErrorResponse('That invoice is not one of this courier’s', 404);

  const earlier = invoice.moneyEntries.find(m => m.clientRef && m.clientRef === clientRef);
  if (earlier)
    return { invoice, entry: await JournalEntry.findById(earlier.entry), repeated: true };

  if (!(amountPaisa > 0)) throw new ErrorResponse('Enter how much arrived', 400);
  const afterPaisa = invoice.receivedPaisa + amountPaisa;
  if (afterPaisa > invoice.expectedPaisa + 100 && !allowOver) {
    throw new ErrorResponse(
      `That is more than the invoice says (${formatRupees(invoice.expectedPaisa)}). Check the amount, or confirm it is right.`,
      400
    );
  }

  // The courier's own wallet is allowed here; any other courier's is not.
  const wallet = await courierWalletFor(business, courier, userId);
  const money = await resolveMoney(business, { account }, user, { allowCourierHeld: true });
  const held = await Account.findOne({ _id: money.account, heldByCourier: true })
    .select('_id')
    .lean();
  if (held && String(held._id) !== String(wallet._id)) {
    throw new ErrorResponse('That is another courier’s wallet', 400);
  }

  await ensureChart(business);
  const title = invoice.invoiceNumber ? `Invoice ${invoice.invoiceNumber}` : 'Courier invoice';
  const entry = await postEntry({
    business,
    date: date ? parseBusinessDate(date) : new Date(),
    memo: `Money for ${title} — ${courier.name}`,
    source: { kind: JOURNAL_SOURCES.COURIER_INVOICE_MONEY, ref: String(invoice._id) },
    lines: [
      { account: money.account, debitPaisa: amountPaisa },
      {
        account: (await accountByCode(business, CODES.COD_RECEIVABLE))._id,
        party: courier._id,
        label: title,
        creditPaisa: amountPaisa
      }
    ],
    userId
  });

  // One conditional write: only if nobody else added money meanwhile, and this tap has not already been recorded.
  const updated = await CourierInvoice.findOneAndUpdate(
    {
      _id: invoice._id,
      receivedPaisa: invoice.receivedPaisa,
      ...(clientRef ? { 'moneyEntries.clientRef': { $ne: clientRef } } : {})
    },
    {
      $inc: { receivedPaisa: amountPaisa },
      $push: {
        moneyEntries: {
          entry: entry._id,
          amountPaisa,
          account: money.account,
          ...(clientRef ? { clientRef } : {})
        }
      }
    },
    { returnDocument: 'after' }
  );
  if (!updated) {
    await reverseEntry(entry._id, {
      userId,
      memo: 'Money for the invoice was added twice — undone'
    });
    throw new ErrorResponse(
      'This invoice changed while you were adding the money. Try again.',
      409
    );
  }

  // Parcels an old invoice marked paid with no entry behind them now point at this one — only where nothing did.
  await Order.updateMany(
    { _id: { $in: invoice.codOrders }, courierSettlement: null },
    { $set: { courierSettlement: entry._id } }
  );
  return { invoice: updated, entry, repeated: false };
};

/**
 * Called when a "money arrived" entry is reversed: the money leaves the invoice's received figure. The parcels stay Paid —
 * the invoice said so — but no longer point at the entry, so the invoice shows its money as missing again.
 */
export const undoCourierInvoiceMoney = async entryId => {
  const invoice = await CourierInvoice.findOne({ 'moneyEntries.entry': entryId });
  if (!invoice) return;
  const row = invoice.moneyEntries.find(m => String(m.entry) === String(entryId));
  await CourierInvoice.updateOne(
    { _id: invoice._id },
    { $inc: { receivedPaisa: -row.amountPaisa }, $pull: { moneyEntries: { entry: entryId } } }
  );
  await Order.updateMany({ courierSettlement: entryId }, { $unset: { courierSettlement: '' } });
};

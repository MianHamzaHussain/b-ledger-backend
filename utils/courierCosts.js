import Business from '../models/Business.js';
import CourierReceipt from '../models/CourierReceipt.js';
import JournalEntry from '../models/JournalEntry.js';
import Order from '../models/Order.js';
import ErrorResponse from './errorResponse.js';
import { accountByCode, ensureChart, CODES } from './chartOfAccounts.js';
import { postEntry, reverseEntry } from './ledger.js';
import { computeRemittance, orderLabel } from './orderPosting.js';
import { fromPaisa, toPaisa } from './money.js';
import { logActivity } from './orderActivity.js';
import { EXCHANGE_COST_RULE, JOURNAL_SOURCES, ORDER_STATUS } from './constants.js';

/**
 * What the courier charges for a customer's parcels — so a refund or an exchange can recover it instead of the
 * business absorbing it. One parcel costs its delivery charge (shipping + GST) plus the COD tax on that parcel's
 * COD. The tax is on the COD ONLY: an advance paid to us directly carries no courier tax, which is exactly what
 * PostEx deducts. The best figure wins: PostEx's own receipt, then a courier invoice, then the status check's
 * figure, then an estimate. Only the first two are FINAL — a payout waits for them (utils/courierCosts settle).
 */

/** Whole-rupee COD that, after the tax on itself, still covers `basePaisa`. 0 when nothing is to be covered. */
export const grossUpCod = (basePaisa, taxPercent) => {
  if (!(basePaisa > 0)) return 0;
  const rate = Math.max(0, Number(taxPercent) || 0) / 100;
  const covers = codPaisa => codPaisa - Math.round(codPaisa * rate) >= basePaisa;
  let cod = Math.ceil(basePaisa / (1 - Math.min(rate, 0.99)) / 100) * 100;
  // The estimate above can be a rupee out because tax is rounded to the paisa: settle on the smallest that covers.
  while (cod > 100 && covers(cod - 100)) cod -= 100;
  while (!covers(cod)) cod += 100;
  return cod;
};

/** The business's COD tax as one percentage (2 % withholding + 2 % sales tax = the "4 %"). */
export const taxPercentOf = codTax =>
  (Number(codTax?.whtPercent) || 0) + (Number(codTax?.salesTaxPercent) || 0);

/** One parcel's cost, from the best figure available. */
export const parcelCost = (
  order,
  { codTax, receiptRow, fromInvoice, estimateDeliveryPaisa = 0 }
) => {
  if (receiptRow) {
    return {
      deliveryPaisa: receiptRow.shippingPaisa + receiptRow.gstPaisa,
      taxPaisa: receiptRow.deductionPaisa,
      source: 'receipt',
      isFinal: true
    };
  }
  const known = order.deliveryChargePaisa;
  const deliveryPaisa = known ?? estimateDeliveryPaisa;
  const { whtPaisa, salesTaxPaisa } = computeRemittance(toPaisa(order.codAmount), 0, codTax || {});
  const taxPaisa = whtPaisa + salesTaxPaisa;
  if (known == null) return { deliveryPaisa, taxPaisa, source: 'estimate', isFinal: false };
  return {
    deliveryPaisa,
    taxPaisa,
    source: fromInvoice ? 'invoice' : 'tracking',
    isFinal: Boolean(fromInvoice)
  };
};

const INVOICE_KINDS = new Set([JOURNAL_SOURCES.COURIER_INVOICE, JOURNAL_SOURCES.COURIER_RECEIPT]);

/** PostEx's receipt rows for these orders (by order) and for these tracking numbers (a reversal parcel). */
const loadReceiptRows = async (business, orderIds, trackings) => {
  const docs = await CourierReceipt.find({
    business,
    // PostEx's own figures only: a TCS statement's rows are not shipping and GST.
    provider: { $ne: 'tcs' },
    $or: [
      { 'rows.order': { $in: orderIds } },
      ...(trackings.length ? [{ 'rows.tracking': { $in: trackings } }] : [])
    ]
  })
    .select('rows')
    .lean();
  const byOrder = new Map();
  const byTracking = new Map();
  for (const doc of docs) {
    for (const row of doc.rows) {
      if (row.outcome !== 'applied') continue;
      if (row.order) byOrder.set(String(row.order), row);
      byTracking.set(row.tracking, row);
    }
  }
  return { byOrder, byTracking };
};

/** Which of these orders had their charge or settlement come from a courier invoice (or PostEx receipt). */
const invoiceBacked = async orders => {
  const ids = orders.flatMap(o => [o.deliveryChargeEntry, o.courierSettlement]).filter(Boolean);
  if (!ids.length) return new Set();
  const entries = await JournalEntry.find({ _id: { $in: ids } })
    .select('source')
    .lean();
  const fromInvoice = new Set(
    entries.filter(e => INVOICE_KINDS.has(e.source?.kind)).map(e => String(e._id))
  );
  return new Set(
    orders
      .filter(
        o =>
          fromInvoice.has(String(o.deliveryChargeEntry)) ||
          fromInvoice.has(String(o.courierSettlement))
      )
      .map(o => String(o._id))
  );
};

const lineOf = (label, amountPaisa, cost, parcel) => ({
  label,
  amountPaisa,
  source: cost.source,
  isFinal: cost.isFinal,
  parcel
});

/**
 * Every courier cost to recover for this order, as plain lines.
 *   a refunded order   → its own parcel (+ the return pickup when WE booked it on our courier)
 *   a replacement      → its own parcel and the swap's reversal if PostEx billed one (one made before
 *                        2026-11-26, with no `exchangeCostRule`, also the original's parcel — the old rule)
 * Anything else has none. Lines with a zero amount are left out.
 */
export const costsFor = async (order, { asRefund = false, pickupBy } = {}) => {
  const business = await Business.findById(order.business).select('codTax').lean();
  const codTax = business?.codTax || {};
  // `asRefund` prices a delivered order that is about to be refunded (the quote), before it is marked refunded.
  const isRefund = asRefund || order.status === ORDER_STATUS.REFUNDED;
  const original = order.exchangeOf ? await Order.findById(order.exchangeOf).lean() : null;
  if (!isRefund && !original) return { lines: [], totalPaisa: 0, isFinal: true, waitingFor: [] };

  const parcels = isRefund ? [order] : [original, order];
  const reversalTracking = (isRefund ? order : original).reversalTrackingId;
  const rows = await loadReceiptRows(
    order.business,
    parcels.map(o => o._id),
    reversalTracking ? [reversalTracking] : []
  );
  const invoiced = await invoiceBacked(parcels);

  const costOf = (parcel, estimateDeliveryPaisa) =>
    parcelCost(parcel, {
      codTax,
      receiptRow: rows.byOrder.get(String(parcel._id)),
      fromInvoice: invoiced.has(String(parcel._id)),
      estimateDeliveryPaisa
    });
  const lines = [];
  const add = (label, amountPaisa, cost, parcel) => {
    if (amountPaisa > 0 || !cost.isFinal) lines.push(lineOf(label, amountPaisa, cost, parcel));
  };
  const parcelLines = (parcel, estimate) => {
    const cost = costOf(parcel, estimate);
    const name = `#${parcel.orderNumber}`;
    add(`Delivery charge — parcel ${name}`, cost.deliveryPaisa, cost, name);
    add(
      `${taxPercentOf(codTax)} % tax on COD — parcel ${name}`,
      cost.taxPaisa,
      { ...cost, isFinal: cost.isFinal },
      name
    );
    return cost;
  };

  // A replacement made under the new rule pays only its own parcel: the original's is not a line, it only gives the
  // estimate for the replacement's delivery charge. One made before keeps the old rule (both parcels).
  const originalCharged = isRefund || order.exchangeCostRule !== EXCHANGE_COST_RULE.NEW_PARCEL;
  const first = originalCharged ? parcelLines(parcels[0], 0) : costOf(parcels[0], 0);

  if (isRefund) {
    // Only a pickup we booked on our own courier costs us; the customer's own courier is theirs.
    if ((pickupBy ?? order.returnShipping?.by) === 'us') {
      const row = reversalTracking ? rows.byTracking.get(reversalTracking) : null;
      const cost = row
        ? { deliveryPaisa: row.shippingPaisa + row.gstPaisa, source: 'receipt', isFinal: true }
        : order.returnChargePaisa != null && order.returnChargePaisa > 0
          ? {
              deliveryPaisa: order.returnChargePaisa,
              source: order.returnChargeEntry ? 'invoice' : 'tracking',
              isFinal: Boolean(order.returnChargeEntry)
            }
          : { deliveryPaisa: first.deliveryPaisa, source: 'estimate', isFinal: false };
      add('Return pickup', cost.deliveryPaisa, cost, 'return');
    }
  } else {
    // A swap's reversal is only a cost when PostEx actually billed it on a receipt.
    const row = reversalTracking ? rows.byTracking.get(reversalTracking) : null;
    if (row && String(row.order) !== String(original._id)) {
      add(
        'Return pickup',
        row.shippingPaisa + row.gstPaisa,
        { source: 'receipt', isFinal: true },
        'return'
      );
    }
    // The replacement. A cancelled one never went out, so it costs nothing; a returned one costs its return
    // charge; otherwise, until it has its own charge, it is estimated at the original's and only final once
    // it is delivered and billed.
    const name = `#${order.orderNumber}`;
    if (order.status === ORDER_STATUS.RETURNED) {
      const row = rows.byOrder.get(String(order._id));
      const cost = row
        ? { deliveryPaisa: row.shippingPaisa + row.gstPaisa, source: 'receipt', isFinal: true }
        : {
            deliveryPaisa: order.returnChargePaisa ?? 0,
            source: order.returnChargeEntry
              ? 'invoice'
              : order.returnChargePaisa != null
                ? 'tracking'
                : 'estimate',
            isFinal: Boolean(order.returnChargeEntry)
          };
      add(`Return charge — parcel ${name}`, cost.deliveryPaisa, cost, name);
    } else if (order.status !== ORDER_STATUS.CANCELLED) {
      const own = costOf(order, first.deliveryPaisa);
      const delivered = [
        ORDER_STATUS.DELIVERED,
        ORDER_STATUS.REFUNDED,
        ORDER_STATUS.EXCHANGED
      ].includes(order.status);
      const cost = { ...own, isFinal: own.isFinal && delivered };
      add(`Delivery charge — parcel ${name}`, cost.deliveryPaisa, cost, name);
      add(`${taxPercentOf(codTax)} % tax on COD — parcel ${name}`, cost.taxPaisa, cost, name);
    }
  }

  // The parcel lines were added once for parcels[0]; for an exchange the loop above added the original and now the
  // replacement — nothing more to do for a refund.
  const totalPaisa = lines.reduce((sum, l) => sum + l.amountPaisa, 0);
  const waitingFor = [...new Set(lines.filter(l => !l.isFinal).map(l => l.parcel))];
  return { lines, totalPaisa, isFinal: waitingFor.length === 0, waitingFor };
};

/** Only a refunded order or a replacement has courier costs to take off what is paid back. */
export const needsCostSettlement = order =>
  order.status === ORDER_STATUS.REFUNDED || Boolean(order.exchangeOf);

const isAdmin = user => Boolean(user?.role?.fullAccess);

/**
 * Take the courier's costs off what the customer is owed, once, before any payout. A cost is only taken when PostEx
 * (or a courier invoice) has billed it; until then the payout waits. An admin may pay early on the estimate, or waive
 * the deductions, each with a reason. Posts ONE entry (Dr Advances from customers / Cr Charges kept from refunds) and
 * leaves a `kept` row per cost on the order, so what the customer is told adds up to what was booked.
 */
export const settleCourierCosts = async (
  order,
  { userId, user, early = false, waive = false, reason }
) => {
  if (!needsCostSettlement(order) || order.courierCosts?.settledAt) return order;
  const why = String(reason ?? '').trim();

  if (waive) {
    if (!isAdmin(user)) throw new ErrorResponse('Only an admin can waive the deductions', 403);
    if (!why) throw new ErrorResponse('Say why the deductions are waived', 400);
    order.courierCosts = { settledAt: new Date(), waived: true, reason: why, lines: [] };
    order.updatedBy = userId;
    await order.save();
    return order;
  }

  const costs = await costsFor(order);
  if (!costs.isFinal) {
    if (!early) {
      throw new ErrorResponse(
        `PostEx has not billed ${costs.waitingFor.join(', ')} yet — add its receipt first, or ask an admin to pay early`,
        400
      );
    }
    if (!isAdmin(user)) {
      throw new ErrorResponse('Only an admin can pay before PostEx has billed', 403);
    }
    if (!why) throw new ErrorResponse('Say why this is paid before PostEx has billed', 400);
  }

  const lines = costs.lines.filter(l => l.amountPaisa > 0);
  const totalPaisa = lines.reduce((sum, l) => sum + l.amountPaisa, 0);
  if (totalPaisa > order.refundDuePaisa) {
    throw new ErrorResponse(
      'The courier costs are more than what is due back — they belong on the replacement instead',
      400
    );
  }

  let entry = null;
  if (totalPaisa > 0) {
    await ensureChart(order.business);
    const label = `${orderLabel(order)} · ${order.customerName}`;
    entry = await postEntry({
      business: order.business,
      memo: `Courier costs kept back — ${label}`,
      source: { kind: JOURNAL_SOURCES.ORDER, ref: String(order._id) },
      lines: [
        {
          account: (await accountByCode(order.business, CODES.CUSTOMER_ADVANCES))._id,
          label,
          debitPaisa: totalPaisa
        },
        {
          account: (await accountByCode(order.business, CODES.CHARGES_KEPT))._id,
          label,
          creditPaisa: totalPaisa
        }
      ],
      userId
    });
    for (const line of lines) {
      order.customerMoney.push({
        kind: 'kept',
        amountPaisa: line.amountPaisa,
        accountName: line.label,
        date: new Date(),
        entry: entry._id,
        by: userId
      });
    }
  }
  order.courierCosts = {
    settledAt: new Date(),
    early: !costs.isFinal,
    reason: costs.isFinal ? undefined : why,
    lines: lines.map(({ label, amountPaisa, source }) => ({ label, amountPaisa, source }))
  };
  order.updatedBy = userId;
  // Saving re-derives what is due back, so the payout that follows is checked against the net.
  await order.save();
  return order;
};

/**
 * An exchange's money at the moment the replacement is made. The customer pays the price difference PLUS the
 * REPLACEMENT parcel's courier cost — the extra the exchange causes. The original parcel's delivery charge and COD tax
 * are the normal cost of that sale (a sale with no exchange bears them too), so they are not charged again
 * (EXCHANGE_COST_RULE.NEW_PARCEL, agreed with the owner 2026-11-26):
 *
 *   diff = replacement total − the credit carried from the original      (negative: the customer is owed money)
 *   F    = the replacement's delivery charge (estimated as the original's, until PostEx bills it)
 *   base = diff + F
 *
 * base ≤ 0   the customer is owed money back; nothing is kept now. The costs come off the payout (settleCourierCosts),
 *            once PostEx has billed the replacement.
 * base > 0   the customer owes it.
 *   return-first → on the replacement's COD, grossed up so that after the tax on the COD itself it still covers
 *                  base, in whole rupees. What is kept back from the credit is COD − diff (every cost + rounding).
 *   swap at the door → no COD (the rider collects nothing): the customer pays `base` directly, and what is kept
 *                  back is F (the replacement has no COD, so no tax on it).
 * The replacement's parcel is only an estimate until PostEx bills it; the business absorbs any small gap.
 */
/**
 * The delivery charge was AGREED with the customer (Rs 300, 500…): they pay exactly that on top of the price difference,
 * whatever the courier will really cost. Return first, it is on the replacement's COD (rounded up to the rupee, the number
 * written on the parcel); a swap carries no COD, so they pay it in advance. What the courier is expected to cost
 * (`costPaisa`: the delivery charge, plus the tax on the COD) is covered first — the rest is the shop's extra income, and
 * a charge below the cost is the shop's to bear (nothing is booked for that now; the real charge reaches profit when
 * PostEx bills it). Settled at once: nothing waits for PostEx, and a cheaper replacement is owed back immediately.
 */
const agreedKeep = ({ estimatePaisa, diffPaisa, percent, isSwap, agreedPaisa }) => {
  const basePaisa = diffPaisa + agreedPaisa;
  const owes = basePaisa > 0;
  const codPaisa = isSwap || !owes ? 0 : Math.ceil(basePaisa / 100) * 100;
  // A swap customer, or one who is owed money, pays exactly the agreed charge; a COD is rounded up to the rupee.
  const keepPaisa = isSwap || !owes ? agreedPaisa : codPaisa - diffPaisa;
  const costPaisa = estimatePaisa + (isSwap ? 0 : Math.round((codPaisa * percent) / 100));
  const recoveredPaisa = Math.min(keepPaisa, costPaisa);
  const extraPaisa = keepPaisa - recoveredPaisa;
  const lines = [
    {
      label: 'Delivery charge agreed with the customer',
      amountPaisa: recoveredPaisa,
      source: 'agreed'
    },
    { label: 'Extra delivery charge', amountPaisa: extraPaisa, source: 'agreed', income: true }
  ].filter(l => l.amountPaisa > 0);
  return {
    owes,
    agreed: true,
    basePaisa,
    codPaisa,
    keepPaisa,
    diffPaisa,
    fixedPaisa: estimatePaisa,
    costPaisa,
    recoveredPaisa,
    extraPaisa,
    shopPaysPaisa: Math.max(0, costPaisa - keepPaisa),
    owedBackPaisa: Math.max(0, -basePaisa),
    lines
  };
};

export const exchangeKeep = async (
  original,
  { newTotalPaisa, creditPaisa, isSwap = false, freeCourier = false, agreedPaisa = 0 }
) => {
  const business = await Business.findById(original.business).select('codTax').lean();
  const codTax = business?.codTax || {};
  const rows = await loadReceiptRows(original.business, [original._id], []);
  const invoiced = await invoiceBacked([original]);
  const orig = parcelCost(original, {
    codTax,
    receiptRow: rows.byOrder.get(String(original._id)),
    fromInvoice: invoiced.has(String(original._id))
  });
  // The original parcel only gives the estimate for the replacement's delivery charge — it is not charged again.
  const estimatePaisa = orig.deliveryPaisa;
  const diffPaisa = newTotalPaisa - creditPaisa;
  if (agreedPaisa > 0 && !freeCourier) {
    return agreedKeep({
      estimatePaisa,
      diffPaisa,
      percent: taxPercentOf(codTax),
      isSwap,
      agreedPaisa
    });
  }
  // The shop paid for the courier ('free delivery'): the customer owes the price difference and nothing more.
  const fixedPaisa = freeCourier ? 0 : estimatePaisa;
  const basePaisa = diffPaisa + fixedPaisa;
  if (basePaisa <= 0) {
    return { owes: false, basePaisa, codPaisa: 0, keepPaisa: 0, lines: [], diffPaisa, fixedPaisa };
  }

  const percent = taxPercentOf(codTax);
  // Free: the COD is the difference itself — the shop takes the courier's 4 % on it too, so nothing is grossed up.
  const codPaisa = isSwap ? 0 : freeCourier ? basePaisa : grossUpCod(basePaisa, percent);
  const replacementTaxPaisa = isSwap || freeCourier ? 0 : Math.round((codPaisa * percent) / 100);
  const keepPaisa = isSwap ? fixedPaisa : codPaisa - diffPaisa;
  const lines = freeCourier
    ? []
    : [
        {
          label: 'Delivery charge — replacement parcel',
          amountPaisa: estimatePaisa,
          source: 'estimate'
        },
        {
          label: `${percent} % tax on COD — replacement parcel`,
          amountPaisa: replacementTaxPaisa,
          source: 'estimate'
        }
      ];
  // Whole-rupee rounding of the COD: a few paisa more than the costs, still the customer's to pay.
  const roundingPaisa = keepPaisa - lines.reduce((sum, l) => sum + l.amountPaisa, 0);
  if (roundingPaisa > 0)
    lines.push({ label: 'Rounding to the rupee', amountPaisa: roundingPaisa, source: 'estimate' });
  return {
    owes: true,
    basePaisa,
    codPaisa,
    keepPaisa,
    diffPaisa,
    fixedPaisa,
    lines: lines.filter(l => l.amountPaisa > 0)
  };
};

/**
 * Keep an exchange's costs back from the credit on the replacement, at once, so its COD (or what the customer pays
 * directly) carries them. Fixed at the estimate: the business absorbs any later gap (nothing is re-posted).
 */
export const applyExchangeKeep = async (replacement, keep, userId) => {
  if (!(keep.keepPaisa > 0)) return replacement;
  await ensureChart(replacement.business);
  const label = `${orderLabel(replacement)} · ${replacement.customerName}`;
  // What an agreed charge brings in beyond the courier's cost is delivery income, not "charges kept".
  const extraPaisa = keep.lines.filter(l => l.income).reduce((sum, l) => sum + l.amountPaisa, 0);
  const keptPaisa = keep.keepPaisa - extraPaisa;
  const entry = await postEntry({
    business: replacement.business,
    memo: keep.agreed
      ? `Exchange — delivery charge agreed with the customer — ${label}`
      : `Exchange — courier costs kept back — ${label}`,
    source: { kind: JOURNAL_SOURCES.ORDER, ref: String(replacement._id) },
    lines: [
      {
        account: (await accountByCode(replacement.business, CODES.CUSTOMER_ADVANCES))._id,
        label,
        debitPaisa: keep.keepPaisa
      },
      ...(keptPaisa > 0
        ? [
            {
              account: (await accountByCode(replacement.business, CODES.CHARGES_KEPT))._id,
              label,
              creditPaisa: keptPaisa
            }
          ]
        : []),
      ...(extraPaisa > 0
        ? [
            {
              account: (await accountByCode(replacement.business, CODES.DELIVERY_INCOME))._id,
              label,
              creditPaisa: extraPaisa
            }
          ]
        : [])
    ],
    userId
  });
  for (const line of keep.lines) {
    replacement.customerMoney.push({
      kind: 'kept',
      amountPaisa: line.amountPaisa,
      accountName: line.label,
      date: new Date(),
      entry: entry._id,
      by: userId
    });
  }
  replacement.courierCosts = {
    settledAt: new Date(),
    early: !keep.agreed,
    exchange: true,
    reason: keep.agreed
      ? 'Exchange — delivery charge agreed with the customer'
      : 'Exchange — the costs ride on this order',
    lines: keep.lines.map(({ label: text, amountPaisa, source }) => ({
      label: text,
      amountPaisa,
      source
    }))
  };
  // Saving re-derives the COD: the credit is now smaller by the costs, so the customer's COD is bigger.
  await replacement.save();
  return replacement;
};

/** The `kept` row a swap's leftover credit is saved as — also how the quote finds it. */
export const LEFTOVER_KEPT_LABEL = 'Leftover credit kept by the shop';

/**
 * A swap whose old order left more than the new one costs, where the shop keeps that leftover (it was the first parcel's
 * delivery charge, not the customer's money): Dr Advances / Cr Delivery charged to customers, and a `kept` row so the order's
 * held money is the new total exactly and nothing is owed back. Being a `kept` row, `undoExchangeCosts` releases it
 * together with the delivery charge when the replacement is cancelled or sent back.
 */
export const keepLeftoverCredit = async (replacement, { leftoverPaisa, fromNumber, userId }) => {
  if (!(leftoverPaisa > 0)) return replacement;
  await ensureChart(replacement.business);
  const label = `${orderLabel(replacement)} · ${replacement.customerName}`;
  const entry = await postEntry({
    business: replacement.business,
    memo: `Exchange — leftover credit kept by the shop (from #${fromNumber}) — ${label}`,
    source: { kind: JOURNAL_SOURCES.ORDER, ref: String(replacement._id) },
    lines: [
      {
        account: (await accountByCode(replacement.business, CODES.CUSTOMER_ADVANCES))._id,
        label,
        debitPaisa: leftoverPaisa
      },
      {
        account: (await accountByCode(replacement.business, CODES.DELIVERY_INCOME))._id,
        label,
        creditPaisa: leftoverPaisa
      }
    ],
    userId
  });
  replacement.customerMoney.push({
    kind: 'kept',
    amountPaisa: leftoverPaisa,
    accountName: LEFTOVER_KEPT_LABEL,
    date: new Date(),
    entry: entry._id,
    by: userId
  });
  logActivity(
    replacement,
    { id: userId },
    {
      kind: 'cost',
      text: `Rs ${fromPaisa(leftoverPaisa).toLocaleString('en-PK')} left over from #${fromNumber} kept by the shop`
    }
  );
  await replacement.save();
  return replacement;
};

/**
 * A replacement that never reached the customer gives back a leftover the shop kept. `undoExchangeCosts` already does it when
 * a delivery charge was kept too; this covers the case where nothing else was (the usual charge with no known estimate), so
 * the customer's leftover is never kept for a parcel that did not go.
 */
export const releaseLeftoverCredit = async (order, userId) => {
  const rows = order.customerMoney.filter(
    m => m.kind === 'kept' && m.accountName === LEFTOVER_KEPT_LABEL && m.entry
  );
  for (const id of new Set(rows.map(m => String(m.entry)))) {
    // eslint-disable-next-line no-await-in-loop
    await reverseEntry(id, { userId, memo: 'Exchange not completed — leftover credit released' });
  }
  if (rows.length) order.customerMoney = order.customerMoney.filter(m => !rows.includes(m));
};

/**
 * The shop pays the courier for this exchange ("free delivery", a reason given): the replacement's costs are waived up
 * front, so no payout is ever reduced by them. Unlike an admin's waiver at payout, this is a choice made when the
 * exchange is made, by whoever makes it, and is logged on the order.
 */
export const waiveExchangeCosts = async (order, reason, userId) => {
  order.courierCosts = { settledAt: new Date(), waived: true, reason, lines: [] };
  order.updatedBy = userId;
  await order.save();
};

/**
 * A replacement that never reached the customer (cancelled, or sent back): its exchange costs were fixed on the
 * assumption it would be delivered. Reverse them and clear the settlement, so the payout works out the real costs.
 */
export const undoExchangeCosts = async (order, userId) => {
  if (!order.courierCosts?.exchange) return;
  const entries = [
    ...new Set(
      order.customerMoney.filter(m => m.kind === 'kept' && m.entry).map(m => String(m.entry))
    )
  ];
  for (const id of entries) {
    // eslint-disable-next-line no-await-in-loop
    await reverseEntry(id, { userId, memo: 'Exchange not completed — courier costs released' });
  }
  order.customerMoney = order.customerMoney.filter(m => m.kind !== 'kept');
  order.set('courierCosts', undefined);
};

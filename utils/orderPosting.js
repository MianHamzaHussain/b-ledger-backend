import Business from '../models/Business.js';
import Product from '../models/Product.js';
import { ensureChart, accountByCode, CODES } from './chartOfAccounts.js';
import { postEntry } from './ledger.js';
import { toPaisa } from './money.js';
import { JOURNAL_SOURCES, SALES_CHANNELS } from './constants.js';

/**
 * The accounting behind an order's lifecycle, kept out of the controller so the
 * order flow stays readable and these rules live in one auditable place.
 *
 * Revenue and COGS are recognised at **delivery** (not at create) — the correct
 * accrual point, and it keeps order creation free of ledger side-effects. The
 * courier's COD sits as a receivable until they remit; the delivery fee becomes
 * an expense at that moment. All amounts convert rupees → integer paisa.
 */

/**
 * A piece sold before any stock arrived has no cost to snapshot (or a stale one), so
 * at delivery — by when stock has usually come in — take the article's current cost.
 * If it is still 0 the line is booked at 0 and flagged, because profit on it is
 * overstated until a cost is known. Mutates the order's lines; the caller saves.
 */
export const refreshOversoldCost = async order => {
  for (const item of order.items) {
    if (!(item.oversold > 0 || item.unitCost === 0)) continue;
    const product = await Product.findOne(
      { _id: item.product, 'variants._id': item.variantId },
      { 'variants.$': 1 }
    ).lean();
    const current = product?.variants?.[0]?.costPrice ?? 0;
    if (current > 0) {
      item.unitCost = current;
      item.costUnknown = false;
    } else if (item.oversold > 0) {
      item.costUnknown = true;
    }
  }
};

/** Cost of the goods on an order (paisa) — what the sale moved out of inventory. */
export const cogsPaisaOf = order =>
  order.items.reduce((sum, i) => sum + toPaisa(i.unitCost) * i.quantity, 0);

/** "Order #0034 · TCS0349912345" — the courier statement row label. */
export const orderLabel = order =>
  `Order #${order.orderNumber}${order.trackingId ? ` · ${order.trackingId}` : ''}`;

/**
 * On delivery: recognise the sale and its cost of goods. The amount still owed
 * (`codAmount`) becomes a receivable — but who owes it, and net of what, depends
 * on how the order ships:
 *
 *   • Courier order — the courier keeps its delivery fee and withholds FBR taxes
 *     from the COD, so we book the courier's receivable at the **net** it will
 *     actually pay and expense the fee + taxes now.
 *   • Walk-in / counter sale (no courier) — there is no courier, no fee and no
 *     tax; the buyer simply owes the full balance, sub-ledgered to their
 *     customer party (Accounts Receivable).
 *
 *   Dr COD-receivable (NET) [courier]  Dr Delivery + WHT + Sales tax    ┐
 *   — or — Dr A/R (full) [customer]                                     ├ Cr Sales (total)
 *   Dr Advances from customers (what the advance covers)               ┘
 *   — or, counter sale — Dr the money account the "paid now" went into
 *   Dr COGS  Cr Inventory   (only if the items carry a cost)
 */
export const postOrderSale = async (order, userId) => {
  await ensureChart(order.business);

  const totalPaisa = toPaisa(order.total);
  const codPaisa = toPaisa(order.codAmount);
  // A counter sale's "paid now" is taken at the sale itself; any other order's
  // advance was booked when it came in, and the sale uses what the COD left off.
  const isCounter = !order.courier && order.source === SALES_CHANNELS.WALK_IN;
  const advancePaisa = isCounter
    ? toPaisa(order.advanceAmount || 0)
    : Math.max(0, totalPaisa - codPaisa);
  await refreshOversoldCost(order);
  const cogsPaisa = cogsPaisaOf(order);
  const acc = code => accountByCode(order.business, code);
  const label = orderLabel(order);

  const lines = [];

  // A courier order goes through the courier branch even when it is fully
  // prepaid (COD 0): the courier still charges its fee, and takes it out of the
  // COD it owes us on other orders.
  const isCourierSale = Boolean(order.courier) && (codPaisa > 0 || order.deliveryChargePaisa > 0);

  if (totalPaisa > 0) {
    if (codPaisa > 0 || isCourierSale) {
      if (order.courier) {
        const business = await Business.findById(order.business).select('codTax');
        const { deliveryPaisa, whtPaisa, salesTaxPaisa, bankPaisa, whtIsAsset } = computeRemittance(
          codPaisa,
          order.deliveryChargePaisa || 0,
          business?.codTax || {}
        );
        // The net is what the courier owes us — sub-ledgered to it. When the
        // fee is more than the COD (a prepaid order), the net is negative: the
        // courier keeps the difference out of what it owes us on other orders.
        if (bankPaisa !== 0) {
          lines.push({
            account: (await acc(CODES.COD_RECEIVABLE))._id,
            party: order.courier,
            label,
            ...(bankPaisa > 0 ? { debitPaisa: bankPaisa } : { creditPaisa: -bankPaisa })
          });
        }
        if (deliveryPaisa > 0) {
          lines.push({
            account: (await acc(CODES.DELIVERY_CHARGES))._id,
            label,
            debitPaisa: deliveryPaisa
          });
        }
        if (whtPaisa > 0) {
          // Registered ⇒ reclaimable asset; unregistered ⇒ a plain cost.
          lines.push({
            account: (await acc(whtIsAsset ? CODES.WHT_RECEIVABLE : CODES.WITHHOLDING_TAX))._id,
            label,
            debitPaisa: whtPaisa
          });
        }
        if (salesTaxPaisa > 0) {
          lines.push({
            account: (await acc(CODES.SALES_TAX))._id,
            label,
            debitPaisa: salesTaxPaisa
          });
        }
      } else {
        // No courier, so no COD tax or courier fee. A parcel we delivered ourselves whose cash
        // was taken at the door goes straight into that money account; anything else is the full
        // balance owed by the customer, sub-ledgered to the customer party if we have one.
        lines.push(
          order.selfDelivery && order.selfCollectAccount
            ? { account: order.selfCollectAccount, label, debitPaisa: codPaisa }
            : {
                account: (await acc(CODES.ACCOUNTS_RECEIVABLE))._id,
                party: order.customerParty || undefined,
                label,
                debitPaisa: codPaisa
              }
        );
      }
    }
    // A COD above the order's total carries courier costs recovered from the customer (an exchange or refund took
    // them off what the order holds, below zero). The excess clears that negative balance, or the entry would not
    // balance: the debits above add up to the COD, the sale credits only its total.
    if (!isCounter && codPaisa > totalPaisa) {
      lines.push({
        account: (await acc(CODES.CUSTOMER_ADVANCES))._id,
        label,
        creditPaisa: codPaisa - totalPaisa
      });
    }
    if (advancePaisa > 0) {
      const account = isCounter
        ? order.counterAccount || (await acc(CODES.CASH))._id
        : (await acc(CODES.CUSTOMER_ADVANCES))._id;
      lines.push({ account, label, debitPaisa: advancePaisa });
    }
    lines.push({ account: (await acc(CODES.SALES))._id, creditPaisa: totalPaisa });
  }

  if (cogsPaisa > 0) {
    lines.push({ account: (await acc(CODES.COGS))._id, debitPaisa: cogsPaisa });
    lines.push({ account: (await acc(CODES.INVENTORY))._id, creditPaisa: cogsPaisa });
  }

  if (lines.length < 2) return null;

  return postEntry({
    business: order.business,
    memo: `Sale — order ${order.orderNumber}`,
    source: { kind: JOURNAL_SOURCES.ORDER, ref: String(order._id) },
    lines,
    userId
  });
};

/**
 * Split a COD remittance into its parts — the single source of truth for the
 * money math, shared by the ledger posting below and the order-detail preview
 * (so the "you'll receive" figure on screen is exactly what gets booked).
 *
 * The courier withholds FBR taxes on COD before the cash banks. How the WHT is
 * treated depends on the business: a registered one can reclaim it (an ASSET —
 * Advance Tax), an unregistered one cannot (an EXPENSE). Sales tax is always a
 * cost. All inputs and outputs are integer paisa.
 */
export const computeRemittance = (codPaisa, deliveryChargePaisa, codTax = {}) => {
  const deliveryPaisa = Math.max(0, Number(deliveryChargePaisa) || 0);
  const whtPaisa = Math.round((codPaisa * (Number(codTax.whtPercent) || 0)) / 100);
  const salesTaxPaisa = Math.round((codPaisa * (Number(codTax.salesTaxPercent) || 0)) / 100);
  const bankPaisa = codPaisa - deliveryPaisa - whtPaisa - salesTaxPaisa;
  return {
    deliveryPaisa,
    whtPaisa,
    salesTaxPaisa,
    bankPaisa,
    whtIsAsset: Boolean(codTax.registered)
  };
};

/**
 * When the balance owed is settled, clear its receivable into cash/bank. Which
 * receivable, and how much, mirrors how the sale was booked:
 *
 *   • Courier order — the courier pays the NET (fee + taxes were booked at
 *     delivery), clearing COD-receivable into the bank:
 *       Dr Bank (net)   Cr COD-receivable (net) [courier]
 *   • Walk-in / counter sale — the customer pays the full outstanding balance in
 *     cash, clearing their A/R:
 *       Dr Cash (owed)  Cr A/R (owed) [customer]
 *
 * `deliveryChargeRupees` is accepted for signature compatibility; the amount is
 * derived from the order so the party's balance nets to zero either way.
 */
export const postOrderRemittance = async (order, deliveryChargeRupees, userId, options = {}) => {
  await ensureChart(order.business);

  const codPaisa = toPaisa(order.codAmount);
  if (codPaisa <= 0) return null; // nothing was outstanding
  const acc = code => accountByCode(order.business, code);
  const label = orderLabel(order);

  // Counter sale on credit — the customer pays cash, clearing what is still on
  // their A/R. Part-payments made from their party page are already booked.
  if (!order.courier) {
    const owedPaisa = codPaisa - (order.paidPaisa || 0);
    if (owedPaisa <= 0) return null;
    return postEntry({
      business: order.business,
      memo: `Payment received — order ${order.orderNumber}`,
      source: { kind: JOURNAL_SOURCES.ORDER, ref: String(order._id) },
      lines: [
        { account: options.account || (await acc(CODES.CASH))._id, debitPaisa: owedPaisa },
        {
          account: (await acc(CODES.ACCOUNTS_RECEIVABLE))._id,
          party: order.customerParty || undefined,
          label,
          creditPaisa: owedPaisa
        }
      ],
      userId
    });
  }

  const business = await Business.findById(order.business).select('codTax');
  const { bankPaisa } = computeRemittance(
    codPaisa,
    order.deliveryChargePaisa || 0,
    business?.codTax || {}
  );
  if (bankPaisa <= 0) return null;

  return postEntry({
    business: order.business,
    memo: `COD received — order ${order.orderNumber}`,
    source: { kind: JOURNAL_SOURCES.ORDER, ref: String(order._id) },
    lines: [
      { account: (await acc(CODES.BANK))._id, debitPaisa: bankPaisa },
      {
        account: (await acc(CODES.COD_RECEIVABLE))._id,
        party: order.courier,
        label,
        creditPaisa: bankPaisa
      }
    ],
    userId
  });
};

/**
 * A courier charge on a parcel whose sale did not stand (a return, an exchange
 * pickup, or the delivery fee re-booked after an exchange).
 *
 * The courier takes its charges out of the COD it remits, so the charge
 * reduces what the courier owes us — it never leaves the cash drawer:
 *
 *   Dr <expense>   Cr COD-receivable [courier]
 *
 * Tagging the courier puts the charge on its statement, so the courier's
 * balance is what it will actually pay. An order with no courier (never the
 * case for a return, which is only reachable from dispatched) falls back to Cash.
 */
const postCourierCost = async (order, chargeRupees, expenseCode, memo, userId, options = {}) => {
  await ensureChart(order.business);
  const chargePaisa = toPaisa(Number(chargeRupees) || 0);
  if (chargePaisa <= 0) return null;
  const acc = code => accountByCode(order.business, code);
  const label = `${memo} · ${orderLabel(order)}`;

  const credit = order.courier
    ? {
        account: (await acc(CODES.COD_RECEIVABLE))._id,
        party: order.courier,
        label,
        creditPaisa: chargePaisa
      }
    : { account: options.account || (await acc(CODES.CASH))._id, creditPaisa: chargePaisa };

  return postEntry({
    business: order.business,
    memo: `${memo} — order ${order.orderNumber}${options.note ? ` (${options.note})` : ''}`,
    source: { kind: JOURNAL_SOURCES.ORDER, ref: String(order._id) },
    lines: [{ account: (await acc(expenseCode))._id, label, debitPaisa: chargePaisa }, credit],
    userId
  });
};

/** A return's (or an exchange pickup's) courier charge, taken off the courier's COD. */
export const postReturnCharge = (order, returnChargeRupees, userId, options) =>
  postCourierCost(
    order,
    returnChargeRupees,
    CODES.RETURN_CHARGES,
    'Return charge',
    userId,
    options
  );

/**
 * The forward delivery fee of an order whose sale was reversed (an exchange).
 * The reversal takes the fee out with the sale, but the courier still charged
 * it — so it is booked again on its own, taken off the courier's COD.
 */
export const postDeliveryCharge = (order, deliveryChargeRupees, userId, options) =>
  postCourierCost(
    order,
    deliveryChargeRupees,
    CODES.DELIVERY_CHARGES,
    'Delivery charge',
    userId,
    options
  );

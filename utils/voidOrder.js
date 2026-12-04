import Order from '../models/Order.js';
import Product from '../models/Product.js';
import JournalEntry from '../models/JournalEntry.js';
import Account from '../models/Account.js';
import ErrorResponse from './errorResponse.js';
import { latestLock, reverseEntry } from './ledger.js';
import { releaseStock, unholdStock } from './stock.js';
import { pendingExchangeRows } from './exchange.js';
import { logActivity } from './orderActivity.js';
import { pakistanDay } from './pakistanDay.js';
import { ORDER_STATUS, STOCK_HELD_STATUSES } from './constants.js';

/**
 * Taking back an order that was recorded by mistake — "void", the way accounting software does it, never a delete.
 *
 * Delivered / returned / refunded are final, so a wrong tap used to have no way out. A void says "this never happened":
 *   1. every journal entry the order made is reversed (a mirror entry dated today, so a week that is already locked keeps
 *      its reported figures and the correction lands in the open period);
 *   2. the stock is put right, so the shelf matches what it would be had the order never been taken;
 *   3. the order stays, greyed, with its number, its Shopify ids and who took it back and why — nothing is re-imported
 *      from Shopify and no number is reused.
 *
 * Everything that can be refused is checked before anything is posted (`refusalFor`), so a refusal leaves the books and
 * the shelf exactly as they were. The database here has no transactions, so the work itself is claimed in one conditional
 * write and, if a later step fails, undone by hand (`unwind`).
 */

/** A claim left behind by a crashed request stops blocking after this long. */
const CLAIM_STALE_MS = 10 * 60 * 1000;

/** Tests replace this to make a step fail half-way. */
export const voidDeps = { beforeStock: async () => {} };

const idsOf = order =>
  [order.saleEntry, order.paymentEntry, ...order.customerMoney.map(row => row.entry)]
    .filter(Boolean)
    .map(String);

/**
 * The entries this order made and nothing has reversed yet. Found by what they say they came from (the order's id), not
 * by the order's own fields — an exchange, a part-return or a courier cost each post their own entry — and the explicit
 * links are added in case an older entry was tagged differently. A reversal is not an original; one that was reversed
 * already (a Paid that was un-marked) is skipped.
 */
export const entriesToReverse = async order => {
  const found = await JournalEntry.find({
    business: order.business,
    reversalOf: { $exists: false },
    $or: [{ 'source.ref': String(order._id) }, { _id: { $in: idsOf(order) } }]
  }).sort({ createdAt: -1 });
  if (!found.length) return [];
  const done = new Set(
    (
      await JournalEntry.find({ reversalOf: { $in: found.map(e => e._id) } }).select('reversalOf')
    ).map(r => String(r.reversalOf))
  );
  return found.filter(entry => !done.has(String(entry._id)));
};

/**
 * Pieces that have to go back on the shelf for the order to leave no trace. Held while the order was open (it took the
 * stock when it was made); a delivered one left with the customer, less any pieces already sent back; returned, refunded
 * and cancelled orders already gave theirs back.
 */
export const stockToPutBack = order => {
  const held = STOCK_HELD_STATUSES.includes(order.status);
  if (!held) return [];
  const back = new Map();
  for (const row of order.returnedItems ?? []) {
    back.set(String(row.line), (back.get(String(row.line)) ?? 0) + row.quantity);
  }
  return order.items
    .map(item => ({
      product: item.product,
      variantId: item.variantId,
      quantity: item.quantity - (back.get(String(item._id)) ?? 0),
      name: item.productName,
      label: item.variantLabel
    }))
    .filter(line => line.quantity > 0 && line.product);
};

/** The first reason this order cannot be taken back, in plain words, or null. Reads only. */
export const refusalFor = async order => {
  if (order.status === ORDER_STATUS.VOIDED) return 'This order was already taken back';

  // A size change (utils/sentSize.js) moves stock and may post an entry: wait for it to finish.
  if (
    order.sizeChangingAt &&
    new Date(order.sizeChangingAt).getTime() > Date.now() - CLAIM_STALE_MS
  ) {
    return "This order's size is being changed — try again in a moment";
  }

  if (
    order.status === ORDER_STATUS.EXCHANGED ||
    order.exchangedFor ||
    order.exchangeOf ||
    order.isSwap ||
    order.awaitingReturn ||
    order.customerMoney.some(row => row.kind === 'transfer-out') ||
    (order.returnedItems ?? []).some(row => row.forExchange || row.stockPending) ||
    pendingExchangeRows(order).length
  ) {
    return 'This order is part of an exchange. Finish or undo the exchange first';
  }

  // A parcel that is out with a courier is still theirs: taking the order back would leave it travelling.
  if (order.status === ORDER_STATUS.DISPATCHED && order.courier && !order.selfDelivery) {
    return 'The parcel is out with the courier. Cancel it at the courier, or mark it returned, then take the order back';
  }

  if (order.courierSettlement || order.deliveryChargeEntry || order.returnChargeEntry) {
    return "This order was settled on a courier's invoice. Undo that invoice first (Khata → the courier)";
  }
  const booking = order.courierBooking;
  if (
    booking?.cprNumber ||
    booking?.walletPaisa ||
    booking?.walletChargeEntry ||
    booking?.codSettledAt
  ) {
    return 'This order is on a PostEx payment receipt. Undo that receipt first (Money → the courier wallet)';
  }

  if (order.customerMoney.some(row => row.kind === 'credit')) {
    return "Part of this order's money was kept as credit on the customer's Khata. Take that back on their Khata first";
  }
  if (order.customerParty && (order.paidPaisa ?? 0) > 0 && !order.paymentEntry) {
    return "This order was paid from the customer's Khata. Record a refund on their page instead";
  }

  if (order.customCosts?.length || order.customCostWriteOff || order.scratchStock?.length) {
    return 'This order has material costs. Remove them on the order first, then take it back';
  }

  const lockedThrough = await latestLock(order.business);
  if (lockedThrough && new Date() <= lockedThrough) {
    return `The books are locked through ${pakistanDay(lockedThrough)}. Taking an order back is posted today, so it has to wait`;
  }
  return null;
};

/** What the money accounts (cash, bank, wallets) change by when these entries are reversed, in paisa. */
const moneyEffectPaisa = async entries => {
  const accountIds = [...new Set(entries.flatMap(e => e.lines.map(l => String(l.account))))];
  const money = new Set(
    (
      await Account.find({ _id: { $in: accountIds }, moneyKind: { $exists: true } }).select('_id')
    ).map(a => String(a._id))
  );
  let originalPaisa = 0;
  for (const entry of entries) {
    for (const line of entry.lines) {
      if (money.has(String(line.account))) {
        originalPaisa += (line.debitPaisa || 0) - (line.creditPaisa || 0);
      }
    }
  }
  return -originalPaisa;
};

/**
 * Everything a void would do, without doing any of it — what the confirm screen shows, and what `voidOrder` re-checks.
 * Amounts are rupees (the API's convention for money read by the screens).
 */
export const planVoid = async order => {
  const refusal = await refusalFor(order);
  const entries = refusal ? [] : await entriesToReverse(order);
  const stock = refusal ? [] : stockToPutBack(order);
  return {
    refusal,
    status: order.status,
    entries: entries.map(entry => ({
      _id: entry._id,
      date: entry.date,
      memo: entry.memo,
      amount: entry.lines.reduce((sum, l) => sum + (l.debitPaisa || 0), 0) / 100
    })),
    stock: stock.map(({ name, label, quantity }) => ({ name, label, quantity })),
    // Positive = money comes into cash / bank; negative = it leaves them.
    moneyEffect: (await moneyEffectPaisa(entries)) / 100,
    refundDue: order.refundDuePaisa / 100
  };
};

/** The reverse of putting pieces back — `hold` when they were a HELD order's pieces, so the hold comes back too. */
const takeStock = async (lines, { hold = false } = {}) => {
  for (const line of lines) {
    await Product.updateOne(
      { _id: line.product, 'variants._id': line.variantId },
      {
        $inc: {
          'variants.$.stock': -line.quantity,
          totalStock: -line.quantity,
          ...(hold ? { 'variants.$.reserved': line.quantity, totalReserved: line.quantity } : {})
        }
      }
    );
  }
};

/** Put things back as they were after a step failed: the mirror entries we made go (nothing else has seen them). */
const unwind = async ({ created, putBack, hold }) => {
  if (putBack.length) await takeStock(putBack, { hold });
  if (created.length) await JournalEntry.deleteMany({ _id: { $in: created } });
};

/**
 * Take the order back. `reason` is the person's own words; `userId` comes from the token. Returns the saved order.
 */
export const voidOrder = async (order, { reason, userId }) => {
  const refusal = await refusalFor(order);
  if (refusal) throw new ErrorResponse(refusal, 400);

  // One tap at a time: only one request can move the claim from "free" to "mine".
  const now = new Date();
  const claimed = await Order.findOneAndUpdate(
    {
      _id: order._id,
      status: { $ne: ORDER_STATUS.VOIDED },
      $and: [
        {
          $or: [
            { voidingAt: { $exists: false } },
            { voidingAt: null },
            { voidingAt: { $lt: new Date(now - CLAIM_STALE_MS) } }
          ]
        },
        {
          $or: [
            { sizeChangingAt: { $exists: false } },
            { sizeChangingAt: null },
            { sizeChangingAt: { $lt: new Date(now - CLAIM_STALE_MS) } }
          ]
        }
      ]
    },
    { $set: { voidingAt: now } },
    { timestamps: false }
  ).select('_id');
  if (!claimed) throw new ErrorResponse('This order is already being taken back', 400);

  const release = () =>
    Order.updateOne({ _id: order._id }, { $unset: { voidingAt: 1 } }, { timestamps: false });
  const created = [];
  let putBack = [];
  // An open order that HOLDS its pieces only ends the hold; one that already left the shelf (dispatched, delivered) or was
  // taken before the hold rule puts them back plainly.
  const hold = Boolean(order.stockReserved);
  try {
    // Re-read inside the claim: another request may have finished between the first check and the claim.
    const entries = await entriesToReverse(order);
    const stock = stockToPutBack(order);

    for (const entry of entries) {
      const mirror = await reverseEntry(entry._id, {
        userId,
        memo: `Taken back: order ${order.orderNumber} — ${reason}`
      });
      created.push(mirror._id);
    }

    await voidDeps.beforeStock();
    if (hold) await unholdStock(stock);
    else await releaseStock(stock);
    putBack = stock;

    const previousStatus = order.status;
    order.voided = { by: userId, at: now, reason, previousStatus };
    order.status = ORDER_STATUS.VOIDED;
    order.stockReserved = false;
    order.updatedBy = userId;
    order.$locals.statusNote = reason;
    logActivity(
      order,
      { id: userId },
      { kind: 'details', text: `Taken back (recorded by mistake): ${reason}`, from: previousStatus }
    );
    await order.save();
  } catch (err) {
    await unwind({ created, putBack, hold });
    await release();
    throw err;
  }
  await release();
  return order;
};

import Order from '../models/Order.js';
import Product from '../models/Product.js';
import JournalEntry from '../models/JournalEntry.js';
import ErrorResponse from './errorResponse.js';
import { latestLock, postEntry } from './ledger.js';
import { releaseStock } from './stock.js';
import { pendingExchangeRows } from './exchange.js';
import { logActivity } from './orderActivity.js';
import { accountByCode, CODES } from './chartOfAccounts.js';
import { toPaisa } from './money.js';
import { pakistanDay } from './pakistanDay.js';
import { JOURNAL_SOURCES, ORDER_STATUS } from './constants.js';

/**
 * "Sent a different size": an order for M went out as L (the customer agreed on the phone). What is wrong is the ORDER, not
 * the stock — fix the line to the size that really left and the shelf comes out right by itself. Nothing is stitched,
 * exchanged or refunded, and the customer pays what was agreed.
 *
 *   dispatched — M goes back on the shelf, L comes off it (always allowed: the piece is already gone, so the records must
 *                show it even if L goes below zero); the line's cost becomes L's.
 *   delivered  — the same, plus one entry dated today that moves the sale's cost from M's to L's (Dr/Cr Cost of Goods Sold /
 *                Inventory). It carries the order as its source, so a later take-back reverses it with the sale.
 *   returned   — a relabel only: the L went out and came back while the records said M, so both nets are already zero.
 *
 * No transactions here, so the work is claimed in one conditional write (`sizeChangingAt`, stale after 10 minutes) and, if a
 * later step fails, undone by hand — the same pattern as `voidOrder`.
 */

const CLAIM_STALE_MS = 10 * 60 * 1000;

/** Tests replace this to make a step fail half-way. */
export const sentSizeDeps = { afterTakeSent: async () => {} };

const CHANGEABLE = [ORDER_STATUS.DISPATCHED, ORDER_STATUS.DELIVERED, ORDER_STATUS.RETURNED];

const recent = at => at && new Date(at).getTime() > Date.now() - CLAIM_STALE_MS;

/** The article the line belongs to, with its sizes. */
const productOf = item => Product.findById(item.product);

/** The other sizes of one line's article, for a picker. Free to sell is a count, never a price or a cost. */
export const sizeOptionsFor = async (order, lineId) => {
  const item = order.items.id(lineId);
  if (!item) throw new ErrorResponse('That item is not on this order', 404);
  const product = await productOf(item);
  if (!product) return [];
  return product.variants
    .filter(v => String(v._id) !== String(item.variantId))
    .map(v => ({ variantId: String(v._id), label: v.label, freeToSell: v.stock }));
};

/**
 * The first reason this change can not be made, in plain words, or null. Reads only (claims are `claimRefusal`).
 * `item` and `target` are returned so the caller does not look them up twice.
 */
export const sentSizeRefusal = async (order, { line, variantId, quantity }) => {
  const item = order.items.id(line);
  if (!item) return { refusal: 'That item is not on this order' };

  if (order.status === ORDER_STATUS.VOIDED || order.voided?.at) {
    return { refusal: "This order was taken back — its size can't be changed" };
  }
  if (!CHANGEABLE.includes(order.status)) {
    if (
      [
        ORDER_STATUS.CREATED,
        ORDER_STATUS.PENDING,
        ORDER_STATUS.BOOKED,
        ORDER_STATUS.CONFIRMED
      ].includes(order.status)
    ) {
      return { refusal: 'Edit the order to change its size.' };
    }
    return {
      refusal: "This order was refunded, exchanged or cancelled — its size can't be changed here."
    };
  }
  if (
    order.exchangedFor ||
    order.exchangeOf ||
    order.isSwap ||
    order.awaitingReturn ||
    pendingExchangeRows(order).length ||
    (order.returnedItems ?? []).some(row => String(row.line) === String(item._id))
  ) {
    return {
      refusal: 'Part of this order came back or was exchanged — change it by hand with an Admin.'
    };
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > item.quantity) {
    return {
      refusal:
        item.quantity === 1
          ? 'Only 1 piece is on this line'
          : `Choose between 1 and ${item.quantity} pieces`
    };
  }
  if (String(variantId) === String(item.variantId)) {
    return { refusal: 'That is the size already on the order.' };
  }
  const product = await productOf(item);
  const target = product?.variants.id(variantId);
  if (!product || !target) {
    return {
      refusal: `Only another size of ${item.productName} — a different article is an exchange.`
    };
  }
  if (order.status === ORDER_STATUS.DELIVERED) {
    // The cost entry is posted today, so a locked week that includes today would refuse it half-way.
    const lockedThrough = await latestLock(order.business);
    if (lockedThrough && new Date() <= lockedThrough) {
      return {
        refusal: `The books are locked through ${pakistanDay(lockedThrough)}. This change is posted today, so it has to wait`
      };
    }
  }
  return { refusal: null, item, product, target };
};

/** Another change or a take-back is running on this order right now. */
const claimRefusal = order =>
  recent(order.voidingAt) || recent(order.sizeChangingAt)
    ? "This order's size is being changed (or the order is being taken back) right now — try again in a moment"
    : null;

/** What the change would do, without doing any of it — what the confirm screen shows. Reads only. */
export const sentSizePreview = async (order, input, { canSeeCost = false } = {}) => {
  const { refusal, item, product, target } = await sentSizeRefusal(order, input);
  if (refusal) return { refusal };
  const claim = claimRefusal(order);
  if (claim) return { refusal: claim };

  const n = input.quantity;
  const from = product.variants.id(item.variantId);
  const moves = order.status !== ORDER_STATUS.RETURNED;
  const toFreeAfter = moves ? target.stock - n : target.stock;
  const data = {
    refusal: null,
    status: order.status,
    from: item.variantLabel,
    to: target.label,
    quantity: n,
    fromFreeAfter: from ? (moves ? from.stock + n : from.stock) : null,
    toFreeAfter,
    toShortAfter: Math.max(0, -toFreeAfter),
    slipSaysOld: Boolean(order.courierBooking?.provider)
  };
  if (canSeeCost && order.status === ORDER_STATUS.DELIVERED) {
    data.costChangePaisa = n * (toPaisa(target.costPrice) - toPaisa(item.unitCost));
  }
  return data;
};

/** Pieces leave the shelf for good: free to sell and the total both drop, with no floor. Returns how many were not there. */
const takeSent = async (product, variantId, quantity) => {
  const after = await Product.findOneAndUpdate(
    { _id: product, variants: { $elemMatch: { _id: variantId } } },
    { $inc: { 'variants.$.stock': -quantity, totalStock: -quantity } },
    { returnDocument: 'after', projection: { variants: 1 } }
  ).lean();
  if (!after) throw new ErrorResponse('That size is no longer on the article', 400);
  const stockNow = after.variants.find(v => String(v._id) === String(variantId)).stock;
  return Math.max(0, Math.min(quantity, -stockNow));
};

/** A line of the same article, size, price, brand and cost that the pieces can join (one line per size). */
const mergeTarget = (order, item, variantId, unitCostPaisa) =>
  order.items.find(
    other =>
      String(other._id) !== String(item._id) &&
      String(other.product) === String(item.product) &&
      String(other.variantId) === String(variantId) &&
      other.unitPrice === item.unitPrice &&
      String(other.brand ?? '') === String(item.brand ?? '') &&
      toPaisa(other.unitCost) === unitCostPaisa
  );

/**
 * Make the order say the size that really went out. `userId` comes from the token. Returns the saved order.
 */
export const changeSentSize = async (order, { line, variantId, quantity, note }, userId) => {
  const first = await sentSizeRefusal(order, { line, variantId, quantity });
  if (first.refusal) throw new ErrorResponse(first.refusal, 400);
  const blocked = claimRefusal(order);
  if (blocked) throw new ErrorResponse(blocked, 400);

  const now = new Date();
  // One change at a time: only one request can move the claim from "free" to "mine".
  const claimed = await Order.findOneAndUpdate(
    {
      _id: order._id,
      $and: [
        {
          $or: [
            { sizeChangingAt: { $exists: false } },
            { sizeChangingAt: null },
            { sizeChangingAt: { $lt: new Date(now - CLAIM_STALE_MS) } }
          ]
        },
        {
          $or: [
            { voidingAt: { $exists: false } },
            { voidingAt: null },
            { voidingAt: { $lt: new Date(now - CLAIM_STALE_MS) } }
          ]
        }
      ]
    },
    { $set: { sizeChangingAt: now } },
    { timestamps: false }
  ).select('_id');
  if (!claimed) {
    throw new ErrorResponse(
      "This order's size is being changed right now — try again in a moment",
      400
    );
  }

  const release = () =>
    Order.updateOne({ _id: order._id }, { $unset: { sizeChangingAt: 1 } }, { timestamps: false });
  const n = quantity;
  let tookTo = false;
  let gaveFrom = false;
  let entryId = null;
  let item = null;
  let fromVariantId = null;
  try {
    // Re-read inside the claim: another request may have finished between the first check and the claim.
    const fresh = await Order.findById(order._id);
    const again = await sentSizeRefusal(fresh, { line, variantId, quantity });
    if (again.refusal) throw new ErrorResponse(again.refusal, 400);
    item = again.item;
    const target = again.target;
    const status = fresh.status;
    const fromLabel = item.variantLabel;
    fromVariantId = item.variantId;
    const oldCostPaisa = toPaisa(item.unitCost);
    const newCostPaisa = toPaisa(target.costPrice);

    let oversold = 0;
    if (status !== ORDER_STATUS.RETURNED) {
      // Delivered only: the sale took M's cost, so one entry moves n pieces' cost to L's. Posted first — a locked week
      // refuses here, before any stock has moved.
      const diff = n * (newCostPaisa - oldCostPaisa);
      if (status === ORDER_STATUS.DELIVERED && diff !== 0) {
        const cogs = (await accountByCode(fresh.business, CODES.COGS))._id;
        const inventory = (await accountByCode(fresh.business, CODES.INVENTORY))._id;
        const amount = Math.abs(diff);
        const entry = await postEntry({
          business: fresh.business,
          date: now,
          memo: `Sent ${target.label} instead of ${fromLabel} — order #${fresh.orderNumber}`,
          source: { kind: JOURNAL_SOURCES.ORDER, ref: String(fresh._id) },
          lines:
            diff > 0
              ? [
                  { account: cogs, debitPaisa: amount },
                  { account: inventory, creditPaisa: amount }
                ]
              : [
                  { account: inventory, debitPaisa: amount },
                  { account: cogs, creditPaisa: amount }
                ],
          userId
        });
        entryId = entry._id;
      }
      oversold = await takeSent(item.product, target._id, n);
      tookTo = true;
      await sentSizeDeps.afterTakeSent();
      await releaseStock([{ product: item.product, variantId: fromVariantId, quantity: n }]);
      gaveFrom = true;
    }

    const keepCost = status === ORDER_STATUS.RETURNED;
    const newUnitCost = keepCost ? item.unitCost : target.costPrice;
    const joinsOn = mergeTarget(fresh, item, target._id, toPaisa(newUnitCost));
    if (joinsOn) {
      joinsOn.quantity += n;
      joinsOn.oversold = (joinsOn.oversold ?? 0) + oversold;
    }
    const whole = n === item.quantity;
    if (joinsOn) {
      if (whole) fresh.items.pull(item._id);
      else item.quantity -= n;
    } else if (whole) {
      item.variantId = target._id;
      item.variantLabel = target.label;
      if (!keepCost) {
        item.unitCost = target.costPrice;
        item.oversold = oversold;
        item.costUnknown = newCostPaisa === 0;
      }
    } else {
      item.quantity -= n;
      fresh.items.push({
        product: item.product,
        variantId: target._id,
        productName: item.productName,
        variantLabel: target.label,
        brand: item.brand,
        brandName: item.brandName,
        quantity: n,
        unitPrice: item.unitPrice,
        unitCost: newUnitCost,
        oversold: keepCost ? 0 : oversold,
        costUnknown: keepCost ? false : newCostPaisa === 0
      });
    }
    // The pieces left on the old line cannot be more short pieces than pieces.
    if (!whole) item.oversold = Math.min(item.oversold ?? 0, item.quantity);

    fresh.updatedBy = userId;
    logActivity(
      fresh,
      { id: userId },
      {
        kind: 'items',
        text:
          `Sent ${target.label} instead of ${fromLabel} (${n} ${n === 1 ? 'piece' : 'pieces'})` +
          (note ? ` — ${note}` : ''),
        from: fromLabel,
        to: target.label
      }
    );
    await fresh.save();
  } catch (err) {
    // Put things back as they were: the entry we made goes (nothing else has seen it), then the pieces.
    if (entryId) await JournalEntry.deleteMany({ _id: entryId });
    if (gaveFrom) {
      await Product.updateOne(
        { _id: item.product, 'variants._id': fromVariantId },
        { $inc: { 'variants.$.stock': -n, totalStock: -n } }
      );
    }
    if (tookTo) {
      await releaseStock([{ product: item.product, variantId, quantity: n }]);
    }
    await release();
    throw err;
  }
  await release();
  return Order.findById(order._id);
};

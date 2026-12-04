import Product from '../models/Product.js';
import ErrorResponse from './errorResponse.js';

/**
 * Move stock for order line items, atomically and safely.
 *
 * Overselling is prevented by a CONDITIONAL decrement: the update only matches
 * when the variant still has enough stock, so two orders racing for the last
 * unit — one wins, the other matches nothing and is rejected. A plain
 * read-check-write would let both through.
 *
 * An article that keeps selling when out of stock (`allowOversell`) is the one
 * deliberate exception, and only when the caller opts in with
 * `{ allowOversell: true }` — customer orders do, sale-or-return handovers do
 * not (you can not hand a reseller pieces you do not have). Its decrement is
 * unconditional, so stock goes below zero: the minus is what customers are
 * still owed, and the next arrival fills it first. Each such line gets
 * `item.oversold` — how many of its pieces were not on the shelf — set on the
 * item passed in, because the order stores it with the line.
 *
 * The database here is standalone (no transactions), so a multi-item reserve
 * that fails partway is unwound by hand: the lines already taken are released
 * before the error is thrown. Never a silent partial deduction.
 *
 * Items are `{ product, variantId, quantity, productName? }`.
 */
export const reserveStock = async (items, { allowOversell = false, hold = false } = {}) => {
  // `hold` also counts the pieces as held for an open order: the shelf still has them, free-to-sell does not.
  const inc = n => ({
    'variants.$.stock': -n,
    totalStock: -n,
    ...(hold ? { 'variants.$.reserved': n, totalReserved: n } : {})
  });
  const keepsSelling = allowOversell ? await oversellLines(items) : new Set();
  const taken = [];

  for (const item of items) {
    item.oversold = 0;

    if (keepsSelling.has(lineKey(item.product, item.variantId))) {
      const after = await Product.findOneAndUpdate(
        { _id: item.product, variants: { $elemMatch: { _id: item.variantId } } },
        { $inc: inc(item.quantity) },
        // No positional projection: Mongo refuses it together with returning the new document.
        { returnDocument: 'after', projection: { variants: 1 } }
      ).lean();
      if (after) {
        const stockNow = after.variants.find(v => String(v._id) === String(item.variantId)).stock;
        item.oversold = Math.max(0, Math.min(item.quantity, -stockNow));
        taken.push(item);
        continue;
      }
    } else {
      // $elemMatch is essential: it forces BOTH the id and the stock-≥ condition
      // onto the SAME variant. Written as two separate `variants.x` conditions,
      // Mongo may satisfy them with different array elements — the id matches one
      // size while another size's stock passes the check — and the positional `$`
      // then decrements the wrong variant. That is the overselling bug.
      const result = await Product.updateOne(
        {
          _id: item.product,
          variants: { $elemMatch: { _id: item.variantId, stock: { $gte: item.quantity } } }
        },
        // Keep the denormalised `totalStock` in step atomically — it is what the
        // lean product list shows, and this $inc bypasses the save hook.
        { $inc: inc(item.quantity) }
      );
      if (result.modifiedCount === 1) {
        taken.push(item);
        continue;
      }
    }

    // Roll back everything already reserved for this order, then fail.
    await releaseStock(taken, { hold });
    throw new ErrorResponse(
      allowOversell
        ? `Not enough stock for ${item.productName || 'an item'} — turn on "Keep selling when out of stock" on the article to take the order anyway`
        : `Not enough stock for ${item.productName || 'an item'}`,
      400
    );
  }
};

/**
 * Whether one size may be sold below zero: its article keeps selling AND the size has not been
 * switched off. An article that does not keep selling is never overridden by a size.
 */
export const canOversell = (product, variant) =>
  Boolean(product?.allowOversell) && variant?.allowOversell !== false;

const lineKey = (product, variantId) => `${product}:${variantId}`;

/** The `product:variant` keys of these items that may be sold below zero. */
const oversellLines = async items => {
  const products = await Product.find(
    { _id: { $in: items.map(i => i.product) }, allowOversell: true },
    'allowOversell variants._id variants.allowOversell'
  ).lean();
  const keys = new Set();
  for (const product of products) {
    for (const variant of product.variants) {
      if (canOversell(product, variant)) keys.add(lineKey(product._id, variant._id));
    }
  }
  return keys;
};

/** Return stock to inventory — used on cancel/return, and to unwind a failed reserve. */
export const releaseStock = async (items, { hold = false } = {}) => {
  for (const item of items) {
    await Product.updateOne(
      { _id: item.product, 'variants._id': item.variantId },
      {
        $inc: {
          'variants.$.stock': item.quantity,
          totalStock: item.quantity,
          // Giving back a HELD piece also ends the hold: it never left the shelf.
          ...(hold ? { 'variants.$.reserved': -item.quantity, totalReserved: -item.quantity } : {})
        }
      }
    );
  }
};

/**
 * Stock for an OPEN order (created, pending, booked, confirmed): the pieces are promised, not gone. Free to sell
 * (`stock`) drops now, so the next customer can not be sold the same piece, but the shelf still holds them until dispatch
 * (`shipHeldStock`). Same atomic, never-oversell write as `reserveStock`; the caller sets `order.stockReserved`.
 */
export const holdStock = (items, options = {}) => reserveStock(items, { ...options, hold: true });

/** An open order is edited or cancelled: the held pieces become free to sell again. */
export const unholdStock = items => releaseStock(items, { hold: true });

/**
 * DISPATCH: the held pieces leave the shelf. Free to sell does not move (it dropped when the order was held); only the
 * hold ends, which is what lowers "on the shelf" (`stock + reserved`).
 */
export const shipHeldStock = async items => {
  for (const item of items) {
    await Product.updateOne(
      { _id: item.product, 'variants._id': item.variantId },
      { $inc: { 'variants.$.reserved': -item.quantity, totalReserved: -item.quantity } }
    );
  }
};

/**
 * The reverse of dispatch: a parcel that never left (cancelled at the courier before pickup) is back on the shelf and held
 * again for its order. It is also how an open order taken under the OLD rule (pieces already off `stock`) becomes a held
 * one — the same arithmetic.
 */
export const reholdShipped = async items => {
  for (const item of items) {
    await Product.updateOne(
      { _id: item.product, 'variants._id': item.variantId },
      { $inc: { 'variants.$.reserved': item.quantity, totalReserved: item.quantity } }
    );
  }
};

/**
 * Change one size's stock and cost atomically. `change(variant)` returns the
 * signed `{ qty, costPrice }` to apply, computed from the CURRENT row; the write
 * only lands if stock and cost are still what was read (two receipts, or a sale
 * racing a send-back, can't both act on the same last piece). A lost race re-reads.
 * `totalStock` is kept in step here because this write bypasses the save hook.
 *
 * Resolves `{ before, after }` for that size.
 */
export const changeVariant = async (productId, variantId, change) => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const product = await Product.findOne(
      { _id: productId, 'variants._id': variantId },
      { 'variants.$': 1 }
    ).lean();
    const before = product?.variants?.[0];
    if (!before) throw new ErrorResponse('That article or size is no longer there', 404);

    const { qty, costPrice } = change(before);
    const result = await Product.updateOne(
      {
        _id: productId,
        variants: {
          $elemMatch: { _id: variantId, stock: before.stock, costPrice: before.costPrice }
        }
      },
      {
        $set: { 'variants.$.costPrice': costPrice },
        $inc: { 'variants.$.stock': qty, totalStock: qty }
      }
    );
    if (result.modifiedCount === 1) {
      return { before, after: { stock: before.stock + qty, costPrice } };
    }
  }
  throw new ErrorResponse('That size is being changed right now — try again', 409);
};

import mongoose from 'mongoose';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import { BEFORE_DISPATCH } from './constants.js';

/**
 * Round 20 (backend CLAUDE.md §10.16): an open order now HOLDS its pieces (`reserved`) instead of taking them off the shelf.
 * Open orders taken before that rule already had their pieces taken off `stock` (which now means FREE TO SELL, so it is
 * right as it is) but hold nothing, so "on the shelf" (`stock + reserved`) reads too low by exactly their pieces.
 *
 * This sets, for every size, `reserved` = the pieces on ALL open orders, and marks those orders as holding them
 * (`stockReserved`). It does not touch `stock`. It is a recompute, not an increment, so running it twice changes nothing,
 * and it also zeroes a hold nothing is behind. `apply: false` only reports (per size: on the shelf now → after).
 *
 * Run it right after the backend deploys, in a quiet minute, with a backup taken first. An order taken while it runs is
 * already held by the new code; the final check reports any size still off so it can simply be run again.
 */
export const backfillReserved = async ({ apply = false } = {}) => {
  const open = await Order.collection
    .find(
      { status: { $in: BEFORE_DISPATCH } },
      { projection: { items: 1, stockReserved: 1, business: 1 } }
    )
    .toArray();

  const wanted = new Map(); // "product:variant" → pieces on open orders
  for (const order of open) {
    for (const item of order.items ?? []) {
      const key = `${item.product}:${item.variantId}`;
      wanted.set(key, (wanted.get(key) ?? 0) + item.quantity);
    }
  }

  const sizes = [];
  const touched = new Set([...wanted.keys()].map(key => key.split(':')[0]));
  const holding = await Product.collection
    // $elemMatch: on an array field a bare $nin means "NO size is 0", which skips a product with one ghost and one clean size.
    .find(
      { variants: { $elemMatch: { reserved: { $exists: true, $ne: 0 } } } },
      { projection: { _id: 1 } }
    )
    .toArray();
  for (const p of holding) touched.add(String(p._id));

  const products = await Product.collection
    .find({ _id: { $in: [...touched].map(id => new mongoose.Types.ObjectId(id)) } })
    .toArray();
  for (const product of products) {
    product.variants.forEach((variant, index) => {
      const target = wanted.get(`${product._id}:${variant._id}`) ?? 0;
      const current = variant.reserved ?? 0;
      if (target !== current) {
        sizes.push({
          product: product._id,
          business: product.business,
          name: product.name,
          label: variant.label,
          index,
          before: variant.stock + current,
          after: variant.stock + target,
          current,
          target
        });
      }
    });
  }

  const unflagged = open.filter(o => !o.stockReserved);
  const report = { openOrders: open.length, ordersToFlag: unflagged.length, sizes, applied: apply };
  if (!apply) return report;

  for (const [productId, group] of Map.groupBy(sizes, s => String(s.product))) {
    const product = products.find(p => String(p._id) === productId);
    const sets = Object.fromEntries(group.map(s => [`variants.${s.index}.reserved`, s.target]));
    const reservedAfter = product.variants.map((v, i) => {
      const changed = group.find(s => s.index === i);
      return changed ? changed.target : (v.reserved ?? 0);
    });
    await Product.collection.updateOne(
      { _id: product._id },
      { $set: { ...sets, totalReserved: reservedAfter.reduce((a, b) => a + b, 0) } }
    );
  }
  if (unflagged.length > 0) {
    await Order.collection.updateMany(
      { _id: { $in: unflagged.map(o => o._id) } },
      { $set: { stockReserved: true } }
    );
  }

  // A final look: an order taken while this ran would leave a size off — say so, and it can be run again.
  const again = await backfillReserved({ apply: false });
  report.stillOff = again.sizes.length;
  return report;
};

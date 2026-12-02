import assert from 'node:assert/strict';
import Order from '../../models/Order.js';
import Product from '../../models/Product.js';
import { BEFORE_DISPATCH } from '../../utils/constants.js';

/** The three numbers of one size, in plain words: free to sell, on orders, on the shelf. */
export const numbers = async (product, index = 0) => {
  const p = await Product.findById(product._id);
  const v = p.variants[index];
  return {
    free: v.stock,
    onOrders: v.reserved ?? 0,
    shelf: v.stock + (v.reserved ?? 0),
    total: p.totalStock,
    totalReserved: p.totalReserved ?? 0
  };
};

/**
 * The rule the whole round rests on: for every size, `reserved` is exactly the pieces on orders that are OPEN and flagged as
 * holding them — nothing more (a piece held for an order that left is a ghost), nothing less (a piece promised twice).
 * Also the denormalised totals, and that no flagged order has left the open states.
 */
export const assertInvariant = async business => {
  const flagged = await Order.find({ business, stockReserved: true });
  for (const order of flagged) {
    assert.ok(
      BEFORE_DISPATCH.includes(order.status),
      `#${order.orderNumber} is ${order.status} but still holds stock`
    );
  }
  for (const product of await Product.find({ business })) {
    let sumReserved = 0;
    for (const variant of product.variants) {
      const expected = flagged
        .flatMap(o => o.items)
        .filter(
          i =>
            String(i.product) === String(product._id) && String(i.variantId) === String(variant._id)
        )
        .reduce((sum, i) => sum + i.quantity, 0);
      assert.equal(variant.reserved ?? 0, expected, `${product.name} ${variant.label}: on orders`);
      assert.ok((variant.reserved ?? 0) >= 0, 'nothing is held below zero');
      sumReserved += variant.reserved ?? 0;
    }
    assert.equal(
      product.totalReserved ?? 0,
      sumReserved,
      `${product.name}: totalReserved follows the sizes`
    );
  }
};

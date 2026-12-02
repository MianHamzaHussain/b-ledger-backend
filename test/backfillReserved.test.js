import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  connect,
  clear,
  disconnect,
  makeBusiness,
  makeProduct,
  makeParty,
  runHandler
} from './helpers/db.js';
import { numbers, assertInvariant } from './helpers/stockInvariant.js';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import { createOrder, updateOrderStatus } from '../controllers/orderController.js';
import { orderCreateSchema, orderStatusSchema } from '../schemas/orders.js';
import { backfillReserved } from '../utils/backfillReserved.js';

/**
 * The one-off that converts open orders taken BEFORE the hold rule: their pieces were already off free-to-sell but nothing
 * was held, so "on the shelf" read too low. It must change nothing it should not, change it exactly once, and leave every
 * order able to be dispatched or cancelled correctly afterwards.
 */
before(connect);
after(disconnect);
afterEach(clear);

let seq = 0;
const make = async () => {
  const biz = await makeBusiness({ name: `Backfill ${(seq += 1)}` });
  const product = await makeProduct(biz._id, [
    { label: 'M', costPrice: 1000, salePrice: 3000, stock: 10 },
    { label: 'L', costPrice: 1000, salePrice: 3000, stock: 10 }
  ]);
  const courier = await makeParty(biz._id, 'courier');
  return { biz, product, courier };
};
const place = async (ctx, index, quantity) =>
  Order.findById(
    (
      await runHandler(createOrder, {
        body: orderCreateSchema.parse({
          business: String(ctx.biz._id),
          customerName: 'Hina',
          contactNumber: '03001112222',
          items: [
            {
              product: String(ctx.product._id),
              variantId: String(ctx.product.variants[index]._id),
              quantity,
              unitPrice: 3000
            }
          ]
        })
      })
    ).body.data._id
  );

/** Put an order back in the state it had before the rule: pieces off `stock`, nothing held, no flag. */
const makeLegacy = async (ctx, order) => {
  await Order.updateOne({ _id: order._id }, { stockReserved: false });
  const i = ctx.product.variants.findIndex(v => String(v._id) === String(order.items[0].variantId));
  await Product.updateOne(
    { _id: ctx.product._id },
    {
      $inc: {
        [`variants.${i}.reserved`]: -order.items[0].quantity,
        totalReserved: -order.items[0].quantity
      }
    }
  );
};

test('a dry run changes nothing and says, for each size, the shelf now and after', async () => {
  const ctx = await make();
  await makeLegacy(ctx, await place(ctx, 0, 2));
  await makeLegacy(ctx, await place(ctx, 0, 3));
  assert.deepEqual(await numbers(ctx.product), {
    free: 5,
    onOrders: 0,
    shelf: 5,
    total: 15,
    totalReserved: 0
  });

  const report = await backfillReserved({ apply: false });
  assert.equal(report.openOrders, 2);
  assert.equal(report.ordersToFlag, 2);
  assert.equal(report.sizes.length, 1);
  assert.deepEqual(
    [report.sizes[0].label, report.sizes[0].before, report.sizes[0].after],
    ['M', 5, 10],
    'the shelf really holds 10: 5 free to sell and 5 promised'
  );
  assert.deepEqual(await numbers(ctx.product), {
    free: 5,
    onOrders: 0,
    shelf: 5,
    total: 15,
    totalReserved: 0
  });
  assert.equal(await Order.countDocuments({ stockReserved: true }), 0);
});

test('apply counts the open orders in, flags them, leaves free-to-sell alone — and a second run finds nothing', async () => {
  const ctx = await make();
  await makeLegacy(ctx, await place(ctx, 0, 2));
  await makeLegacy(ctx, await place(ctx, 1, 4));
  // An order already taken under the new rule is left exactly as it is.
  await place(ctx, 0, 1);

  const report = await backfillReserved({ apply: true });
  assert.equal(report.ordersToFlag, 2);
  assert.equal(report.stillOff, 0);
  assert.deepEqual(await numbers(ctx.product, 0), {
    free: 7,
    onOrders: 3,
    shelf: 10,
    total: 13,
    totalReserved: 7
  });
  assert.deepEqual(await numbers(ctx.product, 1), {
    free: 6,
    onOrders: 4,
    shelf: 10,
    total: 13,
    totalReserved: 7
  });
  assert.equal(await Order.countDocuments({ stockReserved: true }), 3);
  await assertInvariant(ctx.biz._id);

  const again = await backfillReserved({ apply: true });
  assert.equal(again.sizes.length, 0);
  assert.equal(again.ordersToFlag, 0);
  assert.deepEqual(await numbers(ctx.product, 0), {
    free: 7,
    onOrders: 3,
    shelf: 10,
    total: 13,
    totalReserved: 7
  });
});

test('after the migration an old order dispatches and cancels exactly like a new one', async () => {
  const ctx = await make();
  const toSend = await place(ctx, 0, 2);
  const toCancel = await place(ctx, 0, 3);
  await makeLegacy(ctx, toSend);
  await makeLegacy(ctx, toCancel);
  await backfillReserved({ apply: true });

  await runHandler(updateOrderStatus, {
    resource: await Order.findById(toSend._id),
    body: orderStatusSchema.parse({
      status: 'dispatched',
      courier: String(ctx.courier._id),
      trackingId: 'OLD1'
    })
  });
  assert.deepEqual(await numbers(ctx.product), {
    free: 5,
    onOrders: 3,
    shelf: 8,
    total: 15,
    totalReserved: 3
  });
  await runHandler(updateOrderStatus, {
    resource: await Order.findById(toCancel._id),
    body: orderStatusSchema.parse({ status: 'cancelled' })
  });
  assert.deepEqual(await numbers(ctx.product), {
    free: 8,
    onOrders: 0,
    shelf: 8,
    total: 18,
    totalReserved: 0
  });
  await assertInvariant(ctx.biz._id);
});

test('a hold nothing is behind is zeroed (a ghost), and orders that are not open are never counted', async () => {
  const ctx = await make();
  const sent = await place(ctx, 0, 2);
  await runHandler(updateOrderStatus, {
    resource: sent,
    body: orderStatusSchema.parse({
      status: 'dispatched',
      courier: String(ctx.courier._id),
      trackingId: 'T9'
    })
  });
  // Something left a hold behind with no open order behind it.
  await Product.updateOne(
    { _id: ctx.product._id },
    { $set: { 'variants.0.reserved': 5, totalReserved: 5 } }
  );

  const report = await backfillReserved({ apply: true });
  assert.equal(report.sizes.length, 1);
  assert.deepEqual([report.sizes[0].current, report.sizes[0].target], [5, 0]);
  assert.deepEqual(await numbers(ctx.product), {
    free: 8,
    onOrders: 0,
    shelf: 8,
    total: 18,
    totalReserved: 0
  });
  await assertInvariant(ctx.biz._id);
});

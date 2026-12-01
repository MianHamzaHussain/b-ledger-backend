import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  connect,
  clear,
  disconnect,
  makeBusiness,
  makeProduct,
  makeParty,
  runHandler,
  userId
} from './helpers/db.js';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import Brand from '../models/Brand.js';
import '../models/Category.js';
import { createOrder, updateOrderStatus } from '../controllers/orderController.js';
import { createBrand, updateBrand } from '../controllers/brandController.js';
import { getBrandSales } from '../controllers/financeController.js';
import { orderCreateSchema, orderStatusSchema } from '../schemas/orders.js';
import { brandUpdateSchema } from '../schemas/brands.js';
import { voidOrder } from '../utils/voidOrder.js';

/**
 * Sales by brand: delivered orders only (the same definition as the product report), each line under its own brand, a
 * parcel with two brands counted under both, lines with no brand as one "No brand" row, and cost / profit only for
 * someone who may see costs.
 */
before(connect);
after(disconnect);
afterEach(clear);

const addBrand = async (biz, name) =>
  (await runHandler(createBrand, { body: { business: String(biz._id), name } })).body.data;

async function setup() {
  const biz = await makeBusiness();
  const suit = await makeProduct(biz._id, [
    { label: 'M', costPrice: 1000, salePrice: 3000, stock: 50 }
  ]);
  const serum = await makeProduct(biz._id, [
    { label: 'One', costPrice: 200, salePrice: 900, stock: 50 }
  ]);
  const loose = await makeProduct(biz._id, [
    { label: 'One', costPrice: 50, salePrice: 100, stock: 50 }
  ]);
  await Product.updateOne({ _id: suit._id }, { name: 'Lawn Suit' });
  await Product.updateOne({ _id: serum._id }, { name: 'Serum' });
  await Product.updateOne({ _id: loose._id }, { name: 'Loose' });
  const qam = await addBrand(biz, 'Qam Style');
  const glow = await addBrand(biz, 'Glow');
  await Product.updateOne({ _id: suit._id }, { brand: qam._id });
  await Product.updateOne({ _id: serum._id }, { brand: glow._id });
  const courier = await makeParty(biz._id, 'courier');
  return { biz, suit, serum, loose, qam, glow, courier };
}

const line = (product, quantity, unitPrice) => ({
  product: String(product._id),
  variantId: String(product.variants[0]._id),
  quantity,
  unitPrice
});
const setStatus = (order, body) =>
  runHandler(updateOrderStatus, { resource: order, body: orderStatusSchema.parse(body) }).then(r =>
    Order.findById(r.body.data._id)
  );
let seq = 0;
const place = async (ctx, items) =>
  Order.findById(
    (
      await runHandler(createOrder, {
        body: orderCreateSchema.parse({
          business: String(ctx.biz._id),
          customerName: 'Hina',
          contactNumber: '03001112222',
          items
        })
      })
    ).body.data._id
  );
const deliver = async (ctx, items) => {
  seq += 1;
  const order = await place(ctx, items);
  const sent = await setStatus(order, {
    status: 'dispatched',
    courier: String(ctx.courier._id),
    trackingId: `TRK${seq}`
  });
  return setStatus(sent, { status: 'delivered', deliveryCharge: 100 });
};

const ask = async (ctx, { costs = true, query = {} } = {}) =>
  (
    await runHandler(getBrandSales, {
      query: { business: String(ctx.biz._id), ...query },
      accessFilter: {},
      user: {
        id: userId,
        role: { fullAccess: costs }
      }
    })
  ).body.data;

test('each brand’s pieces, sales, cost and profit; a mixed parcel counts under both; no brand is one row, last', async () => {
  const ctx = await setup();
  await deliver(ctx, [line(ctx.suit, 2, 3000)]); // Qam 6,000, cost 2,000
  await deliver(ctx, [line(ctx.serum, 3, 900), line(ctx.suit, 1, 3000)]); // Glow 2,700 / Qam 3,000
  await deliver(ctx, [line(ctx.loose, 5, 100)]); // no brand, 500

  const rows = await ask(ctx);
  assert.deepEqual(
    rows.map(r => [r.name, r.quantity, r.revenue, r.cost, r.profit]),
    [
      ['Qam Style', 3, 9000, 3000, 6000],
      ['Glow', 3, 2700, 600, 2100],
      ['No brand', 5, 500, 250, 250]
    ]
  );
  assert.equal(rows.at(-1).brand, null);
});

test('only delivered orders count: a returned, cancelled, dispatched or taken-back order does not', async () => {
  const ctx = await setup();
  await deliver(ctx, [line(ctx.suit, 1, 3000)]);

  const returned = await setStatus(
    await setStatus(await place(ctx, [line(ctx.suit, 4, 3000)]), {
      status: 'dispatched',
      courier: String(ctx.courier._id),
      trackingId: 'TRK-R'
    }),
    { status: 'returned', deliveryCharge: 100 }
  );
  assert.equal(returned.status, 'returned');
  await setStatus(await place(ctx, [line(ctx.suit, 4, 3000)]), { status: 'cancelled' });
  await setStatus(await place(ctx, [line(ctx.suit, 4, 3000)]), {
    status: 'dispatched',
    courier: String(ctx.courier._id),
    trackingId: 'TRK-D'
  });
  const mistaken = await deliver(ctx, [line(ctx.suit, 7, 3000)]);
  await voidOrder(await Order.findById(mistaken._id), { reason: 'Entered by mistake', userId });

  const rows = await ask(ctx);
  assert.deepEqual(
    rows.map(r => [r.name, r.quantity, r.revenue]),
    [['Qam Style', 1, 3000]]
  );
});

test('a renamed brand shows once, under its current name; a brand with no record keeps the name it was sold under', async () => {
  const ctx = await setup();
  await deliver(ctx, [line(ctx.suit, 1, 3000)]);
  await runHandler(updateBrand, {
    resource: await Brand.findById(ctx.qam._id),
    user: { id: userId },
    body: brandUpdateSchema.parse({ name: 'Qam Style Lawn' })
  });
  await deliver(ctx, [line(ctx.suit, 1, 3000)]);

  let rows = await ask(ctx);
  assert.deepEqual(
    rows.map(r => [r.name, r.quantity]),
    [['Qam Style Lawn', 2]],
    'one row, today’s name'
  );

  await Brand.deleteOne({ _id: ctx.qam._id });
  rows = await ask(ctx);
  assert.equal(rows.length, 1);
  assert.ok(
    ['Qam Style', 'Qam Style Lawn'].includes(rows[0].name),
    'falls back to a name the lines saved'
  );
});

test('cost and profit are left out for someone who may not see costs; the sales are not', async () => {
  const ctx = await setup();
  await deliver(ctx, [line(ctx.suit, 1, 3000)]);
  const rows = await ask(ctx, { costs: false });
  assert.deepEqual(Object.keys(rows[0]).sort(), ['brand', 'name', 'quantity', 'revenue']);
  assert.equal(rows[0].revenue, 3000);
});

test('a business outside your scope is not found, and a business is required', async () => {
  const ctx = await setup();
  await assert.rejects(
    runHandler(getBrandSales, {
      query: { business: String(ctx.biz._id) },
      accessFilter: { business: { $in: [] } },
      user: { id: userId, role: { fullAccess: true } }
    }),
    /Business not found/
  );
  await assert.rejects(
    runHandler(getBrandSales, {
      query: {},
      accessFilter: {},
      user: { id: userId, role: { fullAccess: true } }
    }),
    /Select a business/
  );
});

test('the dates narrow it like the product report does', async () => {
  const ctx = await setup();
  const old = await deliver(ctx, [line(ctx.suit, 1, 3000)]);
  // createdAt is immutable through Mongoose, so backdate it on the raw collection.
  await Order.collection.updateOne(
    { _id: old._id },
    { $set: { createdAt: new Date('2026-01-10T08:00:00Z') } }
  );
  await deliver(ctx, [line(ctx.serum, 1, 900)]);

  const january = await ask(ctx, { query: { from: '2026-01-01', to: '2026-01-31' } });
  assert.deepEqual(
    january.map(r => r.name),
    ['Qam Style']
  );
  const all = await ask(ctx);
  assert.equal(all.length, 2);
});

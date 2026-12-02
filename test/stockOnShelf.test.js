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
import { numbers, assertInvariant } from './helpers/stockInvariant.js';
import { admin, fakePostex, restoreFetch, setupOrder, dispatchBooked } from './helpers/courier.js';
import {
  setup as exchangeSetup,
  shakira,
  swap,
  lineOf,
  item as exchangeItem
} from './helpers/exchange.js';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import Customer from '../models/Customer.js';
import {
  createOrder,
  updateOrder,
  updateOrderStatus,
  cancelCourierParcel
} from '../controllers/orderController.js';
import { orderCreateSchema, orderStatusSchema } from '../schemas/orders.js';
import { voidOrder } from '../utils/voidOrder.js';
import { clearCityCache } from '../utils/couriers/booking.js';

/**
 * Round 20: an open order HOLDS its pieces, they leave the shelf at DISPATCH. Three numbers — on the shelf (`stock + reserved`),
 * on orders (`reserved`), free to sell (`stock`). Every flow below asserts all three, and the invariant (`reserved` = exactly
 * the pieces on open, flagged orders) after each one.
 */
before(connect);
after(disconnect);
afterEach(async () => {
  restoreFetch();
  clearCityCache();
  await clear();
});

let seq = 0;

async function ctxFor({ stock = 10, allowOversell = false } = {}) {
  const biz = await makeBusiness({ name: `Stock Shop ${(seq += 1)}` });
  const product = await makeProduct(biz._id, [
    { label: 'M', costPrice: 1000, salePrice: 3000, stock },
    { label: 'L', costPrice: 1000, salePrice: 3000, stock }
  ]);
  if (allowOversell) await Product.updateOne({ _id: product._id }, { allowOversell: true });
  const courier = await makeParty(biz._id, 'courier');
  return { biz, product: await Product.findById(product._id), courier };
}

const line = (ctx, index = 0, quantity = 2) => ({
  product: String(ctx.product._id),
  variantId: String(ctx.product.variants[index]._id),
  quantity,
  unitPrice: 3000
});
const place = async (ctx, items, extra = {}) =>
  Order.findById(
    (
      await runHandler(createOrder, {
        body: orderCreateSchema.parse({
          business: String(ctx.biz._id),
          customerName: 'Hina',
          contactNumber: '03001112222',
          items,
          ...extra
        })
      })
    ).body.data._id
  );
const setStatus = (order, body) =>
  runHandler(updateOrderStatus, { resource: order, body: orderStatusSchema.parse(body) }).then(r =>
    Order.findById(r.body.data._id)
  );
const dispatch = (ctx, order) =>
  setStatus(order, {
    status: 'dispatched',
    courier: String(ctx.courier._id),
    trackingId: `T${(seq += 1)}`
  });
const nums = (ctx, i = 0) => numbers(ctx.product, i);

test('taking an order holds its pieces: free to sell drops, the shelf does not; dispatch takes them off the shelf; delivery changes nothing', async () => {
  const ctx = await ctxFor();
  assert.deepEqual(await nums(ctx), {
    free: 10,
    onOrders: 0,
    shelf: 10,
    total: 20,
    totalReserved: 0
  });

  let order = await place(ctx, [line(ctx)]);
  assert.equal(order.stockReserved, true);
  assert.deepEqual(await nums(ctx), {
    free: 8,
    onOrders: 2,
    shelf: 10,
    total: 18,
    totalReserved: 2
  });
  await assertInvariant(ctx.biz._id);

  order = await dispatch(ctx, order);
  assert.equal(order.stockReserved, false, 'dispatch ends the hold');
  assert.deepEqual(await nums(ctx), {
    free: 8,
    onOrders: 0,
    shelf: 8,
    total: 18,
    totalReserved: 0
  });
  await assertInvariant(ctx.biz._id);

  await setStatus(order, { status: 'delivered', deliveryCharge: 200 });
  assert.deepEqual(await nums(ctx), {
    free: 8,
    onOrders: 0,
    shelf: 8,
    total: 18,
    totalReserved: 0
  });
  await assertInvariant(ctx.biz._id);
});

test('every open status holds the same way: created, pending, confirmed and booked', async () => {
  const ctx = await ctxFor();
  const created = await place(ctx, [line(ctx, 0, 1)]);
  await setStatus(await place(ctx, [line(ctx, 0, 1)]), { status: 'pending' });
  await setStatus(await place(ctx, [line(ctx, 0, 1)]), { status: 'confirmed' });
  const tomorrow = new Date(Date.now() + 86_400_000 * 2).toISOString().slice(0, 10);
  const booked = await place(ctx, [line(ctx, 0, 1)], { bookedFor: tomorrow });
  assert.equal(booked.status, 'booked');
  assert.deepEqual(await nums(ctx), {
    free: 6,
    onOrders: 4,
    shelf: 10,
    total: 16,
    totalReserved: 4
  });
  await assertInvariant(ctx.biz._id);

  // Booked → released to Created: still open, nothing moves.
  await setStatus(booked, { status: 'created' });
  await setStatus(created, { status: 'pending' });
  assert.deepEqual(await nums(ctx), {
    free: 6,
    onOrders: 4,
    shelf: 10,
    total: 16,
    totalReserved: 4
  });
  await assertInvariant(ctx.biz._id);
});

test('cancelling an open order ends its hold; reopening holds it again', async () => {
  const ctx = await ctxFor();
  let order = await place(ctx, [line(ctx)]);
  order = await setStatus(order, { status: 'cancelled' });
  assert.equal(order.stockReserved, false);
  assert.deepEqual(await nums(ctx), {
    free: 10,
    onOrders: 0,
    shelf: 10,
    total: 20,
    totalReserved: 0
  });

  order = await setStatus(order, { status: 'created' });
  assert.equal(order.stockReserved, true);
  assert.deepEqual(await nums(ctx), {
    free: 8,
    onOrders: 2,
    shelf: 10,
    total: 18,
    totalReserved: 2
  });
  await assertInvariant(ctx.biz._id);
});

const edit = async (order, items) =>
  Order.findById(
    (
      await runHandler(updateOrder, {
        resource: await Order.findById(order._id),
        user: { id: userId },
        body: orderCreateSchema.parse({
          business: String(order.business),
          customerName: 'Hina',
          contactNumber: '03001112222',
          items
        })
      })
    ).body.data._id
  );

test('editing an open order: more pieces, another size — exact on both sizes; a refused edit leaves everything as it was', async () => {
  const ctx = await ctxFor();
  const order = await place(ctx, [line(ctx, 0, 2)]);

  await edit(order, [line(ctx, 0, 3)]);
  assert.deepEqual(await nums(ctx, 0), {
    free: 7,
    onOrders: 3,
    shelf: 10,
    total: 17,
    totalReserved: 3
  });

  await edit(order, [line(ctx, 1, 4)]);
  assert.deepEqual(await nums(ctx, 0), {
    free: 10,
    onOrders: 0,
    shelf: 10,
    total: 16,
    totalReserved: 4
  });
  assert.deepEqual(await nums(ctx, 1), {
    free: 6,
    onOrders: 4,
    shelf: 10,
    total: 16,
    totalReserved: 4
  });
  await assertInvariant(ctx.biz._id);

  // More than is free to sell, on an article that does not keep selling: refused, nothing changes.
  const before = [await nums(ctx, 0), await nums(ctx, 1)];
  await assert.rejects(edit(order, [line(ctx, 1, 11)]), /Not enough stock/);
  assert.deepEqual(
    [await nums(ctx, 0), await nums(ctx, 1)],
    before,
    'the old hold is restored exactly'
  );
  assert.equal((await Order.findById(order._id)).items[0].quantity, 4);
  await assertInvariant(ctx.biz._id);
});

test('an edit to a blocked number is refused before any stock moves — the screen asks and sends again, so nothing may drift', async () => {
  const ctx = await ctxFor();
  const order = await place(ctx, [line(ctx, 0, 2)]);
  await Customer.create({
    business: ctx.biz._id,
    name: 'Blocked Buyer',
    phone: '03009998888',
    isBlocked: true,
    blockedReason: 'refused three parcels',
    createdBy: userId
  });
  const toBlocked = async confirmBlocked =>
    runHandler(updateOrder, {
      resource: await Order.findById(order._id),
      user: { id: userId },
      body: {
        ...orderCreateSchema.parse({
          business: String(ctx.biz._id),
          customerName: 'Blocked Buyer',
          contactNumber: '03009998888',
          items: [line(ctx, 1, 3)]
        }),
        ...(confirmBlocked ? { confirmBlocked: true } : {})
      }
    });
  const before = [await nums(ctx, 0), await nums(ctx, 1)];

  await assert.rejects(toBlocked(false), /blocked/);
  assert.deepEqual([await nums(ctx, 0), await nums(ctx, 1)], before, 'the refusal moved nothing');
  await assertInvariant(ctx.biz._id);

  await toBlocked(true);
  assert.equal((await nums(ctx, 0)).onOrders, 0);
  assert.equal((await nums(ctx, 1)).onOrders, 3);
  await assertInvariant(ctx.biz._id);
});

test('two orders racing for the last free piece: exactly one is taken, the other is refused', async () => {
  const ctx = await ctxFor({ stock: 1 });
  const results = await Promise.allSettled([
    place(ctx, [line(ctx, 0, 1)]),
    place(ctx, [line(ctx, 0, 1)])
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(await Order.countDocuments(), 1);
  assert.deepEqual(await nums(ctx), { free: 0, onOrders: 1, shelf: 1, total: 1, totalReserved: 1 });
  await assertInvariant(ctx.biz._id);
});

test('keep selling when out of stock: free to sell goes short, the shelf never goes below what is physically there', async () => {
  const ctx = await ctxFor({ stock: 2, allowOversell: true });
  const order = await place(ctx, [line(ctx, 0, 3)]);
  // 2 on the shelf, 3 promised: 1 short. The shelf still reads 2.
  assert.deepEqual(await nums(ctx), {
    free: -1,
    onOrders: 3,
    shelf: 2,
    total: 1,
    totalReserved: 3
  });
  assert.ok((await nums(ctx)).shelf >= 0);

  // New stock fills the shortage first: +2 free → 1 free, 4 on the shelf.
  await Product.updateOne(
    { _id: ctx.product._id, 'variants._id': ctx.product.variants[0]._id },
    { $inc: { 'variants.$.stock': 2, totalStock: 2 } }
  );
  assert.deepEqual(await nums(ctx), { free: 1, onOrders: 3, shelf: 4, total: 3, totalReserved: 3 });
  await dispatch(ctx, order);
  assert.deepEqual(await nums(ctx), { free: 1, onOrders: 0, shelf: 1, total: 3, totalReserved: 0 });
  await assertInvariant(ctx.biz._id);
});

test('a parcel that came back (returned) puts its pieces back on the shelf and on sale; nothing is held', async () => {
  const ctx = await ctxFor();
  const order = await dispatch(ctx, await place(ctx, [line(ctx)]));
  assert.deepEqual(await nums(ctx), {
    free: 8,
    onOrders: 0,
    shelf: 8,
    total: 18,
    totalReserved: 0
  });
  await setStatus(order, { status: 'returned', deliveryCharge: 150 });
  assert.deepEqual(await nums(ctx), {
    free: 10,
    onOrders: 0,
    shelf: 10,
    total: 20,
    totalReserved: 0
  });
  await assertInvariant(ctx.biz._id);
});

test('a walk-in counter sale leaves the shelf at once and holds nothing', async () => {
  const ctx = await ctxFor();
  const cash = (await import('../utils/chartOfAccounts.js')).accountByCode;
  const { CODES } = await import('../utils/chartOfAccounts.js');
  const account = await cash(ctx.biz._id, CODES.CASH);
  const order = await place(ctx, [line(ctx, 0, 2)], {
    source: 'walk-in',
    advanceAmount: 6000,
    advanceAccount: String(account._id)
  });
  assert.equal(order.status, 'delivered');
  assert.equal(order.stockReserved, false);
  assert.deepEqual(await nums(ctx), {
    free: 8,
    onOrders: 0,
    shelf: 8,
    total: 18,
    totalReserved: 0
  });
  await assertInvariant(ctx.biz._id);
});

test('taking back an order: an open one just ends its hold, a delivered one puts its pieces back — both as if it never was', async () => {
  const ctx = await ctxFor();
  const open = await place(ctx, [line(ctx, 0, 2)]);
  await voidOrder(await Order.findById(open._id), { reason: 'mistake', userId });
  assert.deepEqual(await nums(ctx), {
    free: 10,
    onOrders: 0,
    shelf: 10,
    total: 20,
    totalReserved: 0
  });
  assert.equal((await Order.findById(open._id)).stockReserved, false);

  const sent = await setStatus(await dispatch(ctx, await place(ctx, [line(ctx, 0, 3)])), {
    status: 'delivered',
    deliveryCharge: 100
  });
  assert.deepEqual(await nums(ctx), {
    free: 7,
    onOrders: 0,
    shelf: 7,
    total: 17,
    totalReserved: 0
  });
  await voidOrder(await Order.findById(sent._id), { reason: 'mistake', userId });
  assert.deepEqual(await nums(ctx), {
    free: 10,
    onOrders: 0,
    shelf: 10,
    total: 20,
    totalReserved: 0
  });
  await assertInvariant(ctx.biz._id);
});

test('a swap’s replacement holds its pieces like any open order; the old item comes back as free stock when received', async () => {
  const ctx = await exchangeSetup();
  const original = await shakira(ctx);
  const replacement = await swap(ctx, original, {
    lines: [{ line: lineOf(original, 0), quantity: 1 }],
    items: [exchangeItem(ctx, 'S', 20000)],
    deliveryCharge: 300
  });
  assert.equal(replacement.stockReserved, true);
  const s = (await Product.findById(ctx.product._id)).variants.find(v => v.label === 'S');
  assert.equal(s.reserved, 1);
  await assertInvariant(ctx.biz._id);
});

test('a parcel cancelled at the courier before pickup: with "reopen" the pieces are held again, without it they come back as free stock', async () => {
  fakePostex({});
  const made = await setupOrder();
  const product = { _id: made.order.items[0].product };
  assert.deepEqual(await numbers(product), {
    free: 48,
    onOrders: 2,
    shelf: 50,
    total: 48,
    totalReserved: 2
  });
  await dispatchBooked(made.order, made.courier);
  assert.deepEqual(await numbers(product), {
    free: 48,
    onOrders: 0,
    shelf: 48,
    total: 48,
    totalReserved: 0
  });

  await runHandler(cancelCourierParcel, {
    user: admin,
    resource: await Order.findById(made.order._id),
    body: { reopen: true }
  });
  const back = await Order.findById(made.order._id);
  assert.equal(back.status, 'confirmed');
  assert.equal(back.stockReserved, true);
  assert.deepEqual(await numbers(product), {
    free: 48,
    onOrders: 2,
    shelf: 50,
    total: 48,
    totalReserved: 2
  });
  await assertInvariant(made.biz._id);

  // Dispatch again, then cancel WITHOUT reopen: it becomes Returned and the pieces are free to sell again.
  await dispatchBooked(await Order.findById(made.order._id), made.courier);
  await runHandler(cancelCourierParcel, {
    user: admin,
    resource: await Order.findById(made.order._id)
  });
  assert.equal((await Order.findById(made.order._id)).status, 'returned');
  assert.deepEqual(await numbers(product), {
    free: 50,
    onOrders: 0,
    shelf: 50,
    total: 50,
    totalReserved: 0
  });
  await assertInvariant(made.biz._id);
});

test('an order taken BEFORE this rule (no flag, pieces already off free-to-sell) never takes anything off the hold', async () => {
  const ctx = await ctxFor();
  // Rebuild the old state by hand: stock already taken, nothing held, no flag.
  const old = await place(ctx, [line(ctx, 0, 2)]);
  await Order.updateOne({ _id: old._id }, { stockReserved: false });
  await Product.updateOne(
    { _id: ctx.product._id },
    { $set: { 'variants.0.reserved': 0, totalReserved: 0 } }
  );
  assert.deepEqual(await nums(ctx), {
    free: 8,
    onOrders: 0,
    shelf: 8,
    total: 18,
    totalReserved: 0
  });

  // Dispatch: nothing to take off the hold, nothing goes negative.
  const sent = await dispatch(ctx, await Order.findById(old._id));
  assert.equal(sent.stockReserved, false);
  assert.deepEqual(await nums(ctx), {
    free: 8,
    onOrders: 0,
    shelf: 8,
    total: 18,
    totalReserved: 0
  });

  // A second old order, cancelled while open: gives its pieces back plainly.
  const old2 = await place(ctx, [line(ctx, 0, 3)]);
  await Order.updateOne({ _id: old2._id }, { stockReserved: false });
  await Product.updateOne(
    { _id: ctx.product._id },
    { $set: { 'variants.0.reserved': 0, totalReserved: 0 } }
  );
  await setStatus(await Order.findById(old2._id), { status: 'cancelled' });
  assert.deepEqual(await nums(ctx), {
    free: 8,
    onOrders: 0,
    shelf: 8,
    total: 18,
    totalReserved: 0
  });

  // Editing an old open order converts it to a held one.
  const old3 = await place(ctx, [line(ctx, 1, 2)]);
  await Order.updateOne({ _id: old3._id }, { stockReserved: false });
  await Product.updateOne(
    { _id: ctx.product._id },
    { $set: { 'variants.1.reserved': 0, totalReserved: 0 } }
  );
  await edit(old3, [line(ctx, 1, 3)]);
  assert.deepEqual(await nums(ctx, 1), {
    free: 7,
    onOrders: 3,
    shelf: 10,
    total: 15,
    totalReserved: 3
  });
  assert.equal((await Order.findById(old3._id)).stockReserved, true);
});

test('editing an article keeps what is held — the product form must not wipe it', async () => {
  const ctx = await ctxFor();
  await place(ctx, [line(ctx, 0, 2)]);
  const { updateProduct } = await import('../controllers/productController.js');
  await import('../models/Category.js');
  await runHandler(updateProduct, {
    resource: await Product.findById(ctx.product._id),
    user: { id: userId },
    body: {
      name: 'Renamed',
      variants: ctx.product.variants.map(v => ({
        _id: String(v._id),
        label: v.label,
        salePrice: 3100
      }))
    }
  });
  assert.deepEqual(await nums(ctx), {
    free: 8,
    onOrders: 2,
    shelf: 10,
    total: 18,
    totalReserved: 2
  });
  await assertInvariant(ctx.biz._id);
});

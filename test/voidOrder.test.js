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
import Account from '../models/Account.js';
import JournalEntry from '../models/JournalEntry.js';
import PeriodLock from '../models/PeriodLock.js';
import { accountByCode, CODES } from '../utils/chartOfAccounts.js';
import { accountBalance, trialBalance } from '../utils/ledger.js';
import {
  createOrder,
  updateOrderStatus,
  updateOrderPayment,
  addOrderAdvance,
  addOrderRefund,
  deleteOrderMoney,
  refundReturnOrder,
  getVoidPreview,
  voidOrderById,
  partialReturnOrder
} from '../controllers/orderController.js';
import {
  orderCreateSchema,
  orderStatusSchema,
  orderMoneySchema,
  orderRefundReturnSchema,
  orderPartialReturnSchema,
  orderVoidSchema
} from '../schemas/orders.js';
import { voidOrder, voidDeps, planVoid } from '../utils/voidOrder.js';
import { orderSummary } from '../utils/orderSummary.js';
import { customerStats } from '../utils/customerStats.js';
import { hideVoided } from '../middlewares/hideVoided.js';
import { userCan } from '../utils/permissions.js';
import { ownerPermissions } from '../utils/presetRoles.js';

/**
 * Taking an order back — "void". The client's case: a delivered order tapped Paid and then Refund by mistake, which left
 * a refund due that nothing could clear. A void reverses every entry the order made, puts the stock right and keeps the
 * record. The check that matters everywhere below: after the void, every account balance and every shelf count is what it
 * was BEFORE the order was taken.
 */
before(connect);
after(disconnect);
afterEach(async () => {
  voidDeps.beforeStock = async () => {};
  await clear();
});

let seq = 0;

async function setup() {
  const biz = await makeBusiness();
  const product = await makeProduct(biz._id, [
    { label: 'M', costPrice: 1000, salePrice: 3000, stock: 10 }
  ]);
  const courier = await makeParty(biz._id, 'courier');
  const acc = async code => String((await accountByCode(biz._id, code))._id);
  return { biz, product, courier, cash: await acc(CODES.CASH) };
}

/** Every account's balance — compared before the order and after the void. */
const books = async ctx => {
  const out = {};
  for (const account of await Account.find({ business: ctx.biz._id })) {
    out[account.code] = await accountBalance(ctx.biz._id, account._id);
  }
  return out;
};
const stockOf = async ctx => (await Product.findById(ctx.product._id)).variants[0].stock;

const newOrder = async (ctx, extra = {}) => {
  const out = await runHandler(createOrder, {
    body: orderCreateSchema.parse({
      business: String(ctx.biz._id),
      customerName: 'Shakira',
      contactNumber: '03001112222',
      items: [
        {
          product: String(ctx.product._id),
          variantId: String(ctx.product.variants[0]._id),
          quantity: 2,
          unitPrice: 3000
        }
      ],
      ...extra
    })
  });
  return Order.findById(out.body.data._id);
};
const setStatus = (order, body) =>
  runHandler(updateOrderStatus, { resource: order, body: orderStatusSchema.parse(body) }).then(r =>
    Order.findById(r.body.data._id)
  );
const dispatch = (ctx, order) => {
  seq += 1;
  return setStatus(order, {
    status: 'dispatched',
    courier: String(ctx.courier._id),
    trackingId: `TRK${seq}`
  });
};
const deliver = async (ctx, order) =>
  setStatus(await dispatch(ctx, order), { status: 'delivered', deliveryCharge: 200 });
const take = (order, reason = 'Entered wrongly from the sheet') =>
  voidOrder(order, { reason, userId }).then(() => Order.findById(order._id));

/** What a refused void must leave alone: the books, the shelf and the order document. */
const frozen = async (ctx, order) => ({
  books: await books(ctx),
  stock: await stockOf(ctx),
  order: JSON.stringify((await Order.findById(order._id)).toObject()),
  entries: await JournalEntry.countDocuments()
});

test("the client's case: delivered, tapped Paid, then Refund — taking it back clears the refund due and restores everything", async () => {
  const ctx = await setup();
  const before = await books(ctx);
  const shelf = await stockOf(ctx);

  let order = await deliver(ctx, await newOrder(ctx));
  order = (
    await runHandler(updateOrderPayment, { resource: order, body: { paymentStatus: 'paid' } })
  ).body.data;
  order = await Order.findById(order._id);
  order = await Order.findById(
    (
      await runHandler(refundReturnOrder, {
        resource: order,
        body: orderRefundReturnSchema.parse({ returnBy: 'customer' })
      })
    ).body.data._id
  );
  assert.equal(order.status, 'refunded');
  assert.ok(order.refundDuePaisa > 0, 'the mistake left a refund due that nothing could clear');

  const done = await take(order);

  assert.equal(done.status, 'voided');
  assert.equal(done.refundDuePaisa, 0, 'nothing is owed back any more');
  assert.equal(done.voided.reason, 'Entered wrongly from the sheet');
  assert.equal(done.voided.previousStatus, 'refunded');
  assert.equal(String(done.voided.by), String(userId));
  assert.deepEqual(await books(ctx), before, 'every account is as it was before the order');
  assert.equal(await stockOf(ctx), shelf, 'the shelf is as it was');
  assert.equal(done.orderNumber, order.orderNumber, 'the number stays — never reused');
});

test('held orders: stock comes back and an advance is reversed, for every open status', async () => {
  for (const to of [null, 'pending', 'confirmed']) {
    const ctx = await setup();
    const before = await books(ctx);
    let order = await newOrder(ctx, { advanceAmount: 1000, advanceAccount: ctx.cash });
    if (to) order = await setStatus(order, { status: to });
    assert.equal(await stockOf(ctx), 8, 'the order holds two pieces');

    const done = await take(order);

    assert.equal(done.status, 'voided', `${to ?? 'created'} order`);
    assert.equal(await stockOf(ctx), 10);
    assert.deepEqual(await books(ctx), before);
    await clear();
  }
});

test('a delivered order puts its pieces back; a returned, refunded or cancelled one does not put them back twice', async () => {
  // delivered — the goods left with the customer
  let ctx = await setup();
  let before = await books(ctx);
  let done = await take(await deliver(ctx, await newOrder(ctx)));
  assert.equal(await stockOf(ctx), 10);
  assert.deepEqual(await books(ctx), before);
  await clear();

  // returned — the parcel already came back on the shelf
  ctx = await setup();
  before = await books(ctx);
  let order = await setStatus(await dispatch(ctx, await newOrder(ctx)), {
    status: 'returned',
    deliveryCharge: 150
  });
  assert.equal(await stockOf(ctx), 10);
  done = await take(order);
  assert.equal(done.status, 'voided');
  assert.equal(await stockOf(ctx), 10, 'not 12');
  assert.deepEqual(await books(ctx), before, 'the return charge is taken back too');
  await clear();

  // cancelled
  ctx = await setup();
  before = await books(ctx);
  order = await setStatus(await newOrder(ctx), { status: 'cancelled' });
  done = await take(order);
  assert.equal(await stockOf(ctx), 10);
  assert.deepEqual(await books(ctx), before);
});

test('a delivered order with one piece already sent back puts back only the rest', async () => {
  const ctx = await setup();
  const before = await books(ctx);
  const order = await deliver(ctx, await newOrder(ctx)); // two pieces
  const line = String(order.items[0]._id);
  const part = await Order.findById(
    (
      await runHandler(partialReturnOrder, {
        resource: order,
        body: orderPartialReturnSchema.parse({ lines: [{ line, quantity: 1 }] })
      })
    ).body.data._id
  );
  assert.equal(await stockOf(ctx), 9, 'one piece is back from the part return');

  const done = await take(part);

  assert.equal(await stockOf(ctx), 10, 'ten, not eleven');
  assert.deepEqual(await books(ctx), before);
  assert.equal(done.status, 'voided');
});

test('a Paid that was already un-marked is not reversed twice', async () => {
  const ctx = await setup();
  const before = await books(ctx);
  let order = await deliver(ctx, await newOrder(ctx));
  for (const paymentStatus of ['paid', 'unpaid']) {
    await runHandler(updateOrderPayment, { resource: order, body: { paymentStatus } });
    order = await Order.findById(order._id);
  }
  await take(order);
  assert.deepEqual(await books(ctx), before);
});

test('the preview lists what would happen and posts nothing; a refusal comes back as words', async () => {
  const ctx = await setup();
  const order = await deliver(ctx, await newOrder(ctx));
  const snapshot = await frozen(ctx, order);

  const { body } = await runHandler(getVoidPreview, { resource: order });
  assert.equal(body.data.refusal, null);
  assert.ok(body.data.entries.length >= 1);
  assert.equal(body.data.stock.length, 1);
  assert.equal(body.data.stock[0].quantity, 2, 'two pieces go back on the shelf');
  assert.deepEqual(await frozen(ctx, order), snapshot, 'a preview changes nothing');

  const out = await dispatch(ctx, await newOrder(ctx));
  const refused = await planVoid(out);
  assert.match(refused.refusal, /out with the courier/);
  assert.deepEqual(refused.entries, []);
});

test('refusals each name what to do first, and leave the books, shelf and order untouched', async () => {
  const ctx = await setup();
  // Each case makes an order of its own; give the shelf room for all of them.
  await Product.updateOne({ _id: ctx.product._id }, { 'variants.0.stock': 100, totalStock: 100 });
  const mk = async patch => {
    const order = await deliver(ctx, await newOrder(ctx));
    await Order.updateOne({ _id: order._id }, patch);
    return Order.findById(order._id);
  };
  const cases = [
    [async () => dispatch(ctx, await newOrder(ctx)), /out with the courier/],
    [() => mk({ courierSettlement: userId }), /courier's invoice/],
    [() => mk({ 'courierBooking.cprNumber': 'CPR-1' }), /PostEx payment receipt/],
    [() => mk({ exchangedFor: userId }), /exchange/],
    [() => mk({ isSwap: true }), /exchange/],
    [
      () => mk({ customCosts: [{ description: 'Cloth', amountPaisa: 500, paidNow: false }] }),
      /material costs/
    ],
    [
      () =>
        mk({ customerMoney: [{ kind: 'credit', amountPaisa: 100, accountName: 'x', by: userId }] }),
      /kept as credit/
    ]
  ];
  for (const [make, message] of cases) {
    const order = await make();
    const snapshot = await frozen(ctx, order);
    await assert.rejects(voidOrder(order, { reason: 'mistake', userId }), message);
    assert.deepEqual(await frozen(ctx, order), snapshot, `${message} left nothing changed`);
  }
});

test('today inside a locked period waits; an order from a locked week voids, posted today', async () => {
  const ctx = await setup();
  const order = await deliver(ctx, await newOrder(ctx));
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
  await JournalEntry.updateMany({ business: ctx.biz._id }, { date: tenDaysAgo });
  await Order.updateOne({ _id: order._id }, { deliveredAt: tenDaysAgo });
  const lock = await PeriodLock.create({
    business: ctx.biz._id,
    periodEnd: new Date(Date.now() - 5 * 86_400_000),
    lockedBy: userId
  });
  const lockedWeek = await trialBalance(ctx.biz._id, { to: lock.periodEnd });

  const done = await take(order);

  assert.equal(done.status, 'voided', 'an old order still voids');
  const mirrors = await JournalEntry.find({ reversalOf: { $exists: true } });
  assert.ok(mirrors.length > 0);
  assert.ok(
    mirrors.every(m => m.date > lock.periodEnd),
    'the correction lands today, not in the locked week'
  );
  assert.deepEqual(
    await trialBalance(ctx.biz._id, { to: lock.periodEnd }),
    lockedWeek,
    'the locked week is unchanged'
  );

  // …but not while today itself is locked.
  const second = await deliver(ctx, await newOrder(ctx));
  await PeriodLock.create({
    business: ctx.biz._id,
    periodEnd: new Date(Date.now() + 86_400_000),
    lockedBy: userId
  });
  await assert.rejects(voidOrder(second, { reason: 'mistake', userId }), /locked/);
});

test('a second void is refused and reverses nothing; two taps at once make one void', async () => {
  const ctx = await setup();
  const before = await books(ctx);
  const order = await deliver(ctx, await newOrder(ctx));
  const again = await Order.findById(order._id);

  const results = await Promise.allSettled([
    voidOrder(order, { reason: 'one', userId }),
    voidOrder(again, { reason: 'two', userId })
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1, 'exactly one tap wins');
  assert.equal(await stockOf(ctx), 10, 'the shelf moved once');
  assert.deepEqual(await books(ctx), before, 'reversed once, not twice');

  const done = await Order.findById(order._id);
  await assert.rejects(voidOrder(done, { reason: 'three', userId }), /already taken back/);
  assert.deepEqual(await books(ctx), before);
  assert.equal(done.voidingAt, undefined, 'the claim is released');
});

test('a failure half-way undoes everything and the order can be taken back afterwards', async () => {
  const ctx = await setup();
  const before = await books(ctx);
  const order = await deliver(ctx, await newOrder(ctx));
  const snapshot = await frozen(ctx, order);

  voidDeps.beforeStock = async () => {
    throw new Error('disk on fire');
  };
  await assert.rejects(voidOrder(order, { reason: 'mistake', userId }), /disk on fire/);
  const after = await frozen(ctx, order);
  assert.deepEqual(
    { ...after, order: undefined },
    { ...snapshot, order: undefined },
    'books, shelf and entries as before'
  );
  assert.equal((await Order.findById(order._id)).status, 'delivered');
  assert.equal((await Order.findById(order._id)).voidingAt, undefined);

  voidDeps.beforeStock = async () => {};
  await take(await Order.findById(order._id));
  assert.deepEqual(await books(ctx), before);
});

test('a voided order has no money left to touch: refund, advance, payment and removal are all refused', async () => {
  const ctx = await setup();
  const done = await take(await newOrder(ctx, { advanceAmount: 500, advanceAccount: ctx.cash }));
  const before = await books(ctx);
  const row = done.customerMoney[0];
  await assert.rejects(
    runHandler(deleteOrderMoney, { resource: done, params: { rowId: String(row._id) } }),
    /taken back/
  );
  await assert.rejects(
    runHandler(addOrderRefund, {
      resource: done,
      body: orderMoneySchema.parse({ amount: 100, account: ctx.cash })
    }),
    /taken back/
  );
  await assert.rejects(
    runHandler(addOrderAdvance, {
      resource: done,
      body: orderMoneySchema.parse({ amount: 100, account: ctx.cash })
    }),
    /can't take an advance/
  );
  await assert.rejects(
    runHandler(updateOrderPayment, { resource: done, body: { paymentStatus: 'unpaid' } }),
    /taken back/
  );
  await assert.rejects(setStatus(done, { status: 'created' }), /Cannot change status/);
  assert.deepEqual(await books(ctx), before);
});

test('a voided order is left out of the numbers, the customer history and the list; its Shopify ids stay', async () => {
  const ctx = await setup();
  const keep = await deliver(ctx, await newOrder(ctx));
  const gone = await take(await deliver(ctx, await newOrder(ctx)));
  await Order.updateOne(
    { _id: gone._id },
    { shopifyOrderIds: ['gid-1'], clientRef: 'shopify:gid-1' }
  );

  const summary = await orderSummary(ctx.biz._id);
  assert.equal(summary.createdToday, 1);
  assert.equal(summary.deliveredToday, 1);
  assert.equal(summary.byStatus.voided, undefined);
  assert.equal(summary.byStatus.delivered, 1);

  const stats = (await customerStats(ctx.biz._id, [keep.customer])).get(String(keep.customer));
  assert.equal(stats.orders, 1, 'the voided order is not in their history');
  assert.equal(stats.delivered, 1);

  // The list hides it unless asked for.
  const req = { query: {}, accessFilter: { business: { $in: [ctx.biz._id] } } };
  hideVoided(req, {}, () => {});
  const listed = await Order.find(req.accessFilter);
  assert.deepEqual(
    listed.map(o => String(o._id)),
    [String(keep._id)]
  );
  const asked = { query: { status: 'voided' }, accessFilter: { business: { $in: [ctx.biz._id] } } };
  hideVoided(asked, {}, () => {});
  assert.equal((await Order.find(asked.accessFilter)).length, 2, 'the Voided filter shows them');

  const record = await Order.findById(gone._id);
  assert.deepEqual(
    [...record.shopifyOrderIds],
    ['gid-1'],
    'the sync can still see it was brought in — no re-import'
  );
  assert.equal(record.clientRef, 'shopify:gid-1');
});

test('the books still balance after a void, and the reversal says why', async () => {
  const ctx = await setup();
  const done = await take(await deliver(ctx, await newOrder(ctx)), 'Customer never ordered');
  const tb = await trialBalance(ctx.biz._id, {});
  const debit = tb.rows.reduce((s, r) => s + (r.debitPaisa ?? r.debit ?? 0), 0);
  const credit = tb.rows.reduce((s, r) => s + (r.creditPaisa ?? r.credit ?? 0), 0);
  assert.equal(debit, credit);
  const mirror = await JournalEntry.findOne({ reversalOf: { $exists: true } });
  assert.match(
    mirror.memo,
    new RegExp(`Taken back: order ${done.orderNumber} — Customer never ordered`)
  );
  assert.equal(done.statusHistory.at(-1).status, 'voided');
  assert.equal(done.statusHistory.at(-1).note, 'Customer never ordered');
});

test('only a person with the take-back permission may do it; an owner does not get it by default', async () => {
  const ctx = await setup();
  const order = await deliver(ctx, await newOrder(ctx));
  const staff = {
    role: {
      fullAccess: false,
      permissions: [{ resource: 'orders', actions: ['read', 'update'], scope: 'all' }]
    }
  };
  const admin = { role: { fullAccess: true } };
  assert.equal(userCan(staff, 'orders', 'delete'), false);
  assert.equal(userCan(admin, 'orders', 'delete'), true);
  const owner = ownerPermissions().find(p => p.resource === 'orders');
  assert.ok(
    !owner.actions.includes('delete'),
    'a Business Owner is not given it until an Admin chooses to'
  );

  assert.equal(orderVoidSchema.safeParse({}).success, false, 'a reason is required');
  assert.equal(orderVoidSchema.safeParse({ reason: 'x' }).success, false);
  assert.equal(orderVoidSchema.safeParse({ reason: 'Entered wrongly' }).success, true);

  const out = await runHandler(voidOrderById, {
    resource: order,
    user: { id: userId },
    body: orderVoidSchema.parse({ reason: 'Entered wrongly' })
  });
  assert.equal(out.body.data.status, 'voided');
});

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  connect,
  clear,
  disconnect,
  makeBusiness,
  makeProduct,
  runHandler,
  userId
} from './helpers/db.js';
import Order from '../models/Order.js';
import JournalEntry from '../models/JournalEntry.js';
import PeriodLock from '../models/PeriodLock.js';
import '../models/Category.js';
import {
  createOrder,
  updateOrderStatus,
  updateOrderPayment,
  correctTripCost,
  getOrder
} from '../controllers/orderController.js';
import {
  orderCreateSchema,
  orderStatusSchema,
  orderPaymentSchema,
  orderTripCostSchema
} from '../schemas/orders.js';
import { accountByCode, CODES, ensureChart } from '../utils/chartOfAccounts.js';
import { accountBalance } from '../utils/ledger.js';
import { createMoneyAccount } from '../utils/moneyAccounts.js';
import { selfDeliveryDeps } from '../utils/selfDelivery.js';
import { toPaisa } from '../utils/money.js';

/** A self delivery's trip cost: left open at Delivered, added at Mark paid, corrected on the order, guarded. */
const realRemittance = selfDeliveryDeps.postRemittance;
before(connect);
after(disconnect);
afterEach(async () => {
  selfDeliveryDeps.postRemittance = realRemittance;
  await clear();
});

const admin = { id: userId, role: { fullAccess: true } };
const COD = 5000;

let n = 0;
const place = async () => {
  const biz = await makeBusiness({ name: `Trip ${(n += 1)}` });
  await ensureChart(biz._id);
  const product = await makeProduct(biz._id);
  const out = await runHandler(createOrder, {
    user: admin,
    body: orderCreateSchema.parse({
      business: String(biz._id),
      customerName: 'Sana',
      contactNumber: '03004445555',
      items: [
        {
          product: String(product._id),
          variantId: String(product.variants[0]._id),
          quantity: 1,
          unitPrice: COD
        }
      ]
    })
  });
  const bank = await createMoneyAccount(biz._id, { name: 'Meezan', kind: 'bank' }, userId);
  const cash = await accountByCode(biz._id, CODES.CASH);
  return { biz, id: out.body.data._id, bank, cash };
};

const load = ctx => Order.findById(ctx.id);
const move = async (ctx, body) =>
  runHandler(updateOrderStatus, {
    user: admin,
    resource: await load(ctx),
    body: orderStatusSchema.parse(body)
  });
const pay = async (ctx, body) =>
  runHandler(updateOrderPayment, {
    user: admin,
    resource: await load(ctx),
    body: orderPaymentSchema.parse(body)
  });
const correct = async (ctx, body) =>
  runHandler(correctTripCost, {
    user: admin,
    resource: await load(ctx),
    body: orderTripCostSchema.parse(body)
  });
const delivered = async (extra = {}) => {
  const ctx = await place();
  await move(ctx, { status: 'dispatched', selfDelivery: true, deliveredBy: 'Ali' });
  const from = extra.deliveryCharge > 0 ? { costAccount: String(ctx.cash._id) } : {};
  await move(ctx, { status: 'delivered', collected: false, ...from, ...extra });
  return ctx;
};
const bal = async (ctx, account) => accountBalance(ctx.biz._id, account._id);
const byCode = async (ctx, code) => bal(ctx, await accountByCode(ctx.biz._id, code));
const expense = ctx => byCode(ctx, CODES.DELIVERY_CHARGES);
const owed = ctx => byCode(ctx, CODES.ACCOUNTS_RECEIVABLE);
const money = async ctx => ({
  bank: await bal(ctx, ctx.bank),
  cash: await bal(ctx, ctx.cash),
  expense: await expense(ctx),
  owed: await owed(ctx),
  entries: await JournalEntry.countDocuments()
});

test('T1 delivered with the trip cost left blank: nothing booked for it, the customer owes', async () => {
  const ctx = await delivered();
  assert.equal((await load(ctx)).deliveryChargePaisa ?? null, null);
  assert.equal(await expense(ctx), 0);
  assert.equal(await owed(ctx), toPaisa(COD));
});

test('T2 marked paid into the bank with the trip cost from cash', async () => {
  const ctx = await delivered();
  await pay(ctx, {
    paymentStatus: 'paid',
    into: String(ctx.bank._id),
    deliveryCharge: 300,
    costAccount: String(ctx.cash._id)
  });
  const order = await load(ctx);
  assert.equal(order.paymentStatus, 'paid');
  assert.ok(order.deliveryChargeEntry);
  assert.equal(await bal(ctx, ctx.bank), toPaisa(COD));
  assert.equal(await bal(ctx, ctx.cash), -toPaisa(300));
  assert.equal(await expense(ctx), toPaisa(300));
  assert.equal(await owed(ctx), 0);
});

test('T3 marked paid with no account goes to Cash, as before', async () => {
  const ctx = await delivered();
  await pay(ctx, { paymentStatus: 'paid' });
  assert.equal(await bal(ctx, ctx.cash), toPaisa(COD));
  assert.equal(await expense(ctx), 0);
});

test('T4 a trip cost already recorded can not be added again', async () => {
  const ctx = await delivered({ deliveryCharge: 200 });
  const was = await money(ctx);
  await assert.rejects(
    pay(ctx, { paymentStatus: 'paid', deliveryCharge: 100, costAccount: String(ctx.cash._id) }),
    /already recorded/
  );
  assert.deepEqual(await money(ctx), was);
});

test('T5 a courier order takes no money account when marked paid', async () => {
  const ctx = await place();
  await Order.updateOne(
    { _id: ctx.id },
    { $set: { status: 'delivered', courier: ctx.biz._id, deliveryChargePaisa: 100 } }
  );
  await assert.rejects(
    pay(ctx, { paymentStatus: 'paid', into: String(ctx.bank._id) }),
    /invoice or receipt/
  );
});

test("T6 the customer's balance typed as the trip cost is stopped unless confirmed", async () => {
  const ctx = await delivered();
  const was = await money(ctx);
  const body = { paymentStatus: 'paid', deliveryCharge: COD, costAccount: String(ctx.bank._id) };
  await assert.rejects(pay(ctx, body), /That is what the customer owes/);
  assert.deepEqual(await money(ctx), was);
  await pay(ctx, { ...body, confirmLargeTripCost: true });
  assert.equal(await expense(ctx), toPaisa(COD));

  const second = await place();
  await move(second, { status: 'dispatched', selfDelivery: true, deliveredBy: 'Ali' });
  await assert.rejects(
    move(second, {
      status: 'delivered',
      collected: false,
      deliveryCharge: COD,
      costAccount: String(second.cash._id)
    }),
    /That is what the customer owes/
  );
  assert.equal((await load(second)).status, 'dispatched', 'nothing moved');
});

test('T7 a wrong trip cost is corrected: reversed, re-posted and noted', async () => {
  const ctx = await place();
  await move(ctx, { status: 'dispatched', selfDelivery: true, deliveredBy: 'Ali' });
  await move(ctx, {
    status: 'delivered',
    collected: false,
    deliveryCharge: COD,
    costAccount: String(ctx.bank._id),
    confirmLargeTripCost: true
  });
  await correct(ctx, { deliveryCharge: 0, reason: 'The balance was typed by mistake' });
  assert.equal(await bal(ctx, ctx.bank), 0);
  assert.equal(await expense(ctx), 0);
  assert.equal(await JournalEntry.countDocuments({ reversalOf: { $ne: null } }), 1);
  let order = await load(ctx);
  assert.equal(order.activity.filter(a => /Trip cost corrected/.test(a.text)).length, 1);

  await correct(ctx, {
    deliveryCharge: 300,
    costAccount: String(ctx.cash._id),
    reason: 'Petrol was 300'
  });
  assert.equal(await expense(ctx), toPaisa(300));
  assert.equal(await bal(ctx, ctx.cash), -toPaisa(300));
  order = await load(ctx);
  assert.equal(order.deliveryChargePaisa, toPaisa(300));
});

test('T8 refused for a courier order, a taken back order and a locked week', async () => {
  const body = ctx => ({
    deliveryCharge: 100,
    costAccount: String(ctx.cash._id),
    reason: 'Fix it'
  });
  const courier = await delivered();
  await Order.updateOne({ _id: courier.id }, { $set: { selfDelivery: false } });
  await assert.rejects(correct(courier, body(courier)), /delivered self delivery/);

  const gone = await delivered();
  await Order.updateOne({ _id: gone.id }, { $set: { status: 'voided' } });
  await assert.rejects(correct(gone, body(gone)), /delivered self delivery/);

  const locked = await delivered();
  await PeriodLock.create({
    business: locked.biz._id,
    periodEnd: new Date(Date.now() + 86_400_000),
    createdBy: userId
  });
  const was = await money(locked);
  await assert.rejects(correct(locked, body(locked)), /locked/);
  assert.deepEqual(await money(locked), was);
});

test('T9 a payment that fails after the trip cost leaves nothing behind', async () => {
  const ctx = await delivered();
  const was = await money(ctx);
  selfDeliveryDeps.postRemittance = async () => {
    throw new Error('boom');
  };
  await assert.rejects(
    pay(ctx, { paymentStatus: 'paid', deliveryCharge: 300, costAccount: String(ctx.cash._id) }),
    /boom/
  );
  assert.deepEqual(await money(ctx), was);
  assert.equal((await load(ctx)).deliveryChargePaisa ?? null, null);
});

test('T10 unmarking paid reverses the payment and keeps the trip cost', async () => {
  const ctx = await delivered();
  await pay(ctx, { paymentStatus: 'paid', deliveryCharge: 300, costAccount: String(ctx.cash._id) });
  await pay(ctx, { paymentStatus: 'unpaid' });
  assert.equal(await owed(ctx), toPaisa(COD));
  assert.equal(await expense(ctx), toPaisa(300));
  assert.equal((await load(ctx)).deliveryChargePaisa, toPaisa(300));
});

test('T11 the order page names where the trip cost was paid from and where the money went', async () => {
  const ctx = await delivered();
  const view = async () =>
    (await runHandler(getOrder, { user: admin, resource: await load(ctx) })).body.data.remittance;
  let r = await view();
  assert.equal(r.tripCost, null);
  assert.equal(r.moneyWentInto, null, 'not collected yet');

  await pay(ctx, {
    paymentStatus: 'paid',
    into: String(ctx.bank._id),
    deliveryCharge: 300,
    costAccount: String(ctx.cash._id)
  });
  r = await view();
  assert.equal(r.tripCost, 300);
  assert.equal(r.tripPaidFrom, ctx.cash.name);
  assert.equal(r.moneyWentInto, 'Meezan');

  await correct(ctx, {
    deliveryCharge: 250,
    costAccount: String(ctx.bank._id),
    reason: 'Paid from the bank'
  });
  r = await view();
  assert.equal(r.tripCost, 250);
  assert.equal(r.tripPaidFrom, 'Meezan', 'the corrected entry, not the reversed one');
});

test('T12 money collected at the door names its account', async () => {
  const ctx = await place();
  await move(ctx, { status: 'dispatched', selfDelivery: true, deliveredBy: 'Ali' });
  await move(ctx, { status: 'delivered', collectInto: String(ctx.bank._id) });
  const r = (await runHandler(getOrder, { user: admin, resource: await load(ctx) })).body.data
    .remittance;
  assert.equal(r.moneyWentInto, 'Meezan');
  assert.equal(r.tripCost, null);
});

test('T13 a trip cost with no account is refused at Delivered and at Returned, and nothing moves', async () => {
  for (const status of ['delivered', 'returned']) {
    const ctx = await place();
    await move(ctx, { status: 'dispatched', selfDelivery: true, deliveredBy: 'Ali' });
    const was = await money(ctx);
    await assert.rejects(
      move(ctx, { status, collected: false, deliveryCharge: 300 }),
      /Choose what the trip cost was paid from/
    );
    assert.deepEqual(await money(ctx), was);
    assert.equal((await load(ctx)).status, 'dispatched', status);
  }
});

test('T14 marking paid that fails at the last save takes back the payment and the trip cost', async () => {
  const ctx = await delivered();
  const was = await money(ctx);
  const doc = await load(ctx);
  doc.save = async () => {
    throw new Error('save failed');
  };
  await assert.rejects(
    runHandler(updateOrderPayment, {
      user: admin,
      resource: doc,
      body: orderPaymentSchema.parse({
        paymentStatus: 'paid',
        into: String(ctx.bank._id),
        deliveryCharge: 300,
        costAccount: String(ctx.cash._id)
      })
    }),
    /save failed/
  );
  assert.deepEqual(await money(ctx), was);
  const fresh = await load(ctx);
  assert.equal(fresh.paymentStatus, 'unpaid');
  assert.equal(fresh.deliveryChargePaisa ?? null, null);
});

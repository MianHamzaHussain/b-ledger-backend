import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { connect, clear, disconnect, runHandler } from './helpers/db.js';
import Order from '../models/Order.js';
import Party from '../models/Party.js';
import {
  updateOrderStatus,
  checkTrackingNumber,
  recheckCourier,
  clearTrackingCheckLimit,
  clearCourierCheckCooldown
} from '../controllers/orderController.js';
import { orderStatusSchema } from '../schemas/orders.js';
import { clearCityCache } from '../utils/couriers/booking.js';
import { admin, fakePostex, restoreFetch, setupOrder } from './helpers/courier.js';

before(connect);
after(disconnect);
afterEach(async () => {
  restoreFetch();
  clearCityCache();
  clearTrackingCheckLimit();
  clearCourierCheckCooldown();
  await clear();
});

const parcelOf = (order, extra = {}) => ({
  orderStatus: 'Booked',
  transactionStatus: 'Booked',
  invoicePayment: order.codAmount,
  customerPhone: '03001234567',
  ...extra
});

const ask = async (order, trackingId, courier) => {
  const out = await runHandler(checkTrackingNumber, {
    user: admin,
    resource: await Order.findById(order._id),
    body: { trackingId, ...(courier ? { courier } : {}) }
  });
  return out.body.data;
};

const dispatch = async (order, courier, number, extra = {}) =>
  (
    await runHandler(updateOrderStatus, {
      user: admin,
      resource: order,
      body: orderStatusSchema.parse({
        status: 'dispatched',
        courier: String(courier._id),
        trackingId: number,
        ...extra
      })
    })
  ).body.data;

test('the check before saving answers found, unknown or mismatch and writes nothing', async () => {
  const { order, courier } = await setupOrder();
  fakePostex({ tracking: { GOOD: parcelOf(order), DEAR: parcelOf(order, { invoicePayment: 1 }) } });
  const before1 = (await Order.findById(order._id)).toObject();
  assert.equal((await ask(order, 'GOOD', String(courier._id))).state, 'found');
  assert.equal((await ask(order, 'NOPE', String(courier._id))).state, 'unknown');
  const mismatch = await ask(order, 'DEAR', String(courier._id));
  assert.equal(mismatch.state, 'mismatch');
  assert.match(mismatch.reason, /amount/);
  assert.deepEqual((await Order.findById(order._id)).toObject(), before1);
});

test('a courier that does not answer is not-checked; a hand-tracked courier is never asked', async () => {
  const { order, courier } = await setupOrder();
  const fake = fakePostex({ tracking: {} });
  await Party.updateOne({ _id: courier._id }, { $set: { 'integration.adoptTyped': false } });
  assert.equal((await ask(order, 'X1', String(courier._id))).state, 'not-checked');
  assert.equal(fake.calls.length, 0);
  restoreFetch();
});

test("another business's courier is a 404, and the 21st check in a minute is refused", async () => {
  const { order, courier } = await setupOrder();
  fakePostex({ tracking: { GOOD: parcelOf(order) } });
  const other = await Party.create({
    business: new mongoose.Types.ObjectId(),
    name: 'Elsewhere',
    type: 'courier',
    createdBy: admin._id
  });
  await assert.rejects(ask(order, 'GOOD', String(other._id)), e => e.statusCode === 404);
  for (let i = 0; i < 20; i += 1) await ask(order, 'GOOD', String(courier._id));
  await assert.rejects(ask(order, 'GOOD', String(courier._id)), e => e.statusCode === 429);
});

test('dispatching with checkCourier follows a known number at once', async () => {
  const { order, courier } = await setupOrder();
  fakePostex({ tracking: { GOOD: parcelOf(order) } });
  const data = await dispatch(order, courier, 'GOOD', { checkCourier: true });
  assert.equal(data.courierCheck.state, 'followed');
  const saved = await Order.findById(order._id);
  assert.equal(saved.courierBooking.trackingNumber, 'GOOD');
  assert.equal(saved.adoptTry?.at, undefined);
});

test('an unknown number saved anyway still dispatches, keeps the reason and leaves a line', async () => {
  const { order, courier } = await setupOrder();
  fakePostex({ tracking: {} });
  const data = await dispatch(order, courier, 'NOPE', {
    checkCourier: true,
    courierSaidUnknown: true
  });
  assert.equal(data.courierCheck.state, 'unknown');
  const saved = await Order.findById(order._id);
  assert.equal(saved.status, 'dispatched');
  assert.match(saved.adoptTry.reason, /does not know/);
  assert.ok(saved.activity.some(a => /did not know this number/.test(a.text)));

  const again = await runHandler(recheckCourier, { user: admin, resource: saved });
  assert.equal(again.body.data.courierCheck.state, 'unknown');
  await assert.rejects(
    runHandler(recheckCourier, { user: admin, resource: saved }),
    e => e.statusCode === 429
  );
});

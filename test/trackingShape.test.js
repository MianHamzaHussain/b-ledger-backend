import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { connect, clear, disconnect, runHandler } from './helpers/db.js';
import Order from '../models/Order.js';
import { updateOrderStatus, updateOrderTracking } from '../controllers/orderController.js';
import { orderStatusSchema, orderTrackingSchema } from '../schemas/orders.js';
import { looksLike, otherCourierNumber } from '../utils/couriers/trackingShape.js';
import { admin, restoreFetch, setupOrder } from './helpers/courier.js';

before(connect);
after(disconnect);
afterEach(async () => {
  restoreFetch();
  await clear();
});

const TCS_NUMBER = '776667025080';
const POSTEX_NUMBER = '22452570010404';

const dispatch = (order, courier, body) =>
  runHandler(updateOrderStatus, {
    user: admin,
    resource: order,
    body: orderStatusSchema.parse({ status: 'dispatched', courier: String(courier._id), ...body })
  });

test('looksLike tells 14 digits (PostEx) from 12 digits (TCS) and nothing else', () => {
  assert.equal(looksLike(POSTEX_NUMBER), 'postex');
  assert.equal(looksLike(TCS_NUMBER), 'tcs');
  assert.equal(looksLike('7766 6702 5080'), 'tcs', 'spaces are ignored');
  assert.equal(looksLike('1234567890123'), null);
  assert.equal(looksLike('TCS0349912345'), null);
});

test('typing a TCS-looking number on a PostEx courier is refused until the person confirms', async () => {
  const { order, courier } = await setupOrder();
  await assert.rejects(
    dispatch(order, courier, { trackingId: TCS_NUMBER }),
    /looks like a TCS number, but this order goes with/
  );
  assert.notEqual((await Order.findById(order._id)).status, 'dispatched', 'nothing was written');

  await dispatch(order, courier, { trackingId: TCS_NUMBER, confirmOtherCourier: true });
  const saved = await Order.findById(order._id);
  assert.equal(saved.trackingId, TCS_NUMBER);
  assert.ok(saved.activity.some(a => /although it looks like another courier/.test(a.text)));
});

test('a number that fits the courier, or fits neither, goes through without asking', async () => {
  const { order, courier } = await setupOrder();
  await dispatch(order, courier, { trackingId: POSTEX_NUMBER });
  assert.equal((await Order.findById(order._id)).trackingId, POSTEX_NUMBER);
  const other = await setupOrder();
  await dispatch(other.order, other.courier, { trackingId: 'ANY-TEXT-1' });
  assert.equal((await Order.findById(other.order._id)).trackingId, 'ANY-TEXT-1');
});

test('a courier that is neither PostEx nor TCS is never checked', () => {
  assert.equal(otherCourierNumber(TCS_NUMBER, { name: 'Sky Net', courierService: 'other' }), null);
  assert.equal(otherCourierNumber(TCS_NUMBER, { name: 'Sky Net' }), null);
  assert.match(
    otherCourierNumber(POSTEX_NUMBER, { name: 'TCS Faisalabad', courierService: 'tcs' }),
    /looks like a PostEx number/
  );
});

test('editing the number on a dispatched order asks the same, and a new number clears the old verdict', async () => {
  const { order, courier } = await setupOrder();
  await dispatch(order, courier, { trackingId: 'TYPED-OK-1' });
  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        adoptTry: { at: new Date(), reason: 'The courier does not know this tracking number' }
      }
    }
  );
  const edit = body => async () =>
    runHandler(updateOrderTracking, {
      user: admin,
      resource: await Order.findById(order._id),
      body: orderTrackingSchema.parse(body)
    });

  await assert.rejects(edit({ trackingId: TCS_NUMBER })(), /looks like a TCS number/);
  assert.ok((await Order.findById(order._id)).adoptTry, 'refused: nothing changed');

  await edit({ trackingId: POSTEX_NUMBER })();
  const after = await Order.findById(order._id);
  assert.equal(after.trackingId, POSTEX_NUMBER);
  assert.equal(after.adoptTry, undefined, 'looked up again on the next pass');
});

test('a number the courier gave can not be edited by hand', async () => {
  const { order } = await setupOrder();
  await Order.updateOne(
    { _id: order._id },
    { $set: { trackingId: POSTEX_NUMBER, 'courierBooking.trackingNumber': POSTEX_NUMBER } }
  );
  await assert.rejects(
    runHandler(updateOrderTracking, {
      user: admin,
      resource: await Order.findById(order._id),
      body: orderTrackingSchema.parse({ trackingId: '99999999999999' })
    }),
    /came from the courier/
  );
  assert.equal((await Order.findById(order._id)).trackingId, POSTEX_NUMBER);
});

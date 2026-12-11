import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { connect, clear, disconnect, makeBusiness, runHandler, oid, userId } from './helpers/db.js';
import Order from '../models/Order.js';
import JournalEntry from '../models/JournalEntry.js';
import '../models/Category.js';
import {
  clearComingBack,
  getOrderNeighbours,
  markComingBack
} from '../controllers/orderController.js';
import { orderComingBackSchema } from '../schemas/orders.js';
import advancedResults from '../middlewares/advancedResults.js';
import { stageFilter } from '../middlewares/stageFilter.js';
import { ORDER_LIST_FIELDS, ORDER_SEARCH_FIELDS } from '../utils/orderListFields.js';
import { orderSummary } from '../utils/orderSummary.js';

/**
 * "Coming back" for a parcel a person tracks by hand: a MARK on a dispatched order, not a status. It moves no stock and no
 * money, it shows under Returning like a connected parcel the courier says is returning, and it goes when the order leaves
 * dispatched or the courier's own stage takes over.
 */
before(connect);
after(disconnect);
afterEach(clear);

const user = { id: userId };

let seq = 0;
const make = async (biz, over = {}) => {
  seq += 1;
  const order = new Order({
    customer: oid(),
    business: biz._id,
    customerName: `Buyer ${seq}`,
    contactNumber: '03001112222',
    items: [
      {
        product: oid(),
        variantId: oid(),
        productName: 'Kurta',
        quantity: 1,
        unitPrice: 1000,
        unitCost: 500
      }
    ],
    status: 'dispatched',
    trackingId: `HAND${seq}`,
    createdBy: userId,
    ...over
  });
  await order.save();
  return order;
};

const mark = (order, note) =>
  runHandler(markComingBack, {
    user,
    resource: order,
    body: orderComingBackSchema.parse(note ? { note } : {})
  });

test('marking a hand-tracked dispatched parcel records who and when, logs it, and moves nothing', async () => {
  const biz = await makeBusiness();
  const order = await make(biz);
  const out = await mark(order, 'Customer refused, rider said');
  assert.equal(out.status, 200);
  const fresh = await Order.findById(order._id);
  assert.ok(fresh.comingBack.at);
  assert.equal(String(fresh.comingBack.by), String(userId), 'from the token');
  assert.equal(fresh.comingBack.note, 'Customer refused, rider said');
  assert.equal(fresh.status, 'dispatched', 'still dispatched — it is a mark, not a status');
  const event = fresh.activity.at(-1);
  assert.equal(event.kind, 'courier');
  assert.match(event.text, /Marked as coming back: Customer refused/);
  assert.equal(String(event.by), String(userId));
  assert.equal(await JournalEntry.countDocuments(), 0, 'no money moved');
});

test('only a dispatched parcel nobody else follows can be marked, and only once', async () => {
  const biz = await makeBusiness();
  await assert.rejects(mark(await make(biz, { status: 'created' })), /Only a dispatched parcel/);
  await assert.rejects(
    mark(await make(biz, { courierBooking: { provider: 'postex', trackingNumber: '2845' } })),
    /followed through its courier/
  );
  const order = await make(biz);
  await mark(order);
  await assert.rejects(mark(await Order.findById(order._id)), /already marked/);
  const delivered = await make(biz, { status: 'delivered' });
  await assert.rejects(mark(delivered), /Only a dispatched parcel/);
});

test('the mark can be taken off, and a parcel that is not marked says so', async () => {
  const biz = await makeBusiness();
  const order = await make(biz);
  await assert.rejects(
    runHandler(clearComingBack, { user, resource: order }),
    /not marked as coming back/
  );
  await mark(order);
  await runHandler(clearComingBack, { user, resource: await Order.findById(order._id) });
  const fresh = await Order.findById(order._id);
  assert.equal(fresh.comingBack?.at, undefined);
  assert.match(fresh.activity.at(-1).text, /No longer marked/);
});

test('the mark goes by itself when the order leaves dispatched', async () => {
  const biz = await makeBusiness();
  for (const status of ['returned', 'delivered', 'voided']) {
    const order = await make(biz);
    await mark(order);
    const marked = await Order.findById(order._id);
    marked.status = status;
    await marked.save();
    assert.equal((await Order.findById(order._id)).comingBack?.at, undefined, status);
  }
});

const listFor = async (biz, query) => {
  const req = { query: { limit: '100', ...query }, accessFilter: { business: { $in: [biz._id] } } };
  stageFilter(req, null, () => {});
  const res = {};
  await advancedResults(
    Order,
    null,
    ORDER_SEARCH_FIELDS,
    ORDER_LIST_FIELDS,
    '-createdAt -_id'
  )(req, res, err => {
    if (err) throw err;
  });
  return res.advancedResults.data.map(o => String(o._id));
};

test('stage=returning lists marked hand-tracked parcels together with ones the courier says are returning', async () => {
  const biz = await makeBusiness();
  const byHand = await make(biz);
  await mark(byHand);
  const connected = await make(biz, {
    courierBooking: { provider: 'postex', trackingNumber: '9001', phase: 'returning' }
  });
  const other = await make(biz);
  const transit = await make(biz, {
    courierBooking: { provider: 'postex', trackingNumber: '9002', phase: 'in-transit' }
  });

  const ids = await listFor(biz, { stage: 'returning' });
  assert.deepEqual(ids.sort(), [String(byHand._id), String(connected._id)].sort());
  assert.ok(!ids.includes(String(other._id)) && !ids.includes(String(transit._id)));
  // Without the filter everything is listed, and an unknown stage word is dropped, never treated as a field.
  assert.equal((await listFor(biz, {})).length, 4);
  assert.equal((await listFor(biz, { stage: 'nonsense' })).length, 4);
});

test('the Returning tile counts both kinds once each', async () => {
  const biz = await makeBusiness();
  await mark(await make(biz));
  await make(biz, {
    courierBooking: { provider: 'postex', trackingNumber: '9001', phase: 'returning' }
  });
  await make(biz);
  const summary = await orderSummary(String(biz._id));
  assert.equal(summary.returning, 2);
});

test('previous / next under the Returning filter walk only those orders', async () => {
  const biz = await makeBusiness();
  const a = await make(biz);
  const skipped = await make(biz);
  const b = await make(biz);
  await mark(a);
  await mark(b);
  const query = { stage: 'returning' };
  const req = {
    query: { ...query },
    accessFilter: { business: { $in: [biz._id] } },
    resource: await Order.findById(a._id)
  };
  stageFilter(req, null, () => {});
  const out = (await runHandler(getOrderNeighbours, req)).body.data;
  // `b` was made later, so it is the newer one (prev); nothing older matches.
  assert.equal(String(out.prev._id), String(b._id));
  assert.equal(out.next, null);
  assert.notEqual(String(out.prev._id), String(skipped._id));
});

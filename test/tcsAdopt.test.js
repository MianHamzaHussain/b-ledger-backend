import { test, before, after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  connect,
  clear,
  disconnect,
  makeBusiness,
  makeParty,
  makeProduct,
  runHandler,
  userId
} from './helpers/db.js';
import Order from '../models/Order.js';
import Party from '../models/Party.js';
import { createOrder, updateOrderStatus } from '../controllers/orderController.js';
import { orderCreateSchema, orderStatusSchema } from '../schemas/orders.js';
import { courierDeps } from '../utils/couriers/index.js';
import { clearTcsSessions } from '../utils/couriers/tcs.js';
import { adoptTypedParcels, judgeTcsParcel, judgeParcel } from '../utils/couriers/adopt.js';
import { runCourierSync } from '../utils/courierSync.js';
import { encryptSecret } from '../utils/secretBox.js';
import { pakistanDay } from '../utils/pakistanDay.js';

/**
 * A TCS number typed in by hand (the parcel was booked on TCS's own portal) is followed like an app booking — but TCS's
 * tracking carries no amount or phone, so it is matched on what it does carry: the city it is going to and the day it was
 * booked, or the order number when TCS has it as its reference. Nothing here can reach the real TCS.
 */
before(connect);
after(disconnect);
beforeEach(clearTcsSessions);
afterEach(async () => {
  courierDeps.fetchImpl = (...a) => fetch(...a);
  await clear();
});
process.env.COURIER_SECRET_KEY = crypto.randomBytes(32).toString('hex');
const admin = { id: userId, role: { fullAccess: true } };
const track = JSON.parse(
  fs.readFileSync(new URL('./fixtures/tcs/track-in-transit.json', import.meta.url), 'utf8')
);
const CREDS = JSON.stringify({ bearer: 'a-long-token-for-tests', username: 'u', password: 'p' });

const monthDay = day => {
  const [y, m, d] = day.split('-').map(Number);
  return `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]} ${d}, ${y}`;
};
const daysAgo = n => pakistanDay(new Date(Date.now() - n * 86_400_000));

/** A fake TCS answering tracking under whatever number is asked, with the given booking facts. */
const fakeTcs = (shipment = {}, { known = true } = {}) => {
  const calls = [];
  courierDeps.fetchImpl = async url => {
    const u = new URL(String(url));
    calls.push(u.pathname);
    if (u.pathname === '/tracking/api/Tracking/GetDynamicTrackDetail') {
      if (!known) return new Response(JSON.stringify({ message: 'No record' }), { status: 200 });
      const body = {
        ...track,
        shipmentinfo: [
          {
            consignmentno: u.searchParams.get('consignee'),
            bookingdate: monthDay(daysAgo(0)),
            origin: 'FAISALABAD',
            destination: 'LAHORE',
            referenceno: 'ABGEEN',
            ...shipment
          }
        ]
      };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ message: 'unexpected' }), { status: 404 });
  };
  return calls;
};

async function setup(adoptTyped) {
  const biz = await makeBusiness({ name: `Biz ${Math.random().toString(36).slice(2, 7)}` });
  const courier = await makeParty(biz._id, 'courier', { name: 'TCS' });
  await Party.updateOne(
    { _id: courier._id },
    {
      $set: {
        'integration.provider': 'tcs',
        'integration.tokenEnc': encryptSecret(CREDS),
        'integration.hasToken': true,
        'integration.isEnabled': true,
        'integration.accountNumber': 'TEST00001',
        'integration.pickupAddressCode': '1292',
        ...(adoptTyped === false ? { 'integration.adoptTyped': false } : {})
      }
    }
  );
  const product = await makeProduct(biz._id, [
    { label: 'M', costPrice: 100, salePrice: 1000, stock: 100 }
  ]);
  return { biz, courier, product };
}

let seq = 0;
async function typed(ctx, number, { city = 'Lahore' } = {}) {
  seq += 1;
  const made = await runHandler(createOrder, {
    body: orderCreateSchema.parse({
      business: String(ctx.biz._id),
      customerName: `Buyer ${seq}`,
      contactNumber: `0300111${String(3000 + seq)}`,
      city,
      deliveryAddress: 'House 4',
      items: [
        {
          product: String(ctx.product._id),
          variantId: String(ctx.product.variants[0]._id),
          quantity: 1,
          unitPrice: 1000
        }
      ]
    })
  });
  const order = await Order.findById(made.body.data._id);
  await runHandler(updateOrderStatus, {
    user: admin,
    resource: order,
    body: orderStatusSchema.parse({
      status: 'dispatched',
      courier: String(ctx.courier._id),
      trackingId: number
    })
  });
  return Order.findById(order._id);
}

test('A1 a typed TCS number for the same city, booked the same day, is followed: stage and journey from the next check', async () => {
  const ctx = await setup();
  const order = await typed(ctx, '173020939854');
  fakeTcs();
  const out = await adoptTypedParcels({ business: ctx.biz._id });
  assert.equal(out.adopted, 1);
  const now = await Order.findById(order._id);
  assert.equal(now.courierBooking.provider, 'tcs');
  assert.equal(now.courierBooking.trackingNumber, '173020939854');
  assert.equal(now.status, 'dispatched', 'following a parcel never changes its status');

  await runCourierSync();
  const after = await Order.findById(order._id);
  assert.equal(
    after.courierBooking.phase,
    'at-warehouse',
    'TCS: no code yet, the newest scan "Arrived at TCS Facility"'
  );
  assert.ok(after.courierBooking.history?.length, 'the journey is kept');
});

test('A2 another city is not followed, and the sentence names both cities', async () => {
  const ctx = await setup();
  const order = await typed(ctx, '173020939854', { city: 'Karachi' });
  fakeTcs({ destination: 'LAHORE' });
  const out = await adoptTypedParcels({ business: ctx.biz._id });
  assert.equal(out.adopted, 0);
  assert.match(
    (await Order.findById(order._id)).adoptTry.reason,
    /sending this parcel to LAHORE, the order is for Karachi/i
  );
});

test('A3 a parcel booked a week before the order is not followed, with the sentence', async () => {
  const ctx = await setup();
  const order = await typed(ctx, '173020939854');
  fakeTcs({ bookingdate: monthDay(daysAgo(7)) });
  assert.equal((await adoptTypedParcels({ business: ctx.biz._id })).adopted, 0);
  assert.match(
    (await Order.findById(order._id)).adoptTry.reason,
    /TCS booked this parcel on .* does not fit this order/
  );
});

test('A4 TCS’s reference equal to the order number is enough, even when the city words differ', async () => {
  const ctx = await setup();
  const order = await typed(ctx, '173020939854', { city: 'Karachi' });
  fakeTcs({ referenceno: order.orderNumber, destination: 'LAHORE' });
  assert.equal((await adoptTypedParcels({ business: ctx.biz._id })).adopted, 1);
});

test('A5 the same number on two orders, or a number TCS does not know, is not followed', async () => {
  const ctx = await setup();
  const a = await typed(ctx, '173020939854');
  const b = await typed(ctx, '173020939854');
  fakeTcs();
  assert.equal((await adoptTypedParcels({ business: ctx.biz._id })).adopted, 0);
  assert.match((await Order.findById(a._id)).adoptTry.reason, /typed on more than one order/);
  assert.ok(b);
  fakeTcs({}, { known: false });
  const c = await typed(ctx, '173020939999');
  await adoptTypedParcels({ business: ctx.biz._id });
  assert.match((await Order.findById(c._id)).adoptTry.reason, /does not know this tracking number/);
});

test('A6 a connection with "follow typed numbers" turned off is left alone, and nothing is asked of TCS', async () => {
  const ctx = await setup(false);
  await typed(ctx, '173020939854');
  const calls = fakeTcs();
  assert.equal((await adoptTypedParcels({ business: ctx.biz._id })).adopted, 0);
  assert.equal(calls.length, 0);
});

test('A7 a refused number is tried again at most once an hour', async () => {
  const ctx = await setup();
  await typed(ctx, '173020939854', { city: 'Karachi' });
  const calls = fakeTcs({ destination: 'LAHORE' });
  await adoptTypedParcels({ business: ctx.biz._id });
  const first = calls.length;
  assert.ok(first > 0);
  await adoptTypedParcels({ business: ctx.biz._id });
  assert.equal(calls.length, first, 'not asked again within the hour');
});

test('A8 nothing saved on the order holds a name from TCS’s reply', async () => {
  const ctx = await setup();
  const order = await typed(ctx, '173020939854');
  fakeTcs();
  await adoptTypedParcels({ business: ctx.biz._id });
  const text = JSON.stringify((await Order.findById(order._id)).toObject());
  assert.doesNotMatch(text, /recievedby|"shipper"|"consignee"|signed by/i);
});

test('judges: PostEx’s rule is unchanged (amount and phone), TCS’s needs neither', () => {
  const order = {
    codAmount: 1000,
    total: 1000,
    contactNumber: '03001234567',
    orderNumber: '0812',
    city: 'Lahore',
    orderDay: daysAgo(0)
  };
  assert.equal(judgeParcel(order, { trackingNumber: '1', invoicePayment: 500 }).ok, false);
  assert.equal(
    judgeTcsParcel(order, { trackingNumber: '1', destination: 'Lahore', bookedOn: daysAgo(0) }).ok,
    true
  );
});

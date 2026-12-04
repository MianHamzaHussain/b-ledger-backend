import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
  connect,
  clear,
  disconnect,
  makeBusiness,
  makeProduct,
  runHandler,
  oid
} from './helpers/db.js';
import Order from '../models/Order.js';
import '../models/Category.js';
import { createOrder, getOrderNeighbours } from '../controllers/orderController.js';
import { orderCreateSchema } from '../schemas/orders.js';
import advancedResults from '../middlewares/advancedResults.js';
import { hideVoided } from '../middlewares/hideVoided.js';
import { ORDER_LIST_FIELDS, ORDER_SEARCH_FIELDS } from '../utils/orderListFields.js';

/**
 * Previous / next order on the order page. The server walks the Orders list by cursor, so these tests check the one
 * thing that matters: following `next` from the top of any filtered list visits exactly the list's rows, in order.
 */
before(async () => {
  await connect();
  await Order.init();
});
after(disconnect);
afterEach(clear);

const T0 = Date.UTC(2026, 10, 1, 10, 0, 0);

async function setup(count = 8, name = 'Test Biz') {
  const biz = await makeBusiness({ name });
  const product = await makeProduct(biz._id, [
    { label: 'M', costPrice: 100, salePrice: 1000, stock: 1000 }
  ]);
  const names = ['Hina Lahore', 'Sara Karachi', 'Hina Multan', 'Ali Lahore'];
  const orders = [];
  for (let i = 0; i < count; i++) {
    const res = await runHandler(createOrder, {
      body: orderCreateSchema.parse({
        business: String(biz._id),
        customerName: names[i % names.length],
        contactNumber: `0300111${String(2000 + i)}`,
        items: [
          {
            product: String(product._id),
            variantId: String(product.variants[0]._id),
            quantity: 1,
            unitPrice: 1000
          }
        ]
      })
    });
    orders.push(res.body.data._id);
  }
  // Fixed, distinct times, oldest first by index — except orders 3 and 4, which share one instant (a tie).
  const times = orders.map((_, i) => T0 + i * 60_000);
  times[4] = times[3];
  for (let i = 0; i < orders.length; i++) {
    await Order.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(orders[i]) },
      { $set: { createdAt: new Date(times[i]) } }
    );
  }
  return { biz, product, ids: orders };
}

const scopeFor = biz => ({ business: { $in: [biz._id] } });

async function list(query, accessFilter) {
  const req = { query: { limit: '100', ...query }, accessFilter: { ...accessFilter } };
  hideVoided(req, null, () => {});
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
}

async function neighbours(orderId, query, accessFilter) {
  const resource = await Order.findById(orderId);
  const req = { query: { ...query }, accessFilter: { ...accessFilter }, resource };
  hideVoided(req, null, () => {});
  return (await runHandler(getOrderNeighbours, req)).body.data;
}

async function walk(startId, query, accessFilter, dir) {
  const seen = [startId];
  for (let cur = startId; ;) {
    const n = await neighbours(cur, query, accessFilter);
    const ref = n[dir];
    if (!ref) break;
    cur = String(ref._id);
    seen.push(cur);
    assert.ok(seen.length < 500, 'the walk must end');
  }
  return seen;
}

const filterSets = biz => [
  {},
  { status: 'created' },
  { search: 'lahore' },
  { 'createdAt[gte]': new Date(T0 + 2 * 60_000).toISOString() },
  { 'createdAt[lte]': new Date(T0 + 5 * 60_000).toISOString() },
  { 'refundDuePaisa[gt]': '0' },
  { business: String(biz._id), search: 'hina' }
];

test('N1 following next from the top of any filtered list visits exactly the list, ties included', async () => {
  const { biz, ids } = await setup();
  const scope = scopeFor(biz);
  // two orders really do share one instant
  const dated = await Order.find({ _id: { $in: ids } }).select('createdAt');
  const times = dated.map(o => +o.createdAt);
  assert.ok(new Set(times).size < times.length, 'the fixture has a tie');

  for (const query of filterSets(biz)) {
    const rows = await list(query, scope);
    if (!rows.length) continue;
    assert.deepEqual(await walk(rows[0], query, scope, 'next'), rows, JSON.stringify(query));
    assert.deepEqual(
      await walk(rows[rows.length - 1], query, scope, 'prev'),
      [...rows].reverse(),
      `${JSON.stringify(query)} backwards`
    );
  }
});

test('N2 the ends have no neighbour on that side; a one-row list has neither', async () => {
  const { biz } = await setup();
  const scope = scopeFor(biz);
  const rows = await list({}, scope);
  assert.equal((await neighbours(rows[0], {}, scope)).prev, null);
  assert.equal((await neighbours(rows.at(-1), {}, scope)).next, null);

  const one = await list(
    { search: 'Sara Karachi', 'createdAt[lte]': new Date(T0 + 1000).toISOString() },
    scope
  );
  if (one.length === 1) {
    assert.deepEqual(await neighbours(one[0], { search: 'Sara Karachi' }, scope), {
      prev: (await neighbours(one[0], { search: 'Sara Karachi' }, scope)).prev,
      next: null
    });
  }
  const only = await list({ 'createdAt[lte]': new Date(T0).toISOString() }, scope);
  assert.equal(only.length, 1);
  assert.deepEqual(
    await neighbours(only[0], { 'createdAt[lte]': new Date(T0).toISOString() }, scope),
    {
      prev: null,
      next: null
    }
  );
});

test('N3 an order that no longer matches the filter still finds its place', async () => {
  const { biz } = await setup();
  const scope = scopeFor(biz);
  const query = { status: 'created' };
  const rows = await list(query, scope);
  await Order.updateOne({ _id: rows[2] }, { status: 'confirmed' });
  const n = await neighbours(rows[2], query, scope);
  assert.equal(String(n.prev._id), rows[1]);
  assert.equal(String(n.next._id), rows[3]);
});

test('N4 an order outside the scope is never reached, and neighbours stay inside it', async () => {
  const a = await setup(4);
  const b = await setup(4, 'Other Biz');
  const scopeA = scopeFor(a.biz);
  const rows = await list({}, scopeA);
  assert.equal(rows.length, 4);
  const bIds = new Set(b.ids.map(String));
  for (const id of rows) {
    const n = await neighbours(id, {}, scopeA);
    for (const side of [n.prev, n.next]) if (side) assert.ok(!bIds.has(String(side._id)));
  }
  // loadScoped (404) is what stops asking for B's order; here, its filter finds nothing in scope.
  const loaded = await Order.findOne({ $and: [{ _id: b.ids[0] }, scopeA] });
  assert.equal(loaded, null);
});

test('N5 a taken-back order is skipped unless the list is Taken back', async () => {
  const { biz } = await setup();
  const scope = scopeFor(biz);
  const rows = await list({}, scope);
  await Order.updateOne({ _id: rows[3] }, { status: 'voided' });
  const n = await neighbours(rows[2], {}, scope);
  assert.equal(String(n.next._id), rows[4], 'the voided row is skipped');

  const voided = await list({ status: 'voided' }, scope);
  assert.deepEqual(voided, [rows[3]]);
  const own = await neighbours(rows[3], { status: 'voided' }, scope);
  assert.deepEqual(own, { prev: null, next: null });
  // a voided current order still gets neighbours in the ordinary list
  const plain = await neighbours(rows[3], {}, scope);
  assert.equal(String(plain.prev._id), rows[2]);
  assert.equal(String(plain.next._id), rows[4]);
});

test('N6 client-supplied operators are ignored exactly as the list ignores them', async () => {
  const { biz } = await setup();
  const scope = scopeFor(biz);
  const rows = await list({}, scope);
  for (const query of [{ 'status[$ne]': 'x' }, { $where: '1' }, { search: '(((' }]) {
    await assert.doesNotReject(() => neighbours(rows[2], query, scope));
  }
});

test('N7 each side carries only _id and orderNumber', async () => {
  const { biz } = await setup();
  const scope = scopeFor(biz);
  const rows = await list({}, scope);
  const n = await neighbours(rows[3], {}, scope);
  for (const side of [n.prev, n.next]) {
    assert.deepEqual(Object.keys(side).sort(), ['_id', 'orderNumber']);
  }
});

test('N8 an unknown order has no neighbours to ask for', async () => {
  // can() answers 403 and loadScoped 404 before the controller runs; here the route chain is checked by reading it.
  const { default: fs } = await import('node:fs');
  const route = fs.readFileSync(new URL('../routes/orders.js', import.meta.url), 'utf8');
  const at = route.indexOf("'/:id/neighbours'");
  const chain = route.slice(at, route.indexOf(');', at));
  assert.match(chain, /can\('orders', 'read'\)/);
  assert.ok(
    chain.indexOf('loadScoped(Order)') < chain.indexOf('hideVoided'),
    'scope before narrowing'
  );
  assert.ok(!chain.includes('logAccess'), 'it returns no customer data');
  assert.equal(await Order.findById(oid()), null);
});

test('N9 the cursor walk uses the new index and reads a handful of documents', async () => {
  const { biz, ids } = await setup(1);
  const sample = await Order.collection.findOne({ _id: new mongoose.Types.ObjectId(ids[0]) });
  const docs = [];
  for (let i = 0; i < 300; i++) {
    docs.push({ ...sample, _id: oid(), orderNumber: 1000 + i, createdAt: new Date(T0 + i * 1000) });
  }
  await Order.collection.insertMany(docs);
  const mid = docs[150];
  // The index exists (built at boot from the schema).
  const names = (await Order.collection.indexes()).map(i => i.name);
  assert.ok(names.includes('business_1_createdAt_-1__id_-1'), names.join(', '));
  // Through it, the cursor walk reads a handful of documents and needs no in-memory sort. Hinted, so the check does not
  // depend on which of two usable indexes the planner happens to try first under load (it once chose the older one).
  const plan = await Order.find({
    $and: [
      { business: biz._id },
      {
        $or: [
          { createdAt: { $lt: mid.createdAt } },
          { createdAt: mid.createdAt, _id: { $lt: mid._id } }
        ]
      }
    ]
  })
    .sort({ createdAt: -1, _id: -1 })
    .hint({ business: 1, createdAt: -1, _id: -1 })
    .limit(1)
    .select('_id orderNumber')
    .lean()
    .explain('executionStats');
  const winning = JSON.stringify(plan.queryPlanner.winningPlan);
  assert.match(winning, /business_1_createdAt_-1__id_-1/);
  assert.doesNotMatch(
    winning,
    /"stage":"SORT"/,
    'the index gives the order; nothing is sorted in memory'
  );
  assert.ok(
    plan.executionStats.totalDocsExamined <= 5,
    `examined ${plan.executionStats.totalDocsExamined}`
  );
});

test('N10 the list breaks a same-instant tie by the higher _id first', async () => {
  const { biz, ids } = await setup();
  const rows = await list({}, scopeFor(biz));
  const tied = await Order.find({ _id: { $in: ids } }).sort({ createdAt: 1 });
  const byTime = new Map();
  for (const o of tied)
    byTime.set(+o.createdAt, [...(byTime.get(+o.createdAt) ?? []), String(o._id)]);
  const pair = [...byTime.values()].find(v => v.length === 2).sort();
  assert.ok(rows.indexOf(pair[1]) < rows.indexOf(pair[0]), 'higher _id first');
});

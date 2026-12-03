import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { connect, clear, disconnect, makeBusiness, oid, userId, runHandler } from './helpers/db.js';
import AccessLog, { ACCESS_LOG_DAYS } from '../models/AccessLog.js';
import '../models/User.js';
import { logAccess } from '../middlewares/logAccess.js';
import { getAccessLog } from '../controllers/systemController.js';
import { requireAdmin } from '../middlewares/requireAdmin.js';
import { accessLogQuerySchema } from '../schemas/system.js';
import { businessModels, resetFilter } from '../utils/businessData.js';
import { passwordProblem, PASSWORD_MIN } from '../utils/passwordRule.js';

/**
 * Shopify's protected-customer-data rules: every look at customers' personal data is logged (who, what, when, from
 * where), kept a year, readable only by an Admin, and never wiped by a business reset.
 */
before(connect);
after(disconnect);
afterEach(clear);

/** Run the middleware as Express would: next(), then the reply finishes with `status`. */
const look = async (kind, req, status = 200) => {
  const res = new EventEmitter();
  res.statusCode = status;
  await new Promise(resolve => logAccess(kind)(req, res, resolve));
  res.emit('finish');
  // The write is fire-and-forget after the reply; give it a moment.
  await new Promise(resolve => setTimeout(resolve, 50));
};

test('opening an order records who, which order, which business, from where — and nothing about the customer', async () => {
  const biz = await makeBusiness();
  const order = {
    _id: oid(),
    business: biz._id,
    customerName: 'Hina',
    contactNumber: '03001112222'
  };
  await look('order', { user: { _id: userId }, resource: order, ip: '203.0.113.9', query: {} });

  const [row] = await AccessLog.find().lean();
  assert.equal(String(row.user), String(userId));
  assert.equal(row.kind, 'order');
  assert.equal(String(row.ref), String(order._id));
  assert.equal(String(row.business), String(biz._id));
  assert.equal(row.ip, '203.0.113.9');
  assert.ok(row.at instanceof Date);
  assert.equal(JSON.stringify(row).includes('Hina'), false, 'the log is not a copy of the data');
  assert.equal(JSON.stringify(row).includes('03001112222'), false);
});

test('a list or an export names the business from the query (or body); a refused request records nothing', async () => {
  const biz = await makeBusiness();
  await look('order-list', { user: { _id: userId }, query: { business: String(biz._id) } });
  await look('airway-bills', {
    user: { _id: userId },
    query: {},
    body: { business: String(biz._id) }
  });
  await look('customer', { user: { _id: userId }, query: {} }, 404);
  await look('customer-export', { user: { _id: userId }, query: {} }, 403);

  const rows = await AccessLog.find().sort({ at: 1 }).lean();
  assert.deepEqual(
    rows.map(r => [r.kind, String(r.business)]),
    [
      ['order-list', String(biz._id)],
      ['airway-bills', String(biz._id)]
    ]
  );
});

test('the log is kept a year and then removed by Mongo itself (TTL index)', async () => {
  await AccessLog.syncIndexes();
  const indexes = await AccessLog.collection.indexes();
  const ttl = indexes.find(i => i.expireAfterSeconds !== undefined);
  assert.equal(ttl.expireAfterSeconds, ACCESS_LOG_DAYS * 86_400);
  assert.deepEqual(ttl.key, { at: 1 });
});

test('only an Admin may read it, newest first, filtered by business, person or record', async () => {
  const a = await makeBusiness({ name: 'Shop A' });
  const b = await makeBusiness({ name: 'Shop B' });
  const someone = oid();
  const order = oid();
  await AccessLog.create([
    {
      user: userId,
      kind: 'order',
      business: a._id,
      ref: order,
      at: new Date('2026-12-01T05:00:00Z')
    },
    { user: someone, kind: 'customer-list', business: a._id, at: new Date('2026-12-02T05:00:00Z') },
    {
      user: someone,
      kind: 'order',
      business: b._id,
      ref: oid(),
      at: new Date('2026-12-03T05:00:00Z')
    }
  ]);

  const refused = await new Promise(resolve =>
    requireAdmin({ user: { role: { fullAccess: false } } }, {}, resolve)
  );
  assert.equal(refused.statusCode, 403);

  const read = async query =>
    (await runHandler(getAccessLog, { query: accessLogQuerySchema.parse(query) })).body;
  const shopA = await read({ business: String(a._id) });
  assert.equal(shopA.total, 2);
  assert.deepEqual(
    shopA.data.map(r => r.kind),
    ['customer-list', 'order'],
    'newest first'
  );
  assert.equal((await read({ user: String(someone) })).total, 2);
  assert.equal((await read({ ref: String(order) })).total, 1);
  assert.equal((await read({ from: '2026-12-02T00:00:00Z' })).total, 2);
});

test('a business data reset does not erase who looked at its customers', () => {
  const model = businessModels().find(m => m.modelName === 'AccessLog');
  assert.ok(model, 'it carries a business, so the reset sees it');
  assert.equal(resetFilter(model, oid()), null, 'and leaves it alone');
});

test('a new password: twelve characters, not common, not the person', () => {
  assert.equal(PASSWORD_MIN, 12);
  assert.match(passwordProblem('short-pass1'), /at least 12/);
  assert.match(passwordProblem('aaaaaaaaaaaaaa'), /different characters/);
  assert.match(passwordProblem('Password1234'), /too common/);
  const person = { email: 'hamza.khan@example.com', phone: '+92 300 1234567', name: 'Hamza Khan' };
  assert.match(passwordProblem('hamza.khan-2026', person), /email/);
  assert.match(passwordProblem('shop-1234567-pk', person), /phone/);
  assert.match(passwordProblem('Hamza-Hamza!!', person), /name/);
  assert.equal(passwordProblem('blue-lawn-suit-7', person), null);
  assert.equal(
    passwordProblem('hamza-likes-blue-lawn', person),
    null,
    'a name inside a longer phrase is fine'
  );
});

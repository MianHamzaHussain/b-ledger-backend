import { test, before, after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { connect, clear, disconnect, makeBusiness, oid } from './helpers/db.js';
import { fakeShopify, restoreShopify } from './helpers/shopify.js';
import Role from '../models/Role.js';
import User from '../models/User.js';
import ShopifyConnection from '../models/ShopifyConnection.js';
import { encryptSecret } from '../utils/secretBox.js';
import { runShopifySync } from '../utils/shopify/sync.js';

/**
 * Shopify tells us when an order is placed (the webhook); asking every 10 minutes is then only a safety net, kept
 * hourly. A store with no webhook is still asked every pass.
 */
before(connect);
after(disconnect);

let biz;
let actor;
const keep = process.env.API_PUBLIC_URL;

const connection = extra =>
  ShopifyConnection.create({
    business: biz._id,
    shop: 'test-shop',
    authType: 'oauth',
    accessTokenEnc: encryptSecret('at_live'),
    refreshTokenEnc: encryptSecret('rt_live'),
    tokenExpiresAt: new Date(Date.now() + 30 * 60_000),
    isActive: true,
    goLiveAt: new Date('2020-01-01T00:00:00Z'),
    createdBy: actor._id,
    ...extra
  });

beforeEach(async () => {
  biz = await makeBusiness({ name: 'Qam Style' });
  const admin = await Role.create({ name: `Admin ${oid()}`, fullAccess: true, isSystem: true });
  actor = await User.create({
    name: 'Connector',
    email: `w${Date.now()}${Math.floor(Math.random() * 1e6)}@example.com`,
    phone: '03001230000',
    password: 'a-long-enough-password-1',
    role: admin._id
  });
  delete process.env.API_PUBLIC_URL;
});

afterEach(async () => {
  restoreShopify();
  if (keep === undefined) delete process.env.API_PUBLIC_URL;
  else process.env.API_PUBLIC_URL = keep;
  await clear();
});

const minutesAgo = n => new Date(Date.now() - n * 60_000);

test('a store the webhook covers is not asked again within the hour', async () => {
  const fake = fakeShopify({ orders: [] });
  await connection({ webhookActive: true, lastSyncAt: minutesAgo(10) });

  await runShopifySync();
  assert.equal(fake.orderQueries, 0, 'no question: Shopify tells us about every order');
});

test('…but is double-checked once an hour has passed, in case an order was missed', async () => {
  const fake = fakeShopify({ orders: [] });
  await connection({ webhookActive: true, lastSyncAt: minutesAgo(90) });

  await runShopifySync();
  assert.equal(fake.orderQueries, 1);
});

test('a store with no webhook is asked on every pass, and a first pass always asks', async () => {
  const fake = fakeShopify({ orders: [] });
  await connection({ webhookActive: false, lastSyncAt: minutesAgo(10) });

  await runShopifySync();
  assert.equal(fake.orderQueries, 1);

  await ShopifyConnection.deleteMany({});
  await connection({ webhookActive: true });
  await runShopifySync();
  assert.equal(fake.orderQueries, 2, 'never checked yet: it is checked');
});

test('"Check now" for one business always asks, webhook or not', async () => {
  const fake = fakeShopify({ orders: [] });
  await connection({ webhookActive: true, lastSyncAt: minutesAgo(1) });

  await runShopifySync({ business: biz._id });
  assert.equal(fake.orderQueries, 1);
});

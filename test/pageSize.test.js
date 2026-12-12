import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { connect, clear, disconnect } from './helpers/db.js';
import advancedResults from '../middlewares/advancedResults.js';
import Category from '../models/Category.js';
import Brand from '../models/Brand.js';
import { getBrands } from '../controllers/brandController.js';
import { pageLimit } from '../utils/pageSize.js';

before(connect);
after(disconnect);
afterEach(clear);

const list = async query => {
  const req = { query, accessFilter: {} };
  const res = {};
  await advancedResults(Category, null, ['name'])(req, res, err => {
    if (err) throw err;
  });
  return res.advancedResults;
};

const make = (count, createdAt) =>
  Category.collection.insertMany(
    Array.from({ length: count }, (_, i) => ({ name: `c${i}`, createdAt }))
  );

test('a limit is 10 unless asked, never more than 100, and nonsense is 10', () => {
  assert.equal(pageLimit(undefined), 10);
  assert.equal(pageLimit('abc'), 10);
  assert.equal(pageLimit('0'), 10);
  assert.equal(pageLimit('5'), 5);
  assert.equal(pageLimit('100000'), 100);
});

test('a list answers 10 with a next page, and never more than 100', async () => {
  await make(105, new Date());
  const first = await list({});
  assert.equal(first.data.length, 10);
  assert.equal(first.pagination.next.page, 2);
  assert.equal((await list({ limit: '100000' })).data.length, 100);
});

test('rows made in the same millisecond page through with no repeat and none missing', async () => {
  await make(12, new Date('2026-12-01T10:00:00Z'));
  const one = await list({ page: '1' });
  const two = await list({ page: '2' });
  const ids = [...one.data, ...two.data].map(r => String(r._id));
  assert.equal(two.data.length, 2);
  assert.equal(new Set(ids).size, 12);
});

test('the Brands page is newest first', async () => {
  const business = new mongoose.Types.ObjectId();
  const createdBy = new mongoose.Types.ObjectId();
  await Brand.create({ business, name: 'Alpha', nameKey: 'alpha', createdBy });
  await new Promise(r => setTimeout(r, 5));
  await Brand.create({ business, name: 'Zulu', nameKey: 'zulu', createdBy });
  const body = await new Promise((resolve, reject) => {
    const res = { status: () => res, json: resolve };
    const query = { business: String(business), status: 'active', page: 1, limit: 10 };
    getBrands({ query, accessFilter: {} }, res, reject);
  });
  assert.equal(body.data[0].name, 'Zulu');
});

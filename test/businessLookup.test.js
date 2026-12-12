import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { connect, clear, disconnect, runHandler } from './helpers/db.js';
import Business from '../models/Business.js';
import {
  ownBusinessesOnly,
  lookupBusinesses,
  lookupBusiness
} from '../controllers/businessLookupController.js';
import { businessLookupQuerySchema } from '../schemas/businesses.js';

before(connect);
after(disconnect);
afterEach(clear);

const make = names =>
  Business.collection.insertMany(
    names.map(name => ({ _id: new mongoose.Types.ObjectId(), name, status: 'active' }))
  );

const admin = { id: 'a', role: { fullAccess: true }, assignedBusinesses: [] };
const staffOf = ids => ({ id: 's', role: { permissions: [] }, assignedBusinesses: ids });

const search = async (user, text) => {
  const req = { user, query: businessLookupQuerySchema.parse({ search: text }) };
  await new Promise(r => ownBusinessesOnly(req, {}, r));
  return (await runHandler(lookupBusinesses, req)).body.data;
};

test('an admin finds one among 150 by part of its name, with only the pick fields', async () => {
  await make(Array.from({ length: 150 }, (_, i) => `Shop ${i}`));
  const found = await search(admin, 'shop 149');
  assert.deepEqual(
    found.map(b => b.name),
    ['Shop 149']
  );
  assert.ok(Object.keys(found[0]).every(k => ['_id', 'name', 'logo', 'brandColor'].includes(k)));
  assert.equal((await search(admin, '')).length, 0, 'nothing until something is typed');
});

test('staff only ever find their own, and another one by id is a 404', async () => {
  const { insertedIds } = await make(['Mine', 'Theirs']);
  const user = staffOf([insertedIds[0]]);
  assert.equal((await search(user, 'mine')).length, 1);
  assert.equal((await search(user, 'theirs')).length, 0);
  const req = { user, params: { id: String(insertedIds[1]) } };
  await new Promise(r => ownBusinessesOnly(req, {}, r));
  await assert.rejects(runHandler(lookupBusiness, req), e => e.statusCode === 404);
});

test('no user fails closed', async () => {
  const err = await new Promise(r => ownBusinessesOnly({}, {}, r));
  assert.equal(err.statusCode, 401);
});

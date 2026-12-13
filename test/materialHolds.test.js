import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { connect, clear, disconnect } from './helpers/db.js';
import ProductionBatch from '../models/ProductionBatch.js';
import { onDraftsFor, draftBatchesFor } from '../utils/materialHolds.js';

before(connect);
after(disconnect);
afterEach(clear);

const business = new mongoose.Types.ObjectId();
const dye = new mongoose.Types.ObjectId();
const lace = new mongoose.Types.ObjectId();

const batch = (quantities, extra = {}) => {
  const _id = new mongoose.Types.ObjectId();
  return ProductionBatch.collection.insertOne({
    _id,
    business,
    status: 'open',
    batchNumber: String(Math.random()).slice(2, 8),
    createdAt: new Date(),
    lines: quantities.map(q => ({ costLines: [{ material: dye, materialQty: q }] })),
    ...extra
  });
};

test('only drafts count: closed, taken back and other businesses do not', async () => {
  await batch([1, 2]);
  await batch([0.5]);
  await batch([10], { status: 'closed' });
  await batch([10], { status: 'taken-back' });
  await batch([10], { business: new mongoose.Types.ObjectId() });
  const map = await onDraftsFor([business], [dye, lace]);
  assert.equal(map.get(String(dye)), 3.5);
  assert.equal(map.get(String(lace)), undefined);
});

test('a batch leaves its own use out, and the list is capped at ten with the rest counted', async () => {
  const first = await batch([1]);
  for (let i = 0; i < 11; i += 1) await batch([1]);
  const map = await onDraftsFor([business], [dye], { exceptBatch: first.insertedId });
  assert.equal(map.get(String(dye)), 11);
  const drafts = await draftBatchesFor(business, dye);
  assert.equal(drafts.batches.length, 10);
  assert.equal(drafts.more, 2);
});

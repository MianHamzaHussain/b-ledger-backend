import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  connect,
  clear,
  disconnect,
  makeBusiness,
  makeProduct,
  runHandler,
  userId
} from './helpers/db.js';
import ProductionBatch from '../models/ProductionBatch.js';
import Counter from '../models/Counter.js';
import '../models/Category.js';
import { createBatch } from '../controllers/productionController.js';
import { numberBatches } from '../utils/numberBatches.js';

before(connect);
after(disconnect);
afterEach(clear);

const admin = { id: userId, role: { fullAccess: true } };
const day = n => new Date(Date.UTC(2026, 10, n));

/** A batch from before numbers: written straight to the collection, so no number is given. */
const old = async (biz, product, createdAt) =>
  (
    await ProductionBatch.collection.insertOne({
      business: biz._id,
      product: product._id,
      status: 'closed',
      lines: [],
      totalQuantity: 0,
      totalCostPaisa: 0,
      createdBy: userId,
      createdAt,
      updatedAt: createdAt
    })
  ).insertedId;

const numbers = async biz =>
  (await ProductionBatch.find({ business: biz._id }).sort({ createdAt: 1 }).lean()).map(
    b => b.batchNumber
  );

test('N1 a dry run changes nothing', async () => {
  const biz = await makeBusiness();
  const product = await makeProduct(biz._id);
  await old(biz, product, day(1));
  const report = await numberBatches({});
  assert.equal(report.businesses[0].count, 1);
  assert.deepEqual(await numbers(biz), [undefined]);
  assert.equal(await Counter.countDocuments(), 0);
});

test('N2 oldest first, each business on its own', async () => {
  const a = await makeBusiness({ name: 'A' });
  const b = await makeBusiness({ name: 'B' });
  const pa = await makeProduct(a._id);
  const pb = await makeProduct(b._id);
  await old(a, pa, day(3));
  await old(a, pa, day(1));
  await old(a, pa, day(2));
  await old(b, pb, day(5));
  await numberBatches({ apply: true });
  assert.deepEqual(await numbers(a), ['0001', '0002', '0003']);
  assert.deepEqual(await numbers(b), ['0001']);
});

test('N3 a business with some numbered batches continues after the highest', async () => {
  const biz = await makeBusiness();
  const product = await makeProduct(biz._id);
  const first = await old(biz, product, day(1));
  await ProductionBatch.collection.updateOne({ _id: first }, { $set: { batchNumber: '0007' } });
  await old(biz, product, day(2));
  await old(biz, product, day(3));
  await numberBatches({ apply: true });
  assert.deepEqual(await numbers(biz), ['0007', '0008', '0009']);
});

test('N4 running it twice changes nothing the second time', async () => {
  const biz = await makeBusiness();
  const product = await makeProduct(biz._id);
  await old(biz, product, day(1));
  await numberBatches({ apply: true });
  const again = await numberBatches({ apply: true });
  assert.equal(again.businesses.length, 0);
  assert.deepEqual(await numbers(biz), ['0001']);
});

test('N5 the next new batch carries on from the highest', async () => {
  const biz = await makeBusiness();
  const product = await makeProduct(biz._id, [
    { label: 'M', costPrice: 0, salePrice: 2000, stock: 0 }
  ]);
  await old(biz, product, day(1));
  await old(biz, product, day(2));
  await numberBatches({ apply: true });
  const out = await runHandler(createBatch, {
    user: admin,
    body: {
      business: String(biz._id),
      product: String(product._id),
      lines: [
        {
          variantId: String(product.variants[0]._id),
          quantity: 1,
          costLines: [{ label: 'Opening', amount: 100, fund: 'opening' }]
        }
      ]
    }
  });
  assert.equal(out.body.data.batchNumber, '0003');
});

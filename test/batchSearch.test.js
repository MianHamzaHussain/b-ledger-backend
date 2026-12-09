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
import mongoose from 'mongoose';
import Product from '../models/Product.js';
import ProductionBatch from '../models/ProductionBatch.js';
import advancedResults from '../middlewares/advancedResults.js';
import { batchSearch } from '../middlewares/batchSearch.js';
import { BATCH_LIST_SELECT, BATCH_LIST_POPULATE } from '../utils/batchList.js';
import '../models/Category.js';
import { createBatch } from '../controllers/productionController.js';

/** `?search=` on the batch list: article name or number, or the batch number, inside the caller's businesses. */
before(connect);
after(disconnect);
afterEach(clear);

const admin = { id: userId, role: { fullAccess: true } };

const article = async (biz, name, articleNumber) => {
  const product = await makeProduct(biz._id, [
    { label: 'M', costPrice: 0, salePrice: 2000, stock: 0 }
  ]);
  await Product.updateOne({ _id: product._id }, { $set: { name, articleNumber } });
  return product;
};
const batchOf = async (biz, product) =>
  (
    await runHandler(createBatch, {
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
    })
  ).body.data;

/** The real chain: the search turns the text into a filter, then the list reads it. */
const list = async (query, accessFilter = {}) => {
  const req = { query: { ...query }, accessFilter };
  const res = {};
  // asyncHandler hands failures to `next`, so the step is awaited through its callback.
  await new Promise((resolve, reject) =>
    batchSearch(req, res, err => (err ? reject(err) : resolve()))
  );
  // advancedResults is a plain async handler: Express 5 awaits it, so a failure inside it is its rejection.
  await advancedResults(
    ProductionBatch,
    BATCH_LIST_POPULATE,
    [],
    BATCH_LIST_SELECT
  )(req, res, err => {
    if (err) throw err;
  });
  return res.advancedResults.data.map(b => `${b.batchNumber}:${b.product.articleNumber}`);
};

const seed = async () => {
  const biz = await makeBusiness({ name: 'Shop' });
  const green = await article(biz, 'Luxury Green', 'YFF9');
  const lilac = await article(biz, 'Royal Lilac', 'AB12');
  await batchOf(biz, green); // 0001
  await batchOf(biz, lilac); // 0002
  await batchOf(biz, green); // 0003
  return { biz, green, lilac };
};

test('S1 the article name or number finds its batches, in any case', async () => {
  const { biz } = await seed();
  const q = business => ({ business: String(business._id) });
  assert.deepEqual((await list({ ...q(biz), search: 'lux' })).sort(), ['0001:YFF9', '0003:YFF9']);
  assert.deepEqual((await list({ ...q(biz), search: 'LUX' })).sort(), ['0001:YFF9', '0003:YFF9']);
  assert.deepEqual((await list({ ...q(biz), search: 'yff9' })).sort(), ['0001:YFF9', '0003:YFF9']);
  assert.deepEqual(await list({ ...q(biz), search: 'lilac' }), ['0002:AB12']);
});

test('S2 12, #12 and 0012 find batch 0012; 2 finds 0002 and the article numbered AB12', async () => {
  const biz = await makeBusiness();
  const product = await article(biz, 'Plain', 'ZZ99');
  for (let i = 0; i < 12; i += 1) await batchOf(biz, product);
  const q = { business: String(biz._id) };
  assert.deepEqual(await list({ ...q, search: '12' }), ['0012:ZZ99']);
  assert.deepEqual(await list({ ...q, search: '#12' }), ['0012:ZZ99']);
  assert.deepEqual(await list({ ...q, search: '0012' }), ['0012:ZZ99']);

  const { biz: other } = await seed();
  // "12" is part of the article number AB12, so its batch comes too, plus no batch numbered 0012 here.
  assert.deepEqual(await list({ business: String(other._id), search: '12' }), ['0002:AB12']);
});

test('S3 a status chip narrows the search', async () => {
  const { biz } = await seed();
  await ProductionBatch.updateOne({ batchNumber: '0003', business: biz._id }, { status: 'closed' });
  const q = { business: String(biz._id), search: 'lux' };
  assert.deepEqual(await list({ ...q, status: 'closed' }), ['0003:YFF9']);
});

test('S4 a search never reaches another business', async () => {
  const mine = await seed();
  const theirs = await makeBusiness({ name: 'Theirs' });
  const stranger = await article(theirs, 'Luxury Green', 'QQ77');
  await batchOf(theirs, stranger);

  const own = { business: { $in: [mine.biz._id] } };
  assert.equal((await list({ search: 'lux' }, own)).length, 2, 'only the two of my business');
  assert.deepEqual(await list({ business: String(theirs._id), search: 'lux' }, own), []);
});

test('S5 text is text: a pattern or a made-up id finds nothing and never fails', async () => {
  const { biz } = await seed();
  const q = business => ({ business: String(business._id) });
  assert.deepEqual(await list({ ...q(biz), search: '.*' }), []);
  assert.deepEqual(await list({ ...q(biz), search: '(((' }), []);
  // A made-up id is the list's usual cast error (the error handler answers 404), never a crash in the search.
  await assert.rejects(list({ business: 'not-an-id', search: 'lux' }), /Cast to ObjectId/);
  // An operator smuggled into `business` is stripped by the list; what is left casts badly the same way.
  await assert.rejects(list({ business: { $ne: 'x' }, search: 'lux' }), /Cast to ObjectId/);
});

test('S6 an empty or spaces-only search lists everything', async () => {
  const { biz } = await seed();
  const q = { business: String(biz._id) };
  assert.equal((await list({ ...q, search: '' })).length, 3);
  assert.equal((await list({ ...q, search: '   ' })).length, 3);
  assert.equal((await list(q)).length, 3);
});

test('S7 a search longer than 60 characters is cut, not refused', async () => {
  const { biz } = await seed();
  const long = `lux${'x'.repeat(80)}`;
  assert.deepEqual(await list({ business: String(biz._id), search: long }), []);
  const ok = `lux${' '.repeat(80)}`; // trims to "lux"
  assert.equal((await list({ business: String(biz._id), search: ok })).length, 2);
  assert.ok(mongoose.connection.readyState === 1);
});

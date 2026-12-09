import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  connect,
  clear,
  disconnect,
  makeBusiness,
  makeProduct,
  makeParty,
  runHandler,
  userId
} from './helpers/db.js';
import ProductionBatch from '../models/ProductionBatch.js';
import advancedResults from '../middlewares/advancedResults.js';
import { BATCH_LIST_SELECT, BATCH_LIST_POPULATE } from '../utils/batchList.js';
import '../models/Category.js';
import {
  createBatch,
  closeBatch,
  updateBatch,
  getTakeBackPreview
} from '../controllers/productionController.js';

/** Batch numbers: per business, given at create, never changed, never taken from the body. */
before(connect);
after(disconnect);
afterEach(clear);

const admin = { id: userId, role: { fullAccess: true } };

const start = async (biz, extra = {}) => {
  const product = await makeProduct(biz._id, [
    { label: 'M', costPrice: 0, salePrice: 2000, stock: 0 }
  ]);
  const supplier = await makeParty(biz._id, 'supplier');
  const out = await runHandler(createBatch, {
    user: admin,
    body: {
      business: String(biz._id),
      product: String(product._id),
      lines: [
        {
          variantId: String(product.variants[0]._id),
          quantity: 5,
          costLines: [{ label: 'Cloth', amount: 5000, fund: 'cash', paidTo: String(supplier._id) }]
        }
      ],
      ...extra
    }
  });
  return { product, out, variantId: String(product.variants[0]._id), supplier };
};

test('B1 numbers run per business, from 0001', async () => {
  const a = await makeBusiness({ name: 'A' });
  const b = await makeBusiness({ name: 'B' });
  assert.equal((await start(a)).out.body.data.batchNumber, '0001');
  assert.equal((await start(a)).out.body.data.batchNumber, '0002');
  assert.equal((await start(b)).out.body.data.batchNumber, '0001');
});

test('B2 batches made at the same moment never share a number', async () => {
  const biz = await makeBusiness();
  const made = await Promise.all([start(biz), start(biz), start(biz), start(biz)]);
  const numbers = made.map(m => m.out.body.data.batchNumber).sort();
  assert.deepEqual(numbers, ['0001', '0002', '0003', '0004']);
});

test('B3 a number sent in the body is ignored', async () => {
  const biz = await makeBusiness();
  const { out } = await start(biz, { batchNumber: '9999' });
  assert.equal(out.body.data.batchNumber, '0001');
});

test('B4 closing, correcting and looking at a take back keep the number', async () => {
  const biz = await makeBusiness();
  const { out, variantId, supplier } = await start(biz);
  const id = out.body.data._id;
  await runHandler(closeBatch, {
    user: admin,
    resource: await ProductionBatch.findById(id),
    body: {}
  });
  assert.equal((await ProductionBatch.findById(id)).batchNumber, '0001');

  await runHandler(updateBatch, {
    user: admin,
    resource: await ProductionBatch.findById(id),
    body: {
      reason: 'Bill came in higher',
      lines: [
        {
          variantId,
          quantity: 5,
          costLines: [{ label: 'Cloth', amount: 6000, fund: 'cash', paidTo: String(supplier._id) }]
        }
      ]
    }
  });
  await runHandler(getTakeBackPreview, {
    user: admin,
    resource: await ProductionBatch.findById(id)
  });
  assert.equal((await ProductionBatch.findById(id)).batchNumber, '0001');
});

test('B5 the list carries the number', async () => {
  const biz = await makeBusiness();
  await start(biz);
  const req = { query: { business: String(biz._id) }, accessFilter: {} };
  const res = {};
  await new Promise((resolve, reject) =>
    advancedResults(
      ProductionBatch,
      BATCH_LIST_POPULATE,
      ['product'],
      BATCH_LIST_SELECT
    )(req, res, err => (err ? reject(err) : resolve()))
  );
  assert.equal(res.advancedResults.data[0].batchNumber, '0001');
});

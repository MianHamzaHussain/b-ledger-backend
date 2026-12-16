import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import {
  connect,
  clear,
  disconnect,
  runHandler,
  makeBusiness,
  makeProduct,
  makeParty,
  userId
} from './helpers/db.js';
import JournalEntry from '../models/JournalEntry.js';
import Material from '../models/Material.js';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import ProductionBatch from '../models/ProductionBatch.js';
import { createBatch, closeBatch, updateBatch } from '../controllers/productionController.js';
import { takeBackBatch } from '../utils/batchTakeBack.js';
import { buyMaterial, adjustMaterial } from '../controllers/materialController.js';
import { getHoldings, getJournalKinds } from '../controllers/financeController.js';
import { openingByKind } from '../utils/holdings.js';
import { accountByCode, CODES } from '../utils/chartOfAccounts.js';
import { postEntry, reverseEntry } from '../utils/ledger.js';
import { toPaisa } from '../utils/money.js';

before(connect);
after(disconnect);
afterEach(clear);

const admin = { id: String(userId), _id: userId, role: { fullAccess: true } };
const staff = permissions => ({
  id: String(userId),
  _id: userId,
  role: { permissions },
  assignedBusinesses: []
});

const view = async (biz, user = admin) =>
  (
    await runHandler(getHoldings, {
      user,
      query: { business: String(biz._id) },
      accessFilter: {}
    })
  ).body.data;

/** A closed batch of `quantity` pieces whose cost lines are given. */
const batch = async (biz, product, quantity, costLines) => {
  const made = await runHandler(createBatch, {
    body: {
      business: String(biz._id),
      product: String(product._id),
      lines: [{ variantId: String(product.variants[0]._id), quantity, costLines }]
    }
  });
  const id = made.body.data._id;
  await runHandler(closeBatch, { resource: await ProductionBatch.findById(id), body: {} });
  return id;
};

const emptyProduct = biz =>
  makeProduct(biz._id, [{ label: 'M', costPrice: 0, salePrice: 2000, stock: 0 }]);

test('total, opening and rest: only the opening line of a mixed batch counts', async () => {
  const biz = await makeBusiness();
  const supplier = String((await makeParty(biz._id, 'supplier'))._id);
  const product = await emptyProduct(biz);
  await batch(biz, product, 10, [{ label: 'Cloth', amount: 10000, fund: 'opening' }]);
  const other = await emptyProduct(biz);
  await batch(biz, other, 5, [
    { label: 'Cloth', amount: 3000, fund: 'cash', paidTo: supplier },
    { label: 'Tailor', amount: 2000, fund: 'opening' }
  ]);

  const data = await view(biz);
  assert.equal(data.stock.pieces, 15);
  assert.equal(data.stock.totalPaisa, toPaisa(15000));
  assert.equal(data.stock.openingPaisa, toPaisa(12000));
  assert.equal(data.stock.restPaisa, toPaisa(3000));
});

test('correcting and taking back an opening batch counts its opening once', async () => {
  const biz = await makeBusiness();
  const product = await emptyProduct(biz);
  const corrected = await batch(biz, product, 10, [
    { label: 'Cloth', amount: 10000, fund: 'opening' }
  ]);
  await runHandler(updateBatch, {
    user: admin,
    resource: await ProductionBatch.findById(corrected),
    body: {
      reason: 'wrong cost',
      lines: [
        {
          variantId: String(product.variants[0]._id),
          quantity: 10,
          costLines: [{ label: 'Cloth', amount: 12000, fund: 'opening' }]
        }
      ]
    }
  });
  assert.equal((await view(biz)).stock.openingPaisa, toPaisa(12000));

  const gone = await emptyProduct(biz);
  const goneId = await batch(biz, gone, 4, [{ label: 'Cloth', amount: 4000, fund: 'opening' }]);
  await takeBackBatch(await ProductionBatch.findById(goneId), {
    reason: 'entered twice',
    userId
  });
  assert.equal((await view(biz)).stock.openingPaisa, toPaisa(12000));
});

test('held pieces stay on the shelf, dispatched ones are on the way, below-zero never counts', async () => {
  const biz = await makeBusiness();
  const product = await makeProduct(biz._id, [
    { label: 'M', costPrice: 1000, salePrice: 2000, stock: 13 },
    { label: 'L', costPrice: 500, salePrice: 900, stock: -3 }
  ]);
  await Product.updateOne(
    { _id: product._id, 'variants.label': 'M' },
    { $set: { 'variants.$.reserved': 1 } }
  );
  await Order.collection.insertOne({
    _id: new mongoose.Types.ObjectId(),
    business: biz._id,
    status: 'dispatched',
    items: [{ quantity: 2, unitCost: 1000 }]
  });

  const data = await view(biz);
  assert.equal(data.stock.pieces, 14);
  assert.equal(data.stock.totalPaisa, toPaisa(14000));
  assert.deepEqual(data.onTheWay, { pieces: 2, costPaisa: toPaisa(2000) });

  await Order.updateMany({}, { $set: { status: 'delivered' } });
  assert.equal((await view(biz)).onTheWay.pieces, 0);
});

test('raw materials: total is what is on the shelf, opening is what was entered so', async () => {
  const biz = await makeBusiness();
  const material = await Material.create({
    business: biz._id,
    name: 'Dye',
    unit: 'piece',
    createdBy: userId
  });
  const party = String((await makeParty(biz._id, 'supplier'))._id);
  const buy = body =>
    runHandler(buyMaterial, { user: admin, resource: material, body: { ...body } });
  await buy({ quantity: 4, amount: 4000, opening: true });
  await buy({ quantity: 1, amount: 1000, method: 'cash', party });
  await runHandler(adjustMaterial, {
    user: admin,
    resource: await Material.findById(material._id),
    body: { kind: 'wasted', quantity: 1 }
  });

  const data = await view(biz);
  const stored = (await Material.findById(material._id)).valuePaisa;
  assert.equal(data.materials.totalPaisa, stored);
  assert.equal(data.materials.openingPaisa, toPaisa(4000));
  assert.equal(data.materials.restPaisa, stored - toPaisa(4000));
});

test('a person’s opening balances split into to get and to give, and a reversal takes it back', async () => {
  const biz = await makeBusiness();
  const opening = await accountByCode(biz._id, CODES.OPENING_BALANCES);
  const receivable = await accountByCode(biz._id, CODES.ACCOUNTS_RECEIVABLE);
  const payable = await accountByCode(biz._id, CODES.ACCOUNTS_PAYABLE);
  const post = (lines, userid = userId) =>
    postEntry({ business: biz._id, memo: 'o', source: { kind: 'opening' }, lines, userId: userid });
  const customer = await makeParty(biz._id, 'customer');
  const supplier = await makeParty(biz._id, 'supplier');
  const gets = await post([
    { account: receivable._id, party: customer._id, debitPaisa: 70000 },
    { account: opening._id, creditPaisa: 70000 }
  ]);
  await post([
    { account: opening._id, debitPaisa: 30000 },
    { account: payable._id, party: supplier._id, creditPaisa: 30000 }
  ]);

  let data = await view(biz);
  assert.equal(data.opening.toGetPaisa, 70000);
  assert.equal(data.opening.toGivePaisa, 30000);
  assert.equal(data.toGetPaisa, 70000);
  assert.equal(data.toGivePaisa, 30000);

  await reverseEntry(gets._id, { userId });
  data = await view(biz);
  assert.equal(data.opening.toGetPaisa, 0);
  assert.equal(data.opening.toGivePaisa, 30000);
});

test('costs and money are left out, not zeroed, for people who may not see them', async () => {
  const biz = await makeBusiness();
  const only = staff([{ resource: 'reports', actions: ['read'], scope: 'all' }]);
  const data = await view(biz, only);
  assert.equal(data.money, undefined);
  assert.equal(data.materials, undefined);
  assert.equal(data.fixedAssets, undefined);
  assert.equal(data.stock.totalPaisa, undefined);
  assert.equal(data.stock.pieces, 0);
  assert.equal(data.opening.stockPaisa, undefined);
  assert.equal(data.opening.totalPaisa, undefined);
  assert.equal(data.onTheWay.costPaisa, undefined);
});

test('another business is not found, and kinds are counted per business', async () => {
  const biz = await makeBusiness();
  const other = await makeBusiness({ name: 'Other' });
  await assert.rejects(
    runHandler(getHoldings, {
      user: admin,
      query: { business: String(biz._id) },
      accessFilter: { business: { $in: [other._id] } }
    }),
    e => e.statusCode === 404
  );
  const opening = await accountByCode(biz._id, CODES.OPENING_BALANCES);
  const cash = await accountByCode(biz._id, CODES.CASH);
  const post = kind =>
    postEntry({
      business: biz._id,
      memo: kind,
      source: { kind },
      lines: [
        { account: cash._id, debitPaisa: 100 },
        { account: opening._id, creditPaisa: 100 }
      ],
      userId
    });
  await post('expense');
  await post('expense');
  await post('capital');
  const kinds = (
    await runHandler(getJournalKinds, {
      user: admin,
      query: { business: String(biz._id) },
      accessFilter: {}
    })
  ).body.data;
  assert.deepEqual(kinds, [
    { kind: 'expense', count: 2 },
    { kind: 'capital', count: 1 }
  ]);
  assert.equal(await JournalEntry.countDocuments({ business: other._id }), 0);
});

test('opening entries are found through the account index', async () => {
  const biz = await makeBusiness();
  const opening = await accountByCode(biz._id, CODES.OPENING_BALANCES);
  await openingByKind(biz._id, opening._id);
  const plan = await JournalEntry.find({
    business: biz._id,
    'lines.account': opening._id
  }).explain('queryPlanner');
  assert.match(JSON.stringify(plan.queryPlanner.winningPlan), /IXSCAN/);
});

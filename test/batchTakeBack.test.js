import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
import Product from '../models/Product.js';
import Material from '../models/Material.js';
import MaterialMove from '../models/MaterialMove.js';
import Account from '../models/Account.js';
import ProductionBatch from '../models/ProductionBatch.js';
import JournalEntry from '../models/JournalEntry.js';
import PeriodLock from '../models/PeriodLock.js';
import { accountBalance, partyBalance } from '../utils/ledger.js';
import { createBatch, closeBatch, updateBatch } from '../controllers/productionController.js';
import { planTakeBack, takeBackBatch } from '../utils/batchTakeBack.js';
import { batchDeps } from '../utils/batchMoney.js';
import { changeVariant } from '../utils/stock.js';
import { batchTakeBackSchema } from '../schemas/production.js';

/**
 * Taking back a closed batch entered by mistake: every account, every size's stock and cost and the material store come back
 * to what they were BEFORE the batch closed, the batch stays (Taken back, with who and why), and it is refused in words
 * while any piece is sold or on an order.
 */
before(connect);
after(disconnect);
afterEach(async () => {
  batchDeps.changeVariant = changeVariant;
  await clear();
});

const admin = { id: userId, role: { fullAccess: true } };
let supplierId;

const costLines = amount => [{ label: 'Cloth', amount, fund: 'cash', paidTo: supplierId }];

async function setup({ sizes = ['M'], material = false } = {}) {
  const biz = await makeBusiness();
  supplierId = String((await makeParty(biz._id, 'supplier'))._id);
  const product = await makeProduct(
    biz._id,
    sizes.map(label => ({ label, costPrice: 0, salePrice: 2000, stock: 0 }))
  );
  const dye = material
    ? await Material.create({
        business: biz._id,
        name: 'Lace',
        unit: 'metre',
        stock: 10,
        valuePaisa: 10000,
        createdBy: userId
      })
    : null;
  const ids = product.variants.map(v => String(v._id));
  return { biz, product, ids, dye };
}

const books = async biz => {
  const out = {};
  for (const account of await Account.find({ business: biz._id })) {
    out[account.code] = await accountBalance(biz._id, account._id);
  }
  return out;
};
const shelf = async ctx =>
  JSON.stringify(
    (await Product.findById(ctx.product._id)).variants.map(v => [v.label, v.stock, v.costPrice])
  );

const close = async (ctx, lines) => {
  const made = await runHandler(createBatch, {
    body: { business: String(ctx.biz._id), product: String(ctx.product._id), lines }
  });
  const batch = await ProductionBatch.findById(made.body.data._id);
  await runHandler(closeBatch, { resource: batch, body: {} });
  return batch._id;
};
const take = async (batchId, reason = 'Entered in the wrong size') =>
  takeBackBatch(await ProductionBatch.findById(batchId), { reason, userId });

const refused = async (promise, text) =>
  assert.rejects(promise, err => {
    assert.match(err.message, text);
    return true;
  });

test('T1 nothing sold: every account, size and cost is what it was before the batch closed', async () => {
  const ctx = await setup();
  const before = { books: await books(ctx.biz), shelf: await shelf(ctx) };
  const batchId = await close(ctx, [
    { variantId: ctx.ids[0], quantity: 10, costLines: costLines(10000) }
  ]);
  assert.notEqual(await shelf(ctx), before.shelf);

  const done = await take(batchId);

  assert.equal(done.status, 'taken-back');
  assert.equal(done.takenBack.reason, 'Entered in the wrong size');
  assert.equal(String(done.takenBack.by), String(userId));
  assert.deepEqual(await books(ctx.biz), before.books, 'every account is back to the paisa');
  assert.equal(await shelf(ctx), before.shelf);
  assert.equal(done.correctingAt ?? null, null);
});

test('T2 with material: the material is back exactly and the Raw materials account is back', async () => {
  const ctx = await setup({ material: true });
  const before = await books(ctx.biz);
  const batchId = await close(ctx, [
    {
      variantId: ctx.ids[0],
      quantity: 5,
      costLines: [...costLines(2000), { material: String(ctx.dye._id), materialQty: 4 }]
    }
  ]);
  const used = await Material.findById(ctx.dye._id);
  assert.equal(used.stock, 6);

  await take(batchId);

  const back = await Material.findById(ctx.dye._id);
  assert.equal(back.stock, 10);
  assert.equal(back.valuePaisa, 10000);
  assert.deepEqual(await books(ctx.biz), before);
  assert.equal(await MaterialMove.countDocuments({ batch: batchId, kind: 'use' }), 0);
});

test('T3 a supplier paid now: their Khata and Cash are back where they started', async () => {
  const ctx = await setup();
  const cash = await books(ctx.biz);
  const owed = await partyBalance(ctx.biz._id, supplierId);
  const batchId = await close(ctx, [
    { variantId: ctx.ids[0], quantity: 10, costLines: costLines(10000) }
  ]);
  await take(batchId);
  assert.equal(await partyBalance(ctx.biz._id, supplierId), owed);
  assert.deepEqual(await books(ctx.biz), cash);
});

test('T4 pieces sold or on orders: refused in words, nothing posted', async () => {
  const ctx = await setup();
  const batchId = await close(ctx, [
    { variantId: ctx.ids[0], quantity: 10, costLines: costLines(10000) }
  ]);
  await Product.updateOne(
    { _id: ctx.product._id, 'variants._id': ctx.ids[0] },
    { $inc: { 'variants.$.stock': -3, totalStock: -3 } }
  );
  const entries = await JournalEntry.countDocuments();
  const was = await shelf(ctx);
  await refused(
    take(batchId),
    /3 of these M pieces are sold or on orders — correct the quantity instead/
  );
  assert.equal(await JournalEntry.countDocuments(), entries);
  assert.equal(await shelf(ctx), was);
  assert.equal((await ProductionBatch.findById(batchId)).status, 'closed');
});

test('T5 corrected first (cost only, nothing sold), then taken back: the close and the corrected close are both reversed', async () => {
  const ctx = await setup();
  const before = { books: await books(ctx.biz), shelf: await shelf(ctx) };
  const batchId = await close(ctx, [
    { variantId: ctx.ids[0], quantity: 10, costLines: costLines(10000) }
  ]);
  await runHandler(updateBatch, {
    user: admin,
    resource: await ProductionBatch.findById(batchId),
    body: {
      reason: 'The supplier billed more',
      lines: [{ variantId: ctx.ids[0], quantity: 10, costLines: costLines(12000) }]
    }
  });
  await take(batchId);
  assert.deepEqual(await books(ctx.biz), before.books);
  assert.equal(await shelf(ctx), before.shelf);
});

test('T6 twice, or two at once: one succeeds, the other is refused, one set of reversals', async () => {
  const ctx = await setup();
  const batchId = await close(ctx, [
    { variantId: ctx.ids[0], quantity: 10, costLines: costLines(10000) }
  ]);
  const originals = await JournalEntry.countDocuments();
  const results = await Promise.allSettled([take(batchId), take(batchId)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(await JournalEntry.countDocuments(), originals + 1, 'one reversal only');
  await refused(take(batchId), /already taken back/);
});

test('T7 the preview posts nothing, and says what the take-back will do', async () => {
  const ctx = await setup({ material: true });
  const batchId = await close(ctx, [
    {
      variantId: ctx.ids[0],
      quantity: 5,
      costLines: [...costLines(2000), { material: String(ctx.dye._id), materialQty: 4 }]
    }
  ]);
  const entries = await JournalEntry.countDocuments();
  const plan = await planTakeBack(await ProductionBatch.findById(batchId));
  assert.equal(await JournalEntry.countDocuments(), entries);
  assert.equal(plan.refusal, null);
  assert.deepEqual(plan.sizes, [{ variantLabel: 'M', quantity: 5, stockNow: 5, stockAfter: 0 }]);
  assert.equal(plan.money.find(m => m.kind === 'money').paisa, 200000);
  assert.deepEqual(
    plan.materials.map(m => [m.name, m.qty]),
    [['Lace', 4]]
  );

  await Product.updateOne(
    { _id: ctx.product._id, 'variants._id': ctx.ids[0] },
    { $inc: { 'variants.$.stock': -1, totalStock: -1 } }
  );
  const refusedPlan = await planTakeBack(await ProductionBatch.findById(batchId));
  await refused(
    take(batchId),
    new RegExp(refusedPlan.refusal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  );
});

test('T8 permission and scope are on the route: Delete, scoped, with a reason', async () => {
  const route = fs.readFileSync(new URL('../routes/production.js', import.meta.url), 'utf8');
  for (const path of ["'/:id/take-back-preview'", "'/:id/take-back'"]) {
    const at = route.indexOf(path);
    const chain = route.slice(at, route.indexOf(');', at));
    assert.match(chain, /can\('production', 'delete'\)/);
    assert.match(chain, /loadScoped\(ProductionBatch\)/);
  }
  assert.equal(batchTakeBackSchema.safeParse({}).success, false);
  assert.equal(batchTakeBackSchema.safeParse({ reason: 'x' }).success, false);
  assert.equal(batchTakeBackSchema.safeParse({ reason: 'Wrong size' }).success, true);
});

test('T9 a failure half-way is fully unwound: entries, stock, cost and claim as before', async () => {
  const ctx = await setup({ sizes: ['M', 'L'] });
  const batchId = await close(ctx, [
    { variantId: ctx.ids[0], quantity: 10, costLines: costLines(10000) },
    { variantId: ctx.ids[1], quantity: 10, costLines: costLines(10000) }
  ]);
  const was = {
    books: await books(ctx.biz),
    shelf: await shelf(ctx),
    entries: await JournalEntry.countDocuments()
  };
  let calls = 0;
  batchDeps.changeVariant = (...args) => {
    calls += 1;
    if (calls === 2) throw new Error('boom');
    return changeVariant(...args);
  };
  await assert.rejects(take(batchId), /boom/);
  assert.equal(await shelf(ctx), was.shelf);
  assert.equal(await JournalEntry.countDocuments(), was.entries);
  assert.deepEqual(await books(ctx.biz), was.books);
  const after = await ProductionBatch.findById(batchId);
  assert.equal(after.status, 'closed');
  assert.equal(after.correctingAt ?? null, null);
});

test('a locked today and a draft are refused in words', async () => {
  const ctx = await setup();
  const made = await runHandler(createBatch, {
    body: {
      business: String(ctx.biz._id),
      product: String(ctx.product._id),
      lines: [{ variantId: ctx.ids[0], quantity: 3, costLines: costLines(300) }]
    }
  });
  await refused(take(made.body.data._id), /draft batch is simply deleted/);
  const batchId = await close(ctx, [
    { variantId: ctx.ids[0], quantity: 10, costLines: costLines(10000) }
  ]);
  await PeriodLock.create({
    business: ctx.biz._id,
    periodEnd: new Date(Date.now() + 86_400_000),
    lockedBy: userId
  });
  await refused(take(batchId), /books are locked/);
});

test('B6 a size already short is refused in real numbers, and nothing is written', async () => {
  const ctx = await setup();
  const batchId = await close(ctx, [
    { variantId: ctx.ids[0], quantity: 10, costLines: costLines(10000) }
  ]);
  await Product.updateOne(
    { _id: ctx.product._id, 'variants._id': ctx.ids[0] },
    { $inc: { 'variants.$.stock': -11, totalStock: -11 } }
  );
  const entries = await JournalEntry.countDocuments();
  const was = await shelf(ctx);
  await refused(take(batchId), /M: all 10 are sold or on orders, and it is 1 short/);
  assert.equal(await JournalEntry.countDocuments(), entries);
  assert.equal(await shelf(ctx), was);
});

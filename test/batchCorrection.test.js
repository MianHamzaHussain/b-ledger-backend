import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  connect,
  clear,
  disconnect,
  makeBusiness,
  makeProduct,
  runHandler,
  userId,
  makeParty
} from './helpers/db.js';
import Product from '../models/Product.js';
import ProductionBatch from '../models/ProductionBatch.js';
import JournalEntry from '../models/JournalEntry.js';
import { accountByCode, CODES } from '../utils/chartOfAccounts.js';
import { accountBalance, postEntry } from '../utils/ledger.js';
import { createBatch, closeBatch, updateBatch } from '../controllers/productionController.js';
import { toPaisa } from '../utils/money.js';
import Account from '../models/Account.js';
import Order from '../models/Order.js';
import PeriodLock from '../models/PeriodLock.js';
import { createOrder } from '../controllers/orderController.js';
import { orderCreateSchema } from '../schemas/orders.js';
import { batchDeps, correctionMoney } from '../utils/batchMoney.js';
import { changeVariant } from '../utils/stock.js';

/**
 * A closed batch's quantities, costs and sale prices can be corrected by anyone holding Production batches → Delete (the Admin
 * and the Business Owner). The close entry is reversed and re-posted, the cost difference on units still in stock is
 * re-averaged into the variant, and the share on units already sold is trued up in COGS — so inventory and the product's
 * valuation stay in step.
 */

// Every paid cost names who was paid; this is that supplier, made with each test's business.
let supplierId;

before(connect);
after(disconnect);
afterEach(async () => {
  batchDeps.changeVariant = changeVariant;
  await clear();
});

const admin = { id: userId, role: { fullAccess: true } };
// Without Production batches → Delete: may change a draft, never correct a closed batch.
const staff = {
  id: userId,
  role: {
    fullAccess: false,
    permissions: [{ resource: 'production', actions: ['read', 'update'], scope: 'all' }]
  }
};
// A Business Owner: not full access, but holds Delete on production.
const owner = {
  id: userId,
  role: {
    fullAccess: false,
    permissions: [
      { resource: 'production', actions: ['read', 'create', 'update', 'delete'], scope: 'own' }
    ]
  }
};

const costLines = amount => [{ label: 'Cloth', amount, fund: 'cash', paidTo: supplierId }];

/** 10 units closed at Rs 10,000 (unit 1,000), then 4 of them sold. */
async function closedBatchWithSales() {
  const biz = await makeBusiness();
  supplierId = String((await makeParty(biz._id, 'supplier'))._id);
  const product = await makeProduct(biz._id, [
    { label: 'M', costPrice: 0, salePrice: 2000, stock: 0 }
  ]);
  const variantId = String(product.variants[0]._id);

  const created = await runHandler(createBatch, {
    body: {
      business: String(biz._id),
      product: String(product._id),
      lines: [{ variantId, quantity: 10, costLines: costLines(10000) }]
    }
  });
  const batch = await ProductionBatch.findById(created.body.data._id);
  await runHandler(closeBatch, { resource: batch, body: {} });

  // Selling 4 units takes them out of stock and expenses them at the old cost.
  await Product.updateOne(
    { _id: product._id, 'variants._id': variantId },
    { $inc: { 'variants.$.stock': -4 } }
  );
  await postEntry({
    business: biz._id,
    memo: 'sale of 4',
    lines: [
      { account: (await accountByCode(biz._id, CODES.COGS))._id, debitPaisa: toPaisa(4000) },
      { account: (await accountByCode(biz._id, CODES.INVENTORY))._id, creditPaisa: toPaisa(4000) }
    ],
    userId
  });
  return { biz, product, variantId, batchId: batch._id };
}

const correct = async (batchId, user, lines, reason = 'Supplier bill came in higher') =>
  runHandler(updateBatch, {
    user,
    resource: await ProductionBatch.findById(batchId),
    body: { lines, ...(reason === null ? {} : { reason }) }
  });

test('a role with only Update may not correct a closed batch; the database is unchanged', async () => {
  const { batchId, variantId } = await closedBatchWithSales();
  const entries = await JournalEntry.countDocuments();
  await assert.rejects(
    correct(batchId, staff, [{ variantId, quantity: 10, costLines: costLines(12000) }]),
    /ask an Admin to give you 'Production batches → Delete'/
  );
  assert.equal(await JournalEntry.countDocuments(), entries);
});

test('a Business Owner (Delete, not full access) can correct costs', async () => {
  const { batchId, variantId } = await closedBatchWithSales();
  const out = await correct(batchId, owner, [
    { variantId, quantity: 10, costLines: costLines(12000) }
  ]);
  assert.equal(out.status, 200);
  assert.equal(out.body.data.totalCostPaisa, toPaisa(12000));
});

test('a cost correction re-posts, re-averages stock and trues up COGS', async () => {
  const { biz, product, batchId, variantId } = await closedBatchWithSales();
  const before = await ProductionBatch.findById(batchId);

  const out = await correct(batchId, admin, [
    { variantId, quantity: 10, costLines: costLines(12000) }
  ]);

  // The old close entry is reversed and a new one takes its place.
  assert.notEqual(String(out.body.data.closeEntry), String(before.closeEntry));
  assert.ok(await JournalEntry.exists({ reversalOf: before.closeEntry }), 'reversed');
  assert.equal(out.body.data.totalCostPaisa, toPaisa(12000));

  // 6 units left: their share (6/10 of +2,000) lifts the unit cost to 1,200.
  const fresh = await Product.findById(product._id);
  assert.equal(fresh.variants[0].costPrice, 1200);
  assert.equal(fresh.variants[0].stock, 6, 'stock untouched');

  // 4 sold units: their share (4/10 of +2,000 = 800) moves to COGS — they now
  // cost 4 × 1,200 in total.
  const cogs = (await accountByCode(biz._id, CODES.COGS))._id;
  assert.equal(await accountBalance(biz._id, cogs), toPaisa(4800));

  // Inventory now holds exactly what is left: 6 × 1,200.
  const inventory = (await accountByCode(biz._id, CODES.INVENTORY))._id;
  assert.equal(await accountBalance(biz._id, inventory), toPaisa(7200));
});

// ── Quantities, sale prices and the history (Round 24) ───────────────────────────────────────────────

const books = async biz => {
  const out = {};
  for (const account of await Account.find({ business: biz._id })) {
    out[account.code] = await accountBalance(biz._id, account._id);
  }
  return out;
};
const moved = (before, after) => {
  const out = {};
  for (const code of Object.keys(after)) {
    if (after[code] !== (before[code] ?? 0)) out[code] = after[code] - (before[code] ?? 0);
  }
  return out;
};
const variantOf = async ctx => (await Product.findById(ctx.product._id)).variants[0];
const line = (ctx, quantity, amount = 10000, extra = {}) => ({
  variantId: ctx.variantId,
  quantity,
  costLines: costLines(amount),
  ...extra
});

test('the money rule: sold share + shelf share always add up to the whole cost change, to the paisa', () => {
  for (const [oldQty, newQty, c0, c1, free] of [
    [10, 12, 1000000, 1000000, 6],
    [10, 8, 1000000, 1000000, 6],
    [10, 12, 1000000, 1300000, 6],
    [7, 3, 777777, 123457, 2],
    [10, 10, 1000000, 1200000, 10],
    [10, 10, 1000000, 1200000, 0]
  ]) {
    const m = correctionMoney({ oldQty, newQty, oldCostPaisa: c0, newCostPaisa: c1, free });
    assert.equal(m.soldShare + m.inventoryMove, c1 - c0);
  }
});

test('C1 a Business Owner may correct; a role with only Update may not, and nothing changes', async () => {
  const ctx = await closedBatchWithSales();
  const entries = await JournalEntry.countDocuments();
  await assert.rejects(correct(ctx.batchId, staff, [line(ctx, 10, 12000)]), /Production batches/);
  assert.equal(await JournalEntry.countDocuments(), entries);
  const out = await correct(ctx.batchId, owner, [line(ctx, 10, 12000)]);
  assert.equal(out.status, 200);
});

test('C2 quantity up, 10 → 12 at the same cost: unit 833.33, the 4 sold trued down, every account to the paisa', async () => {
  const ctx = await closedBatchWithSales();
  const before = await books(ctx.biz);
  const out = await correct(ctx.batchId, admin, [line(ctx, 12)]);
  assert.equal(out.body.data.totalQuantity, 12);
  const v = await variantOf(ctx);
  assert.equal(v.stock, 8);
  assert.equal(v.costPrice, 833.33);
  // 4 sold pieces now cost 4 × (833.33 − 1,000) less: COGS down, Inventory up by the same.
  assert.deepEqual(moved(before, await books(ctx.biz)), {
    [CODES.INVENTORY]: 66667,
    [CODES.COGS]: -66667
  });
});

test('C3 quantity down, 10 → 8 with 6 free: unit 1,250, COGS up by 4 × 250, cash untouched', async () => {
  const ctx = await closedBatchWithSales();
  const before = await books(ctx.biz);
  await correct(ctx.batchId, admin, [line(ctx, 8)]);
  const v = await variantOf(ctx);
  assert.equal(v.stock, 4);
  assert.equal(v.costPrice, 1250);
  assert.deepEqual(moved(before, await books(ctx.biz)), {
    [CODES.INVENTORY]: -100000,
    [CODES.COGS]: 100000
  });
});

test('C4 lowering by more than is free is refused with how far it can go, and nothing is posted', async () => {
  const ctx = await closedBatchWithSales();
  // 4 held for orders, 2 free to sell.
  await Product.updateOne(
    { _id: ctx.product._id, 'variants._id': ctx.variantId },
    { $set: { 'variants.$.stock': 2, 'variants.$.reserved': 4 } }
  );
  const entries = await JournalEntry.countDocuments();
  const was = JSON.stringify((await Product.findById(ctx.product._id)).toObject());
  await assert.rejects(correct(ctx.batchId, admin, [line(ctx, 7)]), /at most 2/);
  assert.equal(await JournalEntry.countDocuments(), entries);
  assert.equal(JSON.stringify((await Product.findById(ctx.product._id)).toObject()), was);
  assert.equal((await ProductionBatch.findById(ctx.batchId)).correctingAt ?? null, null);
});

test('C5 cost and quantity together: the whole change is the Inventory change plus the COGS change', async () => {
  const ctx = await closedBatchWithSales();
  const before = await books(ctx.biz);
  await correct(ctx.batchId, admin, [line(ctx, 12, 13000)]);
  const m = moved(before, await books(ctx.biz));
  assert.equal(m[CODES.INVENTORY] + m[CODES.COGS], 13000 * 100 - 10000 * 100);
  assert.equal(m[CODES.CASH], -300000, 'the supplier was paid the 3,000 more in cash');
  assert.equal(m[CODES.INVENTORY], 266667);
  assert.equal(m[CODES.COGS], 33333);
});

test('C6 a sale price change is the article’s price; an open order keeps the price it was taken at', async () => {
  const ctx = await closedBatchWithSales();
  const order = (
    await runHandler(createOrder, {
      body: orderCreateSchema.parse({
        business: String(ctx.biz._id),
        customerName: 'Shakira',
        contactNumber: '03001112222',
        items: [
          {
            product: String(ctx.product._id),
            variantId: ctx.variantId,
            quantity: 1,
            unitPrice: 2000
          }
        ]
      })
    })
  ).body.data;
  await correct(ctx.batchId, admin, [line(ctx, 10, 10000, { salePrice: 2500 })]);
  assert.equal((await variantOf(ctx)).salePrice, 2500);
  assert.equal((await Order.findById(order._id)).items[0].unitPrice, 2000);
  assert.equal((await ProductionBatch.findById(ctx.batchId)).lines[0].salePrice, 2500);
});

test('C7 the history keeps the reason, who, from → to per size and the entries posted', async () => {
  const ctx = await closedBatchWithSales();
  await correct(ctx.batchId, admin, [line(ctx, 12, 13000, { salePrice: 2500 })], 'Counted wrongly');
  const batch = await ProductionBatch.findById(ctx.batchId);
  assert.equal(batch.corrections.length, 1);
  const c = batch.corrections[0];
  assert.equal(c.reason, 'Counted wrongly');
  assert.equal(String(c.by), String(userId));
  assert.deepEqual(
    [c.lines[0].qtyFrom, c.lines[0].qtyTo, c.lines[0].costFromPaisa, c.lines[0].costToPaisa],
    [10, 12, 1000000, 1300000]
  );
  assert.deepEqual([c.lines[0].saleFrom, c.lines[0].saleTo], [2000, 2500]);
  assert.ok(c.entries.length >= 3, 'the reversal, the corrected close and the true-up');
});

test('C8 a reason is required for a closed batch, and nothing changes without it', async () => {
  const ctx = await closedBatchWithSales();
  const entries = await JournalEntry.countDocuments();
  await assert.rejects(correct(ctx.batchId, admin, [line(ctx, 12)], null), /Say why/);
  await assert.rejects(correct(ctx.batchId, admin, [line(ctx, 12)], 'x'), /Say why/);
  assert.equal(await JournalEntry.countDocuments(), entries);
  assert.equal((await variantOf(ctx)).stock, 6);
});

test('C9 today locked: refused before any reversal is posted', async () => {
  const ctx = await closedBatchWithSales();
  await PeriodLock.create({
    business: ctx.biz._id,
    periodEnd: new Date(Date.now() + 86_400_000),
    lockedBy: userId
  });
  const entries = await JournalEntry.countDocuments();
  await assert.rejects(correct(ctx.batchId, admin, [line(ctx, 12)]), /locked week/);
  assert.equal(await JournalEntry.countDocuments(), entries, 'no reversal was posted');
});

test('C10 a stitched batch may not change quantity (costs only)', async () => {
  const biz = await makeBusiness({ stitchesSizes: true });
  supplierId = String((await makeParty(biz._id, 'supplier'))._id);
  const product = await makeProduct(biz._id, [
    { label: 'Unstitched', costPrice: 2500, salePrice: 4500, stock: 20 },
    { label: 'M', costPrice: 0, salePrice: 4500, stock: 0 }
  ]);
  const m = String(product.variants[1]._id);
  const made = await runHandler(createBatch, {
    body: {
      business: String(biz._id),
      product: String(product._id),
      sourceVariantId: String(product.variants[0]._id),
      lines: [{ variantId: m, quantity: 5, costLines: costLines(2000) }]
    }
  });
  await runHandler(closeBatch, {
    resource: await ProductionBatch.findById(made.body.data._id),
    body: {}
  });
  const entries = await JournalEntry.countDocuments();
  await assert.rejects(
    correct(made.body.data._id, admin, [{ variantId: m, quantity: 6, costLines: costLines(2000) }]),
    /stitched batch's quantities can't be corrected yet/
  );
  assert.equal(await JournalEntry.countDocuments(), entries);
  const ok = await correct(made.body.data._id, admin, [
    { variantId: m, quantity: 5, costLines: costLines(2500) }
  ]);
  assert.equal(ok.status, 200);
});

test('C11 a stock write that fails half-way is unwound: entries, stock and cost exactly as before, claim released', async () => {
  const biz = await makeBusiness();
  supplierId = String((await makeParty(biz._id, 'supplier'))._id);
  const product = await makeProduct(biz._id, [
    { label: 'M', costPrice: 0, salePrice: 2000, stock: 0 },
    { label: 'L', costPrice: 0, salePrice: 2000, stock: 0 }
  ]);
  const [m, l] = product.variants.map(v => String(v._id));
  const made = await runHandler(createBatch, {
    body: {
      business: String(biz._id),
      product: String(product._id),
      lines: [
        { variantId: m, quantity: 10, costLines: costLines(10000) },
        { variantId: l, quantity: 10, costLines: costLines(10000) }
      ]
    }
  });
  await runHandler(closeBatch, {
    resource: await ProductionBatch.findById(made.body.data._id),
    body: {}
  });
  const shelf = async () =>
    JSON.stringify(
      (await Product.findById(product._id)).variants.map(v => [v.label, v.stock, v.costPrice])
    );
  const was = {
    shelf: await shelf(),
    entries: await JournalEntry.countDocuments(),
    books: await books(biz)
  };

  let calls = 0;
  batchDeps.changeVariant = (...args) => {
    calls += 1;
    if (calls === 2) throw new Error('boom');
    return changeVariant(...args);
  };
  await assert.rejects(
    correct(made.body.data._id, admin, [
      { variantId: m, quantity: 12, costLines: costLines(10000) },
      { variantId: l, quantity: 12, costLines: costLines(10000) }
    ]),
    /boom/
  );
  assert.equal(await shelf(), was.shelf);
  assert.equal(await JournalEntry.countDocuments(), was.entries);
  assert.deepEqual(moved(was.books, await books(biz)), {});
  const after = await ProductionBatch.findById(made.body.data._id);
  assert.equal(after.correctingAt ?? null, null);
  assert.equal(after.corrections.length, 0);
});

test('C12 adding or dropping a size is refused, nothing changes', async () => {
  const ctx = await closedBatchWithSales();
  const entries = await JournalEntry.countDocuments();
  const other = await Product.findByIdAndUpdate(
    ctx.product._id,
    { $push: { variants: { label: 'L', costPrice: 0, salePrice: 2000, stock: 0 } } },
    { returnDocument: 'after' }
  );
  const extra = String(other.variants[1]._id);
  await assert.rejects(
    correct(ctx.batchId, admin, [
      line(ctx, 10),
      { variantId: extra, quantity: 1, costLines: costLines(100) }
    ]),
    /keeps its sizes/
  );
  await assert.rejects(
    correct(ctx.batchId, admin, [{ variantId: extra, quantity: 1, costLines: costLines(100) }]),
    /keeps its sizes/
  );
  assert.equal(await JournalEntry.countDocuments(), entries);
});

/** 7 pieces closed at Rs 8,150 each from opening stock, then orders took the size 2 below zero (6 still held). */
async function oversoldBatch({ article = true, size, stock = -2, reserved = 6 } = {}) {
  const biz = await makeBusiness();
  const product = await makeProduct(biz._id, [
    { label: 'L', costPrice: 0, salePrice: 12500, stock: 0 }
  ]);
  const variantId = String(product.variants[0]._id);
  const opening = amount => [{ label: 'Old Stock', amount, fund: 'opening' }];
  const made = await runHandler(createBatch, {
    body: {
      business: String(biz._id),
      product: String(product._id),
      lines: [{ variantId, quantity: 7, costLines: opening(57050) }]
    }
  });
  await runHandler(closeBatch, {
    resource: await ProductionBatch.findById(made.body.data._id),
    body: {}
  });
  await Product.updateOne(
    { _id: product._id, 'variants._id': variantId },
    {
      $set: {
        allowOversell: article,
        'variants.$.stock': stock,
        'variants.$.reserved': reserved,
        ...(size === undefined ? {} : { 'variants.$.allowOversell': size })
      }
    }
  );
  const lines = (quantity, amount) => [{ variantId, quantity, costLines: opening(amount) }];
  return { biz, product, variantId, batchId: made.body.data._id, lines };
}

const snapshot = async ctx => ({
  product: JSON.stringify((await Product.findById(ctx.product._id)).toObject()),
  entries: await JournalEntry.countDocuments(),
  books: await books(ctx.biz),
  corrections: (await ProductionBatch.findById(ctx.batchId)).corrections.length
});

test('B1 a size that keeps selling goes further below zero; only the opening stock and Inventory move', async () => {
  const ctx = await oversoldBatch();
  const before = await books(ctx.biz);
  const out = await correct(ctx.batchId, admin, ctx.lines(6, 48900));
  assert.equal(out.status, 200);
  const v = await variantOf(ctx);
  assert.equal(v.stock, -3);
  assert.equal(v.reserved, 6);
  assert.equal(v.costPrice, 8150);
  const m = moved(before, await books(ctx.biz));
  assert.deepEqual(Object.keys(m).sort(), [CODES.INVENTORY, CODES.OPENING_BALANCES].sort());
  assert.equal(m[CODES.INVENTORY], -815000);
  assert.equal(Math.abs(m[CODES.OPENING_BALANCES]), 815000);
  assert.equal(await JournalEntry.countDocuments({ memo: /units already sold/ }), 0);
  assert.equal(out.body.data.corrections.at(-1).lines[0].shortAfter, 3);
});

test('B2 an article that does not keep selling is refused, says it is short, and writes nothing', async () => {
  const ctx = await oversoldBatch({ article: false });
  const was = await snapshot(ctx);
  await assert.rejects(correct(ctx.batchId, admin, ctx.lines(6, 48900)), /already 2 short/);
  assert.deepEqual(await snapshot(ctx), was);
});

test('B3 a size switched off is refused even though the article keeps selling', async () => {
  const ctx = await oversoldBatch({ size: false });
  const was = await snapshot(ctx);
  await assert.rejects(correct(ctx.batchId, admin, ctx.lines(6, 48900)), /already 2 short/);
  assert.deepEqual(await snapshot(ctx), was);
});

test('B4 with 1 free and no overselling, lowering by 2 says how far it can go', async () => {
  const ctx = await oversoldBatch({ article: false, stock: 1 });
  await assert.rejects(correct(ctx.batchId, admin, ctx.lines(5, 40750)), err => {
    assert.match(err.message, /Only 1 .*at most 1$/);
    assert.doesNotMatch(err.message, /the rest sold/);
    return true;
  });
});

test('B5 with enough free pieces a lower quantity saves as before, with no shortage noted', async () => {
  const ctx = await oversoldBatch({ article: false, stock: 3, reserved: 0 });
  const out = await correct(ctx.batchId, admin, ctx.lines(6, 48900));
  assert.equal((await variantOf(ctx)).stock, 2);
  assert.equal(out.body.data.corrections.at(-1).lines[0].shortAfter ?? null, null);
});

test('B7 stock taken between the check and the write is refused and unwound', async () => {
  const ctx = await oversoldBatch({ article: false, stock: 3, reserved: 0 });
  const was = await snapshot(ctx);
  batchDeps.changeVariant = async (productId, variantId, change) => {
    await Product.updateOne(
      { _id: productId, 'variants._id': variantId },
      { $set: { 'variants.$.stock': 0 } }
    );
    return changeVariant(productId, variantId, change);
  };
  await assert.rejects(correct(ctx.batchId, admin, ctx.lines(6, 48900)), /at most 0/);
  assert.equal(await JournalEntry.countDocuments(), was.entries);
  assert.deepEqual(moved(was.books, await books(ctx.biz)), {});
  assert.equal((await ProductionBatch.findById(ctx.batchId)).corrections.length, 0);
});

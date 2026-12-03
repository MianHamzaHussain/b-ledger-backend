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
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import GoodsReceipt from '../models/GoodsReceipt.js';
import JournalEntry from '../models/JournalEntry.js';
import PeriodLock from '../models/PeriodLock.js';
import { accountByCode, CODES } from '../utils/chartOfAccounts.js';
import { accountBalance, partyBalance, trialBalance, reverseEntry } from '../utils/ledger.js';
import { can } from '../middlewares/permissions.js';
import {
  createGoodsReceipt,
  correctGoodsCost,
  returnGoods,
  undoGoodsReceipt
} from '../controllers/goodsReceiptController.js';
import { createOrder, updateOrderStatus } from '../controllers/orderController.js';
import {
  goodsReceiptCorrectCostSchema,
  goodsReceiptCreateSchema,
  goodsReceiptReturnSchema
} from '../schemas/goodsReceipts.js';
import { orderCreateSchema, orderStatusSchema } from '../schemas/orders.js';

/**
 * "Correct the price" on a delivery (receipt #0025: the supplier's price was typed wrong, and reversing the bill in Books left
 * the supplier owed nothing for goods that had arrived). Stock never moves. The supplier's bill moves by the difference on the
 * pieces we kept; the part for pieces still on the shelf goes to Inventory and re-averages the size's cost, the part for
 * pieces already sold goes to Cost of Goods Sold.
 */
before(connect);
after(disconnect);
afterEach(clear);

const admin = { id: userId, role: { fullAccess: true } };
const rupees = n => n * 100;

async function setup(stock = 0) {
  const biz = await makeBusiness();
  const supplier = await makeParty(biz._id, 'supplier', { name: 'ABGEEN BAHI FIDDA' });
  const product = await makeProduct(biz._id, [
    { label: 'XS', costPrice: 0, salePrice: 9000, stock }
  ]);
  const bal = async code => accountBalance(biz._id, (await accountByCode(biz._id, code))._id);
  return { biz, supplier, product, variant: String(product.variants[0]._id), bal };
}

const receive = async (ctx, quantity, unitCost) =>
  runHandler(createGoodsReceipt, {
    user: admin,
    body: goodsReceiptCreateSchema.parse({
      business: String(ctx.biz._id),
      party: String(ctx.supplier._id),
      lines: [{ product: String(ctx.product._id), variantId: ctx.variant, quantity, unitCost }]
    })
  }).then(r => r.body.data);

const correct = (ctx, receipt, unitCost, reason = 'wrong price typed', extra = {}) =>
  runHandler(correctGoodsCost, {
    user: admin,
    resource: extra.resource ?? receipt,
    body: goodsReceiptCorrectCostSchema.parse({
      lines: [{ line: String(receipt.lines[0]._id), unitCost }],
      reason
    })
  }).then(r => r.body.data);

const variantOf = async ctx => (await Product.findById(ctx.product._id)).variants[0];
const owed = ctx => partyBalance(ctx.biz._id, ctx.supplier._id);
const fresh = async receipt => GoodsReceipt.findById(receipt._id);

test('both pieces on the shelf, 1,000 → 1,200: the supplier is owed 400 more, Inventory and the average cost follow', async () => {
  const ctx = await setup();
  const receipt = await receive(ctx, 2, 1000);
  assert.equal(await owed(ctx), -rupees(2000));
  const out = await correct(ctx, await fresh(receipt), 1200);

  assert.equal(await owed(ctx), -rupees(2400), 'owed 400 more');
  assert.equal(await ctx.bal(CODES.INVENTORY), rupees(2400));
  assert.equal(await ctx.bal(CODES.COGS), 0);
  const variant = await variantOf(ctx);
  assert.equal(variant.costPrice, 1200);
  assert.equal(variant.stock, 2, 'stock never moves');
  assert.equal(out.lines[0].unitCostPaisa, rupees(1200));
  assert.equal(out.totalCostPaisa, rupees(2400));

  const saved = await fresh(receipt);
  assert.equal(saved.corrections.length, 1);
  assert.equal(saved.corrections[0].reason, 'wrong price typed');
  assert.equal(saved.corrections[0].differencePaisa, rupees(400));
  assert.deepEqual(
    saved.corrections[0].lines.map(l => [l.fromPaisa, l.toPaisa]),
    [[rupees(1000), rupees(1200)]]
  );
  assert.equal(await JournalEntry.countDocuments({ _id: saved.corrections[0].entry }), 1);
  assert.equal((await trialBalance(ctx.biz._id)).balanced, true);
});

test('lowering a price is the mirror: the supplier is owed less', async () => {
  const ctx = await setup();
  const receipt = await receive(ctx, 2, 1000);
  await correct(ctx, await fresh(receipt), 800);
  assert.equal(await owed(ctx), -rupees(1600));
  assert.equal(await ctx.bal(CODES.INVENTORY), rupees(1600));
  assert.equal((await variantOf(ctx)).costPrice, 800);
  assert.equal((await trialBalance(ctx.biz._id)).balanced, true);
});

test('receipt #0025’s shape: the piece is already sold — the difference goes to cost of goods sold, stock and cost stay', async () => {
  const ctx = await setup();
  const receipt = await receive(ctx, 1, 4320);
  // The piece went straight to an order: nothing on the shelf.
  await Product.collection.updateOne(
    { _id: ctx.product._id },
    { $set: { 'variants.0.stock': 0, totalStock: 0 } }
  );
  const inventoryBefore = await ctx.bal(CODES.INVENTORY);

  await correct(ctx, await fresh(receipt), 5000);

  assert.equal(await owed(ctx), -rupees(5000), 'owed the right price');
  assert.equal(await ctx.bal(CODES.COGS), rupees(680));
  assert.equal(await ctx.bal(CODES.INVENTORY), inventoryBefore, 'Inventory unchanged');
  const variant = await variantOf(ctx);
  assert.equal(variant.costPrice, 4320, 'the size’s cost is not touched for pieces already gone');
  assert.equal(variant.stock, 0);
  assert.equal((await trialBalance(ctx.biz._id)).balanced, true);
});

test('one piece on the shelf and one already sold: the difference is split between Inventory and cost of goods sold', async () => {
  const ctx = await setup();
  const receipt = await receive(ctx, 2, 1000);
  await Product.collection.updateOne(
    { _id: ctx.product._id },
    { $set: { 'variants.0.stock': 1, totalStock: 1 } }
  );
  await correct(ctx, await fresh(receipt), 1300);
  assert.equal(await owed(ctx), -rupees(2600));
  assert.equal(await ctx.bal(CODES.INVENTORY), rupees(2000) + rupees(300), '1 on the shelf × 300');
  assert.equal(await ctx.bal(CODES.COGS), rupees(300), '1 sold × 300');
  assert.equal((await variantOf(ctx)).costPrice, 1300, 'the one on the shelf now costs 1,300');
  assert.equal((await trialBalance(ctx.biz._id)).balanced, true);
});

test('a piece sold without stock, then delivered: its cost is 4,320 at delivery plus the 680 booked now = 5,000', async () => {
  const ctx = await setup();
  await Product.updateOne({ _id: ctx.product._id }, { $set: { allowOversell: true } });
  const sold = await runHandler(createOrder, {
    body: orderCreateSchema.parse({
      business: String(ctx.biz._id),
      customerName: 'Afshan',
      contactNumber: '03001112222',
      items: [
        { product: String(ctx.product._id), variantId: ctx.variant, quantity: 1, unitPrice: 9000 }
      ]
    })
  }).then(r => Order.findById(r.body.data._id));

  const receipt = await receive(ctx, 1, 4320);
  await correct(ctx, await fresh(receipt), 5000);
  // The piece is already spoken for (nothing on the shelf), so the difference is booked at once.
  assert.equal(await ctx.bal(CODES.COGS), rupees(680));
  assert.equal(await owed(ctx), -rupees(5000));

  let order = await runHandler(updateOrderStatus, {
    resource: sold,
    body: orderStatusSchema.parse({
      status: 'dispatched',
      courier: String((await makeParty(ctx.biz._id, 'courier'))._id),
      trackingId: 'TRK-1'
    })
  }).then(r => Order.findById(r.body.data._id));
  order = await runHandler(updateOrderStatus, {
    resource: order,
    body: orderStatusSchema.parse({ status: 'delivered', deliveryCharge: 200 })
  }).then(r => Order.findById(r.body.data._id));

  assert.equal(order.status, 'delivered');
  // Delivery takes the size's cost, still 4,320 (the piece was never on the shelf to re-average): 680 + 4,320 = 5,000.
  assert.equal(await ctx.bal(CODES.COGS), rupees(5000));
  assert.equal((await trialBalance(ctx.biz._id)).balanced, true);
});

test('after one piece is sent back only the kept piece is corrected, and a later send-back credits at the new price', async () => {
  const ctx = await setup();
  const receipt = await receive(ctx, 2, 1000);
  await runHandler(returnGoods, {
    user: admin,
    resource: await fresh(receipt),
    body: goodsReceiptReturnSchema.parse({
      lines: [{ lineId: String(receipt.lines[0]._id), quantity: 1 }]
    })
  });
  assert.equal(await owed(ctx), -rupees(1000), 'one piece kept at 1,000');

  const out = await correct(ctx, await fresh(receipt), 1200);
  assert.equal(await owed(ctx), -rupees(1200), 'only the kept piece moved: +200, not +400');
  assert.equal(out.corrections[0].differencePaisa, rupees(200));

  await runHandler(returnGoods, {
    user: admin,
    resource: await fresh(receipt),
    body: goodsReceiptReturnSchema.parse({
      lines: [{ lineId: String(receipt.lines[0]._id), quantity: 1 }]
    })
  });
  assert.equal(await owed(ctx), 0, 'the last piece went back at the corrected 1,200');
});

test('refused, with nothing posted: the same prices, a line not on the delivery, a bill reversed in Books', async () => {
  const ctx = await setup();
  const receipt = await receive(ctx, 2, 1000);
  const entries = await JournalEntry.countDocuments({ business: ctx.biz._id });

  await assert.rejects(correct(ctx, await fresh(receipt), 1000), /Nothing to change/);
  await assert.rejects(
    runHandler(correctGoodsCost, {
      user: admin,
      resource: await fresh(receipt),
      body: goodsReceiptCorrectCostSchema.parse({
        lines: [{ line: '000000000000000000000000', unitCost: 1200 }],
        reason: 'wrong price typed'
      })
    }),
    /not on this delivery/
  );

  await reverseEntry(receipt.receiveEntry, { userId, memo: 'reversed in Books by mistake' });
  const afterReverse = await JournalEntry.countDocuments({ business: ctx.biz._id });
  await assert.rejects(correct(ctx, await fresh(receipt), 1200), /reversed in Books/);
  assert.equal(await JournalEntry.countDocuments({ business: ctx.biz._id }), afterReverse);
  assert.equal(entries + 1, afterReverse);
  assert.equal((await fresh(receipt)).corrections.length, 0);
});

test('a locked week refuses, and nothing changes', async () => {
  const ctx = await setup();
  const receipt = await receive(ctx, 2, 1000);
  await PeriodLock.create({
    business: ctx.biz._id,
    periodEnd: new Date(Date.now() + 86_400_000),
    lockedBy: userId
  });
  await assert.rejects(correct(ctx, await fresh(receipt), 1200), /locked/);
  assert.equal((await variantOf(ctx)).costPrice, 1000);
  assert.equal((await fresh(receipt)).lines[0].unitCostPaisa, rupees(1000));
  assert.equal((await fresh(receipt)).corrections.length, 0);
});

test('the request needs a reason and a line; a price can not be negative', () => {
  assert.throws(() => goodsReceiptCorrectCostSchema.parse({ lines: [], reason: 'typo' }));
  assert.throws(() =>
    goodsReceiptCorrectCostSchema.parse({ lines: [{ line: 'a', unitCost: 5 }], reason: '' })
  );
  assert.throws(() =>
    goodsReceiptCorrectCostSchema.parse({ lines: [{ line: 'a', unitCost: -1 }], reason: 'typo' })
  );
});

test('without See costs the route refuses: the permission gate says no', async () => {
  const nobody = {
    id: userId,
    role: { fullAccess: false, permissions: [] },
    permissionOverrides: []
  };
  await assert.rejects(
    new Promise((resolve, reject) =>
      can('costs', 'read')({ user: nobody }, {}, err => (err ? reject(err) : resolve()))
    ),
    /permission/i
  );
});

test('a corrected delivery can not be deleted — its correction would be left owed; sending everything back clears it', async () => {
  const ctx = await setup();
  const receipt = await receive(ctx, 2, 1000);
  await correct(ctx, await fresh(receipt), 1200);
  await assert.rejects(
    runHandler(undoGoodsReceipt, { user: admin, resource: await fresh(receipt) }),
    /price was corrected/
  );
  assert.equal(await owed(ctx), -rupees(2400), 'nothing changed');
  assert.equal((await variantOf(ctx)).stock, 2);

  await runHandler(returnGoods, {
    user: admin,
    resource: await fresh(receipt),
    body: goodsReceiptReturnSchema.parse({
      lines: [{ lineId: String(receipt.lines[0]._id), quantity: 2 }]
    })
  });
  assert.equal(await owed(ctx), 0, 'both pieces went back at the corrected price');
  assert.equal(await ctx.bal(CODES.INVENTORY), 0);
});

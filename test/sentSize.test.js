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
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import Account from '../models/Account.js';
import Category from '../models/Category.js';
import JournalEntry from '../models/JournalEntry.js';
import PeriodLock from '../models/PeriodLock.js';
import ProductionBatch from '../models/ProductionBatch.js';
import { CODES } from '../utils/chartOfAccounts.js';
import { accountBalance } from '../utils/ledger.js';
import {
  createOrder,
  updateOrderStatus,
  sentDifferentSize,
  getSizeOptions,
  getSentSizePreview
} from '../controllers/orderController.js';
import { createBatch, closeBatch } from '../controllers/productionController.js';
import { getBusiness, updateBusiness } from '../controllers/businessController.js';
import { orderCreateSchema, orderStatusSchema, orderSentSizeSchema } from '../schemas/orders.js';
import { businessUpdateSchema } from '../schemas/businesses.js';
import { sentSizeDeps, sentSizePreview, changeSentSize } from '../utils/sentSize.js';
import { voidOrder } from '../utils/voidOrder.js';
import Business from '../models/Business.js';
import { assertInvariant } from './helpers/stockInvariant.js';

/**
 * "Sent a different size": an order for M went out as L. The order is corrected to what physically left and stock follows
 * the shipment. Purple Mehrani: S / M / L, M costs 4,000 and L 4,500. Every account is compared before and after.
 */
before(connect);
after(disconnect);
afterEach(async () => {
  sentSizeDeps.afterTakeSent = async () => {};
  await clear();
});

let seq = 0;

async function setup({ stock = { S: 3, M: 10, L: 5 } } = {}) {
  const biz = await makeBusiness();
  const product = await makeProduct(biz._id, [
    { label: 'S', costPrice: 4000, salePrice: 12000, stock: stock.S },
    { label: 'M', costPrice: 4000, salePrice: 12000, stock: stock.M },
    { label: 'L', costPrice: 4500, salePrice: 12000, stock: stock.L }
  ]);
  await Product.updateOne({ _id: product._id }, { name: 'Purple Mehrani' });
  const courier = await makeParty(biz._id, 'courier');
  const id = label => String(product.variants.find(v => v.label === label)._id);
  return { biz, product, courier, id };
}

const variant = async (ctx, label) =>
  (await Product.findById(ctx.product._id)).variants.find(v => v.label === label);
const free = async (ctx, label) => (await variant(ctx, label)).stock;
const reserved = async (ctx, label) => (await variant(ctx, label)).reserved ?? 0;

const books = async ctx => {
  const out = {};
  for (const account of await Account.find({ business: ctx.biz._id })) {
    out[account.code] = await accountBalance(ctx.biz._id, account._id);
  }
  return out;
};
const delta = (before, after) => {
  const out = {};
  for (const code of Object.keys(after)) {
    if (after[code] !== (before[code] ?? 0)) out[code] = after[code] - (before[code] ?? 0);
  }
  return out;
};

const newOrder = async (ctx, { label = 'M', quantity = 1, extraItems = [] } = {}) => {
  const out = await runHandler(createOrder, {
    body: orderCreateSchema.parse({
      business: String(ctx.biz._id),
      customerName: 'Shakira',
      contactNumber: '03001112222',
      items: [
        {
          product: String(ctx.product._id),
          variantId: ctx.id(label),
          quantity,
          unitPrice: 12000
        },
        ...extraItems
      ]
    })
  });
  return Order.findById(out.body.data._id);
};
const setStatus = (order, body) =>
  runHandler(updateOrderStatus, { resource: order, body: orderStatusSchema.parse(body) }).then(r =>
    Order.findById(r.body.data._id)
  );
const dispatch = (ctx, order) => {
  seq += 1;
  return setStatus(order, {
    status: 'dispatched',
    courier: String(ctx.courier._id),
    trackingId: `TRK${seq}`
  });
};
const deliver = async (ctx, order) =>
  setStatus(await dispatch(ctx, order), { status: 'delivered', deliveryCharge: 200 });

const send = (order, ctx, label, { line, quantity = 1, note } = {}, user = { id: userId }) =>
  runHandler(sentDifferentSize, {
    resource: order,
    user,
    body: orderSentSizeSchema.parse({
      line: String(line ?? order.items[0]._id),
      variantId: ctx.id(label),
      quantity,
      ...(note ? { note } : {})
    })
  }).then(r => Order.findById(r.body.data._id));

const refused = async (promise, text) => {
  await assert.rejects(promise, err => {
    assert.equal(err.statusCode ?? err.status ?? 400, 400);
    assert.match(err.message, text);
    return true;
  });
};

/** What a refused change must leave alone: the order, the products and the journal. */
const frozen = async (ctx, order) => ({
  order: JSON.stringify((await Order.findById(order._id)).toObject()),
  products: JSON.stringify((await Product.find({ business: ctx.biz._id })).map(p => p.toObject())),
  entries: await JournalEntry.countDocuments()
});

test('S1 dispatched: M goes back on the shelf, L comes off it, the order reads L and nothing posts', async () => {
  const ctx = await setup();
  let order = await dispatch(ctx, await newOrder(ctx));
  const before = { m: await free(ctx, 'M'), l: await free(ctx, 'L'), books: await books(ctx) };
  const entries = await JournalEntry.countDocuments();

  order = await send(order, ctx, 'L', { note: 'Customer agreed on the phone' });

  assert.equal(await free(ctx, 'M'), before.m + 1);
  assert.equal(await free(ctx, 'L'), before.l - 1);
  assert.equal(await reserved(ctx, 'M'), 0);
  assert.equal(await reserved(ctx, 'L'), 0, 'a dispatched order holds nothing');
  assert.equal(order.items.length, 1);
  assert.equal(order.items[0].variantLabel, 'L');
  assert.equal(String(order.items[0].variantId), ctx.id('L'));
  assert.equal(order.items[0].unitPrice, 12000);
  assert.equal(order.total, 12000);
  assert.equal(order.items[0].unitCost, 4500);
  assert.deepEqual(delta(before.books, await books(ctx)), {});
  assert.equal(await JournalEntry.countDocuments(), entries);
  const event = order.activity.at(-1);
  assert.equal(event.kind, 'items');
  assert.match(event.text, /Sent L instead of M \(1 piece\) — Customer agreed on the phone/);
  assert.equal(String(event.by), String(userId));
  assert.equal(order.sizeChangingAt ?? null, null);
  await assertInvariant(ctx.biz._id);
});

test("S2 dispatched then delivered: the sale's cost is L's", async () => {
  const ctx = await setup();
  let order = await dispatch(ctx, await newOrder(ctx));
  order = await send(order, ctx, 'L');
  const before = await books(ctx);
  await setStatus(order, { status: 'delivered', deliveryCharge: 200 });
  const moved = delta(before, await books(ctx));
  assert.equal(moved[CODES.COGS], 450000, 'COGS is L at 4,500, not M at 4,000');
});

test('S3 delivered M → L: one entry dated today, Dr COGS / Cr Inventory 500, the sale and cash untouched', async () => {
  const ctx = await setup();
  let order = await deliver(ctx, await newOrder(ctx));
  const before = await books(ctx);
  const entries = await JournalEntry.countDocuments();

  order = await send(order, ctx, 'L');

  const moved = delta(before, await books(ctx));
  assert.deepEqual(moved, { [CODES.COGS]: 50000, [CODES.INVENTORY]: -50000 });
  assert.equal(await JournalEntry.countDocuments(), entries + 1);
  const entry = await JournalEntry.findOne({ 'source.ref': String(order._id) }).sort({
    createdAt: -1
  });
  assert.equal(entry.source.kind, 'order');
  assert.match(entry.memo, /Sent L instead of M — order #/);
  assert.equal(entry.date.toDateString(), new Date().toDateString());
  assert.equal(order.items[0].unitCost, 4500);
  assert.equal(await free(ctx, 'M'), 10);
  assert.equal(await free(ctx, 'L'), 4);
});

test('S4 delivered L → M (a cheaper one): the mirror entry for 500', async () => {
  const ctx = await setup();
  let order = await deliver(ctx, await newOrder(ctx, { label: 'L' }));
  const before = await books(ctx);
  order = await send(order, ctx, 'M');
  assert.deepEqual(delta(before, await books(ctx)), {
    [CODES.COGS]: -50000,
    [CODES.INVENTORY]: 50000
  });
  assert.equal(order.items[0].unitCost, 4000);
});

test('S5 returned: the line is relabelled, no stock moves on any size and nothing posts', async () => {
  const ctx = await setup();
  let order = await dispatch(ctx, await newOrder(ctx));
  order = await setStatus(order, { status: 'returned', returnCharge: 0 });
  const stock = { s: await free(ctx, 'S'), m: await free(ctx, 'M'), l: await free(ctx, 'L') };
  const before = await books(ctx);
  const entries = await JournalEntry.countDocuments();

  order = await send(order, ctx, 'L');

  assert.equal(order.items[0].variantLabel, 'L');
  assert.equal(await free(ctx, 'S'), stock.s);
  assert.equal(await free(ctx, 'M'), stock.m);
  assert.equal(await free(ctx, 'L'), stock.l);
  assert.deepEqual(delta(before, await books(ctx)), {});
  assert.equal(await JournalEntry.countDocuments(), entries);
});

test('S6 two pieces, one sent as L: a new L line; sending another joins it (no third line)', async () => {
  const ctx = await setup();
  let order = await dispatch(ctx, await newOrder(ctx, { quantity: 2 }));
  order = await send(order, ctx, 'L');
  assert.equal(order.items.length, 2);
  const m = order.items.find(i => i.variantLabel === 'M');
  const l = order.items.find(i => i.variantLabel === 'L');
  assert.equal(m.quantity, 1);
  assert.equal(l.quantity, 1);
  assert.equal(l.unitPrice, 12000);
  assert.equal(order.total, 24000);

  order = await send(order, ctx, 'L', { line: m._id });
  assert.equal(order.items.length, 1, 'the M line is gone and the pieces joined the L line');
  assert.equal(order.items[0].variantLabel, 'L');
  assert.equal(order.items[0].quantity, 2);
  assert.equal(order.total, 24000);
});

test('S7 L has nothing free: allowed, L goes short, the preview says so and the invariant holds', async () => {
  const ctx = await setup({ stock: { S: 3, M: 10, L: 0 } });
  let order = await dispatch(ctx, await newOrder(ctx));
  const preview = await sentSizePreview(order, {
    line: String(order.items[0]._id),
    variantId: ctx.id('L'),
    quantity: 1
  });
  assert.equal(preview.refusal, null);
  assert.equal(preview.toFreeAfter, -1);
  assert.equal(preview.toShortAfter, 1);

  order = await send(order, ctx, 'L');
  assert.equal(await free(ctx, 'L'), -1);
  assert.equal(order.items[0].oversold, 1);
  await assertInvariant(ctx.biz._id);
});

test('S8 before dispatch: refused, "Edit the order", nothing changed', async () => {
  const ctx = await setup();
  const order = await newOrder(ctx);
  const was = await frozen(ctx, order);
  await refused(send(order, ctx, 'L'), /Edit the order to change its size/);
  assert.deepEqual(await frozen(ctx, order), was);
});

test('S9 refusals: each in words, and the database untouched', async () => {
  const ctx = await setup();
  const base = await dispatch(ctx, await newOrder(ctx, { quantity: 2 }));
  const line = String(base.items[0]._id);
  const other = await Product.create({
    business: ctx.biz._id,
    name: 'Other Dress',
    createdBy: userId,
    variants: [{ label: 'M', costPrice: 1, salePrice: 2, stock: 5 }]
  });
  const cases = [
    [{ variantId: ctx.id('M') }, /already on the order/],
    [{ variantId: String(other.variants[0]._id) }, /Only another size of Purple Mehrani/],
    [{ variantId: ctx.id('L'), quantity: 0 }, /Choose between 1 and 2|Only 1 piece/],
    [{ variantId: ctx.id('L'), quantity: 3 }, /Choose between 1 and 2/]
  ];
  for (const [patch, text] of cases) {
    const was = await frozen(ctx, base);
    await refused(
      changeSentSize(base, { line, variantId: ctx.id('L'), quantity: 1, ...patch }, userId),
      text
    );
    assert.deepEqual(await frozen(ctx, base), was);
  }

  // part of the line already came back
  await Order.updateOne(
    { _id: base._id },
    { returnedItems: [{ line: base.items[0]._id, quantity: 1 }] }
  );
  await refused(send(await Order.findById(base._id), ctx, 'L'), /came back or was exchanged/);
  await Order.updateOne({ _id: base._id }, { returnedItems: [] });

  // part of an exchange
  await Order.updateOne({ _id: base._id }, { exchangedFor: base._id });
  await refused(send(await Order.findById(base._id), ctx, 'L'), /came back or was exchanged/);
  await Order.updateOne({ _id: base._id }, { $unset: { exchangedFor: 1 } });

  // taken back, refunded
  for (const status of ['refunded', 'exchanged', 'cancelled']) {
    await Order.updateOne({ _id: base._id }, { status });
    await refused(send(await Order.findById(base._id), ctx, 'L'), /can't be changed here/);
  }
  await Order.updateOne(
    { _id: base._id },
    { status: 'voided', voided: { at: new Date(), by: userId, reason: 'x' } }
  );
  await refused(send(await Order.findById(base._id), ctx, 'L'), /taken back/);
});

test('S10 today locked: delivered is refused before any stock moves; dispatched is allowed', async () => {
  const ctx = await setup();
  const delivered = await deliver(ctx, await newOrder(ctx));
  const dispatched = await dispatch(ctx, await newOrder(ctx));
  await PeriodLock.create({
    business: ctx.biz._id,
    periodEnd: new Date(Date.now() + 86_400_000),
    lockedBy: userId
  });
  const was = await frozen(ctx, delivered);
  await refused(send(delivered, ctx, 'L'), /books are locked/);
  assert.deepEqual(await frozen(ctx, delivered), was);

  const done = await send(dispatched, ctx, 'L');
  assert.equal(done.items[0].variantLabel, 'L', 'nothing posts for a dispatched order');
});

test('S11 a failure half-way puts the stock back, deletes the entry and releases the claim', async () => {
  const ctx = await setup();
  const order = await deliver(ctx, await newOrder(ctx));
  const was = await frozen(ctx, order);
  const shelf0 = async () =>
    JSON.stringify(
      (await Product.find({ business: ctx.biz._id })).map(p => [
        p.totalStock,
        p.variants.map(v => [v.label, v.stock, v.reserved])
      ])
    );
  was.shelf = await shelf0();
  const lAt = await free(ctx, 'L');
  sentSizeDeps.afterTakeSent = async () => {
    throw new Error('boom');
  };
  await assert.rejects(send(order, ctx, 'L'), /boom/);
  const after = await Order.findById(order._id);
  assert.equal(after.sizeChangingAt ?? null, null, 'the claim is released');
  assert.equal(await free(ctx, 'L'), lAt);
  assert.equal(await JournalEntry.countDocuments(), was.entries);
  assert.equal(after.items[0].variantLabel, 'M');
  // Only `updatedAt` may differ: the pieces were taken and put back.
  const shelf = async () =>
    JSON.stringify(
      (await Product.find({ business: ctx.biz._id })).map(p => [
        p.totalStock,
        p.variants.map(v => [v.label, v.stock, v.reserved])
      ])
    );
  assert.equal(await shelf(), was.shelf);
});

test('S12 two at once: one wins, the other is told, and the stock moves once', async () => {
  const ctx = await setup();
  const order = await dispatch(ctx, await newOrder(ctx));
  const m = await free(ctx, 'M');
  const l = await free(ctx, 'L');
  const results = await Promise.allSettled([
    send(await Order.findById(order._id), ctx, 'L'),
    send(await Order.findById(order._id), ctx, 'L')
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const loser = results.find(r => r.status === 'rejected');
  assert.match(loser.reason.message, /right now|already on the order/);
  assert.equal(await free(ctx, 'M'), m + 1);
  assert.equal(await free(ctx, 'L'), l - 1);
});

test('S13 a later return of the corrected order puts L back, not M', async () => {
  const ctx = await setup();
  let order = await dispatch(ctx, await newOrder(ctx));
  const l0 = await free(ctx, 'L');
  order = await send(order, ctx, 'L');
  const m1 = await free(ctx, 'M');
  await setStatus(order, { status: 'returned', returnCharge: 0 });
  assert.equal(await free(ctx, 'L'), l0, 'the L that went out came back');
  assert.equal(await free(ctx, 'M'), m1, 'M is not touched again');
});

test('S14 taking a corrected delivered order back restores every account and the shelf', async () => {
  const ctx = await setup();
  const before = await books(ctx);
  const shelf = { m: await free(ctx, 'M'), l: await free(ctx, 'L') };
  let order = await deliver(ctx, await newOrder(ctx));
  order = await send(order, ctx, 'L');
  await voidOrder(order, { reason: 'Entered wrongly', userId });
  assert.deepEqual(delta(before, await books(ctx)), {});
  assert.equal(await free(ctx, 'M'), shelf.m);
  assert.equal(await free(ctx, 'L'), shelf.l);
});

test('S14b taking an order back is refused while its size is being changed, and nothing moves', async () => {
  const ctx = await setup();
  const order = await deliver(ctx, await newOrder(ctx));
  await Order.updateOne({ _id: order._id }, { sizeChangingAt: new Date() });
  const was = await frozen(ctx, order);
  await refused(
    voidOrder(await Order.findById(order._id), { reason: 'Entered wrongly', userId }),
    /size is being changed/
  );
  assert.deepEqual(await frozen(ctx, order), was);
  // A claim left behind by a crash stops blocking after 10 minutes.
  await Order.updateOne({ _id: order._id }, { sizeChangingAt: new Date(Date.now() - 11 * 60_000) });
  const done = await voidOrder(await Order.findById(order._id), {
    reason: 'Entered wrongly',
    userId
  });
  assert.equal(done.status, 'voided');
});

test('S15 permissions, scope, and a picker with no price or cost', async () => {
  const ctx = await setup();
  const order = await dispatch(ctx, await newOrder(ctx));
  const route = fs.readFileSync(new URL('../routes/orders.js', import.meta.url), 'utf8');
  for (const path of ["'/:id/size-options'", "'/:id/sent-size-preview'", "'/:id/sent-size'"]) {
    const at = route.indexOf(path);
    const chain = route.slice(at, route.indexOf(');', at));
    assert.match(chain, /can\('orders', 'update'\)/);
    assert.match(chain, /loadScoped\(Order\)/);
  }
  const options = (
    await runHandler(getSizeOptions, {
      resource: order,
      query: { line: String(order.items[0]._id) }
    })
  ).body.data;
  assert.deepEqual(options.map(o => o.label).sort(), ['L', 'S']);
  for (const o of options)
    assert.deepEqual(Object.keys(o).sort(), ['freeToSell', 'label', 'variantId']);
  await assert.rejects(
    runHandler(getSizeOptions, { resource: order, query: { line: String(ctx.product._id) } }),
    /not on this order/
  );
});

test('S16 preview posts nothing and shows the cost change only to someone who may see costs', async () => {
  const ctx = await setup();
  const order = await deliver(ctx, await newOrder(ctx));
  const entries = await JournalEntry.countDocuments();
  const stock = await free(ctx, 'L');
  const input = { line: String(order.items[0]._id), variantId: ctx.id('L'), quantity: 1 };
  const plain = await sentSizePreview(order, input, { canSeeCost: false });
  assert.equal('costChangePaisa' in plain, false);
  const withCost = await sentSizePreview(order, input, { canSeeCost: true });
  assert.equal(withCost.costChangePaisa, 50000);
  assert.equal(plain.slipSaysOld, false);
  assert.equal(await JournalEntry.countDocuments(), entries);
  assert.equal(await free(ctx, 'L'), stock);

  // through the handler: an admin-like user sees it, a plain one does not
  const admin = { id: userId, role: { fullAccess: true } };
  const viaAdmin = await runHandler(getSentSizePreview, {
    resource: order,
    user: admin,
    query: input
  });
  assert.equal(viaAdmin.body.data.costChangePaisa, 50000);
});

// ── Stitch only where a business stitches ──────────────────────────────────

async function stitchSetup(businessExtra = {}, options = ['One']) {
  const category = await Category.create({ name: `Cat ${seq++}`, variantOptions: options });
  const biz = await makeBusiness({
    name: `Stitch biz ${seq++}`,
    categories: [category._id],
    category: category._id,
    ...businessExtra
  });
  const supplier = await makeParty(biz._id, 'supplier');
  const product = await makeProduct(biz._id, [
    { label: 'Unstitched', costPrice: 2500, salePrice: 4500, stock: 20 },
    { label: 'M', costPrice: 0, salePrice: 4500, stock: 0 }
  ]);
  return { biz, product, supplier };
}
const stitchBatch = ctx =>
  runHandler(createBatch, {
    body: {
      business: String(ctx.biz._id),
      product: String(ctx.product._id),
      sourceVariantId: String(ctx.product.variants[0]._id),
      lines: [{ variantId: String(ctx.product.variants[1]._id), quantity: 2, costLines: [] }]
    }
  });

test('P1 the stitch setting: refused for a cosmetics business, allowed once turned on, by default for Unstitched, refused when off', async () => {
  // Cosmetics: no Unstitched-like size, field absent.
  const cosmetics = await stitchSetup();
  await assert.rejects(stitchBatch(cosmetics), /doesn't stitch one size from another/);
  await Business.updateOne({ _id: cosmetics.biz._id }, { stitchesSizes: true });
  assert.equal((await stitchBatch(cosmetics)).status, 201);

  // Clothing with "Unstitched": allowed by default; refused when switched off.
  const clothing = await stitchSetup({}, ['Unstitched', 'S', 'M']);
  assert.equal((await stitchBatch(clothing)).status, 201);
  await Business.updateOne({ _id: clothing.biz._id }, { stitchesSizes: false });
  await assert.rejects(stitchBatch(clothing), /Sent a different size/);

  // A closed stitched batch is untouched by the switch: it can still be closed / corrected.
  const closed = await stitchSetup({ stitchesSizes: true });
  const made = await stitchBatch(closed);
  await Business.updateOne({ _id: closed.biz._id }, { stitchesSizes: false });
  const batch = await ProductionBatch.findById(made.body.data._id);
  assert.equal((await runHandler(closeBatch, { resource: batch, body: {} })).status, 200);
  const stitched = await ProductionBatch.findById(made.body.data._id);
  assert.ok(stitched.sourceVariantId, 'the closed batch keeps its source');
});

test('P1b the business API: stitchesSizes is accepted (true, false, null) and read back resolved', async () => {
  const ctx = await stitchSetup({}, ['Unstitched']);
  const read = async () =>
    (await runHandler(getBusiness, { resource: await Business.findById(ctx.biz._id) })).body.data
      .stitchesSizes;
  assert.equal(await read(), true, 'worked out from the Unstitched size');
  for (const value of [false, true]) {
    const res = await runHandler(updateBusiness, {
      resource: await Business.findById(ctx.biz._id),
      body: businessUpdateSchema.parse({ stitchesSizes: value })
    });
    assert.equal(res.status, 200);
    assert.equal(await read(), value);
  }
  await runHandler(updateBusiness, {
    resource: await Business.findById(ctx.biz._id),
    body: businessUpdateSchema.parse({ stitchesSizes: null })
  });
  assert.equal(await read(), true, 'null lets the categories decide again');
});

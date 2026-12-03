import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { connect, clear, disconnect, runHandler } from './helpers/db.js';
import {
  setup,
  item,
  shakira,
  bal,
  lineOf,
  everyEntryBalances,
  swap,
  setStatus
} from './helpers/exchange.js';
import Order from '../models/Order.js';
import { CODES } from '../utils/chartOfAccounts.js';
import { createOrder, getExchangeQuote, getRefundQuote } from '../controllers/orderController.js';
import { orderCreateSchema, orderSwapSchema } from '../schemas/orders.js';

/**
 * A swap whose old order left more than the new item costs (order #0751: the old order held 15,200, the new item is 15,000
 * — here 16,000 and 15,800). By default that leftover counts toward the delivery charge, so the customer sends less than
 * the agreed charge. The shop can instead keep it (it was the first parcel's delivery charge): the customer then sends the
 * full agreed charge and the leftover becomes delivery income. The fixture's old parcel cost Rs 268.25 to deliver.
 */
before(connect);
after(disconnect);
afterEach(clear);

const swapWith = async (ctx, price, body = {}) => {
  const original = await shakira(ctx);
  const replacement = await swap(ctx, original, {
    lines: [{ line: lineOf(original, 0), quantity: 1 }],
    items: [item(ctx, 'S', price)],
    ...body
  });
  return { original, replacement };
};

const advanceOf = order => order.customerMoney.find(m => m.kind === 'advance')?.amountPaisa;

test('the leftover counts toward the agreed charge by default: they send 500, income is the 700 charge', async () => {
  const ctx = await setup();
  const { replacement } = await swapWith(ctx, 15800, { deliveryCharge: 700 });
  assert.equal(advanceOf(replacement), 50000);
  assert.equal(await bal(ctx, CODES.CASH), 50000);
  assert.equal(await bal(ctx, CODES.CHARGES_KEPT), -26825);
  assert.equal(await bal(ctx, CODES.DELIVERY_INCOME), -43175);
  assert.equal(replacement.codAmount, 0);
  assert.equal(replacement.refundDuePaisa, 0);
  await everyEntryBalances(ctx);
});

test('the shop keeps the leftover: they send the full 700 and the 200 becomes delivery income', async () => {
  const ctx = await setup();
  const { replacement } = await swapWith(ctx, 15800, { deliveryCharge: 700, keepLeftover: true });
  assert.equal(advanceOf(replacement), 70000, 'the customer sends the whole agreed charge');
  assert.equal(await bal(ctx, CODES.CASH), 70000);
  assert.equal(await bal(ctx, CODES.CHARGES_KEPT), -26825);
  assert.equal(await bal(ctx, CODES.DELIVERY_INCOME), -63175, '431.75 extra + the 200 kept');
  assert.equal(replacement.codAmount, 0);
  assert.equal(replacement.refundDuePaisa, 0, 'nothing is owed back');
  const kept = replacement.customerMoney.filter(m => m.kind === 'kept');
  assert.equal(
    kept.reduce((s, m) => s + m.amountPaisa, 0),
    90000,
    'the 700 charge and the 200'
  );
  assert.ok(kept.some(m => m.accountName === 'Leftover credit kept by the shop'));
  await everyEntryBalances(ctx);
});

test('the quote after delivery says so: charge 700, nothing from credit, 700 paid, 200 kept', async () => {
  const ctx = await setup();
  const { replacement } = await swapWith(ctx, 15800, { deliveryCharge: 700, keepLeftover: true });
  const quote = (await runHandler(getRefundQuote, { resource: replacement, query: {} })).body.data;
  assert.deepEqual(quote.exchangeCharge, {
    charge: 700,
    agreed: true,
    fromCredit: 0,
    paidDirect: 700,
    leftoverKept: 200
  });
});

test('a delivered replacement owes nothing back and its sale clears the held money', async () => {
  const ctx = await setup();
  let { replacement } = await swapWith(ctx, 15800, { deliveryCharge: 700, keepLeftover: true });
  replacement = await setStatus(replacement, {
    status: 'dispatched',
    courier: String(ctx.courier._id),
    trackingId: 'TRK-LEFT'
  });
  replacement = await setStatus(replacement, { status: 'delivered', deliveryCharge: 268.25 });
  assert.equal(replacement.refundDuePaisa, 0);
  assert.equal(await bal(ctx, CODES.CUSTOMER_ADVANCES), 0, 'every advance was used');
  await everyEntryBalances(ctx);
});

test('keepLeftover with nothing left over (a dearer item) is exactly the same as without it', async () => {
  const withIt = await setup();
  const a = await swapWith(withIt, 20000, { deliveryCharge: 300, keepLeftover: true });
  const incomeWith = await bal(withIt, CODES.DELIVERY_INCOME);
  const cashWith = await bal(withIt, CODES.CASH);
  await clear();
  const without = await setup();
  const b = await swapWith(without, 20000, { deliveryCharge: 300 });
  assert.equal(advanceOf(a.replacement), advanceOf(b.replacement));
  assert.equal(incomeWith, await bal(without, CODES.DELIVERY_INCOME));
  assert.equal(cashWith, await bal(without, CODES.CASH));
  assert.equal(
    a.replacement.customerMoney.filter(m => m.kind === 'kept').length,
    b.replacement.customerMoney.filter(m => m.kind === 'kept').length
  );
});

test('cancelling the replacement releases the delivery charge and the kept leftover together', async () => {
  const ctx = await setup();
  const { replacement } = await swapWith(ctx, 15800, { deliveryCharge: 700, keepLeftover: true });
  const cancelled = await setStatus(replacement, { status: 'cancelled' });
  assert.equal(await bal(ctx, CODES.DELIVERY_INCOME), 0);
  assert.equal(await bal(ctx, CODES.CHARGES_KEPT), 0);
  assert.equal(cancelled.customerMoney.filter(m => m.kind === 'kept').length, 0);
  await everyEntryBalances(ctx);
});

test('the quote offers the leftover and shows what each choice makes the customer send', async () => {
  const ctx = await setup();
  const original = await shakira(ctx);
  const ask = async keepLeftover =>
    (
      await runHandler(getExchangeQuote, {
        resource: original,
        query: {
          total: '15800',
          swap: 'true',
          lines: `${lineOf(original, 0)}:1`,
          charge: '700',
          ...(keepLeftover ? { keepLeftover: 'true' } : {})
        }
      })
    ).body.data;
  const counts = await ask(false);
  assert.equal(counts.leftover, 200);
  assert.equal(counts.keepsLeftover, false);
  assert.equal(counts.pays, 500);
  const keeps = await ask(true);
  assert.equal(keeps.leftover, 200, 'still offered, so the choice stays on screen');
  assert.equal(keeps.keepsLeftover, true);
  assert.equal(keeps.pays, 700);
  assert.equal(keeps.difference, 0);
});

test('a dearer swap has no leftover, and a free delivery can not keep one', async () => {
  const ctx = await setup();
  const original = await shakira(ctx);
  const dearer = (
    await runHandler(getExchangeQuote, {
      resource: original,
      query: { total: '20000', swap: 'true', lines: `${lineOf(original, 0)}:1`, charge: '300' }
    })
  ).body.data;
  assert.equal(dearer.leftover, 0);
  assert.throws(() =>
    orderSwapSchema.parse({
      items: [item(ctx, 'S', 15800)],
      freeCourier: true,
      freeReason: 'faulty piece',
      keepLeftover: true
    })
  );
});

test('the order saved as Order keeps no leftover row when the choice was not made', async () => {
  const ctx = await setup();
  const { replacement } = await swapWith(ctx, 15800, { deliveryCharge: 700 });
  const saved = await Order.findById(replacement._id);
  assert.equal(
    saved.customerMoney.some(m => m.accountName === 'Leftover credit kept by the shop'),
    false
  );
});

test('a kept leftover is given back on cancel even when no delivery charge was kept (the old parcel’s charge unknown)', async () => {
  const ctx = await setup();
  const created = await runHandler(createOrder, {
    body: orderCreateSchema.parse({
      business: String(ctx.biz._id),
      customerName: 'Afshan Kalim',
      contactNumber: '03001112222',
      items: [item(ctx, 'M', 16000)]
    })
  });
  let original = await Order.findById(created.body.data._id);
  original = await setStatus(original, {
    status: 'dispatched',
    courier: String(ctx.courier._id),
    trackingId: 'TRK-UNKNOWN'
  });
  // Delivered with no delivery charge recorded: the usual estimate is 0, so nothing else is kept back.
  original = await setStatus(original, { status: 'delivered' });
  const replacement = await swap(ctx, original, {
    items: [item(ctx, 'S', 15800)],
    keepLeftover: true
  });
  assert.equal(replacement.customerMoney.filter(m => m.kind === 'kept').length, 1);
  assert.equal(await bal(ctx, CODES.DELIVERY_INCOME), -20000);

  const cancelled = await setStatus(replacement, { status: 'cancelled' });
  assert.equal(
    await bal(ctx, CODES.DELIVERY_INCOME),
    0,
    'the 200 is not kept for a parcel that did not go'
  );
  assert.equal(cancelled.customerMoney.filter(m => m.kind === 'kept').length, 0);
  assert.equal(cancelled.refundDuePaisa, 1600000, 'the customer is owed everything they paid');
  await everyEntryBalances(ctx);
});

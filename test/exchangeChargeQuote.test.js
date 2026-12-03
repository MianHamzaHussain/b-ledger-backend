import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { connect, clear, disconnect, runHandler } from './helpers/db.js';
import { setup, item, shakira, lineOf, swap } from './helpers/exchange.js';
import Order from '../models/Order.js';
import {
  createReplacement,
  exchangeReturn,
  getRefundQuote
} from '../controllers/orderController.js';
import { orderExchangeReturnSchema, orderReplacementSchema } from '../schemas/orders.js';

/**
 * `GET /orders/:id/refund-quote` tells the order screen how an exchange's delivery charge was met, in plain figures: the
 * charge, how much of it the customer's leftover credit covered, and how much they paid directly. Display only — the
 * ledger and every other quote field are unchanged.
 */
before(connect);
after(disconnect);
afterEach(clear);

const quoteOf = async order =>
  (await runHandler(getRefundQuote, { resource: order, query: {} })).body.data;

/** Swap one item of the delivered order: the old one is worth 16,000, the new one costs `price`. */
async function swapped(ctx, price, deliveryCharge) {
  const original = await shakira(ctx);
  return swap(ctx, original, {
    lines: [{ line: lineOf(original, 0), quantity: 1 }],
    items: [item(ctx, 'S', price)],
    ...(deliveryCharge ? { deliveryCharge } : {})
  });
}

test('swap, credit above the price, agreed 700 (order #0751): 200 is covered by the leftover, 500 paid directly', async () => {
  const ctx = await setup();
  const { exchangeCharge } = await quoteOf(await swapped(ctx, 15800, 700));
  assert.deepEqual(exchangeCharge, {
    charge: 700,
    agreed: true,
    fromCredit: 200,
    paidDirect: 500,
    leftoverKept: 0
  });
});

test('swap, same price, agreed 500: nothing left over, all 500 paid directly', async () => {
  const ctx = await setup();
  const { exchangeCharge } = await quoteOf(await swapped(ctx, 16000, 500));
  assert.deepEqual(exchangeCharge, {
    charge: 500,
    agreed: true,
    fromCredit: 0,
    paidDirect: 500,
    leftoverKept: 0
  });
});

test('swap, dearer item, agreed 300: the whole charge is paid directly', async () => {
  const ctx = await setup();
  const { exchangeCharge } = await quoteOf(await swapped(ctx, 20000, 300));
  assert.deepEqual(exchangeCharge, {
    charge: 300,
    agreed: true,
    fromCredit: 0,
    paidDirect: 300,
    leftoverKept: 0
  });
});

test('item came back first, the usual estimate: not agreed, and the charge is the lines kept back', async () => {
  const ctx = await setup();
  const original = await shakira(ctx);
  const back = await runHandler(exchangeReturn, {
    resource: original,
    body: orderExchangeReturnSchema.parse({ lines: [{ line: lineOf(original, 0), quantity: 1 }] })
  }).then(r => Order.findById(r.body.data._id));
  const replacement = await runHandler(createReplacement, {
    resource: back,
    body: orderReplacementSchema.parse({ items: [item(ctx, 'S', 16000)] })
  }).then(r => Order.findById(r.body.data._id));
  const quote = await quoteOf(replacement);
  assert.equal(quote.exchangeCharge.agreed, false);
  assert.ok(quote.exchangeCharge.charge > 0);
  assert.equal(quote.exchangeCharge.charge, quote.totalCost);
  assert.equal(quote.exchangeCharge.paidDirect, quote.exchangeCharge.charge);
});

test('an ordinary order has no exchangeCharge, and its old figures are unchanged', async () => {
  const ctx = await setup();
  const plain = await quoteOf(await shakira(ctx));
  assert.equal(plain.exchangeCharge, null);
  assert.equal(plain.paid, 25000);
  assert.equal(plain.settled, false);
});

test('a cheaper exchange with nothing kept yet has no exchangeCharge — the costs wait for PostEx', async () => {
  const ctx = await setup();
  const cheaper = await quoteOf(await swapped(ctx, 11000));
  assert.equal(cheaper.exchangeCharge, null);
  assert.equal(cheaper.settled, false);
});

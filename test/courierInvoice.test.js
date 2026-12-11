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
  oid,
  userId
} from './helpers/db.js';
import Order from '../models/Order.js';
import JournalEntry from '../models/JournalEntry.js';
import CourierInvoice from '../models/CourierInvoice.js';
import Party from '../models/Party.js';
import Account from '../models/Account.js';
import { accountByCode, CODES } from '../utils/chartOfAccounts.js';
import { partyBalance, accountBalance } from '../utils/ledger.js';
import { updateOrderStatus, updateOrderPayment } from '../controllers/orderController.js';
import { getCourierItems, createCourierInvoice } from '../controllers/courierInvoiceController.js';
import { reverseJournalEntry } from '../controllers/financeController.js';
import { orderStatusSchema } from '../schemas/orders.js';
import { courierInvoiceSchema, invoiceMoneySchema } from '../schemas/parties.js';
import { toPaisa } from '../utils/money.js';
import { profitAndLoss } from '../utils/reports.js';

/**
 * The courier's weekly invoice settles two things per parcel, independently:
 * its COD and its charge. TCS may bill a parcel's charge one week and pay its
 * COD the next, so each must be tickable on its own.
 *
 * Every order here is a 2000 COD; at 2% + 2% the courier owes 1920 net.
 */

before(connect);
after(disconnect);
afterEach(clear);

let seq = 0;

async function setup() {
  const biz = await makeBusiness();
  const courier = await makeParty(biz._id, 'courier');
  const product = await makeProduct(biz._id);
  return { biz, courier, product };
}

async function parcel({ biz, courier, product }, outcome = 'delivered') {
  seq += 1;
  const variant = product.variants[0];
  const order = await Order.create({
    business: biz._id,
    customer: oid(),
    customerName: `Customer ${seq}`,
    contactNumber: '03001234567',
    items: [
      {
        product: product._id,
        variantId: variant._id,
        productName: product.name,
        quantity: 1,
        unitPrice: 2000,
        unitCost: 1000
      }
    ],
    courier: courier._id,
    trackingId: `TRK${seq}`,
    status: 'dispatched',
    createdBy: userId
  });
  const out = await runHandler(updateOrderStatus, {
    resource: order,
    body: orderStatusSchema.parse({ status: outcome })
  });
  return Order.findById(out.body.data._id);
}

const items = async courier =>
  (await runHandler(getCourierItems, { resource: courier })).body.data.items;

const invoice = async (courier, body) =>
  runHandler(createCourierInvoice, {
    resource: await Party.findById(courier._id),
    body: courierInvoiceSchema.parse({ invoiceDate: '2026-09-20', ...body })
  });

test('a delivered parcel is open for its COD and its charge; a return for its charge', async () => {
  const ctx = await setup();
  const delivered = await parcel(ctx);
  const returned = await parcel(ctx, 'returned');

  const open = await items(ctx.courier);
  const d = open.find(i => String(i.order) === String(delivered._id));
  const r = open.find(i => String(i.order) === String(returned._id));
  assert.deepEqual(d.cod, { cod: 2000, withholdingTax: 40, salesTax: 40, net: 1920 });
  assert.equal(d.deliveryChargeOpen, true);
  assert.equal(r.cod, null);
  assert.equal(r.returnChargeOpen, true);
});

test('TCS style: charges billed one week, the COD paid the next', async () => {
  const ctx = await setup();
  const order = await parcel(ctx);

  // Week 1 — only the charge, deducted from other money: nothing arrives.
  const week1 = await invoice(ctx.courier, {
    invoiceNumber: 'INV-1',
    charges: [{ order: String(order._id), kind: 'delivery', amount: 180 }]
  });
  assert.equal(week1.body.data.expected, -180);
  let after1 = await Order.findById(order._id);
  assert.equal(after1.deliveryChargePaisa, toPaisa(180));
  assert.equal(after1.paymentStatus, 'unpaid', 'COD still owed');

  const deliveryAcc = (await accountByCode(ctx.biz._id, CODES.DELIVERY_CHARGES))._id;
  assert.equal(await accountBalance(ctx.biz._id, deliveryAcc), toPaisa(180));

  // Week 2 — the COD, paid into cash.
  const week2 = await invoice(ctx.courier, {
    invoiceNumber: 'INV-2',
    received: 1920,
    cod: [String(order._id)]
  });
  assert.equal(week2.body.data.difference, 0);
  after1 = await Order.findById(order._id);
  assert.equal(after1.paymentStatus, 'paid');

  // It paid the full 1920 but billed 180 it had nothing to deduct from yet, so
  // we now owe it 180 — it will come off its next invoice.
  assert.equal(await partyBalance(ctx.biz._id, ctx.courier._id), -toPaisa(180));
  assert.equal((await items(ctx.courier)).length, 0, 'nothing left open');

  // The money went into the courier's own wallet, never a bank.
  const wallet = await Account.findOne({ business: ctx.biz._id, courier: ctx.courier._id });
  assert.equal(await accountBalance(ctx.biz._id, wallet._id), toPaisa(1920));
});

test('COD and charge on one invoice: expected is net minus the charge', async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  const b = await parcel(ctx, 'returned');

  const out = await invoice(ctx.courier, {
    invoiceNumber: 'PX-77',
    received: 1650,
    cod: [String(a._id)],
    charges: [
      { order: String(a._id), kind: 'delivery', amount: 150 },
      { order: String(b._id), kind: 'return', amount: 120 }
    ]
  });
  assert.equal(out.body.data.expected, 1920 - 150 - 120);
  assert.equal(out.body.data.difference, 0);
  assert.equal(await partyBalance(ctx.biz._id, ctx.courier._id), 0, 'courier square');

  const entry = await JournalEntry.findById(out.body.data.invoice.entry);
  assert.ok(entry.lines.some(l => /Delivery charge/.test(l.label)));
  assert.ok(entry.lines.some(l => /Return charge/.test(l.label)));
});

test('a short payment stays on the courier balance', async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  const out = await invoice(ctx.courier, {
    invoiceNumber: 'S-1',
    received: 1700,
    cod: [String(a._id)],
    charges: [{ order: String(a._id), kind: 'delivery', amount: 200 }]
  });
  assert.equal(out.body.data.difference, -20);
  assert.equal(
    await partyBalance(ctx.biz._id, ctx.courier._id),
    toPaisa(20),
    'courier still owes 20'
  );
});

test('the same invoice number is refused, and so is an already-settled item', async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  const b = await parcel(ctx);
  await invoice(ctx.courier, {
    invoiceNumber: 'DUP',
    charges: [{ order: String(a._id), kind: 'delivery', amount: 100 }]
  });

  await assert.rejects(
    invoice(ctx.courier, {
      invoiceNumber: 'DUP',
      charges: [{ order: String(b._id), kind: 'delivery', amount: 100 }]
    }),
    /already recorded/
  );
  await assert.rejects(
    invoice(ctx.courier, {
      invoiceNumber: 'OTHER',
      charges: [{ order: String(a._id), kind: 'delivery', amount: 100 }]
    }),
    /no open delivery charge/
  );
  await assert.rejects(invoice(ctx.courier, { invoiceNumber: 'EMPTY' }), /Tick the parcels/);
});

test("another courier's parcel can not be settled", async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  const other = await makeParty(ctx.biz._id, 'courier', { name: 'Other Courier' });
  await assert.rejects(
    invoice(other, {
      invoiceNumber: 'X',
      charges: [{ order: String(a._id), kind: 'delivery', amount: 100 }]
    }),
    /no open delivery charge/
  );
});

test('reversing an invoice reopens its CODs and charges and frees its number', async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  const out = await invoice(ctx.courier, {
    invoiceNumber: 'REV',
    received: 1740,
    cod: [String(a._id)],
    charges: [{ order: String(a._id), kind: 'delivery', amount: 180 }]
  });
  const entry = await JournalEntry.findById(out.body.data.invoice.entry);
  await runHandler(reverseJournalEntry, { resource: entry, body: {} });

  const reopened = await Order.findById(a._id);
  assert.equal(reopened.paymentStatus, 'unpaid');
  assert.equal(reopened.deliveryChargePaisa, undefined);
  assert.equal(await CourierInvoice.countDocuments(), 0);
  assert.equal((await items(ctx.courier)).length, 1);

  // The number can now be entered again, correctly.
  await invoice(ctx.courier, {
    invoiceNumber: 'REV',
    received: 1720,
    cod: [String(a._id)],
    charges: [{ order: String(a._id), kind: 'delivery', amount: 200 }]
  });
});

test('a courier parcel is marked paid through its invoice, not by hand', async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  await assert.rejects(
    runHandler(updateOrderPayment, { resource: a, body: { paymentStatus: 'paid' } }),
    /courier's invoice/
  );
});

test('profit says how many parcels still wait for the courier to bill them', async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  await parcel(ctx, 'returned');
  assert.equal((await profitAndLoss(ctx.biz._id)).unbilledCharges, 2);

  await invoice(ctx.courier, {
    invoiceNumber: 'P-1',
    charges: [{ order: String(a._id), kind: 'delivery', amount: 150 }]
  });
  assert.equal((await profitAndLoss(ctx.biz._id)).unbilledCharges, 1);
});

test('an invoice needs no number — the tracking numbers are what settle', async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  const b = await parcel(ctx);

  // Two weeks, neither with a number (a TCS week can have a blank one).
  const first = await invoice(ctx.courier, {
    invoiceNumber: '',
    received: 1920,
    cod: [String(a._id)]
  });
  assert.equal(first.body.data.invoice.invoiceNumber, undefined);
  await invoice(ctx.courier, {
    charges: [{ order: String(b._id), kind: 'delivery', amount: 200 }]
  });
  assert.equal(await CourierInvoice.countDocuments(), 2);

  // The per-parcel check still stops paying the same COD twice.
  await assert.rejects(
    invoice(ctx.courier, { received: 1920, cod: [String(a._id)] }),
    /no unpaid COD/
  );
});

// ---- Courier money goes into the courier's own wallet, and an old invoice's missing money can be recorded ----
import PeriodLock from '../models/PeriodLock.js';
import { addInvoiceMoney, getCourierInvoices } from '../controllers/courierInvoiceController.js';
import { courierWalletFor } from '../utils/moneyAccounts.js';

const walletOf = async ctx => courierWalletFor(ctx.biz._id, ctx.courier, userId);
const walletBalance = async ctx => accountBalance(ctx.biz._id, (await walletOf(ctx))._id);

/** An invoice as the old screen could make it: COD parcels marked paid, no money recorded and no entry at all. */
const oldInvoice = async (ctx, orders) => {
  await Order.updateMany(
    { _id: { $in: orders.map(o => o._id) } },
    { $set: { paymentStatus: 'paid' } }
  );
  return CourierInvoice.create({
    business: ctx.biz._id,
    courier: ctx.courier._id,
    invoiceNumber: 'OLD-1',
    invoiceDate: new Date('2026-09-01'),
    receivedPaisa: 0,
    expectedPaisa: toPaisa(1920) * orders.length,
    codOrders: orders.map(o => o._id),
    createdBy: userId
  });
};
const money = (ctx, inv, body) =>
  runHandler(addInvoiceMoney, {
    resource: ctx.courier,
    params: { invoiceId: String(inv._id) },
    body: invoiceMoneySchema.parse({ clientRef: `tap-${Math.random()}`, ...body })
  });

test("a new invoice's money goes into the courier's wallet — never a bank", async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  await invoice(ctx.courier, { received: 1920, cod: [String(a._id)] });
  assert.equal(await walletBalance(ctx), toPaisa(1920));
});

test('another account for the money is refused and nothing is written', async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  const cash = String((await accountByCode(ctx.biz._id, CODES.CASH))._id);
  const entries = await JournalEntry.countDocuments();
  await assert.rejects(
    invoice(ctx.courier, { received: 1920, account: cash, cod: [String(a._id)] }),
    /goes into .* wallet first/
  );
  assert.equal(await JournalEntry.countDocuments(), entries);
  assert.equal(await CourierInvoice.countDocuments(), 0);
  assert.equal((await Order.findById(a._id)).paymentStatus, 'unpaid');
});

test('a COD can not be ticked with nothing paid out: no entry, no invoice, no parcel marked paid', async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  const entries = await JournalEntry.countDocuments();
  await assert.rejects(
    invoice(ctx.courier, { cod: [String(a._id)] }),
    /This invoice pays Rs 1,920 for 1 parcel\. Enter what .* paid out\./
  );
  assert.equal(await JournalEntry.countDocuments(), entries);
  assert.equal(await CourierInvoice.countDocuments(), 0);
  assert.equal((await Order.findById(a._id)).paymentStatus, 'unpaid');
});

test('an old invoice with no money shows as missing, and "Money arrived" records it in the bank', async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  const inv = await oldInvoice(ctx, [a]);
  const cash = (await accountByCode(ctx.biz._id, CODES.CASH))._id;
  const owedBefore = await partyBalance(ctx.biz._id, ctx.courier._id);
  assert.equal(owedBefore, toPaisa(1920), 'the Khata still counts the paid COD');

  const list = await runHandler(getCourierInvoices, {
    resource: ctx.courier,
    query: { page: 1, limit: 20 }
  });
  assert.equal(list.body.data[0].moneyMissing, true);
  assert.equal(list.body.data[0].missing, 1920);

  const out = await money(ctx, inv, { amount: 1920, account: String(cash), date: '2026-09-02' });
  assert.equal(out.status, 201);
  assert.equal(await accountBalance(ctx.biz._id, cash), toPaisa(1920));
  assert.equal(await partyBalance(ctx.biz._id, ctx.courier._id), 0, 'the Khata agrees');
  const fresh = await CourierInvoice.findById(inv._id);
  assert.equal(fresh.receivedPaisa, toPaisa(1920));
  assert.equal(fresh.moneyEntries.length, 1);
  assert.ok((await Order.findById(a._id)).courierSettlement, 'the parcel now points at the money');

  const after = await runHandler(getCourierInvoices, {
    resource: ctx.courier,
    query: { page: 1, limit: 20 }
  });
  assert.equal(after.body.data[0].moneyMissing, false);
  assert.deepEqual(after.body.data[0].accounts.length, 1);
});

test('reversing that money puts the Khata and the bank back and leaves the parcel paid', async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  const inv = await oldInvoice(ctx, [a]);
  const cash = (await accountByCode(ctx.biz._id, CODES.CASH))._id;
  const out = await money(ctx, inv, { amount: 1920, account: String(cash) });
  const entry = await JournalEntry.findById(out.body.data.entry);
  await runHandler(reverseJournalEntry, { resource: entry, body: {} });

  assert.equal(await accountBalance(ctx.biz._id, cash), 0);
  assert.equal(await partyBalance(ctx.biz._id, ctx.courier._id), toPaisa(1920));
  const fresh = await CourierInvoice.findById(inv._id);
  assert.equal(fresh.receivedPaisa, 0);
  assert.equal(fresh.moneyEntries.length, 0);
  const parcelNow = await Order.findById(a._id);
  assert.equal(parcelNow.paymentStatus, 'paid', 'the invoice said it was paid — it stays paid');
  assert.equal(parcelNow.courierSettlement, undefined);
});

test('more than the invoice says needs a confirmation', async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  const inv = await oldInvoice(ctx, [a]);
  const cash = String((await accountByCode(ctx.biz._id, CODES.CASH))._id);
  await assert.rejects(
    money(ctx, inv, { amount: 2500, account: cash }),
    /more than the invoice says/
  );
  await money(ctx, inv, { amount: 2500, account: cash, allowOver: true });
});

test('money for an invoice dated in a locked week is refused, naming the day', async () => {
  const ctx2 = await setup();
  const b = await parcel(ctx2);
  const inv2 = await oldInvoice(ctx2, [b]);
  await PeriodLock.create({
    business: ctx2.biz._id,
    periodEnd: new Date('2099-01-01T00:00:00Z'),
    lockedBy: userId
  });
  const cash2 = String((await accountByCode(ctx2.biz._id, CODES.CASH))._id);
  await assert.rejects(
    money(ctx2, inv2, { amount: 1920, account: cash2, date: '2026-09-02' }),
    /locked through/
  );
  assert.equal((await CourierInvoice.findById(inv2._id)).moneyEntries.length, 0);
});

test('the same tap sent twice records the money once', async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  const inv = await oldInvoice(ctx, [a]);
  const cash = String((await accountByCode(ctx.biz._id, CODES.CASH))._id);
  const body = invoiceMoneySchema.parse({
    amount: 1920,
    account: cash,
    clientRef: 'one-tap-ref-1'
  });
  const req = { resource: ctx.courier, params: { invoiceId: String(inv._id) }, body };
  const first = await runHandler(addInvoiceMoney, req);
  const second = await runHandler(addInvoiceMoney, req);
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.data.entry.toString(), first.body.data.entry.toString());
  assert.equal(
    await accountBalance(ctx.biz._id, (await accountByCode(ctx.biz._id, CODES.CASH))._id),
    toPaisa(1920)
  );
  assert.equal((await CourierInvoice.findById(inv._id)).moneyEntries.length, 1);
});

test("an invoice's own entry can not be reversed while money recorded for it stands", async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  // A short payment: the entry exists, 920 still to come.
  const made = await invoice(ctx.courier, { received: 1000, cod: [String(a._id)] });
  const inv = made.body.data.invoice;
  const cash = String((await accountByCode(ctx.biz._id, CODES.CASH))._id);
  const extra = await money(ctx, inv, { amount: 920, account: cash });
  const own = await JournalEntry.findById(inv.entry);
  await assert.rejects(
    runHandler(reverseJournalEntry, { resource: own, body: {} }),
    /Reverse the money recorded for this invoice first/
  );
  // Reverse the money first, then the invoice can be undone.
  await runHandler(reverseJournalEntry, {
    resource: await JournalEntry.findById(extra.body.data.entry),
    body: {}
  });
  await runHandler(reverseJournalEntry, { resource: own, body: {} });
  assert.equal((await Order.findById(a._id)).paymentStatus, 'unpaid');
});

test("another courier's wallet can not receive an invoice's money", async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  const inv = await oldInvoice(ctx, [a]);
  const other = await makeParty(ctx.biz._id, 'courier', { name: 'Other Courier' });
  const theirs = await courierWalletFor(ctx.biz._id, other, userId);
  await assert.rejects(
    money(ctx, inv, { amount: 1920, account: String(theirs._id) }),
    /another courier/
  );
  const own = await walletOf(ctx);
  const ok = await money(ctx, inv, { amount: 1920, account: String(own._id) });
  assert.equal(ok.status, 201);
});

test('a short-paid invoice is listed as short, not as money never recorded', async () => {
  const ctx = await setup();
  const a = await parcel(ctx);
  await invoice(ctx.courier, { received: 1000, cod: [String(a._id)] });
  const list = await runHandler(getCourierInvoices, {
    resource: ctx.courier,
    query: { page: 1, limit: 20 }
  });
  assert.equal(list.body.data[0].moneyMissing, false);
  assert.equal(list.body.data[0].short, true);
  assert.equal(list.body.data[0].missing, 920);
});

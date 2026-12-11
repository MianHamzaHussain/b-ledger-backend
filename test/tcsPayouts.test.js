import { test, before, after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  connect,
  clear,
  disconnect,
  makeBusiness,
  makeParty,
  makeProduct,
  oid,
  runHandler,
  userId
} from './helpers/db.js';
import Order from '../models/Order.js';
import Party from '../models/Party.js';
import Account from '../models/Account.js';
import JournalEntry from '../models/JournalEntry.js';
import CourierPayment from '../models/CourierPayment.js';
import PeriodLock from '../models/PeriodLock.js';
import CourierInvoice from '../models/CourierInvoice.js';
import { accountByCode, CODES } from '../utils/chartOfAccounts.js';
import { accountBalance, postEntry, reverseEntry } from '../utils/ledger.js';
import { createOrder, updateOrderStatus } from '../controllers/orderController.js';
import { saveConnection } from '../controllers/courierConnectionController.js';
import { orderCreateSchema, orderStatusSchema } from '../schemas/orders.js';
import { courierDeps } from '../utils/couriers/index.js';
import { clearTcsSessions } from '../utils/couriers/tcs.js';
import { encryptSecret } from '../utils/secretBox.js';
import { recordTcsPayouts, tcsPayoutDeps, undoTcsPayment } from '../utils/tcsPayouts.js';
import { canReverseInBooks } from '../utils/khataReverse.js';
import { courierWalletParcels } from '../utils/courierWalletStatement.js';
import { JOURNAL_SOURCES } from '../utils/constants.js';
import fs from 'node:fs';
import { parseTcsStatement } from '../utils/couriers/tcsStatement.js';
import { importTcsStatement, previewTcsStatement } from '../utils/tcsStatements.js';

/**
 * TCS's own payment figures recorded into its wallet by themselves. A fake TCS answers Payment/status from a table the test
 * fills; nothing here can reach the real service.
 */
before(connect);
after(disconnect);
beforeEach(clearTcsSessions);
afterEach(async () => {
  courierDeps.fetchImpl = (...a) => fetch(...a);
  tcsPayoutDeps.afterEntries = async () => {};
  await clear();
});
process.env.COURIER_SECRET_KEY = crypto.randomBytes(32).toString('hex');
const CREDS = JSON.stringify({ bearer: 'a-long-token-for-tests', username: 'u', password: 'p' });
const codTax = { registered: false, whtPercent: 2, salesTaxPercent: 2 };

/** TCS's Payment/status row for a parcel — rupees, as the API sends them. */
const row = (cn, o = {}) => ({
  'booking date': '21/11/2026',
  'cn by courier': cn,
  'cn status': 'OK',
  'order no': 'X',
  'payment status': o.paid ? 'Y' : 'N',
  'amount paid': o.paid ? (o.amount ?? 6000) : 0,
  whgst: o.paid ? (o.gst ?? 120) : null,
  whit: o.paid ? (o.it ?? 120) : null,
  addwhit: o.paid ? (o.extra ?? 120) : null,
  'delivery charges': o.delivery ?? 299,
  'osa charges': 0,
  'fuel surcharge': 70,
  'sales tax': o.salesTax ?? 47.84,
  'payment date': o.paid ? (o.date ?? '03/12/2026 03:48 PM') : null
});

/** A fake TCS: `table[cn]` is a row, or absent for "Invalid CN". Returns the list of numbers asked. */
const fakeTcs = table => {
  const asked = [];
  courierDeps.fetchImpl = async url => {
    const u = new URL(String(url));
    if (u.pathname === '/ecom/api/Payment/status') {
      const cn = u.searchParams.get('cnno');
      asked.push(cn);
      const detail = table[cn] ? [table[cn]] : null;
      return new Response(
        JSON.stringify({ detail, message: detail ? 'SUCCESS' : 'Invalid CN', status: 'true' }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        }
      );
    }
    return new Response(JSON.stringify({ message: 'unexpected' }), { status: 404 });
  };
  return asked;
};

async function setup({ on = true, choice } = {}) {
  const biz = await makeBusiness({ name: `Biz ${Math.random().toString(36).slice(2, 7)}`, codTax });
  const courier = await makeParty(biz._id, 'courier', { name: 'TCS' });
  await Party.updateOne(
    { _id: courier._id },
    {
      $set: {
        'integration.provider': 'tcs',
        'integration.tokenEnc': encryptSecret(CREDS),
        'integration.hasToken': true,
        'integration.isEnabled': true,
        'integration.accountNumber': 'TEST00001',
        ...(on
          ? { 'integration.recordPayments': true, 'integration.recordPaymentsBy': userId }
          : {}),
        ...(choice ? { 'integration.extraTaxChoice': choice } : {})
      }
    }
  );
  const product = await makeProduct(biz._id, [
    { label: 'M', costPrice: 0, salePrice: 1000, stock: 1000 }
  ]);
  return { biz, courier, product };
}

let seq = 0;
let cnSeq = 774888727000;
const newCn = () => String((cnSeq += 1));
async function place(ctx, cod, { until = 'delivered', cn: given } = {}) {
  seq += 1;
  const cn = given ?? newCn();
  const made = await runHandler(createOrder, {
    body: orderCreateSchema.parse({
      business: String(ctx.biz._id),
      customerName: `Buyer ${seq}`,
      contactNumber: `0300222${String(3000 + seq)}`,
      items: [
        {
          product: String(ctx.product._id),
          variantId: String(ctx.product.variants[0]._id),
          quantity: 1,
          unitPrice: cod / 100
        }
      ]
    })
  });
  let order = await Order.findById(made.body.data._id);
  const move = async body => {
    order = await Order.findById(
      (
        await runHandler(updateOrderStatus, {
          resource: order,
          body: orderStatusSchema.parse(body)
        })
      ).body.data._id
    );
  };
  await move({ status: 'dispatched', courier: String(ctx.courier._id), trackingId: cn });
  if (until === 'delivered') await move({ status: 'delivered' });
  if (until === 'returned') await move({ status: 'returned' });
  await Order.updateOne({ _id: order._id }, { $set: { 'courierBooking.trackingNumber': cn } });
  return { cn, id: order._id };
}

const walletOf = ctx => Account.findOne({ business: ctx.biz._id, courier: ctx.courier._id });
const books = async ctx => {
  const out = {};
  for (const a of await Account.find({ business: ctx.biz._id })) {
    if (a.courier) continue;
    out[a.code ?? String(a._id)] = await accountBalance(ctx.biz._id, a._id);
  }
  const w = await walletOf(ctx);
  out.WALLET = w ? await accountBalance(ctx.biz._id, w._id) : 0;
  return out;
};
const moved = (before, after) => {
  const out = {};
  for (const k of Object.keys(after))
    if (after[k] !== (before[k] ?? 0)) out[k] = after[k] - (before[k] ?? 0);
  return out;
};
const run = (now = new Date()) => recordTcsPayouts({ now });
const bal = async (ctx, c) =>
  accountBalance(ctx.biz._id, (await accountByCode(ctx.biz._id, c))._id);

test('P1 a paid COD parcel: COD less withholdings and the charge go on the wallet as two parts, R keeps the extra 2%', async () => {
  const ctx = await setup();
  const { cn, id } = await place(ctx, 600000);
  fakeTcs({ [cn]: row(cn, { paid: true }) });
  const before = await books(ctx);
  const tally = await run();
  assert.equal(tally.parcels, 1);
  assert.deepEqual(moved(before, await books(ctx)), {
    WALLET: 564000 - 34684,
    [CODES.COD_RECEIVABLE]: -576000 + 12000,
    [CODES.DELIVERY_CHARGES]: 34684
  });
  const order = await Order.findById(id);
  assert.equal(order.paymentStatus, 'paid');
  assert.equal(order.status, 'delivered', 'the status never changes');
  assert.equal(order.courierBooking.walletPaisa, 564000);
  assert.equal(order.deliveryChargePaisa, 34684);
  assert.equal(order.courierBooking.tcsPaid.cod, true);
  assert.equal(order.courierBooking.tcsPaid.charge, true);
  assert.equal(order.courierBooking.tcsPaid.chargePaisa, 34684);
  assert.ok(order.courierBooking.settlementDate);
  const entry = await JournalEntry.findById(order.courierSettlement);
  assert.equal(entry.source.kind, JOURNAL_SOURCES.COURIER_PAYMENT);
  assert.match(entry.memo, /^TCS payment 3 Dec — 1 parcel/);
});

test('P2 the extra 2% as advance tax or a cost: R ends at 0 in both', async () => {
  for (const [choice, account] of [
    ['advance', CODES.WHT_RECEIVABLE],
    ['cost', CODES.WITHHOLDING_TAX]
  ]) {
    const ctx = await setup({ choice });
    const { cn } = await place(ctx, 600000);
    fakeTcs({ [cn]: row(cn, { paid: true }) });
    const before = await books(ctx);
    await run();
    const delta = moved(before, await books(ctx));
    assert.equal(delta[account], 12000, choice);
    assert.equal(await bal(ctx, CODES.COD_RECEIVABLE), 0, `R ends at 0 (${choice})`);
    await clear();
  }
});

test('P3 billed but not paid: only the charge posts, the COD waits and is asked again after 3 hours, not before', async () => {
  const ctx = await setup();
  const { cn, id } = await place(ctx, 600000);
  const asked = fakeTcs({ [cn]: row(cn, { delivery: 186, salesTax: 29.9 }) });
  const before = await books(ctx);
  await run();
  assert.deepEqual(moved(before, await books(ctx)), {
    WALLET: -21590,
    [CODES.DELIVERY_CHARGES]: 21590
  });
  const order = await Order.findById(id);
  assert.equal(order.paymentStatus, 'unpaid');
  assert.equal(order.courierBooking.tcsPaid.cod ?? null, null);
  assert.equal(order.courierBooking.tcsPaid.charge, true);

  const soon = new Date(Date.now() + 60 * 60 * 1000);
  await run(soon);
  assert.equal(asked.length, 1, 'not asked again within 3 hours');
  // The charge is done; TCS pays later → the COD part follows.
  fakeTcs({ [cn]: row(cn, { paid: true, delivery: 186, salesTax: 29.9 }) });
  await Order.updateOne({ _id: id }, { $unset: { 'courierBooking.tcsCheckedAt': 1 } });
  await run();
  assert.equal((await Order.findById(id)).paymentStatus, 'paid');
  assert.equal(await bal(ctx, CODES.COD_RECEIVABLE), 12000);
  assert.equal(await bal(ctx, CODES.DELIVERY_CHARGES), 21590, 'the charge is not booked twice');
});

test('P4 a returned parcel billed: return charges and the wallet, the order’s return charge set, no COD part', async () => {
  const ctx = await setup();
  const { cn, id } = await place(ctx, 600000, { until: 'returned' });
  fakeTcs({ [cn]: row(cn, { delivery: 373, salesTax: 59.8 }) });
  const before = await books(ctx);
  await run();
  assert.deepEqual(moved(before, await books(ctx)), {
    WALLET: -43280,
    [CODES.RETURN_CHARGES]: 43280
  });
  const order = await Order.findById(id);
  assert.equal(order.returnChargePaisa, 43280);
  assert.equal(order.status, 'returned');
});

test('P5 not billed (Invalid CN): nothing posts and the check is remembered', async () => {
  const ctx = await setup();
  const { id } = await place(ctx, 600000);
  fakeTcs({});
  const before = await books(ctx);
  await run();
  assert.deepEqual(moved(before, await books(ctx)), {});
  assert.ok((await Order.findById(id)).courierBooking.tcsCheckedAt);
});

test('P6 TCS paid a different COD than the order: nothing posts, one bell, the mismatch is kept', async () => {
  const ctx = await setup();
  const { cn, id } = await place(ctx, 600000);
  fakeTcs({ [cn]: row(cn, { paid: true, amount: 5500 }) });
  const Notification = (await import('../models/Notification.js')).default;
  const before = await books(ctx);
  await run();
  const order = await Order.findById(id);
  assert.equal(order.paymentStatus, 'unpaid');
  assert.equal(order.courierBooking.tcsMismatch.tcsPaisa, 550000);
  assert.equal(order.courierBooking.tcsMismatch.orderPaisa, 600000);
  assert.equal(await Notification.countDocuments({ title: /TCS paid #/ }), 1);
  // the charge part still posted (TCS did bill it), the COD part did not
  assert.equal(moved(before, await books(ctx)).WALLET, -34684);
  await Order.updateOne({ _id: id }, { $unset: { 'courierBooking.tcsCheckedAt': 1 } });
  await run();
  assert.equal(await Notification.countDocuments({ title: /TCS paid #/ }), 1, 'rung once');
});

test('P7 two passes at once post a parcel once; a failure half-way leaves nothing behind', async () => {
  const ctx = await setup();
  const { cn, id } = await place(ctx, 600000);
  fakeTcs({ [cn]: row(cn, { paid: true }) });
  await Promise.all([run(), run()]);
  assert.equal(
    await JournalEntry.countDocuments({ 'source.kind': JOURNAL_SOURCES.COURIER_PAYMENT }),
    1
  );
  assert.equal((await Order.findById(id)).courierBooking.tcsPaid.cod, true);
  await clear();

  const c2 = await setup();
  const p = await place(c2, 600000);
  fakeTcs({ [p.cn]: row(p.cn, { paid: true }) });
  const before = await books(c2);
  const snapshot = (await Order.findById(p.id)).toObject();
  tcsPayoutDeps.afterEntries = async () => {
    throw new Error('boom');
  };
  const tally = await run();
  assert.equal(tally.errors, 1);
  assert.deepEqual(moved(before, await books(c2)), {}, 'no entry is left');
  assert.equal(
    await JournalEntry.countDocuments({ 'source.kind': JOURNAL_SOURCES.COURIER_PAYMENT }),
    0
  );
  assert.equal(await CourierPayment.countDocuments(), 0);
  const after = await Order.findById(p.id);
  assert.equal(after.paymentStatus, snapshot.paymentStatus);
  assert.equal(after.courierBooking.tcsPayingAt ?? null, null, 'the claim is released');
  tcsPayoutDeps.afterEntries = async () => {};
  await run();
  assert.equal((await Order.findById(p.id)).paymentStatus, 'paid', 'the next pass records it');
});

test('P8 several payout days make one entry each; a day in a locked week goes on the first open moment, the memo says so', async () => {
  const ctx = await setup();
  const a = await place(ctx, 600000);
  const b = await place(ctx, 600000);
  fakeTcs({
    [a.cn]: row(a.cn, { paid: true, date: '03/12/2026 03:48 PM' }),
    [b.cn]: row(b.cn, { paid: true, date: '10/11/2026 11:05 AM' })
  });
  await PeriodLock.create({
    business: ctx.biz._id,
    periodEnd: new Date(Date.UTC(2026, 10, 15, 18, 59, 59)),
    createdBy: userId
  });
  await run();
  const entries = await JournalEntry.find({ 'source.kind': JOURNAL_SOURCES.COURIER_PAYMENT });
  assert.equal(entries.length, 2);
  assert.ok(entries.some(e => e.memo.startsWith('TCS payment 3 Dec')));
  const late = entries.find(e => e.memo.startsWith('TCS payment 10 Nov'));
  assert.match(late.memo, /books locked through/);
  assert.ok(late.date > new Date(Date.UTC(2026, 10, 15, 18, 59, 59)));
});

test('P9 reversing the entry in Books puts every parcel back exactly, and the next pass records it again', async () => {
  const ctx = await setup();
  const { cn, id } = await place(ctx, 600000);
  const original = (await Order.findById(id)).toObject();
  fakeTcs({ [cn]: row(cn, { paid: true }) });
  const before = await books(ctx);
  await run();
  const entry = await JournalEntry.findOne({ 'source.kind': JOURNAL_SOURCES.COURIER_PAYMENT });
  assert.ok(canReverseInBooks(entry.source.kind));
  await reverseEntry(entry._id, { userId });
  await undoTcsPayment(entry._id);
  assert.deepEqual(moved(before, await books(ctx)), {});
  const back = await Order.findById(id);
  assert.equal(back.paymentStatus, original.paymentStatus);
  assert.equal(back.courierSettlement ?? null, original.courierSettlement ?? null);
  assert.equal(back.deliveryChargePaisa ?? null, original.deliveryChargePaisa ?? null);
  assert.equal(back.courierBooking.walletChargeEntry ?? null, null);
  assert.equal(back.courierBooking.tcsPaid?.cod ?? null, null);
  assert.equal(back.courierBooking.tcsCheckedAt ?? null, null);
  await run();
  assert.equal((await Order.findById(id)).paymentStatus, 'paid');
});

test('P10 off, needing a reconnect, or not TCS: TCS is asked nothing', async () => {
  const off = await setup({ on: false });
  const a = await place(off, 600000);
  const asked = fakeTcs({ [a.cn]: row(a.cn, { paid: true }) });
  await run();
  assert.equal(asked.length, 0, 'switched off');
  await Party.updateOne(
    { _id: off.courier._id },
    {
      $set: {
        'integration.recordPayments': true,
        'integration.recordPaymentsBy': userId,
        'integration.needsReconnect': true
      }
    }
  );
  await run();
  assert.equal(asked.length, 0, 'needs a reconnect');
  await Party.updateOne(
    { _id: off.courier._id },
    { $set: { 'integration.needsReconnect': false, 'integration.provider': 'postex' } }
  );
  await run();
  assert.equal(asked.length, 0, 'not TCS');
});

test('P11 a charge booked on the sale moves with the parcel: R and the delivery charges still end right', async () => {
  const ctx = await setup();
  // delivered with a charge typed in at delivery (the sale itself books it)
  seq += 1;
  const cn = newCn();
  const made = await runHandler(createOrder, {
    body: orderCreateSchema.parse({
      business: String(ctx.biz._id),
      customerName: `Buyer ${seq}`,
      contactNumber: `0300222${String(3000 + seq)}`,
      items: [
        {
          product: String(ctx.product._id),
          variantId: String(ctx.product.variants[0]._id),
          quantity: 1,
          unitPrice: 6000
        }
      ]
    })
  });
  let order = await Order.findById(made.body.data._id);
  for (const body of [
    { status: 'dispatched', courier: String(ctx.courier._id), trackingId: cn },
    { status: 'delivered', deliveryCharge: 270 }
  ]) {
    order = await Order.findById(
      (
        await runHandler(updateOrderStatus, {
          resource: order,
          body: orderStatusSchema.parse(body)
        })
      ).body.data._id
    );
  }
  await Order.updateOne({ _id: order._id }, { $set: { 'courierBooking.trackingNumber': cn } });
  fakeTcs({ [cn]: row(cn, { paid: true }) });
  await run();
  assert.equal(await bal(ctx, CODES.COD_RECEIVABLE), 12000, 'only TCS’s extra 2% is left on R');
  assert.equal(await bal(ctx, CODES.DELIVERY_CHARGES), 34684, 'the charge is TCS’s figure, once');
  const w = await walletOf(ctx);
  assert.equal(await accountBalance(ctx.biz._id, w._id), 564000 - 34684);
});

test('C1 saving the connection accepts recording payments and the extra-tax choice for TCS, and refuses an unknown choice', async () => {
  const ctx = await setup({ on: false });
  const party = await Party.findById(ctx.courier._id);
  const res = await runHandler(saveConnection, {
    resource: party,
    user: { id: userId },
    body: { recordPayments: true, extraTaxChoice: 'advance' }
  });
  assert.equal(res.body.data.recordPayments, true);
  assert.equal(res.body.data.extraTaxChoice, 'advance');
  const { courierConnectionSchema } = await import('../schemas/parties.js');
  assert.equal(courierConnectionSchema.safeParse({ extraTaxChoice: 'nonsense' }).success, false);
});

// ── the statement after TCS's own figures ─────────────────────────────────────────────────────────────

const { statement } = parseTcsStatement(
  JSON.parse(
    fs.readFileSync(new URL('./fixtures/tcs-statement-2026-11.json', import.meta.url), 'utf8')
  )
);
const rowOf = suffix => statement.rows.find(r => r.tracking.endsWith(suffix)).tracking;
const addStatement = async (ctx, options = {}) =>
  importTcsStatement({
    business: ctx.biz._id,
    courier: await Party.findById(ctx.courier._id),
    statement,
    userId,
    ...options
  });

test('S1 a statement after the API: the COD part and an exact charge post nothing, and both parts become final', async () => {
  const ctx = await setup();
  const cn = rowOf('756');
  const { id } = await place(ctx, 600000, { cn });
  fakeTcs({ [cn]: row(cn, { paid: true }) });
  await run();
  const before = await books(ctx);
  const entries = await JournalEntry.countDocuments();
  await addStatement(ctx);
  const mine = moved(before, await books(ctx));
  assert.equal(mine.WALLET ?? 0, 0);
  assert.equal(mine[CODES.DELIVERY_CHARGES] ?? 0, 0);
  assert.equal(await JournalEntry.countDocuments(), entries, 'no entry when nothing differs');
  const order = await Order.findById(id);
  assert.equal(order.courierBooking.tcsStatement.cod, statement.invoiceNumber);
  assert.equal(order.courierBooking.tcsStatement.charge, statement.invoiceNumber);
});

test('S2 a charge TCS billed 90 paisa higher on the statement: only the difference posts, named', async () => {
  const ctx = await setup();
  const cn = rowOf('757');
  const { id } = await place(ctx, 800000, { cn });
  fakeTcs({
    [cn]: row(cn, {
      paid: true,
      amount: 8000,
      gst: 160,
      it: 160,
      extra: 160,
      delivery: 328,
      salesTax: 52.62
    })
  });
  await run();
  const before = await books(ctx);
  const plan = await previewTcsStatement({
    business: ctx.biz._id,
    courier: await Party.findById(ctx.courier._id),
    statement
  });
  const mine = plan.rows.filter(r => r.tracking === cn);
  assert.deepEqual(mine.map(r => r.case).sort(), ['chargeDiff', 'topup']);
  await addStatement(ctx);
  const delta = moved(before, await books(ctx));
  assert.equal(delta[CODES.DELIVERY_CHARGES], 90);
  assert.equal(delta.WALLET, -90);
  const order = await Order.findById(id);
  assert.equal(order.deliveryChargePaisa, 38152);
  assert.equal(order.courierBooking.tcsStatement.charge, statement.invoiceNumber);
  const diff = await JournalEntry.findOne({ 'source.kind': JOURNAL_SOURCES.COURIER_RECEIPT });
  assert.ok(diff.lines.some(l => /Courier charge difference/.test(l.label)));
});

test('S3 a parcel a courier invoice paid into a bank still waits with its own sentence', async () => {
  const ctx = await setup();
  const cn = rowOf('756');
  const { id } = await place(ctx, 600000, { cn });
  // A real courier-invoice entry: the COD came into Cash, not onto TCS's wallet.
  const [cash, receivable] = await Promise.all([
    accountByCode(ctx.biz._id, CODES.CASH),
    accountByCode(ctx.biz._id, CODES.COD_RECEIVABLE)
  ]);
  const invoice = await postEntry({
    business: ctx.biz._id,
    date: new Date(),
    memo: 'TCS invoice paid into cash',
    source: { kind: JOURNAL_SOURCES.COURIER_INVOICE },
    lines: [
      { account: cash._id, debitPaisa: 576000 },
      { account: receivable._id, party: ctx.courier._id, creditPaisa: 576000 }
    ],
    userId
  });
  await Order.updateOne(
    { _id: id },
    { $set: { paymentStatus: 'paid', courierSettlement: invoice._id } }
  );
  await CourierInvoice.create({
    business: ctx.biz._id,
    courier: ctx.courier._id,
    invoiceNumber: 'INV-S3',
    entry: invoice._id,
    receivedPaisa: 576000,
    expectedPaisa: 576000,
    codOrders: [id],
    createdBy: userId
  });
  const plan = await previewTcsStatement({
    business: ctx.biz._id,
    courier: await Party.findById(ctx.courier._id),
    statement
  });
  // The invoice is the record: the statement adds nothing for this part and says so, naming where the money went.
  const cod = plan.rows.find(r => r.tracking === cn && r.part === 'cod');
  assert.equal(cod.outcome, 'elsewhere');
  assert.match(cod.reason, /courier invoice INV-S3 into /);
  assert.equal(plan.summary.elsewhereCount >= 1, true);
});

test('S3b an invoice that marked the COD paid with no money recorded makes the statement wait, in words', async () => {
  const ctx = await setup();
  const cn = rowOf('756');
  const { id } = await place(ctx, 600000, { cn });
  await Order.updateOne({ _id: id }, { $set: { paymentStatus: 'paid' } });
  await CourierInvoice.create({
    business: ctx.biz._id,
    courier: ctx.courier._id,
    invoiceNumber: 'INV-OLD',
    receivedPaisa: 0,
    expectedPaisa: 576000,
    codOrders: [id],
    createdBy: userId
  });
  const plan = await previewTcsStatement({
    business: ctx.biz._id,
    courier: await Party.findById(ctx.courier._id),
    statement
  });
  const cod = plan.rows.find(r => r.tracking === cn && r.part === 'cod');
  assert.equal(cod.outcome, 'pending');
  assert.match(cod.reason, /no money was recorded/);
});

test('S3c a charge a courier invoice billed is never moved onto the wallet again', async () => {
  const ctx = await setup();
  const returnRow = statement.rows.find(r => r.status === 'return-to-origin');
  const { id } = await place(ctx, 400000, { cn: returnRow.tracking, until: 'returned' });
  await Order.updateOne({ _id: id }, { $set: { returnChargePaisa: 15000 } });
  await CourierInvoice.create({
    business: ctx.biz._id,
    courier: ctx.courier._id,
    invoiceNumber: 'INV-CH',
    receivedPaisa: 0,
    expectedPaisa: -15000,
    charges: [{ order: id, kind: 'return', amountPaisa: 15000 }],
    createdBy: userId
  });
  const before = await books(ctx);
  const out = await importTcsStatement({
    business: ctx.biz._id,
    courier: await Party.findById(ctx.courier._id),
    statement,
    userId
  });
  const row = out.rows.find(r => r.tracking === returnRow.tracking && r.part === 'charge');
  assert.equal(row.outcome, 'elsewhere');
  assert.deepEqual(moved(before, await books(ctx)), {}, 'the wallet and the books did not move');
});

test('W1 the wallet tags a parcel recorded from TCS’s figures, and shows the statement number once a statement finishes it', async () => {
  const ctx = await setup();
  const cn = rowOf('756');
  await place(ctx, 600000, { cn });
  fakeTcs({ [cn]: row(cn, { paid: true }) });
  await run();
  const wallet = await walletOf(ctx);
  const before = await courierWalletParcels(ctx.biz._id, wallet);
  const paid = before.rows.find(r => r.kind === 'paid');
  assert.equal(paid.fromTcs, true);
  assert.equal(paid.receipt, null);

  await addStatement(ctx);
  const after = await courierWalletParcels(ctx.biz._id, wallet);
  const settled = after.rows.find(r => r.kind === 'paid');
  assert.equal(settled.fromTcs, false);
  assert.equal(settled.receipt, statement.invoiceNumber);
});

test('S3d a TCS statement ignores a taken-back order and matches the order entered again', async () => {
  const ctx = await setup();
  const cn = rowOf('756');
  const { id } = await place(ctx, 600000, { cn });
  const doc = (await Order.findById(id)).toObject();
  delete doc.clientRef;
  await Order.collection.insertOne({ ...doc, _id: oid(), orderNumber: '9998', status: 'voided' });
  const plan = await previewTcsStatement({
    business: ctx.biz._id,
    courier: await Party.findById(ctx.courier._id),
    statement
  });
  const cod = plan.rows.find(r => r.tracking === cn && r.part === 'cod');
  assert.notEqual(cod.outcome, 'pending', cod.reason);
  assert.equal(String(cod.order), String(id));
});

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { connect, clear, disconnect, runHandler, oid } from './helpers/db.js';
import Order from '../models/Order.js';
import Party from '../models/Party.js';
import Account from '../models/Account.js';
import JournalEntry from '../models/JournalEntry.js';
import CourierReceipt from '../models/CourierReceipt.js';
import { clearCityCache } from '../utils/couriers/booking.js';
import { recordCourierWallets } from '../utils/courierWallet.js';
import { courierWalletParcels } from '../utils/courierWalletStatement.js';
import { importReceipt, presentPlan, previewReceipt } from '../utils/courierReceipts.js';
import { courierWalletFor } from '../utils/moneyAccounts.js';
import { accountBalance } from '../utils/ledger.js';
import { accountByCode, CODES } from '../utils/chartOfAccounts.js';
import {
  addCourierReceipt,
  previewCourierReceipt,
  reverseJournalEntry
} from '../controllers/financeController.js';
import { RETURNED, admin, deliveredParcel, recordingOn, restoreFetch } from './helpers/courier.js';

/**
 * Adding a PostEx receipt to the courier's wallet. The receipts here are already-read objects, so these tests do not
 * depend on the PDF reader (its own tests do). One delivered test parcel: COD 4,000.00, booked at 3,791.00 (PostEx's
 * fee and tax 209.00 already taken off), tracking CX-1001.
 */
before(connect);
after(disconnect);
afterEach(async () => {
  restoreFetch();
  clearCityCache();
  await clear();
});

const row = (tracking, status, { cod = 0, shipping = 18000, gst = 2900, deduction = 0 } = {}) => ({
  tracking,
  status,
  codPaisa: cod,
  shippingPaisa: shipping,
  gstPaisa: gst,
  deductionPaisa: deduction,
  netPaisa: status === 'delivered' ? cod - shipping - gst - deduction : -(shipping + gst)
});
const receiptOf = (rows, cprNumber = 'CPR-TEST1') => ({
  cprNumber,
  cprDate: '2026-11-04',
  merchant: null,
  totals: {
    netPaisa: rows.reduce((s, r) => s + r.netPaisa, 0),
    codPaisa: 0,
    shippingPaisa: 0,
    gstPaisa: 0,
    deductionPaisa: 0,
    delivered: rows.filter(r => r.status === 'delivered').length,
    returned: rows.filter(r => r.status === 'returned').length
  },
  rows
});
// A delivered parcel PostEx paid: 4,000.00 − 180.00 − 29.00 − 4 % (160.00) = 3,631.00.
const DELIVERED_ROW = () => row('CX-1001', 'delivered', { cod: 400000, deduction: 16000 });

const wallet = (biz, courier) => Account.findOne({ business: biz._id, courier: courier._id });
const bal = async (biz, code) => accountBalance(biz._id, (await accountByCode(biz._id, code))._id);
const walletBal = async (biz, courier) => {
  const w = await wallet(biz, courier);
  return w ? accountBalance(biz._id, w._id) : 0;
};
const add = (made, receipt) =>
  importReceipt({ business: made.biz._id, courier: made.courier, receipt, userId: admin.id });
const add2 = (made, receipt, choices) =>
  importReceipt({
    business: made.biz._id,
    courier: made.courier,
    receipt,
    userId: admin.id,
    choices
  });

test('an unpaid delivered parcel is paid with PostEx figure; the rest is booked as charges', async () => {
  const made = await deliveredParcel({ paid: false });
  const out = await add(made, receiptOf([DELIVERED_ROW()]));

  assert.equal(await walletBal(made.biz, made.courier), 363100);
  assert.equal(await bal(made.biz, CODES.COD_RECEIVABLE), 0);
  const fresh = await Order.findById(made.order._id);
  // 3,791.00 owed − 3,631.00 received = the 160.00 PostEx kept, on top of what delivery already booked.
  assert.equal(
    await bal(made.biz, CODES.DELIVERY_CHARGES),
    (fresh.deliveryChargePaisa ?? 0) + 16000
  );
  assert.equal(fresh.paymentStatus, 'paid');
  assert.equal(fresh.courierBooking.cprNumber, 'CPR-TEST1');
  assert.equal(fresh.courierBooking.walletPaisa, 363100);
  assert.equal(out.rows[0].case, 'paid');
});

test('a parcel whose fee was unknown at delivery gets its charge from the receipt', async () => {
  const made = await deliveredParcel({ paid: false });
  await Order.updateOne({ _id: made.order._id }, { $unset: { deliveryChargePaisa: 1 } });
  await add(made, receiptOf([DELIVERED_ROW()]));
  assert.equal((await Order.findById(made.order._id)).deliveryChargePaisa, 20900);
});

test('a parcel the old hourly job already paid is topped up by the difference only', async () => {
  const made = await deliveredParcel();
  await recordingOn(await Party.findById(made.courier._id));
  await recordCourierWallets();
  assert.equal(await walletBal(made.biz, made.courier), 379100);

  const out = await add(made, receiptOf([DELIVERED_ROW()]));
  assert.equal(out.rows[0].case, 'topup');
  assert.equal(await walletBal(made.biz, made.courier), 363100, 'ends at exactly PostEx figure');
  assert.equal(out.summary.alreadyInWalletPaisa, 379100);
});

test('a parcel marked paid by something that is not a receipt or an invoice waits, without telling anyone to undo an invoice', async () => {
  const made = await deliveredParcel({ paid: false });
  const sale = await JournalEntry.findOne({ business: made.biz._id });
  await Order.updateOne(
    { _id: made.order._id },
    { $set: { paymentStatus: 'paid', courierSettlement: sale._id } }
  );
  const before = await JournalEntry.countDocuments();
  const out = await add(made, receiptOf([DELIVERED_ROW()]));
  assert.equal(out.rows[0].outcome, 'pending');
  assert.doesNotMatch(out.rows[0].reason, /undo that invoice/i);
  assert.equal(await JournalEntry.countDocuments(), before, 'nothing posted for it');
});

test('a returned parcel charge moves onto the wallet at PostEx figure, replacing the estimate', async () => {
  const made = await deliveredParcel({ paid: false, record: RETURNED });
  // The status check had already set the charge from PostEx tracking (139.00) and owed it on the receivable.
  assert.equal((await Order.findById(made.order._id)).returnChargePaisa, 13900);
  assert.equal(await bal(made.biz, CODES.COD_RECEIVABLE), -13900);

  const out = await add(made, receiptOf([row('CX-1001', 'returned')]));
  assert.equal(out.rows[0].case, 'moveCharge');
  assert.equal(await bal(made.biz, CODES.COD_RECEIVABLE), 0);
  assert.equal(await walletBal(made.biz, made.courier), -20900);
  assert.equal(await bal(made.biz, CODES.RETURN_CHARGES), 20900);
  assert.equal((await Order.findById(made.order._id)).returnChargePaisa, 20900);
});

test('a return charge that matches is simply moved onto the wallet', async () => {
  const made = await deliveredParcel({ paid: false, record: RETURNED });
  await add(made, receiptOf([row('CX-1001', 'returned', { shipping: 12000, gst: 1900 })]));
  assert.equal(await bal(made.biz, CODES.COD_RECEIVABLE), 0);
  assert.equal(await walletBal(made.biz, made.courier), -13900);
  assert.equal(await bal(made.biz, CODES.RETURN_CHARGES), 13900);
});

test('a delivered parcel with no cash to collect is a charge on the wallet', async () => {
  const made = await deliveredParcel({ paid: false });
  await Order.updateOne({ _id: made.order._id }, { $unset: { deliveryChargePaisa: 1 } });
  const out = await add(made, receiptOf([row('CX-1001', 'delivered', { cod: 0 })]));
  assert.equal(out.rows[0].case, 'charge');
  assert.equal(await walletBal(made.biz, made.courier), -20900);
});

test('a parcel not in B Ledger is ignored, listed with its net, and never posted', async () => {
  const made = await deliveredParcel({ paid: false });
  const stranger = row('99999999999999', 'delivered', { cod: 100000, deduction: 4000 });
  const out = await add(made, receiptOf([DELIVERED_ROW(), stranger]));
  assert.equal(out.rows[1].outcome, 'ignored');
  assert.equal(out.summary.ignoredNetPaisa, stranger.netPaisa);
  assert.equal(out.summary.ignoredCount, 1);
  assert.equal(await walletBal(made.biz, made.courier), 363100, 'only the app parcel is in it');
});

test('a typed tracking id (no booking) still matches', async () => {
  const made = await deliveredParcel({ paid: false });
  await Order.updateOne(
    { _id: made.order._id },
    { $unset: { 'courierBooking.trackingNumber': 1 }, $set: { trackingId: 'TY-77' } }
  );
  const out = await add(made, receiptOf([{ ...DELIVERED_ROW(), tracking: 'TY-77' }]));
  assert.equal(out.rows[0].outcome, 'applied');
  assert.equal(await walletBal(made.biz, made.courier), 363100);
});

test('adding the same receipt twice posts nothing the second time', async () => {
  const made = await deliveredParcel({ paid: false });
  const receipt = receiptOf([DELIVERED_ROW()]);
  await add(made, receipt);
  const entries = await JournalEntry.countDocuments();
  const again = await add(made, receipt);
  assert.equal(await JournalEntry.countDocuments(), entries);
  assert.equal(again.summary.willAddPaisa, 0);
  assert.equal(again.summary.addedBeforeCount, 1);
  assert.equal(await walletBal(made.biz, made.courier), 363100);
});

test('a waiting parcel is added on the second run, once it is fixed', async () => {
  const made = await deliveredParcel({ paid: false });
  await Order.updateOne({ _id: made.order._id }, { $set: { status: 'dispatched' } });
  const receipt = receiptOf([DELIVERED_ROW()]);
  const first = await add(made, receipt);
  assert.equal(first.rows[0].outcome, 'pending');
  assert.equal(await walletBal(made.biz, made.courier), 0);

  await Order.updateOne({ _id: made.order._id }, { $set: { status: 'delivered' } });
  await add(made, receipt);
  assert.equal(await walletBal(made.biz, made.courier), 363100);
});

test('undoing the receipt entry puts every parcel and the wallet back', async () => {
  const made = await deliveredParcel({ paid: false });
  const before = await Order.findById(made.order._id);
  const out = await add(made, receiptOf([DELIVERED_ROW()]));

  await runHandler(reverseJournalEntry, { user: admin, resource: out.entry, body: {} });

  const after = await Order.findById(made.order._id);
  assert.equal(after.paymentStatus, before.paymentStatus);
  assert.equal(after.courierBooking.cprNumber, undefined);
  assert.equal(after.courierBooking.walletPaisa, undefined);
  assert.equal(await walletBal(made.biz, made.courier), 0);
  assert.equal(await bal(made.biz, CODES.COD_RECEIVABLE), 379100);
  assert.equal((await CourierReceipt.findOne()).rows[0].outcome, 'pending');

  await add(made, receiptOf([DELIVERED_ROW()]));
  assert.equal(await walletBal(made.biz, made.courier), 363100);
});

test('a receipt with no parcel of this business is refused; another business is never touched', async () => {
  const mine = await deliveredParcel({ paid: false });
  const other = await deliveredParcel({ paid: false }); // also CX-1001, in another business
  const stranger = row('55555555555555', 'delivered', { cod: 100000, deduction: 4000 });
  await assert.rejects(add(mine, receiptOf([stranger])), /None of these parcels/);

  await add(mine, receiptOf([DELIVERED_ROW()]));
  const untouched = await Order.findById(other.order._id);
  assert.equal(untouched.paymentStatus, 'unpaid');
  assert.equal(untouched.courierBooking.cprNumber, undefined);
  assert.equal(await walletBal(other.biz, other.courier), 0);
});

test('a preview posts and changes nothing', async () => {
  const made = await deliveredParcel({ paid: false });
  const entries = await JournalEntry.countDocuments();
  const accounts = await Account.countDocuments();
  const plan = await previewReceipt({
    business: made.biz._id,
    courier: made.courier,
    receipt: receiptOf([DELIVERED_ROW()])
  });
  assert.equal(plan.summary.willAddPaisa, 363100);
  assert.equal(await JournalEntry.countDocuments(), entries);
  assert.equal(await Account.countDocuments(), accounts);
  assert.equal(await CourierReceipt.countDocuments(), 0);
  assert.equal((await Order.findById(made.order._id)).paymentStatus, 'unpaid');
});

test('the wallet moves by the receipt net − ignored − pending, to the paisa', async () => {
  const made = await deliveredParcel({ paid: false });
  const out = await add(made, receiptOf([DELIVERED_ROW(), row('99999999999999', 'returned')]));
  const { receiptNetPaisa, ignoredNetPaisa, pendingNetPaisa } = out.summary;
  assert.equal(
    await walletBal(made.biz, made.courier),
    receiptNetPaisa - ignoredNetPaisa - pendingNetPaisa
  );
});

test('routes: a refused file is a 400; an empty body is refused; another business is a 404', async () => {
  const made = await deliveredParcel({ paid: false });
  const query = { business: String(made.biz._id), courier: String(made.courier._id) };
  await assert.rejects(
    runHandler(addCourierReceipt, { user: admin, query, body: Buffer.from('not a pdf') }),
    /could not be read as a PDF/
  );
  await assert.rejects(
    runHandler(previewCourierReceipt, { user: admin, query, body: Buffer.alloc(0) }),
    /as a PDF file/
  );
  await assert.rejects(
    runHandler(previewCourierReceipt, {
      user: admin,
      accessFilter: { business: { $in: [String(oid())] } },
      query,
      body: Buffer.from('x')
    }),
    /Business not found/
  );
});

test('the wallet statement shows each parcel with its receipt number and PostEx amount', async () => {
  const made = await deliveredParcel({ paid: false });
  const paid = made;
  await add(paid, receiptOf([DELIVERED_ROW()]));
  const w = await wallet(made.biz, made.courier);
  const { rows } = await courierWalletParcels(made.biz._id, w, { tab: 'paid', page: 1, limit: 10 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'paid');
  assert.equal(rows[0].receipt, 'CPR-TEST1');
  assert.equal(rows[0].amountPaisa, 363100);

  const returned = await deliveredParcel({ paid: false, record: RETURNED });
  await add(returned, receiptOf([row('CX-1001', 'returned')], 'CPR-TEST2'));
  const w2 = await wallet(returned.biz, returned.courier);
  const out = await courierWalletParcels(returned.biz._id, w2, {
    tab: 'charges',
    page: 1,
    limit: 10
  });
  assert.equal(out.rows[0].kind, 'charge');
  assert.equal(out.rows[0].receipt, 'CPR-TEST2');
  assert.equal(out.rows[0].amountPaisa, -20900);
});

test('what the screen gets is in rupees, with paisa kept, and carries no journal internals', async () => {
  const made = await deliveredParcel({ paid: false });
  const receipt = receiptOf([DELIVERED_ROW(), row('99999999999999', 'returned')]);
  const out = presentPlan(await add(made, receipt), receipt);
  assert.equal(out.summary.willAdd, 3631);
  assert.equal(out.summary.ignoredNet, -209);
  assert.equal(out.rows[0].difference, -160, 'PostEx paid 160.00 less than the app expected');
  assert.equal(out.rows[1].outcome, 'ignored');
  const text = JSON.stringify(out);
  assert.ok(!text.includes('previous') && !text.includes('lines') && !text.includes('Paisa'));
});

test('a failure after the money is posted undoes it, so adding the receipt again never counts it twice', async () => {
  const made = await deliveredParcel({ paid: false });
  const receipt = receiptOf([DELIVERED_ROW()]);
  const realUpdate = CourierReceipt.updateOne.bind(CourierReceipt);
  // Saving the receipt's rows (the last step, after the entry is posted) fails once.
  CourierReceipt.updateOne = (filter, update, ...rest) =>
    update?.$set?.rows
      ? Promise.reject(new Error('disk full'))
      : realUpdate(filter, update, ...rest);
  try {
    await assert.rejects(add(made, receipt), /disk full/);
  } finally {
    CourierReceipt.updateOne = realUpdate;
  }

  assert.equal(await walletBal(made.biz, made.courier), 0, 'the posted money was undone');
  assert.equal(await bal(made.biz, CODES.COD_RECEIVABLE), 379100);
  const order = await Order.findById(made.order._id);
  assert.equal(order.paymentStatus, 'unpaid');
  assert.equal(order.courierBooking.cprNumber, undefined);
  assert.equal(order.courierBooking.walletPaisa, undefined);

  await add(made, receipt);
  assert.equal(await walletBal(made.biz, made.courier), 363100, 'once, not twice');
});

// ---- Miscellaneous: lines PostEx took off the payout that are not parcels. A person says what each is. ----
const MISC = (amountPaisa = 50000) => ({
  ref: 'PKG-TEST0001',
  description: 'Deduction against CN #22452570010206',
  cn: '22452570010206',
  amountPaisa
});
const withMisc = (receipt, lines = [MISC()]) => ({
  ...receipt,
  miscellaneous: lines,
  totals: {
    ...receipt.totals,
    netPaisa: receipt.totals.netPaisa - lines.reduce((t, l) => t + l.amountPaisa, 0)
  }
});

test('Miscellaneous "owed": the wallet pays it and PostEx still owes it back on the courier account', async () => {
  const made = await deliveredParcel({ paid: false });
  const out = await add2(made, withMisc(receiptOf([DELIVERED_ROW()])), { 'PKG-TEST0001': 'owed' });
  // The parcel's 3,631.00 less Rs 500 taken off.
  assert.equal(await walletBal(made.biz, made.courier), 363100 - 50000);
  // The parcel cleared what PostEx owed (0); the Rs 500 is now owed back by PostEx.
  assert.equal(await bal(made.biz, CODES.COD_RECEIVABLE), 50000);
  assert.equal(out.summary.miscellaneousPaisa, 50000);
  const doc = await CourierReceipt.findOne();
  assert.equal(doc.miscellaneous[0].choice, 'owed');
  assert.ok(doc.miscellaneous[0].entry);
});

test('Miscellaneous "cost": the wallet pays it and it is a delivery cost', async () => {
  const made = await deliveredParcel({ paid: false });
  const before = await bal(made.biz, CODES.DELIVERY_CHARGES);
  await add2(made, withMisc(receiptOf([DELIVERED_ROW()])), { 'PKG-TEST0001': 'cost' });
  assert.equal(await walletBal(made.biz, made.courier), 363100 - 50000);
  assert.equal(await bal(made.biz, CODES.DELIVERY_CHARGES), before + 16000 + 50000);
  assert.equal(await bal(made.biz, CODES.COD_RECEIVABLE), 0);
});

test('Miscellaneous with no choice is refused and nothing is posted or claimed', async () => {
  const made = await deliveredParcel({ paid: false });
  const entries = await JournalEntry.countDocuments();
  await assert.rejects(
    add2(made, withMisc(receiptOf([DELIVERED_ROW()])), {}),
    /Say what each Miscellaneous line is/
  );
  assert.equal(await JournalEntry.countDocuments(), entries);
  assert.equal((await Order.findById(made.order._id)).courierBooking.cprNumber, undefined);
  // The preview needs no choice, and says what will come off.
  const plan = await previewReceipt({
    business: made.biz._id,
    courier: made.courier,
    receipt: withMisc(receiptOf([DELIVERED_ROW()]))
  });
  assert.equal(plan.miscellaneous.length, 1);
  assert.equal(plan.miscellaneous[0].choice, null);
});

test('a choice for a line that is not on the receipt is refused', async () => {
  const made = await deliveredParcel({ paid: false });
  await assert.rejects(
    add2(made, withMisc(receiptOf([DELIVERED_ROW()])), {
      'PKG-TEST0001': 'owed',
      'PKG-NOPE': 'cost'
    }),
    /not on this receipt/
  );
});

test('adding the same receipt again never books a Miscellaneous line twice', async () => {
  const made = await deliveredParcel({ paid: false });
  const receipt = withMisc(receiptOf([DELIVERED_ROW()]));
  await add2(made, receipt, { 'PKG-TEST0001': 'owed' });
  const entries = await JournalEntry.countDocuments();
  await add2(made, receipt, { 'PKG-TEST0001': 'cost' }); // a different choice the second time changes nothing
  assert.equal(await JournalEntry.countDocuments(), entries);
  assert.equal(await walletBal(made.biz, made.courier), 363100 - 50000);
  assert.equal((await CourierReceipt.findOne()).miscellaneous[0].choice, 'owed');
});

test('reversing the receipt in Books opens the Miscellaneous line again, and asks again', async () => {
  const made = await deliveredParcel({ paid: false });
  const receipt = withMisc(receiptOf([DELIVERED_ROW()]));
  const out = await add2(made, receipt, { 'PKG-TEST0001': 'owed' });
  await runHandler(reverseJournalEntry, { user: admin, resource: out.entry, body: {} });
  const doc = await CourierReceipt.findOne();
  assert.equal(doc.miscellaneous[0].entry, undefined);
  assert.equal(doc.miscellaneous[0].choice, undefined);
  assert.equal(await walletBal(made.biz, made.courier), 0);
  await assert.rejects(add2(made, receipt, {}), /Say what each Miscellaneous line is/);
  await add2(made, receipt, { 'PKG-TEST0001': 'cost' });
  assert.equal(await walletBal(made.biz, made.courier), 363100 - 50000);
});

test('a receipt of only parcels that are not in B Ledger is still refused, even with a Miscellaneous choice', async () => {
  const made = await deliveredParcel({ paid: false });
  const stranger = receiptOf([row('ZZ-9999', 'delivered', { cod: 100000 })]);
  await assert.rejects(
    add2(made, withMisc(stranger), { 'PKG-TEST0001': 'owed' }),
    /None of these parcels belong to/
  );
});

test('the screen gets the Miscellaneous line in rupees, with the order it names', async () => {
  const made = await deliveredParcel({ paid: false });
  await Order.updateOne({ _id: made.order._id }, { $set: { trackingId: '22452570010206' } });
  const receipt = withMisc(receiptOf([DELIVERED_ROW()]));
  const plan = await previewReceipt({ business: made.biz._id, courier: made.courier, receipt });
  const shown = presentPlan(plan, receipt).miscellaneous[0];
  assert.equal(shown.amount, 500);
  assert.equal(shown.orderNumber, made.order.orderNumber);
  assert.equal(shown.order, String(made.order._id));
  assert.equal(shown.posted, false);
});

import { courierReceiptQuerySchema } from '../schemas/finance.js';

test('the misc query reads "<reference>:owed,<reference>:cost" and refuses anything else', () => {
  const base = { business: oid().toString(), courier: oid().toString() };
  assert.deepEqual(courierReceiptQuerySchema.parse(base).misc, {});
  assert.deepEqual(
    courierReceiptQuerySchema.parse({ ...base, misc: 'PKG-1:owed,PKG-2:cost' }).misc,
    { 'PKG-1': 'owed', 'PKG-2': 'cost' }
  );
  for (const bad of ['PKG-1', 'PKG-1:maybe', ':owed', 'PKG-1:owed,']) {
    assert.equal(courierReceiptQuerySchema.safeParse({ ...base, misc: bad }).success, false, bad);
  }
});

// ---- A courier invoice already recorded the parcel: the receipt leaves it to the invoice ----
import CourierInvoice from '../models/CourierInvoice.js';
import { postEntry } from '../utils/ledger.js';

/** The old way: an invoice entered the parcel's COD (and/or its charges) and the money went into the bank. */
const invoiced = async (made, { received = 379100, cod = true, deliveryCharge } = {}) => {
  const cash = await accountByCode(made.biz._id, CODES.CASH);
  const R = await accountByCode(made.biz._id, CODES.COD_RECEIVABLE);
  const lines = [];
  if (received > 0) {
    lines.push({ account: cash._id, debitPaisa: received });
    lines.push({ account: R._id, party: made.courier._id, creditPaisa: received });
  }
  const entry =
    received > 0
      ? await postEntry({
          business: made.biz._id,
          date: new Date(),
          memo: 'Invoice INV-9',
          source: { kind: 'courier-invoice', ref: String(made.courier._id) },
          lines,
          userId: admin.id
        })
      : null;
  await CourierInvoice.create({
    business: made.biz._id,
    courier: made.courier._id,
    invoiceNumber: 'INV-9',
    entry: entry?._id,
    receivedPaisa: received,
    expectedPaisa: 379100,
    codOrders: cod ? [made.order._id] : [],
    charges: deliveryCharge
      ? [{ order: made.order._id, kind: 'delivery', amountPaisa: deliveryCharge }]
      : [],
    createdBy: admin.id
  });
  if (cod) {
    await Order.updateOne(
      { _id: made.order._id },
      { $set: { paymentStatus: 'paid', courierSettlement: entry?._id } }
    );
  }
  return entry;
};

test('a COD a courier invoice recorded is left to the invoice — nothing is posted, the difference is in words', async () => {
  const made = await deliveredParcel({ paid: false });
  await invoiced(made);
  const entries = await JournalEntry.countDocuments();
  const cashBefore = await bal(made.biz, CODES.CASH);
  const out = await add(made, receiptOf([DELIVERED_ROW()]));

  assert.equal(out.rows[0].outcome, 'elsewhere');
  assert.match(out.rows[0].reason, /courier invoice INV-9 into/);
  assert.match(out.rows[0].reason, /PostEx says Rs 3,631/);
  assert.equal(await JournalEntry.countDocuments(), entries, 'nothing posted');
  assert.equal(await walletBal(made.biz, made.courier), 0);
  assert.equal(await bal(made.biz, CODES.CASH), cashBefore);
  assert.equal((await Order.findById(made.order._id)).courierBooking.cprNumber, undefined);
  assert.equal(out.summary.elsewhereCount, 1);
});

test('an invoice that marked a COD paid with no money recorded makes the receipt wait, and says what to do', async () => {
  const made = await deliveredParcel({ paid: false });
  await invoiced(made, { received: 0 });
  const out = await add(made, receiptOf([DELIVERED_ROW()]));
  assert.equal(out.rows[0].outcome, 'pending');
  assert.match(out.rows[0].reason, /no money was recorded/);
  assert.match(out.rows[0].reason, /Khata → Courier invoices/);
});

test('a return charge a courier invoice billed is never charged to the wallet a second time', async () => {
  const made = await returnedParcelBilledOnInvoice();
  const out = await add(made.made, receiptOf([row('CX-1001', 'returned')]));
  assert.equal(out.rows[0].outcome, 'elsewhere');
  assert.equal(await walletBal(made.made.biz, made.made.courier), 0, 'the wallet is not charged');
  assert.equal(await JournalEntry.countDocuments({ 'source.kind': 'courier-receipt' }), 0);
});

async function returnedParcelBilledOnInvoice() {
  const made = await deliveredParcel({ paid: false, record: RETURNED });
  await Order.updateOne(
    { _id: made.order._id },
    { $set: { status: 'returned', returnChargePaisa: 20900 } }
  );
  await CourierInvoice.create({
    business: made.biz._id,
    courier: made.courier._id,
    invoiceNumber: 'INV-R',
    receivedPaisa: 0,
    expectedPaisa: -20900,
    charges: [{ order: made.order._id, kind: 'return', amountPaisa: 20900 }],
    createdBy: admin.id
  });
  return { made };
}

test('a receipt whose every parcel an invoice recorded adds nothing: no entry, and adding it again changes nothing', async () => {
  const made = await deliveredParcel({ paid: false });
  await invoiced(made);
  const receipt = receiptOf([DELIVERED_ROW()]);
  const first = await add(made, receipt);
  const again = await add(made, receipt);
  assert.equal(first.entry, null);
  assert.equal(again.entry, null);
  assert.equal(await JournalEntry.countDocuments({ 'source.kind': 'courier-receipt' }), 0);
  const doc = await CourierReceipt.findOne();
  assert.equal(doc.rows[0].outcome, 'elsewhere');
});

test('a receipt of one invoiced parcel and one not in B Ledger adds nothing and does not warn', async () => {
  const made = await deliveredParcel({ paid: false });
  await invoiced(made);
  const fresh = row('NOT-ON-INVOICE', 'returned');
  const plan = await previewReceipt({
    business: made.biz._id,
    courier: made.courier,
    receipt: receiptOf([DELIVERED_ROW(), fresh])
  });
  // The second parcel is not in B Ledger (ignored), so this receipt has one invoiced row and nothing to add.
  assert.equal(plan.summary.elsewhereCount, 1);
  assert.equal(plan.summary.willAddCount, 0);
  assert.equal(plan.warnings.length, 0);
});

// ---- Found in review: an invoice paid INTO THE WALLET is still the record; a short-paid invoice does not block ----
test('a COD a courier invoice paid into the courier’s wallet is left to the invoice — never topped up per parcel', async () => {
  const made = await deliveredParcel({ paid: false });
  const wallet = await courierWalletFor(made.biz._id, made.courier, admin.id);
  const R = await accountByCode(made.biz._id, CODES.COD_RECEIVABLE);
  // The new way: the invoice's money went into the wallet.
  const entry = await postEntry({
    business: made.biz._id,
    date: new Date(),
    memo: 'Invoice INV-W',
    source: { kind: 'courier-invoice', ref: String(made.courier._id) },
    lines: [
      { account: wallet._id, debitPaisa: 379100 },
      { account: R._id, party: made.courier._id, creditPaisa: 379100 }
    ],
    userId: admin.id
  });
  await Order.updateOne(
    { _id: made.order._id },
    { $set: { paymentStatus: 'paid', courierSettlement: entry._id } }
  );
  await CourierInvoice.create({
    business: made.biz._id,
    courier: made.courier._id,
    invoiceNumber: 'INV-W',
    entry: entry._id,
    receivedPaisa: 379100,
    expectedPaisa: 379100,
    codOrders: [made.order._id],
    createdBy: admin.id
  });
  const walletBefore = await walletBal(made.biz, made.courier);
  const out = await add(made, receiptOf([DELIVERED_ROW()]));
  assert.equal(out.rows[0].outcome, 'elsewhere');
  assert.equal(await walletBal(made.biz, made.courier), walletBefore, 'no per-parcel top-up');
  assert.equal(await JournalEntry.countDocuments({ 'source.kind': 'courier-receipt' }), 0);
});

test('an invoice the courier paid short is still the record: the receipt does not wait on it', async () => {
  const made = await deliveredParcel({ paid: false });
  await invoiced(made, { received: 200000 }); // Rs 2,000 of Rs 3,791 — a short payment, the rest on the Khata
  const out = await add(made, receiptOf([DELIVERED_ROW()]));
  assert.equal(out.rows[0].outcome, 'elsewhere');
});

// ---- A taken-back order is not a parcel: the order entered again in its place is ----
import mongoose from 'mongoose';

/** The same parcel as a taken-back (voided) order — what is left behind when an order entered by mistake is taken back. */
const voidedCopy = async order => {
  const doc = (await Order.findById(order._id)).toObject();
  delete doc.clientRef;
  await Order.collection.insertOne({
    ...doc,
    _id: new mongoose.Types.ObjectId(),
    orderNumber: '9999',
    status: 'voided'
  });
};

test('a taken-back order and the order entered again share a tracking number: the receipt takes the real one', async () => {
  const made = await deliveredParcel({ paid: false, record: RETURNED });
  await Order.updateOne({ _id: made.order._id }, { $unset: { returnChargePaisa: 1 } });
  await voidedCopy(made.order);

  const out = await add(made, receiptOf([row('CX-1001', 'returned')]));
  assert.equal(out.rows[0].outcome, 'applied', 'not "two orders carry this tracking number"');
  assert.equal(String(out.rows[0].order), String(made.order._id));
  assert.equal(
    await walletBal(made.biz, made.courier),
    -20900,
    'the return charge is on the wallet'
  );
});

test('a tracking number that only a taken-back order carries is not in B Ledger — never stuck waiting', async () => {
  const made = await deliveredParcel({ paid: false, record: RETURNED });
  await Order.updateOne({ _id: made.order._id }, { $set: { status: 'voided' } });
  const plan = await previewReceipt({
    business: made.biz._id,
    courier: made.courier,
    receipt: receiptOf([row('CX-1001', 'returned'), row('CX-OTHER', 'returned')])
  }).catch(err => err);
  // Only taken-back and unknown parcels: the receipt belongs to no live order of this business, so it is refused in words.
  assert.match(String(plan.message), /None of these parcels belong to/);
});

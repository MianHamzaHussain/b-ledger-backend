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
import Party from '../models/Party.js';
import Account from '../models/Account.js';
import JournalEntry from '../models/JournalEntry.js';
import CourierReceipt from '../models/CourierReceipt.js';
import CourierStatementClaim from '../models/CourierStatementClaim.js';
import { accountByCode, CODES } from '../utils/chartOfAccounts.js';
import { accountBalance, reverseEntry } from '../utils/ledger.js';
import { createOrder, updateOrderStatus } from '../controllers/orderController.js';
import { previewCourierReceipt } from '../controllers/financeController.js';
import { orderCreateSchema, orderStatusSchema } from '../schemas/orders.js';
import { parseTcsStatement } from '../utils/couriers/tcsStatement.js';
import { tcsAccountKey } from '../utils/couriers/tcsAccount.js';
import {
  importTcsStatement,
  planTcsStatement,
  previewTcsStatement,
  undoTcsStatement
} from '../utils/tcsStatements.js';

/**
 * TCS's Payment Detail statement. The fixture is the owner's real November file with every personal item replaced by X's
 * (backend/scripts/scrubTcsStatement.mjs), so these tests read the real layout without any customer's details.
 */
before(connect);
after(disconnect);
afterEach(clear);

const admin = { id: userId, role: { fullAccess: true } };
const items = () =>
  JSON.parse(
    fs.readFileSync(new URL('./fixtures/tcs-statement-2026-11.json', import.meta.url), 'utf8')
  );
const { statement } = parseTcsStatement(items());
const rowOf = suffix => statement.rows.find(r => r.tracking.endsWith(suffix));
const CN = { sindhu: rowOf('756').tracking, kajal: rowOf('759').tracking };
const returnRow = statement.rows.find(r => r.status === 'return-to-origin');

// ── the reader ───────────────────────────────────────────────────────────────────────────────────────

test('R1 the reader returns every row, the invoice, the period and the reporting day — and nothing personal', () => {
  assert.equal(statement.rows.length, 41);
  assert.equal(statement.invoiceNumber, 'FSDGEW2209481');
  assert.equal(statement.period, 'Nov-2026');
  assert.equal(statement.reportingDate, '2026-12-04');
  assert.equal(statement.totals.netPayablePaisa, 11849000);
  const text = JSON.stringify(statement);
  assert.doesNotMatch(
    text,
    /PK\d{2}[A-Z]{4}|\d{5}-\d{7}-\d|"(iban|cnic|ntn|strn|customerName|address)"/i
  );
  assert.deepEqual(
    Object.keys(statement.rows[0]).filter(k => /name|address|consignee|iban|cnic/i.test(k)),
    []
  );
});

test('R2 a wrapped number is read whole, and "--" is told apart from 0', () => {
  assert.equal(rowOf('756').netPaisa, 529316);
  // Kajal's COD row prints "--" for its shipping; her other row prints a charge and no COD.
  const rows = statement.rows.filter(r => r.tracking.endsWith('759'));
  const cod = rows.find(r => r.status === 'delivered');
  const charge = rows.find(r => r.status === 'in-process');
  assert.equal(cod.hasShipping, false);
  assert.equal(cod.shippingPaisa, 0);
  assert.equal(charge.hasCod, false);
  assert.equal(charge.netPaisa, -27747);
  assert.equal(rowOf('756').hasShipping, true);
});

test('R3 it adds up on the real file; one net changed by Rs 1, or a total changed, is refused by name', () => {
  assert.deepEqual(parseTcsStatement(items()).problems, []);

  const net = items();
  net.find(i => i.page === 2 && i.str === '5293.1').str = '5292.1';
  const a = parseTcsStatement(net);
  assert.equal(a.statement, null);
  assert.match(a.problems.join(' '), new RegExp(`Row ${CN.sindhu}: TCS's net`));

  const total = items();
  total.find(i => i.page === 1 && i.str.trim() === '138,375').str = '138,475';
  const b = parseTcsStatement(total);
  assert.equal(b.statement, null);
  assert.match(b.problems.join(' '), /COD Collected/);
});

// ── the import ───────────────────────────────────────────────────────────────────────────────────────

const codTax = { registered: false, whtPercent: 2, salesTaxPercent: 2 };

async function setup(name = 'TCS') {
  const biz = await makeBusiness({
    name: `Biz ${name}-${Math.random().toString(36).slice(2, 7)}`,
    codTax
  });
  const courier = await makeParty(biz._id, 'courier', { name });
  const product = await makeProduct(biz._id, [
    { label: 'M', costPrice: 0, salePrice: 1000, stock: 1000 }
  ]);
  return { biz, courier, product };
}

let seq = 0;
/** An order whose tracking number is one of the statement's; taken to `until` ('dispatched' | 'delivered' | 'returned'). */
async function place(ctx, tracking, cod, { until = 'delivered', deliveryCharge } = {}) {
  seq += 1;
  const made = await runHandler(createOrder, {
    body: orderCreateSchema.parse({
      business: String(ctx.biz._id),
      customerName: `Buyer ${seq}`,
      contactNumber: `0300111${String(2000 + seq)}`,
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
  await move({ status: 'dispatched', courier: String(ctx.courier._id), trackingId: tracking });
  if (until === 'delivered') {
    await move({ status: 'delivered', ...(deliveryCharge ? { deliveryCharge } : {}) });
  }
  if (until === 'returned') await move({ status: 'returned' });
  return order;
}

const code = async (ctx, c) => (await accountByCode(ctx.biz._id, c))._id;
const bal = async (ctx, c) => accountBalance(ctx.biz._id, await code(ctx, c));
const walletOf = ctx => Account.findOne({ business: ctx.biz._id, courier: ctx.courier._id });
const walletBal = async ctx => {
  const w = await walletOf(ctx);
  return w ? accountBalance(ctx.biz._id, w._id) : 0;
};
const books = async ctx => {
  const out = {};
  for (const a of await Account.find({ business: ctx.biz._id })) {
    if (a.courier) continue; // the wallet is reported as WALLET
    out[a.code ?? String(a._id)] = await accountBalance(ctx.biz._id, a._id);
  }
  out.WALLET = await walletBal(ctx);
  return out;
};
const moved = (before, after) => {
  const out = {};
  for (const k of Object.keys(after))
    if (after[k] !== (before[k] ?? 0)) out[k] = after[k] - (before[k] ?? 0);
  return out;
};
const add = async (ctx, options = {}) =>
  importTcsStatement({
    business: ctx.biz._id,
    courier: await Party.findById(ctx.courier._id),
    statement,
    userId,
    ...options
  });
const view = async (ctx, options = {}) =>
  previewTcsStatement({
    business: ctx.biz._id,
    courier: await Party.findById(ctx.courier._id),
    statement,
    ...options
  });
const statuses = async () =>
  JSON.stringify((await Order.find().sort('_id')).map(o => [o.orderNumber, o.status]));

test('P1 a delivered COD parcel: the wallet gets TCS’s net, R is cleared, the extra 2% stays on R, the charge goes to delivery charges', async () => {
  const ctx = await setup();
  await place(ctx, CN.sindhu, 600000);
  const before = await books(ctx);

  await add(ctx);

  // W +5,293.16 · R: the sale's 5,760 cleared and TCS's extra 120 left on it · DC the 346.84 charge. The 2% + 2% match the
  // booked 4%, so there is no tax difference line.
  assert.deepEqual(moved(before, await books(ctx)), {
    WALLET: 529316,
    [CODES.COD_RECEIVABLE]: -576000 + 12000,
    [CODES.DELIVERY_CHARGES]: 34684
  });
  const total = Object.values(moved(before, await books(ctx))).reduce((a, b) => a + b, 0);
  assert.equal(total, 0, 'the entry balances');
  const order = await Order.findOne({ trackingId: CN.sindhu });
  assert.equal(order.paymentStatus, 'paid');
  assert.equal(order.deliveryChargePaisa, 34684);
  assert.equal(order.courierBooking.tcsStatement.cod, 'FSDGEW2209481');
});

test('P2 the extra tax as advance tax to claim, or as a cost: R ends at 0 in both', async () => {
  for (const [choice, account] of [
    ['advance', CODES.WHT_RECEIVABLE],
    ['cost', CODES.WITHHOLDING_TAX]
  ]) {
    const ctx = await setup();
    await place(ctx, CN.sindhu, 600000);
    const before = await books(ctx);
    await add(ctx, { taxChoice: choice });
    assert.deepEqual(moved(before, await books(ctx)), {
      WALLET: 529316,
      [CODES.COD_RECEIVABLE]: -576000,
      [CODES.DELIVERY_CHARGES]: 34684,
      [account]: 12000
    });
    assert.equal(await bal(ctx, CODES.COD_RECEIVABLE), 0, `R ends at 0 (${choice})`);
    await clear();
  }
});

test('P3 a parcel with two rows posts both parts in one add; adding the same file again posts nothing', async () => {
  const ctx = await setup();
  await place(ctx, CN.kajal, 1040000);
  const before = await books(ctx);
  const out = await add(ctx);
  assert.equal(out.rows.filter(r => r.outcome === 'applied' && !r.before).length, 2);
  // COD part +9,776 (her net), charge part −277.47.
  assert.equal((await books(ctx)).WALLET - before.WALLET, 977600 - 27747);
  const entries = await JournalEntry.countDocuments();
  await add(ctx);
  assert.equal(await JournalEntry.countDocuments(), entries, 'nothing posted the second time');
});

test('P4 a charge billed while the order is still dispatched waits; once delivered it posts and sets the order’s charge', async () => {
  const ctx = await setup();
  const order = await place(ctx, CN.kajal, 1040000, { until: 'dispatched' });
  const before = await books(ctx);
  const first = await view(ctx);
  const rows = first.rows.filter(r => r.tracking === CN.kajal);
  assert.match(
    rows.find(r => r.part === 'charge').reason,
    /billed its charge before this order was marked delivered or returned/
  );
  assert.match(rows.find(r => r.part === 'cod').reason, /Mark #\d+ delivered first/);
  await add(ctx);
  assert.deepEqual(moved(before, await books(ctx)), {}, 'nothing posted while it waits');

  await runHandler(updateOrderStatus, {
    resource: await Order.findById(order._id),
    body: orderStatusSchema.parse({ status: 'delivered' })
  });
  await add(ctx);
  const after = await Order.findById(order._id);
  assert.equal(after.deliveryChargePaisa, 27747, 'the order’s charge is set from TCS');
  assert.equal(after.courierBooking.tcsStatement.charge, 'FSDGEW2209481');
  assert.equal(after.courierBooking.tcsStatement.cod, 'FSDGEW2209481');
});

test('P5 a charge already set by hand (270) moves from R to the wallet, the Rs 7.47 gap is its own line', async () => {
  const ctx = await setup();
  await place(ctx, CN.kajal, 1040000, { deliveryCharge: 270 });
  const before = await books(ctx);
  await add(ctx);
  // The charge row settles first (the COD row follows on the next add): Dr R 270 · Dr DC 7.47 · Cr W 277.47.
  assert.deepEqual(moved(before, await books(ctx)), {
    WALLET: -27747,
    [CODES.COD_RECEIVABLE]: 27000,
    [CODES.DELIVERY_CHARGES]: 747
  });
  const memo = await JournalEntry.findOne({ memo: /TCS statement/ });
  assert.ok(memo.lines.some(l => /Courier charge difference/.test(l.label || '')));
  const rows = (await view(ctx)).rows.filter(r => r.tracking === CN.kajal);
  assert.equal(rows.find(r => r.part === 'cod').outcome, 'applied', 'the COD row can now follow');
  await add(ctx);
});

test('P6 a Return To Origin row on a returned order: return charges, taken off the wallet', async () => {
  const ctx = await setup();
  await place(ctx, returnRow.tracking, 500000, { until: 'returned' });
  const before = await books(ctx);
  await add(ctx);
  const net = Math.abs(returnRow.netPaisa);
  assert.deepEqual(moved(before, await books(ctx)), {
    WALLET: -net,
    [CODES.RETURN_CHARGES]: net
  });
  const order = await Order.findOne({ trackingId: returnRow.tracking });
  assert.equal(order.returnChargePaisa, net);
});

test('P7 a parcel of another business is ignored ("Not this business"); a business with none is refused', async () => {
  const ctx = await setup();
  await place(ctx, CN.sindhu, 600000);
  const plan = await view(ctx);
  const other = plan.rows.find(r => r.tracking === CN.kajal && r.part === 'cod');
  assert.equal(other.outcome, 'ignored');
  assert.equal(other.reason, 'Not this business');

  const empty = await setup('TCS two');
  await assert.rejects(view(empty), /None of these parcels/);
  await assert.rejects(add(empty), /None of these parcels/);
});

test('P8 the statement’s own charges are booked once for the account: the first business to take them, until it undoes', async () => {
  const a = await setup();
  const b = await setup('TCS B');
  await place(a, CN.sindhu, 600000);
  await place(b, CN.kajal, 1040000);

  const beforeA = await books(a);
  const outA = await add(a, { statementCharges: true });
  const own = statement.totals.statementChargesPaisa;
  // The charges are on A's wallet and delivery charges, besides its own parcel.
  assert.equal((await books(a)).WALLET - beforeA.WALLET, 529316 - own);
  assert.equal(
    (await books(a))[CODES.DELIVERY_CHARGES] - beforeA[CODES.DELIVERY_CHARGES],
    34684 + own
  );

  const planB = await view(b, { statementCharges: true });
  assert.equal(planB.statementCharges.state, 'taken');
  const beforeB = await books(b);
  const outB = await add(b, { statementCharges: true });
  const entryB = await JournalEntry.findById(outB.entry._id);
  assert.ok(
    !entryB.lines.some(l => /statement charges|Rounding by TCS/.test(l.label || '')),
    'B did not book the statement’s own charges again'
  );
  assert.equal(
    (await books(b))[CODES.DELIVERY_CHARGES] - beforeB[CODES.DELIVERY_CHARGES],
    27747,
    'only B’s own parcel charge'
  );
  assert.equal(await CourierStatementClaim.countDocuments(), 1, 'one claim, not two');

  // Undo A's entry: the claim is freed and B may take them.
  await reverseEntry(outA.entry._id, { userId });
  await undoTcsStatement(outA.entry._id);
  assert.equal(await CourierStatementClaim.countDocuments(), 0);
  const free = await view(b, { statementCharges: true });
  assert.equal(free.statementCharges.state, 'free');
});

test('P8b the statement’s own charges can be left owed back by TCS instead of a delivery cost', async () => {
  const a = await setup();
  await place(a, CN.sindhu, 600000);
  const own = statement.totals.statementChargesPaisa;

  const before = await books(a);
  const preview = await view(a, { statementCharges: true, statementChargesAs: 'owed' });
  assert.equal(preview.statementCharges.as, 'owed');
  const out = await add(a, { statementCharges: true, statementChargesAs: 'owed' });

  const after = await books(a);
  assert.equal(after.WALLET - before.WALLET, 529316 - own, 'the wallet pays them either way');
  assert.equal(
    after[CODES.DELIVERY_CHARGES] - before[CODES.DELIVERY_CHARGES],
    34684,
    'only the parcel’s own charge is a cost'
  );
  const entry = await JournalEntry.findById(out.entry._id);
  const owed = entry.lines.find(l => /owed back/.test(l.label || ''));
  assert.equal(owed.debitPaisa, own);
  assert.equal(String(owed.party), String(a.courier._id), 'tagged to TCS so it shows on its Khata');

  await reverseEntry(out.entry._id, { userId });
  await undoTcsStatement(out.entry._id);
  assert.equal(await CourierStatementClaim.countDocuments(), 0, 'undo frees the claim');
});

test('P9 undoing the entry from Books puts every parcel back and the rows wait again', async () => {
  const ctx = await setup();
  const order = await place(ctx, CN.sindhu, 600000);
  const was = JSON.stringify((await Order.findById(order._id)).toObject());
  const before = await books(ctx);
  const out = await add(ctx);

  await reverseEntry(out.entry._id, { userId });
  await undoTcsStatement(out.entry._id);

  const back = await Order.findById(order._id);
  assert.equal(back.paymentStatus, 'unpaid');
  assert.equal(back.courierSettlement ?? null, null);
  assert.equal(back.courierBooking?.tcsStatement?.cod ?? null, null);
  assert.equal(back.deliveryChargePaisa ?? null, null);
  assert.deepEqual(moved(before, await books(ctx)), {}, 'the books are back');
  const doc = await CourierReceipt.findOne({ cprNumber: 'FSDGEW2209481' });
  const row = doc.rows.find(r => r.tracking === CN.sindhu);
  assert.equal(row.outcome, 'pending');
  void was;
  // and it can be added again
  await add(ctx);
  assert.equal((await Order.findById(order._id)).paymentStatus, 'paid');
});

test('P10 two taps at once make one entry', async () => {
  const ctx = await setup();
  await place(ctx, CN.sindhu, 600000);
  const before = await JournalEntry.countDocuments({ memo: /TCS statement/ });
  const results = await Promise.allSettled([add(ctx), add(ctx)]);
  assert.ok(results.some(r => r.status === 'fulfilled'));
  assert.equal(await JournalEntry.countDocuments({ memo: /TCS statement/ }), before + 1);
});

// A one-line PDF that carries a title, enough for the file to be told apart (no personal details, built by hand).
const pdfWith = text => {
  const body = `BT /F1 12 Tf 231 798 Td (${text}) Tj ET`;
  return Buffer.from(
    `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n` +
      `3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 842]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n` +
      `4 0 obj<</Length ${body.length}>>stream\n${body}\nendstream endobj\n` +
      `5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF`
  );
};

test('P11 a TCS file on a PostEx courier is refused, and a PostEx file on a TCS courier', async () => {
  const postex = await setup('PostEx');
  const tcs = await setup('TCS');
  const ask = (ctx, bytes) =>
    runHandler(previewCourierReceipt, {
      user: admin,
      query: {
        business: String(ctx.biz._id),
        courier: String(ctx.courier._id),
        taxChoice: 'owed',
        statementCharges: false
      },
      body: bytes
    });
  await assert.rejects(
    ask(postex, pdfWith('TCS Payment Detail')),
    /This is a TCS statement — open TCS's wallet to add it/
  );
  await assert.rejects(
    ask(tcs, pdfWith('Something else')),
    /This is a PostEx receipt — open PostEx's wallet to add it/
  );
});

test('P12 a statement for another TCS account is refused; the first one fixes the courier’s account', async () => {
  const ctx = await setup();
  await place(ctx, CN.sindhu, 600000);
  await add(ctx);
  assert.equal(
    (await Party.findById(ctx.courier._id)).statementAccountKey,
    tcsAccountKey('TEST00001')
  );

  await Party.updateOne({ _id: ctx.courier._id }, { statementAccountKey: tcsAccountKey('OTHER') });
  await assert.rejects(view(ctx), /another TCS account/);
  await assert.rejects(add(ctx), /another TCS account/);
});

test('P13 no order changes status anywhere', async () => {
  const ctx = await setup();
  await place(ctx, CN.sindhu, 600000);
  await place(ctx, CN.kajal, 1040000, { until: 'dispatched' });
  await place(ctx, returnRow.tracking, 500000, { until: 'returned' });
  const was = await statuses();
  const out = await add(ctx);
  assert.equal(await statuses(), was);
  const out2 = await planTcsStatement({
    business: ctx.biz._id,
    courier: await Party.findById(ctx.courier._id),
    statement
  });
  assert.equal(await statuses(), was);
  assert.ok(out.rows.length && out2.rows.length);
});

test('a connected TCS courier’s own account must be the statement’s account (Phases 4 and 5 share one key)', async () => {
  const ctx = await setup();
  await place(ctx, CN.sindhu, 600000);
  await Party.updateOne(
    { _id: ctx.courier._id },
    {
      $set: {
        'integration.provider': 'tcs',
        'integration.accountKey': tcsAccountKey('SOMEONE-ELSE')
      }
    }
  );
  await assert.rejects(view(ctx), /another TCS account/);
  await Party.updateOne(
    { _id: ctx.courier._id },
    { $set: { 'integration.accountKey': tcsAccountKey('TEST00001') } }
  );
  assert.ok((await view(ctx)).rows.length);
});

test('a charge pre-filled from TCS’s API (Rs 277.27) and then billed on the statement (Rs 277.47) books the 20 paisa as a named difference', async () => {
  const ctx = await setup();
  // The API's delivery + sales tax is up to about a rupee under the statement; it was typed into the delivered order.
  await place(ctx, CN.kajal, 1040000, { deliveryCharge: 277.27 });
  const before = await books(ctx);
  const out = await add(ctx);
  assert.deepEqual(moved(before, await books(ctx)), {
    WALLET: -27747,
    [CODES.COD_RECEIVABLE]: 27727,
    [CODES.DELIVERY_CHARGES]: 20
  });
  const entry = await JournalEntry.findById(out.entry._id);
  const line = entry.lines.find(l => /Courier charge difference/.test(l.label || ''));
  assert.ok(line, 'the gap has its own line');
  assert.equal(line.debitPaisa, 20);
});

test('S4 a delivered row is two parts: its COD less withholdings, and its own charge — one wallet total, two markers', async () => {
  const ctx = await setup();
  await place(ctx, CN.sindhu, 600000);
  const plan = await view(ctx);
  const mine = plan.rows.filter(r => r.tracking === CN.sindhu);
  assert.deepEqual(mine.map(r => r.part).sort(), ['charge', 'cod']);
  const walletOf = part => mine.find(r => r.part === part).walletChangePaisa;
  assert.equal(walletOf('cod'), 529316 + 34684);
  assert.equal(walletOf('charge'), -34684);

  await add(ctx);
  const order = await Order.findOne({ trackingId: CN.sindhu });
  assert.equal(order.courierBooking.tcsStatement.cod, 'FSDGEW2209481');
  assert.equal(order.courierBooking.tcsStatement.charge, 'FSDGEW2209481');
  assert.equal(order.courierBooking.walletPaisa, 529316 + 34684);
  // adding again finds both parts already done
  const again = await view(ctx);
  assert.equal(again.rows.filter(r => r.tracking === CN.sindhu && r.before).length, 2);
});

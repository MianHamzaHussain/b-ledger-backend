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
import { setup as orderSetup, shakira } from './helpers/exchange.js';
import JournalEntry from '../models/JournalEntry.js';
import { accountByCode, CODES } from '../utils/chartOfAccounts.js';
import { postEntry } from '../utils/ledger.js';
import { createGoodsReceipt } from '../controllers/goodsReceiptController.js';
import { getJournal, reverseJournalEntry } from '../controllers/financeController.js';
import { goodsReceiptCreateSchema } from '../schemas/goodsReceipts.js';

/**
 * Books reverses only entries no record owns. A goods receipt's bill, an order's sale, a batch or a reseller handover belongs
 * to its record: reversing it here left receipt #0025's supplier owed Rs 0 for goods that had arrived, and the books out of
 * step with the stock. Those say where to undo them instead; an allow-list, so a new kind is refused until decided.
 */
before(connect);
after(disconnect);
afterEach(clear);

const admin = { id: userId, role: { fullAccess: true } };

const reverse = entry =>
  runHandler(reverseJournalEntry, { user: admin, resource: entry, body: {} });
const entryCount = business => JournalEntry.countDocuments({ business });

/** A balanced two-line entry of the given kind — what a record of that kind would have posted. */
async function post(biz, kind, memo = kind) {
  const cash = await accountByCode(biz._id, CODES.CASH);
  const sales = await accountByCode(biz._id, CODES.SALES);
  return postEntry({
    business: biz._id,
    memo,
    source: { kind },
    lines: [
      { account: cash._id, debitPaisa: 1000 },
      { account: sales._id, creditPaisa: 1000 }
    ],
    userId
  });
}

async function receipt(biz) {
  const supplier = await makeParty(biz._id, 'supplier', { name: 'ABGEEN BAHI FIDDA' });
  const product = await makeProduct(biz._id, [
    { label: 'XS', costPrice: 0, salePrice: 9000, stock: 0 }
  ]);
  const out = await runHandler(createGoodsReceipt, {
    user: admin,
    body: goodsReceiptCreateSchema.parse({
      business: String(biz._id),
      party: String(supplier._id),
      lines: [
        {
          product: String(product._id),
          variantId: String(product.variants[0]._id),
          quantity: 1,
          unitCost: 4320
        }
      ]
    })
  });
  return out.body.data;
}

test('a goods receipt’s bill can not be reversed in Books — it says to undo it on the goods receipt', async () => {
  const biz = await makeBusiness();
  const received = await receipt(biz);
  const entry = await JournalEntry.findById(received.receiveEntry);
  const before = await entryCount(biz._id);
  await assert.rejects(reverse(entry), /Undo this on the goods receipt/);
  assert.equal(await entryCount(biz._id), before, 'nothing was posted');
});

test('an order’s sale entry, a batch and a reseller handover are refused with where to undo them', async () => {
  const ctx = await orderSetup();
  await shakira(ctx);
  const sale = await JournalEntry.findOne({ business: ctx.biz._id, 'source.kind': 'order' });
  const batch = await post(ctx.biz, 'batch');
  const consignment = await post(ctx.biz, 'consignment');
  const before = await entryCount(ctx.biz._id);
  await assert.rejects(reverse(sale), /Undo this on the order/);
  await assert.rejects(reverse(batch), /production batch/);
  await assert.rejects(reverse(consignment), /Resellers/);
  assert.equal(await entryCount(ctx.biz._id), before);
});

test('entries no record owns are still reversed: a manual entry, an expense, a transfer, a payment, a capital move', async () => {
  const biz = await makeBusiness();
  for (const kind of ['manual', 'expense', 'transfer', 'payment', 'capital']) {
    const entry = await post(biz, kind);
    const out = await reverse(await JournalEntry.findById(entry._id));
    assert.equal(out.status, 201, `${kind} reverses`);
  }
});

test('the journal list marks each row: reversible ones, the hint for owned ones, nothing for a reversal', async () => {
  const biz = await makeBusiness();
  const received = await receipt(biz);
  const manual = await post(biz, 'manual', 'a manual one');
  const mistaken = await post(biz, 'expense', 'reversed one');
  await reverse(await JournalEntry.findById(mistaken._id));

  const { body } = await runHandler(getJournal, {
    user: admin,
    query: { business: String(biz._id), limit: '50' }
  });
  const byId = id => body.data.find(e => String(e._id) === String(id));

  const bill = byId(received.receiveEntry);
  assert.equal(bill.canReverse, false);
  assert.equal(bill.reverseHint, 'Undo this on the goods receipt');

  const ok = byId(manual._id);
  assert.equal(ok.canReverse, true);
  assert.equal(ok.reverseHint, null);

  const undone = byId(mistaken._id);
  assert.equal(undone.reversed, true);
  assert.equal(undone.canReverse, false);
  assert.equal(undone.reverseHint, null, 'already reversed: no hint');

  const reversal = body.data.find(e => e.reversalOf);
  assert.equal(reversal.isReversal, true);
  assert.equal(reversal.canReverse, false);
  assert.equal(reversal.reverseHint, null, 'a reversal needs no hint');
});

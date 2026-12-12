import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { connect, clear, disconnect } from './helpers/db.js';
import JournalEntry from '../models/JournalEntry.js';
import Party from '../models/Party.js';
import { postEntry, reverseEntry, subledgerPage, subledgerStatement } from '../utils/ledger.js';
import { statementEntriesQuerySchema } from '../schemas/parties.js';
import { getPartyStatement, getPartyStatementEntries } from '../controllers/partyController.js';
import { loadScoped } from '../middlewares/permissions.js';

before(connect);
after(disconnect);
afterEach(clear);

const business = new mongoose.Types.ObjectId();
const userId = new mongoose.Types.ObjectId();
const cash = new mongoose.Types.ObjectId();
const payable = new mongoose.Types.ObjectId();

const makeParty = () =>
  Party.create({ business, name: 'Master Tailor', type: 'supplier', createdBy: userId });

const post = (party, day, rupees, memo = `m${rupees}`) =>
  postEntry({
    business,
    userId,
    date: new Date(`2026-12-${String(day).padStart(2, '0')}T07:00:00Z`),
    memo,
    lines: [
      { account: payable, party: party._id, debitPaisa: rupees * 100 },
      { account: cash, creditPaisa: rupees * 100 }
    ]
  });

/** Walk every load; returns the rows of all of them. */
const walk = async (party, limit = 10) => {
  const rows = [];
  let cursor;
  do {
    const page = await subledgerPage(business, 'party', party._id, { before: cursor, limit });
    rows.push(...page.rows);
    cursor = page.nextCursor;
  } while (cursor);
  return rows;
};

const call = (handler, req) =>
  new Promise((resolve, reject) => {
    const res = { status: () => res, json: resolve };
    handler(req, res, reject);
  });

test('newest day first then when recorded, joined by cursor with no gap, balances matching the old statement', async () => {
  const party = await makeParty();
  for (let i = 1; i <= 23; i += 1) await post(party, 10 + (i % 3), i);
  await post(party, 1, 100, 'backdated a');
  await post(party, 2, 200, 'backdated b');

  const first = await subledgerPage(business, 'party', party._id, {});
  assert.equal(first.rows.length, 10);
  assert.equal(first.rows[0].balancePaisa, first.balancePaisa);
  assert.ok(first.nextCursor);

  const rows = await walk(party);
  assert.equal(rows.length, 25);
  assert.equal(new Set(rows.map(r => String(r.entry))).size, 25);
  assert.deepEqual(
    rows.slice(-2).map(r => r.memo),
    ['backdated b', 'backdated a']
  );
  assert.equal(rows.at(-1).balancePaisa, 10000);

  const old = await subledgerStatement(business, 'party', party._id);
  const byEntry = new Map(old.rows.map(r => [String(r.entry), r.balancePaisa]));
  // Rows of one day were posted in day order, so the two orders are exact mirrors.
  for (const row of rows) assert.equal(row.balancePaisa, byEntry.get(String(row.entry)), row.memo);
});

test('a new entry posted between two loads repeats nothing', async () => {
  const party = await makeParty();
  for (let i = 1; i <= 15; i += 1) await post(party, 10, i);
  const one = await subledgerPage(business, 'party', party._id, {});
  await post(party, 20, 999);
  const two = await subledgerPage(business, 'party', party._id, { before: one.nextCursor });
  const ids = [...one.rows, ...two.rows].map(r => String(r.entry));
  assert.equal(new Set(ids).size, 15);
  assert.equal(two.rows.length, 5);
});

test('same day and same recorded time never repeats or vanishes, and two lines give two rows', async () => {
  const party = await makeParty();
  for (let i = 1; i <= 12; i += 1) await post(party, 10, i);
  await JournalEntry.collection.updateMany(
    {},
    { $set: { createdAt: new Date('2026-12-10T07:00:00Z') } }
  );
  await postEntry({
    business,
    userId,
    date: new Date('2026-12-11T07:00:00Z'),
    memo: 'two lines',
    lines: [
      { account: payable, party: party._id, debitPaisa: 500 },
      { account: cash, party: party._id, creditPaisa: 500 }
    ]
  });
  const rows = await walk(party, 3);
  assert.equal(rows.length, 14);
  assert.equal(rows.filter(r => r.memo === 'two lines').length, 2);
  assert.equal(new Set(rows.map(r => `${r.entry}:${r.debitPaisa}`)).size, 14);
});

test('a reversal shows on both rows, as on the old statement, and the reply carries a cursor', async () => {
  const party = await makeParty();
  const entry = await post(party, 10, 50);
  await reverseEntry(entry._id, { userId });
  const req = { resource: party, query: {} };
  const body = await call(getPartyStatementEntries, req);
  const old = await call(getPartyStatement, { resource: party });
  const flags = rows =>
    rows.map(r => [String(r.entry), r.isReversal, r.reversed, r.canReverse]).sort();
  assert.deepEqual(flags(body.data.rows), flags(old.data.rows));
  assert.equal(body.data.nextCursor, null);
  assert.equal(body.data.rows[0].balanceAfter, body.data.balance);
});

test('a broken cursor, a huge limit and another business are refused', async () => {
  const party = await makeParty();
  await assert.rejects(
    subledgerPage(business, 'party', party._id, { before: 'nonsense' }),
    err => err.statusCode === 400
  );
  assert.equal(statementEntriesQuerySchema.safeParse({ limit: '500' }).success, false);
  assert.equal(statementEntriesQuerySchema.parse({}).limit, 10);
  const err = await new Promise(resolve =>
    loadScoped(Party)(
      { params: { id: String(party._id) }, accessFilter: { business: { $in: [userId] } } },
      {},
      resolve
    )
  );
  assert.equal(err.statusCode, 404);
});

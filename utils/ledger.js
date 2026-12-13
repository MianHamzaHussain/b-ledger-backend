import mongoose from 'mongoose';
import JournalEntry from '../models/JournalEntry.js';
import PeriodLock from '../models/PeriodLock.js';
import ErrorResponse from './errorResponse.js';
import { pakistanDay } from './pakistanDay.js';
import { PAGE_SIZE } from './pageSize.js';

const toId = value => new mongoose.Types.ObjectId(value);

/** The latest lock date for a business, or null. */
export const latestLock = async business => {
  const lock = await PeriodLock.findOne({ business }).sort({ periodEnd: -1 });
  return lock ? lock.periodEnd : null;
};

/** Reject posting into a closed period — keeps reported history immutable. */
const assertNotLocked = async (business, when) => {
  const lockedThrough = await latestLock(business);
  if (lockedThrough && new Date(when) <= lockedThrough) {
    throw new ErrorResponse(
      `The books are locked through ${pakistanDay(lockedThrough)} — a later date is needed.`,
      400
    );
  }
};

/**
 * The date a **system-dated** entry (one a person did not choose the date of — a PostEx receipt's payout day) should
 * be posted on. If that day is already locked, it goes on the first open moment — the start of the Pakistan day after
 * the lock — instead of being refused, so late paperwork for a locked week can still be added. A hand-entered date is
 * never moved: a person chose it, and the lock refuses it. Returns `{ date, movedFrom }` (`movedFrom` is the wanted
 * date when it was moved, else null).
 */
export const openDateFor = async (business, wanted) => {
  const lockedThrough = await latestLock(business);
  const when = wanted || new Date();
  if (lockedThrough && new Date(when) <= lockedThrough) {
    return { date: new Date(lockedThrough.getTime() + 1), movedFrom: new Date(when) };
  }
  return { date: when, movedFrom: null };
};

/**
 * The one place a journal entry is written. Both sides are in `lines`, so this
 * is a single atomic document write. `lines` are `{ account, party?, product?,
 * batch?, debitPaisa?, creditPaisa? }`; the model's pre-validate hook enforces
 * that they balance.
 */
export const postEntry = async ({ business, date, memo, source, lines, userId, purpose }) => {
  const when = date || new Date();
  await assertNotLocked(business, when);

  return JournalEntry.create({
    business,
    date: when,
    memo,
    source: source || { kind: 'manual' },
    lines,
    purpose,
    createdBy: userId
  });
};

/**
 * Correct a mistake the honest way — post a mirror entry rather than editing
 * history. Debits become credits and vice-versa, so the pair nets to zero.
 */
export const reverseEntry = async (entryId, { userId, memo } = {}) => {
  const original = await JournalEntry.findById(entryId);
  if (!original) throw new ErrorResponse('Journal entry not found', 404);

  const lines = original.lines.map(line => ({
    account: line.account,
    party: line.party,
    product: line.product,
    batch: line.batch,
    // Carry the line-level label so a reversed order/consignment line still reads
    // "Order #… · tracking" on a party statement, not the generic entry memo.
    label: line.label,
    debitPaisa: line.creditPaisa,
    creditPaisa: line.debitPaisa
  }));

  return JournalEntry.create({
    business: original.business,
    date: new Date(),
    // Name what was undone — people read this on the journal and cash book, and
    // a database id tells them nothing.
    memo: memo || `Reversal — ${original.memo || 'entry'}`,
    source: original.source,
    reversalOf: original._id,
    lines,
    createdBy: userId
  });
};

/**
 * Net movement (debit − credit, in paisa) across the lines matching a filter.
 * `lineMatch` filters the unwound line (e.g. by account or party); `entryMatch`
 * filters the entry (business, date range). Positive = net debit.
 */
const netPaisa = async (entryMatch, lineMatch) => {
  const rows = await JournalEntry.aggregate([
    { $match: entryMatch },
    { $unwind: '$lines' },
    { $match: lineMatch },
    {
      $group: {
        _id: null,
        debit: { $sum: '$lines.debitPaisa' },
        credit: { $sum: '$lines.creditPaisa' }
      }
    }
  ]);
  const row = rows[0] || { debit: 0, credit: 0 };
  return row.debit - row.credit;
};

/** Signed balance of one account (net debit, paisa). */
export const accountBalance = async (business, accountId, { asOf } = {}) => {
  const entryMatch = { business: toId(business) };
  if (asOf) entryMatch.date = { $lte: asOf };
  return netPaisa(entryMatch, { 'lines.account': toId(accountId) });
};

/**
 * Signed balance of one party on ONE account (net debit, paisa) — e.g. what an
 * employee is owed on Salaries Payable, ignoring anything else tagged to them.
 */
export const partyAccountBalance = async (business, accountId, partyId) =>
  netPaisa(
    { business: toId(business) },
    { 'lines.account': toId(accountId), 'lines.party': toId(partyId) }
  );

/**
 * Signed balance of one party (paisa). Positive = they owe us (a receivable);
 * negative = we owe them (a payable). This is the "against his name" number.
 */
export const partyBalance = async (business, partyId) => {
  return netPaisa({ business: toId(business) }, { 'lines.party': toId(partyId) });
};

/**
 * Net balances for many parties at once → `{ [partyId]: paisa }`. Keyed purely
 * by party id (each is unique to one business), so a list controller can pass
 * the ids on the current page and merge the result.
 */
export const partyBalancesByIds = async partyIds => {
  if (!partyIds.length) return {};
  const ids = partyIds.map(toId);
  const rows = await JournalEntry.aggregate([
    { $match: { 'lines.party': { $in: ids } } },
    { $unwind: '$lines' },
    { $match: { 'lines.party': { $in: ids } } },
    {
      $group: {
        _id: '$lines.party',
        debit: { $sum: '$lines.debitPaisa' },
        credit: { $sum: '$lines.creditPaisa' }
      }
    }
  ]);
  const map = {};
  for (const r of rows) map[String(r._id)] = r.debit - r.credit;
  return map;
};

/**
 * A subsidiary-ledger statement: every line tagged with a given dimension value,
 * oldest first, with a running balance. `dimension` is a fixed line field name
 * ('party' or 'account'), so this one builder serves the "against his name" party
 * screen and the per-account statement (a partner's capital account) alike.
 */
export const subledgerStatement = async (business, dimension, id) => {
  const entries = await JournalEntry.find({
    business: toId(business),
    [`lines.${dimension}`]: toId(id)
  })
    .sort({ date: 1, createdAt: 1 })
    .lean();

  let running = 0;
  const rows = [];
  for (const entry of entries) {
    for (const line of entry.lines) {
      if (String(line[dimension]) !== String(id)) continue;
      running += (line.debitPaisa || 0) - (line.creditPaisa || 0);
      rows.push({
        entry: entry._id,
        date: entry.date,
        // A line-level label (an order # + tracking id on COD lines) is more
        // specific than the entry memo — prefer it when present.
        memo: line.label || entry.memo,
        // What posted this line — lets a caller enrich order-sourced rows with
        // the order's own breakdown (total, advance, taxes) without re-parsing.
        source: entry.source,
        // Set on a reversal — which entry it undoes.
        reversalOf: entry.reversalOf,
        debitPaisa: line.debitPaisa || 0,
        creditPaisa: line.creditPaisa || 0,
        balancePaisa: running
      });
    }
  }
  return { rows, balancePaisa: running };
};

/** A party's statement — the subsidiary ledger on the `party` dimension. Serves
 *  every party type, couriers included (their COD is tagged to the party). */
export const partyStatement = (business, partyId) => subledgerStatement(business, 'party', partyId);

const STALE_CURSOR = 'That list link is out of date. Open the Khata again.';

/** A row's place in the order, as an opaque string the client hands back for the next load. */
const encodeCursor = row =>
  Buffer.from(
    JSON.stringify([row.date.getTime(), row.createdAt.getTime(), String(row._id), row.lineIndex])
  ).toString('base64url');

const decodeCursor = text => {
  try {
    const [date, createdAt, id, lineIndex] = JSON.parse(Buffer.from(text, 'base64url').toString());
    if (!Number.isFinite(date) || !Number.isFinite(createdAt) || !Number.isInteger(lineIndex)) {
      throw new Error('bad');
    }
    return { date: new Date(date), createdAt: new Date(createdAt), id: toId(id), lineIndex };
  } catch {
    throw new ErrorResponse(STALE_CURSOR, 400);
  }
};

/** Rows strictly older than the cursor on the four-part order. */
const olderThan = ({ date, createdAt, id, lineIndex }) => ({
  $or: [
    { date: { $lt: date } },
    { date, createdAt: { $lt: createdAt } },
    { date, createdAt, _id: { $lt: id } },
    { date, createdAt, _id: id, lineIndex: { $lt: lineIndex } }
  ]
});

/**
 * A statement newest first, one load at a time, by "older than this" rather than by page number: orders and courier
 * receipts post while someone scrolls, and page numbers would then show a row twice. Order is the entry's own day first,
 * then when it was recorded (as the Cash book does), so a backdated opening balance or a payment entered a day late sits on
 * its own day. Each row's `balancePaisa` is the balance **after** it: the balance now less everything newer.
 */
export const subledgerPage = async (
  business,
  dimension,
  id,
  { before, limit = PAGE_SIZE } = {}
) => {
  const cursor = before ? decodeCursor(before) : null;
  const path = `lines.${dimension}`;
  const older = cursor ? olderThan(cursor) : {};
  const net = { $sum: { $subtract: ['$lines.debitPaisa', '$lines.creditPaisa'] } };

  const [result] = await JournalEntry.aggregate([
    { $match: { business: toId(business), [path]: toId(id) } },
    // An entry can tag the same party on two lines: each is its own row.
    { $unwind: { path: '$lines', includeArrayIndex: 'lineIndex' } },
    { $match: { [path]: toId(id) } },
    {
      $facet: {
        all: [{ $group: { _id: null, net } }],
        // Everything already shown (at or after the cursor), so the running balance can start below it.
        newer: cursor
          ? [{ $match: { $nor: [older] } }, { $group: { _id: null, net } }]
          : [{ $match: { _id: null } }],
        rows: [
          ...(cursor ? [{ $match: older }] : []),
          { $sort: { date: -1, createdAt: -1, _id: -1, lineIndex: -1 } },
          { $limit: limit + 1 }
        ]
      }
    }
  ]);

  const balancePaisa = result.all[0]?.net ?? 0;
  let running = balancePaisa - (result.newer[0]?.net ?? 0);
  const found = result.rows.slice(0, limit);
  const rows = found.map(entry => {
    const debitPaisa = entry.lines.debitPaisa || 0;
    const creditPaisa = entry.lines.creditPaisa || 0;
    const row = {
      entry: entry._id,
      date: entry.date,
      memo: entry.lines.label || entry.memo,
      source: entry.source,
      reversalOf: entry.reversalOf,
      debitPaisa,
      creditPaisa,
      balancePaisa: running
    };
    running -= debitPaisa - creditPaisa;
    return row;
  });
  const nextCursor = result.rows.length > limit ? encodeCursor(found.at(-1)) : null;
  return { rows, balancePaisa, nextCursor };
};

/**
 * Trial balance — every account's net, grouped by account. The sum of all nets
 * MUST be zero; a non-zero total means something posted wrong. Doubles as the
 * module's continuous integrity check.
 */
export const trialBalance = async (business, { from, to } = {}) => {
  const entryMatch = { business: toId(business) };
  if (from || to) {
    entryMatch.date = {};
    if (from) entryMatch.date.$gte = from;
    if (to) entryMatch.date.$lte = to;
  }

  const rows = await JournalEntry.aggregate([
    { $match: entryMatch },
    { $unwind: '$lines' },
    {
      $group: {
        _id: '$lines.account',
        debit: { $sum: '$lines.debitPaisa' },
        credit: { $sum: '$lines.creditPaisa' }
      }
    },
    {
      $lookup: { from: 'accounts', localField: '_id', foreignField: '_id', as: 'account' }
    },
    { $unwind: '$account' },
    { $sort: { 'account.code': 1 } },
    {
      $project: {
        _id: 0,
        account: '$account._id',
        code: '$account.code',
        name: '$account.name',
        type: '$account.type',
        netPaisa: { $subtract: ['$debit', '$credit'] }
      }
    }
  ]);

  const totalPaisa = rows.reduce((sum, r) => sum + r.netPaisa, 0);
  return { rows, totalPaisa, balanced: totalPaisa === 0 };
};

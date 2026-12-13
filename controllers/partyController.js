import Party from '../models/Party.js';
import CourierReceipt from '../models/CourierReceipt.js';
import JournalEntry from '../models/JournalEntry.js';
import Order from '../models/Order.js';
import Business from '../models/Business.js';
import asyncHandler from '../middlewares/asyncHandler.js';
import ErrorResponse from '../utils/errorResponse.js';
import { createCrudHandlers } from '../utils/crudController.js';
import { partyBalancesByIds, partyStatement, postEntry, subledgerPage } from '../utils/ledger.js';
import { ensureChart } from '../utils/chartOfAccounts.js';
import { partyLedgerReport } from '../utils/reports.js';
import { partyTransactionLines, allocateCustomerPayment } from '../utils/partyPosting.js';
import { KHATA_REVERSIBLE, reverseKhataEntry } from '../utils/khataReverse.js';
import Account from '../models/Account.js';
import { courierWalletFor, resolveMoney } from '../utils/moneyAccounts.js';
import { computeRemittance } from '../utils/orderPosting.js';
import { fromPaisa, toPaisa } from '../utils/money.js';
import { recordPartyOpening } from '../utils/opening.js';
import { JOURNAL_SOURCES, PARTY_TYPES } from '../utils/constants.js';

/**
 * Attach each order-sourced statement row's own breakdown, so a courier or
 * customer statement shows *what made up* the credit/debit — not just the net.
 * A courier row unpacks the COD: total, advance, delivery + FBR taxes withheld,
 * and the net receivable. A walk-in customer row is simpler: total, advance and
 * the balance left on credit. Non-order rows (a supplier's production costs) are
 * untouched. Orders are fetched once for the whole page.
 */
const enrichOrderRows = async (business, rows) => {
  const refs = [
    ...new Set(
      rows.filter(r => r.source?.kind === JOURNAL_SOURCES.ORDER).map(r => String(r.source.ref))
    )
  ];
  if (!refs.length) return;

  const orders = await Order.find({ _id: { $in: refs } }).select(
    'orderNumber trackingId total advanceAmount codAmount deliveryChargePaisa courier saleEntry paymentEntry'
  );
  const byId = new Map(orders.map(o => [String(o._id), o]));
  const biz = await Business.findById(business).select('codTax');

  for (const row of rows) {
    if (row.source?.kind !== JOURNAL_SOURCES.ORDER) continue;
    const o = byId.get(String(row.source.ref));
    if (!o) continue;

    if (o.courier) {
      // The COD breakdown explains the sale and its remittance only. A return
      // charge, pickup charge or reversal on the same order is its own row —
      // attaching the COD to it would misread as money the courier owes.
      const isCodRow = [o.saleEntry, o.paymentEntry].some(
        e => e && String(e) === String(row.entry)
      );
      if (!isCodRow) continue;
      const parts = computeRemittance(
        toPaisa(o.codAmount),
        o.deliveryChargePaisa || 0,
        biz?.codTax || {}
      );
      row.order = {
        counterSale: false,
        orderNumber: o.orderNumber,
        trackingId: o.trackingId || null,
        total: o.total,
        advance: o.advanceAmount || 0,
        codAmount: o.codAmount,
        deliveryCharge: fromPaisa(parts.deliveryPaisa),
        withholdingTax: fromPaisa(parts.whtPaisa),
        salesTax: fromPaisa(parts.salesTaxPaisa),
        netReceivable: fromPaisa(parts.bankPaisa)
      };
    } else {
      row.order = {
        counterSale: true,
        orderNumber: o.orderNumber,
        total: o.total,
        advance: o.advanceAmount || 0,
        // The balance left on credit after whatever was paid at the counter.
        remaining: o.codAmount
      };
    }
  }
};

/**
 * Parties — suppliers, resellers, employees, couriers. Standard CRUD, except a
 * party with any ledger history can't be hard-deleted (it would orphan journal
 * lines) — deactivate instead. Balances are derived, never stored.
 *
 * @route  GET/POST         /api/v1/parties        (parties:read / :create)
 * @route  GET/PUT/DELETE   /api/v1/parties/:id    (parties:read / :update / :delete)
 * @route  GET             /api/v1/parties/:id/statement  (parties:read)
 */
const handlers = createCrudHandlers({
  model: Party,
  beforeDelete: async doc => {
    const used = await JournalEntry.countDocuments({ 'lines.party': doc._id });
    if (used > 0) {
      return new ErrorResponse(
        `Cannot delete — this party has ${used} ledger entr${used === 1 ? 'y' : 'ies'}. Deactivate them instead.`,
        400
      );
    }
    // A courier's wallet is its own account, and money moved out of it names no party — so look at the wallet too.
    if (doc.type === PARTY_TYPES.COURIER) {
      const wallet = await Account.findOne({ business: doc.business, courier: doc._id });
      if (wallet && (await JournalEntry.countDocuments({ 'lines.account': wallet._id })) > 0) {
        return new ErrorResponse('Its wallet has records. Deactivate it instead.', 400);
      }
      if (wallet) await Account.deleteOne({ _id: wallet._id });
    }
    return null;
  }
});

export const { getOne: getParty, update: updateParty, remove: deleteParty } = handlers;

/**
 * @desc   Add a party. A courier gets its wallet in the same request — receipts, courier invoices and Move money all
 *         need it — and if the wallet can not be made the courier is removed, so there is never a courier without one.
 * @route  POST /api/v1/parties  (parties:create — scoped)
 */
export const createParty = asyncHandler(async (req, res) => {
  const body = { ...req.body };
  if (body.type !== PARTY_TYPES.COURIER) delete body.courierService;
  const party = await Party.create(body);
  if (party.type === PARTY_TYPES.COURIER) {
    try {
      await courierWalletFor(party.business, party, req.user.id);
    } catch (err) {
      await Account.deleteMany({ business: party.business, courier: party._id }).catch(() => {});
      await Party.deleteOne({ _id: party._id }).catch(() => {});
      throw err;
    }
  }
  res.status(201).json({ success: true, data: party });
});

/**
 * @desc   Say whose receipts and statements a courier's wallet takes (PostEx, TCS or other). A connected courier's is
 *         its connection's; this is for one tracked by hand.
 * @route  PUT /api/v1/parties/:id/courier-service  (parties:update or integrations:update — scoped)
 */
export const setCourierService = asyncHandler(async (req, res, next) => {
  const party = req.resource;
  if (party.type !== PARTY_TYPES.COURIER) {
    return next(new ErrorResponse('Only a courier has a service', 400));
  }
  if (party.integration?.provider) {
    return next(
      new ErrorResponse(
        `This courier is connected to ${party.integration.provider === 'tcs' ? 'TCS' : 'PostEx'}, so that is its service`,
        400
      )
    );
  }
  if (party.courierService === req.body.courierService) {
    return res.status(200).json({ success: true, data: party });
  }
  // Its wallet already holds this service's paper: changing the answer would read that paper wrongly.
  const paper = await CourierReceipt.findOne({ courier: party._id }).select('provider');
  if (paper) {
    return next(
      new ErrorResponse(
        `Its wallet already holds a ${paper.provider === 'tcs' ? 'TCS statement' : 'PostEx receipt'}. It stays ${paper.provider === 'tcs' ? 'TCS' : 'PostEx'}.`,
        400
      )
    );
  }
  party.courierService = req.body.courierService;
  party.updatedBy = req.user.id;
  await party.save();
  res.status(200).json({ success: true, data: party });
});

/**
 * @desc   List parties with each one's running balance merged in
 * @route  GET /api/v1/parties  (parties:read — scoped)
 */
export const getParties = asyncHandler(async (req, res) => {
  const result = res.advancedResults;
  const ids = result.data.map(p => p._id);
  const balances = await partyBalancesByIds(ids);

  result.data = result.data.map(party => {
    const paisa = balances[String(party._id)] || 0;
    return { ...party.toObject(), balance: fromPaisa(paisa), balancePaisa: paisa };
  });

  res.status(200).json(result);
});

/** Statement rows as the app shows them: order breakdown, what has been undone, and rupees. */
const presentRows = async (business, rows) => {
  await enrichOrderRows(business, rows);

  // Which rows have been undone, and which can still be — one query for the load.
  const undone = new Set(
    (
      await JournalEntry.find({ reversalOf: { $in: [...new Set(rows.map(r => r.entry))] } })
        .select('reversalOf')
        .lean()
    ).map(r => String(r.reversalOf))
  );

  return rows.map(r => ({
    ...r,
    isReversal: Boolean(r.reversalOf),
    reversed: undone.has(String(r.entry)),
    canReverse:
      KHATA_REVERSIBLE.has(r.source?.kind) && !r.reversalOf && !undone.has(String(r.entry)),
    debit: fromPaisa(r.debitPaisa),
    credit: fromPaisa(r.creditPaisa),
    balance: fromPaisa(r.balancePaisa)
  }));
};

/**
 * @desc   A party's full statement — every line touching them, running balance
 * @route  GET /api/v1/parties/:id/statement  (parties:read — scoped)
 */
export const getPartyStatement = asyncHandler(async (req, res) => {
  // loadScoped set req.resource, so scope (404-not-403) is already enforced.
  const party = req.resource;
  const { rows, balancePaisa } = await partyStatement(party.business, party._id);

  res.status(200).json({
    success: true,
    data: {
      party,
      balance: fromPaisa(balancePaisa),
      balancePaisa,
      rows: await presentRows(party.business, rows)
    }
  });
});

/**
 * @desc   A party's statement newest first, ten rows at a time, by "older than this"
 * @route  GET /api/v1/parties/:id/statement/entries?before=&limit=  (parties:read — scoped)
 */
export const getPartyStatementEntries = asyncHandler(async (req, res) => {
  const party = req.resource;
  const { rows, balancePaisa, nextCursor } = await subledgerPage(
    party.business,
    'party',
    party._id,
    req.query
  );
  const presented = await presentRows(party.business, rows);
  res.status(200).json({
    success: true,
    data: {
      party,
      balance: fromPaisa(balancePaisa),
      balancePaisa,
      rows: presented.map(r => ({ ...r, balanceAfter: r.balance })),
      nextCursor
    }
  });
});

/**
 * @desc   Totals across every party of a business — what is owed to you and what
 *         you owe — for the top of the parties list. Computed over ALL parties,
 *         not the page on screen, so the numbers don't change as you scroll.
 * @route  GET /api/v1/parties/summary?business=  (parties:read — scoped)
 */
export const getPartySummary = asyncHandler(async (req, res, next) => {
  const { business } = req.query;
  if (!business) return next(new ErrorResponse('Choose a business', 400));
  const allowed = req.accessFilter?.business?.$in;
  if (allowed && !allowed.map(String).includes(String(business))) {
    // Out of scope reads as not found, never as forbidden (CLAUDE.md §6).
    return next(new ErrorResponse('Business not found', 404));
  }

  const { receivablePaisa, payablePaisa } = await partyLedgerReport(business);
  res.status(200).json({
    success: true,
    data: {
      receivable: fromPaisa(receivablePaisa),
      payable: fromPaisa(payablePaisa),
      receivablePaisa,
      payablePaisa
    }
  });
});

/**
 * @desc   A person's balance from before — booked against Opening balances, so it
 *         moves no cash and no profit.
 * @route  POST /api/v1/parties/:id/opening  (journal:create — scoped)
 */
export const recordPartyOpeningBalance = asyncHandler(async (req, res) => {
  const entry = await recordPartyOpening(req.resource, {
    owesUs: req.body.owesUs,
    amountPaisa: toPaisa(req.body.amount),
    date: req.body.date,
    note: req.body.note,
    userId: req.user.id
  });
  res.status(201).json({ success: true, data: entry });
});

/**
 * @desc   "You gave" / "You got" on a party — DigiKhata's one action, on top of
 *         the double-entry books. The party's type picks the account (see
 *         `partyTransactionLines`), so the user never chooses one. A credit
 *         customer's payment is also applied to their unpaid counter sales. A
 *         courier's money is recorded on its invoice instead (courier-invoices).
 * @route  POST /api/v1/parties/:id/transactions  (journal:create — scoped)
 */
export const recordPartyTransaction = asyncHandler(async (req, res, next) => {
  const party = req.resource;
  const { direction, method, account, category, purpose, date, memo } = req.body;
  const paisa = toPaisa(req.body.amount);
  // A courier's invoice says which parcels its money covers and what it
  // charged for each — a bare amount can't, so it is recorded there.
  if (party.type === PARTY_TYPES.COURIER) {
    return next(new ErrorResponse("Record a courier's payment from its invoice", 400));
  }
  // Which money account (or partner) it moved through — resolved once, for every type.
  const money = await resolveMoney(party.business, { account, method }, req.user);

  await ensureChart(party.business);
  const built = await partyTransactionLines(party, direction, paisa, {
    money,
    category,
    purpose,
    deductAdvancePaisa: toPaisa(req.body.deductAdvance || 0)
  });

  const entry = await postEntry({
    business: party.business,
    date,
    memo: memo || built.memo,
    source: { kind: built.source },
    lines: built.lines,
    userId: req.user.id
  });

  if (party.type === PARTY_TYPES.CUSTOMER && direction === 'got') {
    await allocateCustomerPayment(party.business, party._id, paisa);
  }

  res.status(201).json({ success: true, data: entry });
});

/**
 * @desc   Reverse one of this person's Khata entries — a mistake in a payment,
 *         bill, salary, loan or opening balance. The entry stays in the history.
 * @route  POST /api/v1/parties/:id/entries/:entryId/reverse  (journal:create — scoped)
 */
export const reversePartyEntry = asyncHandler(async (req, res) => {
  const reversal = await reverseKhataEntry(req.resource, req.params.entryId, req.user.id);
  res.status(201).json({ success: true, data: reversal });
});

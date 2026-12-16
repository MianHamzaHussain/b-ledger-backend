import mongoose from 'mongoose';
import Account from '../models/Account.js';
import JournalEntry from '../models/JournalEntry.js';
import PeriodLock from '../models/PeriodLock.js';
import Party from '../models/Party.js';
import CourierInvoice from '../models/CourierInvoice.js';
import Partner from '../models/Partner.js';
import asyncHandler from '../middlewares/asyncHandler.js';
import ErrorResponse from '../utils/errorResponse.js';
import {
  ensureChart,
  accountByCode,
  CODES,
  PRODUCTION_COST_CODES,
  productionCostError
} from '../utils/chartOfAccounts.js';
import { postEntry, reverseEntry, trialBalance, latestLock } from '../utils/ledger.js';
import { salaryLines } from '../utils/partyPosting.js';
import { resolveMoney } from '../utils/moneyAccounts.js';
import { cashbook, cashbookPage, moneySummary } from '../utils/cashbook.js';
import { courierWalletParcels, courierWalletSummary } from '../utils/courierWalletStatement.js';
import { inScope } from '../utils/scope.js';
import { holdings } from '../utils/holdings.js';
import { undoCourierInvoice, undoCourierInvoiceMoney } from '../utils/courierInvoice.js';
import { courierServiceOf } from '../utils/couriers/service.js';
import {
  importReceipt,
  listReceipts,
  presentPlan,
  previewReceipt,
  undoCourierReceipt
} from '../utils/courierReceipts.js';
import { parsePostexReceipt, pdfTextItems } from '../utils/couriers/postexReceipt.js';
import { isTcsStatement, parseTcsStatement } from '../utils/couriers/tcsStatement.js';
import {
  importTcsStatement,
  presentTcsPlan,
  previewTcsStatement,
  undoTcsStatement
} from '../utils/tcsStatements.js';
import { undoTcsPayment } from '../utils/tcsPayouts.js';
import { courierPerformance } from '../utils/courierPerformance.js';
import {
  profitAndLoss,
  ownerDrawsByMonth,
  balanceSheet,
  productProfitability,
  brandSales,
  partyLedgerReport,
  courierReconciliation
} from '../utils/reports.js';
import { toPaisa, fromPaisa } from '../utils/money.js';
import { ACCOUNT_TYPES, JOURNAL_SOURCES, PARTY_TYPES } from '../utils/constants.js';
import { canReverseInBooks, reverseMessage } from '../utils/khataReverse.js';
import { parseBusinessDate, endOfPakistanDay, pakistanDay } from '../utils/pakistanDay.js';
import { userCan } from '../utils/permissions.js';
import {
  assetEntryGuard,
  assetNameFor,
  buyAsset,
  markPurchaseReversed
} from '../utils/fixedAssets.js';
import { pageLimit, PAGE_SIZE } from '../utils/pageSize.js';

/** A validated, positive paisa amount, or an ErrorResponse-throwing reject. */
const amountPaisa = raw => {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new ErrorResponse('Enter an amount greater than zero', 400);
  }
  return toPaisa(value);
};

/** Small helper so every endpoint posts + responds identically. */
const respondPosted = async (res, params) => {
  const entry = await postEntry(params);
  res.status(201).json({ success: true, data: entry });
};

/** The cash-book words for an owner withdrawal, by what it was for. */
const DRAWINGS_MEMO = {
  home: 'Home expense',
  personal: 'Personal expense',
  undefined: 'Owner took money'
};

/**
 * @desc   Record owner capital — investment in, or drawings out
 * @route  POST /api/v1/finance/capital  (journal:create — scoped)
 *
 *         Refused (400) while the business has an active partner: owner money then goes
 *         through `POST /partners/:id/invest|withdraw`, so the entry names who it was.
 */
export const recordCapital = asyncHandler(async (req, res, next) => {
  const { business, direction, purpose, method, account, date, memo } = req.body;

  // With partners, who put money in or took it out is the whole point of the entry: it must
  // go through the partner (their own capital account), never the shared owner account —
  // otherwise anyone with Money access could take money out and leave nobody named. The
  // screen steers people to the partner, but only the server can hold the line (CLAUDE.md §6).
  if (await Partner.exists({ business, isActive: true })) {
    return next(
      new ErrorResponse(
        'This business has partners, so owner money is recorded against the partner — choose which partner (Partners → Put money in / Take money out)',
        400
      )
    );
  }

  const paisa = amountPaisa(req.body.amount);
  await ensureChart(business);

  const money = await resolveMoney(business, { account, method }, req.user);
  const capital = await accountByCode(business, CODES.OWNERS_CAPITAL);
  const drawings = await accountByCode(business, CODES.DRAWINGS);

  const lines =
    direction === 'drawings'
      ? [
          { account: drawings._id, debitPaisa: paisa },
          { account: money.account, creditPaisa: paisa }
        ]
      : [
          { account: money.account, debitPaisa: paisa },
          { account: capital._id, creditPaisa: paisa }
        ];

  await respondPosted(res, {
    business,
    date,
    // Plain words — this memo shows in the cash book.
    memo: memo || (direction === 'drawings' ? DRAWINGS_MEMO[purpose] : 'Owner put money in'),
    source: { kind: JOURNAL_SOURCES.CAPITAL },
    lines,
    purpose: direction === 'drawings' ? purpose : undefined,
    userId: req.user.id
  });
});

/**
 * @desc   Record an expense — paid now, or on credit to a supplier
 * @route  POST /api/v1/finance/expenses  (journal:create — scoped)
 */
export const recordExpense = asyncHandler(async (req, res, next) => {
  const { business, category, party, product, onCredit, method, account, date, memo } = req.body;
  const paisa = amountPaisa(req.body.amount);
  await ensureChart(business);

  if (PRODUCTION_COST_CODES.has(category)) return next(productionCostError());
  const expense = await accountByCode(business, category || CODES.MISC_EXPENSE);
  if (expense.type !== ACCOUNT_TYPES.EXPENSE) {
    return next(new ErrorResponse('That is not an expense account', 400));
  }

  if (onCredit && !party) {
    return next(new ErrorResponse('Choose the supplier this is owed to', 400));
  }

  const credit = onCredit
    ? {
        account: (await accountByCode(business, CODES.ACCOUNTS_PAYABLE))._id,
        party,
        creditPaisa: paisa
      }
    : {
        account: (await resolveMoney(business, { account, method }, req.user)).account,
        creditPaisa: paisa
      };

  const debit = { account: expense._id, debitPaisa: paisa };
  if (product) debit.product = product;

  await respondPosted(res, {
    business,
    date,
    memo: memo || expense.name,
    source: { kind: JOURNAL_SOURCES.EXPENSE },
    lines: [debit, credit],
    userId: req.user.id
  });
});

/**
 * @desc   Record a payment — pay a supplier down, or collect from a reseller
 * @route  POST /api/v1/finance/payments  (journal:create — scoped)
 */
export const recordPayment = asyncHandler(async (req, res, next) => {
  const { business, party, direction, method, account, date, memo } = req.body;
  const paisa = amountPaisa(req.body.amount);
  if (!party) return next(new ErrorResponse('Choose the party', 400));
  await ensureChart(business);

  const money = await resolveMoney(business, { account, method }, req.user);

  let lines;
  if (direction === 'pay') {
    // We pay a supplier — reduce what we owe them.
    const payable = await accountByCode(business, CODES.ACCOUNTS_PAYABLE);
    lines = [
      { account: payable._id, party, debitPaisa: paisa },
      { account: money.account, creditPaisa: paisa }
    ];
  } else {
    // We receive from a reseller/customer — reduce what they owe us.
    const receivable = await accountByCode(business, CODES.ACCOUNTS_RECEIVABLE);
    lines = [
      { account: money.account, debitPaisa: paisa },
      { account: receivable._id, party, creditPaisa: paisa }
    ];
  }

  await respondPosted(res, {
    business,
    date,
    memo: memo || (direction === 'pay' ? 'Payment made' : 'Payment received'),
    source: { kind: JOURNAL_SOURCES.PAYMENT },
    lines,
    userId: req.user.id
  });
});

/**
 * @desc   Record salary — accrued as owed, or paid. Paying first clears what
 *         the employee is already owed (see `salaryLines`), so an accrual then a
 *         payment books the salary once.
 * @route  POST /api/v1/finance/salary  (journal:create — scoped)
 */
export const recordSalary = asyncHandler(async (req, res, next) => {
  const { business, party, onCredit, method, account, date, memo } = req.body;
  const paisa = amountPaisa(req.body.amount);
  if (onCredit && !party)
    return next(new ErrorResponse('Choose the employee this is owed to', 400));
  await ensureChart(business);

  if (party) {
    const employee = await Party.exists({ _id: party, business, type: PARTY_TYPES.EMPLOYEE });
    if (!employee) return next(new ErrorResponse('That is not an employee of this business', 400));
  }

  const lines = await salaryLines(business, party, paisa, {
    onCredit,
    money: onCredit ? undefined : await resolveMoney(business, { account, method }, req.user),
    deductAdvancePaisa: toPaisa(req.body.deductAdvance || 0)
  });

  await respondPosted(res, {
    business,
    date,
    memo: memo || (onCredit ? 'Salary due' : 'Salary paid'),
    source: { kind: JOURNAL_SOURCES.SALARY },
    lines,
    userId: req.user.id
  });
});

/**
 * @desc   Record a general (manual) entry — a plain Dr one account / Cr another,
 *         the escape hatch for anything without a dedicated flow (buying an
 *         asset from cash, taking a loan, an adjustment). Always balances by
 *         construction: one amount, one debit, one credit.
 * @route  POST /api/v1/finance/manual  (accounting:create — scoped)
 */
export const recordManual = asyncHandler(async (req, res, next) => {
  const { business, debitAccount, creditAccount, date, memo } = req.body;
  const paisa = amountPaisa(req.body.amount);
  if (!debitAccount || !creditAccount) {
    return next(new ErrorResponse('Choose the debit and credit accounts', 400));
  }
  if (debitAccount === creditAccount) {
    return next(new ErrorResponse('The debit and credit accounts must be different', 400));
  }
  await ensureChart(business);

  const dr = await accountByCode(business, debitAccount);
  const cr = await accountByCode(business, creditAccount);

  await respondPosted(res, {
    business,
    date,
    memo: memo || `${dr.name} → ${cr.name}`,
    source: { kind: JOURNAL_SOURCES.MANUAL },
    lines: [
      { account: dr._id, debitPaisa: paisa },
      { account: cr._id, creditPaisa: paisa }
    ],
    userId: req.user.id
  });
});

/**
 * @desc   Buy a fixed asset — something kept and used, not resold. Paid from
 *         cash/bank, or on credit to a supplier.
 * @route  POST /api/v1/finance/assets  (journal:create — scoped)
 */
export const recordAsset = asyncHandler(async (req, res, next) => {
  const { business, onCredit, party, method, account, date, memo } = req.body;
  const paisa = amountPaisa(req.body.amount);
  if (onCredit && !party)
    return next(new ErrorResponse('Choose the supplier this is owed to', 400));
  await ensureChart(business);

  const credit = onCredit
    ? {
        account: (await accountByCode(business, CODES.ACCOUNTS_PAYABLE))._id,
        party,
        creditPaisa: paisa
      }
    : {
        account: (await resolveMoney(business, { account, method }, req.user)).account,
        creditPaisa: paisa
      };

  // The asset is listed by name so a later sale knows what it cost; an older app sends only a memo.
  const { asset, entry } = await buyAsset({
    business,
    name: assetNameFor({ name: req.body.name, memo, date }),
    note: req.body.name ? memo : undefined,
    costPaisa: paisa,
    credit,
    date,
    userId: req.user.id
  });
  res.status(201).json({ success: true, data: { ...entry.toObject(), asset } });
});

/**
 * @desc   A loan — money borrowed in (a liability), or repaid. On repayment the
 *         optional interest is expensed alongside the principal.
 * @route  POST /api/v1/finance/loans  (journal:create — scoped)
 */
export const recordLoan = asyncHandler(async (req, res, next) => {
  const { business, direction, method, account, party, date, memo } = req.body;
  const paisa = amountPaisa(req.body.amount);
  await ensureChart(business);

  // The lender is a party, so Loan Payable is sub-ledgered to it: each loan has
  // its own statement (principal in, installments out, running balance owed).
  if (!party) return next(new ErrorResponse('Choose the lender this loan is with', 400));
  const lender = await Party.findOne({ _id: party, business, type: PARTY_TYPES.LENDER });
  if (!lender) return next(new ErrorResponse('That party is not a lender of this business', 400));

  const money = await resolveMoney(business, { account, method }, req.user);
  const loan = await accountByCode(business, CODES.LOAN_PAYABLE);

  let lines;
  if (direction === 'repay') {
    // Dr Loan (principal) [+ Dr Interest] · Cr Cash/Bank (principal + interest).
    // Only the principal line is tagged to the lender — the interest is a cost,
    // not part of what's owed, so the lender's balance stays = remaining principal.
    const interestPaisa = req.body.interest != null ? toPaisa(Number(req.body.interest)) : 0;
    if (interestPaisa < 0) return next(new ErrorResponse('Interest can not be negative', 400));
    lines = [{ account: loan._id, party, debitPaisa: paisa }];
    if (interestPaisa > 0) {
      lines.push({
        account: (await accountByCode(business, CODES.INTEREST_EXPENSE))._id,
        debitPaisa: interestPaisa
      });
    }
    lines.push({ account: money.account, creditPaisa: paisa + interestPaisa });
  } else {
    // Take a loan: money in, and we now owe it — owed to this lender.
    lines = [
      { account: money.account, debitPaisa: paisa },
      { account: loan._id, party, creditPaisa: paisa }
    ];
  }

  await respondPosted(res, {
    business,
    date,
    memo:
      memo ||
      (direction === 'repay' ? `Loan installment — ${lender.name}` : `Loan from ${lender.name}`),
    source: { kind: JOURNAL_SOURCES.LOAN },
    lines,
    userId: req.user.id
  });
});

/**
 * @desc   Depreciation — spread a fixed asset's cost as it wears out. An expense
 *         matched by a contra-asset (accumulated depreciation), so the asset's
 *         book value falls without touching its original cost.
 * @route  POST /api/v1/finance/depreciation  (accounting:create — scoped)
 */
export const recordDepreciation = asyncHandler(async (req, res) => {
  const { business, date, memo } = req.body;
  const paisa = amountPaisa(req.body.amount);
  await ensureChart(business);

  await respondPosted(res, {
    business,
    date,
    memo: memo || 'Depreciation',
    source: { kind: JOURNAL_SOURCES.DEPRECIATION },
    lines: [
      { account: (await accountByCode(business, CODES.DEPRECIATION))._id, debitPaisa: paisa },
      {
        account: (await accountByCode(business, CODES.ACCUMULATED_DEPRECIATION))._id,
        creditPaisa: paisa
      }
    ],
    userId: req.user.id
  });
});

/**
 * @desc   Year-end (period) close. Sweeps every income and expense account into
 *         Retained Earnings, zeroing them — so the period's profit accumulates
 *         in equity where partner distributions draw from, and the next period
 *         starts a fresh P&L. Balances by construction; returns the net profit
 *         it moved. Run it before distributing profit.
 * @route  POST /api/v1/finance/close  (accounting:create — scoped)
 */
export const closePeriod = asyncHandler(async (req, res, next) => {
  const { business, date, memo } = req.body;
  await ensureChart(business);

  const { rows } = await trialBalance(business, {});

  const lines = [];
  let profitPaisa = 0;
  for (const row of rows) {
    const isPl = row.type === ACCOUNT_TYPES.INCOME || row.type === ACCOUNT_TYPES.EXPENSE;
    if (!isPl || row.netPaisa === 0) continue;
    // Zero the account by posting the opposite of its net balance.
    if (row.netPaisa > 0) lines.push({ account: row.account, creditPaisa: row.netPaisa });
    else lines.push({ account: row.account, debitPaisa: -row.netPaisa });
    // Income carries a credit balance (netPaisa < 0), expense a debit (> 0), so
    // net profit = −Σ(netPaisa) across the two.
    profitPaisa -= row.netPaisa;
  }

  if (lines.length === 0) {
    return next(new ErrorResponse('Nothing to close — no income or expense in the period', 400));
  }

  const retained = (await accountByCode(business, CODES.RETAINED_EARNINGS))._id;
  if (profitPaisa > 0) lines.push({ account: retained, creditPaisa: profitPaisa });
  else if (profitPaisa < 0) lines.push({ account: retained, debitPaisa: -profitPaisa });

  const entry = await postEntry({
    business,
    date,
    memo: memo || 'Year-end close',
    source: { kind: JOURNAL_SOURCES.CLOSING },
    lines,
    userId: req.user.id
  });

  res.status(201).json({
    success: true,
    data: { netProfit: fromPaisa(profitPaisa), entry: entry._id }
  });
});

/**
 * @desc   The chart of accounts for a business (seeded on first read)
 * @route  GET /api/v1/finance/accounts?business=  (accounts:read — scoped)
 */
export const getAccounts = asyncHandler(async (req, res, next) => {
  const { business } = req.query;
  if (!business) return next(new ErrorResponse('Select a business', 400));
  if (!inScope(req, business))
    return next(new ErrorResponse('You are not assigned to that business', 403));

  await ensureChart(business);
  const accounts = await Account.find({ business }).sort({ code: 1 });
  res.status(200).json({ success: true, count: accounts.length, data: accounts });
});

/**
 * @desc   Trial balance — every account's net; must sum to zero (integrity check)
 * @route  GET /api/v1/finance/trial-balance?business=&from=&to=  (reports:read — scoped)
 */
export const getTrialBalance = asyncHandler(async (req, res, next) => {
  const { business, from, to } = req.query;
  if (!business) return next(new ErrorResponse('Select a business', 400));
  if (!inScope(req, business))
    return next(new ErrorResponse('You are not assigned to that business', 403));

  const result = await trialBalance(business, {
    from: from ? parseBusinessDate(from) : undefined,
    to: to ? parseBusinessDate(to, 'end') : undefined
  });
  res.status(200).json({ success: true, data: result });
});

/** Guard shared by the report endpoints: require an in-scope business. */
const requireBusiness = (req, next) => {
  const { business } = req.query;
  if (!business) {
    next(new ErrorResponse('Select a business', 400));
    return null;
  }
  if (!inScope(req, business)) {
    next(new ErrorResponse('You are not assigned to that business', 403));
    return null;
  }
  return business;
};

/**
 * @desc   Profit & Loss for a period
 * @route  GET /api/v1/finance/reports/pnl?business=&from=&to=  (reports:read)
 */
export const getProfitAndLoss = asyncHandler(async (req, res, next) => {
  const business = requireBusiness(req, next);
  if (!business) return;
  res.status(200).json({ success: true, data: await profitAndLoss(business, req.query) });
});

/**
 * @desc   Where the money is: stock, material, cash, what is owed — with the opening part said apart
 * @route  GET /api/v1/finance/reports/holdings?business=  (reports:read; values need costs:read, money journal:read)
 */
export const getHoldings = asyncHandler(async (req, res, next) => {
  const { business } = req.query;
  if (!inScope(req, business)) return next(new ErrorResponse('Business not found', 404));
  const data = await holdings(business, {
    mayCost: userCan(req.user, 'costs', 'read'),
    mayMoney: userCan(req.user, 'journal', 'read'),
    user: req.user
  });
  res.status(200).json({ success: true, data });
});

/**
 * @desc   The kinds of entry this business has, most first — the Books type filter
 * @route  GET /api/v1/finance/journal/kinds?business=  (journal:read)
 */
export const getJournalKinds = asyncHandler(async (req, res, next) => {
  const { business } = req.query;
  if (!inScope(req, business)) return next(new ErrorResponse('Business not found', 404));
  const rows = await JournalEntry.aggregate([
    { $match: { business: new mongoose.Types.ObjectId(String(business)) } },
    {
      $group: {
        _id: { $ifNull: ['$source.kind', JOURNAL_SOURCES.MANUAL] },
        count: { $sum: 1 }
      }
    },
    { $sort: { count: -1, _id: 1 } }
  ]);
  res.status(200).json({ success: true, data: rows.map(r => ({ kind: r._id, count: r.count })) });
});

/**
 * @desc   What the owners took for home and personal use, month by month — beside each month's profit and
 *         what was left in the business. Not a business cost, so it never lowers profit. Partner names
 *         show only to people who may read partners; everyone else sees one "Owner" row.
 * @route  GET /api/v1/finance/reports/owner-draws?business=&from=&to=  (reports:read)
 */
export const getOwnerDraws = asyncHandler(async (req, res, next) => {
  const business = requireBusiness(req, next);
  if (!business) return;
  const data = await ownerDrawsByMonth(business, {
    from: req.query.from,
    to: req.query.to,
    showPartners: userCan(req.user, 'partners', 'read')
  });
  res.status(200).json({ success: true, count: data.length, data });
});

/**
 * @desc   Balance sheet as of a date
 * @route  GET /api/v1/finance/reports/balance-sheet?business=&asOf=  (reports:read)
 */
export const getBalanceSheet = asyncHandler(async (req, res, next) => {
  const business = requireBusiness(req, next);
  if (!business) return;
  res
    .status(200)
    .json({ success: true, data: await balanceSheet(business, { asOf: req.query.asOf }) });
});

/**
 * @desc   Profit per product (delivered orders)
 * @route  GET /api/v1/finance/reports/product-profit?business=&from=&to=  (reports:read)
 */
export const getProductProfit = asyncHandler(async (req, res, next) => {
  const business = requireBusiness(req, next);
  if (!business) return;
  res.status(200).json({ success: true, data: await productProfitability(business, req.query) });
});

/**
 * @desc   Sales per brand (delivered orders). Cost and profit only for someone who may "See costs" — the sales
 *         themselves are for anyone with reports access. An unassigned business is a 404 (it does not exist for you).
 * @route  GET /api/v1/finance/reports/brand-sales?business=&from=&to=  (reports:read)
 */
export const getBrandSales = asyncHandler(async (req, res, next) => {
  const { business } = req.query;
  if (!business) return next(new ErrorResponse('Select a business', 400));
  if (!inScope(req, business)) return next(new ErrorResponse('Business not found', 404));
  const rows = await brandSales(business, req.query);
  const mayCost = userCan(req.user, 'costs', 'read');
  const data = mayCost ? rows : rows.map(({ cost: _cost, profit: _profit, ...sales }) => sales);
  res.status(200).json({ success: true, data });
});

/**
 * @desc   Receivables & payables by party
 * @route  GET /api/v1/finance/reports/parties?business=  (reports:read)
 */
export const getPartyReport = asyncHandler(async (req, res, next) => {
  const business = requireBusiness(req, next);
  if (!business) return;
  res.status(200).json({ success: true, data: await partyLedgerReport(business) });
});

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_REPORT_DAYS = 366;
const PERFORMANCE_GROUPINGS = ['courier', 'city', 'courier-city'];

/**
 * @desc   How each courier (and city) performed — parcels sent, delivered,
 *         returned, refunded, how fast, and first-time delivery. By dispatch date.
 * @route  GET /api/v1/finance/reports/courier-performance?business=&from=&to=&by=  (reports:read)
 */
export const getCourierPerformance = asyncHandler(async (req, res, next) => {
  const business = requireBusiness(req, next);
  if (!business) return;

  const { from, to, by = 'courier' } = req.query;
  if (!DAY_PATTERN.test(from || '') || !DAY_PATTERN.test(to || '')) {
    return next(new ErrorResponse('Choose the dates to report on', 400));
  }
  if (!PERFORMANCE_GROUPINGS.includes(by)) {
    return next(new ErrorResponse('Group by courier, city or courier-city', 400));
  }
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000;
  if (Number.isNaN(days) || days < 0) {
    return next(new ErrorResponse('The end date can not be before the start date', 400));
  }
  if (days >= MAX_REPORT_DAYS) {
    return next(new ErrorResponse('Choose a range of a year or less', 400));
  }

  res.status(200).json({
    success: true,
    data: await courierPerformance(business, { from, to, by })
  });
});

/**
 * @desc   Courier reconciliation — COD still with each courier
 * @route  GET /api/v1/finance/reports/courier?business=  (reports:read)
 */
export const getCourierRecon = asyncHandler(async (req, res, next) => {
  const business = requireBusiness(req, next);
  if (!business) return;
  await ensureChart(business);
  res.status(200).json({ success: true, data: await courierReconciliation(business) });
});

/**
 * @desc   The date the books are locked through (or null)
 * @route  GET /api/v1/finance/period-lock?business=  (journal:read)
 */
export const getPeriodLock = asyncHandler(async (req, res, next) => {
  const business = requireBusiness(req, next);
  if (!business) return;
  res.status(200).json({ success: true, data: { periodEnd: await latestLock(business) } });
});

/**
 * @desc   Lock the books through a date — freezes those entries
 * @route  POST /api/v1/finance/period-lock  (accounting:create)
 */
export const lockPeriod = asyncHandler(async (req, res, next) => {
  const { business, periodEnd } = req.body;
  if (!business) return next(new ErrorResponse('Select a business', 400));
  if (!periodEnd) return next(new ErrorResponse('Choose a date to lock through', 400));

  // A lock runs through the END of a Pakistan day, whichever instant was sent.
  const through = endOfPakistanDay(pakistanDay(parseBusinessDate(periodEnd, 'end')));
  const current = await latestLock(business);
  if (current && through <= current) {
    return next(
      new ErrorResponse(`The books are already locked through ${pakistanDay(current)}`, 400)
    );
  }
  const lock = await PeriodLock.create({ business, periodEnd: through, lockedBy: req.user.id });
  res.status(201).json({ success: true, data: { periodEnd: lock.periodEnd } });
});

/**
 * @desc   Unlock — remove the most recent lock
 * @route  DELETE /api/v1/finance/period-lock?business=  (accounting:delete)
 */
export const unlockPeriod = asyncHandler(async (req, res, next) => {
  const business = requireBusiness(req, next);
  if (!business) return;

  const lock = await PeriodLock.findOne({ business }).sort({ periodEnd: -1 });
  if (lock) await lock.deleteOne();
  res.status(200).json({ success: true, data: { periodEnd: await latestLock(business) } });
});

/**
 * @desc   The journal — every posted entry, newest first, with its lines
 *         resolved to account and party names. Each row is flagged `isReversal`
 *         (it undoes another) and `reversed` (it has already been undone), so
 *         the UI can show status and offer Reverse only where it's valid.
 * @route  GET /api/v1/finance/journal?business=&page=&limit=  (journal:read — scoped)
 */
export const getJournal = asyncHandler(async (req, res, next) => {
  const business = requireBusiness(req, next);
  if (!business) return;

  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = pageLimit(req.query.limit);

  const filter = { business };

  // Filter by entry type (source.kind) — "Sales" = order, plus expense, payment,
  // capital, salary, consignment, batch, opening, manual.
  if (req.query.kind) filter['source.kind'] = String(req.query.kind);

  // Search over the memo OR the name of any party tagged on the entry, so you can
  // find "Bilal" whether he's named in the memo or only on a line.
  if (req.query.search) {
    const escaped = String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(escaped, 'i');
    const parties = await Party.find({ business, name: rx }).select('_id').lean();
    filter.$or = [{ memo: rx }];
    if (parties.length) filter.$or.push({ 'lines.party': { $in: parties.map(p => p._id) } });
  }

  const total = await JournalEntry.countDocuments(filter);

  // Debit/credit totals for the current filter — the summary bar on top.
  // `aggregate` does NOT auto-cast like `find`, so the business string must be
  // an ObjectId here or the $match silently matches nothing (summary reads 0/0).
  const aggMatch = { ...filter, business: new mongoose.Types.ObjectId(String(business)) };
  const [totals] = await JournalEntry.aggregate([
    { $match: aggMatch },
    { $unwind: '$lines' },
    {
      $group: {
        _id: null,
        debitPaisa: { $sum: '$lines.debitPaisa' },
        creditPaisa: { $sum: '$lines.creditPaisa' }
      }
    }
  ]);
  const summary = {
    debitPaisa: totals?.debitPaisa || 0,
    creditPaisa: totals?.creditPaisa || 0,
    count: total
  };

  const entries = await JournalEntry.find(filter)
    .sort('-date -createdAt -_id')
    .skip((page - 1) * limit)
    .limit(limit)
    .populate('lines.account', 'name code type')
    .populate('lines.party', 'name')
    .lean();

  // Which of these have already been reversed? One extra query, not N.
  const reversals = await JournalEntry.find({ reversalOf: { $in: entries.map(e => e._id) } })
    .select('reversalOf')
    .lean();
  const reversed = new Set(reversals.map(r => String(r.reversalOf)));

  const data = entries.map(e => {
    const isReversal = Boolean(e.reversalOf);
    const isReversed = reversed.has(String(e._id));
    const canReverse = canReverseInBooks(e.source?.kind) && !isReversal && !isReversed;
    return {
      ...e,
      isReversal,
      reversed: isReversed,
      // Books reverses only what no record owns; the rest says where to undo it. A reversal row, or one already
      // reversed, needs no hint.
      canReverse,
      reverseHint:
        !isReversal && !isReversed && !canReverseInBooks(e.source?.kind)
          ? reverseMessage(e.source?.kind, e)
          : null
    };
  });

  res.status(200).json({
    success: true,
    count: data.length,
    total,
    summary,
    pagination: page * limit < total ? { next: { page: page + 1, limit } } : {},
    data
  });
});

/**
 * @desc   Reverse a posted entry — the audit-safe way to "undo" one. Posts a
 *         mirror entry dated today rather than editing history, so a locked
 *         period's numbers never change after the fact.
 * @route  POST /api/v1/finance/journal/:id/reverse  (journal:update — scoped)
 */
export const reverseJournalEntry = asyncHandler(async (req, res, next) => {
  const entry = req.resource; // loadScoped(JournalEntry) — 404s if out of scope

  if (entry.reversalOf) {
    return next(new ErrorResponse('A reversal entry can not itself be reversed', 400));
  }
  if (await JournalEntry.exists({ reversalOf: entry._id })) {
    return next(new ErrorResponse('This entry has already been reversed', 400));
  }

  // An order's advance or refund is undone on the order, so the order and its
  // refund-due stay in step with the books.
  if (
    entry.source?.kind === JOURNAL_SOURCES.CUSTOM_COST ||
    entry.source?.kind === JOURNAL_SOURCES.ORDER_ADVANCE ||
    entry.source?.kind === JOURNAL_SOURCES.ORDER_REFUND
  ) {
    return next(new ErrorResponse('Remove this payment from its order instead', 400));
  }
  // Material stock moves with its entries — undone on the material, not here.
  if (entry.source?.kind === JOURNAL_SOURCES.MATERIAL) {
    return next(new ErrorResponse('Undo this on the material instead', 400));
  }

  // Anything else that belongs to a record (a goods receipt, an order's sale, a batch, a reseller handover…) is undone on that
  // record — here it would leave the stock and the books out of step.
  if (!canReverseInBooks(entry.source?.kind)) {
    return next(new ErrorResponse(reverseMessage(entry.source?.kind, entry), 400));
  }

  // An asset's sale is undone on the asset; a sold asset's purchase can not be reversed under it.
  const guarded = await assetEntryGuard(entry);
  if (guarded.refuse) return next(new ErrorResponse(guarded.refuse, 400));

  // An invoice's own entry can not be reversed while money recorded for it stands: its parcels would reopen while the
  // money stays counted. Reverse that money first.
  if (entry.source?.kind === JOURNAL_SOURCES.COURIER_INVOICE) {
    const inv = await CourierInvoice.findOne({ entry: entry._id }).select('moneyEntries').lean();
    if (inv?.moneyEntries?.length) {
      return next(new ErrorResponse('Reverse the money recorded for this invoice first.', 400));
    }
  }

  const reversal = await reverseEntry(entry._id, {
    userId: req.user.id,
    memo: req.body.memo
  });
  if (guarded.asset) await markPurchaseReversed(guarded.asset, req.user.id);
  // Undoing a courier invoice reopens its CODs and the charges it billed.
  if (entry.source?.kind === JOURNAL_SOURCES.COURIER_INVOICE) {
    await undoCourierInvoice(entry._id);
  }
  // Undoing money recorded for an invoice takes it off the invoice; the parcels stay paid, as the invoice said.
  if (entry.source?.kind === JOURNAL_SOURCES.COURIER_INVOICE_MONEY) {
    await undoCourierInvoiceMoney(entry._id);
  }
  // Undoing a PostEx receipt's entry puts its parcels back as they were, waiting for the receipt again.
  if (entry.source?.kind === JOURNAL_SOURCES.COURIER_RECEIPT) {
    await undoCourierReceipt(entry._id);
    await undoTcsStatement(entry._id);
  }
  // Undoing a payment recorded from TCS's own figures puts its parcels back; they are asked about again.
  if (entry.source?.kind === JOURNAL_SOURCES.COURIER_PAYMENT) {
    await undoTcsPayment(entry._id);
  }
  res.status(201).json({ success: true, data: reversal });
});

/** An optional ISO date query param → Date, or a 400 if it doesn't parse. */
const parseDateParam = (value, name, edge = 'start') => {
  if (!value) return undefined;
  const date = parseBusinessDate(value, edge);
  if (Number.isNaN(date.getTime())) throw new ErrorResponse(`Invalid ${name} date`, 400);
  return date;
};

/**
 * The wallet named in the query, if it is one of this business's courier wallets — or an error to hand on. The query
 * itself is already checked (validateQuery); what is left is whether THIS caller may see THIS wallet.
 */
const courierWalletOf = async (req, next) => {
  const { business, account } = req.query;
  if (!inScope(req, business)) return next(new ErrorResponse('Business not found', 404));
  const wallet = mongoose.isValidObjectId(account)
    ? await Account.findOne({ _id: account, business, heldByCourier: true })
    : null;
  if (!wallet) return next(new ErrorResponse('That is not a courier wallet', 404));
  return wallet;
};

/**
 * @desc   Where the courier's wallet stands — what is in it, what the courier still owes, what will be taken — and
 *         how many parcels each tab holds. The parcels themselves come a page at a time (getCourierWalletParcels).
 * @route  GET /api/v1/finance/courier-wallet?business=&account=<wallet id>   (journal:read — scoped)
 */
export const getCourierWallet = asyncHandler(async (req, res, next) => {
  const wallet = await courierWalletOf(req, next);
  if (!wallet) return;

  const out = await courierWalletSummary(req.query.business, wallet);
  const courier = await Party.findById(wallet.courier)
    .select('name courierService integration.provider')
    .lean();
  res.status(200).json({
    success: true,
    data: {
      wallet: { _id: wallet._id, name: wallet.name, courier: wallet.courier },
      // Whose paper this wallet takes (PostEx's receipt or TCS's statement), so the page names its button right.
      provider: courier ? courierServiceOf(courier) : null,
      inWallet: fromPaisa(out.walletPaisa),
      owed: fromPaisa(out.owedPaisa),
      charges: fromPaisa(out.pendingChargesPaisa),
      // Charges the courier has not billed yet — "about", from its own figure or this courier's usual one.
      expectedCharges: fromPaisa(out.expectedChargesPaisa),
      expectedChargesCount: out.expectedChargesCount,
      expectedUnknownCount: out.expectedUnknownCount,
      willGet: fromPaisa(out.willGetPaisa),
      willGetIsAbout: out.willGetIsAbout,
      returning: { count: out.returning.count, about: fromPaisa(out.returning.aboutPaisa) },
      feeUnknown: out.feeUnknown,
      feeUnknownAmount: fromPaisa(out.feeUnknownPaisa),
      khata: {
        owes: fromPaisa(out.khata.khataPaisa),
        parcels: fromPaisa(out.khata.parcelsPaisa),
        notOnParcels: fromPaisa(out.khata.notOnParcelsPaisa)
      },
      awaitingReceipt: out.awaitingReceipt,
      counts: out.counts
    }
  });
});

/**
 * @desc   A page of the courier's parcels, newest first: tracking number, order, and what it paid (+) or charged (−).
 * @route  GET /api/v1/finance/courier-wallet/parcels?business=&account=&tab=all|paid|upcoming|charges&search=&page=&limit=
 *         (journal:read — scoped)
 */
export const getCourierWalletParcels = asyncHandler(async (req, res, next) => {
  const wallet = await courierWalletOf(req, next);
  if (!wallet) return;

  // tab, page and limit are already checked, defaulted and capped by validateQuery.
  const { tab, search, page = 1, limit = PAGE_SIZE } = req.query;
  const { total, rows } = await courierWalletParcels(req.query.business, wallet, {
    tab,
    search,
    page,
    limit
  });
  res.status(200).json({
    success: true,
    count: rows.length,
    total,
    pagination: page * limit < total ? { next: { page: page + 1, limit } } : {},
    data: rows.map(({ codPaisa, amountPaisa, ...r }) => ({
      ...r,
      cod: fromPaisa(codPaisa),
      amount: amountPaisa == null ? null : fromPaisa(amountPaisa)
    }))
  });
});

/**
 * @desc   Cash book: opening balance, every movement in and out, closing balance
 *         of one money account (or a partner's running account) for a date
 *         range — the ledger read as a rokar.
 * @route  GET /api/v1/finance/cashbook?business=&account=<id>|partner:<id>|cash|bank&from=&to=
 *         (journal:read — scoped)
 */
/**
 * The money account a cash book request names, once the business is checked to be the caller's. 'cash' / 'bank'
 * still name the original two; anything else is a money account id or a partner, checked like any other money
 * reference. Reading the courier's wallet is fine — only spending from it is refused (resolveMoney, everywhere else).
 */
const cashbookAccount = async (req, business, account) => {
  const legacy = account === 'cash' || account === 'bank' || !account;
  return resolveMoney(business, legacy ? { method: account || 'cash' } : { account }, req.user, {
    allowCourierHeld: true
  });
};

export const getCashbook = asyncHandler(async (req, res, next) => {
  const { business, account } = req.query;
  if (!business) return next(new ErrorResponse('Select a business', 400));
  // Out of scope reads as not found, never forbidden (CLAUDE.md §6).
  if (!inScope(req, business)) return next(new ErrorResponse('Business not found', 404));

  const money = await cashbookAccount(req, business, account);

  const book = await cashbook(business, {
    accountId: money.account,
    from: parseDateParam(req.query.from, 'from'),
    to: parseDateParam(req.query.to, 'to', 'end')
  });
  res.status(200).json({
    success: true,
    data: {
      ...book,
      opening: fromPaisa(book.openingPaisa),
      in: fromPaisa(book.inPaisa),
      out: fromPaisa(book.outPaisa),
      closing: fromPaisa(book.closingPaisa),
      rows: book.rows.map(r => ({
        ...r,
        in: fromPaisa(r.inPaisa),
        out: fromPaisa(r.outPaisa),
        balance: fromPaisa(r.balancePaisa)
      }))
    }
  });
});

/**
 * @desc   One page of a money account's cash book, newest first, each row with what the account held just after
 *         it — what the Khata-style cash book scrolls through. Optional date range; `summary` has the balance now
 *         and, for a range, what came in, went out, and the balance at its start and end.
 * @route  GET /api/v1/finance/cashbook/entries?business=&account=&from=&to=&page=&limit=  (journal:read — scoped)
 */
export const getCashbookEntries = asyncHandler(async (req, res, next) => {
  const { business, account, page, limit } = req.query;
  if (!inScope(req, business)) return next(new ErrorResponse('Business not found', 404));

  const money = await cashbookAccount(req, business, account);
  const out = await cashbookPage(business, {
    accountId: money.account,
    from: parseDateParam(req.query.from, 'from'),
    to: parseDateParam(req.query.to, 'to', 'end'),
    page,
    limit
  });

  const next_ = page * limit < out.total ? { page: page + 1, limit } : undefined;
  const prev = page > 1 ? { page: page - 1, limit } : undefined;
  res.status(200).json({
    success: true,
    count: out.rows.length,
    total: out.total,
    pagination: { ...(next_ ? { next: next_ } : {}), ...(prev ? { prev } : {}) },
    summary: Object.fromEntries(
      Object.entries(out.summary).flatMap(([k, v]) => {
        const base = k.replace(/Paisa$/, '');
        return [
          [k, v],
          [base, v === null ? null : fromPaisa(v)]
        ];
      })
    ),
    data: out.rows.map(r => ({
      ...r,
      in: fromPaisa(r.inPaisa),
      out: fromPaisa(r.outPaisa),
      balanceAfter: fromPaisa(r.balanceAfterPaisa)
    }))
  });
});

/**
 * @desc   The home screen's numbers: cash in hand, bank, to get, to give.
 * @route  GET /api/v1/finance/summary?business=  (journal:read — scoped)
 */
export const getMoneySummary = asyncHandler(async (req, res, next) => {
  const { business } = req.query;
  if (!business) return next(new ErrorResponse('Select a business', 400));
  if (!inScope(req, business)) return next(new ErrorResponse('Business not found', 404));

  const s = await moneySummary(business, req.user);
  res.status(200).json({
    success: true,
    data: {
      ...s,
      cash: fromPaisa(s.cashPaisa),
      bank: fromPaisa(s.bankPaisa),
      wallet: fromPaisa(s.walletPaisa),
      courierHeld: fromPaisa(s.courierHeldPaisa),
      receivable: fromPaisa(s.receivablePaisa),
      payable: fromPaisa(s.payablePaisa),
      partnersHolding: fromPaisa(s.partnersHoldingPaisa),
      owedToPartners: fromPaisa(s.owedToPartnersPaisa)
    }
  });
});

/** The courier (a party) named in the query, if it belongs to the business — or an error to hand on. */
const courierOf = async (req, next) => {
  const { business, courier } = req.query;
  if (!inScope(req, business)) return next(new ErrorResponse('Business not found', 404));
  const party = await Party.findOne({ _id: courier, business, type: PARTY_TYPES.COURIER });
  if (!party) return next(new ErrorResponse('That is not a courier of this business', 404));
  return party;
};

/**
 * The PDF in the request body, read and checked — or an error saying what is wrong with it. A TCS statement or a PostEx
 * receipt is told apart by its own title, and one that does not belong to this courier is refused.
 */
const fileOf = async (req, courier, next) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) {
    return next(new ErrorResponse('Send the statement or receipt as a PDF file', 400));
  }
  let items;
  try {
    items = await pdfTextItems(req.body);
  } catch {
    return next(new ErrorResponse('This file could not be read as a PDF', 400));
  }
  const isTcs = isTcsStatement(items);
  const forCourier = courierServiceOf(courier);
  if (forCourier === 'other') {
    return next(
      new ErrorResponse(
        "Receipts and statements are only read for PostEx and TCS. Record this courier's money with a courier invoice.",
        400
      )
    );
  }
  if (isTcs && forCourier === 'postex') {
    return next(new ErrorResponse("This is a TCS statement — open TCS's wallet to add it.", 400));
  }
  if (!isTcs && forCourier === 'tcs') {
    return next(
      new ErrorResponse("This is a PostEx receipt — open PostEx's wallet to add it.", 400)
    );
  }
  if (isTcs) {
    const { statement, problems } = parseTcsStatement(items);
    return statement ? { kind: 'tcs', statement } : next(new ErrorResponse(problems, 400));
  }
  const { receipt, problems } = parsePostexReceipt(items);
  return receipt ? { kind: 'postex', receipt } : next(new ErrorResponse(problems, 400));
};

/**
 * @desc   Read a PostEx receipt or a TCS statement (PDF body) and say what adding it would do — nothing is posted or changed.
 * @route  POST /api/v1/finance/courier-receipts/preview?business=&courier=   (journal:create — scoped)
 */
export const previewCourierReceipt = asyncHandler(async (req, res, next) => {
  const courier = await courierOf(req, next);
  if (!courier) return;
  const file = await fileOf(req, courier, next);
  if (!file) return;
  if (file.kind === 'tcs') {
    const plan = await previewTcsStatement({
      business: req.query.business,
      courier,
      statement: file.statement,
      taxChoice: req.query.taxChoice,
      statementCharges: req.query.statementCharges,
      statementChargesAs: req.query.statementChargesAs
    });
    return res.status(200).json({ success: true, data: presentTcsPlan(plan, file.statement) });
  }
  const { receipt } = file;
  const plan = await previewReceipt({
    business: req.query.business,
    courier,
    receipt,
    choices: req.query.misc
  });
  res.status(200).json({ success: true, data: presentPlan(plan, receipt) });
});

/**
 * @desc   Add a PostEx receipt or a TCS statement (PDF body) to the courier's wallet, parcel by parcel, with the courier's own figures.
 * @route  POST /api/v1/finance/courier-receipts?business=&courier=   (journal:create — scoped)
 */
export const addCourierReceipt = asyncHandler(async (req, res, next) => {
  const courier = await courierOf(req, next);
  if (!courier) return;
  const file = await fileOf(req, courier, next);
  if (!file) return;
  if (file.kind === 'tcs') {
    const plan = await importTcsStatement({
      business: req.query.business,
      courier,
      statement: file.statement,
      taxChoice: req.query.taxChoice,
      statementCharges: req.query.statementCharges,
      statementChargesAs: req.query.statementChargesAs,
      userId: req.user.id
    });
    // Everything on the statement was already recorded by a courier invoice: nothing was added, which is not an error.
    const nothingAdded =
      !plan.entry && plan.summary.elsewhereCount > 0 && plan.summary.willAddCount === 0;
    return res
      .status(nothingAdded ? 200 : 201)
      .json({ success: true, data: presentTcsPlan(plan, file.statement, plan.entry) });
  }
  const { receipt } = file;
  const plan = await importReceipt({
    business: req.query.business,
    courier,
    receipt,
    userId: req.user.id,
    choices: req.query.misc
  });
  // Everything on the receipt was already recorded by a courier invoice: nothing was added, which is not an error.
  const nothingAdded =
    !plan.entry && plan.summary.elsewhereCount > 0 && plan.summary.willAddCount === 0;
  res
    .status(nothingAdded ? 200 : 201)
    .json({ success: true, data: presentPlan(plan, receipt, plan.entry) });
});

/**
 * @desc   The receipts already added for a courier, newest first.
 * @route  GET /api/v1/finance/courier-receipts?business=&courier=   (journal:read — scoped)
 */
export const getCourierReceipts = asyncHandler(async (req, res, next) => {
  const courier = await courierOf(req, next);
  if (!courier) return;
  const data = (await listReceipts({ business: req.query.business, courier: courier._id })).map(
    d => ({ ...d, net: fromPaisa(d.totals.netPaisa), totals: undefined })
  );
  res.status(200).json({ success: true, count: data.length, data });
});

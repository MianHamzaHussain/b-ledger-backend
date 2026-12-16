import express from 'express';
import { protect } from '../middlewares/auth.js';
import {
  can,
  loadScoped,
  restrictBusinessToScope,
  requirePermission
} from '../middlewares/permissions.js';
import { validate, validateQuery } from '../middlewares/validate.js';
import { logAccess } from '../middlewares/logAccess.js';
import {
  capitalSchema,
  expenseSchema,
  paymentSchema,
  salarySchema,
  manualSchema,
  assetSchema,
  assetSellSchema,
  assetsQuerySchema,
  loanSchema,
  depreciationSchema,
  closeSchema,
  moneyAccountCreateSchema,
  moneyAccountUpdateSchema,
  transferSchema,
  cashbookQuerySchema,
  businessOnlyQuerySchema,
  cashbookEntriesQuerySchema,
  courierWalletQuerySchema,
  courierWalletParcelsQuerySchema,
  courierReceiptQuerySchema
} from '../schemas/finance.js';
import JournalEntry from '../models/JournalEntry.js';
import Account from '../models/Account.js';
import FixedAsset from '../models/FixedAsset.js';
import {
  getAssets,
  getAsset,
  sellFixedAsset,
  undoFixedAssetSale
} from '../controllers/fixedAssetController.js';
import {
  getMoneyAccounts,
  lookupMoneyAccounts,
  addMoneyAccount,
  updateMoneyAccount,
  recordTransfer
} from '../controllers/moneyAccountController.js';
import {
  recordCapital,
  recordExpense,
  recordPayment,
  recordSalary,
  recordManual,
  recordAsset,
  recordLoan,
  recordDepreciation,
  closePeriod,
  getAccounts,
  getTrialBalance,
  getJournal,
  getJournalKinds,
  getHoldings,
  reverseJournalEntry,
  getProfitAndLoss,
  getOwnerDraws,
  getBalanceSheet,
  getProductProfit,
  getBrandSales,
  getPartyReport,
  getCourierRecon,
  getCourierPerformance,
  getPeriodLock,
  lockPeriod,
  unlockPeriod,
  getCashbook,
  getCashbookEntries,
  getCourierWallet,
  getCourierWalletParcels,
  getCourierReceipts,
  previewCourierReceipt,
  addCourierReceipt,
  getMoneySummary
} from '../controllers/financeController.js';

const router = express.Router();

router.use(protect);

/**
 * @swagger
 * tags:
 *   - name: Finance
 *     description: Double-entry bookkeeping — capital, expenses, payments, salary, ledger
 */

/**
 * @swagger
 * /finance/capital:
 *   post:
 *     summary: Record owner investment or drawings
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [business, amount, direction]
 *             properties:
 *               business:  { type: string }
 *               amount:    { type: number, description: "Rupees" }
 *               direction: { type: string, enum: [invest, drawings] }
 *               method:    { type: string, enum: [cash, bank] }
 *               date:      { type: string, format: date }
 *               memo:      { type: string }
 *           example:
 *             business: "66a1f2c3b4d5e6f708091001"
 *             amount: 200000
 *             direction: invest
 *             method: cash
 *     responses:
 *       201:
 *         description: Journal entry posted (Dr Cash / Cr Owner's Capital)
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data:
 *                 _id: "66b1f2c3b4d5e6f708091020"
 *                 business: "66a1f2c3b4d5e6f708091001"
 *                 date: "2026-08-06T10:00:00.000Z"
 *                 memo: Owner investment
 *                 source: { kind: capital }
 *                 lines:
 *                   - { account: "66a0000000000000000001000", debitPaisa: 20000000 }
 *                   - { account: "66a0000000000000000003000", creditPaisa: 20000000 }
 *       400: { description: Amount must be greater than zero, or the business has partners (record it against the partner instead) }
 *       403: { description: Not assigned to that business }
 */
router.post(
  '/capital',
  can('journal', 'create'),
  restrictBusinessToScope(),
  validate(capitalSchema),
  recordCapital
);

/**
 * @swagger
 * /finance/expenses:
 *   post:
 *     summary: Record an expense (paid, or on credit to a supplier)
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [business, amount]
 *             properties:
 *               business: { type: string }
 *               amount:   { type: number }
 *               category: { type: string, description: "Expense account code (e.g. 5100). Defaults to Miscellaneous." }
 *               party:    { type: string, description: "Supplier — required when onCredit" }
 *               product:  { type: string }
 *               onCredit: { type: boolean }
 *               method:   { type: string, enum: [cash, bank] }
 *           example:
 *             business: "66a1f2c3b4d5e6f708091001"
 *             amount: 5000
 *             category: "5100"
 *             onCredit: true
 *             party: "66a1f2c3b4d5e6f708091012"
 *     responses:
 *       201:
 *         description: Entry posted (Dr Expense / Cr Cash or Accounts Payable)
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data:
 *                 _id: "66b1f2c3b4d5e6f708091021"
 *                 business: "66a1f2c3b4d5e6f708091001"
 *                 memo: Raw Material
 *                 source: { kind: expense }
 *                 lines:
 *                   - { account: "66a0000000000000000005100", debitPaisa: 500000 }
 *                   - { account: "66a0000000000000000002000", party: "66a1f2c3b4d5e6f708091012", creditPaisa: 500000 }
 *       400: { description: Not an expense account, or supplier missing on credit }
 */
router.post(
  '/expenses',
  can('journal', 'create'),
  restrictBusinessToScope(),
  validate(expenseSchema),
  recordExpense
);

/**
 * @swagger
 * /finance/payments:
 *   post:
 *     summary: Pay a supplier down, or collect from a reseller
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [business, party, amount, direction]
 *             properties:
 *               business:  { type: string }
 *               party:     { type: string }
 *               amount:    { type: number }
 *               direction: { type: string, enum: [pay, receive] }
 *               method:    { type: string, enum: [cash, bank] }
 *           example:
 *             business: "66a1f2c3b4d5e6f708091001"
 *             party: "66a1f2c3b4d5e6f708091012"
 *             amount: 16000
 *             direction: pay
 *             method: cash
 *     responses:
 *       201:
 *         description: Entry posted. `pay` → Dr Payable / Cr Cash; `receive` → Dr Cash / Cr Receivable
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data:
 *                 _id: "66b1f2c3b4d5e6f708091022"
 *                 source: { kind: payment }
 *                 lines:
 *                   - { account: "66a0000000000000000002000", party: "66a1f2c3b4d5e6f708091012", debitPaisa: 1600000 }
 *                   - { account: "66a0000000000000000001000", creditPaisa: 1600000 }
 *       400: { description: Party missing }
 */
router.post(
  '/payments',
  can('journal', 'create'),
  restrictBusinessToScope(),
  validate(paymentSchema),
  recordPayment
);

/**
 * @swagger
 * /finance/salary:
 *   post:
 *     summary: Record salary (paid, or accrued as owed)
 *     description: >
 *       Paying an employee first clears what they are already owed from an
 *       earlier accrual; only the amount above that is booked as new salary
 *       expense. Without an employee, a payment is a plain Dr Salaries / Cr Cash.
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [business, amount]
 *             properties:
 *               business: { type: string }
 *               amount:   { type: number, description: Rupees }
 *               party:    { type: string, description: "Employee — required when onCredit (accrue); when paying, their owed salary is cleared first" }
 *               onCredit: { type: boolean, description: "true = accrue (Cr Salaries Payable); false = paid (Cr Cash/Bank)" }
 *               method:   { type: string, enum: [cash, bank] }
 *           example:
 *             business: "66a1f2c3b4d5e6f708091001"
 *             amount: 15000
 *             method: cash
 *     responses:
 *       201:
 *         description: Entry posted (Dr Salaries / Cr Cash-Bank or Salaries Payable)
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data:
 *                 _id: "66b1f2c3b4d5e6f708091023"
 *                 source: { kind: salary }
 *                 lines:
 *                   - { account: "66a0000000000000000005300", debitPaisa: 1500000 }
 *                   - { account: "66a0000000000000000001000", creditPaisa: 1500000 }
 */
router.post(
  '/salary',
  can('journal', 'create'),
  restrictBusinessToScope(),
  validate(salarySchema),
  recordSalary
);

/**
 * @swagger
 * /finance/manual:
 *   post:
 *     summary: Record a general (manual) Dr/Cr entry
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content: { application/json: { schema: { type: object, required: [business, debitAccount, creditAccount, amount], properties: { business: { type: string }, debitAccount: { type: string, description: Account code to debit }, creditAccount: { type: string, description: Account code to credit }, amount: { type: number }, memo: { type: string } } } } }
 *     responses:
 *       201: { description: Entry posted }
 */
router.post(
  '/manual',
  can('accounting', 'create'),
  restrictBusinessToScope(),
  validate(manualSchema),
  recordManual
);

/**
 * @swagger
 * /finance/assets:
 *   post: { summary: Buy a fixed asset (cash/bank or on credit), tags: [Finance], security: [{ bearerAuth: [] }], responses: { 201: { description: Posted } } }
 */
router.post(
  '/assets',
  can('journal', 'create'),
  restrictBusinessToScope(),
  validate(assetSchema),
  recordAsset
);

/**
 * @swagger
 * /finance/assets:
 *   get: { summary: The fixed assets of a business, with what became of each, tags: [Finance], security: [{ bearerAuth: [] }], parameters: [{ in: query, name: business, required: true, schema: { type: string } }, { in: query, name: status, schema: { type: string, enum: [in-use, sold, thrown-away] } }], responses: { 200: { description: "{ count, data: assets[] } with cost, book value and sale in rupees" } } }
 * /finance/assets/{id}:
 *   get: { summary: One fixed asset, tags: [Finance], security: [{ bearerAuth: [] }], responses: { 200: { description: The asset } } }
 * /finance/assets/{id}/sell:
 *   post: { summary: Sell an asset or throw it away — the gain or loss is booked by the app, tags: [Finance], security: [{ bearerAuth: [] }], responses: { 200: { description: The asset, with gainLoss } } }
 * /finance/assets/{id}/undo-sale:
 *   post: { summary: Undo a sale or throw-away, tags: [Finance], security: [{ bearerAuth: [] }], responses: { 200: { description: The asset, back in use } } }
 */
router.get('/assets', can('journal', 'read'), validateQuery(assetsQuerySchema), getAssets);
router.get('/assets/:id', can('journal', 'read'), loadScoped(FixedAsset), getAsset);
router.post(
  '/assets/:id/sell',
  can('journal', 'create'),
  loadScoped(FixedAsset),
  validate(assetSellSchema),
  sellFixedAsset
);
router.post(
  '/assets/:id/undo-sale',
  can('journal', 'create'),
  loadScoped(FixedAsset),
  undoFixedAssetSale
);

/**
 * @swagger
 * /finance/loans:
 *   post: { summary: Take or repay a loan (repay expenses optional interest), tags: [Finance], security: [{ bearerAuth: [] }], responses: { 201: { description: Posted } } }
 */
router.post(
  '/loans',
  can('journal', 'create'),
  restrictBusinessToScope(),
  validate(loanSchema),
  recordLoan
);

/**
 * @swagger
 * /finance/depreciation:
 *   post: { summary: Record depreciation on fixed assets, tags: [Finance], security: [{ bearerAuth: [] }], responses: { 201: { description: Posted } } }
 */
router.post(
  '/depreciation',
  can('accounting', 'create'),
  restrictBusinessToScope(),
  validate(depreciationSchema),
  recordDepreciation
);

/**
 * @swagger
 * /finance/close:
 *   post:
 *     summary: Year-end close — sweep income/expense into retained earnings
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content: { application/json: { schema: { type: object, required: [business], properties: { business: { type: string }, date: { type: string, format: date }, memo: { type: string } } } } }
 *     responses:
 *       201: { description: Closed; returns the net profit moved to equity }
 *       400: { description: Nothing to close }
 */
router.post(
  '/close',
  can('accounting', 'create'),
  restrictBusinessToScope(),
  validate(closeSchema),
  closePeriod
);

/**
 * @swagger
 * /finance/accounts:
 *   get:
 *     summary: The chart of accounts for a business (seeded on first read)
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: business, required: true, schema: { type: string } }]
 *     responses:
 *       200:
 *         description: Chart of accounts (23 seeded accounts)
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               count: 23
 *               data:
 *                 - { code: "1000", name: Cash, type: asset, normalBalance: debit, isControl: false }
 *                 - { code: "2000", name: Accounts Payable, type: liability, normalBalance: credit, isControl: true }
 *                 - { code: "4000", name: Sales, type: income, normalBalance: credit }
 */
router.get('/accounts', can('accounts', 'read'), getAccounts);

/**
 * @swagger
 * /finance/trial-balance:
 *   get:
 *     summary: Trial balance — every account's net (must sum to zero)
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *       - { in: query, name: from, schema: { type: string, format: date } }
 *       - { in: query, name: to, schema: { type: string, format: date } }
 *     responses:
 *       200:
 *         description: Every account's net; `totalPaisa` must be 0 and `balanced` true
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data:
 *                 rows:
 *                   - { code: "1000", name: Cash, type: asset, netPaisa: 16580000 }
 *                   - { code: "2000", name: Accounts Payable, type: liability, netPaisa: -1000000 }
 *                 totalPaisa: 0
 *                 balanced: true
 */
router.get('/trial-balance', can('reports', 'read'), getTrialBalance);

/**
 * @swagger
 * /finance/cashbook:
 *   get:
 *     summary: Cash book — opening, every movement in/out, and closing for Cash or Bank
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *       - { in: query, name: account, schema: { type: string, enum: [cash, bank] } }
 *       - { in: query, name: from, schema: { type: string, format: date-time }, description: "Inclusive; the client's local day start" }
 *       - { in: query, name: to, schema: { type: string, format: date-time }, description: "Inclusive; the client's local day end" }
 *     responses:
 *       200: { description: "{ opening, in, out, closing, rows[] } in rupees (and paisa)" }
 *       404: { description: Business outside your scope }
 */
router.get('/cashbook', can('journal', 'read'), validateQuery(cashbookQuerySchema), getCashbook);

/**
 * @swagger
 * /finance/cashbook/entries:
 *   get:
 *     summary: One page of a money account's cash book, newest first, with the balance after each row
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *       - { in: query, name: account, schema: { type: string }, description: "cash | bank | a money account id | partner:<id>" }
 *       - { in: query, name: from, schema: { type: string, format: date-time }, description: "Inclusive; the client's local day start" }
 *       - { in: query, name: to, schema: { type: string, format: date-time }, description: "Inclusive; the client's local day end" }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *     responses:
 *       200: { description: "{ count, total, pagination, summary: { balanceNow, in, out, opening, closing }, data: rows[] }" }
 *       404: { description: Business outside your scope }
 */
router.get(
  '/cashbook/entries',
  can('journal', 'read'),
  validateQuery(cashbookEntriesQuerySchema),
  getCashbookEntries
);

/**
 * @swagger
 * /finance/courier-wallet:
 *   get:
 *     summary: Where the courier's wallet stands, and how many parcels each tab holds
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *       - { in: query, name: account, required: true, schema: { type: string }, description: The courier wallet account id }
 *     responses:
 *       200: { description: "inWallet, owed, charges, willGet, feeUnknown and counts per tab" }
 *       404: { description: Not a courier wallet of this business }
 * /finance/courier-wallet/parcels:
 *   get:
 *     summary: A page of the wallet's parcels — tracking, order, and what was paid (+) or charged (−)
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *       - { in: query, name: account, required: true, schema: { type: string } }
 *       - { in: query, name: tab, schema: { type: string, enum: [all, paid, upcoming, charges] } }
 *       - { in: query, name: search, schema: { type: string }, description: Order number, tracking number or customer }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer, maximum: 100 } }
 *     responses:
 *       200: { description: The standard list envelope, newest first }
 *       400: { description: Unknown tab }
 *       404: { description: Not a courier wallet of this business }
 */
router.get(
  '/courier-wallet',
  can('journal', 'read'),
  validateQuery(courierWalletQuerySchema),
  getCourierWallet
);
router.get(
  '/courier-wallet/parcels',
  can('journal', 'read'),
  validateQuery(courierWalletParcelsQuerySchema),
  logAccess('courier-wallet'),
  getCourierWalletParcels
);

/**
 * @swagger
 * /finance/courier-receipts:
 *   get:
 *     summary: The PostEx receipts already added for a courier
 *     tags: [Finance]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *       - { in: query, name: courier, required: true, schema: { type: string }, description: The courier party id }
 *     responses:
 *       200: { description: Receipts newest first, with parcel counts }
 *       404: { description: Not a courier of this business }
 *   post:
 *     summary: Add a PostEx receipt (the PDF as the request body) to the courier's wallet
 *     tags: [Finance]
 *     parameters:
 *       - { in: query, name: misc, schema: { type: string }, description: "PostEx only: what each Miscellaneous line is, as `<reference>:owed,<reference>:cost`. Adding is refused until every unbooked line has a choice; a preview needs none." }
 *     requestBody:
 *       required: true
 *       content:
 *         application/pdf: { schema: { type: string, format: binary } }
 *     responses:
 *       201: { description: What was added, what waits and what was ignored }
 *       400: { description: Not a receipt, or it does not add up }
 * /finance/courier-receipts/preview:
 *   post:
 *     summary: What adding a PostEx receipt would do — changes nothing
 *     tags: [Finance]
 *     parameters:
 *       - { in: query, name: misc, schema: { type: string }, description: "PostEx only: what each Miscellaneous line is, as `<reference>:owed,<reference>:cost`. Adding is refused until every unbooked line has a choice; a preview needs none." }
 *     requestBody:
 *       required: true
 *       content:
 *         application/pdf: { schema: { type: string, format: binary } }
 *     responses:
 *       200: { description: Per-parcel plan and totals }
 *       400: { description: Not a receipt, or it does not add up }
 */
const pdfBody = express.raw({ type: 'application/pdf', limit: '8mb' });
router.get(
  '/courier-receipts',
  can('journal', 'read'),
  validateQuery(courierReceiptQuerySchema),
  getCourierReceipts
);
router.post(
  '/courier-receipts/preview',
  can('journal', 'create'),
  validateQuery(courierReceiptQuerySchema),
  pdfBody,
  previewCourierReceipt
);
router.post(
  '/courier-receipts',
  can('journal', 'create'),
  validateQuery(courierReceiptQuerySchema),
  pdfBody,
  addCourierReceipt
);

/**
 * @swagger
 * /finance/summary:
 *   get:
 *     summary: The home screen numbers — cash in hand, bank, to get, to give
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: business, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: "{ cash, bank, receivable, payable } in rupees (and paisa)" }
 *       404: { description: Business outside your scope }
 */
router.get('/summary', can('journal', 'read'), getMoneySummary);

/**
 * @swagger
 * /finance/money-accounts:
 *   get:
 *     summary: The business's money accounts (cash, banks, wallets) with balances, and partners' running balances
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *       - { in: query, name: includeClosed, schema: { type: boolean } }
 *     responses:
 *       200: { description: "{ accounts: [{ _id, name, kind, number, isActive, balance }], partners: [{ _id: 'partner:<id>', name, balance }] } — partners only for people who may read Partners" }
 *   post:
 *     summary: Add a money account — a bank account, a JazzCash/Easypaisa wallet, or another cash box
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content: { application/json: { schema: { type: object, required: [business, name, kind], properties: { business: { type: string }, name: { type: string }, kind: { type: string, enum: [cash, bank, wallet] }, number: { type: string } } } } }
 *     responses:
 *       201: { description: Created }
 */
router
  .route('/money-accounts')
  .get(can('journal', 'read'), getMoneyAccounts)
  .post(
    can('accounts', 'create'),
    restrictBusinessToScope(),
    validate(moneyAccountCreateSchema),
    addMoneyAccount
  );

/**
 * @swagger
 * /finance/money-accounts/lookup:
 *   get:
 *     summary: Which accounts money can go into (names only, no balances)
 *     description: >
 *       For the "which account?" box on an order. Allowed with the right to take or change orders,
 *       or to read the journal — the person taking the money does not see bank balances.
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: business, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: "{ accounts, partners } without balances" }
 *       403: { description: Not allowed to choose an account }
 *       404: { description: Business outside your scope }
 */
router.get('/money-accounts/lookup', lookupMoneyAccounts);

/**
 * @swagger
 * /finance/money-accounts/{id}:
 *   put:
 *     summary: Rename a money account, change its number, or close / reopen it (closes only at a zero balance)
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Updated }
 *       400: { description: Still holds money, or is one of the original two }
 */
router.put(
  '/money-accounts/:id',
  can('accounts', 'update'),
  loadScoped(Account),
  validate(moneyAccountUpdateSchema),
  updateMoneyAccount
);

/**
 * @swagger
 * /finance/transfers:
 *   post:
 *     summary: Move money between the business's own places — cash to bank, wallet to cash, a partner handing over or being paid back
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content: { application/json: { schema: { type: object, required: [business, from, to, amount], properties: { business: { type: string }, from: { type: string, description: "Money account id or partner:<id>" }, to: { type: string }, amount: { type: number }, date: { type: string }, memo: { type: string } } } } }
 *     responses:
 *       201: { description: Posted }
 */
router.post(
  '/transfers',
  can('journal', 'create'),
  restrictBusinessToScope(),
  validate(transferSchema),
  recordTransfer
);

/**
 * @swagger
 * /finance/journal:
 *   get:
 *     summary: The journal — every posted entry, newest first, with its lines
 *     description: >
 *       Posted entries are immutable (append-only history). A mistake is fixed
 *       with the /reverse action below, never by editing. Each row carries
 *       `isReversal` (it undoes another) and `reversed` (it has been undone).
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 25 } }
 *     responses:
 *       200:
 *         description: A page of journal entries
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               count: 1
 *               total: 1
 *               pagination: {}
 *               data:
 *                 - _id: "66f...01"
 *                   date: "2026-08-03T00:00:00.000Z"
 *                   memo: Owner investment
 *                   source: { kind: capital }
 *                   isReversal: false
 *                   reversed: false
 *                   lines:
 *                     - { account: { code: "1000", name: Cash, type: asset }, debitPaisa: 10000000, creditPaisa: 0 }
 *                     - { account: { code: "3000", name: Owner's Capital, type: equity }, debitPaisa: 0, creditPaisa: 10000000 }
 */
router.get('/journal', can('journal', 'read'), getJournal);

/**
 * @swagger
 * /finance/journal/kinds:
 *   get:
 *     summary: The kinds of entry this business has, with counts
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: business, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: "kind and count rows" }
 *       404: { description: Not your business }
 */
router.get(
  '/journal/kinds',
  can('journal', 'read'),
  validateQuery(businessOnlyQuerySchema),
  getJournalKinds
);

/**
 * @swagger
 * /finance/journal/{id}/reverse:
 *   post:
 *     summary: Reverse a posted entry (audit-safe undo — posts a mirror entry)
 *     description: >
 *       Posts a mirror of the entry dated today, so the pair nets to zero. Fails
 *       if the entry is itself a reversal, or has already been reversed. This is
 *       the correct way to undo — editing a posted entry is intentionally not
 *       possible.
 *       Books reverses only entries no record owns (manual, expense, payment,
 *       transfer, asset, courier invoice…). An entry that belongs to a goods
 *       receipt, an order, a batch or a reseller handover is refused with where to
 *       undo it — the journal list marks each row `canReverse` / `reverseHint`.
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { memo: { type: string } } }
 *     responses:
 *       201:
 *         description: Reversal entry posted
 *         content:
 *           application/json:
 *             example: { success: true, data: { _id: "66f...02", reversalOf: "66f...01", memo: "Reversal of entry 66f...01" } }
 *       400: { description: Already reversed, itself a reversal, or owned by a record (undo it there) }
 *       404: { description: Not found or out of scope }
 */
router.post(
  '/journal/:id/reverse',
  can('journal', 'update'),
  loadScoped(JournalEntry),
  reverseJournalEntry
);

/**
 * @swagger
 * /finance/reports/pnl:
 *   get:
 *     summary: Profit & Loss for a period (amounts in paisa)
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *       - { in: query, name: from, schema: { type: string, format: date } }
 *       - { in: query, name: to, schema: { type: string, format: date } }
 *     responses:
 *       200:
 *         description: Income, expense and net profit
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data:
 *                 income:
 *                   - { code: "4000", name: Sales, type: income, amountPaisa: 1880000 }
 *                 expense:
 *                   - { code: "5000", name: Cost of Goods Sold, type: expense, amountPaisa: 1200000 }
 *                   - { code: "5200", name: Delivery Charges, type: expense, amountPaisa: 50000 }
 *                   - { code: "5300", name: Salaries, type: expense, amountPaisa: 1500000 }
 *                   - { code: "5400", name: Rent, type: expense, amountPaisa: 800000 }
 *                 incomePaisa: 1880000
 *                 expensePaisa: 3550000
 *                 netProfitPaisa: -1670000
 *       403: { description: Missing reports:read permission }
 */
router.get('/reports/pnl', can('reports', 'read'), getProfitAndLoss);

/**
 * @swagger
 * /finance/reports/holdings:
 *   get:
 *     summary: Where the money is, with the opening part apart (paisa)
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: business, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: "stock, materials, onTheWay, money, to get/give and opening" }
 *       404: { description: Not your business }
 */
router.get(
  '/reports/holdings',
  can('reports', 'read'),
  validateQuery(businessOnlyQuerySchema),
  getHoldings
);

/**
 * @swagger
 * /finance/reports/owner-draws:
 *   get:
 *     summary: What owners took for home and personal use, by month, with profit and what was left in the business
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *       - { in: query, name: from, schema: { type: string }, description: "YYYY-MM-DD; default six months back" }
 *       - { in: query, name: to, schema: { type: string }, description: "YYYY-MM-DD; default this month" }
 *     responses:
 *       200: { description: "One row per Pakistan month, newest first: took (by purpose and person), netProfit, leftInBusiness" }
 */
router.get('/reports/owner-draws', can('reports', 'read'), getOwnerDraws);

/**
 * @swagger
 * /finance/reports/balance-sheet:
 *   get:
 *     summary: Balance sheet as of a date — Assets = Liabilities + Equity (paisa)
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *       - { in: query, name: asOf, schema: { type: string, format: date } }
 *     responses:
 *       200:
 *         description: Grouped accounts and totals; `balanced` must be true
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data:
 *                 assets:
 *                   - { code: "1000", name: Cash, amountPaisa: 16580000 }
 *                   - { code: "1010", name: Bank, amountPaisa: 950000 }
 *                   - { code: "1300", name: Inventory, amountPaisa: 1800000 }
 *                 liabilities:
 *                   - { code: "2000", name: Accounts Payable, amountPaisa: 1000000 }
 *                 equity:
 *                   - { code: "3000", name: Owner Capital, amountPaisa: 20000000 }
 *                 retainedPaisa: -1670000
 *                 assetsPaisa: 19330000
 *                 liabilitiesPaisa: 1000000
 *                 totalEquityPaisa: 18330000
 *                 balanced: true
 */
router.get('/reports/balance-sheet', can('reports', 'read'), getBalanceSheet);

/**
 * @swagger
 * /finance/reports/product-profit:
 *   get:
 *     summary: Profit per product from delivered orders (rupees)
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *       - { in: query, name: from, schema: { type: string, format: date } }
 *       - { in: query, name: to, schema: { type: string, format: date } }
 *     responses:
 *       200:
 *         description: One row per product, sorted by profit
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data:
 *                 - { product: "66a1f2c3b4d5e6f708091011", name: Lawn Suit, quantity: 4, revenue: 10000, cost: 6000, profit: 4000 }
 */
// Per-product cost and margin — reports access alone isn't enough.
router.get(
  '/reports/product-profit',
  can('reports', 'read'),
  requirePermission('costs', 'read'),
  getProductProfit
);

/**
 * @swagger
 * /finance/reports/brand-sales:
 *   get:
 *     summary: Sales per brand from delivered orders (rupees)
 *     description: >
 *       Same orders and dates as product-profit. A parcel with two brands counts each line under its own brand; lines
 *       with no brand are one "No brand" row, last. `cost` and `profit` are left out unless the person may see costs.
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *       - { in: query, name: from, schema: { type: string, format: date } }
 *       - { in: query, name: to, schema: { type: string, format: date } }
 *     responses:
 *       200:
 *         description: One row per brand, biggest sales first
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data:
 *                 - { brand: "66a1f2c3b4d5e6f708091011", name: Qam Style, quantity: 6, revenue: 18000 }
 *       404: { description: Business not found, or outside your businesses }
 */
router.get('/reports/brand-sales', can('reports', 'read'), getBrandSales);

/**
 * @swagger
 * /finance/reports/parties:
 *   get:
 *     summary: Receivables & payables by party (paisa)
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: business, required: true, schema: { type: string } }]
 *     responses:
 *       200:
 *         description: Who owes you (receivables) and who you owe (payables)
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data:
 *                 receivables: []
 *                 payables:
 *                   - { party: "66a1f2c3b4d5e6f708091012", name: Master Tailor, type: supplier, balancePaisa: 1000000 }
 *                 receivablePaisa: 0
 *                 payablePaisa: 1000000
 */
router.get('/reports/parties', can('reports', 'read'), getPartyReport);

/**
 * @swagger
 * /finance/reports/courier:
 *   get:
 *     summary: COD still held by each courier — expected vs remitted (paisa)
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: business, required: true, schema: { type: string } }]
 *     responses:
 *       200:
 *         description: Outstanding COD per courier
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data:
 *                 rows:
 *                   - { courier: "66a1f2c3b4d5e6f708091013", name: TCS, outstandingPaisa: 220000 }
 *                 outstandingPaisa: 220000
 */
router.get('/reports/courier', can('reports', 'read'), getCourierRecon);

/**
 * @swagger
 * /finance/reports/courier-performance:
 *   get:
 *     summary: How each courier and city performed — by dispatch date
 *     description: >
 *       Parcels sent, delivered (including those later refunded or exchanged),
 *       returned, still in transit, with delivered/returned ratios over the parcels
 *       the courier finished, average days, and first-attempt rate. Cancelled orders
 *       never have a courier, so they are one number for the period.
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: business, required: true, schema: { type: string } }
 *       - { in: query, name: from, required: true, schema: { type: string, example: "2026-10-01" } }
 *       - { in: query, name: to, required: true, schema: { type: string, example: "2026-10-31" } }
 *       - { in: query, name: by, schema: { type: string, enum: [courier, city, courier-city], default: courier } }
 *     responses:
 *       200: { description: Totals, one row per courier/city, and cancelledBeforeDispatch }
 *       400: { description: Bad dates, grouping, or a range over a year }
 */
router.get('/reports/courier-performance', can('reports', 'read'), getCourierPerformance);

/**
 * @swagger
 * /finance/period-lock:
 *   get:
 *     summary: The date the books are locked through (null if unlocked)
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: business, required: true, schema: { type: string } }]
 *     responses:
 *       200:
 *         description: Current lock
 *         content:
 *           application/json:
 *             example: { success: true, data: { periodEnd: "2026-07-31T23:59:59.000Z" } }
 *   post:
 *     summary: Lock the books through a date (freezes those entries)
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [business, periodEnd]
 *             properties:
 *               business:  { type: string }
 *               periodEnd: { type: string, format: date-time }
 *           example: { business: "66a1f2c3b4d5e6f708091001", periodEnd: "2026-07-31T23:59:59.000Z" }
 *     responses:
 *       201:
 *         description: Locked
 *         content:
 *           application/json:
 *             example: { success: true, data: { periodEnd: "2026-07-31T23:59:59.000Z" } }
 *   delete:
 *     summary: Unlock the most recent period
 *     tags: [Finance]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: business, required: true, schema: { type: string } }]
 *     responses:
 *       200:
 *         description: Unlocked (returns the next remaining lock, or null)
 *         content:
 *           application/json:
 *             example: { success: true, data: { periodEnd: null } }
 */
router
  .route('/period-lock')
  .get(can('journal', 'read'), getPeriodLock)
  .post(can('accounting', 'create'), restrictBusinessToScope(), lockPeriod)
  .delete(can('accounting', 'delete'), unlockPeriod);

export default router;

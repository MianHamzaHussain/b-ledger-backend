import { z } from 'zod';
import { PAGE_SIZE, MAX_PAGE_SIZE } from '../utils/pageSize.js';
import { parseBusinessDate } from '../utils/pakistanDay.js';
import { COURIER_WALLET_TABS } from '../utils/constants.js';

/**
 * Zod schemas for the finance record endpoints. Amounts are coerced (a numeric
 * string is accepted) then required positive; ids are non-empty strings that
 * Mongoose casts. Unknown keys are stripped by the validate middleware.
 */
const id = z.string().min(1, 'Required');
const amount = z.coerce.number().positive('Amount must be greater than zero');
const method = z.enum(['cash', 'bank']).optional();
/** Where the money went or came from: a money account id, or `partner:<id>`. Wins over `method`. */
const account = z.string().min(1).optional();
const memo = z.string().optional();
// A bare YYYY-MM-DD is that Pakistan day (not midnight UTC); a full timestamp is kept.
const date = z
  .union([z.string(), z.date()])
  .transform(v => parseBusinessDate(v))
  .optional();

export const capitalSchema = z.object({
  business: id,
  amount,
  direction: z.enum(['invest', 'drawings']),
  /** What an owner withdrawal was for — kept on the entry so the owner report can total it. */
  purpose: z.enum(['home', 'personal']).optional(),
  method,
  account,
  memo,
  date
});

export const expenseSchema = z.object({
  business: id,
  amount,
  category: z.string().optional(),
  party: id.optional(),
  product: id.optional(),
  onCredit: z.boolean().optional(),
  method,
  account,
  memo,
  date
});

export const paymentSchema = z.object({
  business: id,
  amount,
  party: id,
  direction: z.enum(['pay', 'receive']),
  method,
  account,
  memo,
  date
});

export const salarySchema = z.object({
  business: id,
  amount,
  party: id.optional(),
  onCredit: z.boolean().optional(),
  /** How much of the employee's outstanding advance to cut from this salary. */
  deductAdvance: z.coerce.number().min(0).optional(),
  method,
  account,
  memo,
  date
});

export const manualSchema = z.object({
  business: id,
  amount,
  debitAccount: id,
  creditAccount: id,
  memo,
  date
});

export const assetSchema = z.object({
  business: id,
  /** What the asset is ("Light stand"). Left out by an older app, it is taken from the memo. */
  name: z.string().trim().max(80, 'Name can not be more than 80 characters').optional(),
  amount,
  onCredit: z.boolean().optional(),
  party: id.optional(),
  method,
  account,
  memo,
  date
});

export const loanSchema = z.object({
  business: id,
  amount,
  direction: z.enum(['take', 'repay']),
  party: id,
  method,
  account,
  interest: z.coerce.number().min(0, 'Interest can not be negative').optional(),
  memo,
  date
});

export const depreciationSchema = z.object({
  business: id,
  amount,
  memo,
  date
});

export const closeSchema = z.object({
  business: id,
  memo,
  date
});

export const moneyAccountCreateSchema = z.object({
  business: id,
  name: z
    .string()
    .trim()
    .min(1, 'Give the account a name')
    .max(60, 'Keep the name under 60 characters'),
  kind: z.enum(['cash', 'bank', 'wallet']),
  number: z.string().trim().max(40, 'Number is too long').optional()
});

export const moneyAccountUpdateSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Give the account a name')
    .max(60, 'Keep the name under 60 characters')
    .optional(),
  number: z.string().trim().max(40, 'Number is too long').optional(),
  isActive: z.boolean().optional()
});

export const transferSchema = z.object({
  business: id,
  from: id,
  to: id,
  amount,
  memo,
  date
});

// ── Query strings (GET) — checked by validateQuery before the controller ─────────────────────────────

const objectId = (message = 'Invalid id') => z.string().regex(/^[0-9a-fA-F]{24}$/, message);
const business = z
  .string({ error: 'Select a business' })
  .regex(/^[0-9a-fA-F]{24}$/, 'Select a business');

/** Reports and lists that take only the business. */
export const businessOnlyQuerySchema = z.object({ business });

/** The cash book: `cash` / `bank` (the original two), a money account id, or a partner's running account. */
export const cashbookQuerySchema = z.object({
  business,
  account: z
    .string()
    .regex(
      /^(cash|bank|partner:[0-9a-fA-F]{24}|[0-9a-fA-F]{24})$/,
      'Choose one of this business’s money accounts'
    )
    .optional(),
  from: z.string().min(1).optional(),
  to: z.string().min(1).optional()
});

/** Selling a fixed asset, or throwing it away (`throwAway`: no price, no money). */
export const assetSellSchema = z.object({
  /** What it sold for, in rupees. 0 or left out with `throwAway`. */
  price: z.coerce.number().min(0, 'The price can not be negative').optional(),
  method,
  /** Where the money came in — a money account id, or `partner:<id>`. */
  account,
  date,
  buyerName: z.string().trim().max(80, 'Name can not be more than 80 characters').optional(),
  /** Accountant only: how much of the depreciation ever posted belongs to this item. */
  depreciation: z.coerce.number().min(0, 'Depreciation can not be negative').optional(),
  throwAway: z.boolean().optional()
});

export const assetsQuerySchema = z.object({
  business,
  status: z.enum(['in-use', 'sold', 'thrown-away']).optional()
});

/** One page of a money account's cash book — the cash book's own query plus paging. */
export const cashbookEntriesQuerySchema = cashbookQuerySchema.extend({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(PAGE_SIZE)
});

/** Where the courier's wallet stands. */
export const courierWalletQuerySchema = z.object({
  business,
  account: objectId('Choose the courier wallet')
});

/** A page of the courier's wallet, for one tab. `search` is a plain word, never a pattern (the server escapes it). */
export const courierWalletParcelsQuerySchema = courierWalletQuerySchema.extend({
  tab: z
    .enum(COURIER_WALLET_TABS, { error: 'Choose all, paid, upcoming or charges' })
    .default('all'),
  search: z.string().trim().max(100, 'Search for up to 100 characters').optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(PAGE_SIZE)
});

/** Which courier a receipt (or the list of receipts) is for. */
export const courierReceiptQuerySchema = z.object({
  business,
  courier: objectId('Choose the courier'),
  // TCS only: what to do with TCS's extra 2 % non-filer tax, and whether this business books the statement's own charges.
  taxChoice: z.enum(['owed', 'advance', 'cost']).default('owed'),
  statementCharges: z
    .enum(['true', 'false'])
    .default('false')
    .transform(v => v === 'true'),
  // TCS only, with statementCharges: a charge taken from the wallet (a delivery cost), or TCS owes it back.
  statementChargesAs: z.enum(['cost', 'owed']).default('cost'),
  // PostEx only: what each Miscellaneous line is, as `<reference>:owed,<reference>:cost`. No default — a person decides.
  misc: z
    .string()
    .max(2000)
    .optional()
    .transform((value, ctx) => {
      if (!value) return {};
      const choices = {};
      for (const part of value.split(',')) {
        const at = part.lastIndexOf(':');
        const ref = part.slice(0, at).trim();
        const choice = part.slice(at + 1).trim();
        if (at < 1 || !ref || !['owed', 'cost'].includes(choice)) {
          ctx.addIssue({
            code: 'custom',
            message: 'Say what each Miscellaneous line is: "owed" or "cost"'
          });
          return z.NEVER;
        }
        choices[ref] = choice;
      }
      return choices;
    })
});

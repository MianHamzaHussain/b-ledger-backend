import { z } from 'zod';
import { PAGE_SIZE, MAX_PAGE_SIZE } from '../utils/pageSize.js';

import { COURIER_SERVICES, PARTY_TYPES } from '../utils/constants.js';

const id = z.string().min(1, 'Required');

export const partyCreateSchema = z.object({
  business: id,
  name: z.string().trim().min(1, 'Please add a name'),
  type: z.enum(Object.values(PARTY_TYPES)),
  phone: z.string().trim().optional(),
  note: z.string().trim().optional(),
  isActive: z.boolean().optional(),
  // Courier only: whose receipts and statements its wallet takes. Ignored for any other type.
  courierService: z.enum(Object.values(COURIER_SERVICES)).optional()
  // accountId is derived server-side for couriers — never accepted from the body.
});

// A courier's service is changed on its own route (it is also allowed with Integrations access), not here.
export const partyUpdateSchema = partyCreateSchema.omit({ courierService: true }).partial();

export const courierServiceSchema = z.object({
  courierService: z.enum(Object.values(COURIER_SERVICES), {
    error: 'Choose PostEx, TCS or Other'
  })
});

/** A courier's connection to its service. The key only goes in — see the controller. */
export const courierConnectionSchema = z.object({
  provider: z.enum(['postex', 'tcs']).optional(),
  token: z.string().trim().min(8, 'That key looks too short').max(300).optional(),
  /** TCS signs in with three values (its token, the account's username and password) — kept together, encrypted, never shown again. */
  credentials: z
    .object({
      bearer: z.string().trim().min(20, 'Paste the whole TCS token').max(2000),
      username: z.string().trim().min(1, 'Enter the username').max(100),
      password: z.string().trim().min(1, 'Enter the password').max(200)
    })
    .optional(),
  /** TCS only: the test service (parcels are not real) or the live one. */
  environment: z.enum(['test', 'live']).optional(),
  /** TCS only: 1 = 3 copies on A4, 2 = 1 copy on A4, 3 = 6×4 label. */
  labelType: z.coerce.number().int().min(1).max(3).optional(),
  /** TCS only: also save this token for these other businesses on the same TCS account (ones the person manages). */
  alsoUpdate: z
    .array(z.string().regex(/^[0-9a-fA-F]{24}$/))
    .max(20)
    .optional(),
  accountNumber: z.string().trim().max(12).optional(),
  /** TCS only: `O` Express or `D` Economy Express — the two the account books (Overland is refused by TCS). */
  serviceCode: z.enum(['O', 'D'], { error: 'Choose Express or Economy Express' }).optional(),
  pickupAddressCode: z.string().trim().max(60).optional(),
  pickupAddressLabel: z.string().trim().max(200).optional(),
  isEnabled: z.boolean().optional(),
  /** Mark delivered / returned automatically from the courier (two matching checks). */
  autoConfirm: z.boolean().optional(),
  /** Record the courier's payments into its wallet account (off until the first batch is checked). */
  recordPayments: z.boolean().optional(),
  /** TCS only: what to do with TCS's extra non-filer tax when its payments are recorded. */
  extraTaxChoice: z
    .enum(['owed', 'advance', 'cost'], { error: 'Choose what to do with the extra tax' })
    .optional(),
  /** Follow parcels whose tracking number was typed in by hand (on unless switched off). */
  adoptTyped: z.boolean().optional()
});

/** A person's balance from before the business started on B Ledger. */
export const partyOpeningSchema = z.object({
  /** true — they owed the business; false — the business owed them. */
  owesUs: z.boolean(),
  amount: z.coerce
    .number({ error: 'Enter an amount' })
    .positive('Enter an amount greater than zero'),
  date: z.union([z.string(), z.date()]).optional(),
  /** What it was for — shown on their Khata beside the amount. */
  note: z.string().trim().max(120, 'Keep the note under 120 characters').optional()
});

export const partyTransactionSchema = z
  .object({
    direction: z.enum(['gave', 'got']),
    amount: z.coerce
      .number({ error: 'Enter an amount' })
      .positive('Enter an amount greater than zero'),
    method: z.enum(['cash', 'bank']).optional(),
    /** A money account id, or `partner:<id>` — wins over `method`. */
    account: z.string().min(1).optional(),
    /** A supplier's bill: the expense account code it was for. */
    category: z.string().optional(),
    /**
     * An employee payment: salary (default) or an advance against later salary. On "got": `repay` — an employee
     * paying back an advance — or `refund` — a supplier giving money back. Left out, "got" is salary due / a bill.
     */
    purpose: z.enum(['salary', 'advance', 'repay', 'refund']).optional(),
    /** An employee's salary: how much of their outstanding advance to cut from it. */
    deductAdvance: z.coerce.number().min(0, 'Can not be negative').optional(),
    date: z.union([z.string(), z.date()]).optional(),
    memo: z.string().trim().max(200).optional()
  })
  .refine(v => !(v.purpose === 'repay' || v.purpose === 'refund') || v.direction === 'got', {
    message: 'Paying back or giving money back is money you got',
    path: ['purpose']
  });

/** A courier's invoice — what it paid (COD per order) and billed (charge per parcel). */
export const courierInvoiceSchema = z.object({
  /** Optional — some courier invoices carry none; the tracking numbers are what settle. */
  invoiceNumber: z
    .string()
    .trim()
    .max(60, 'Invoice number is too long')
    .optional()
    .transform(v => v || undefined),
  invoiceDate: z.union([z.string(), z.date()]).optional(),
  /** What actually arrived — 0 on a week the courier only deducted charges. */
  received: z.coerce.number().min(0, 'Can not be negative').default(0),
  /** The money account it arrived in (id or `partner:<id>`), when anything did. */
  account: z.string().min(1).optional(),
  /** Orders whose COD this invoice paid. */
  cod: z.array(id).default([]),
  /** Charges this invoice billed, per parcel. */
  charges: z
    .array(
      z.object({
        order: id,
        kind: z.enum(['delivery', 'return']),
        amount: z.coerce.number().min(0, 'A charge can not be negative')
      })
    )
    .default([]),
  memo: z.string().trim().max(200).optional()
});

/** A statement newest first: the next load asks for rows older than `before`. */
export const statementEntriesQuerySchema = z.object({
  before: z.string().max(300).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(PAGE_SIZE)
});

/** Past invoices of a courier, a page at a time. */
export const courierInvoicesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(PAGE_SIZE)
});

/** Money that arrived for an invoice entered without it. `clientRef` makes a repeated tap a no-op. */
export const invoiceMoneySchema = z.object({
  amount: z.coerce.number({ error: 'Enter how much arrived' }).positive('Enter how much arrived'),
  /** A money account (bank, cash or the courier's own wallet). */
  account: z.string().min(1, 'Choose where it arrived'),
  date: z.union([z.string(), z.date()]).optional(),
  clientRef: z.string().trim().min(8).max(80),
  /** The person confirms an amount above what the invoice says. */
  allowOver: z.boolean().optional()
});

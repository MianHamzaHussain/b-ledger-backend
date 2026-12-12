import { z } from 'zod';
import { cleanShopifyNumber } from '../utils/shopifyNumber.js';
import { ATTEMPT_REASONS } from '../utils/constants.js';

const id = z.string().min(1, 'Required');
const money = z.coerce.number().min(0, 'Can not be negative');
const source = z.enum([
  'shopify',
  'facebook',
  'instagram',
  'tiktok',
  'whatsapp',
  'walk-in',
  'other'
]);

const orderItem = z.object({
  product: id,
  variantId: id,
  quantity: z.coerce.number().int().min(1, 'Quantity must be at least 1'),
  unitPrice: money,
  /** Left out = the article's brand; an id = another of this business's brands; null = no brand on this line. */
  brand: z.string().min(1).nullable().optional()
});

const customWork = z.object({
  description: z.string().trim().min(1, 'Describe the work').max(300),
  /** Extra charged (positive), a reduction such as "no dupatta" (negative), or 0 for a free change. */
  price: z.coerce.number({ error: 'Enter the price' }),
  fromScratch: z.boolean().optional()
});

/** The Shopify store's own number for this order (reference only), cleaned as people copy it. */
const shopifyOrderNumber = z
  .string()
  .max(40, 'That number is too long')
  .transform(cleanShopifyNumber)
  .pipe(z.string().max(30, 'That number is too long'))
  .optional();

/** A Pakistan calendar day, YYYY-MM-DD. */
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a date');

export const orderCreateSchema = z
  .object({
    business: id,
    customerName: z.string().trim().min(1, 'Customer name is required'),
    contactNumber: z.string().trim().min(1, 'Contact number is required'),
    city: z.string().optional(),
    deliveryAddress: z.string().optional(),
    customerNote: z.string().trim().max(500, 'Keep the note under 500 characters').optional(),
    shopifyOrderNumber,
    /** Book it for a later day: the order is taken now and an alert fires when the day arrives. */
    bookedFor: day.optional(),
    /** Makes sending this order twice safe — see Order.clientRef. */
    clientRef: z.string().trim().min(1).max(64).optional(),
    /** The customer is blocked and the person chose to create the order anyway. */
    confirmBlocked: z.boolean().optional(),
    advanceAmount: z.coerce.number().min(0).optional(),
    /** Where the advance (or a counter sale's "paid now") went — a money account or partner:<id>. */
    advanceAccount: z.string().optional(),
    source: source.optional(),
    customerParty: id.optional(),
    newCustomerParty: z.boolean().optional(),
    items: z.array(orderItem).default([]),
    customWork: z.array(customWork).max(20).default([])
  })
  .refine(v => v.items.length + v.customWork.length > 0, {
    message: 'Add at least one item or custom work',
    path: ['items']
  });

export const orderUpdateSchema = z
  .object({
    business: id.optional(),
    customerName: z.string().trim().min(1, 'Customer name is required'),
    contactNumber: z.string().trim().min(1, 'Contact number is required'),
    city: z.string().optional(),
    deliveryAddress: z.string().optional(),
    source: source.optional(),
    shopifyOrderNumber,
    /** Moving the order to a blocked customer's number, and the person chose to go ahead. */
    confirmBlocked: z.boolean().optional(),
    items: z.array(orderItem).default([]),
    customWork: z.array(customWork).max(20).default([])
  })
  .refine(v => v.items.length + v.customWork.length > 0, {
    message: 'Add at least one item or custom work',
    path: ['items']
  });

/**
 * A made-from-scratch piece going into stock: what to call the product and its
 * sale price. Left out, the work's own description and price are used.
 */
const scratchPiece = z.object({
  workId: id,
  name: z.string().trim().min(1, 'Name the product').max(120),
  salePrice: z.coerce.number().min(0, 'Price can not be negative')
});

export const orderStatusSchema = z.object({
  status: z.enum([
    'created',
    'pending',
    'booked',
    'confirmed',
    'dispatched',
    'delivered',
    'cancelled',
    'returned'
  ]),
  /** Required when the new status is `booked`. */
  bookedFor: day.optional(),
  /** Dispatch: book the parcel with the courier's own service (PostEx) instead of typing a tracking number. */
  bookWithCourier: z.boolean().optional(),
  /** Dispatch + book: what the courier's slip prints under Remarks (default: the customer's note). */
  courierRemarks: z
    .string()
    .trim()
    .max(250, 'Keep the courier message under 250 characters')
    .optional(),
  /** Dispatch with a typed number: the person confirmed it although it looks like another courier's. */
  confirmOtherCourier: z.boolean().optional(),
  /** Dispatch with a typed number: the courier said it did not know it and the person saved anyway (a note only). */
  courierSaidUnknown: z.boolean().optional(),
  /** Dispatch with a typed number: follow it straight away instead of at the next pass. */
  checkCourier: z.boolean().optional(),
  /** Dispatch: use a parcel already made on the courier's own site (its tracking number). */
  attachCourierParcel: z.string().trim().min(3).max(60).optional(),
  /** Dispatch: we deliver it ourselves — instead of a courier. Needs `deliveredBy`. */
  selfDelivery: z.boolean().optional(),
  /** Who is taking it (an employee or anyone). */
  deliveredBy: z.string().trim().max(60, 'Keep the name under 60 characters').optional(),
  /** Delivered by us: was the cash collected? Defaults to yes. */
  collected: z.boolean().optional(),
  /** Where the collected cash (or our delivery cost) goes — a money account; Cash if left out. */
  collectInto: id.optional(),
  /** What the trip cost was paid from — required with a trip cost on a self delivery. */
  costAccount: id.optional(),
  /** A self-delivery trip cost as large as the customer's money is meant. */
  confirmLargeTripCost: z.boolean().optional(),
  courier: id.optional(),
  /** The courier's bill for the outcome — the delivery fee on `delivered`, the
   *  return fee on `returned`. Optional: usually billed on the courier invoice. */
  deliveryCharge: z.coerce.number().min(0, 'Delivery charge can not be negative').optional(),
  trackingId: z.string().optional(),
  /** Optional reason for the change — shown on the order's timeline. */
  note: z.string().trim().max(300, 'Keep the note under 300 characters').optional(),
  /** Cancelling or returning a made-from-scratch order puts its pieces into stock. */
  scratchPieces: z.array(scratchPiece).max(20).optional()
});

/** Delivered, then sent back for a refund. Amounts in rupees. */
export const orderRefundReturnSchema = z.object({
  /** Who sent the parcel back: the customer on their own courier, or us (a pickup). */
  returnBy: z.enum(['customer', 'us']),
  /** Their courier's name, for reference — never on our invoice. */
  returnCourierName: z.string().trim().max(60).optional(),
  reversalTrackingId: z.string().trim().max(60).optional(),
  /** Our part of the customer's own return shipping (only when they ship it back on their courier). */
  shippingShare: z.coerce.number().min(0, 'Can not be negative').optional(),
  scratchPieces: z.array(scratchPiece).max(20).optional(),
  note: z.string().trim().max(300, 'Keep the note under 300 characters').optional()
});

/** Confirm what the courier reports (delivered / returned) for a batch of orders — one tap. */
export const orderCourierConfirmSchema = z.object({
  business: id,
  orderIds: z.array(id).min(1, 'Choose at least one order').max(50, 'Confirm at most 50 at a time')
});

/** One load sheet for a batch handed to the rider. */
export const orderLoadSheetSchema = z.object({
  business: id,
  courier: id,
  orderIds: z.array(id).min(1, 'Choose at least one order').max(100)
});

/** Taking an order back as recorded-by-mistake: the person's own words, kept on the order. */
export const orderVoidSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(3, 'Say why it is being taken back')
    .max(200, 'Keep the reason under 200 characters')
});

/** The size that really went out: which line, the size, how many of its pieces, and an optional note. */
export const orderSentSizeSchema = z.object({
  line: id,
  variantId: id,
  quantity: z.coerce.number().int().min(1, 'Quantity must be at least 1'),
  note: z.string().trim().max(200, 'Keep the note under 200 characters').optional()
});

/** Which line's other sizes to list. */
export const orderSizeOptionsQuerySchema = z.object({ line: id });

/** The preview reads the same three things the change would send, from the query string. */
export const orderSentSizePreviewQuerySchema = z.object({
  line: id,
  variantId: id,
  quantity: z.coerce.number().int().min(1, 'Quantity must be at least 1')
});

/** The customer kept some pieces of a delivered order and sent the others back. */
export const orderPartialReturnSchema = z.object({
  lines: z
    .array(
      z.object({
        line: id,
        quantity: z.coerce.number().int('Whole pieces only').min(1, 'At least 1 piece')
      })
    )
    .min(1, 'Choose which items came back'),
  /** Kept back from the refund (rupees) — usually 0; the delivery charge is not deducted by default. */
  keep: money.optional(),
  returnBy: z.enum(['customer', 'us']).optional(),
  returnCourierName: z.string().trim().max(60).optional(),
  reversalTrackingId: z.string().trim().max(60).optional(),
  note: z.string().trim().max(300).optional()
});

/** Print many airway bills at once — up to 100, in the order they were ticked. */
export const orderAirwayBillsSchema = z.object({
  business: id,
  orderIds: z.array(id).min(1, 'Choose at least one order').max(100, 'Print at most 100 at a time')
});

/** Ask every courier about this business's parcels that are out, now. */
export const orderRefreshAllSchema = z.object({ business: id });

/** Book the orders that were waiting for a courier city that has reopened. */
export const orderBookWaitingSchema = z.object({
  business: id,
  orderIds: z.array(id).min(1, 'Choose at least one order').max(100)
});

/** The business's own one-tap courier requests. The server also drops duplicates (any letter case). */
export const orderPhrasesSchema = z.object({
  business: id,
  phrases: z
    .array(
      z
        .string()
        .trim()
        .min(1, 'A request can not be empty')
        .max(60, 'Keep each under 60 characters')
    )
    .max(12, 'Keep it to 12 requests')
});

/** Move a booked order's due day. */
export const orderBookedForSchema = z.object({ bookedFor: day });

/** Empty clears it. Allowed at any status — it changes nothing but the reference. */
export const orderShopifyNumberSchema = z.object({
  shopifyOrderNumber: shopifyOrderNumber.default('')
});

/** An empty note clears it. */
export const orderCustomerNoteSchema = z.object({
  customerNote: z.string().trim().max(500, 'Keep the note under 500 characters')
});

export const orderNoteSchema = z.object({
  note: z.string().trim().max(1000, 'Keep the note under 1000 characters')
});

export const orderPaymentSchema = z.object({
  paymentStatus: z.enum(['unpaid', 'paid']),
  /** No courier: the money account (or partner) the customer's money went into. Cash if left out. */
  into: id.optional(),
  /** Self delivery with no trip cost recorded yet: what the trip cost, in rupees. */
  deliveryCharge: z.coerce.number().min(0, 'Trip cost can not be negative').optional(),
  costAccount: id.optional(),
  confirmLargeTripCost: z.boolean().optional()
});

export const orderTripCostSchema = z.object({
  deliveryCharge: z.coerce.number().min(0, 'Trip cost can not be negative'),
  costAccount: id.optional(),
  confirmLargeTripCost: z.boolean().optional(),
  reason: z
    .string()
    .trim()
    .min(3, 'Say why it is being corrected')
    .max(300, 'Keep the reason under 300 characters')
});

const reversalTrackingId = z.string().trim().max(60).optional();

/**
 * Exchange only SOME of an order's items: `[{ line, quantity }]`. Left out — or covering every piece — it is the
 * whole-order exchange it always was; otherwise only those pieces' price is the customer's credit.
 */
const exchangeLines = z
  .array(
    z.object({
      line: id,
      quantity: z.coerce.number().int('Whole pieces only').min(1, 'At least 1 piece')
    })
  )
  .min(1, 'Choose which items are exchanged')
  .optional();

/**
 * What the customer pays for the new parcel's delivery — one of three: the usual estimate (neither field), a charge
 * AGREED with them (`deliveryCharge`, rupees, more than 0), or "free delivery" (the shop pays the courier; a reason is
 * always kept).
 */
const deliveryChoice = {
  deliveryCharge: z.coerce
    .number()
    .positive('Enter the agreed charge, or choose Free delivery')
    .max(100000, 'That is more than a delivery charge can be')
    .optional(),
  freeCourier: z.boolean().optional(),
  freeReason: z.string().trim().max(200, 'Keep the reason under 200 characters').optional()
};
const freeNeedsReason = [
  v => !v.freeCourier || (v.freeReason && v.freeReason.length >= 3),
  { message: 'Say why the delivery is free', path: ['freeReason'] }
];
const oneDeliveryChoice = [
  v => !(v.freeCourier && v.deliveryCharge),
  { message: 'Choose one: an agreed charge or free delivery', path: ['deliveryCharge'] }
];

/**
 * Exchange, item back first: the customer sends it on a courier of their choice,
 * at their cost — named here for reference, never on our invoice.
 */
export const orderExchangeReturnSchema = z.object({
  /** Only these items come back; the rest of the order is kept. */
  lines: exchangeLines,
  returnCourierName: z.string().trim().max(60).optional(),
  /** Their parcel's tracking number, for reference and search. */
  reversalTrackingId,
  note: z.string().trim().max(300, 'Keep the note under 300 characters').optional()
});

/**
 * The replacement is a new order of its own: stock items and/or custom work, a
 * courier of your choice, and the customer's details (a new address, say). The
 * original's credit counts towards it.
 */
const swapOrder = {
  items: z.array(orderItem).default([]),
  customWork: z.array(customWork).max(20).default([]),
  customerName: z.string().trim().min(1).optional(),
  contactNumber: z.string().trim().min(1).optional(),
  city: z.string().optional(),
  deliveryAddress: z.string().optional()
};
/** Sent back first: the replacement may go with any courier. */
const replacementOrder = { ...swapOrder, ...deliveryChoice, courier: id.optional() };
const hasSomething = [
  v => v.items.length + v.customWork.length > 0,
  { message: 'Add at least one item or custom work', path: ['items'] }
];

/**
 * Swap at the door: the replacement, and the reversal that brings the old one
 * back. Same courier as the original (it swaps both at once), no COD — a
 * difference the customer owes is paid to us directly, into `differenceAccount`.
 */
export const orderSwapSchema = z
  .object({
    ...swapOrder,
    ...deliveryChoice,
    /** Only these items are swapped; the rest of the order is kept. */
    lines: exchangeLines,
    /** Where the customer paid — a money account or partner:<id>. */
    differenceAccount: z.string().min(1).optional(),
    /**
     * The old order left more than this one costs, and the shop keeps that leftover (it was the first parcel's delivery
     * charge, say) instead of letting it count toward this parcel's charge. Ignored when nothing is left over.
     */
    keepLeftover: z.boolean().optional(),
    reversalTrackingId,
    note: z.string().trim().max(300, 'Keep the note under 300 characters').optional()
  })
  .refine(...hasSomething)
  .refine(...freeNeedsReason)
  .refine(...oneDeliveryChoice)
  .refine(v => !(v.freeCourier && v.keepLeftover), {
    message: 'A free delivery has no charge for the leftover to count toward',
    path: ['keepLeftover']
  });

export const orderReplacementSchema = z
  .object(replacementOrder)
  .refine(...hasSomething)
  .refine(...freeNeedsReason)
  .refine(...oneDeliveryChoice);

/** An advance the customer sent, or a refund we paid them. */
export const orderMoneySchema = z.object({
  amount: z.coerce.number().positive('Must be more than 0'),
  account: z.string().min(1, 'Choose where the money went'),
  date: z.coerce.date().optional(),
  note: z.string().trim().max(300, 'Keep the note under 300 characters').optional(),
  /** A refund before PostEx has billed every parcel: an admin only, and the reason is required. */
  early: z.boolean().optional(),
  reason: z.string().trim().max(300, 'Keep the reason under 300 characters').optional()
});

/** A refund: the same fields, and the one choice that ends a waiting exchange by paying its credit back. */
export const orderRefundSchema = orderMoneySchema.extend({
  dropExchange: z.boolean().optional()
});

/** A failed delivery attempt — the reason from a fixed list, and an optional note. */
export const orderAttemptSchema = z.object({
  reason: z.enum(Object.values(ATTEMPT_REASONS), { error: 'Choose why it failed' }),
  note: z.string().trim().max(200, 'Keep the note under 200 characters').optional()
});

/** A person marks a hand-tracked parcel as coming back. The note is optional ("customer refused", "rider said"). */
export const orderComingBackSchema = z.object({
  note: z
    .string()
    .trim()
    .max(200, 'Keep the note under 200 characters')
    .optional()
    .transform(v => v || undefined)
});

export const orderTrackingSchema = z.object({
  trackingId: z.string().optional(),
  /** The person confirmed a number that looks like another courier's. */
  confirmOtherCourier: z.boolean().optional(),
  courierSaidUnknown: z.boolean().optional(),
  checkCourier: z.boolean().optional()
});

/** A number asked about before it is saved; `courier` defaults to the order's. */
export const orderTrackingCheckSchema = z.object({
  trackingId: z.string().trim().max(40, 'Keep the tracking number under 40 characters').optional(),
  courier: z
    .string()
    .regex(/^[0-9a-fA-F]{24}$/, 'Choose the courier')
    .optional()
});

export const orderCreditSchema = z.object({
  amount: z.coerce.number().positive('Must be more than 0'),
  early: z.boolean().optional(),
  reason: z.string().trim().max(300, 'Keep the reason under 300 characters').optional()
});

/** An admin waives the courier-cost deductions on an order (a faulty item, say). The reason is kept. */
export const orderWaiveCostsSchema = z.object({
  reason: z.string().trim().min(3, 'Say why the deductions are waived').max(300)
});

/** Paid for (what, how much, from where, to whom) — or taken from the material store. */
export const customCostSchema = z.union([
  z.object({
    description: z.string().trim().min(1, 'Describe the cost').max(200),
    amount: z.coerce.number().positive('Must be more than 0'),
    account: z.string().min(1, 'Choose where the money came from'),
    // Money that leaves must have someone receiving it, so the supplier's Khata can show it.
    party: z.string().min(1, 'Choose who you paid')
  }),
  z.object({
    material: z.string().min(1, 'Choose the material'),
    materialQty: z.coerce.number().positive('Enter how much')
  })
]);

/**
 * Why a delivery attempt failed — logged on a parcel that is still out, so the
 * courier report can tell "delivered first time" from "took several tries".
 */
export const ATTEMPT_REASONS = {
  NOT_AVAILABLE: 'not-available',
  REFUSED: 'refused',
  WRONG_ADDRESS: 'wrong-address',
  UNREACHABLE: 'unreachable',
  // The customer asked for it to come another day — a delay, counted apart from a refusal.
  RESCHEDULED: 'rescheduled',
  OTHER: 'other'
};

/** Where an order can originate — the order's `source`, for channel analytics. */
export const SALES_CHANNELS = {
  SHOPIFY: 'shopify',
  FACEBOOK: 'facebook',
  INSTAGRAM: 'instagram',
  TIKTOK: 'tiktok',
  WHATSAPP: 'whatsapp',
  WALK_IN: 'walk-in',
  OTHER: 'other'
};

/** Product line a business sells. */
export const BUSINESS_CATEGORIES = {
  CLOTHING: 'clothing',
  COSMETICS: 'cosmetics',
  OTHER: 'other'
};

/**
 * Which courier costs an exchange's customer pays (`Order.exchangeCostRule`, set on the replacement when it is made).
 * NEW_PARCEL (from 2026-11-26): the price difference + the REPLACEMENT parcel's own cost (and a swap's billed
 * reversal) — the original parcel's delivery and COD tax are the normal cost of that sale, which the business always
 * bears. A replacement with no rule was made under the old rule (both parcels) and keeps it.
 */
export const EXCHANGE_COST_RULE = {
  NEW_PARCEL: 'new-parcel'
};

/** Order fulfillment lifecycle. Payment is a separate axis (see PAYMENT_STATUS). */
export const ORDER_STATUS = {
  // Every new order starts here: it has been taken and is waiting for the confirmation call.
  CREATED: 'created',
  // Called, but the customer did not answer — try again. (Older orders: simply not yet confirmed.)
  PENDING: 'pending',
  // Taken now for a later date (`Order.bookedFor`): stock and any advance are held, and an alert
  // fires when the date arrives. Works like pending/confirmed until it is released or dispatched.
  BOOKED: 'booked',
  CONFIRMED: 'confirmed',
  DISPATCHED: 'dispatched',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
  RETURNED: 'returned',
  // Set only by the exchange endpoint — the original order whose goods came back
  // and were swapped for a linked replacement order. Not a manual transition.
  EXCHANGED: 'exchanged',
  // Set only by the refund-return endpoint — delivered, then sent back by the
  // customer for their money. The goods are back in stock; what they paid is
  // owed back, less what was kept (delivery charge and tax, normally).
  REFUNDED: 'refunded',
  // Set only by the void endpoint (utils/voidOrder.js) — an order recorded by mistake, taken back as if it never happened:
  // every entry it made is reversed, its stock is put right and the record stays (never deleted), greyed, with its reason.
  VOIDED: 'voided'
};

/** Allowed fulfillment transitions. Terminal states have no exits. */
export const ORDER_TRANSITIONS = {
  created: ['pending', 'confirmed', 'dispatched', 'booked', 'cancelled'],
  pending: ['confirmed', 'dispatched', 'booked', 'cancelled'],
  confirmed: ['dispatched', 'booked', 'cancelled'],
  booked: ['created', 'pending', 'confirmed', 'dispatched', 'cancelled'],
  // A return means the customer refused the parcel, so it can only happen while
  // it is still out for delivery. Once delivered (the customer took it), the
  // only thing left is payment — delivered is terminal on the fulfillment axis.
  dispatched: ['delivered', 'returned'],
  delivered: [],
  // A cancelled order can be reopened — as a new order to call again
  cancelled: ['created'],
  returned: [],
  refunded: [],
  // Reached only through POST /orders/:id/void, never by a status change.
  voided: []
};

/** Statuses whose stock is held out of inventory (decremented). */
export const STOCK_HELD_STATUSES = [
  'created',
  'pending',
  'booked',
  'confirmed',
  'dispatched',
  'delivered'
];

/** Before the parcel leaves: the order can still be edited and takes advances and custom costs. */
export const BEFORE_DISPATCH = [
  ORDER_STATUS.CREATED,
  ORDER_STATUS.PENDING,
  ORDER_STATUS.BOOKED,
  ORDER_STATUS.CONFIRMED
];

/** Payment axis — tracked independently of fulfillment. */
export const PAYMENT_STATUS = {
  UNPAID: 'unpaid',
  PAID: 'paid'
};

export const EXPENSE_CATEGORIES = {
  RETURN_DELIVERY: 'return-delivery',
  OTHER: 'other'
};

// ── Accounting ────────────────────────────────────────────────────────────

/** The five account classes of double-entry bookkeeping. */
export const ACCOUNT_TYPES = {
  ASSET: 'asset',
  LIABILITY: 'liability',
  EQUITY: 'equity',
  INCOME: 'income',
  EXPENSE: 'expense'
};

/**
 * The side an account increases on. Assets and expenses grow with debits;
 * liabilities, equity and income grow with credits. Used to present a party or
 * account balance as a positive number in the right direction.
 */
export const NORMAL_BALANCE = {
  [ACCOUNT_TYPES.ASSET]: 'debit',
  [ACCOUNT_TYPES.EXPENSE]: 'debit',
  [ACCOUNT_TYPES.LIABILITY]: 'credit',
  [ACCOUNT_TYPES.EQUITY]: 'credit',
  [ACCOUNT_TYPES.INCOME]: 'credit'
};

/**
 * Which courier's paper a courier party is for. PostEx and TCS have receipts / statements we can read; `other` is a
 * courier whose money is recorded by hand (a courier invoice). Set when it is connected, or chosen when it is added.
 */
export const COURIER_SERVICES = {
  POSTEX: 'postex',
  TCS: 'tcs',
  OTHER: 'other'
};

/**
 * Kinds of party (subsidiary ledger). Every running-account contact is a party,
 * so all balances — who we owe and who owes us — live in one place.
 */
export const PARTY_TYPES = {
  SUPPLIER: 'supplier',
  RESELLER: 'reseller',
  EMPLOYEE: 'employee',
  // A courier account: COD it holds, and any advance we've paid it, all tracked
  // as one party so every balance lives in one place.
  COURIER: 'courier',
  // A walk-in / direct-sale buyer we extend credit to. When a counter sale is
  // left unpaid, the balance owed is sub-ledgered here so we know who owes us.
  CUSTOMER: 'customer',
  // A lender (a bank or a person we borrowed from). Loan Payable is sub-ledgered
  // to it, so each loan has its own statement — principal, installments, balance.
  LENDER: 'lender'
};

/** What posted a journal entry — for traceability and idempotency. */
export const JOURNAL_SOURCES = {
  MANUAL: 'manual',
  CAPITAL: 'capital',
  EXPENSE: 'expense',
  PAYMENT: 'payment',
  SALARY: 'salary',
  BATCH: 'batch',
  ORDER: 'order',
  CONSIGNMENT: 'consignment',
  OPENING: 'opening',
  // Capital-side flows with their own guided record types.
  ASSET: 'asset',
  LOAN: 'loan',
  DEPRECIATION: 'depreciation',
  // Year-end close: sweeps income/expense into retained earnings.
  CLOSING: 'closing',
  // A customer's advance on an order, and money paid back to them.
  ORDER_ADVANCE: 'order-advance',
  ORDER_REFUND: 'order-refund',
  // Material bought for an order's custom work, and where it went at the outcome.
  CUSTOM_COST: 'custom-cost',
  // A courier's invoice: the COD it paid and the charges it billed, by parcel.
  COURIER_INVOICE: 'courier-invoice',
  // Money that arrived for an invoice, recorded after the invoice itself (an old invoice that never said where it went).
  COURIER_INVOICE_MONEY: 'courier-invoice-money',
  // A PostEx receipt (CPR) added to the courier's wallet: what PostEx actually paid and charged, by parcel.
  COURIER_RECEIPT: 'courier-receipt',
  // TCS's own payment figures recorded by themselves (utils/tcsPayouts.js) — kept apart from the paper statement.
  COURIER_PAYMENT: 'courier-payment',
  // Money moved between two of the business's own places (cash to bank, a
  // partner handing over what they collected, …) — no income or cost.
  TRANSFER: 'transfer',
  // Raw material bought into stock, or written off / found at a count.
  MATERIAL: 'material',
  // Finished goods bought from a supplier, and any of them sent back.
  GOODS_RECEIPT: 'goods-receipt',
  // A fixed asset sold or thrown away (the purchase is `asset`).
  ASSET_SALE: 'asset-sale'
};

/** Where a fixed asset stands. */
export const ASSET_STATUS = {
  IN_USE: 'in-use',
  SOLD: 'sold',
  THROWN_AWAY: 'thrown-away'
};

/**
 * Where money physically sits. Every money account is one of these, so the cash
 * book and home screen can group them, and each can be checked against its own
 * statement (the drawer count, the bank statement, the wallet history).
 */
/** The tabs of the courier's wallet list. "upcoming" is everything the courier has not yet paid or taken off. */
export const COURIER_WALLET_TABS = ['all', 'paid', 'upcoming', 'charges'];

export const MONEY_KINDS = {
  CASH: 'cash',
  BANK: 'bank',
  WALLET: 'wallet'
};

/** How a request names a partner as the place money went to or came from. */
export const PARTNER_MONEY_PREFIX = 'partner:';

/** In-app notification kinds — drive the bell's icon/colour on the client. */
export const NOTIFICATION_TYPES = {
  NEW_ORDER: 'new-order',
  ORDER_PAID: 'order-paid',
  LOW_STOCK: 'low-stock',
  BOOKING_DUE: 'booking-due',
  // The courier says a parcel was delivered / returned — a person confirms it.
  COURIER_READY: 'courier-ready',
  // A parcel needs a look: a failed delivery try, or the courier holding it for review.
  COURIER_ISSUE: 'courier-issue',
  // The courier lists a city again that it had refused — held orders can be booked.
  COURIER_CITY_OPEN: 'courier-city-open',
  // The courier paid a batch of parcels into its wallet (the expected amount).
  COURIER_PAID: 'courier-paid',
  // A Shopify order could not be brought in by itself (an unknown product, a payment taken online…).
  SHOPIFY_ATTENTION: 'shopify-attention'
};

/** Name of the protected, full-access role created by the seeder. */
export const ADMIN_ROLE_NAME = 'Admin';
/** The predefined role for the boss of a business (see utils/presetRoles.js). */
export const BUSINESS_OWNER_ROLE_NAME = 'Business Owner';

/** How a raw material is counted. Quantities may be fractional (2.5 metres). */
export const MATERIAL_UNITS = [
  'piece',
  'metre',
  'yard',
  'cone',
  'kg',
  'gram',
  'litre',
  'bottle',
  'packet',
  'roll',
  'dozen',
  'set'
];

/**
 * A business logo is stored as a base64 `data:` URL. 150 KB of image is about a third
 * more characters once encoded (plus the `data:image/...;base64,` prefix).
 */
export const LOGO_MAX_BYTES = 150 * 1024;
export const LOGO_MAX_CHARS = Math.ceil((LOGO_MAX_BYTES * 4) / 3) + 64;

/**
 * What `AccessLog` records a person opening (`middlewares/logAccess.js`) — every place customers' personal data is shown or
 * leaves the app: an order or customer, a list of them, a customer's history, the suggestions on the order form, an export,
 * and the courier slips (they carry name, phone and address).
 */
export const ACCESS_KINDS = [
  'order',
  'order-list',
  'customer',
  'customer-list',
  'customer-history',
  'customer-suggest',
  'customer-export',
  'airway-bill',
  'airway-bills',
  'parcel-preview',
  // A courier wallet's parcel list: each row names the customer.
  'courier-wallet'
];

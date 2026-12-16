# CLAUDE.md — B Ledger Backend

House standard for this API. **§1–§10 are the rules to follow** (§10 is how
money moves through the books). §11 is the honest list of what is still missing.

Project: digitalizing a multi-business e-commerce operation (Shopify stores,
social pages and WhatsApp) — replacing manual Google Sheets with one system
that tracks orders, payments, expenses and per-business profit/loss.

---

## 1. Stack & Runtime

| Concern   | Choice                                                                       |
| --------- | ---------------------------------------------------------------------------- |
| Runtime   | Node 24 LTS, ESM (`"type": "module"` — `.js` extensions required in imports) |
| Framework | Express 5                                                                    |
| Database  | MongoDB / Mongoose 9                                                         |
| Auth      | JWT, `Authorization: Bearer <token>`                                         |
| Authz     | Role permission grid + per-user overrides (§6)                               |
| Realtime  | Socket.io, JWT handshake, room per business                                  |
| Push      | `web-push` (VAPID) for PWA background notifications                          |
| Docs      | `swagger-jsdoc` + `swagger-ui-express` at `/api-docs`                        |
| Mail      | Nodemailer (SMTP)                                                            |
| Logging   | `pino` + `pino-http` — JSON in prod, pretty in dev, request ids, redaction   |
| Hardening | `helmet`, `hpp`, `express-rate-limit`, `express-xss-sanitizer`, `cors`       |

Env is loaded by Node itself (`node --env-file=.env`) — **no `dotenv`**.

```bash
npm run dev           # node --watch (restarts on change)
npm start             # production
npm run seed          # create Admin role + first admin (reads SEED_ADMIN_*)
```

---

## 2. Folder Structure

```
backend/
├── server.js              # Composition root: middleware order, mount, listen
├── seeder.js              # CLI: -i import / -d destroy
├── config/
│   ├── db.js
│   ├── env.js             # fail-fast env validation, imported first in server.js
│   └── swagger.js         # OpenAPI definition + shared component schemas
├── models/                # PascalCase, singular
├── controllers/           # <resource>Controller.js — request handling only
├── routes/                # filename = mount path; Swagger JSDoc lives here
├── middlewares/           # auth, permissions, advancedResults, validate, errors
├── schemas/               # Zod request-body and query schemas (paired with validate / validateQuery)
├── utils/                 # permissions registry, helpers, singletons, and the
│                          #   money rules: ledger, orderPosting, partyPosting,
│                          #   courierInvoice, cashbook (see §10)
├── templates/emails/      # HTML email builders
├── test/                  # node:test suites (+ test/helpers/db.js)
└── public/                # static assets
```

**Layering:** `routes → middlewares → controllers → (models | utils)`.
Controllers never import controllers. Models never import controllers.

A `services/` folder returns when there is real third-party I/O (Shopify sync,
WhatsApp API). Anything that talks to an external system goes there, never in a
controller.

---

## 3. Naming

### 3.1 Files

**camelCase throughout, no dot-suffixes.** The parent directory already states
the role, so `user.controller.js` inside `controllers/` is redundant.

| Layer       | Convention                 | Example                                                |
| ----------- | -------------------------- | ------------------------------------------------------ |
| Models      | `PascalCase`, singular     | `User.js`, `Business.js`, `Role.js`                    |
| Controllers | `camelCase` + `Controller` | `userController.js`, `businessController.js`           |
| Routes      | **filename = mount path**  | `/users` → `users.js`, `/businesses` → `businesses.js` |
| Middlewares | `camelCase`                | `permissions.js`, `advancedResults.js`                 |
| Utils       | `camelCase`                | `permissions.js`, `errorResponse.js`, `cors.js`        |
| Services    | `camelCase` + `Service`    | `shopifyService.js`                                    |

The route rule is mechanical: whatever string appears in `router.use(...)` in
`routes/index.js` is the filename. No singular-vs-plural debate.

### 3.2 Code

- Variables, functions, schema fields: `camelCase`.
- Schema consts: `PascalCase` + `Schema` (`BusinessSchema`).
- Shared enums: `SCREAMING_SNAKE_CASE` in `utils/constants.js`, referenced from
  schema `enum:` arrays. **Never inline a magic string in a schema.**

### 3.3 Handler names

```
getBusinesses    GET    /businesses        (list)
getBusiness      GET    /businesses/:id    (single)
createBusiness   POST   /businesses
updateBusiness   PUT    /businesses/:id
deleteBusiness   DELETE /businesses/:id
```

### 3.4 URLs

Base `/api/v1`. Resources plural and kebab-case. Non-CRUD actions are
sub-paths (`/roles/registry`).

---

## 4. Mongoose Conventions

```js
const ThingSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Please add a name'], // message = user-facing sentence
      trim: true,
      maxlength: [100, 'Name can not be more than 100 characters']
    },
    business: {
      // ref fields named for the model
      type: mongoose.Schema.ObjectId,
      ref: 'Business',
      required: [true, 'Please select a business']
    },
    createdBy: { type: mongoose.Schema.ObjectId, ref: 'User', required: true },
    updatedBy: { type: mongoose.Schema.ObjectId, ref: 'User' }
  },
  { timestamps: true }
);
```

1. **Every validation message is a user-facing sentence** — `errorHandler`
   surfaces them verbatim.
2. **`{ timestamps: true }`** — never hand-roll `createdAt`.
3. **`createdBy` / `updatedBy` on every owned resource.** Stamped automatically
   by `protect` (§5.1) — controllers never set them.
4. **`business` ref on every transactional model.** This is what makes
   `scope: 'own'` work (§6.3). Orders, payments and expenses all carry it.
5. Secrets use `select: false` and must be re-requested: `.select('+password')`.
6. Indexes declared next to the schema, before `mongoose.model()`.

### Current models

| Model             | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `User`            | Account, one `role` ref, optional `permissionOverrides`, `assignedBusinesses`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `Role`            | Named permission grid; `fullAccess` + `isSystem` on Admin                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `Category`        | Product category (Clothing, Lehnga, Shoes…) with its own size menu (`variantOptions`). Shared by every business that lists it. Deletion is blocked while any business lists it (`categories`) or any article is in it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `Business`        | One brand/storefront and its channels, plus the per-business FBR `codTax` profile. **The scoping anchor for all authorization.** `categories` (1–20, **the first is the default**) is what it sells; the single `category` is a **deprecated mirror of `categories[0]`**, kept in step by a validate hook for older app versions, and is removed in the contract round                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `Partner`         | An owner/partner — an **equity** stake (NOT a trade party), with a profit-share `%`. Owns a dedicated equity account (`capitalAccount`) so their capital sits in the balance sheet's Equity section on its own. Investments credit it, drawings debit it, and profit is allocated to it by share at distribution. Balance derived from that account, never stored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `Party`           | A contact with a running account, scoped to a `business` — `supplier`, `reseller`, `employee`, **`courier`**, **`customer`**, or **`lender`** (Loan Payable is sub-ledgered to a lender for a per-loan statement). Balance is derived from the journal lines tagged to it, never stored. A courier party carries an `accountId`; orders reference it and COD is sub-ledgered to it. A `customer` party is a walk-in buyer we've extended credit to: an unpaid counter sale's balance is sub-ledgered to it, so its outstanding amount shows on one statement. An `employee`'s salary owed **and** any advance they hold share one account (Salaries Payable) — negative = we owe them, positive = they hold an advance                                                                                                                                                                                                                                                                                                                      |
| `Product`         | Stock, scoped to a `business`. **`category` is one of the business's `categories`**: chosen on create/update, or the business's first when left out; checked by the model (`utils/businessCategories.js`) only when new, missing or changed, so stock and price saves on older articles never trip on it. Its size menu is that category's. **Every price/stock/barcode lives on an embedded `variant`** — a simple product is one variant with no options; a variant product has one per size (free labels). Auto `articleNumber` (4-char) + per-SKU `barcode` (12-digit)                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `Order`           | Scoped to a `business`. Sequential `orderNumber` (via `Counter`). Line items snapshot `productName`/`variantLabel`/`unitCost` at order time. **Two independent status axes**: `status` (fulfillment) and `paymentStatus` (unpaid→paid). Money derived: `total` = Σ items, `codAmount` = total − `advanceAmount`. Stock is **held** while the order is open and leaves the shelf at **dispatch** (§10.16); cancel gives it back, a return restores it. A delivery order picks its `courier` (a courier party) and `trackingId` **at dispatch**; the courier's charge is taken **at the outcome** — `deliveryChargePaisa` on delivery, `returnChargePaisa` on a return or exchange pickup (§10.1). `paidPaisa` records part-payments of a credit counter sale; `courierSettlement` links an order whose COD a courier invoice paid (§10.2). A **walk-in** (`source: 'walk-in'`) is a counter sale: born `delivered`, no courier, no COD taxes — `advanceAmount` is cash taken now and any balance is credit sub-ledgered to a `customerParty` |
| `Brand`           | A brand a business sells under ("Qam Style"), **per business**, never shared. Optional on an article and on an order line (§10.15). `nameKey` makes one brand of every spelling; hidden (`isActive: false`), never deleted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `Customer`        | Per-business, unique by `phone`. **Upserted from every order**, never created via a form — dedupes repeat buyers into a contact list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `Expense`         | Per-business spend. Auto-created on a return (the courier's return charge), or added manually. The expense side of P&L                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `Counter`         | Atomic named sequences (`getNextSequence`). Powers the order number — never "count + 1" (races)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ProductionBatch` | A multi-variant production run that builds an article's cost from **itemized cost lines** (cloth/tailor/packing), each funded from cash/bank or **on credit to a supplier**. Per-variant independent stock/cost with a moving-average cost; closing posts Inventory + payables, itemized under the article                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `Consignment`     | Sale-or-return goods out with a **reseller** — a header with many lines, each tracking issued/returned/kept. Goods stay yours (Goods-on-Approval at cost) until kept (then a sale) or returned. A second money axis (`billedPaisa`/`paidPaisa`) tracks what the reseller owes vs has paid                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `Account`         | One line of the per-business **chart of accounts** (`code`, `name`, `type`, derived `normalBalance`). Seeded from a standard chart on first use (`chartOfAccounts.js`); per-partner capital accounts are added dynamically                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `JournalEntry`    | A balanced **double-entry** posting — both sides in `lines[]` (`account`, optional `party`/`product`/`batch`/`label`, `debitPaisa`/`creditPaisa`). The pre-validate hook **rejects unbalanced entries**. `source.kind` traces what posted it (order, consignment, capital, loan, asset, `courier-settlement`…)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `FixedAsset`      | One thing bought to keep and use (a light stand): `name`, `costPaisa`, `boughtOn`, the `purchaseEntry` that bought it, this item's share of depreciation, `status` (`in-use` / `sold` / `thrown-away`) and its `sale` (price, where it came in, the entry, the gain or loss). Lets a sale book the gain/loss itself (§10.13)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `PeriodLock`      | Freezes entries dated on/before a cutoff so reported history can't change after the fact                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `Notification`    | In-app notification (new order, order paid, low stock) — drives the header bell                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `AccessLog`       | One time a person opened customers' personal data (who, kind, business, record, IP, when) — never the data itself. Kept 365 days (TTL), Admin-only, untouched by a reset (§10.17)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

---

## 5. Middleware

`server.js` order — **this order is load-bearing**:

```
helmet → cors → swagger → json/urlencoded → xss → hpp
→ pino-http → rateLimit → static → /api/v1/health
→ /api/v1 routes → 404 → errorHandler
```

Helmet is first so everything below is covered. Swagger sits before the
sanitizers, which rewrite the request in ways its UI does not expect.

`server.js` also sets `query parser: extended` — Express 5's default parser is
"simple" (flat `qty[gte]` keys), so this pins Express 4's qs behaviour that
`advancedResults` (§5.3) and the `$`-operator stripping rely on.

### 5.1 `auth.js` — `protect`

Verifies the Bearer token, loads the user **with `role` populated** (`can()`
needs the grid on every request), rejects inactive accounts, requires a live device session (`sid`; a token
without one is refused), refuses a person with a temporary password (403) on every route but `GET /auth/me`,
`PUT /auth/updatepassword` and `GET /auth/logout` (the socket handshake too), and stamps audit fields:

```js
if (req.method === 'POST') req.body.createdBy = req.user.id;
else if (['PUT', 'PATCH'].includes(req.method)) req.body.updatedBy = req.user.id;
```

Stamping _after_ auth means a client cannot forge these via the body.

### 5.2 `permissions.js` — `can()` and `loadScoped()`

The authorization layer. See §6.

### 5.3 `advancedResults(model, populate, searchFields)`

Standard list endpoint; sets `res.advancedResults`.

| Query param          | Behaviour                                           |
| -------------------- | --------------------------------------------------- |
| `?search=ali`        | escaped, case-insensitive `$or` over `searchFields` |
| `?select=name,email` | projection                                          |
| `?sort=-createdAt`   | sort (default `-createdAt -_id`, newest first)      |
| `?page=2&limit=10`   | pagination (default 10, at most 100)                |
| `?qty[gte]=20`       | operator mapping → `$gte` (`gt gte lt lte in` only) |

It **fails closed**: if `req.accessFilter` is undefined — meaning the route
never called `can()` — it throws instead of listing every row. This is the net
for the classic "someone forgot the guard" bug.

Client-supplied `$` operators are stripped, and the scope filter is merged with
`$and` (not spread, which would let a client `_id` overwrite the scope).

The filter itself is `utils/listFilter.js` `buildListFilter(query, accessFilter, searchFields)` — the
operator stripping, search `$or`, `field[op]` mapping and scope `$and` — so any route that must walk the
**same** filtered list (the order page's previous / next) gets exactly the list's rows. `advancedResults` sorts by `-createdAt -_id` by default, so every order is total: two rows made in the same
millisecond never come back in either order. `utils/pageSize.js` is the one page size (`PAGE_SIZE` 10,
`MAX_PAGE_SIZE` 100, `pageLimit`); hand-written lists use it and add `_id` as their last sort key.

**Previous / next order** — `GET /orders/:id/neighbours` (`orders:read`, scoped; `loadScoped` runs before
`hideVoided` so a taken-back order finds its place when the list is filtered to Taken back). It takes the
list's own query and returns `{ prev, next }`, each `{ _id, orderNumber }` or null, by **cursor** on
`(createdAt, _id)`: two `limit(1)` walks of the `{ business, createdAt, _id }` index, never a count, skip or
populate. A cursor (not an index into a loaded page) is why it works past page 25, after a reload, and when the
order has just left the filter. It returns no customer data, so it has no `logAccess`; a client must not
prefetch the neighbours' details, because each `GET /orders/:id` is an access-log row.

### 5.3.1 Do not hand-write CRUD controllers

`utils/crudController.js` builds the five standard handlers. Extracted once
roles, businesses and categories all needed the same ones — the "second real
duplication" threshold in §5.3.

```js
const handlers = createCrudHandlers({
  model: Business,
  populate: { path: 'categories', select: 'name status' },
  protectedFields: ['fullAccess'], // stripped from body
  beforeDelete: blockIfReferencedBy(Business, 'categories', 'business')
});

export const { getAll: getBusinesses, create: createBusiness /* … */ } = handlers;
```

It assumes the route chain already ran `can()` → `advancedResults` /
`loadScoped`, so the handlers never re-fetch or re-authorize.

**`blockIfReferencedBy` is not optional for reference data.** Deleting a
category out from under the businesses using it leaves documents whose ref will
not populate and reports that quietly undercount. Blocking is louder and far
cheaper than cascading.

When a doc is referenced from **more than one** model (a Category is used by
both Business and Product), compose the guards — the first block hit wins:

```js
beforeDelete: blockIfAnyReference([
  blockIfReferencedBy(Business, 'categories', 'business'),
  blockIfReferencedBy(Product, 'category', 'article'),
]),
```

**Embed value-objects that have no life of their own.** A product's variants are
edited only through their product and never queried alone, so they are an embedded
sub-schema, not a collection — no CRUD, no cascade. Reserve a ref + its own model
for things that are queried or owned independently.

Anything genuinely unusual should be a hand-written controller rather than
another option on the factory. The order flow (stock reservation, customer
upsert, sequential number) is the example — see `orderController.js`.

### 5.3.2 Concurrency: mutate contended state atomically

Never read-check-then-write a value two requests can race on (stock is the
case that matters). Use a **conditional update** so the database enforces the
invariant in one operation — see `utils/stock.js`:

```js
Product.updateOne(
  { _id, variants: { $elemMatch: { _id: variantId, stock: { $gte: qty } } } },
  { $inc: { 'variants.$.stock': -qty } }
); // modifiedCount 0 ⇒ not enough stock, reject
```

Two subtleties, both learned the hard way:

- **`$elemMatch` is mandatory** when matching two conditions on the same array
  element. Written as separate `variants._id` / `variants.stock` clauses, Mongo
  may satisfy them with _different_ elements and the positional `$` decrements
  the wrong one — silent overselling.
- The dev database is **standalone (no transactions)**, so a multi-step
  mutation that fails partway is unwound by hand (reserve each line; on any
  failure, release the ones already taken). Never leave a partial deduction.

### 5.4 `asyncHandler`

Every async controller is wrapped. `try/catch` in a controller only for
genuinely optional side effects (notifications).

### 5.5 `errorHandler`

Terminal. Maps `CastError` → 404, `11000` → 400 (naming the field),
`ValidationError` → 400, JWT errors → 401. Logs stack traces for 5xx only.
Always emits `{ success: false, error }`.

---

## 6. Authorization Model

**The most important section. Read before touching any route.**

### 6.1 Shape

A permission is `resource:action`, plus a `scope` for reads.

- **Resources** are declared in `utils/permissions.js` — the server-side
  registry. The admin UI renders its checkbox grid from
  `GET /roles/registry`. The frontend never invents resource names; an unknown
  one fails schema validation rather than silently matching nothing.
- **Actions**: `read`, `create`, `update`, `delete`. Four, not "read/write" —
  "can add but cannot delete" is the single most common real requirement and
  a two-state flag cannot express it.
- **Scopes**: `all` (every row) or `own` (rows belonging to the user's
  `assignedBusinesses`). Forced to `all` for non-scopable resources.

### 6.2 Resolution order

```
Admin (role.fullAccess) ──────────────► allow everything, stop
                │ no
                ▼
role.permissions  →  apply grant overrides  →  apply deny overrides
                                                   (deny always wins)
```

`fullAccess` is checked **before** any grid lookup, so an admin can never be
locked out by a mis-ticked checkbox. It is not settable through the API — only
the seeder creates it, and `isSystem` blocks editing or deleting that role.

Per-user `permissionOverrides` are the escape hatch for "Ali is a Dispatcher
but should also see reports" without cloning a whole role.

### 6.3 Enforcement

Every protected route declares what it needs. This is the only place
authorization is decided:

```js
router
  .route('/')
  .get(can('businesses', 'read'), advancedResults(Business, null, ['name']), getBusinesses)
  .post(can('businesses', 'create'), createBusiness);

router
  .route('/:id')
  .get(can('businesses', 'read'), loadScoped(Business), getBusiness)
  .put(can('businesses', 'update'), loadScoped(Business), updateBusiness);
```

`can()` sets `req.permissionScope` and `req.accessFilter` (`{}` for scope
`all`). `advancedResults` merges the filter into list queries; `loadScoped`
applies the same filter to a single document and caches it on `req.resource`,
so controllers never re-query.

`loadScoped` returns **404, not 403**, for out-of-scope records — a 403 would
confirm that another business's record exists.

### 6.4 Accountant tools are their own resource

Everyday users are not accountants (see §10). The raw tools — `POST
/finance/manual` (a debit/credit General entry), `/finance/depreciation` and
`/finance/close` — are gated by the **`accounting`** resource, not `journal`.
Admins have it through `fullAccess`; nobody else does unless a role is given
"Accountant tools". Everyday money goes through the named endpoints (expense,
salary, party transactions…) whose double entry is fixed in code.

**Locking the books** (`PeriodLock`, `/finance/period-lock`) is an accountant act too: **lock = `accounting:create`, unlock =
`accounting:delete`** (reading the lock stays `journal:read`). A lock runs through the **end of a Pakistan day**, whichever
instant is sent, and can not go earlier than the current one; nothing dated on or before it can be posted or reversed
(`postEntry`), and the refusal names the Pakistan day. A **system-dated** entry — a PostEx receipt's payout day — that falls
in a locked week is not refused: `openDateFor` (`utils/ledger.js`) puts it on the first open moment (the start of the
Pakistan day after the lock) and its memo says when it was really paid; a hand-entered date is never moved.

### 6.4b Picking is not seeing — lookups

A task often needs to _choose_ something that lives in a resource the person must not _browse_. A
dispatcher picks a courier; an order taker picks the account an advance went into. If the only
way to fill that box is the resource's own list, the role must be given the whole resource — and
`GET /parties` carries every party's balance, `GET /finance/money-accounts` every bank balance.
(Found 2026-10-25: a dispatcher given Khata access to find a courier could read the whole Khata.)

So a picker gets its own narrow endpoint that returns only what choosing needs — never a balance,
note or statement — and is allowed by the permission for the **task**, not the resource:

| Endpoint                             | Returns                                                                   | Allowed with                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `GET /parties/lookup?type=`          | name, phone, account id, `booksWithService`, a courier's `courierService` | `parties:read`, or the task's permission per type (`utils/partyLookup.js`)                   |
| `GET /businesses/lookup`, `/:id`     | name, logo, colour (and, by id, categories with sizes)                    | any signed-in user, own businesses only (all for Admin); the deliberate exception to `can()` |
| `GET /finance/money-accounts/lookup` | account/partner names, no balances                                        | `journal:read`, `orders:create`, `orders:update`                                             |

Rules for a new picker: add the lookup beside the resource, put the permission table in code, keep
the scope check (own business only, 404 outside it), return no money, test that a role with only the
task permission can pick and can **not** browse. Never widen a list endpoint to serve a picker.

### 6.5 Rules

1. Every protected route calls `can()`. No exceptions.
2. Never check `user.role.name === 'X'` in a controller. Roles are data.
3. New resource ⇒ add it to the registry in the **same commit** as its model
   and routes. Never register something with no endpoints.
4. `fullAccess` and `isSystem` are stripped from request bodies in the role
   controller. Keep it that way.

---

## 7. Controllers

Doc block, envelope, guard clauses:

```js
/**
 * @desc      Get single business
 * @route     GET /api/v1/businesses/:id
 * @access    Private (businesses:read — scoped)
 */
export const getBusiness = asyncHandler(async (req, res, next) => {
  res.status(200).json({ success: true, data: req.resource });
});
```

Response envelope — `success` always first, never a bare array:

```js
{ success: true, count, total, pagination: { next, prev }, data: [...] }  // list
{ success: true, data: {...} }                                            // single
{ success: true, data: {} }                                               // delete
{ success: false, error: 'Message' }                                      // error
```

Status codes: `200` read/update, `201` create, `400` validation, `401` unauth,
`403` no permission, `404` missing or out of scope, `429` rate limited.

Errors: `return next(new ErrorResponse(msg, code))` inside a request;
`throw new ErrorResponse(...)` inside a helper. **Never `res.status(500)` by
hand.** `ErrorResponse` takes a **list** too (a refused PostEx receipt or TCS statement, a form with several
mistakes): it keeps it as `error.errors`, `errorHandler` answers `error: [...]` (root §4.1 allows an array), and the message joins
the lines. A reader's problem lines use the paper's own words (`utils/couriers/problems.js`: `paperWords`, and `limitProblems` keeps
5 of a long run of per-parcel lines plus "…and N more parcels").

---

## 8. Route Files

```js
// 1. imports: express → middlewares → model → controller
const router = express.Router();

// 2. public routes FIRST (before protect, and before /:id)
router.get('/public', getPublicThings);

// 3. auth gate
router.use(protect);

// 4. literal paths before parameterised ones
router.get('/registry', can('roles', 'read'), getRegistry);

// 5. Swagger JSDoc immediately above the route it documents
router.route('/').get(can('things', 'read'), advancedResults(Thing), getThings);
router.route('/:id').get(can('things', 'read'), loadScoped(Thing), getThing);
```

Chain order is always `can() → loadScoped()/advancedResults() → controller`.

---

## 9. Adding a Resource — Checklist

1. `models/Thing.js` — `timestamps`, `business` ref, `createdBy`/`updatedBy`.
2. **`utils/permissions.js`** — register `things` with its `ownFilter`, a plain
   `description`, and a `can` phrase for **every action a route will require**
   (the Roles screen shows these to non-technical admins).
   _Do this first; the middleware 500s on an unregistered resource, and
   `test/permissionDescriptions.test.js` fails if a route needs an action with no
   phrase._
3. `controllers/thingController.js` — five handlers, `asyncHandler`-wrapped.
4. `routes/things.js` — `protect`, then `can()` on every route.
5. `routes/index.js` — `router.use('/things', thingRoutes)`.
6. `config/swagger.js` — add `components.schemas.Thing`.
7. Swagger JSDoc above each route.

---

## 10. Money Flows

The people using this system think like **DigiKhata users** — "who owes whom,
how much cash do I have" — not like accountants. So the rule is: **the books are
full double-entry, but no request ever asks the user for a debit, a credit or an
account.** Each flow below is a named action whose posting is fixed in code, and
each lives in one util so the accounting is auditable in one place.

### 10.1 Order outcomes — charges usually come later, on the invoice

The courier bills by weight, city and what happened, and only tells you on its
weekly invoice. So the outcome takes the charge **only if it is already known**;
left out, it stays **open** (`deliveryChargePaisa` / `returnChargePaisa` unset)
until an invoice bills it (§10.2). `utils/orderPosting.js`:

| Step       | Takes                                     | Books                                                                                                                                                                                |
| ---------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| dispatched | courier + **tracking id** (both required) | nothing                                                                                                                                                                              |
| delivered  | delivery charge (optional, may be 0)      | sale + COGS; COD net of fee + FBR taxes to COD-receivable [courier]. A fee larger than the COD (a **prepaid** order) leaves a _credit_ there — the courier keeps it out of other COD |
| returned   | return charge (optional, may be 0)        | sale reversed; Dr Return charges / **Cr COD-receivable [courier]** — couriers deduct charges from COD, so cash never moves                                                           |
| exchanged  | pickup charge (optional, may be 0)        | the sale becomes customer **credit** for the replacement; COD, delivery fee and taxes stand (§10.2b)                                                                                 |

### 10.2 Courier invoice

A courier pays weekly against an invoice listing parcels by tracking id. Each
parcel has **two things settled independently** — its COD and its charge(s) —
because TCS bills a parcel's charge one week and pays its COD the next.
`utils/courierInvoice.js` (`POST /parties/:id/courier-invoices`):

- **Open items** (`GET /parties/:id/courier-items`): a delivered unpaid COD; a
  delivery charge unset on a delivered/exchanged order; a return charge unset on
  a returned/exchanged order.
- **One entry**: Dr the money account (what arrived, if anything) + Dr Delivery /
  Return charges per parcel, Cr COD-receivable [courier] (received + charges).
  Ticked CODs become paid (`courierSettlement` = the entry); charges are stored
  on the orders with their entry. A shortfall simply stays on the courier's
  balance.
- **The money goes into the courier's OWN wallet, always** (`invoiceMoneyAccount`): any other `account` is refused ("Courier money
  goes into <courier> wallet first. Use Move money when it reaches your bank."), and a COD may not be ticked with nothing paid out
  when the invoice expects money (400 "This invoice pays Rs X for N parcels. Enter what <courier> paid out."): that left parcels
  Paid with no money behind them and the Khata counting what was already paid. A charges-only week may bring nothing.
- **Past invoices and "Money arrived"** (Round 26, `listCourierInvoices`, `recordInvoiceMoney`). `GET /parties/:id/courier-invoices`
  (`journal:read`) lists them newest first with where each one's money went and `moneyMissing` (COD parcels marked paid with NO money
  recorded — an old invoice) or `short` (less arrived than it says; a short payment stays on the Khata and the invoice is still
  the record, so a later receipt shows its parcels as `elsewhere` and only `moneyMissing` makes a paper wait). `POST /parties/:id/courier-invoices/:invoiceId/money` (`journal:create`) records money that arrived for one: Dr the
  chosen account (a bank, cash, or THIS courier's wallet) / Cr COD receivable [courier], source **`courier-invoice-money`** (its own
  kind, in `BOOKS_REVERSIBLE`: reversing it only takes the money off the invoice, never reopens the parcels). Once only per
  `clientRef`; refused above the invoice's total unless `allowOver`; dated a Pakistan day; a locked week refuses. It sets
  `courierSettlement` on parcels that have none. The invoice's own entry can not be reversed while money recorded for it stands.
- **Invoice number is optional** (a TCS week can have none). When one is typed it is unique per courier (partial index); the per-parcel checks stop double settling either way.
- **Reversing** the entry reopens its CODs and charges and frees the number
  (`undoCourierInvoice`). An order paid this way can't be marked unpaid, and a
  courier order is never marked paid by hand.
- The P&L returns `unbilledCharges`: parcels in the period whose charge is
  still open — profit is provisional until they're billed.

### 10.2a Customer advances and refunds

The payment screenshot is money in the books **the day it arrives**, not at
delivery. `utils/customerMoney.js` (`POST /orders/:id/advances`, `/refunds`,
`DELETE /orders/:id/customer-money/:rowId`):

- **Advance**: Dr the money account (or a partner) / Cr **Advances from
  customers** (2300, liability). Each is a row in `order.customerMoney`;
  `advanceAmount` is their net (advances − refunds).
- **COD rule**: `codAmount` = total − advance **until dispatch, then frozen** —
  the courier collects what it printed. An advance after dispatch doesn't touch
  the COD; it becomes `refundDuePaisa`.
- **Delivery** uses (total − COD) from the liability instead of cash. Anything
  held beyond that is refund due; a cancelled / returned / exchanged order owes
  back everything held.
- **Refund**: Dr Advances from customers / Cr money, at most the refund due.
- **Keep as credit** (`POST /orders/:id/credit`, cancelled / returned only):
  Dr Advances from customers / Cr Accounts Receivable [customer party, upserted
  by phone] — the customer's khata shows what we owe them.
- **Reopen**: cancelled → pending re-reserves the stock; any money still held
  comes off the COD again.
- **Remove** (a mistake) reverses the row's entry — refused if the order would
  then hold less than the COD was reduced by. Such entries can't be reversed
  from the journal; they're undone on the order.
- A **counter sale** is different: its "paid now" goes into the sale itself,
  into `counterAccount`, with no liability.

### 10.2b Exchanges — the customer's payment becomes credit

An exchange never refunds and re-charges. `utils/exchange.js`. **The customer pays what the exchange adds**
(`utils/courierCosts.js`, §10.2b-3): the price difference + the **new** parcel's courier cost. The original parcel's
delivery charge and COD tax are the normal cost of that sale — a sale with no exchange bears them too — so they are not
charged again (owner's rule, 2026-11-26; before it, both parcels were charged).

- **Sale → credit**: Dr Sales / Cr Advances from customers (total). The order
  gets a `transfer-in` row for the COD part, since its advances were already
  held. The courier's COD receivable, delivery charge and FBR taxes are
  **untouched** — the courier did deliver and collect.
- **Goods back**: `releaseStock` + Dr Inventory / Cr COGS.
- **The replacement is a new order**, made on the order form:
  - it holds stock items and/or custom work (including made from scratch), the
    courier chosen for it, and the customer's details (which may be new);
  - it carries the credit: a `transfer-in` row on it and a `transfer-out` on
    the original — rows only, no entry;
  - its COD is the difference; if it costs less, the excess is a refund due.
- **Return first** (`/exchange-return`, then `/exchange-replacement`) does
  sale → credit and goods back together.
  - The customer sends it on a courier of their choice, at their cost. Its name
    and tracking number are kept for reference (`returnShipping.courierName`,
    `reversalTrackingId`).
  - `returnChargePaisa = 0`: it is never on our invoice.
- **Swap at the door** (`/swap`, then `/receive-return`): sale → credit and the
  replacement at once. Stock is reserved first, and the credit entry is undone
  if creating fails.
  - The replacement keeps the original's courier (`isSwap`), because it swaps
    both parcels in one visit. The schema takes no courier, and dispatching it
    with another courier is refused.
  - It carries no COD: a difference the customer owes is paid to us directly
    (`differenceAccount`) and booked as an advance on the replacement. The swap
    is refused until that account is given.
  - Our courier handles the reversal on its own tracking number
    (`reversalTrackingId`, searchable).
  - Its charge is billed on the invoice, or closed at 0 with "No charge" when
    the old item is received.
  - `awaitingReturn` stays set until the old item is received.
- **Counter sales** aren't exchanged here — only courier parcels.
- **Exchanging only SOME items** (Round 16 — order #0204 had two items and the customer swapped one). `exchange-return`,
  `swap` and `exchange-quote` take `lines` (`[{ line, quantity }]`, quote: `lines=<lineId>:<qty>,…`). Left out, or covering
  every piece of an order nothing has gone back from, it is the whole-order flow above, unchanged. Otherwise:
  - the order stays **Delivered** and `exchangedFor` is **not** set (it means the whole order was swapped); the swapped
    pieces' price — only theirs — becomes the credit (`creditPieces`: Dr Sales / Cr Advances, a `transfer-in` row, and
    `returnedItems` rows with `forExchange`). The rest was kept and stays sold;
  - **return first**: stock returns at once (`takeBackPieces`); the rows wait for a replacement
    (`pendingExchangeRows`). `exchange-replacement` is allowed on a Delivered order that has pending rows, carries exactly
    their credit (`partialCreditFor`) and a `transfer-out` on the original (`markPartialCreditMoved`) points each row at it;
  - **swap**: the credit is posted at once and the rows are `stockPending`; `receive-return` then puts only those pieces
    back on the shelf (`takeBackPieces`). If creating the replacement fails the credit entry and rows are undone;
  - the rest can be exchanged later (even every remaining piece); a line can't go back more than is left.
    `partialReturn` (a refund of some items) is the same steps (`pickLines`, `creditPieces`, `takeBackPieces`), unchanged.
- **The delivery charge for the new parcel — three choices** (Round 16b; `exchange-return` → `exchange-replacement`, `swap`,
  and `exchange-quote?charge=`). **Usual** (neither field): the estimate, as above. **Agreed** (`deliveryCharge`, rupees, more
  than 0): the customer pays the price difference plus exactly that. **Free** (`freeCourier` + a required `freeReason`): the
  shop pays the courier, the customer pays only the difference, the replacement's costs are waived (`waiveExchangeCosts`) and
  the reason is on the timeline. Agreed with free is a 400 ("Choose one").
  - **Agreed, item came back first:** COD = the difference + the charge, rounded **up to the rupee** (the number written on the
    parcel). **Agreed, swap:** COD is **always 0** (the rider collects nothing, and PostEx's own rule for a reversal); the customer
    pays `max(0, difference + charge)` to us in advance (`differenceAccount`, required when something is due).
  - **Booked once, at creation** (`agreedKeep` → `applyExchangeKeep`): Dr Advances / Cr Charges kept (4100) for what covers the
    courier's expected cost (delivery charge, plus the COD tax on a COD) / Cr **Delivery charged to customers (4200)** for the
    rest — the shop's extra income. A charge **below** the cost books only what was charged; the shop bears the gap (the real
    charge reaches profit when PostEx bills it). `courierCosts` is marked settled at once, so **nothing waits for PostEx** and a
    cheaper replacement (difference less the charge) is payable immediately. Cancelling the replacement releases it
    (`undoExchangeCosts`) like the usual rule.
  - Worked (original delivery charge Rs 268.25, tax 4 %): same price, agreed 500 → COD 500, 4100 288.25, 4200 211.75; agreed 200
    → COD 200, 4100 200, shop bears 76.25; 16,000 → 20,000 agreed 300 → COD 4,300; 16,000 → 11,000 agreed 300 → COD 0, Rs 4,700
    owed back at once; swap, same price, agreed 500 → pays 500 before it goes, 4100 268.25, 4200 231.75. `test/exchangeScenarios.test.js`.
  - If that replacement is later cancelled after delivery the extra is not refunded automatically — a person does it.
  - **A swap's leftover credit** (Hotfix 2026-12-03, order #0751). The old order's whole credit counts, so a swap for a cheaper item
    leaves money over (15,200 → 15,000 leaves 200), and by default that counts toward the delivery charge (agreed 700 → the customer
    sends 500). The system only knows the old order's total, not that 200 of it was the first parcel's delivery charge, so the person
    chooses: **`keepLeftover`** (swap body; quote `?keepLeftover=true`; refused with a free delivery, ignored when nothing is left) works
    the charge out against the price alone (the customer sends the full 700) and `keepLeftoverCredit` posts Dr Advances / Cr Delivery
    charged to customers (4200) for the leftover, as a `kept` row "Leftover credit kept by the shop" — so the order holds exactly its
    total, nothing is owed back, and a cancel or return gives it back (`undoExchangeCosts` with the delivery charge, or
    `releaseLeftoverCredit` when nothing else was kept). The exchange quote reports
    `leftover` and `keepsLeftover`. **`GET /orders/:id/refund-quote`** adds `exchangeCharge` (`{ charge, agreed, fromCredit, paidDirect,
leftoverKept }`) for a replacement whose charge was booked at creation, else null — display only, no figure changes.
- **A waiting exchange's credit is not a refund** (Round 16b). While some items came back for an exchange and no replacement has carried
  their credit (`pendingExchangeRows`), the order holds a **credit**. A plain refund of it is refused ("This is credit for a
  replacement…"); `POST /orders/:id/refunds` with `dropExchange: true` pays back **exactly** that credit and ends the exchange (the
  rows get `dropped`), after which no replacement can take it. Without this a person could refund it and still send the replacement.
- **One exchange at a time** (`assertPartlyReturnable`): a partial exchange, swap or refund of some items is refused while an earlier
  one is waiting for its replacement, or while a swap's old item has not been received.
- **A swap is booked at PostEx as a `Replacement`** (`parcelFor`, `orderType`) with COD 0, so the rider takes the old parcel back in
  the same visit; `parcelProblems` refuses a swap with a COD. The parcel preview says so in words (`parcelType`). A swap on a **TCS**
  courier is refused (no such type there); a courier tracked by hand is allowed. PostEx has no sandbox: check the first one on its portal.

### 10.2b-3 The courier's costs are recovered (`utils/courierCosts.js`)

One parcel costs its **delivery charge (shipping + GST)** plus the **COD tax on that parcel's COD only** (the business's
`codTax` WHT + sales tax, the "4 %"). An advance paid to us directly carries no courier tax — that is what PostEx deducts.
`parcelCost` takes the best figure: PostEx's own **receipt** row (`courierBooking.cprNumber`, matched by order or tracking
number), then a **courier invoice** (a `deliveryChargeEntry` / `courierSettlement` from a `courier-invoice` or
`courier-receipt` entry) — both **final** — then the status check's figure (`tracking`, not final), then an estimate.
`costsFor(order, { asRefund, pickupBy })` lists every cost as plain lines for a refund (own parcel + our pickup when
`returnShipping.by = 'us'`) or a replacement (its own parcel — nothing if cancelled, its return charge if returned —
and a swap's reversal if PostEx billed one). **`Order.exchangeCostRule`** says which rule a replacement was made under:
`new-parcel` (`EXCHANGE_COST_RULE.NEW_PARCEL`, every replacement from 2026-11-26) charges only that; absent = made before,
under the old rule, which also charged **the original's parcel** — kept for those, so a quote already given never changes. Old-rule replacements not yet dispatched were re-worked once (`reprice:exchanges`, since removed).

- **Payout waits for PostEx.** `recordRefund` and `keepAsCredit` call `settleCourierCosts` first on a refunded order or a
  replacement: if any line is not final the payout is refused ("PostEx has not billed #… yet"). An **admin** may pay
  early on the estimate (`early` + a `reason`), or **waive** the deductions (`POST /orders/:id/courier-costs/waive`,
  reason required) — both kept on `order.courierCosts`. Settling posts ONE entry (Dr Advances from customers / Cr Charges
  kept from refunds) with a `kept` customer-money row per line, **once** (`courierCosts.settledAt`).
- **Exchange at creation** (`exchangeKeep`, used by `makeReplacement`, `swapOrder` and
  `GET /orders/:id/exchange-quote?total=&swap=`): `diff` = replacement total − the credit carried; `F` = the
  replacement's delivery charge (estimated as the original's — 0 when that is not known yet); `base = diff + F`.
  - `base ≤ 0`: the customer is owed money; nothing is kept now, the costs come off the payout once PostEx has billed the
    new parcel (16,000 → 12,000 with 268.25: 4,000 − 268.25 = **3,731.75**).
  - `base > 0`, **return first**: the replacement's COD is `grossUpCod(base)` — whole rupees, covering the 4 % on the COD
    itself — and `COD − diff` is kept back from the credit at once (`applyExchangeKeep`, `courierCosts.exchange`), so the
    COD carries it (same price 16,000 → COD **280**; 15,000 → 15,300 → **592**; 200 cheaper → 72). **A swap at the door** collects nothing, so
    the customer pays `base` (the difference + the costs, no tax on a zero COD) directly (`differenceAccount`), and `F` is
    kept back. The replacement's parcel is an **estimate**: the business absorbs any later gap, nothing is re-posted.
  - A replacement **cancelled or returned** before it is delivered gives its kept costs back (`undoExchangeCosts` reverses
    the entry); the payout then works out the real costs. Reopening a cancelled replacement does not re-keep them.
- `postOrderSale` balances a COD above the order's total (costs riding on the COD) by crediting the excess to Advances.
- Old refunds and exchanges (no `courierCosts`) are never recomputed.

### 10.2b-2 Refund after delivery (`utils/refundReturn.js`)

A delivered order sent back for the customer's money: status **refunded**.

- It starts like an exchange: the sale becomes credit, and the goods go back to
  stock.
- **Courier costs kept back** (§10.2b-3): nothing is typed in any more. At payout the parcel's delivery charge and
  the COD tax (and our pickup, when `returnBy` is `us`) come off what the customer paid — Dr Advances / Cr Charges kept
  from refunds (4100), a `kept` customer-money row per cost. `GET /orders/:id/refund-quote` (rupees) lists them, whether
  each is final, and the net refund.
- **Return shipping — `returnShipping.by`:**
  - `customer` (normal): their own courier, named for reference only. Setting
    `returnChargePaisa = 0` means it never waits on our invoice. Our agreed share
    of their shipping is Dr Return charges / Cr Advances, a `shipping` row that
    adds to the refund.
  - `us`: a pickup on our courier, left open for its invoice; its charge is a
    courier cost deducted from the refund at payout.
- The rest is the refund due, paid with the order's **Refund paid** (or kept as
  credit).
- `kept` / `shipping` rows can't be removed on their own.
- Exchanged and refunded parcels were still delivered, so their COD and delivery
  charge stay open on the courier invoice until settled (`DELIVERED_ONCE`).

### 10.2c Custom work and its material

- **Custom work lines** (`order.customWork`) add to the total. A negative price is
  a reduction ("no dupatta"), 0 is a free change, and the total can't go below 0.
  Made-from-scratch work needs no stock item.
- **Material bought for it** (`/custom-costs`, needs "See costs & profit";
  pending or confirmed only):
  - when spent: Dr Custom work in progress (1330) / Cr money;
  - or **from the material store** (`material` + `materialQty`): Dr 1330 / Cr Raw
    materials (1340) at the average — no money moves; removing it puts the stock
    back at what it was taken at;
  - at delivery: moves to COGS;
  - on cancel or return of a **made-from-scratch** order: never a loss. Each piece
    goes into stock as its own product (`customized: true`), named and priced
    in the cancel / return / refund dialog (`utils/scratchStock.js`).
    - Accounting: Dr Inventory / Cr Custom WIP, or Cr COGS if the order was
      already delivered.
    - A second piece with the same name joins the first as more stock.
    - Reopening takes it back out, and is refused if the piece has been sold
      since.
  - on cancel or return of other custom work (an alteration on a stock item):
    written off (5130), and reopening reverses the write-off.
- These entries are undone on the order, never from the journal.

### 10.2d Raw materials — bought in bulk, stock until used

Dye, thread cones, lace and ready embroidered pieces are often bought before
any article exists. They are **stock, not an expense**, so they hit profit only
once, when the article made from them sells.

- **Buy** (`POST /materials/:id/purchases`): Dr Raw materials (1340) / Cr money
  or the supplier's payable. No profit effect.
  - **Paid now with a named supplier** books four lines: Dr Raw materials /
    Cr payable (bill) / Dr payable (paid) / Cr money. Their Khata shows both
    rows and the balance is unchanged.
- **A batch uses it** (a cost line with `material` + `materialQty`):
  - while the batch is a draft, the amount is only an estimate at today's average;
  - at close the stock is taken, and the amount is fixed at that moment's
    average;
  - the close entry credits 1340 instead of money.
  - All or nothing: if one material is short, nothing is taken and the batch
    stays open.
- **Waste / shelf count** (`/adjust`): the difference goes to Material wasted or
  lost (5140), in either direction. This is the only way materials reach profit
  directly.
- **Valuation** is moving average. `Material.valuePaisa` stores the total, not a
  unit cost, so the last unit out takes exactly what is left.
- **Invariant:** Σ `valuePaisa` = the 1340 balance. All stock changes go through
  `utils/materials.js` (optimistic writes, so two closes can't both take the last
  cone).
- **Undo:** only a material's latest purchase or adjustment can be undone, on the
  material. Material entries are never reversed from the journal.
- **Correcting a closed batch** keeps its material lines exactly as they were (§10.2i).
- **Draft batches are shown, not held** (Round 27). `utils/materialHolds.js` works out what open drafts will use, on read and
  never stored: the list gives `onDrafts`, a material also `draftBatches` (ten, plus `moreDrafts`), a batch's material
  `onOtherDrafts`. Free to use (`stock − onDrafts`) is worked out on the screen and may be negative. A draft never reserves:
  closing stays first come, first served, all or nothing. Do not turn this into a hold without deciding to.
- **Permission:** `materials` covers quantities. Prices are cost fields, hidden
  without "See costs & profit".
- **Counted once — enforced.** What goods cost to make has exactly one way into
  profit, through the article. Material is bought into 1340 (Raw materials page,
  or "Material for stock" on a Shop expense or a supplier bill in Khata);
  tailoring goes on the batch. The everyday expense and supplier-bill paths
  refuse Raw Material (5100) and Tailoring (5110) — `PRODUCTION_COST_CODES`.
  Those accounts stay for history and accountant entries only.

### 10.2f Reversing from a person's Khata (`utils/khataReverse.js`)

**The statement is newest first and loads by "older than this"** (Round 27): `GET /parties/:id/statement/entries?before=&limit=`
(`subledgerPage`, `utils/ledger.js`) orders by the entry's day, then when it was recorded (then `_id` and line), and each row carries
`balanceAfter` (the balance now less everything newer). `data.nextCursor` is opaque and null at the end; there is no count.
Partners have the same at `GET /partners/:id/statement`. The older `GET /parties/:id/statement` and `getPartner.rows` stay for phones
still running the old app and are removed in the next round.

`POST /parties/:id/entries/:entryId/reverse` (`journal:create`). Only what the
Khata itself creates is reversible here: sources `payment`, `expense`,
`salary`, `loan` and `opening` (`KHATA_REVERSIBLE`).

- Order, courier-invoice, material, batch and consignment entries are refused
  with the place to undo them (`reverseMessage`) — those records must stay in
  step with the books.
- A reversal can't be reversed, and an entry can't be reversed twice. The
  original stays in the history.
- **Books (the journal) is an allow-list too** (`BOOKS_REVERSIBLE`, `canReverseInBooks`; Hotfix 2026-12-03).
  `POST /finance/journal/:id/reverse` reverses only entries no record owns — `manual`, `capital`, `expense`, `payment`,
  `salary`, `loan`, `opening`, `transfer`, `depreciation`, `asset`, `asset-sale`, `courier-invoice`, `courier-receipt` and
  `closing` (the year-end close has no other undo) — and refuses the rest with where to undo them (`reverseMessage`), so a
  goods receipt's bill, an order's sale, a batch or a reseller handover can no longer be reversed from here and leave the
  stock and the books out of step (receipt #0025). A new source kind is refused until it is added deliberately. The journal
  list gives each row `canReverse` and `reverseHint` (null for a reversal and for one already reversed).
- **Credit customer payment:** reversing takes it back off their counter sales,
  newest first (`unallocateCustomerPayment`), marking a sale unpaid again once
  it is no longer covered.
- **Loan taken:** can't be reversed while part of it is repaid — reverse the
  repayments first.
- The statement rows carry `isReversal`, `reversed` and `canReverse`.

### 10.2g Stitching — pieces move between sizes of one product

A batch may name `sourceVariantId` (e.g. Unstitched). Closing it takes every
line's quantity out of that size instead of adding new stock.

- Each line gets a server-written **from-stock** cost line (`fromStock`),
  priced at the source's average cost. It posts **nothing** — stock moved from
  one size to another, so nothing was spent. A client-sent `fromStock` line is
  ignored.
- Only the other costs (tailor, lace from materials) post. A stitch with none
  posts no entry at all.
- The target size's cost = moved cost + stitching cost, per piece, averaged into
  its stock. The source size's cost doesn't change.
- **Close order matters:** the source is reduced (a conditional, atomic update)
  _before_ the product document is loaded, because that document is saved at the
  end and an earlier copy would write the source's old stock back. Any later
  failure puts the pieces (and any material) back.
- Correcting a closed stitch keeps its from-stock lines exactly as they closed, and changes costs only — no quantity change and no take-back yet (§10.2i).

- **Only a business that stitches may stitch** (Round 24). `Business.stitchesSizes` (absent = work it out): `stitchesSizesOf`
  (`utils/businessCategories.js`) returns the field when it is set, else true when one of the business's categories has a size matching
  `/unstitch/i`. `createBatch` (and `updateBatch` when a draft starts to stitch) with a `sourceVariantId` is refused for a business that does
  not, in words that point to **Sent a different size** on the order (§10.18). A draft or closed batch that already stitches is untouched. `GET
/businesses/:id` returns the resolved value as `stitchesSizes`; the update accepts `true`, `false` or `null` (let the categories decide). The
  frontend mirrors the rule in `lib/businessCategories.ts` — change both.

### 10.2i Correcting and taking back a closed production batch (Round 24, `utils/batchMoney.js`, `utils/batchTakeBack.js`)

A closed batch used to be fixable only for costs, only by an Admin, and a wrong quantity meant "delete and redo" — but a closed batch can not be
deleted. Now anyone holding **Production batches → Delete** (the Admin and the Business Owner preset; its phrase reads "remove a draft batch, or
correct or take back a closed one") may correct it or take it back. Nothing is edited in place: a posted batch is corrected by a reversal plus a new
posting, dated **today**, and the record keeps who did it and why (`corrections[]`, `takenBack`).

- **Correct** (`PUT /production/:id` on a closed batch, `userCan(req.user, 'production', 'delete')`, a `reason` of 3 to 300 characters required).
  The sizes are the batch's own (none added or dropped — "take it back and enter it again"); quantity, costs and each size's **sale price** may change.
  A stitched batch (`sourceVariantId`) may change costs only. Material and from-stock lines stay as they closed.
- **The money**, per size (`correctionMoney`). `Q0, C0` the old quantity and total cost, `Q1, C1` the new, `free` the size's `stock`:
  `gone = Q0 − min(free, Q0)` (pieces sold or held for orders — their cost was copied onto the order), `soldShare = round(gone × (C1/Q1 − C0/Q0))`
  to Cost of Goods Sold, `inventoryMove = (C1 − C0) − soldShare` to the size's value. They add up to `C1 − C0` to the paisa. Lowering a quantity by `d` needs `stock ≥ d` unless `canOversell` ("you can lower it by at most N", or "is already N short"); pieces on orders are `reserved`, never free.
- **The sale price** set here is the **article's** price for new orders. Orders already taken keep theirs.
- **Refused before anything is written:** not allowed, taken back, no reason, sizes added or dropped, a stitched quantity change, material changed, a size lowered below what is free (**unless it may be sold when out of stock, §10.8: then it goes below zero like an order, noted as `shortAfter`**), **nothing changed**, today in a locked week (checked first, so no reversal is posted and then fails to re-post).
- **Order of writes** (no transactions): claim `correctingAt` (409 if another correction or take-back is running; stale after 10 minutes) → reverse the close
  entry → post the corrected close → post one true-up for the summed `soldShare` → per size `changeVariant` (`utils/stock.js`, the optimistic stock + average
  cost write that goods-received also uses; **never** a load-and-`save()` of the product, which could write stale stock over an order that dispatched in
  between) → set the changed sale prices → save the batch with its `corrections[]` entry. On any failure the sizes are put back with the exact inverse write,
  the prices restored, the entries just made deleted (nothing else has seen them) and the claim released. `batchDeps.changeVariant` lets a test fail half-way.
- **Take back** (`GET /production/:id/take-back-preview`, `POST /production/:id/take-back { reason }`, both `production:delete`, scoped): for a batch entered in the
  wrong size or article. Allowed only while every piece is still free to sell. It reverses **every not-yet-reversed entry the batch made** (the close, any
  corrected close), takes each size's pieces off with the value they carried (re-averaging what is left, cost 0 when nothing is), puts the material back
  (and removes the batch's `use` lines from each material's history, as an order's custom cost does) and sets `status: 'taken-back'`. The article and its price stay.
  Refused in words when: it is not closed, already taken back, stitched ("can't be taken back yet"), any size has fewer free than the batch's quantity ("N of these
  pieces are sold or on orders — correct the quantity instead"), a "Cost correction on units already sold" entry exists ("Some of this batch was sold — correct it
  instead"), or today is locked. Same claim, same unwind. The preview returns plain facts (`sizes`, `money`, `materials`) or the `refusal`.
- **Finding a batch** (Batch search round). Every batch has a `batchNumber` (`"0012"`), **per business**, given at create from the atomic sequence `batch:<business>` in the pre-save hook, never changed and never taken from the body (a partial unique index on `{ business, batchNumber }`; a batch made before numbers has none). Old batches were numbered once (`number:batches`, since removed). `GET /production?search=` is handled by `middlewares/batchSearch.js` (after `can()`, before `advancedResults`): the text (trimmed, 60 characters) matches an article's name or article number (any part, any case, escaped, at most 500 articles, looked up inside the same business scope) or the batch number (`12`, `#12` and `0012` all find `0012`), turned into a filter on `req.accessFilter`; it replaces `req.query` as a whole because Express 5 re-reads it on every access (as `brandNone` does). `?status=` and `?product=` are the list's ordinary filters. `utils/batchList.js` holds the list's lean projection.
- A taken-back batch still lists, with its status; `deleteBatch` is unchanged (drafts only). Not built: changing a stitched batch's quantity or taking it back,
  adding or dropping a size, taking back a batch some of whose pieces were sold (correct it instead), changing the material a closed batch used.

### 10.2h Supplier goods — bought outright, sent back if unsold (`utils/goodsReceipt.js`)

Finished goods delivered by a supplier (`/goods-receipts`, resource
`goodsReceipts`). No purchase-order step: it records what actually arrived.

| Step                         | Posting                                                          |
| ---------------------------- | ---------------------------------------------------------------- |
| Goods arrive                 | Dr Inventory (1300) / Cr Payables (2000) [supplier] — the bill   |
| Paid now (optional, ≤ total) | Dr Payables [supplier] / Cr the chosen money account             |
| Send pieces back             | Dr Payables [supplier] / Cr Inventory, at the **receipt's** cost |

- **The Khata shows both rows** when paid now (Bill and Paid), so the balance is
  what is still owed — the same shape as a paid-now material purchase. A delivery
  is not an expense: it reaches profit only when the article sells (COGS).
- **A line is an existing size** (`product`, `variantId`, `quantity`, `unitCost`)
  or **a new article** (`newProduct` with its sizes, prices and quantities), which is
  created with its generated article number in the same step. Stock goes up with
  the usual moving-average cost (`weightedAverageCost`).
- **A send-back is credited at what the supplier billed**, not today's average, and
  removes exactly that value from the size's stock before re-averaging the rest
  (nothing left ⇒ cost 0) — so the Inventory account and Σ stock × cost move
  together. Each line is capped at what arrived, less what already went, **and**
  at what is on the shelf: sold pieces can not go back. The shelf is looked at
  **before** anything posts, so a refused send-back leaves nothing in the Khata.
- **If the supplier was already paid**, a send-back leaves their balance negative
  ("they owe us"); the money coming back is recorded with **You got** in their
  Khata — there is no separate refund flow.
- **Undo** (`POST /goods-receipts/:id/undo`) only while nothing was sent back and
  every size still holds what arrived. It claims the receipt first (received →
  reversed, atomically, so two undos can't both run), takes the stock back, then
  reverses the entry; any failure releases the claim and restores the stock. An
  article the delivery created **stays, at zero stock** — deleting products is a
  separate feature.
- **Correct the price** (`POST /goods-receipts/:id/correct-cost`, `goodsReceipts:update` **and** `costs:read`; Hotfix 2026-12-03,
  `correctReceiptCost`). The supplier's per-piece price was typed wrong — **stock never moves**, and it works whether or not the
  pieces are sold. Body `{ lines: [{ line, unitCost }], reason }`. The supplier's bill moves by the difference on the pieces
  **kept** (`quantity − quantityReturned`; what went back was credited at the old price against the old bill, so those cancel).
  Where the difference goes depends on where the pieces are now (`onShelf = min(kept, max(0, stock))`, the delivery page's own
  reading): the on-shelf share → **Inventory**, and the size's average cost moves with it; the already-gone share → **Cost of
  Goods Sold** (their cost was taken at the old price), the size's cost untouched. One entry, dated today, source
  `goods-receipt` (so Books and Khata can't reverse it), Payables ← the sum; a lowered price is the mirror. Each correction is
  kept on `receipt.corrections` (`reason`, per-line from → to, `differencePaisa`, `entry`, `by`); the lines' `unitCostPaisa` and
  `totalCostPaisa` carry the latest, so a later send-back credits at the corrected price. Refused: an undone delivery, one whose
  bill was reversed in Books, a line not on it, nothing changed, a locked week. A corrected delivery can no longer be **deleted** (undo
  reverses only the original bill and would leave the correction owed) — send the pieces back instead. Same order of writes as above (entry first,
  then the average cost, all undone on failure). The share is approximate when a size is also fed by another delivery.
- **Stock writes are optimistic** (`changeVariant`): the write only lands if the
  size's stock and cost are still what was read, and `totalStock` is moved in
  the same write. The receipt itself has `optimisticConcurrency`, so two
  send-backs racing on one receipt can't both count the same pieces; the loser is
  unwound (entry reversed, stock restored).
- **Order of writes:** the entry first (a locked period refuses before any stock
  moves), then the shelf; on any failure everything is undone — never goods in
  the books but not on the shelf, or the reverse.
- **Khata can't reverse these entries** (`reverseMessage`: "Undo this on the goods
  receipt"). **Costs:** `unitCostPaisa`, `totalCostPaisa`, `paidNowPaisa` and
  `valuePaisa` are stripped for anyone without "See costs" (`hideCosts`).
- **Don't also enter finished goods as a Shop expense** — that counts the cost
  twice. (Raw materials and tailoring have a refusal for this, §10.2d; finished
  goods do not.)

### 10.2e Opening balances (`utils/opening.js`)

What the business already had and owed the day it starts on B Ledger. It was
earned or spent before, so it never moves cash or this period's profit. Every
opening posts against **Opening balances (3200, equity)**:

- **Khata** (`POST /parties/:id/opening`, `owesUs`, optional `note` ≤ 120 — what it was for, on the memo and the Khata row): the person's own running
  account against 3200.
  - Accounts by type: supplier → AP, reseller/customer → AR, employee →
    Salaries payable, courier → COD receivable, lender → Loan payable.
  - A lender can only be owed.
- **Opening stock:** a batch cost line with `fund: 'opening'` (`opening: true`)
  credits 3200 instead of money.
- **Material on the shelf:** a material purchase with `opening: true` credits 3200.
- **Cash and bank** go in as capital ("Owner put money in"), not here.
- The Getting started step `opening` ticks once any entry touches 3200.

### 10.3 Party transactions — "You gave" / "You got"

`POST /parties/:id/transactions` — the DigiKhata action. The party's **type**
picks the account (`utils/partyPosting.js`):

| Party              | gave                                                     | got                                                                                                                                                       |
| ------------------ | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| supplier           | payment (AP)                                             | a **bill** — requires `category` (an expense code), expense owed on AP; or `purpose: 'refund'` — **money back** from them (Dr money / Cr AP, no category) |
| reseller, customer | money given (AR)                                         | payment received (AR); a customer's is applied to its counter sales (§10.4)                                                                               |
| employee           | salary paid (§10.5), or `purpose: 'advance'`             | salary due; or `purpose: 'repay'` — an **advance paid back** (Dr money / Cr Salaries Payable, never more than they hold)                                  |
| lender             | principal repaid (≤ owed; interest via `/finance/loans`) | loan taken                                                                                                                                                |
| courier            | refused                                                  | refused — recorded on its invoice (§10.2)                                                                                                                 |

### 10.4 Credit counter sales

A walk-in left unpaid is owed by a `customer` party. A payment on the party is
applied to its unpaid counter sales **oldest first**, recorded per order in
`paidPaisa`; fully covered orders flip to paid. "Mark paid" on the order then
books only what is still owed. An order paid from the customer's account can't
be marked unpaid from the order (record a refund on the party instead).

### 10.5 Salary and advances

Both live on **Salaries Payable**, tagged to the employee — never tag the
salary _expense_, or a paid employee reads as owing us. `salaryLines`:

- **Salary due** (accrue): Dr Salaries / Cr Salaries Payable.
- **Salary paid**: clears what is owed **first**; only the rest is new expense —
  so accrue-then-pay books the salary once.
- **Advance**: Dr Salaries Payable / Cr Cash — not an expense. It nets off the
  next salary due, or is cut from a payment with `deductAdvance` (the expense is
  cash paid + advance cut; the cut can't exceed the advance held).

### 10.6 Cash book and the home numbers

`GET /finance/cashbook` is the Cash (or Bank) account's ledger for a range, read
as opening / in / out / closing — it can't disagree with the books. The client
sends its **local** day bounds. Rows run by Pakistan day, then by when each entry
was recorded (`recordedAt`) — a form's date is stored as midnight UTC, so the
stored time is not the time to show or sort by. `GET /finance/cashbook/entries` (Round 16) is the **paged** version for the
Khata-style cash book: newest first, `page`/`limit` (≤ 50), an optional `from`/`to`, a `summary` (`balanceNow`, and for a range `in`,
`out`, `opening`, `closing`) and a `balanceAfter` on every row — `closing − Σ(newer rows)`, the Σ of the earlier pages being one
aggregate (`utils/cashbook.js cashbookPage`), never a scan in memory. A courier wallet may be read. `GET /finance/summary` returns
cash, bank, to get, to give for the home screen. All need `journal:read`.

### 10.7 Courier performance (`utils/courierPerformance.js`) — counts, not money

`GET /finance/reports/courier-performance?business=&from=&to=&by=` (`reports:read`;
`by` = `courier` | `city` | `courier-city`; dates are Pakistan days, at most a
year). The measure is parcels **dispatched** in the range, per business — a
courier is a business's own party, so nothing is combined across businesses.

| Term                      | Definition                                                                                                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Delivered                 | status `delivered`, `refunded` or `exchanged` — the courier delivered; the customer sent it back **afterwards**                                                                                  |
| Returned                  | status `returned` (refused at the door, or brought back)                                                                                                                                         |
| In transit                | status `dispatched`                                                                                                                                                                              |
| Decided                   | delivered + returned                                                                                                                                                                             |
| Delivered % / Returned %  | over **decided** only                                                                                                                                                                            |
| Sent back by customer %   | (refunded + exchanged) ÷ delivered — **informational**; never ranks a courier, because the customer decides and no reason is recorded                                                            |
| Avg days                  | mean of `deliveredAt − dispatchedAt` over delivered parcels, weighted in the totals                                                                                                              |
| First-attempt %           | delivered parcels with **no** logged failed attempt ÷ delivered parcels where `attemptsTracked` is true; `null` when none are tracked                                                            |
| `tooFew`                  | decided under `MIN_DECIDED` (10) — a ratio on a handful of parcels is noise, and the UI says so                                                                                                  |
| `cancelledBeforeDispatch` | **one number for the period**, by `cancelledAt` — `cancelled` is only reachable from `pending`/`confirmed` (`ORDER_TRANSITIONS`), before a courier is chosen, so it can never be a courier's row |

- **Failed attempts** (`POST /orders/:id/attempts`, `orders:update`, dispatched
  parcels only) go in `Order.deliveryAttempts`; they change no status and book
  nothing. `attemptsTracked` is set at dispatch, so a parcel sent before this
  existed is never mistaken for a first-time delivery.
- **One city list.** `utils/cities.js` is the source of truth (`GET /system/cities`
  serves it to the order form). `normalizeCity` is a Mongoose **setter** on
  `Order.city` and `Customer.city` (so create, edit and update queries agree):
  listed names and known aliases become the listed name, anything else is only
  tidied into Title Case — never guessed. Old data was cleaned once
  (`backfill:cities`, since removed).
- A past period can still move: a parcel sent in September and refunded in
  November changes September's refunded count the next time the report runs.

### 10.9 Courier integration — PostEx books the parcel and reports back

A courier Party can be connected to its own service (`Party.integration`; PostEx today, TCS later behind the same adapter in `utils/couriers/`). **One key per courier, so one per business**, stored AES-256-GCM encrypted (`utils/secretBox.js`, master key `COURIER_SECRET_KEY` in env, never in the DB). The key is write-only: `select:false`, stripped from `toJSON`, redacted in logs, admin-only routes (`/parties/:id/connection`).

- **Dispatch** with `bookWithCourier` calls `bookParcel` (`utils/couriers/booking.js`): an atomic claim, the PostEx call, then the tracking number is saved on `order.courierBooking` before anything else can fail. A double tap makes one parcel; a refusal leaves the order where it was.
- **Status check** (`utils/courierSync.js`, every 10 min, in-process like the booking reminders, shown in `/health`) only **marks** `courierBooking.confirmable`. It never changes `order.status` — delivered posts revenue, COGS and stock and is terminal, so a person confirms.
- **Confirm** (`POST /orders/confirm-courier`, ≤ 50) runs the ordinary `updateOrderStatus` per order, filling the delivery/return charge with the courier's `fee + tax` when it reported one (otherwise blank → the courier invoice, §10.2). One order failing never stops the rest.
- The courier's fee/tax is **its delivery charge**, not the FBR COD withholding — check one settled parcel against the statement before trusting the prefill.
- Tests inject `courierDeps.fetchImpl`; no test can reach a real courier. `npm run postex:stages` is a read-only local check of a key (it lists the parcels and the stage each gets).

### 10.10 Round 8 rules — names, remarks, payees (2026-10-26)

- **Names follow the product until dispatch, then freeze** (`utils/orderNames.js`). A line's
  `productName` is a snapshot, but renaming a product renames it on orders in `pending | confirmed |
booked` (`renameOnOpenOrders`), and booking a parcel reads the **live** name for the slip and saves it
  on the order in the same write. Dispatched and later orders keep the name they sold under. The profit
  report shows the live name once per article.
- **The slip carries what the customer asked for.** `transactionNotes` = the dispatcher's
  `courierRemarks` (default: the order's **Customer note**, max 250), never the internal `note`. The
  booking saves `courierBooking.remarks` and `sentContents`, so the order can say what was given and warn
  when the note changed afterwards (PostEx can not update a booked parcel).
- **Preview before booking** — `GET /orders/:id/parcel-preview` calls the same `parcelFor` as the booking
  and sends nothing; it lists every problem in plain words.
- **A cost that is Paid names who was paid** (production batch costs and order custom-work costs). It posts
  the way goods-received "paid now" does — Dr cost / Cr Payables [supplier], then Dr Payables [supplier] /
  Cr the account — so the supplier's Khata shows the bill **and** the payment and ends at zero. An open
  draft with an unnamed paid cost can not close. "On credit" is unchanged.
- **Cancel a courier parcel** (`POST /orders/:id/courier-cancel`): `reopen: true` sends the order back to
  **Confirmed** (tracking and booking cleared, stock still held — dispatching posts nothing), otherwise it
  is returned with no charge. A parcel the courier already shows as cancelled does not block it.
- **Test and demo settings can not reach real data:** `POSTEX_BASE_URL` / `COURIER_SYNC_SECONDS` stop the
  server starting in production; tests refuse a database whose name lacks "test".

### 10.11 Round 9 rules (2026-10-29)

- **The order's activity log** (`Order.activity`, `utils/orderActivity.js`). `statusHistory` is only status
  steps; every other change after the order was taken — notes, the customer's request, a changed field
  (`updateOrder` logs one event per **changed** field with from → to), items, tracking, Shopify number,
  payment, advances/refunds, custom costs, booking — is one append-only event `{ kind, text, from, to, at,
by, system }`. `by` is the token's user, never the body; a system event (the courier check) has no `by`.
  A controller adds **one `logActivity` / `logTextChange` line before the `save()` it already does**, so the
  log and the change commit together; an unchanged value logs nothing; the log keeps the newest 300.
  `GET /orders/:id` returns a merged, newest-first **`timeline`** (status steps + activity) and **not** the
  raw array; `toJSON` strips `activity` from every other reply, and **cost events are dropped for a reader
  without `costs:read`** (their sentence holds the amount, which the route's field stripper cannot reach).
  Orders from before this release start empty — past edits were never recorded.

- **Sessions — "where you are signed in"** (`models/Session.js`, `utils/sessions.js`, `utils/userAgent.js`).
  One `Session` per device, created at sign-in; the refresh-token rows and the access token's `sid` claim
  point at it, and the refresh rotation keeps it. `protect` and the socket handshake check the session is
  still there (one indexed read), so deleting it signs that device out on its **next request**. Own
  endpoints (token user only; someone else's id is a 404): `GET /auth/sessions`, `DELETE
/auth/sessions/:id`, `POST /auth/sessions/sign-out-others`. **Logout is this device only**; a password
  change/reset removes every session and refresh token and starts a fresh one for the current device. A
  rotated refresh token coming back (`detectReuse`, via `Session.previousHashes`) is a copied cookie: that
  device's session is revoked — **except a lost response**: on a phone the refresh answer is sometimes lost after the
  server rotated, so the device asks again with the cookie it still has. Only the **newest** rotated token, within
  `REFRESH_REUSE_GRACE_SECONDS` (default 30, `0` = off) of the rotation, and **once** (`Session.recoveredHash`), is answered
  with a fresh token (`isLostResponse` / `recoverLostRotation`, logged as "refresh recovered after a lost response");
  anything older, later, or a second replay revokes the device as before. The trade: a thief who replays within that window
  gets one answer — and the owner is then signed out by the next replay, so it is noticed. Without the grace, honest phones were
  signed out about once a day. A refresh token with no session is refused;
  access tokens and refresh cookies with no session are refused. Needs `TRUST_PROXY_HOPS` for the address.
  **Admins** (`users:update`) have `GET /users/:id/sessions`, `DELETE /users/:id/sessions/:sid` and
  `POST /users/:id/sign-out-all` (sessions + refresh tokens + a `tokenVersion` bump); a non-admin can not
  touch an Admin's sign-ins. **A sign-in from a device this person has not used** (coarse
  browser|system|kind fingerprint in `User.knownDevices`, never an address) **sends one email**
  (`utils/signInAlert.js`; best-effort, never blocks the sign-in; the first sign-in after the release only
  records). It is an email, not a bell: notifications are per business, and a security notice must reach
  only that person. The mail door is `signInAlertDeps.send` — tests replace it.

- **The courier's stage — where the parcel really is** (`utils/couriers/statusWords.js`, R9-1 → R10).
  Each status check saves `courierBooking.phase` and `phaseAt`: `unbooked · booked · picked-up ·
in-transit · at-warehouse · on-route · attempt-failed · under-review · expired · returning · returned ·
delivered · cancelled · unknown`. **PostEx is read code first, words second**, because the current word
  can hide the truth: a refused parcel on its way back can say "En-Route to Islamabad warehouse", while its
  journey carries 0039 / 0040 / 0037 after the refusal — that is **`returning`**. The rule (`phaseOf`, in this
  order): cancelled (`/cancel|un-assigned by me/` or code 0002) → delivered (word or 0005) → returned (word or
  0006/0007) → **returning** (word "out for return", or a return code after the last 0004/0005) → the newest
  code (0001 booked/unbooked, 0031 picked-up, 0003/0038 at-warehouse, 0033/0035 in-transit, 0004 on-route,
  0013 attempt-failed, 0008 under-review) → the word → `unknown`. **An unmapped word is `unknown`: the screen
  shows PostEx's own words, never a guess, and the word is logged once** (`unmapped courier status`) so it
  gets mapped. Only `postex` has a verified table; `tcs` keeps its word rules until its codes are read from
  TCS's own status list.
  - **"Returning" never moves stock or money.** Only Delivered and Returned (the courier's own word) become
    `confirmable`, still after two matching checks; `readStatus()` is separate from `phaseOf()` and a returning
    parcel reads `moving`. The order stays **Dispatched** until then.
  - **What the real PostEx API does** (checked 2026-10-29 on a live account; the guide is wrong in places):
    `track-order` / `track-bulk-order` return `transactionStatus` in the dashboard's words ("PostEx
    WareHouse", "Delivery Under Review", "Un-Assigned By Me") and the journey **oldest first**, each step with
    `updatedAt` (another PostEx channel sends newest first with `modifiedDatetime` — `orderedSteps` sorts by
    time when every step has one, else trusts the order). The **list API** takes `orderStatusId`, `startDate`,
    `endDate` (not the guide's names), returns no journey and uses other words ("In Stock", "Under
    Verification", "Transferred", "Cancelled") — it is not used for the status pass. Real codes: 0001 At
    <shop> Warehouse · 0002 Booking Cancelled by Merchant · 0003 Received at <city> Warehouse · 0004 Enroute
    for Delivery · 0005 Delivered to Customer · 0008 Delivery Under Review · 0013 Attempt Made · 0031 Departed
    to PostEx Warehouse · 0033 Departed to <city> · 0035 Arrived at Transit Hub <city> · 0037 Return to
    <city> · 0038 Waiting for Delivery · 0039 Waiting for Return · 0040 Return Process Initiated.
    **Attempt reasons carry a code** — RFD refused, CNA not available, HCR held at the customer's request.
  - Each journey step keeps PostEx's own time (`at`) and when we first saw it (`seenAt`, matched by what the
    step says and when, so a reordered list does not reset it). `courierBooking.lastStep { message, at }` and
    `lastMoveAt` are what the Orders list shows under the stage chip.
  - **Two alerts, once each** (bell `courier-issue`): **"Coming back"** when a parcel enters `returning`
    (`returningAlertedAt`, cleared when it goes out for delivery again) and **"No courier update for 3 days"**
    when a parcel not in a final stage has not moved for 3 days (`stuckAlertedAt`; it also sets
    `needsAttention`; a new step clears both). A failed try and the start of a review hold ring as before.
  - **The pass runs every 10 minutes** (`COURIER_SYNC_SECONDS` still overrides, never below 10 s).
    `POST /orders/courier-refresh-all` `{ business }` (`orders:update`, scoped) checks that business's
    dispatched parcels now: once a minute per business (429 with the seconds to wait; the cool-down is in
    this process, and the API is one process), and it **never counts towards an automatic confirm**.
    `POST /orders/:id/courier-refresh` is the one-parcel version (10 s cool-down).
  - `GET /orders/summary` carries `needsAttention`, `byPhase` (dispatched parcels by stage), `returning` and
    `onRoute`; list rows carry `courierBooking.phase`, `lastStep`, `lastMoveAt`, `needsAttention` and
    `deliveryAttempts.reason` (reasons only).
  - `npm run postex:stages` is a read-only check: it lists the key's parcels and prints the stage the app
    gives each one. Run it after any change to the stage rule, and once on the VPS after a deploy.
  - **Phone notifications name the business.** `utils/pushHelper.js` builds each recipient's own text (`pushPayloadFor`): for someone who works on
    more than one business (an Admin once there is more than one) the title starts with it — "Qam Style · New order #0122" — and the payload always
    carries `business` (and `businessName`) so a tap opens the right business (`?biz=`, frontend `useBusinessFromLink`).
  - **Shopify orders come in by themselves (`utils/shopify/`).** One `ShopifyConnection` per business (its tokens encrypted with `secretBox`, never returned). Every
    connection is the one-click kind (below); a row made the old way (typed keys, `client-credentials`, removed in Round 23 for App Store requirement 2.2.1) is
    stopped when anything tries to use it and shows Reconnect. `sync.js` is **webhook-first**: the app-wide `orders/create` webhook (`POST /integrations/shopify/webhooks`)
    triggers a sync of that store — nothing in its body is trusted. The loop (`SHOPIFY_SYNC_SECONDS`, every 10 minutes) skips a store whose webhook is
    active unless an hour has passed since its last check (a safety net — Shopify does not guarantee delivery); a store without a webhook is asked every pass.
    Orders placed
    before `goLiveAt` (the day it was connected) are never brought in. `importer.js` makes the order through the **existing** create/edit handlers
    (`callHandler`), with `clientRef = shopify:<id>` so one Shopify order can never become two. A line is matched to stock by a saved
    `ShopifyVariantLink`, else by a barcode in the Shopify SKU, else by the product name and size compared the way a person reads them (case, spacing and look-alike dashes ignored; never a guess — two stock items with one name is a hold). The link is saved; anything else is **held** (`ShopifyHold`) with the reason, naming the unmatched item —
    an unknown product, not cash on delivery, a shipping charge, a discount, a total that is not the items' sum, no mobile number or address. A second order
    from the same person (same number, address and city) on the same Pakistan day merges into the first **only while that order is Created or Pending**
    (not yet confirmed): its lines are added, its Shopify number is appended (`51486+51487`), the timeline says so and a "New Shopify order added to #…"
    notification is raised. `Order.shopifyOrderIds` is every Shopify order an order was made from (and what stops a repeat). Sending the status back to Shopify
    is **not built yet**. The same phone the same day to a _different_ address is never merged (a wrong merge ships to the wrong house); the new
    order's note says "Same phone as order #… today, but a different address" so the caller asks.
  - **Order status `created` (Round 11).** `ORDER_STATUS.CREATED` is the first status of every new order; `pending` now means
    "called, no answer" and keeps its old exits (existing `pending` orders were not migrated). `created` holds stock and is editable like
    any status before dispatch (`STOCK_HELD_STATUSES`, `BEFORE_DISPATCH`, `TAKES_ADVANCE`). A cancelled order reopens to `created`; a
    booked one may be released to `created` or `pending`. The timeline always opens with "Order placed" for the first step, whichever of the two it is.
  - **Business Owner — delegated users and roles (Round 11, `utils/delegation.js`).** `users` and `roles` are now scopable. A
    person whose Users/Roles scope is `own` (a Business Owner) manages only their own businesses; scope `all` is an
    Admin-granted global manager; Admin is unrestricted. The rules, applied on **every** request: **R1** a person they add
    or change is assigned only businesses they have (at least one); **R2** they see only people whose businesses are _all_
    theirs and who are not an Admin — anyone else is a **404** (`loadUser`, `scopeUsers`); **R3** the ceiling — they give only
    actions they hold and no wider scope (`assertWithinCeiling`); **R4** Users, Roles and Accountant tools are never delegated;
    **R5** roles: those made for their own businesses (`Role.business`, editable) and Admin-made ones marked `delegable`
    (usable, not editable); **R6** not themselves, not an Admin, not another manager; personal `permissionOverrides` are
    Admin-only. `can('users'|'roles', …)` leaves a filter that matches nothing for an own-scope manager, so a route that forgets
    `scopeUsers`/`scopeRoles` fails closed. `GET /roles/registry` adds `grantable` (null for an Admin). Role names are unique
    per business (`{ name, business }`; `Role.syncIndexes()` runs at boot to drop the old index on `name`). `test/delegation.test.js`
    is the escalation matrix — every refusal must leave the database unchanged; keep it passing.
    **The predefined Business Owner role** (`utils/presetRoles.js`): created at boot, and by the seeder, if no role of that name exists; an existing
    one is never touched. It is an explicit allow-list (`OWNER_ACCESS`): everything an owner runs, each area at scope `own` (people, roles,
    integrations, orders, stock, production, money screens), their business's details read/update only, categories and costs read-only
    — and **not** Accountant tools (`NOT_FOR_OWNERS`; an Admin ticks it for a particular owner). A new permission area fails
    `test/presetRoles.test.js` until it is put in one of the two lists, so an owner never silently gains it.
    **Before deploying:** list non-admin roles that hold Users/Roles permissions (their stored scope `own` now limits them), then
    create the _Business Owner_ role in the app (Users and Roles at scope **own**, plus what the owner should run) and try it.
  - **Connect Shopify with one click (Round 17; `controllers/shopifyOAuthController.js`, `utils/shopify/{oauth,client,connect}.js`).** B Ledger is an
    unlisted **public Shopify app**, so an owner connects without any key. It is a standalone (not embedded) app, so it uses Shopify's
    **authorization-code flow** with **expiring tokens** (Shopify requires them for new public apps): the access token lasts an hour, the refresh
    token 90 days and **rotates on every renewal**. `ShopifyConnection.authType` is `oauth`; `client-credentials` survives only as a
    label on old stopped rows (the business made its own app and typed its keys; removed in Round 23).
    - **The trip.** The button `POST /oauth/ticket` returns `/oauth/begin?ticket=` (one-time, 2 minutes). `begin` — a top-level page on our own
      address — burns the ticket, sets the httpOnly `bl_shopify` cookie (10 minutes, `SameSite=Lax`, path `/api/v1/integrations/shopify`; only its hash
      is saved) and sends the browser to `SHOPIFY_INSTALL_URL`. After **Install**, Shopify opens the app's App URL `GET /install`; the cookie says which
      business began it, so no question is asked. `/install` makes a `state` and sends the browser to Shopify's approval page; Shopify returns to
      `GET /oauth/callback`. Installation always begins on Shopify (App Store requirement 2.3.1): there is no way to type a store address. A store that is already connected and opens the app from Shopify is shown the app — unless Shopify no longer accepts its token (it was removed and installed again faster than the `app/uninstalled` webhook arrived; `shopifyStillAccepts` in `utils/shopify/connect.js` asks one cheap question, and only a refused token or a refused renewal counts as "no", never a busy Shopify): then it is stopped as an uninstall would (`markUninstalled`, shared with the webhook) and sent to Shopify's approval again (requirement 2.3.4). An install that began on Shopify with no
      cookie ends as a **pending** record: the callback sends the person to `/integrations/shopify/finish?ticket=`, who chooses the business
      (`GET /oauth/pending`, `POST /oauth/claim`). `ShopifyInstall` holds each trip (hashes only, tokens encrypted, TTL: 10 minutes; pending 60).
    - **Checks, in this order, before anything is saved:** our record of the `state` (single use, deleted before the code is traded) → Shopify's
      **query signature** (HMAC-SHA256 with the app's secret, `timingSafeEqual`, a link older than 5 minutes refused) → the shop is only letters, digits
      and hyphens (never a dot or slash, so a request can never be pointed at another site) → the code is traded with `expiring=1` → the granted scope
      includes `read_orders`, `read_customers` and `read_products` → the person **still** has `integrations:update` for that business (minutes have passed) → one store belongs to **one business**
      (`assertStoreFree`, backed by a unique partial index on active connections). Every failure redirects into the web app with `?shopify=error&reason=`
      — never a raw error page — and never leaks which part failed beyond that short reason. The three public routes have their own rate limit.
    - **Renewal** (`oauthToken` in `client.js`): the saved token is used until five minutes before it ends; then one renewal per store at a time, saved as
      the whole new pair in ONE conditional write on `tokenVersion` (if another renewal won, its token is used). A renewal Shopify refuses as invalid (the app
      was removed, or 90 days passed) stops the connection (`isActive: false`, "Reconnect"); a busy Shopify is only retried. The 10-minute safety-net sync
      keeps every refresh token fresh.
    - **App-wide webhooks** (`POST /webhooks`, `controllers/shopifyWebhookController.js`, mounted before the JSON parser): declared once for every store in
      `shopify/shopify.app.toml` — `orders/create` (runs the usual import), `app/uninstalled` (connection stops, tokens forgotten, a bell) and Shopify's three
      privacy topics. The signature is checked first (401 for anything else, the same answer whatever the cause). `customers/data_request` rings a bell for a
      person to answer; `customers/redact` deletes that customer's waiting holds; `shop/redact` deletes the connection, its holds and its variant links —
      **orders already brought in stay** (the business's own records). No store has a webhook of its own: the app-wide ones cover every store.
    - **A Shopify app for one business** (`ShopifyApp`, admin-only `PUT /app`): "custom distribution", no Shopify review. `appCredentials()` picks the
      business's own app when it has one, otherwise the public app; the rest is identical.
    - **Orders ask for no email** (Shopify's protected customer data): the query has only name, address and phone, which need Shopify's approval for real stores.
    - Logs never carry a code, state, ticket, token or secret (`utils/logger.js` redaction). Tests: `shopifyOAuth`, `shopifyWebhooks` (a fake Shopify only).
  - **A typed number can be checked at once** (Round 27). `POST /orders/:id/tracking-check { trackingId, courier? }` asks the courier
    before anything is saved and writes nothing (`found` · `unknown` · `mismatch` · `not-checked`, 8 s timeout, 20 a minute per person).
    A dispatch or `PUT …/tracking` sent with `checkCourier: true` then follows the number straight away (`checkTypedNow`) and answers
    with `data.courierCheck`; it never fails the save. `courierSaidUnknown: true` only leaves a timeline line. `POST
/orders/:id/courier-check` is the **Check again** button (10 s per order). The 10-minute pass, the hourly retry and the 24-hour bell
    are unchanged; an older app sends neither flag and keeps the pass.
- **A tracking number typed by hand is taken over** (`utils/couriers/adopt.js`, run at the start of every
  pass and of "Refresh couriers"). A dispatched order with a typed `trackingId` and no `courierBooking`
  is looked up in PostEx's bulk tracking; it is followed only when the parcel is PostEx's, on no other
  order, typed on one order, with the order's COD (or total) as its amount and, when PostEx sends one,
  the order's phone. Anything else stays as it was with the reason on `adoptTry` (retried at most hourly).
  A taken-over order gets the same `courierBooking` an in-app booking leaves, so auto-confirm and the
  wallet apply to it. Per courier `integration.adoptTyped` (on unless `false`).
  - **The Couriers tab** (`routes/couriers.js`, `utils/couriers/setup.js`). A courier is still a Khata party; the
    tab is its front door, behind its own `integrations` permission (read / create / update; it was `couriers` before Round 11 — stored roles were renamed once by `migrate:integrations`, since removed) so an owner can be given
    it without `parties`. `POST /couriers` adds one in a single step: party, encrypted key, a test (the pickup-address
    call), the pickup address when there is exactly one, booking on, automatic delivered / returned on (not for TCS),
    and the wallet account (every courier, one per connection, named apart when a business has two). **It never turns on `recordPayments`**: that posts calculated money, so a
    person ticks it after checking the first batch against PostEx's statement. A failure removes the party and wallet
    it made. The form is built from `PROVIDER_FORMS` (`GET /couriers/providers`), so a new courier is one entry plus its
    adapter. The `/parties/:id/connection*` routes now need `integrations`, not "admin" (admins still pass).
  - PostEx's bulk tracking wants `TrackingNumbers` (the guide's `trackingNumber` gets a 400), so a pass is
    one call per 20 parcels.

- **Own one-tap courier requests** (`Business.requestPhrases`, ≤ 12 phrases of ≤ 60 characters, R9-1b): the
  built-in chips live in the app; a business adds its own through `GET/PUT /orders/phrases` — `orders:read` /
  `orders:update`, scoped (`restrictBusinessToScope`), **not** the Businesses permission, since it is a line
  of text. The server trims and drops a duplicate in any letter case; PUT replaces the whole list so add,
  remove and reorder are one save.

- **Customers on the order form, their history, and blocking** (R9-3). `GET /customers/suggest?business=&q=`
  (gated by **`orders:create`**, so people who take orders need no Customers access; scoped; 404 outside scope)
  matches a name or a number typed any way (`+92 302`, `302`, `0302`), needs 3+ characters, five at a time, and
  returns **names, counts and the last order's address — never money**. `GET /customers/:id/history` returns
  the counts (orders, delivered — exchanged/refunded included —, returned, cancelled, refused tries, first/last
  order, bought) plus the orders newest first, lean rows, paged. Counts are **computed on demand**
  (`utils/customerStats.js`, one aggregation on the new `{ business, customer, createdAt }` index) and never
  stored, because a stored counter drifts. **Block** (`PUT /customers/:id/block`, `customers:update`): a
  person blocks with a reason (required) — the system never blocks by itself. `createOrder` (and `updateOrder`
  when it moves the order to another number) **refuses a blocked number unless `confirmBlocked: true`**, before
  any stock is reserved; the override is saved as `Order.blockedOverride { by, at, reason }`. Per business.

- **Goods received, by supplier** (R9-2). `GET /goods-receipts/suppliers?business=&search=&page=&limit=5`
  (`goodsReceipts:read`, scoped, 404 outside scope) returns **one row per supplier** delivered from — newest
  delivery first — with `deliveries`, `pieces`, `sentBackPieces`, `lastDeliveryAt` and (only with "See
  costs", through the router's `hideCosts`) `totalCostPaisa`. A reversed delivery is not counted. It does
  **not** carry what we owe: that is the supplier's Khata. A supplier's deliveries are the existing
  `GET /goods-receipts?party=`; a delivery's items and per-line send-back are the existing detail and
  `POST /goods-receipts/:id/send-back` (per-line quantities already worked — the screen was hiding them).
  `utils/escapeRegex.js` is the shared literal-text matcher (typed text is never a pattern).

- **Cities and the courier** (R9-7). `GET /cities?business=&search=&page=&limit=5` (any signed-in user)
  merges our standard list with each **connected** courier's own list — the courier's spelling wins, matching
  ignores case, spaces and hyphens (`cityMatchKey`: "Islam Kot" = "Islamkot") — and marks each city
  `served: { postex: true|false }`. A courier that cannot be asked shows no mark and never blocks the list; a
  user outside the business gets the plain list, never the couriers' lists. **PostEx hides a city where delivery
  is not available**, and the adapter also honours the guide's `isDeliveryCity` / `isPickupCity` flags. A
  booking carries **the courier's own spelling** and a refused city names what was probably meant
  (`nearCities`). The city cache is **an hour** (`POST /cities/refresh`, 1 min cool-down). An order refused
  **only for its city** gets `awaitingCity`; the hourly check (`utils/cityWatch.js`, inside the courier tick)
  reads the list **fresh**, marks the held orders open (`openedAt`, once) and rings the bell **once per
  business and city** (`courier-city-open`); `POST /orders/book-waiting` then books them through the normal
  dispatch path — one tap, because a booking creates a real parcel. A changed city, or a successful booking,
  clears the hold.

- **Many airway bills as one PDF** (R9-10). `POST /orders/airway-bills { business, orderIds ≤ 100 }`
  (`orders:read`, business in scope, 20 batches a minute per user) asks the courier **10 bills a call, three
  calls at a time** (PostEx's limit is 10 and one PDF per call), retries a rejected call **parcel by parcel**
  so one bad parcel never blocks the rest, and stitches the PDFs with `pdf-lib` (pure JavaScript, pinned) in
  **the order ticked**. Another business's order is never named or fetched; an order with no courier parcel
  is listed in the `X-Airway-Skipped` header (exposed to the browser) and the rest print. A bill that
  printed stamps `courierBooking.billPrinted / billPrintedAt / billPrintedBy` (the single bill does too);
  a new booking starts `billPrinted: false`, which is what the "Not printed yet" filter reads — bookings made
  before this release have no flag and do not appear under it.

- **What owners took, month by month** (R9-12). An owner withdrawal (partner `withdraw`, or the shared owner
  account) now keeps `purpose` (`home` / `personal`) on its journal entry; older entries are read from their memo
  ("Home expense…"), anything else is `other`. `GET /finance/reports/owner-draws?business=&from=&to=`
  (`reports:read`) returns one row per **Pakistan month**, newest first, empty months included: what was taken
  (by purpose and by person) beside that month's net profit and **left in the business** (profit − taken; below
  zero means the shop is using up its own capital). It is the owner's own money, so it **never lowers
  profit**. People without `partners:read` see one "Owner" row, never the names. **A drawing that was reversed
  (and its reversal) is no longer counted** — before this, a mistaken withdrawal that was reversed still showed
  in "Owner took" on the P&L. `Partner.monthlyAllowancePaisa` (set as `monthlyAllowance` in rupees, 0 clears)
  is a **guide, never a lock**; `GET /partners/:id` returns `thisMonth { tookPaisa, allowancePaisa }`. No bell
  at the limit: notifications are per business and would show one partner's drawings to staff.

- **The customer keeps some pieces after delivery** (R9-13, `utils/partialReturn.js`). At the door a parcel is
  all-or-nothing (the standard Delivered / Returned already handle it); the partial case is only **after
  delivery**: one article exchanged or returned, the rest kept. `POST /orders/:id/partial-return { lines:
[{ line, quantity }], keep?, returnBy?, note? }` reverses **only those pieces**, with the same entries the
  whole-order flows post on a subset of lines: Dr Sales / Cr Advances from customers (their price), Dr
  Inventory / Cr COGS (their cost), stock back for exactly those pieces, and — if `keep` — Dr Advances / Cr
  Charges kept. The order stays **Delivered**; the courier's COD and delivery charge stand. What the customer
  paid for the pieces becomes the order's ordinary refund due, paid with the ordinary **Refund paid** (from the
  shop's own bank or cash — never the PostEx wallet). `Order.returnedItems` records each go; the same line can
  come back in several goes, never more than was delivered; **every piece is refused** here (the whole-order
  flows do that). **The standard flows were not rewritten**: `exchange.js` and `refundReturn.js` gained only a
  guard that a partly returned order can no longer be exchanged or refunded as a whole. v1 has refund as
  the outcome; a credit carried into a replacement is not built (exchange of one article = this + a normal new
  order). A return pickup booked on our own courier is not billed on the courier invoice automatically —
  record that cost as a shop expense.

- **A hand-tracked parcel can be marked "coming back"** (Round 26): `Order.comingBack { at, by, note }`, `POST` / `DELETE
/orders/:id/coming-back` (`orders:update`). It is a **mark on a dispatched order, never a status** — no stock, money or allowed move
  changes, and a parcel followed through its courier is refused (its stage comes from the courier). It clears itself when the order
  leaves dispatched (a pre-save hook) or when the courier takes the parcel over (`adopt.js`). `?stage=returning` on the Orders list and
  on the previous / next walk (`middlewares/stageFilter.js`) finds both kinds, and the summary's `returning` counts both once each.
- **Delivered / returned by themselves** (R9-6). A courier connection has `integration.autoConfirm`: **on for a
  connection made from now on, never switched on silently for an older one** (an admin turns it on with
  `PUT /parties/:id/connection { autoConfirm }`). When on, the courier check marks a parcel delivered /
  returned only after **two checks in a row** say the same (`courierBooking.seenKind/seenCount`; "Refresh
  now" does not count; a change of mind resets it; a parcel **we** cancelled at the courier is never a
  return) — because delivered cannot be taken back once sales, cost and stock are posted. It calls
  **`confirmOneFromCourier`, the same function a person's tap uses**, which first **claims** the order in one
  conditional write (`confirmClaimedAt`), so a tap and an automatic confirm racing cannot both post its sale.
  The books name `integration.autoConfirmBy` — the person who turned it on; the order's timeline says "Marked
  automatically from the courier's status". The function is **injected** (`startCourierSync({ confirm })`
  from `server.js`), not imported, to keep the courier code free of the order controller. If a confirm
  fails the parcel simply stays ready for a person.

- **A typed tracking number is checked, never trusted blindly** (`utils/couriers/trackingShape.js`). PostEx numbers are 14 digits, TCS 12.
  Typing a number is a feature (a courier with no API, a parcel made on its portal), so a number that looks like the _other_ service's
  is not refused: dispatch (the typed branch only) and `PUT /orders/:id/tracking` answer 400 with the sentence unless the body carries
  `confirmOtherCourier: true`, and using it leaves one line on the order's timeline. A courier that is neither PostEx nor TCS is never
  checked. A number the courier itself gave (`courierBooking.trackingNumber`) can not be edited by hand. A corrected number clears
  `adoptTry`, so it is looked up on the next pass. **The bell:** when a typed number is still not taken over **24 hours** after dispatch,
  `alertUnknownNumber` (`adopt.js`) rings `courier-issue` once per order and number (claimed in `adoptTry.alertedNumber` first; the hourly
  retry sets `adoptTry.at` / `reason` only, so the stamp survives). Order #0751 went with TCS under a POST X swap for six days and nobody knew.
- **The courier's service is one answer** (`Party.courierService`). A courier set as `other` can not be connected (PostEx and TCS only), and one
  set as one service is not connected as the other (`saveConnection` says so). Once a receipt or statement is in its wallet the answer can not
  be changed (`setCourierService`; the same answer again is fine). `GET /couriers` returns `courierService` and `courierServiceChosen` (said,
  or only read from the name).
- **The courier's wallet** (R9-6, `utils/courierWallet.js`). Money the courier holds for the shop — a wallet-kind money account flagged `Account.heldByCourier` (+ `courier`), **every courier has one, connected or tracked by hand** (Round 26): made in the same request that makes the courier (`createParty`
  is hand-written for this and removes the party if its wallet can not be made; `createCourier` does the same), and
  `ensureCourierWallets` fills in older couriers at boot and hourly. It never counts as the shop's own wallet money:
  `moneySummary` returns it as `courierHeldPaisa` ("With couriers"), apart from `walletPaisa`. Deleting a courier is refused while
  its wallet has records. **Whose paper it takes** is `Party.courierService` (`postex` · `tcs` · `other`), set by a connection or
  chosen when a hand-tracked courier is added (`PUT /parties/:id/courier-service`, with `parties:update` or `integrations:update`);
  `courierServiceOf` (`utils/couriers/service.js`) falls back to the connection, then the name ("Post X" is PostEx). `other` has no
  receipt to read — its wallet is filled by courier invoices only.
  **Retired 2026-11: no job fills it any more.** The courier's call said only paid / not paid, so the amount was
  **calculated** and drifted from PostEx's real figures; a PostEx receipt (CPR) now fills the wallet, parcel by parcel
  (below, "Adding a receipt to the wallet"). `recordCourierWallets` and `integration.recordPayments` remain only to describe
  the old state: this is how the old job worked — a delivered, unpaid, COD parcel **whose fee is known** that the courier says it paid is
  recorded in one entry, **Dr wallet / Cr COD receivable [courier]** for the receivable **as booked at
  delivery** (read from the sale entry, so it clears to exactly zero even if the COD-tax settings changed), the
  parcel is marked paid (`courierSettlement`, so **undoing the entry from the journal reopens it**) and keeps
  **what it put into the wallet** (`courierBooking.walletPaisa`) and **the day the courier says it settled it**
  (`courierBooking.settlementDate`), and the bell rings once per batch (`courier-paid`). A charge the courier takes
  — **a returned parcel's, or a delivered parcel with no cash to collect** (`codAmount` 0, fee known; the courier
  charges both) — is already booked against the courier (its receivable sits below zero) and is moved onto the
  wallet (**Dr COD receivable / Cr wallet**, `courierBooking.walletChargeEntry`), so the wallet shows a
  **minus** until a payout nets it. Parcels are claimed in a conditional write first, so two runs cannot pay one
  twice. **The wallet cannot be spent**: `resolveMoney` refuses a `heldByCourier` account for refunds, expenses,
  salaries and payments (a server rule, not only the screen); `Move money` may take it as the **source** only
  (`allowCourierHeld`), never as the destination. **Reading it is allowed** — the Cash book opens on it
  (`getCashbook` passes `allowCourierHeld`; every spending path still refuses). **`GET /finance/courier-wallet`** (`utils/courierWalletStatement.js`, `journal:read`,
  scoped) is the light **summary** — `inWallet`, `owed`, `charges`, `willGet` (= in wallet + owed − charges), `feeUnknown`,
  and `counts` per tab; **`GET /finance/courier-wallet/parcels?tab=all|paid|upcoming|charges&search=&page=&limit=`** is a
  **page** of parcels (standard list envelope, newest first by `codSettledAt` / `walletChargedAt` / `returnedAt` /
  `deliveredAt`), so a long history never loads at once. Each row: tracking number, order, `kind` — `paid` (+ COD −
  charges), `charge` (− a return's or a no-cash parcel's charge), `owed` (delivered, not paid yet; blank while the fee is
  unknown) or `charge-pending` — and its amount. "Upcoming" = `owed` + `charge-pending`. `search` is a plain word (order
  number, tracking number or customer), never a pattern. A parcel recorded before `walletPaisa` existed is recomputed
  from its sale entry (`netOwed`), so no migration. Nothing is posted by reading. **Undoing a wallet entry from the journal fully reopens its parcels** (`undoCourierInvoice`): a paid parcel goes back to unpaid and
  loses its `walletPaisa`, `settlementDate` and `codSettledAt`; a charge entry clears `walletChargeEntry` / `walletChargedAt`, so the charge
  is open to be moved again rather than left looking taken. **Rollout:** the first hourly pass after
  this ships posts the charge of every old delivered no-cash parcel whose fee is known (one catch-up, so the wallet drops
  once by what PostEx already deducted). The wallet's reads use the `{ business, courier, status }` index on `Order`; each
  page also reads the wallet's own journal entries (hourly at most), which is cheap until the history reaches the tens of
  thousands — then keep a per-parcel marker instead of the `$in` list.
- **PostEx's two layouts and Miscellaneous** (Round 26). From December 2026 the receipt prints the 4 % as two columns, **WH Income Tax
  (2%)** and **WH Sales Tax (2%)** (told apart by the `WH Inc.` header, `layoutOf`); the old layout is read as before. Both
  are stored on the row (`whIncomeTaxPaisa`, `whSalesTaxPaisa`; `deductionPaisa` stays their sum). A **Miscellaneous** table
  (ref, description, amount; the printed Net Total is parcels less these) is read and shown, but **what it is is never guessed**:
  the person chooses per line, in the query `misc=<ref>:owed,<ref>:cost` — **owed** (PostEx owes it back: Dr COD receivable [courier] /
  Cr wallet) or **cost** (Dr Delivery charges / Cr wallet). Adding is refused (400) until every unbooked line has a choice; a
  booked line is never booked twice (`CourierReceipt.miscellaneous[]`), and reversing the entry opens it again. Carry forward,
  Adjustment(s) and Upfront charges are still refused until seen on a real receipt. A TCS statement's page footer ("Page 2 of" and its
  total) is dropped before rows are cut (it once landed in the last row's Net cell).
- **The TCS statement's own charges can be owed back** (`statementChargesAs=cost|owed`, default `cost`, only with `statementCharges`). `cost` is
  the old posting (Dr Delivery charges / Cr wallet); `owed` is Dr COD receivable tagged to the courier / Cr wallet, so it stays on TCS's Khata
  until a refund clears it — the same as a PostEx Miscellaneous line chosen "owed". The wallet pays them either way.
- **A courier invoice is the record for what it covered** (Round 26, `utils/couriers/settledBy.js`, one rule for PostEx receipts, TCS
  statements and TCS's own payments). A COD or charge a courier invoice settled is outcome **`elsewhere`** on a later paper: nothing
  is posted (an invoice's money and receivable are one lump, so there is no per-parcel figure to top up from), the reason names the
  invoice and where its money went, and the paper's own figure is shown for comparison. An invoice that is **`moneyMissing`** makes the
  paper wait instead. A charge an invoice billed is never moved onto the wallet a second time (it used to be). A paper whose every
  parcel is `elsewhere` answers 200 "nothing added". A parcel the retired hourly job paid has no invoice and is still topped up.
- **The wallet page** (`utils/courierWalletStatement.js`): a typed tracking number counts like a booked one; kinds `charge-expected`
  (a returned or no-cash parcel whose charge is not billed yet: the courier's own figure, else the median of that courier's last 20
  charges of that kind, else "not known yet" — counted, never Rs 0, never posted) and `paid-invoice` (history: an invoice paid it into
  a bank); the summary adds `expectedCharges`, `willGetIsAbout`, `returning` (parcels on their way back, outside the total) and `khata`
  (`owes`, `parcels`, `notOnParcels`, which add up to the Khata). Reading the parcel list is an access-log kind (`courier-wallet`).
- **Reading a PostEx receipt (CPR)** (`utils/couriers/postexReceipt.js`, dependency `pdfjs-dist`). PostEx has no API for what it
  actually paid, only the Cash Payment Receipt PDF it releases for each payout. The reader takes the PDF's text **with
  positions** (a parcel is one band of the table: tracking number at the left, the figures in fixed columns — not the order the
  text happens to come out in) and returns `{ receipt, problems }`. It **refuses unless the receipt adds up**: every parcel
  against PostEx's own rule (delivered: COD − shipping − GST − 4 % = net; returned: −(shipping + GST), its COD column is
  informational and never money), the parcels against the printed Net / Shipping / GST / Deduction totals and counts, no tracking
  number twice, and Carry forward / Miscellaneous / Adjustments / Upfront charges all zero (those kinds are not handled yet).
  A layout change shows up as a refusal, never a half-read receipt. Amounts are read as text into integer paisa
  (`amountToPaisa`), never as floats. Tests use scrubbed JSON copies of two real receipts (`test/fixtures/postex-cpr-*.json`);
  no PDF is kept in the repository.
- **Adding a receipt to the wallet** (`utils/courierReceipts.js`; `POST /finance/courier-receipts/preview` and
  `POST /finance/courier-receipts`, raw `application/pdf` body, `journal:create`; `GET /finance/courier-receipts`). PostEx pays
  each payout into its **own** wallet, so the courier wallet mirrors it and a parcel's money goes on **only from a receipt**, at
  PostEx's own figure. Per parcel the importer works out what the wallet should hold (PostEx's net) and posts only the
  **difference**, so nothing is counted twice. Cases: `paid` (unpaid delivered COD: Dr wallet net · Cr receivable booked · the rest
  to delivery charges), `topup` (paid earlier by the retired hourly job: only net − what it put on the wallet), `charge` (returned
  or no-COD parcel with no charge set), `moveCharge` (charge already set and owed on the receivable: moved onto the wallet, the
  difference to return/delivery charges), `chargeDiff` (already on the wallet). A parcel **not in B Ledger is ignored** (listed
  with its net, never posted). A **taken-back (voided) order is never matched** — it never happened, so the order entered
  again in its place is the parcel (PostEx receipts and TCS statements alike). One B Ledger disagrees with (not delivered/returned yet, already settled by a manual courier
  invoice into the bank, on another receipt, two orders on one tracking number) is **pending** with the reason in words; fix it
  and add the same receipt again. One `COURIER_RECEIPT` journal entry dated the receipt's own day; each parcel is tagged
  `courierBooking.cprNumber` (claimed atomically before posting, with a lock on the receipt, so two taps cannot double-post) and
  keeps a `previous` snapshot. **Reversing the entry in the journal puts every parcel back** (`undoCourierReceipt`) and its row
  waits again. The server re-reads and re-plans the PDF on apply — it never trusts a client plan. A receipt with no parcel of the
  business is refused. The hourly `recordCourierWallets` job is retired and no longer started from `courierSync`; the receipt is the only writer of the wallet.
- **Adding a TCS statement** (Round 24; `utils/couriers/tcsStatement.js`, `utils/tcsStatements.js`, the same routes as the PostEx receipt). TCS's
  ENVIO **Payment Detail** PDF is the TCS twin of the CPR: it fills the courier's wallet, parcel by parcel, with TCS's own figures, and the bank transfer
  is recorded later with Move money. The file is told from a PostEx receipt by its own title ("TCS Payment Detail") and a file for the other courier is
  refused. The reader takes the sideways table **by position** (a row is the stretch of x from its "Sr. #", a field a band of y, wrapped numbers joined) and
  **refuses unless it adds up**: each row against TCS's rule (net = COD − the three withholdings − (shipping + OSA) × 1.30 × 1.16, within the rupee TCS
  rounds shipping to), COD collected, each withholding total, shipping, and Net Payable (a rupee per summed figure). It returns figures, tracking numbers,
  the invoice and the account number — **never** the IBAN, CNIC, NTN, STRN, the holder's name or address, or any consignee. Tests use a scrubbed JSON of the
  real file (`test/fixtures/tcs-statement-2026-11.json`, made by `scripts/scrubTcsStatement.mjs`, which refuses to write anything that still looks personal);
  the PDF itself is never committed.
  - **Parts, not parcels.** A row is up to two parts, each settled once (keyed CN + part): **cod** (a delivered row) and **charge** (a row with no COD:
    in process, returned). A parcel's charge can come in one statement and its COD in the next without double counting. Order markers
    `courierBooking.tcsStatement.{cod, charge}` (the invoice number) and a `previous` snapshot on each saved row let a later statement, and an undo, know exactly
    what was done. Stored in `CourierReceipt` with `provider: 'tcs'` (absent = PostEx); `cprNumber` is the invoice number.
  - **cod:** Dr W TCS's net · Cr R what the sale booked (`netOwed`); the rest is its own lines, never folded: **Tax difference** (TCS's GST and income-tax
    withholding against what the sale booked at the business's COD tax — nothing at 4 %), **Extra 2% tax kept by TCS (non-filer)** by the statement's choice
    (`owed`: left on R, TCS owes it back, the default · `advance`: 1220 Advance Tax · `cost`: the withholding expense), and the row's own charge against
    what was booked. **charge:** charge unset → Dr DC|RC · Cr W, and the order's charge is set from it; charge already set → Dr R that charge · Cr W TCS's
    charge, the gap "Courier charge difference". The business's COD tax setting is never changed.
  - **Waits (pending), in words:** a COD row for an order not delivered; a charge billed while the order is still dispatched; TCS's COD not the order's COD;
    already paid by a courier invoice or another statement; two orders on one tracking number; a charge typed in at delivery that TCS bills on its own row
    (that row goes first). A tracking number on **no order of this business** is **ignored** ("Not this business"; one statement covers every business on the
    TCS account). A row with no figures ("Return To Shipper") is "nothing on this statement". **An order's status is never changed** — TCS's status is billing
    status, not where the parcel is.
  - **Shared account.** The statement's own charges (its notification charge and TCS's rounding) belong to no parcel, so one business books them: whoever ticks
    `statementCharges` first holds a `CourierStatementClaim` (unique per provider, account and invoice; `accountKey` = `tcsAccountKey` in
    `utils/couriers/tcsAccount.js`, a hash of the account number). The others are told they are taken. The first statement saves the courier's
    `statementAccountKey`; a file for another account is refused.
  - One `COURIER_RECEIPT` entry per add, dated the reporting day (`openDateFor` if locked), re-planned on apply, with the same claim lock (`applyingAt`) and
    unwinding as PostEx. Reversing the entry in Books (`undoTcsStatement`) puts every part back, frees the claim and leaves the rows waiting. The wallet page
    reads TCS parcels with no new logic (a settled COD is `courierSettlement`, a charge is `walletChargeEntry`); `GET /finance/courier-wallet` adds `provider`.
    A statement with Arrears or Others Deductions is read and its own charges booked, but that has not been seen on a real file — check the first by hand.
- **TCS payments by themselves, and the statement as the final word** (Round 25; `utils/tcsPayouts.js`, `models/CourierPayment.js`). TCS's Payment/status
  gives per parcel what it billed, whether it paid, the gross COD, the three withholdings and the charge, so (unlike PostEx) its own figures can fill the wallet.
  `integration.recordPayments` is allowed for TCS (off by default) with `integration.extraTaxChoice` (`owed` default | `advance` | `cost`). About hourly
  `recordTcsPayouts` asks up to 40 delivered or returned parcels from the last 35 days that still have a COD or charge to come (re-asked every 3 hours,
  claimed with `tcsPayingAt`) and posts **one entry per TCS payout day**, source `courier-payment` (reversible in Books; `undoTcsPayment` puts each parcel
  back from the `CourierPayment` snapshot). A parcel is two parts like a statement row: **cod** (COD less the three withholdings) and **charge** (delivery + OSA
  - sales tax, never the fuel field), through the same `codPartPosting` / `chargePartPosting` the statement uses. A paid COD that differs from the order's
    posts nothing and rings a bell once (`tcsMismatch`). Order status is never changed. **The statement tops up** what the API recorded (`topup`, `chargeDiff`:
    only the difference, usually under Rs 1) and marks the part final; a courier invoice into a bank still waits. A statement row with its own charge is now
    two parts (`CN|cod`, `CN|charge`); a statement added before the split is not counted twice. A TCS number typed by hand is followed too (`judgeTcsParcel`:
    order number as reference, else destination city and booking day).
- **"PostEx has paid — add its receipt"** (`utils/courierPayoutAlert.js`, about hourly from the courier tick). PostEx's API
  says per parcel only paid / not paid and the day (`payment-status`); it **cannot download the receipt** (its `get-invoice`
  is the airway bill, and `cprNumber_1/2` are only for upfront / reserve payments). So this check **never moves money**: for
  every connected PostEx courier it asks about delivered, unpaid parcels not on a receipt (40 per pass, rechecked every 3 h),
  stamps `courierBooking.postexPaidOn` on the paid ones, and rings the bell **once per parcel** (`courier-paid`) with a link to
  the wallet page — making the wallet first if an older courier has none. The wallet summary's `awaitingReceipt` counts
  parcels PostEx says it paid whose receipt is not added yet; adding the receipt (it sets `cprNumber`) clears them.

### 10.8 Selling without stock, owner withdrawals, idempotent orders, branding

- **Selling without stock.** `Product.allowOversell` (a new article starts from
  `Business.defaultAllowOversell`) lets **customer orders** take stock below zero.
  `utils/stock.js reserveStock(items, { allowOversell: true })` — every order call
  passes it (and a closed batch's correction follows the same `canOversell` rule, §10.2i); **consignments never do** (you can not hand a reseller pieces you do not
  have). The decrement is unconditional only for those articles, and each line gets
  `item.oversold` (pieces not on the shelf). `variants.stock` has **no `min`** on
  purpose — `$inc` skips validators, and a floor would make a later `product.save()`
  fail on an article that is merely short. Never add one back.
- **Per size.** `Product.allowOversell` covers every size of the article, but a size can be
  switched OFF with `variants[].allowOversell: false` (absent = follow the article; no backfill).
  The one rule is `canOversell(product, variant)` in `utils/stock.js` — an article that is off
  is never overridden by a size. `updateProduct` rebuilds each variant by hand, so it must carry
  the flag or every edit would wipe it (tested). The order form mirrors the rule in
  `frontend/src/lib/stock.ts keepsSelling`; keep the two in step.
- **Cost of those pieces.** The order snapshots `unitCost` at create. At **delivery**
  `refreshOversoldCost` (`utils/orderPosting.js`) re-reads the article's current cost
  for any line that was oversold or had cost 0; if it is still 0 the line is booked
  at 0 and flagged `costUnknown`. The books are **not** back-corrected when stock
  arrives later (accepted — see §11). `weightedAverageCost` clamps negative stock to
  0, so after -10 + 12 the cost is the new batch's. Goods-received send-back and undo
  still refuse unless the shelf holds the pieces.
- **Shopify order number is a reference, never a series.** `Order.shopifyOrderNumber` (cleaned by
  `utils/shopifyNumber.js`: `#12,355` → `12355`) lets staff trace our order to the store's.
  Optional, not unique (a cancelled order is re-entered), editable at any status through
  `PUT /orders/:id/shopify-number`, searchable. Our `orderNumber` / daily serial are untouched.
- **`GET /orders/summary?business=`** returns today's dispatched / delivered (by the day the event
  happened, a Pakistan day), `pending` (all dates) and `byStatus` — one round trip for the Orders
  strip. Out-of-scope business → 404.
- **Booked orders.** Status `booked` + `Order.bookedFor` (a Pakistan day) = taken now, wanted
  later. It behaves like pending/confirmed (`BEFORE_DISPATCH` in `utils/constants.js`: editable,
  takes advances and custom costs, **holds stock**; cancelling releases it) and may move to
  pending/confirmed/dispatched/cancelled; pending/confirmed may move to booked. Booking needs a
  day that is not past. `utils/bookingReminders.js` runs at boot and every 10 minutes: for each
  booked order whose day has come it **claims** the order with one atomic update
  (`bookingAlertedOn = today`) and only then `notify()`s — at most once per order per day even
  with two processes — from 09:00 Pakistan time, and keeps nudging daily until the order leaves
  booked. `/api/v1/health` carries `reminders.lastRunAt`; a stale value means it stopped. Any
  code that lists order statuses must learn `booked` (the trap).
- **Self delivery** (`Order.selfDelivery` + `deliveredBy`, a name — not a user). A parcel we
  take ourselves has **no courier**: dispatch needs only `deliveredBy` (tracking optional), and
  `postOrderSale` takes the non-courier branch — **no COD tax, no courier receivable, no courier
  invoice**. At delivery `collected` (default) books the cash straight into `collectInto` (Cash
  if omitted) and marks the order paid; `collected:false` leaves it owed on the customer's khata
  (a customer party is made) and unpaid. The trip's cost (`deliveryCharge`, with `note` as the
  memo) is a Delivery/Return-charges expense paid from `costAccount` (`postCourierCost`'s
  `options.account`). The courier report skips these (`courier: {$ne: null}`) and returns them
  apart as `selfDelivery` per person. `GET /orders/deliverers` suggests names.
- **The trip cost may wait** (`utils/selfDelivery.js`). Left blank at Delivered it is open; **Mark paid** takes `into` (any money
  account or partner, Cash by default; refused for a courier order) and, while the cost is open, `deliveryCharge` + `costAccount`
  (posted before the payment and removed if the payment fails). `POST /orders/:id/trip-cost { deliveryCharge, costAccount, reason }`
  (`orders:update`) corrects it on a delivered self delivery: the new entry is posted, the old one reversed; refused while today is
  locked. A cost at or above what the customer owes, or over Rs 20,000, needs `confirmLargeTripCost` (order #0642). Books point to
  the order for it.
- **Raw materials and the checklist** (Round 26). `GET /materials` is newest first (`-createdAt -_id`, so same-instant rows keep a fixed order).
  A batch's cost line carries its material's `name unit stock valuePaisa` (every production route needs `costs:read`, so the value only
  reaches someone who may see costs). `GET /businesses/:id/getting-started` adds `materials` — done by a material or by an article, so a
  shop that buys ready goods is not nagged.
- **Customers: phone is one spelling.** `Customer.phone` is always saved as `03XXXXXXXXX`
  (`utils/phone.js`; a landline or foreign number is kept as digits, never refused; Urdu and Arabic-Indic digits are read as 0–9), so
  `0300-1234567` and `+92 300 1234567` are one customer. Orders, hand-added and imported
  customers all go through it. Old duplicates were merged once (`normalize:phones`, since removed). `POST /customers` (`customers:create`) adds one;
  `POST /customers/import` takes ≤500 rows, **skips** existing phones (never overwrites),
  safe to send twice; `GET /customers/export?business=` streams one business as a UTF-8 CSV
  (BOM, formula-injection guard in `utils/csv.js`), logs who exported, 10 an hour per user.
  `Customer.source` is `order` | `manual` | `import`.
- **Presence.** `utils/presence.js`: a person is **online** with ≥1 live socket (tabs count once;
  a 20 s grace stops a refresh blinking them offline). **Last active** is a different fact:
  `User.lastActiveAt`, written from `protect` at most once a minute per person (no `updatedAt`
  churn) and when they go offline. `GET /users/presence` lists who is online; changes are emitted
  on `presence` **only** to the `presence` room, which sockets join if they can read users.
  Every session now connects its socket, but business events are joined only with
  `notifications:read` (the rule was client-only before). In memory = one API process; scaling
  out needs the Socket.IO Redis adapter.
- **Owner withdrawals are not an expense.** `profitAndLoss` also returns
  `ownerTookPaisa` (every capital-sourced entry's debit to an equity account, except
  Retained Earnings — so Drawings **and** partner capital accounts, but not a profit
  share) and `leftInBusinessPaisa`. `POST /finance/capital` takes an optional
  `purpose` (`home` | `personal`) that only changes the cash-book words.
- **Owner money needs a partner when there are partners.** `POST /finance/capital`
  (the shared owner account) answers **400** while the business has an **active**
  partner — for money in _and_ out — and says to choose the partner. Owner money then
  goes through `POST /partners/:id/invest|withdraw`, which names who it was. Enforced
  on the server because the screen can't be trusted to: someone with Money access but
  no Partners access can't even read the partner list, so the screen thinks there are
  none. A partner who has left (`isActive: false`) no longer blocks it. Raw accountant
  entries (`/finance/manual`) stay outside this rule.
- **More expense accounts.** `META_ADS` 5500, `OTHER_ADS` 5510, `OFFICE` 5420 are in
  `DEFAULT_CHART`; `ensureChart` adds missing accounts to existing businesses the
  first time they are used, so no migration is needed. Do not rename an existing
  account's `name` in `DEFAULT_CHART` — only new businesses would see it.
- **Idempotent order creation.** `Order.clientRef` (made by the app) with a **partial**
  unique index on `{ business, clientRef }` — partial, not sparse, because a sparse
  compound index still indexes every order. `createOrder` answers a repeat with the
  existing order (**200**, not 201), and the unique-index loser of two racing sends
  gives its stock back and returns the winner. A racing loser can burn one order
  number (accepted).
- **Order notes.** `Order.customerNote` is what the customer asked for (set at
  create, `PUT /orders/:id/customer-note`); `Order.note` is the team's, shown as
  **Reason** in the UI — the field was not renamed, so no migration or API change.
- **Business look.** `Business.logo` is a base64 `data:` URL of **png/jpeg/webp only,
  ≤ 150 KB** (never SVG — it can carry script — and never a remote URL; limits in
  `utils/constants.js`, enforced in `schemas/businesses.js` and the model) and
  `brandColor` is `#rrggbb`. `null` removes either. The business **list** and
  `/auth/me`'s assigned businesses include them, so the switcher can draw them —
  keep them out of any other lean list.

### 10.13 Fixed assets — a list, and selling one (Round 16, `utils/fixedAssets.js`)

Buying an asset (`POST /finance/assets`, now with a `name`; an older app's memo becomes the name) posts Dr Fixed Assets / Cr money
or a supplier **and** lists a `FixedAsset` — if listing fails the purchase is reversed, never one without the other. The app then
knows what the item cost, so **selling it books the gain or loss itself** (`POST /finance/assets/:id/sell`, `journal:create`):

|                  | Posting                                                                                                         |
| ---------------- | --------------------------------------------------------------------------------------------------------------- |
| money in         | Dr the money account — the price (when sold for something)                                                      |
| depreciation     | Dr Accumulated Depreciation — this item's share, **set only by an accountant** (`accounting:create`); default 0 |
| the asset        | Cr Fixed Assets — what it cost                                                                                  |
| below book value | Dr **Loss on selling assets** (5260) — book − price. Bought 2,800, sold 2,500 → a Rs 300 loss                   |
| above book value | Cr **Gain on selling assets** (4300) — price − book                                                             |

_Thrown away_ is the same with a price of 0 (`throwAway`): the whole book value is a loss and no money moves. Book value = cost −
the item's depreciation. The asset is **claimed** with one conditional update first (two taps can not both sell it) and released if
posting fails; a sale can not be dated before the day it was bought; a price needs "where the money came in". `POST
/finance/assets/:id/undo-sale` reverses the entry and puts it back in use (only the sale can be undone, once). The journal refuses
to reverse an `asset-sale` entry ("Undo this on the asset") or the purchase of a sold asset; reversing the purchase of an unsold one
is allowed and marks it _thrown away — purchase reversed_. `GET /finance/assets?business=&status=` and `/:id` read the list (cost,
book value, sale in rupees). `asset-sale` is a hand-entered kind (`HAND_KINDS`): **ledger clear deletes the assets with their entries**
(and snapshots them). Earlier purchases were listed once (`assets:import`, since removed).

### 10.14 Taking back an order recorded by mistake — "void" (Round 18, `utils/voidOrder.js`)

Delivered, returned and refunded are final (`ORDER_TRANSITIONS`), and there is no order delete — so a wrong tap (a sheet
order marked **Paid** instead of returned, then **Refund**) had no way out and left a refund due nothing could clear. A
**void** says "this never happened", the way accounting software does, **never a delete**:

- `GET /orders/:id/void-preview` (posts nothing) and `POST /orders/:id/void { reason }`, both `orders:delete` (a new action,
  "take back an order that was recorded by mistake"), scoped. **Admin only by default:** `OWNER_ACCESS.orders` is now an explicit
  `read/create/update` list, so a Business Owner is not given it until an Admin chooses.
- **Every entry the order made is reversed** — found by `source.ref === order id` (plus its explicit links), minus reversals and
  entries already reversed (an un-marked Paid) — by `reverseEntry`, with the memo "Taken back: order #N — reason". `reverseEntry`
  dates the mirror **today** and does not check the lock, which is the standard void: **a locked week keeps its reported figures** and
  the correction lands in the open period. So an old order voids fine; the one lock rule is that **today** must not be locked
  (`latestLock`).
- **Stock is put right as if the order never existed** (`stockToPutBack`): held statuses (created … dispatched) and delivered put
  back what the order took, less pieces already sent back; returned / refunded / cancelled gave theirs back already, so nothing is
  added twice. Invariant: afterwards every account balance and the shelf are what they were before the order was taken
  (`test/voidOrder.test.js` asserts it account by account).
- **The record stays**: status `voided` (terminal, reached only through the endpoint), `Order.voided { by, at, reason,
previousStatus }`, the number, `clientRef` and `shopifyOrderIds` untouched — so the Shopify sync never re-imports it and no number
  is reused. `deriveCustomerMoney` sets `refundDuePaisa` to 0. Refund, advance, remove-money and un/mark-paid refuse a voided order
  (a second reversal would double-count).
- **Refused, in words, naming what to undo first** (`refusalFor`; nothing is posted): already voided; part of an exchange or swap
  (or an order made by one); **dispatched on a courier** (cancel the parcel or mark it returned first); settled on a **courier
  invoice** or a **PostEx receipt**; money **kept as credit** on the customer's Khata; paid from the customer's Khata; **material
  costs or made-from-scratch stock** (remove them on the order first — not handled by the void); **today is locked**.
- **No transactions here, so**: everything refusable is checked first; the work is **claimed** in one conditional write
  (`voidingAt`, stale after 10 minutes) so two taps make one void; and if a step fails the mirror entries it made are deleted
  (nothing else has seen them) and the stock is taken out again (`unwind`). `voidDeps.beforeStock` lets a test fail half-way.
- **Left out everywhere a voided order would lie**: the Orders list hides it unless `?status=voided` (`middlewares/hideVoided.js`,
  after `can()`), `orderSummary` and `customerStats` and the customer history ignore it. A new status leaves `$in` lists by itself;
  any code that counts by `$ne` / `$nin` / a group by status must be checked when it is added.
- Not built: a notification (the order's timeline and the journal carry it), and an "undo the void".

### 10.15 Brands (Round 19, `models/Brand.js`, `utils/brands.js`, `routes/brands.js`)

One business may sell several brands, and one parcel may hold articles from two of them. A brand is **master data per
business**, linked to an article by id (optional), and — from the order step — snapshotted by name on the order line.

- **One brand per name.** `brandKey(name)` = `plainName` (case, spacing, look-alike dashes) **plus** a hyphen or underscore read as
  a space, so "Qam Style", " qam style ", "QAM-STYLE" and "qam_style" are one brand; a unique index on `{ business, nameKey }`
  enforces it. It is **not** the key the Shopify importer uses for products (`plainName` alone — there a hyphen can matter).
  Another business may have the same name. Limit 200 per business (`MAX_BRANDS`), name 1–60 characters.
- **Create or get** (`findOrCreateBrand`): the same name returns the existing brand (200; a hidden one is shown again), a new
  one is made (201). Two people adding "Glow" at once: the unique index lets one create it, the other is handed that one — nobody
  sees an error.
- **Never deleted.** `PUT /brands/:id { name?, isActive? }` renames or hides; hiding removes it from pickers only, old orders keep
  showing it. A rename into another brand's name is a 400.
- **Permissions are the task's, not a new resource** (§6.4b; `canAny` in `middlewares/permissions.js`, any one `[resource, action]`
  is enough, the widest scope wins, fail closed). `GET /brands/lookup` (names only, five at a time): `products:read`,
  `orders:create`, `orders:update`. `POST /brands`: `products:create|update`, `orders:create|update`. `PUT /brands/:id`,
  `includeHidden=true`: `products:update`. `GET /brands` (the Brands page, with `articles` counts): `products:read`. A business
  outside the person's scope is a **404**. `test/permissionDescriptions.test.js` scans `canAny([...])` too.
- **An article's brand** (`Product.brand`): optional; must be an active brand of the article's own business (`assertBrandOf`, 400
  "Choose a brand from this business" — also for a bad id). An edit that leaves `brand` out keeps it, `null` clears it, and a brand
  that was hidden after it was chosen stays on that article but cannot be newly chosen. The Stock list populates `brand` and
  filters `?brand=<id>` or `?brand=none` (`middlewares/brandNone.js`, which replaces `req.query` with `defineProperty` — Express 5 re-reads it
  from the URL on every access, so a `delete` on it does nothing; it only worked because `express-xss-sanitizer` happens to pin it first).
- **An order line's brand** (`Order.items[].brand` + `brandName`, built in `buildLineItems`, so create, edit, replacement and swap all
  follow one rule). A line sent **without** a `brand` takes the article's (only if that brand is still active — a hidden one is not
  carried onto new lines); an **id** is another of this business's active brands (a 400 otherwise, before any stock is reserved);
  **`null`** is no brand on that line. On an **edit** a hidden brand the line already carries may stay (`keepBrands`), and a changed
  brand puts "Brand changed on <article>" (from → to) on the timeline. `brandName` is a **snapshot like `productName`**:
  `renameBrandOnOpenOrders` (called by `PUT /brands/:id` when the name changes) renames it on orders in `BEFORE_DISPATCH` only —
  dispatched and later orders keep what they went out under. Custom-work lines carry no brand (v1). The Shopify importer builds
  orders through the same handler, so a matched article's brand arrives by itself; Shopify's own `vendor` is not mapped. A second
  Shopify order **merged** into an open one re-sends the existing lines **with their brand** (`brand: i.brand ?? null`), or the edit would put
  the article's brand back on a line a person had changed (tested).
- **The Orders list** carries `items.brandName`, searches it (`ORDER_SEARCH_FIELDS`), and filters `?items.brand=<id>`
  (`{ business, items.brand }` index) — a parcel with two brands appears under both.
- **The courier slip** (`contents()` in `utils/couriers/booking.js`): with `Business.brandOnSlip` on (the default; the parcel preview
  uses the same function) the contents are grouped by brand in the order they first appear, "Qam Style: Kurta (M) x2, Lawn Suit ·
  Glow: Serum (One)"; lines with no brand and custom work come last, unlabelled; no brand anywhere, or the switch off, gives exactly
  today's text. PostEx gets 300 characters; TCS's adapter cuts the contents to 50, so a brand-grouped text can be cut short there —
  the reason the switch exists. A booked parcel is never changed when a brand is renamed later (PostEx cannot update one).
- **Sales by brand** (`brandSales` in `utils/reports.js`, `GET /finance/reports/brand-sales?business=&from=&to=`, `reports:read`, an
  unassigned business is a **404**): the **same orders and dates as the product report** (delivered orders only, so a returned,
  cancelled, dispatched or taken-back order never counts), each line under its own brand — a parcel with two brands appears under
  both — and lines with no brand as one **"No brand"** row, last. The brand is named as it is called now (a rename shows once); the
  line's saved name only when the brand record is gone. Rupees. **`cost` and `profit` are left out unless the person may see
  costs** (checked in the controller with `userCan`, because the sales themselves need only `reports:read`, unlike the product
  report which needs both).
- `widestScope` now lives in `utils/permissions.js` (the third caller: party lookup, money-account lookup, `canAny`).

### 10.16 On the shelf, on orders, free to sell (Round 20, `utils/stock.js`, `utils/orderStock.js`)

Before this round an order took its pieces off `stock` the moment it was created, so a Created, Booked or Confirmed order lowered the
Stock screen (and, with "keep selling when out of stock", took it below zero) while the pieces were still in the room. Not touching
stock until dispatch is not the fix — nothing would then protect a piece from being sold twice. The industry's answer (Shopify:
on hand / committed / available; Odoo, Zoho, NetSuite the same) is three numbers:

| Number           | Field                                          | Means                                                                                 | Changes when                                                   |
| ---------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| **On the shelf** | `stock + reserved` (computed, never stored)    | pieces physically in the shop                                                         | received, made, **dispatched**, returned                       |
| **On orders**    | `variants[].reserved`, `Product.totalReserved` | pieces promised to open orders, still on the shelf                                    | an order is taken (+), edited / cancelled / **dispatched** (−) |
| **Free to sell** | `variants[].stock`, `Product.totalStock`       | shelf minus on orders; may go below zero on an article that keeps selling ("3 short") | held, un-held, received                                        |

**`stock` keeps meaning free to sell**, so every check already written against it (the conditional never-oversell decrement, the
goods-received send-back limit, stitching, consignments, the order form's shortfall warning, low-stock alerts) stays correct.

- **One helper per movement** (`utils/stock.js`), each one atomic `$inc` that keeps the size and the product total in the same write:
  `holdStock` (= `reserveStock` + `reserved`, the same `$elemMatch` conditional), `unholdStock`, `shipHeldStock` (dispatch: only the
  hold ends, so the shelf drops), `reholdShipped`. `reserveStock` / `releaseStock` still mean physical movements.
- **`Order.stockReserved`** is true while the order's pieces sit in `reserved`. `utils/orderStock.js` is the only place that decides
  what a transition does, by that flag: `holdForOrder` (new open order, reopen), `giveBackOrderStock` (cancelled → `unhold`; an order
  already off the shelf, or taken before this rule → plain `release`), `shipOrderStock` (dispatch — a no-op without the flag),
  `undoShipOrderStock` (dispatch that failed to save; courier cancel with "reopen"), `swapOrderStock` (an edit: old lines back, new
  lines held, the old restored exactly if the new can not be met). **An open order taken before this rule has no flag** — its pieces
  are already off `stock` — so it never takes anything off `reserved`; editing it converts it.
- **Walk-in counter sales** are born delivered: `reserveStock`, no flag, the shelf drops at once. **Consignments** hand goods over:
  physical, never held. **Returns, refund returns, partial returns, swap old items** restore with `releaseStock` (free + shelf).
- **Dispatch** is where it happens: `updateOrderStatus` ships the held pieces **last** — after the booking and everything else
  that can refuse — and puts them back if the save fails. A courier cancel with `reopen` re-holds them; without it the order is
  Returned and the pieces come back as free stock.
- **Void** (§10.14): an open flagged order just ends its hold (`unholdStock`); a dispatched / delivered one, or an older one, puts its
  pieces back plainly. The unwind restores the hold too.
- **Traps found while building it:** `updateProduct` rebuilds every variant by hand, so it must carry `reserved` (like `stock`) or an
  article edit would wipe what open orders hold (tested); the send-back limit stays free to sell and its message says how many more
  are "held for open orders"; with oversell, dispatching before the stock arrives still takes the shelf below zero (as it always did).
- **The invariant** (`test/helpers/stockInvariant.js`, asserted after every flow in `test/stockOnShelf.test.js`): for every size,
  `reserved` is exactly the pieces on open orders that are flagged, no flagged order has left the open states, and `totalReserved`
  is the sum of the sizes. A change that breaks it breaks a customer's promise.
- **Existing data:** `backfill:reserved` set each size's `reserved` from the open orders once (since removed).
- The Stock list carries `totalReserved`; the detail carries `reserved` per size. Neither is a cost, so `hideCosts` is untouched.

### 10.17 Privacy and security for Shopify's protected customer data (Round 21)

Shopify asks every app that reads customers' names, phones and addresses sixteen questions. These are the answers the code keeps true:

- **Access log** (`models/AccessLog.js`, `middlewares/logAccess.js`). Every route that hands out customers' personal data ends with
  `logAccess(kind)` (`ACCESS_KINDS` in `utils/constants.js`): the order and customer lists and detail pages, the customer history,
  suggestions and CSV export, the single and batch airway bills, the parcel preview. It writes **after** the reply has gone and only
  for a reply below 400, so it never slows a screen and a refused request is not a look. A row is who, kind, business (from the
  loaded record, else `?business=` / body), the record id, the IP and the time — **never the customer's details**. A TTL index removes
  rows after `ACCESS_LOG_DAYS` (365). **A new route that returns customer data must add `logAccess`.** Read with
  `GET /system/access-log?business=&user=&ref=&from=&to=&page=&limit=` (**Admin only**, `requireAdmin`; `validateQuery`), newest
  first. A business reset never deletes it (`resetFilter` returns null for `AccessLog`). There is no screen for it yet.
- **Passwords** (`utils/passwordRule.js`, mirrored in `frontend/src/lib/passwordRule.ts` — change both). A **new** password (reset,
  set, change, seeder) must be at least 12 characters, use more than two different characters, not be in the common list, and not
  contain the person's email name (4+ letters), the last 7 digits of their phone, or be their first name with only digits and
  symbols around it. The Zod schemas check what needs no user; the controllers check the rest. The model's `minlength: 8` stays, so
  existing passwords keep working until they are changed. bcrypt cost 12.
- **Incident response**: `ops/INCIDENT_RESPONSE.md` (contain, assess, notify affected merchants within 72 hours, recover, learn).
  The public pages `/privacy` and `/terms` (frontend `features/legal`, facts in `src/config/legal.ts`) promise the same.
- **Not code, still the owner's:** whether the VPS disk is encrypted at rest (ask the host); the contact mailbox and provider names
  in `config/legal.ts`; deleting a merchant's data on request is a manual operation today.

### 10.18 Sent a different size (Round 24, `utils/sentSize.js`)

An order for M went out as L (no M, the customer agreed on the phone). What is wrong is the **order**, not the stock — stitching L into M would
move cost and re-average both sizes, and means nothing to a cosmetics shop. So the order line is corrected to the size that really left and
stock follows the shipment. Words everywhere: "Sent a different size", never swap, exchange, stitch or variant.

| Status                                     | Stock                                                                                                                             | Money                                                                                                                           |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| created … confirmed, booked                | refused: "Edit the order to change its size."                                                                                     | —                                                                                                                               |
| **dispatched**                             | M back on the shelf (`releaseStock`), L taken **unconditionally** (`takeSent`: the piece is already gone, so L may go below zero) | none; the line's cost becomes L's current cost and `oversold` the part L did not have, so delivery books L's cost               |
| **delivered**                              | the same                                                                                                                          | one entry **dated today**, `source: { order, ref }`: Dr/Cr Cost of Goods Sold / Inventory for `n × (cost L − cost on the line)` |
| **returned**                               | **nothing** — the L went out and came back while the records said M, both nets are already zero                                   | none; the line is relabelled only                                                                                               |
| refunded, exchanged, cancelled, taken back | refused in words                                                                                                                  | —                                                                                                                               |

- **Routes** (`orders:update`, scoped, no `logAccess`): `GET /orders/:id/size-options?line=` (other sizes of that line's article, `{ variantId,
label, freeToSell }` — a count, never a price or cost, so a person who changes orders needs no Stock access), `GET
/orders/:id/sent-size-preview?line=&variantId=&quantity=` (the refusal, or `from`/`to`, `toShortAfter`, `slipSaysOld`, and `costChangePaisa`
  **only** with `costs:read` on a delivered order) and `POST /orders/:id/sent-size { line, variantId, quantity, note? }`.
- **The line.** The whole line: `variantId`, `variantLabel`, `unitCost`, `oversold` change; `unitPrice`, brand and name stay (the customer pays what
  was agreed; the order total never changes). Some of its pieces: the line shrinks and a new one is added. If the order already has a line of the
  same article, size, price, brand **and cost**, the pieces join it (one line per size).
- **Refused, in words, before anything is written** (`sentSizeRefusal`): wrong status; the size already on the order; another article ("a different
  article is an exchange"); part of the line already came back or the order is part of an exchange or swap; a quantity outside 1..the line's; delivered
  with **today** in a locked week (the entry is dated today); a void or another size change running (`voidingAt` / `sizeChangingAt`, stale after 10
  minutes). `voidOrder` in turn refuses while `sizeChangingAt` is claimed.
- **Order of writes** (no transactions): claim `sizeChangingAt` in one conditional write → re-read and re-check inside the claim → post the entry (a lock
  refuses here, before stock) → take L → give M back → change the lines, one `items` activity line, save → release. On any failure the entry is deleted and
  the pieces put back, then the claim released (`sentSizeDeps.afterTakeSent` lets a test fail half-way).
- **Later steps need no change:** a return restores L, a refund or exchange credits and restocks L, and a take-back puts L back and reverses the size entry
  with the sale (all share `source.ref`). A booked courier parcel still says M on its slip — PostEx cannot update one; the preview says so.
- Not built: a different **article** (an exchange or a new order), a different price, refunded/exchanged orders or a line that partly came back, telling the courier.

### 10.12 TCS (rewritten Round 24 from real replies — tracking and payment status proven live, booking proven on TCS's test service)

`utils/couriers/tcs.js` is a second adapter behind the same interface as PostEx, chosen by `integration.provider`. Evidence: the saved,
scrubbed replies in `client_details/tcs-api/probe/replies/` (the test server `devconnect`, and the **live** server `ociconnect`, read-only),
copied into `test/fixtures/tcs/`. The old client-id / secret sign-in is gone: TCS discontinued it.

- **Sign-in.** The business makes a **bearer token** in TCS's portal (valid about three years; making a new one stops the old one). The bearer alone is
  enough for the city list, **tracking** and **payment status**. Cost centres (pickup points), **booking, label and cancel** also need an `accesstoken`,
  made from the bearer plus the account's username and password and remembered until it expires. Saved as ONE encrypted secret
  `{ bearer, username, password }` (`secretBox`, never returned or logged). The session cache key is the host plus a hash of (bearer, username, account), so
  two businesses with different tokens never share an accesstoken.
- **Connection facts** (`Party.integration`, `utils/couriers/tcsConnection.js`): `environment` (`live` default, or `test` — **refused on a business marked
  real data**), `accountNumber` and `accountKey` (= `tcsAccountKey`, the same fingerprint a statement is checked against, so a connection and a TCS statement always
  agree), `serviceCode` (`O` Express · `D` Economy · `OLE` Overland), the pickup point in `pickupAddressCode`, `labelType` (1 = 3 copies on A4, 2 = 1 copy,
  3 = 6×4), `tokenExpiresAt` (read once from the token's own `exp`, the token never logged), `needsReconnect`. **Saving a token tests it first** (an accesstoken, then the
  cost centres): a wrong one saves nothing, says why, and the old one keeps working. `GET /couriers/providers` builds the form from `PROVIDER_FORMS.tcs`.
- **A token TCS stops accepting** (a 401): the connection is marked `needsReconnect`, **every connection on the same `accountKey`** too, one bell each
  (`TCS needs to be connected again`), and `adapterFor` refuses to call TCS again until a token is saved. Saving it clears the flag, and may offer to save it for the other
  businesses on the account (`alsoUpdate`, only ones the person manages). From 30 days before `tokenExpiresAt` a bell rings once a week (`warnTcsExpiry`, in the courier
  tick). One TCS account may serve several businesses, each connected separately with the same token, exactly like PostEx.
- **Booking.** `POST /ecom/api/booking/create` answers HTTP 200 even when it refuses (`consignmentNo: null`, a `FAILURE:` message): **success is only a 12-digit
  consignment number**. The body carries both `citycode`s (matched by name with `cityMatchKey`, sent as TCS's code; a name with two codes or none is refused first, with
  near names), `skus[].uom: "KG"`, `costcentercode`, the service, and our order number as `referenceno`. "Given Origin is not matched with cost center origin" reads
  "TCS's pickup point does not match your city". Cancel succeeds on `SUCCESS` and on `No Record Founds` (already cancelled). Label: `print/label` as a PDF.
- **Stages** (`utils/couriers/statusWords.js`, `tcsPhase`) read **codes first**, from `deliveryinfo`: `OK` → delivered, `RS` → returned (the only two final
  codes), **`RO` → returning, sticky** (afterwards the scans say "Out For Delivery" again because the parcel is being delivered back to the shop — a word-based stage
  would flip), the newest code `RD` `CN` `HN` `NR` `NM` `MO` `WM` `WA` `BA` `BD` `IA` `UL` `NP` `CS` `RC` `CA` → attempt failed (`RD` alone is a refusal, **not** a return: TCS may try
  again), `OH` `TH` `HF` `SC` → at warehouse. With no code yet the newest scan's words decide ("Shipment Picked Up", "Arrived at TCS Facility", "Departed From TCS
  Facility", "Out For Delivery"); anything else is `unknown`, shown in TCS's words and logged once. Evidence (live, 2026-12-04): …764 OK · …767 RS after RO and RD · …779 RO
  with a later Out For Delivery · …802 RD alone · …774 BA · …789 no code. Dates are Pakistan time in two shapes ("Tuesday Dec 01, 2026 15:01", "Wednesday Dec 2, 2026 22:52");
  an unreadable one keeps the step with no time. **Never kept:** the shipper, the consignee, who signed, TCS's "contact customer services" boilerplate.
  The adapter's status is "Delivered" / "Returned" only for `OK` / `RS`; confirming still needs two matching checks, and **auto-confirm starts OFF for TCS** until a month of live use.
- **Charge** (`paymentStatus`): `GET /ecom/api/Payment/status?customerno=&cnno=`. The charge is **delivery + OSA + sales tax — never the fuel field**: `delivery charges`
  already holds the 30 % fuel, and the fuel figure is a breakdown (proved against TCS's own statement, which deducts shipping × 1.30 × 1.16). TCS truncates delivery to whole rupees, so
  the sum can be up to about Rs 1 under the statement: **a figure to check, never final money** — a parcel's `track()` pre-fills `fee` + `tax` (so the charge box, as PostEx's fee does)
  once TCS has billed it, and the statement's "Courier charge difference" line (§10.11) books the gap. `detail: null` / "Invalid CN" is "not billed yet", not an error. A paid parcel reads
  `payment status: "Y"`, the gross COD as `amount paid`, the withholdings, and a payout time in Pakistan time. Amounts are read as text into integer paisa, never floats.
- **Limits it enforces before sending:** COD ≤ Rs 250,000, a pickup point that exists with an 11-digit phone, names cut to TCS's first/middle/last fields, the address across three 120-character
  lines. No load sheet, shipper advice or "parcels made on TCS's site" list exists in this API (a plain refusal or an empty list). Recording TCS payments automatically stays refused:
  payouts come from the statement (§10.11 "Adding a TCS statement"). A swap at the door on TCS stays refused (no replacement type).
- Demo only: `TCS_BASE_URL` points the adapter at a stand-in; the server refuses to start in production with it set (like `POSTEX_BASE_URL`).
- Not built: the tracking webhook, shipper advice, reverse pickups, complaint tickets, and TCS auto-confirm.

---

## 10.20 Where your money is (`utils/holdings.js`)

`GET /finance/reports/holdings?business=` (`reports:read`, amounts in paisa, always today). **Stock total** = every size's pieces on the
shelf (`max(0, stock + reserved)`) × cost price. **Opening** = the signed Opening balances (3200) amounts in `batch` entries (stock) and
`material` entries (materials) — signed so a corrected or taken-back batch counts once. **Rest** = total − opening, and may be below
zero. Parcels dispatched and not delivered are shown apart (`onTheWay`, at the order's cost): they left the shelf but not the books, so
the stock list and the books differ by design. Without `costs:read` the value fields are absent; without `journal:read` `money` is absent.
`GET /finance/journal/kinds` lists a business's entry kinds with counts.

## 10.19 Two-step sign-in (`utils/twoStep.js`, `controllers/twoStepController.js`)

Authenticator-app codes only (TOTP, 6 digits, 30 s). **A session exists only after every sign-in step**: when a second step is due,
`login` and `resetPassword` answer `{ success, twoStep: 'code'|'setup', ticket }` and nothing else (no token, cookie or session;
`lastLogin` and the new-device note happen only in `completeSignIn`). These replies are not the `data` envelope, on purpose.
A ticket is hashed, lasts 5 min (`code`) or 15 (`setup`) and is used once. A code is accepted only after the last used step (one
conditional write), so it can not be replayed; 5 wrong end the ticket, 10 in a row lock for 15 minutes and email once. Backup codes:
10, shown once, stored as SHA-256. The secret is encrypted with its own key `TWO_STEP_SECRET_KEY`.

**The switch** (`PUT /system/settings/security`, resource `settings`, never delegated): turning it on needs the key, the Admin's own
two-step and a session that passed it, and deletes every session without `twoStepAt`. While on, `protect` and the socket refuse such
a session (401). A person can turn their own off only while it is off. `POST /users/:id/two-step/reset` (delegation rules, never
yourself) clears it and signs them out. **Break-glass, on the server:** `npm run two-step:reset -- --user <email|phone> [--switch-off]
[--apply]`. Sessions carry `twoStepAt`; a password change keeps the current device's.

## 11. Known Gaps

Honest list. Nothing here is a blocker for building features, but each will
cost more the longer it waits.

- **Redundant index:** `{ business: 1, createdAt: -1 }` on orders is now covered by `{ business: 1, createdAt: -1, _id: -1 }`. Dropping it needs `syncIndexes` — a later cleanup.

### Should do next

| Gap                          | Why it matters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Request validation (Zod)** | Done (core routes): `middlewares/validate.js` + `schemas/` runs Zod after `protect`/`can`, before the controller — it 400s with the field-error array (§4.1), strips unknown keys, and preserves the JWT-stamped `createdBy`/`updatedBy`. **`validateQuery(schema)`** does the same for a GET's query string (numbers coerced, defaults filled, `req.query` replaced — Express 5 gives it a getter only, so it is `defineProperty`, not an assignment); wired on **`/finance/cashbook` and the courier wallet's two reads**, and the pattern for any new list endpoint. Wired on **finance, partners, orders, consignments, auth, push, businesses, categories, parties, customers, roles, users**. **Still to do:** `products` and `production` (deeply nested variant/cost-line bodies — do each with a live create check). |
| **Tests**                    | Done (initial, risk-based): `node:test` accounting + permission suite in `test/` (ledger invariants, order/walk-in/courier posting, charges at outcome, courier settlement, party transactions, salary + advances, cash book, batch correction, partner distribution, resolver matrix), run against a throwaway Mongo (`MONGO_TEST_URI`). Run via `npm test`, enforced in CI. Expand to more controllers over time.                                                                                                                                                                                                                                                                                                                                                                                                           |
| **ESLint + Prettier**        | Done: oxlint + Prettier configured (`.oxlintrc.json`, `.prettierrc.json`), a composite `npm run check`, a CI workflow, and a husky/lint-staged pre-commit that blocks unformatted / lint-broken commits.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **Structured logging**       | Done: `pino` + `pino-http` route every runtime log through one logger (`utils/logger.js`) — JSON in prod, pretty in dev, `silent` under test; per-request correlation ids; redacts the `authorization`/`cookie` headers and any `password`. Mounted where morgan was (§5). The seeder (a CLI) and `config/env.js` (runs before the logger exists) intentionally stay on `console`.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Env validation at boot**   | Done: `config/env.js` (imported first in `server.js`) fails fast on a missing `MONGODB_URI`/`JWT_SECRET` instead of surfacing it at first login.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

### Deferred deliberately

- **TypeScript.** Do Zod first — `z.infer` writes most of the types for you.
- **Auth token model (done).** Short-lived **access** JWT (`JWT_ACCESS_EXPIRE`,
  ~15m, carries `tokenVersion`) traded via `POST /auth/refresh` for a rotating
  **refresh** token — a random secret stored only as a SHA-256 hash
  (`models/RefreshToken.js`, TTL-swept) and delivered as an **httpOnly** cookie
  (`utils/refreshTokens.js`). Rotation consumes each token **atomically**
  (`findOneAndDelete`), so a replay — or two requests racing with one cookie — 401s
  (reuse defence). Logout revokes the token, clears the cookie, and bumps
  `tokenVersion`. A **password change or reset also deletes every refresh token**
  (`revokeAllForUser`; the reply gives the current device a fresh one) — bumping
  `tokenVersion` alone only killed 15-minute access tokens while other devices' cookies
  kept minting new ones. The live socket applies the same `tokenVersion` check as
  `protect` (`authenticateSocketToken`). Cross-origin deploys set `COOKIE_SAMESITE=none` (HTTPS).
- **File uploads.** Removed. If added back, note that writing to `public/` does
  **not** work on Vercel serverless — use S3, Cloudinary or Vercel Blob.

### Accepted trade-offs in the money flows

- **Oversold pieces are costed late.** A line delivered before any stock arrived is
  booked at cost 0 (flagged `costUnknown`), and the books are not corrected when
  stock comes in. Profit on it is overstated until then. A cost catch-up entry on
  arrival would fix it — not built.

- **Staff advances sit on Salaries Payable**, so an advance shows as a negative
  liability on the balance sheet rather than a separate asset. Profit is right.
- **Undoing a courier settlement** is an accountant action (reverse the entry in
  the journal); everyday users can't.
- The older finance read endpoints (trial balance…) answer **403** for a business
  outside scope; newer ones (`/parties/summary`, `/finance/cashbook`,
  `/finance/summary`) answer **404** as §6 requires. Align the old ones.

### Operational

- **`POST /system/reset` (admin data wipe) is a testing aid — and it clears ONE business.**
  It refuses unless `ALLOW_DATA_RESET=true`, refuses a business with `isProtected`
  ("real data", admin-only flag), and needs that business's exact name typed. It deletes
  every record carrying that `business` (read from the model registry, in
  `utils/businessData.js`), keeps the business, users, roles, categories and the order
  counter, and writes a JSON-lines copy to `ops/reset-snapshots/` first (gitignored; holds
  customer data). `GET /system/reset-preview` shows the counts. Remove the flag and the
  feature before real go-live. **It keeps the Shopify connection and every courier that has
  a saved connection** (`integration.provider` — the PostEx key), so nothing needs connecting
  again; the courier's saved "where it pays" account is cleared with the accounts.
- **`POST /system/ledger-clear` clears the HAND-ENTERED money of one business and keeps its
  orders** (Round 14, `utils/ledgerClear.js`). Every entry has two sides, so deleting an order's
  sale but keeping its payment would break the books; instead only what a person typed goes —
  `HAND_KINDS`: manual, capital, expense, payment, salary, transfer, opening, asset, loan,
  depreciation, closing — plus the **period locks**. Kept: everything the system posts (sales,
  `order-advance` / `order-refund`, courier invoices, PostEx receipts, goods, materials,
  production, consignments), a **transfer that touches a courier wallet** (a PostEx withdrawal:
  its balance must not move) and a **payment tagged to a customer's khata**. A reversal carries
  its original's kind, so the pair is deleted together (refused if it would split). Own switch
  `ALLOW_LEDGER_CLEAR=true`, **allowed on a protected business**, exact name typed, a
  `<business>-ledger-<stamp>.jsonl` copy of exactly what is deleted written first (refused if it
  cannot be). `GET /system/ledger-clear-preview` lists what goes by kind and every money account's
  and khata person's balance **now → after**. Admin only. Turn the flag on for the day, then remove it.

- **Rotate the VAPID keypair per environment.** A fresh pair is in the local
  envs; the one committed to the old repository is public — never reuse it.
  `npx web-push generate-vapid-keys`.

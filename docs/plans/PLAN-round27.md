# Plan — Round 27: newest first, typed tracking checked at once, materials on drafts, business switch, Node 26 + security, two-step sign-in

Branches: see the table below. P0–P8 go on **`fix/courier-number-check-followup`** in both repos (it already holds the wallet fix `d4cbb87`, the script
clean-up `94f695a` and the frontend `b1fc02e`). One commit per phase, one-line imperative message, no co-author line.
**Backend first, then frontend** (deploy order too). Read root `CLAUDE.md`, `backend/CLAUDE.md` and `frontend/CLAUDE.md`
before starting; every rule there applies (plain words, Pakistan days, paisa integers, 404 not 403, `can()` on every route,
Zod on every new body/query, no cross-feature internal imports, `AmountInput`, 44 px targets).

Nine requests, **three branches** (root §5.4: one concern per change; a security fix must not wait for a feature round):

| Order | Branch (both repos)                          | Parts                                                                             | Ships                                            |
| ----- | -------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------ |
| 1     | `chore/node26-security`                      | **Part S**: Node 26 LTS, every audit warning, small hardening                     | first, alone                                     |
| 2     | `fix/courier-number-check-followup` (exists) | **P0 → P1 → P2 → P3 → P4 → P5 → P6 → P7b → P7 → P8** (P7 uses `canPick` from P7b) | after S                                          |
| 3     | `feat/two-step-sign-in`                      | **Part T**: two-step sign-in with an authenticator app                            | after S; may be built beside 2 (auth, not lists) |

Rebase each branch on `master` after the one before it merges. Inside each: backend, deploy, check, then frontend.

| #   | Request (owner's words, cleaned)                                                                         | Phase |
| --- | -------------------------------------------------------------------------------------------------------- | ----- |
| R1  | Lists newest first. Khata is oldest first and you have to scroll to the end; find the others too         | P1–P2 |
| R2  | A tracking number made on the courier's portal and typed in: show its status if found, warn if not       | P3–P4 |
| R3  | Raw materials: show what draft batches will use and what is free, like stock's On orders / Free          | P5–P6 |
| R4  | Raw materials **Used up** and **Count** ask for an optional note                                         | P6    |
| R5  | Switching business while a record of the old business is open still shows it. Find related bugs too      | P7    |
| R6  | Every scrolling list loads 10 rows at a time, newest first (Raw materials too); search boxes stay 5      | P0    |
| R7  | The business switcher is a search box (an Admin will have hundreds of businesses)                        | P7b   |
| R8  | Move to the latest Node and fix every security warning, so there is no known security issue              | S     |
| R9  | An Admin settings page with a switch: everyone must sign in with an authenticator app; no app, no way in | T     |

---

## What is true today (checked in the code on 2026-12-13)

Read this before building; it is why each phase is shaped the way it is.

- **Khata statement**: `GET /parties/:id/statement` → `partyStatement` → `subledgerStatement` (`backend/utils/ledger.js`)
  loads **every** entry, `sort({ date: 1, createdAt: 1 })`, and returns all rows with a running balance. The page
  (`frontend/src/features/parties/pages/PartyDetailPage.tsx`) renders them in that order, so the newest is at the bottom of a
  long list. There is no paging at all: it gets slower as a Khata grows.
- **Partner page** uses the same `subledgerStatement` (`partnerController.getPartner`), oldest first.
- **Courier open items** (`utils/courierInvoice.js`, the invoice page's parcel list) sort `createdAt: 1`.
- **Cash book** is already newest first and paged (`utils/cashbook.js cashbookPage`, Round 16). It is the model to copy.
- Ascending sorts that must **stay** (they are logic, not lists): `partyPosting.allocateCustomerPayment` (pays oldest sale
  first, §10.4), `batchTakeBack`, the courier/TCS/adopt pass queues (`adoptTry.at`, `lastSyncAt`, `paymentCheckedAt`,
  `tcsCheckedAt`), `trialBalance` / reports by account code, alphabetical pickers (brands, couriers, party lookup, partners,
  money accounts, customer CSV export). Do not touch them.
- **Typed tracking numbers** (`utils/couriers/adopt.js`): a dispatched order with a typed number is looked up only by the
  10-minute pass, at most hourly per order (`RETRY_MS`), and the bell rings after 24 h. The person who typed the number
  learns nothing at the moment of typing. The order page already shows an amber line from `adoptTry.reason`
  (`OrderDetailPage.tsx` ~line 604).
- **Materials adjust** (`POST /materials/:id/adjust`) already accepts and stores `note` (`schemas/materials.js`,
  `materialController.adjustMaterial`), and the history row already shows it (`MaterialDetailPage.tsx` ~line 236).
  Only the dialog (`AdjustMaterialDialog.tsx`) has no note box. R4 is a frontend-only change.
- **Draft batches do not hold material.** A draft cost line carries `material` + `materialQty` (a total for that line, not
  per piece); stock is taken only at close, all or nothing (§10.2d). Nothing shows how much is already promised to drafts.
- **Business switching**: `activeBusinessStore` holds the id; `BusinessSwitcher` only sets it. No record page compares the
  record's `business` with the active business except `CourierDetailPage`. For an Admin (scope `all`) the server correctly
  returns any business's record, so the old record stays on screen after a switch. **This is not a server leak** — the
  person is allowed to see both businesses — but it mixes two businesses on one screen and a later action (edit, a payment,
  a new order line) can land on the wrong business. The fix is in the frontend, and it must be thorough.

---

## P0 — One page size for every list that loads more on scroll

**Owner's request (2026-12-13):** every list that loads more at the end of the scroll uses the same number of rows per load.

**What is true today (checked 2026-12-13)** — seven different sizes, and one list with no limit at all:

| List                                                                                                                          | Rows per load today                 |
| ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Orders, Stock, Customers, Khata list, Resellers, Goods received, Production, Users… (`useInfiniteList` in `hooks/useCrud.ts`) | 10                                  |
| Cash book entries                                                                                                             | 20                                  |
| Brands page                                                                                                                   | 20                                  |
| Courier wallet parcels, Books journal                                                                                         | 25                                  |
| Courier invoices card                                                                                                         | 10                                  |
| Notifications page                                                                                                            | 15                                  |
| Customer's order history                                                                                                      | 10 (server default)                 |
| **Raw materials page**                                                                                                        | **200 at once, no scrolling**       |
| Search boxes (`SearchPicker`, §6.6)                                                                                           | 5 — **keep**, it is the picker rule |

And on the server, `middlewares/advancedResults.js` reads `limit` with **no maximum**: `?limit=100000` returns a whole
collection in one answer. That is a real gap (slow, and it lets anyone with read access pull everything in one call). The
hand-written lists cap at 20–100, each differently.

**Owner's decision (2026-12-13): 10 rows per load, everywhere a list scrolls** — Khata, Cash book, Orders, Stock, Raw
materials, every list. Search boxes stay at 5 (the §6.6 picker rule; they are not lists). The scroll trigger must fire
**before** the end (the `InfiniteScroll` sentinel a little above the last row, `rootMargin` about one screen), so 10 rows
never feel like waiting.

**Backend** (`utils/pageSize.js`, new):

1. `export const PAGE_SIZE = 10; export const MAX_PAGE_SIZE = 100;` and `pageLimit(raw, { fallback = PAGE_SIZE } = {})` →
   an integer in 1…100.
2. `advancedResults`: `const limit = pageLimit(req.query.limit)` — default **10** (was 25), **at most 100** (was none).
   Why 100: a few screens load a whole small list on purpose (roles in the user form, categories in the business form,
   "Select all" airway bills, the load sheet — `limit: 100` today). They keep working; nothing can ask for more. The
   business lists that load everything today (the switcher, the user form, the data reset) become search boxes in P7b.
3. Every hand-written list (`notificationController`, `customerController` history, `goodsReceiptController` suppliers,
   `financeController` journal, courier wallet parcels, courier invoices, cashbook entries, the new Khata / partner
   statements) uses `pageLimit` with fallback 10. Zod schemas that say `.default(25)` / `.max(…)` change to
   `.default(PAGE_SIZE).max(MAX_PAGE_SIZE)` (import the constants; no magic numbers). Pickers keep their own 5 (and their
   own smaller max).
4. **Newest first, with a tie-breaker, on every list.** Every `advancedResults` list already defaults to `-createdAt`, but
   only Orders and Raw materials add `-_id`. Two rows made in the same millisecond (an import, a Shopify burst, a seeder)
   then come back in either order and can repeat or vanish between loads — at 10 a load that is likelier than at 25. Make
   the **default** `'-createdAt -_id'` inside `advancedResults` itself (drop the per-route copies), and add `_id: -1` as the
   last key to every hand-written list: notifications (`-createdAt`), the Books journal (`-date -createdAt`), customer
   history (`createdAt: -1`), goods-receipt suppliers (`lastDeliveryAt: -1, _id: 1` → `_id: -1`). The **Brands page**
   (`getBrands`, sorted by name) becomes newest first like every other list (owner's rule: records newest first); the brand
   **picker** (`/brands/lookup`) stays by name, as every search box does. The courier list on Integrations is not paged and
   stays by name. Any route that still sends a client `?sort=` keeps it (only `MaterialPicker` does, by name — a picker).
5. Test (`test/pageSize.test.js`): `advancedResults` with no limit returns 10 and `pagination.next`; `limit=100000` returns
   at most 100; `limit=abc` → 10; one hand-written list (cashbook) the same. Run the whole suite: any test that assumed 25
   rows per page must be updated, and say which in the commit. Plus: 12 rows with the **same** `createdAt` page through
   10 + 2 with no repeat and none missing (the tie-breaker); the Brands page's first row is the newest brand.

**Frontend** (`lib/pageSize.ts`, new — `LIST_PAGE = 10`, `PICKER_PAGE = 5`):

1. `useInfiniteList` default `LIST_PAGE` (already 10; now from the constant). Check `InfiniteScroll`'s trigger fires about one screen early. Cash book, wallet parcels, journal, courier invoices card, notifications
   feed, brands page, customer history: use `LIST_PAGE`. Search boxes use `PICKER_PAGE`. Replace the scattered numbers;
   `grep -rn "limit: [0-9]" src` afterwards must show only `PICKER_PAGE` users, `limit: 1` (counts on Home) and the
   deliberate whole-list `limit: 100` loads listed above (leave a one-line comment on each saying why).
   **The server default drops from 25 to 10 for every caller that sends no `limit`.** Checked 2026-12-13: the only list call
   with no limit and no scrolling is `PartnersPage` (`usePartners({ business })`): make it `useInfiniteList` like the other lists.
   Also grep the `api/` files for direct `apiClient.get` calls to `advancedResults` routes that send no `limit`. Each one either
   scrolls, or passes an explicit limit with a comment saying why. No screen may quietly show the first 10 of a longer list.
2. **Raw materials page** becomes a normal scrolling list (`useInfiniteList`, **10 at a time** (owner, 2026-12-13), newest first, search kept). Its
   "worth on the shelf" total is computed from the loaded rows today — with paging that would be wrong, so it must come
   from the server: add `GET /materials/summary?business=` (`materials:read`, scoped; `{ count, valuePaisa }`, value only
   with `costs:read` via the existing `hideCosts`) or put it on the list reply. Never sum a page and call it the total.
3. Notifications' small bell list (`RECENT_LIMIT = 5`) is not a scrolling list — keep it.
   3b. **Never show a row twice.** These lists load by page number (only the Khata gets a cursor, P1). On a busy list (Orders
   while new orders arrive) a new row pushes the old page down and the next load repeats one row. `useInfiniteList` (and the
   other infinite hooks) flatten pages **dropping any `_id` already shown**. A cursor for every list is the full fix and is
   listed under "Not in this round".
4. Tests: the shared hook asks for `limit=10`; the materials page asks for page 2 on scroll and shows the server's total,
   not a sum of rows.

**Docs:** frontend §6 (one line: lists load 10 at a time, newest first, pickers 5, from `lib/pageSize.ts`; pages never
show a row twice), backend §5.3 (default 10, max 100, default sort `-createdAt -_id`, `utils/pageSize.js`).

---

## P1 — Backend: Khata and partner statements, newest first, a page at a time

**Files:** `utils/ledger.js`, `controllers/partyController.js`, `controllers/partnerController.js`, `routes/parties.js`,
`routes/partners.js`, `schemas/parties.js` (+ partners), Swagger JSDoc, `backend/CLAUDE.md` §10.6 / §10.2f.

1. Add `subledgerPage(business, dimension, id, { before, limit = 10 })` in `utils/ledger.js`. **Owner's decision
   (2026-12-13): load by "older than this" (a cursor), not by page number**, because orders and courier receipts post
   while someone scrolls, and page numbers would then show a row twice.
   - One aggregation: `$match { business, 'lines.<dimension>': id }` → `$addFields: { lineIndex: … }` (each line's position
     in `lines`, via `$unwind` with `includeArrayIndex`) → `$match` the same id on the unwound line (an entry can tag the
     party on two lines; each is a row, exactly as today) → `$sort { date: -1, createdAt: -1, _id: -1, lineIndex: -1 }`.
   - **Order rule:** the entry's own day first, then when it was recorded — the same rule as the Cash book. Not `createdAt`
     alone: a backdated opening balance or a payment entered a day late must sit on its own day. Write this reason in the
     doc comment.
   - **The cursor** is the last row's `{ date, createdAt, _id, lineIndex }`, sent as one opaque base64url string
     (`nextCursor`; null at the end). `before` filters rows strictly older than it on that four-part key (the usual
     `$or` of "date less, or date equal and createdAt less, …"). A cursor that does not decode → 400 "That list link is out
     of date. Open the Khata again." Never `$skip`.
   - `balanceNowPaisa` = the dimension's balance (existing `partyBalancesByIds` / `accountBalance`).
   - `balanceAfter` per row = `balanceNow − Σ(rows newer than it)`. For a later load, "newer" = everything at or after the
     cursor: **one** `$group` sum over rows **not** older than `before`, then a running subtraction down the rows of this load.
     Never load the whole history into memory.
   - Return `{ rows, balancePaisa: balanceNowPaisa, nextCursor }`. `limit` default `PAGE_SIZE` (10), max `MAX_PAGE_SIZE` (P0). No `total` (a count on every load
     is the cost a cursor avoids; the screen does not need it).
   - Index: `{ business: 1, 'lines.party': 1 }` already exists. Add `{ business: 1, 'lines.party': 1, date: -1 }` beside it
     (mirrors the account one on line 72). Partner rows use `lines.account` and the existing index.
2. New route `GET /parties/:id/statement/entries?before=&limit=` (`parties:read`, `loadScoped(Party)`, `validateQuery`).
   The controller is the current `getPartyStatement` body applied to one load: `enrichOrderRows`, the `undone` set,
   `isReversal / reversed / canReverse`, rupee fields. Reply `{ success, data: { party, balance, balancePaisa, rows,
nextCursor } }`. **This is a new envelope shape (a cursor list)** — root `CLAUDE.md` §4.1 lists only single and list.
   Add it there as a third form ("cursor list: `data.rows` + `data.nextCursor`, no count") and type it in
   `frontend/src/types/api.ts` (`ApiCursorPage<T>`) **in the same commit**, as §4.1 requires.
3. **Keep the old `GET /parties/:id/statement` working, unchanged**, until the frontend has shipped (an old app on a phone
   calls it). Add a line to §11 / the rollout note: delete it in the next PR.
4. Partner: add `GET /partners/:id/statement?before=&limit=` (`partners:read`, scoped) on `subledgerPage(…, 'account',
capitalAccount)`, with the partner's own sign (equity: a credit grows capital, as `getPartner` does today). `getPartner`
   keeps its `rows` for the old app; the new page stops reading them.
5. Courier open items (`utils/courierInvoice.js` line ~87): `createdAt: -1, _id: -1`. Check the invoice page does not rely on
   the order (it ticks by id, it should not). If a test asserts oldest first, change the test and say why in the commit.

**Tests** (`test/partyStatementPage.test.js`, new):

- 25 rows across three days, two entered backdated: the first load is the newest 10 in day-then-recorded order; following
  `nextCursor` joins loads with no gap or repeat and ends with `nextCursor: null`; `balanceAfter` of the first row = the
  balance now; the oldest row's `balanceAfter` = its own amount; each row's `balanceAfter` equals the old endpoint's
  running balance for the same row (compare the two).
- **A new entry posted between load 1 and load 2 does not make any row repeat** in load 2 (the reason for the cursor).
- Rows with the same date and the same `createdAt` (one entry, two lines; two entries in one millisecond) never repeat or vanish across a cursor.
- An entry tagging the party on two lines gives two rows.
- A reversed entry and its reversal both appear with `reversed` / `isReversal` set; `canReverse` matches the old endpoint.
- Out-of-scope party → 404. A role without `parties:read` → 403. `limit=500` → 400 (Zod `.max`; only `advancedResults`, which has no schema, clamps instead). A broken `before` → 400.
- Partner statement: same cursor checks, sign matches `getPartner`.
- **Mutation check:** change `-1` to `1` in the sort and confirm the test fails, then put it back.

---

## P2 — Frontend: the Khata and partner pages read newest first

**Files:** `features/parties/api/partyApi.ts`, `partyKeys.ts`, `hooks/useParties.ts`, `pages/PartyDetailPage.tsx`, the
partner equivalents, `types/entities.ts` (row gains `balanceAfter`), tests.

1. `partyApi.statementPage(id, before?)` and `useStatementEntries(id)` with `useInfiniteQuery`, `LIST_PAGE` (10) at a time,
   `getNextPageParam: (last) => last.nextCursor ?? undefined`, `placeholderData: keepPreviousData`. Key **under** the old one: `[...partyKeys.statement(id), 'entries']`, so every
   existing invalidation of `['parties']` (finance, orders, courier invoices) still refreshes it. Grep for
   `partyKeys.statement` and confirm each caller still matches.
2. The page reads the paged rows: newest at the top, the shared `InfiniteScroll` at the bottom, the balance card from the
   page's `balance` (not from the last row). The **Balance** column shows `balanceAfter`. Group by Pakistan day like the Cash
   book if it fits without a rewrite; if not, keep the table and say so in the summary.
3. Desktop table and phone `MoneyRow` both. Reverse still works: after a reverse, invalidate the key (rows shift, that is fine).
4. Partner page: same, from its new endpoint.
5. **Find the other oldest-first screens and flip them** (embedded arrays show in insert order = oldest first). Check each;
   flip only where it is a history, newest first, with a stable key:
   - `orders/components/CustomerMoneyCard.tsx` (advance / refund rows),
   - `orders/components/CustomCostsCard.tsx`,
   - `goods-receipts/pages/GoodsReceiptDetailPage.tsx` (returns, price corrections),
   - `consignments/pages/ConsignmentDetailPage.tsx` (any returns / payments history),
   - any other `.map` over a dated array: run
     `grep -rn "\.map((" src/features --include=*.tsx | grep -iE "returns|corrections|history|payments|customerMoney|attempts"`
     and check each hit. Already newest first (leave): order timeline, courier journey, batch corrections, material history,
     cash book, courier wallet, courier invoices card.
   - **Do not** flip item lines of an order, a receipt or a batch: those are a list of things, not a history.
     Write a one-line list in the commit body of what was flipped and what was left, and why.

**Tests:** the Khata page shows the newest row first and, on scroll, asks for the next load with `before=<nextCursor>` (MSW); the balance card shows the server
balance; each flipped card has a test that the newer row comes first.

---

## P3 — Backend: check a typed tracking number before it is saved

**Owner's decision (2026-12-13): check first, then ask.** When someone is about to dispatch, or save a changed number, with
a typed number on a **connected** PostEx or TCS courier, the app asks the courier **before saving**. Known and matching →
save, and the order starts following the parcel at once. Unknown or not matching → the screen says so and the button becomes
**Dispatch anyway** / **Save anyway** (the same pattern as the wrong-shape check). The courier not answering in 8 s never
blocks: it saves, and the background pass checks later. The 10-minute pass, the hourly retry and the 24-hour bell stay as
they are (they still catch numbers saved "anyway", and numbers typed by an older app).

**Why a separate check call, not a refusal from dispatch:** the error envelope has only a sentence, and the client must
never match server text (frontend §13.6). The shape check works because the client can run the same rule itself; here only
the server can ask the courier. So the client asks first with a read-only call that returns a `state`, and dispatch itself
is unchanged.

**Files:** `utils/couriers/adopt.js`, `controllers/orderController.js`, `routes/orders.js`, `schemas/orders.js`, tests,
`backend/CLAUDE.md` §10.11.

1. **Refactor, do not copy.** Move the body of the per-courier loop in `adoptTypedParcels` (bulk track → `taken` map →
   judge → write verdict / adopt) into one function `judgeAndAdopt(group, { api, provider, party })` that returns one result
   per order: `{ order, state: 'followed' | 'unknown' | 'mismatch', reason?, phase? }`. `adoptTypedParcels` calls it; behaviour
   must not change (its tests must pass untouched).
2. Split the judge from the write inside `judgeAndAdopt` so a **dry** judgement is possible: `judgeNumber(order, number,
{ api, provider })` → `{ state: 'found' | 'unknown' | 'mismatch', reason?, phase? }` with **no** database write (it still
   counts other orders holding that number, read-only). Add `POST /orders/:id/tracking-check { trackingId, courier? }`
   (`orders:update`, `loadScoped(Order)`, Zod: trimmed, max 40; `courier` = the courier chosen in the dispatch dialog,
   defaulting to the order's; it must be a courier party of the **same business**, else 404):
   - returns `{ state: 'not-checked', why }` **without calling anyone** when the courier is not connected, is not
     PostEx/TCS, has `adoptTyped === false`, or the number is empty;
   - otherwise one `trackBulk([number])` with an **8 s timeout**; no answer → `not-checked` with "PostEx did not answer.
     You can dispatch; it will be checked again within 10 minutes.";
   - otherwise `judgeNumber` against the order **as it will be** (its COD, phone, city, order number), and returns the state.
   - Rate limit: 20 checks a minute per user (it calls a paid outside service); 429 with the seconds to wait.
   - Writes nothing, logs nothing on the order. It returns no customer data beyond what the order page already has.
3. Add `checkTypedNow(orderId)` (used **after** a save, and by Check again):
   - Loads the order fresh. Returns `{ state: 'not-checked', why }` without calling anyone when: not dispatched, no typed
     number, already followed (`courierBooking.trackingNumber`), courier not connected, provider not in `ADOPTABLE`,
     `integration.adoptTyped === false`. (`why` is a plain sentence the screen can show, e.g. "This courier is tracked by hand".)
   - Otherwise one `trackBulk([number])` with a **short timeout (8 s)**. A courier that does not answer → `{ state:
'not-checked', why: 'PostEx did not answer. It will be checked again within 10 minutes.' }` and **no** `adoptTry`
     write (so the pass tries again soon, as today).
   - Otherwise `judgeAndAdopt([order], …)`. On `followed` run the existing single-parcel status refresh once (the one
     `POST /orders/:id/courier-refresh` uses) so the stage and latest step are filled, then return `phase` and
     `lastStep`. On `unknown` / `mismatch` the verdict write sets `adoptTry.at` / `reason` exactly as the pass does.
   - The adopt write keeps its condition (`courierBooking.trackingNumber` absent), so a pass running at the same moment
     cannot double-adopt.
4. Call `checkTypedNow` **after** the dispatch has been saved (typed branch only) and after `updateOrderTracking` saves a
   changed number, so a number the pre-check found is followed straight away (no 10-minute wait). Wrap it: any throw becomes
   `not-checked`. **The dispatch or save must never fail because of this.** Add the result to the reply as
   `data.courierCheck`. The dispatch body gains nothing new: "anyway" simply means the client saved after an `unknown` answer.
   Leave one timeline line when a number is saved after the courier said it did not know it: the client sends
   `courierSaidUnknown: true` (Zod, optional boolean) and the server logs "Saved although PostEx did not know this number"
   — the same as `confirmOtherCourier` does today. (It is a note, not a security check: the server cannot trust it either
   way, and nothing depends on it.)
5. New `POST /orders/:id/courier-check` (`orders:update`, `loadScoped(Order)`, a 10 s per-order cool-down like
   `courier-refresh`, 429 with seconds to wait). Returns `{ courierCheck, order }`. This is the **Check again** button.
6. Activity: `followed` already logs "Found this parcel at the courier and started following it". An `unknown` result logs
   nothing (it is a check, not a change; the amber line is the record).
7. Do **not** ring a bell on an immediate `unknown`: the person is looking at the warning. The 24-hour bell is unchanged.

**Tests** (`test/courierCheckNow.test.js`, fake `courierDeps.fetchImpl`, never a real courier):

- `tracking-check` on a confirmed order: known + matching → `found` and **no write** (order unchanged, compare before/after);
  unknown → `unknown`; amount differs → `mismatch`; courier silent → `not-checked`; hand-tracked courier → `not-checked`
  and the fake was **not** called; a courier party of another business → 404; 21st call in a minute → 429;
- typed PostEx number that PostEx knows with the right amount → dispatch reply `courierCheck.state = 'followed'`, order has
  `courierBooking`, `adoptTry` gone, phase set;
- PostEx answers without it → `unknown`, the sentence, `adoptTry.reason` set, order still dispatched;
- amount differs → `mismatch` with the judge's sentence;
- courier times out → `not-checked`, dispatch still 200, no `adoptTry` written;
- courier tracked by hand / `adoptTyped: false` / not connected → `not-checked`, **no** fetch made (assert the fake was not called);
- TCS number with matching reference → `followed` (judgeTcsParcel path);
- `courier-check` twice within 10 s → 429; out-of-scope → 404; no `orders:update` → 403;
- the existing `courierAdopt.test.js` passes unchanged (proves the refactor kept behaviour);
- **mutation check:** make `checkTypedNow` always return `not-checked` and confirm the found / unknown tests fail.

---

## P4 — Frontend: say what the courier said

**Files:** `features/orders/api/orderApi.ts`, `hooks/useOrders.ts`, `pages/OrderDetailPage.tsx` (dispatch dialog and the
Tracking card), `types/entities.ts`, tests.

1. Type `CourierCheck = { state: 'followed' | 'unknown' | 'mismatch' | 'not-checked'; reason?: string; why?: string;
phase?: string; lastStep?: { message: string; at: string } }`. Dispatch and save-tracking return it.
2. **Before saving** (dispatch dialog with a typed number, and the Tracking card's Save): when the chosen courier is
   connected PostEx/TCS, pressing the button first calls `tracking-check` (button shows "Checking with PostEx…", disabled,
   at most ~8 s). Then:
   - `found` → saves straight away (no extra tap).
   - `unknown` → does **not** save. Under the box, amber: "PostEx does not know 123456789012. Check the number, or whether it
     went with another courier." The button becomes **Dispatch anyway** / **Save anyway**; pressing it saves with
     `courierSaidUnknown: true`. Changing the number resets the button and the warning.
   - `mismatch` → the same, with the server's sentence ("PostEx has Rs 3,500 for this parcel; this order is Rs 4,000").
   - `not-checked` → saves straight away; if `why` is set, a muted line after saving.
   - The request failing (offline, 500) → treat as `not-checked`: never block dispatch on the check.
   - Works together with the wrong-shape check: shape first (no network), then the courier check. One "anyway" press covers
     the warning on screen; if both apply, both sentences show and the one press sends both confirmations.
3. **After saving**, from `data.courierCheck`:
   - `followed` → toast "Found at PostEx: In transit" (stage words from `courierLine.ts`, never invented); the card now shows
     the courier's number as text (already how a followed parcel looks).
   - `unknown` / `mismatch` (saved anyway) → the amber line stays on the Tracking card with **Check again**.
4. **Check again** calls `POST /orders/:id/courier-check`; disabled while running; a 429 shows "Try again in N seconds".
   Shown only when the courier is connected and the number is typed (not courier-given), with `orders:update`.
5. Words: "PostEx" / "TCS" by the courier's service (use the existing `PROVIDER_NAMES`), "does not know this number",
   "Checking with PostEx…", "Dispatch anyway", "Check again". Never "adopt", "API", "verdict", "lookup".
6. The client never matches the server's sentence: it switches on `state` only (it may **show** `reason`).

**Tests** (MSW):

- `found` → one check request, then the dispatch request, no extra tap;
- `unknown` → no dispatch request; warning shown; button reads **Dispatch anyway**; pressing it sends the dispatch with
  `courierSaidUnknown: true`; editing the number resets it;
- check request fails or `not-checked` → dispatch still sent;
- a hand-tracked courier → no check request at all;
- shape warning + courier unknown together → both sentences, one press sends both flags;
- after save: `followed` toast; Check again sends one request and shows the new state; absent for a courier-given number; a 429 shows the wait.

---

## P5 — Backend: materials on draft batches

**Decision (owner may change later):** drafts **do not reserve** material — closing stays first come, first served, all or
nothing (§10.2d), because a draft is an estimate and people leave drafts open. We **show** what drafts will use so the
person sees a shortfall before closing. This mirrors stock's three numbers in words, not in mechanics. Write this in the
CLAUDE.md section so nobody "fixes" it into a hold later without deciding.

**Files:** new `utils/materialHolds.js`, `controllers/materialController.js`, `controllers/productionController.js` (the
draft's carried material snapshot), material lookup, tests, `backend/CLAUDE.md` §10.2d.

1. `onDraftsFor(business, materialIds, { exceptBatch } = {})` → `Map<materialId, qty>`: one aggregation over
   `ProductionBatch { business, status: 'open' }` (index `{ business, status }` exists) → unwind `lines` → unwind
   `lines.costs` → match `lines.costs.material ∈ ids`, and `_id ≠ exceptBatch` → group sum `materialQty` (round with the
   material's existing `roundQty`, 3 decimals). Never stored: computed on read, so it cannot drift.
2. `draftBatchesFor(business, materialId)` → `[{ _id, batchNumber, productName, qty }]`, newest first, at most 10 plus "and N more".
3. `GET /materials` rows gain `onDrafts` (one call for the page's ids). `GET /materials/:id` gains `onDrafts` and
   `draftBatches`. Quantities and names only, no money, so `materials:read` is enough. `draftBatches` names articles —
   allowed, it is not a cost.
4. The batch draft's carried material fields (`name unit stock valuePaisa`) gain `onOtherDrafts` (with
   `exceptBatch: this batch`). `MaterialPicker` searches `GET /materials` (there is no separate lookup), so the list rows' `onDrafts` covers it.
5. Free to use is **not** sent; the client computes `stock − onDrafts` (like `onShelf`). It may be negative.

**Tests** (`test/materialHolds.test.js`): two drafts and one closed batch using the same material → only the drafts count;
a taken-back batch does not count; a draft using it on two lines counts both; `exceptBatch` leaves its own out; another
business's draft never counts; out-of-scope material → 404; the list makes one aggregation for the page (spy or count
queries, not N).

---

## P6 — Frontend: materials show On drafts / Free to use; Used up and Count take a note

**Files:** `features/materials/...` (`MaterialsPage`, `MaterialDetailPage`, `AdjustMaterialDialog`, `MaterialPicker`,
`materialText.ts`), the production cost-line component that shows a material, `lib/` helper, `types/entities.ts`, tests.

1. `lib/materialStock.ts` → `freeToUse(stock, onDrafts)` and the sentence helper. Words, mirroring Stock:
   **In stock**, **On draft batches**, **Free to use**; a shortfall reads "2.5 kg short for drafts", never a minus.
   `onDrafts` may be absent (older server) → treat as 0 and show nothing extra.
2. Materials list row and detail page show the three numbers (only "On draft batches" and "Free to use" when `onDrafts > 0`).
   The detail page lists the draft batches ("Batch #0012 · Luxury Green · 3 kg"), each a link to the batch only when the
   person `can('production', 'read')`; otherwise plain text.
3. Batch draft cost line / `MaterialPicker`: under the chosen material, "5 kg free to use (3 kg on other drafts)". If the
   line's quantity is more than that, an amber line: "More than is free. Closing will fail unless more is bought or another
   draft is closed first." Never blocks saving the draft.
4. **R4:** `AdjustMaterialDialog` gets an optional **Note** box (both kinds, Used up and Count), max 200 to match the server,
   a short placeholder ("e.g. spilled, recount after Eid"), sent as `note` only when not blank. The history row already
   shows it.

**Tests:** list and detail show the three numbers and hide the extra two at 0; a shortfall reads in words; the picker warns
over free and does not block; Adjust sends `note` when typed and omits it when blank (MSW body check), for both kinds.

---

## P7 — Frontend: one business on screen at a time

**The rule:** a record page only ever shows a record of the **active** business. Business-wide screens (Businesses,
Categories, Users, Roles, Notifications) are exempt.

**Files:** new `hooks/useRecordBusiness.ts`, new `components/common/NotInThisBusiness.tsx`, new
`hooks/useSwitchBusiness.ts`, a route table (reuse or extend
`components/layout/breadcrumbTrail.ts`), every business-scoped record page, tests, `frontend/CLAUDE.md` §5.

1. **Switching leaves the record — done by the switch itself, not guessed afterwards.** Add `useSwitchBusiness()` (in
   `hooks/`): it sets the business and, when the current path is a record or form route of a business-scoped section (`/orders/:id`, `/orders/:id/edit`, `/orders/:id/replacement`, `/orders/new`, `/products/...`,
   `/customers/:id`, `/production/...`, `/materials/:id`, `/parties/...`, `/consignments/...`, `/goods-received/...`,
   `/partners/...`, `/integrations/couriers/:id`, and the finance pages that carry an account or courier in the address:
   cash book, courier wallet, courier invoice), `navigate(listPath, { replace: true })`. **Only the switcher and the
   `RequireBusiness` pick screen call it.**
   - Why not an effect that watches the business change: `useOpenNotification` switches then opens a record of the new
     business, and `useBusinessFromLink` switches **on the same page** (it only removes `?biz=`). An effect cannot tell
     those from a person switching; it would bounce a notification's order back to the list. Those two keep calling
     `setActiveBusiness` directly. Test both.
   - Anything else that leaves a foreign record on screen (another tab, a pasted link) is caught by step 2.
   - A half-filled form is left on purpose (its lines belong to the old business). Order drafts are already kept per
     business, so an unsent order is not lost.
2. **Opening a record of another business shows "not here".** `useRecordBusiness(record?.business)` returns
   `'ok' | 'other' | 'loading'` (accepts an id or a populated object). When `other`, the page renders `NotInThisBusiness`
   instead of the record: "This isn't in QAM STYLE" + **Go to Orders** (the section list) + **Switch to ABGEEN** only when
   `canPick(thatBusiness)` (P7b) is true (a link shared by a colleague). No data of the record is drawn, and no
   action button exists on that screen. Apply to **every** page in the route list above; the edit/form pages too (an edit
   saved from the wrong business is the worst case). `CourierDetailPage` already has its own text — move it onto the shared
   component.
3. **Find the related leaks and fix them (audit, write the list in the commit body):**
   - Every business-scoped **list query key includes the business id** (`grep -rn "queryKey" src/features` and check each
     list hook). A key without it shows the old business's rows for a moment after a switch.
   - Every business-scoped page is inside `RequireBusiness`.
   - Pages that take an id from the address (`?account=`, `?courier=`, `?product=`, `supplier/:partyId`) check the
     record's business the same way.
   - Persisted filters are per business already (`usePersistedFilters`); confirm a filter holding an id from business A
     (a brand, an article, a courier) is dropped, not sent, after switching to B.
   - Pickers (`PartyPicker`, `MaterialPicker`, `BrandPicker`, product search) send the active business; confirm none keeps
     a result from the old business selected after a switch on a form that survives the switch (there should be none after
     step 1, but check the order form specifically).
   - **Server, honestly:** no server change is needed for this bug — an Admin may read every business and a scoped user only
     theirs, and both are enforced. Do not add an "active business" header to the API. If the audit finds a server list that
     ignores `business` and returns several businesses' rows to a scoped user, that **is** a server bug: stop and report it.
4. Words: "This isn't in <business>", "Switch to <business>", "Go to <section>". Never "forbidden", "403", "not found"
   wording that suggests it was deleted.

**Tests:**

- On `/products/p1` (business A), switching to B with the switcher lands on `/products` (memory router, check `location`).
- A push link `/orders/o9?biz=B` opened while A is active switches to B and **stays on** `/orders/o9`.
- Opening a notification for business B while on A goes to B's order and stays there (no bounce).
- A product of business A opened while B is active shows "This isn't in B", no product name or price in the document,
  and the Switch button only when `canPick(A)`.
- The edit page of another business's order shows the same screen and no Save button.
- One test per list hook found in the audit that the query key carries the business id (or one table-driven test).

---

## P7b — The business switcher becomes a search box

**Owner's request (2026-12-13):** an Admin will soon have hundreds of businesses; the switcher must be "search and select",
reusing the app's own search box.

**What is true today:** `useActiveBusiness` (`frontend/src/hooks/useActiveBusiness.ts`) loads **every** business for an Admin
(`useBusinesses({ limit: 100 })`) and the switcher is a plain dropdown of them. Two real bugs follow at scale, not just a long
list: (1) an Admin's 101st business is not in `options`, so the hook "corrects" the saved choice to the first business on
every load — they could never work in it; (2) `RequireBusiness`, the user form's business list, the data reset, the
notification rows and the "Switch to …" button (P7) all read that same capped list. A non-admin's list is their
`assignedBusinesses` from `/auth/me` (usually a few) — fine, but they get the same control.

**Backend:**

1. `GET /businesses/lookup?search=&page=&limit=` (declared **before** `/:id`, backend §8 rule 4) — a **picker** (backend §6.4b): returns `_id`, `name`, `logo`, `brandColor`
   only (no settings, no money, no tax profile). Allowed for **any signed-in user** — like `GET /cities`, and
   stated in the route's doc block as a deliberate exception to "every route calls `can()`" (backend §6.5): the route
   still runs `protect`, and its own guard `ownBusinessesOnly` sets the filter, failing closed (no user → no rows). An
   Admin (or `businesses:read` at scope `all`) searches every business, anyone else only their `assignedBusinesses` (an
   id outside them never appears, so a Business Owner adding a user can only pick their own — delegation rule R1 is kept).
   Add the row to the §6.4b lookup table. Search = escaped, case-insensitive, on name; `PICKER_PAGE` (5) per load with "more" paging;
   empty search → nothing (type first, §6.6). Zod on the query. Sorted by name.
2. Notifications: the list reply carries `businessName` per row (it is the person's own business), so the bell no longer
   needs the full business list to label rows.
3. Tests: Admin finds a business among 150 by part of its name; a staff member finds only theirs and gets nothing for
   another's name; the reply has only the four fields; unauthenticated → 401.

**Frontend:**

1. `BusinessSwitcher` uses the shared `SearchPicker` (type first, 5 at a time, more on scroll), showing the current business
   (logo + name) as its closed state. **An Admin always gets the search.** Staff with 5 or fewer businesses keep the plain
   dropdown from `/auth/me` (no typing for two businesses); above 5, the search.
2. `useActiveBusiness` no longer loads every business:
   - the **active** business is resolved by its own id with `GET /businesses/lookup/:id` (same guard; 404 outside the
     person's businesses). It must return **what the screens read from `activeBusiness`** — checked 2026-12-13: `name`,
     `logo`, `brandColor` and `categories` **with their sizes** (`variantOptions`, used by the product form and size
     menus) — the same shape `/auth/me` gives `assignedBusinesses`. Re-grep `activeBusiness\.` before building. Cached;
     staff keep using `/auth/me`'s list (no extra call); a 404 (deleted, or access lost) clears it and asks the person to
     pick (the existing `RequireBusiness` overlay, now with the search box);
   - `options` stays only for non-admins (from `/auth/me`); for an Admin it is gone. Add `canPick(id)` (Admin → true; others →
     in `assignedBusinesses`) and use it where `options.some(...)` is used today: `useOpenNotification`, `useBusinessFromLink`,
     `ShopifyFinishPage`, P7's "Switch to …" button. A grep for `options` on `useActiveBusiness()` must come back clean
     except non-admin uses.
   - `hasChoice` = Admin, or more than one assigned business.
   - The first load for an Admin with no saved choice: open the picker (`RequireBusiness`), never silently pick "the first".
3. Other places that list every business become the same search: `RequireBusiness`'s pick screen, the user form's business
   list (a multi-pick: chosen businesses as removable chips, add more by searching), the data reset (`ResetDataButton`),
   and any other `useBusinesses({ limit: 100 })` (`grep`). The Businesses admin page itself is already a paged list.
4. Words: "Search businesses", "Switch business", "No business matches". Keep the logo + brand colour behaviour.
5. Tests: with 150 businesses (MSW) the Admin types part of a name, picks it, and the active business changes; a saved choice
   that is not in the first 100 stays chosen after reload (the bug above); a staff member with two businesses still gets the
   simple dropdown; the user form adds a business by search and removes one by its chip.

---

## P8 — Docs, checks, summary

1. `backend/CLAUDE.md`: §10.6 (Khata / partner statements paged, newest first, day then recorded), §10.2d (materials on
   drafts, shown not held, and why), §10.11 (typed numbers checked at once; `courier-check`). `frontend/CLAUDE.md`: §5 (one
   business on screen: the redirect and the guard), §13 (Khata newest first), materials words, the Check again words.
   Root `CLAUDE.md` §7: a **Round 27 rollout** note (backend first; no migration; the new journal index builds at boot —
   check the boot log; delete the old `GET /parties/:id/statement` and `getPartner.rows` in the next PR).
2. Run, and paste the totals in the summary:
   - backend `npm run check` (run it **alone**: the suites share one test database; running the frontend at the same time
     made two frontend tests time out last round);
   - frontend `npm run check` and `npm run build`.
3. **Look at it in a real browser at 360 px** (frontend §11.1): the Khata with a long history, an order's Tracking card in
   each check state, a material with drafts, and the business switch from a product page. Say plainly if this was not done.

---

## Part S — Node 26 LTS and every security warning (branch `chore/node26-security`)

**What is true today (checked 2026-12-13):**

- Both repos pin **Node 24.18.0** (`.nvmrc`, CI `node-version: '24'`, `engines >=24`). Node released **security fixes on
  2026-12-07**: 24.24.0 and **26.15.0**. So the pinned 24.18.0 is missing them. That is the real "security warning".
- **Node 26 is LTS ("Lithium")** since October 2026. The root CLAUDE.md §3 reason for staying on 24 ("26 is Current until
  October 2026, and Vercel only offers LTS") no longer holds. Also, the app runs on our VPS, not Vercel. 27 is an alpha: never.
- **Backend `npm audit`: 3 moderate, all in production code**: `swagger-jsdoc` → `glob` 13.0.7 → `minimatch` 10.2.6
  (GHSA-qxr8-q827-836c, GHSA-c6wh-w8c3-cv3g, GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4). Fixed in glob ≥ 14.0.6 and
  minimatch ≥ 11.0.8. `swagger-jsdoc` 6.3.0 is the latest, so the fix is an override.
- **Frontend `npm audit`: 12 (1 critical, 1 high, 9 moderate, 1 low), all in build tools.** `--omit=dev` is clean, so nothing reaches
  the browser. Still, they run on the VPS at every deploy (`npm ci` + build there), so they count:
  - 9 come from the **`shadcn` CLI package** (cross-spawn critical, systeminformation high, hono, @hono/node-server, ts-morph…).
    The app never runs that CLI. It only imports one CSS file from it (`src/index.css`: `@import 'shadcn/tailwind.css'`).
  - 3 come from `vite-plugin-pwa` → `workbox-build` → `glob` 11 / `serialize-javascript` 7.0.7 (fixed in ≥ 7.1.3).
- **Proven in a scratch copy (2026-12-13):** backend with overrides `glob ^15.0.3` + `minimatch ^11.0.12` → `npm audit` 0. Frontend without the `shadcn` package and with overrides `glob ^15.0.3` + `serialize-javascript ^7.1.3` → 0. glob 15
  still exports `sync` (what swagger-jsdoc calls) and `globSync` (workbox), and accepts Node 20 / ≥ 22.
- **The VPS runs two Nodes.** systemd starts the API with `/usr/bin/node` (`ops/systemd/bledger-api.service`). The deploy
  job runs `npm ci` under **nvm** (`nvm use >/dev/null || true`). With `|| true`, a VPS without the pinned version
  silently builds with whatever Node it has. Both must move together, and the deploy must fail loudly on a mismatch.
- **Found while checking, also fixed here (small, security):**
  - `mustChangePassword` is enforced **only by the screen**. `protect` lets such a user call every route with the token login
    gave them. A person given a temporary password can skip changing it by calling the API.
  - `protect` still accepts an access token with **no `sid`**, and refresh still adopts a **legacy** cookie with no session
    (`isLegacy`). Both date from before sessions (Round 9, 2026-10-29). Refresh tokens last 30 days, so none can still be
    valid. Keeping the paths leaves a side door open, and for Part T it would be a way round the second step.

**Backend steps:**

1. `.nvmrc` → `26.15.0`. `engines.node` → `">=26"`. CI `node-version: '26'`. README requirements line and the `node -v` check
   (`v26.x`).
2. `package.json` `overrides`: `"glob": "^15.0.3"`, `"minimatch": "^11.0.12"` (keep `sanitize-html`). `npm install`, commit the
   lock. `npm audit` **and** `npm audit --omit=dev` must both say 0.
3. Add `test/swaggerSpec.test.js` (if no test covers it): the built spec has more than 100 `paths`, including
   `/auth/login` and `/orders/{id}`. This proves swagger-jsdoc still finds the route files with glob 15: a broken glob
   gives an empty spec and no error.
4. **Run the whole suite under Node 26** with `NODE_OPTIONS=--throw-deprecation` once. Fix every deprecation it finds (or
   list it in the summary if it is inside a dependency). Then run the normal `npm run check`.
5. `protect`: refuse with 403 "Change your password first." while `mustChangePassword` is set, **except**
   `GET /auth/me`, `PUT /auth/updatepassword` and `GET /auth/logout` (an explicit allow-list in `middlewares/auth.js`, not a
   flag on routes). `protect` loads `+mustChangePassword` (one more field on a read it already does). The socket handshake
   refuses it the same way. Tests: such a user gets 403 on `GET /orders` and 200 on the three allowed routes. After changing the
   password, `GET /orders` works.
   **Frontend side (same branch):** today only the login handler sends the person to `/change-password`. A reload, or opening a
   link, goes straight into the shell. `ProtectedRoute` must redirect to `/change-password` whenever `/auth/me` says
   `mustChangePassword` (except on that page itself), so the shell, its socket and its queries never start. That avoids a burst
   of 403s. Test: with `mustChangePassword` in `/auth/me`, opening `/orders` lands on `/change-password` and makes no
   `/orders` request (MSW).
6. Remove the no-`sid` branch from `protect` (a token without `sid` → 401) and the `isLegacy` branch from
   `refreshAccessToken` (a refresh row with no session → 401, cookie cleared). **Before merging**, run on the VPS (read-only):
   `db.refreshtokens.countDocuments({ session: { $exists: false }, expiresAt: { $gt: new Date() } })` (check the field names in
   `models/RefreshToken.js` first). It must be 0. If it is not, stop and report. Remove `Session.isLegacy` and the tests that
   covered adopting.
7. CI: after `npm ci`, run `npm audit --omit=dev --audit-level=moderate` (production code: any warning fails) and
   `npm audit --audit-level=high` (build tools: high and critical fail). Add `.github/dependabot.yml`: weekly, `npm` and
   `github-actions`, at most 5 open PRs. A Dependabot PR is still reviewed and merged by a person. Never auto-merge (a merge
   deploys). When a new advisory blocks an urgent unrelated fix, the way out is to fix the dependency in the same PR. If no
   fixed version exists, write that down in §7 with the advisory id. Never delete the gate.
8. Deploy job: replace `nvm use >/dev/null || true` with `nvm install` (reads `.nvmrc`; does nothing when already present). Then check
   `node -v` against `.nvmrc` **and** `/usr/bin/node -v` against the same major, and `exit 1` with a sentence if either differs.
   A deploy must never build with one Node and run with another.

**Frontend steps:**

1. `.nvmrc` → `26.15.0`. `engines` → `">=26"`. CI `'26'`. The deploy job gets the same Node check as the backend.
2. **Remove the `shadcn` package.** Copy the file `shadcn/tailwind.css` resolves to (`node_modules/shadcn/dist/tailwind.css`,
   version 4.22.1, 637 lines, checked 2026-12-13: it imports nothing, so nothing else is needed) **unchanged** to
   `src/styles/shadcn-tailwind.css`. Add a first-line comment naming its source, version and licence (MIT). Change the import in
   `src/index.css`, then `npm uninstall shadcn`. `components.json` stays. Adding a component later is
   `npx shadcn@latest add <name>`, run on demand and never installed. Write this in frontend CLAUDE.md §9. Grep that nothing
   else imports `shadcn`.
3. Overrides: `"glob": "^15.0.3"`, `"serialize-javascript": "^7.1.3"` (keep `ws`). `npm install`, commit the lock.
   `npm audit` → 0.
4. `npm run build` must still emit `dist/sw.js` with a precache list (workbox uses glob). Check the file exists and lists
   `index.html`, and that the app's look did not change: compare one screen before and after in the browser (the CSS moved).
5. `npm run check` + `npm run build` under Node 26.
6. Frontend CLAUDE.md §14: replace the `braces` row (the package that caused it is gone) with "npm audit is 0; CI fails
   on new warnings".

**Docs:** root CLAUDE.md §3 (Node **26 LTS** `26.15.0`, and why: the LTS line, the security releases, active until October
2027; drop the Vercel sentence), §7 (a **Part S rollout** note, below). Backend §5.1 (`protect`: the must-change-password
allow-list, `sid` required). Both READMEs.

**Rollout (in this order, written into root §7):**

1. Back up (`sudo bledger-backup`).
2. On the VPS: `nvm install 26.15.0 && nvm alias default 26.15.0`. Upgrade the system Node (`/usr/bin/node`) the same way it
   was installed (NodeSource: `setup_26.x`, then `apt install nodejs`). `node -v` and `/usr/bin/node -v` must both say
   `v26.15.x`. **Keep Node 24 in nvm** for a rollback.
3. Run the read-only refresh-token count from backend step 6.
4. Merge the backend. The deploy runs `npm ci` under 26 (bcrypt 6 ships prebuilt N-API binaries, so nothing has to be
   rebuilt). Check `/api/v1/health`, sign in, and look at `journalctl -u bledger-api` for deprecation warnings.
5. Merge the frontend. Check the PWA update prompt appears and the look is unchanged.
6. **Rollback:** `nvm alias default 24.18.0`, reinstall the Node 24 package, revert the merge commit.

**Ops checks in the same rollout.** These are not code, but they close known gaps. For each one, do it or write down that
the owner said no:

- `timedatectl` shows `System clock synchronized: yes` (Part T's codes need a correct clock).
- `curl -sI https://bledger.org` and the same for the API: `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy`, and `X-Frame-Options` or `frame-ancestors` are present. Add any missing ones to the web app's nginx
  site (helmet already covers the API). Start with `Content-Security-Policy-Report-Only`; never turn on an enforcing CSP blind.
  It must allow `img-src 'self' data:` (Part T's QR is a data URL) and `connect-src` for the API and its socket.
- The inherited **VAPID keypair** (root §7: public, "rotate before relying on push"): rotate it now. Existing push
  subscriptions are then dropped, and each phone is asked again.
- `ALLOW_DATA_RESET=true` is still on in production (root §7): ask the owner whether the reset is still needed; if not, turn it off.

**Proof to paste in the summary:** the `npm audit` output (0) for both repos, full and `--omit=dev`; the Node version CI
used; the backend and frontend check totals under 26; the swagger spec test; the `sw.js` check.

---

## Part T — Two-step sign-in with an authenticator app (branch `feat/two-step-sign-in`)

**Owner's request (2026-12-13):** a settings page where an Admin switches on two-step sign-in. Then **every** user must set up
an authenticator app, and cannot go on without it.

**Decisions (industry practice; say so if the owner wants otherwise):**

- **Authenticator app codes only (TOTP, RFC 6238):** 6 digits, 30 seconds, SHA-1, which every authenticator app reads (Google
  Authenticator, Microsoft Authenticator, Authy, a password manager). **No SMS codes** (SIM swap, and they cost money) and
  **no email codes** (a stolen mailbox would then open both steps).
- **Backup codes:** 10 one-time codes, shown once at setup. A lost phone with no backup code left is reset by an Admin.
- **The Admin must set up their own first.** The switch refuses until the Admin's own account and current device have passed
  two-step; otherwise the person who flips it would lock themselves out.
- **Switching it on signs out every device that has not passed two-step**, for everyone. Each person sets it up at their
  next sign-in. A device already signed in with a code stays signed in.
- **Switching it off** stops forcing it. People who set it up keep it (it is theirs). They may turn their own off only while
  the switch is off.
- **Everyone, Admins included.** No role is exempt.
- Words on screen: **"Two-step sign-in"**, "authenticator app", "6-digit code", "backup code". Never TOTP, MFA, OTP, secret, seed.

**What is true today:** `login` (`controllers/authController.js`) checks the password and immediately creates a `Session`
and both tokens (`sendTokenResponse`). `protect` checks the session is live. Nothing in between can hold a sign-in that is half
done. Part S removes the legacy paths that would get round a new step. **Do Part S first.**

**Backend — model and settings:**

1. `models/AppSetting.js`: one document per `key` (unique). Key `security`: `{ requireTwoStep: Boolean, changedBy, changedAt }`.
   `utils/appSettings.js`: `getSecurity()` reads it with a 30 s in-process cache, cleared on write. The API is one process
   (systemd); write that assumption in the doc comment.
2. Register the resource **`settings`** in `utils/permissions.js` (read / update, not scopable; description "App-wide settings
   such as two-step sign-in"; phrases "see the app settings" / "change the app settings"). Add it to `NEVER_DELEGATED`
   (`utils/delegation.js`) and `NOT_FOR_OWNERS` (`utils/presetRoles.js`), so only an Admin (`fullAccess`) has it unless it is
   granted by hand. `frontend/src/types/permissions.ts` `RESOURCES` gains `settings` (root §4.3, all four files). Give it a
   `can` phrase for read and update, or `test/permissionDescriptions.test.js` fails. Note: anything in `NEVER_DELEGATED` also
   makes its holder a "manager" for rule R6 (`utils/delegation.js` line ~67), so an owner can not change someone granted
   `settings`. That is intended. `test/delegation.test.js` must stay green; add one row for it.
3. `User.twoStep` (all `select: false` except `enabledAt`): `secret` (encrypted), `enabledAt`, `lastStep` (the last accepted
   30-second step, so the same code can not be replayed), `backupCodes` (`[{ hash, usedAt }]`), `failedCount`, `lockedUntil`.
   `toJSON` strips `twoStep` except `enabledAt`.
4. `Session.twoStepAt` (Date): set only when the session was created after a passed second step.
5. **Encryption:** generalise `utils/secretBox.js` to take the key's env name (`encryptSecret(plain, 'TWO_STEP_SECRET_KEY')`).
   The courier default stays `COURIER_SECRET_KEY`, so the courier code is untouched. New env **`TWO_STEP_SECRET_KEY`** (64 hex;
   its own key, so one leaked key can not open both). `config/env.js` warns at boot when it is missing, and setup and the
   switch refuse in words without it. `example.env` gets a placeholder.
6. Libraries: **`otplib`** (pin the exact version, and read its current API docs, because the major changed) to make and check
   codes, with `window: 1` (one step either side, for a phone clock a little off). **`qrcode`** (pinned) makes the QR as a PNG
   data URL on the server. The secret is 20 random bytes, base32. The `otpauth://` label is `B Ledger:<email or phone>`,
   issuer `B Ledger`.

**Backend — signing in (`utils/twoStep.js`, `controllers/twoStepController.js`, `routes/auth.js`):** 7. `models/SignInTicket.js`: `{ user, purpose: 'code' | 'setup', hash, pendingSecret (encrypted, setup only), attempts, ip,
   expiresAt }`, with a TTL index. The ticket is 32 random bytes and only its SHA-256 is stored. It lasts **5 minutes** for
`code` and **15** for `setup` (scanning takes time), and is deleted on success. 8. `login`, after the password and the inactive check:

- two-step on for this user → reply `{ success: true, twoStep: 'code', ticket }`: **no token, no cookie, no session**;
- not on, and `requireTwoStep` is on → `{ success: true, twoStep: 'setup', ticket }`;
- otherwise as today.
  A wrong password keeps the same "Invalid credentials", so nothing reveals whether two-step is on before the password is
  right. **Move `noteSignIn` and the `lastLogin` stamp to where the session is actually created**, so a password without the
  code neither records the device nor counts as a sign-in.

9. `POST /auth/two-step/verify { ticket, code }` (public; its own rate limit, 10 per 15 minutes per IP, like `credentialLimiter`):
   - ticket missing or expired → 401 "That sign-in took too long. Sign in again.";
   - `code` of 6 digits → checked against the secret, and accepted only if its step is **after** `lastStep`. That is set in one
     conditional update, so two requests with the same code can not both pass;
   - anything else is treated as a backup code: normalised (case and dashes ignored), matched against the unused hashes, and
     marked `usedAt` in one conditional update. A backup code is 10 characters from an alphabet with no look-alikes
     (no 0/O, 1/I/L), shown as `ABCDE-FGHJK`. That is at least 48 random bits from `crypto.randomInt`, so a SHA-256 hash is enough
     (the same reasoning as the refresh-token hash). Never `Math.random`;
   - wrong: `attempts + 1` on the ticket (at 5 the ticket is deleted) and `failedCount + 1` on the user. 10 failures in a row →
     `lockedUntil` 15 minutes ahead, and **one email** to the person through the existing mail door, best effort ("Someone
     signed in with your password but not your code. If it was not you, change your password."). A locked user gets 429 with
     the minutes to wait, the same answer whether the code was right or wrong. Only someone who already knows the password can
     reach this step, so a stranger can not lock a person out by typing their email;
   - right: reset `failedCount`, delete the ticket, create the session **with `twoStepAt`**, then the usual
     `sendTokenResponse` (it keeps `mustChangePassword`).
10. Setup during sign-in: `POST /auth/two-step/setup { ticket }` makes a secret, keeps it encrypted on the ticket (not on the
    user yet) and returns `{ qr, key }` (the key in groups of four for typing). `POST /auth/two-step/setup/finish { ticket, code }`
    checks the code against the pending secret, saves it to the user (`enabledAt`, `lastStep`), makes the 10 backup codes, and
    answers with the tokens **plus `backupCodes`, shown this once and never again**. The session is created with `twoStepAt`.
11. Signed in (`protect`): `GET /auth/two-step` → `{ enabled, enabledAt, backupCodesLeft, required }`. `POST /auth/two-step/start`
    and `/start/finish` are the same setup from the account menu (the secret is held on a `setup` ticket for this user); the
    finish also sets `twoStepAt` on **this** session. `POST /auth/two-step/backup-codes { code }` makes 10 new codes (it needs a
    current code). `DELETE /auth/two-step { password, code }` turns your own off, and is refused while `requireTwoStep` is on.
12. **`protect` and the socket handshake** (`authenticateSocketToken` in `utils/socket.js`): while `requireTwoStep` is on, a session with no `twoStepAt` → **401**. Such a session
    is not fully signed in, so the app goes to sign in, which leads to setup. No new error shape is needed. This is defence in
    depth: switching on already deletes such sessions (step 14).
13. Refresh keeps the session, so it keeps `twoStepAt`; a refresh can never create a session (Part S removed that path).
    The password reset by email (`resetPassword`) creates a session today. When the user has two-step on, or `requireTwoStep`
    is on, it must answer with a `ticket` like `login` instead of tokens. **A reset link must never skip the second step.**

**Every new body and query has a Zod schema** (`schemas/twoStep.js`, `schemas/settings.js`: the ticket is 43 base64url
characters, the code is 6 digits or a backup code of at most 11 characters, `.strict()` objects), and **every new route has Swagger
JSDoc** (backend §8). **The sign-in replies** (`login`, `verify`, `setup/finish`, `resetPassword`) already use their own shape
(`{ success, token, mustChangePassword }`), not the `data` envelope. Keep it, add `twoStep`, `ticket` and `backupCodes` beside it,
and type them in `features/auth/api/authApi.ts`. Note the shape in the new backend §10.x so nobody "fixes" it into `data`
on one side only.

**Backend — the switch and the Admin's tools:** 14. `GET /system/settings/security` (`settings:read`) → `{ requireTwoStep, changedAt, changedBy (name), usersWithout,
    devicesWithout, keyReady }`. `PUT /system/settings/security { requireTwoStep }` (`settings:update`, Zod): - turning on is refused unless `keyReady`, the Admin has two-step on, **and** the session in `req.sid` has `twoStepAt`
("Set up two-step sign-in for yourself first, and sign in with it."); - turning on deletes every `Session` with no `twoStepAt` (and its refresh tokens), for all users, and the reply says how
many devices were signed out; - every change is logged (`logger.info` with who did it, never anything secret) and kept in `changedBy` / `changedAt`. 15. `POST /users/:id/two-step/reset` (`users:update`, through `loadUser`, so the delegation rules R2 / R6 apply: a Business
Owner resets only their own staff and never an Admin, and nobody resets themselves this way). It clears `twoStep`, signs the
person out everywhere with the existing `signOutUserEverywhere` (the helper behind `sign-out-all`: sessions + refresh
tokens + `tokenVersion`), and emails them. Users list rows
gain `twoStepOn` (a boolean from `twoStep.enabledAt`, nothing else). 16. **Break-glass, on the server only:** `scripts/twoStepReset.mjs` (permanent, like `postexStages.mjs`).
`npm run two-step:reset -- --user <email|phone>` clears one person's two-step, and `-- --switch-off` turns the requirement
off. It is a dry run by default; `--apply` writes. Why: if `TWO_STEP_SECRET_KEY` is lost, or the only Admin loses their phone
and codes, nobody could sign in. Access to the server is the last line of trust. Document it in the backend README. 17. Logger redaction (`utils/logger.js`): add `req.body.code`, `req.body.ticket`, `req.body.password` (if it is not there yet),
`*.backupCodes`, `*.secret`, `*.key`. A test proves a logged verify request carries none of them.

**Backend tests** (`test/twoStep.test.js`, `test/twoStepSwitch.test.js`; codes made with the same library from a known secret;
time fixed at a set instant, never racing `Date.now()`):

- login with two-step on → `twoStep: 'code'`, **no** `Set-Cookie`, no token, no `Session` row;
- the right code → tokens, a session with `twoStepAt`, `lastLogin` moved, and `noteSignIn` called **only now**;
- the same code twice (also two requests at once) → the second refused; a code from two steps ago refused; one step either side accepted;
- 5 wrong on one ticket → the ticket is gone; 10 wrong in a row → locked, 429, one email, and a right code is still refused while locked;
- an expired ticket, a ticket used twice and a `setup` ticket sent to `verify` → all 401;
- a backup code works once, ignoring case and dashes, and is then refused; `backupCodesLeft` counts down;
- setup: the pending secret is not on the user until finish; a wrong finish code leaves the user unchanged; finish returns 10
  codes, and the database holds only hashes;
- `requireTwoStep` on: a user without two-step gets `setup` at login; an existing session without `twoStepAt` → 401 on
  `GET /orders` and on the socket; a session with it works; a refresh works only for a session with `twoStepAt`;
- a password reset link while it is required → a ticket, not tokens;
- the switch: refused without the key, refused for an Admin without their own two-step, refused from a device that did not
  pass it; switching on deletes the other devices, the count is right, and the Admin's own device is kept; a role without
  `settings` → 403; a Business Owner never has `settings` (`presetRoles` test);
- reset: an Admin resets staff; an owner resets their own staff but gets 404 for an Admin; nobody resets themselves; all the
  person's sessions are gone;
- the stored secret is not the plain base32 (it is encrypted), and `toJSON` never carries `twoStep` beyond `enabledAt`;
- the break-glass script: a dry run changes nothing; `--apply` clears one user and turns the switch off;
- **mutation checks:** remove the `lastStep` condition → the replay test fails; skip the `twoStepAt` check in `protect` →
  the 401 test fails.

**Frontend:**

1. **Settings page** `/settings` (new `features/settings`, a sidebar entry after Roles, `ProtectedRoute resource="settings"
action="read"`, no `tabRank`, so on a phone it stays under More). One card, **Two-step sign-in**:
   - the switch "Everyone must sign in with an authenticator app" (`settings:update`);
   - when the Admin has not set up their own: the switch is disabled, with "Set up yours first" and a button that opens the
     setup (step 3);
   - before turning on, a confirm in words: "N people have not set it up. N devices will be signed out now. Each person sets
     it up at their next sign-in." Turning off: "People who set it up keep it.";
   - when the server says the key is missing: "The server is not ready for two-step sign-in yet", and the switch is disabled.
2. **Sign-in** (`LoginPage`, `useAuth`): after the password, the reply's `twoStep` decides:
   - `code` → **Enter the 6-digit code from your authenticator app**: one box with `inputMode="numeric"` and
     `autoComplete="one-time-code"`, sent on the 6th digit. A link **Use a backup code** switches to a text box. Show the
     server's words for wrong, locked and took too long (that last one goes back to the password);
   - `setup` → three steps on one screen: (1) "Install an authenticator app on your phone (Google Authenticator or Microsoft
     Authenticator)"; (2) the QR, with **Can't scan? Type this key** (the key in fours, with a `CopyButton`); (3) the code box.
     Then **Save your backup codes**: the 10 codes, **Copy all** and **Download** (a `.txt` made in the browser), and a tick
     "I have saved them" before **Continue**;
   - the ticket lives **only in component state**: never in localStorage, the store or the address. A reload starts again from
     the password;
   - after success, token handling is unchanged (token in memory, httpOnly cookie, `mustChangePassword` → change password).
3. **Account menu → Two-step sign-in** (a dialog): on or off, when it was set up, backup codes left, **New backup codes** (asks
   for a code), **Set it up** when off (the same three steps, from `start`), and **Turn off** (password + code; hidden while it is
   required, with a sentence saying why).
4. **Users page:** a chip "Two-step on" / "Two-step off" (a word, not only a colour), and among the user's actions **Reset
   two-step sign-in (lost phone)**, confirmed in words ("They will be signed out everywhere and set it up again at their next
   sign-in."), shown with `users:update`. The server decides who may be reset.
5. **The 401 path needs no change:** the api client already ends the session on a 401, and the next sign-in leads to setup.
6. Use only the words listed in the decisions. 44 px targets. Check at 360 px, light and dark, with the keyboard open (the code
   box must stay in view).

**Frontend tests** (MSW): a `code` reply → the code screen, no token stored, and the 6th digit sends `verify` with the ticket;
the backup-code switch sends the typed text; a `setup` reply → the QR and key are shown, finish shows 10 codes, and **Continue**
stays disabled until ticked; download makes a file with the 10 codes; nothing about the ticket is in `localStorage` /
`sessionStorage` after the flow; Settings: the switch is disabled with "Set up yours first" when the Admin has not set up, the
confirm shows the server's counts, and the PUT is sent only after confirming; the Users chip and reset (confirm, request,
hidden without `users:update`); the account dialog hides **Turn off** while it is required.

**Docs:** root CLAUDE.md §4.3 (the `settings` resource), §5.5 (add "Two-step sign-in" to the vocabulary), §6 (a new rule: a
session exists only after every sign-in step, and a reset link never skips one), §7 (**Part T rollout**, below). Backend §5.1
(`protect`: the two-step check) and a new §10.x "Two-step sign-in" with the ticket, replay, lockout, switch, reset and
break-glass rules. Frontend §13.6 (the screens). Backend README: `TWO_STEP_SECRET_KEY` and the break-glass script.

**Rollout (root §7):**

1. Part S is live (the legacy paths are gone; the clock is synchronized).
2. On the VPS: add `TWO_STEP_SECRET_KEY` (64 hex, **new**) to the API's `.env`, restart, and **back it up off the server**
   beside the courier key. Losing it means everyone sets up again (the break-glass script turns the switch off meanwhile).
3. Back up, merge the backend, check health, merge the frontend.
4. The Admin: account menu → Two-step sign-in → set it up, **save the backup codes off the phone**, then sign out and back in
   with a code.
5. Settings → switch on → read the counts → confirm. Tell staff beforehand: "Next time you sign in, have your phone. Install
   Google Authenticator or Microsoft Authenticator."
6. For a day, watch `journalctl -u bledger-api` for two-step lockouts, and help anyone stuck (Users → Reset two-step sign-in).

## Verification checklist (for the reviewer)

- [ ] Every scrolling list loads 10, newest first with an `_id` tie-breaker (Brands page included), and never shows a row twice (Raw materials included); pickers 5; `advancedResults` and every hand-written list cap at 100; the Raw materials total comes from the server.
- [ ] Business switcher is a search above 5 businesses; an Admin's saved business beyond the first 100 stays chosen; no screen loads every business.
- [ ] Old endpoints still answer the old shape (`/parties/:id/statement`, `getPartner.rows`).
- [ ] Khata first load = newest 10, `balanceAfter` of row 1 = balance now, loads join by cursor without gap or repeat, even when a new entry posts between loads.
- [ ] No ascending sort was changed in the "must stay" list above (`git diff` the sorts).
- [ ] `adoptTypedParcels` behaviour unchanged (its tests untouched and green); dispatch never fails because the courier is down.
- [ ] `tracking-check` writes nothing; an `unknown` answer stops the save until **Dispatch anyway**; a failed or silent check never blocks dispatch.
- [ ] No courier call for a hand-tracked courier (test asserts the fake fetch was not called).
- [ ] Materials: drafts counted, closed / taken-back not, own batch excluded, no money in the new fields.
- [ ] Adjust dialog sends `note` only when typed.
- [ ] Switching business (switcher) leaves record pages; a notification or `?biz=` link for another business is not bounced; a foreign record draws none of its data.
- [ ] Every new route has `can()` (or, for the business lookup, its documented own guard), scope (404 outside), Zod; Swagger JSDoc added.
- [ ] Root §4.1 and `types/api.ts` describe the cursor-list envelope.
- [ ] Each new test fails when its feature is broken (mutation checks noted in the commit or summary).
- [ ] Plain words only; no "adopt", "API", "reserved", "debit/credit" on screen.

**Part S**

- [ ] Both repos on Node 26.15.0 everywhere: `.nvmrc`, `engines`, CI, README, root §3; the deploy fails if nvm's or `/usr/bin`'s Node differs.
- [ ] `npm audit` and `npm audit --omit=dev` are 0 in both repos, and CI now fails on a new warning; Dependabot is weekly with no auto-merge.
- [ ] The swagger spec still has its paths; `dist/sw.js` still has its precache list; the look is unchanged after moving the shadcn CSS.
- [ ] A must-change-password user gets 403 on everything except me / change password / logout, and a reload lands on `/change-password` with no other request made.
- [ ] Partners and any other caller that sent no `limit` still show their whole list (scrolling, or an explicit limit with a comment).
- [ ] A token with no `sid` → 401; a refresh row with no session → 401 (the VPS count was 0 before merging).
- [ ] Ops: clock synchronized, security headers checked, VAPID rotated (or the owner's "not now" written down), the data-reset flag asked about.

**Part T**

- [ ] No session, token or cookie exists until the second step passes, by any path (login, reset link, refresh, socket).
- [ ] A code cannot be used twice, even in two requests at once; 5 wrong per ticket, 10 in a row locks for 15 minutes with one email.
- [ ] The secret is encrypted with its own key; backup codes are stored only as hashes; nothing secret in any log, or in any reply after setup.
- [ ] The switch refuses until the Admin's own two-step and device pass; switching on signs out every device without it; `settings` is never delegated.
- [ ] Reset follows the delegation rules; the break-glass script works from the server.
- [ ] The ticket never touches browser storage; the code box uses `one-time-code`; the words never say TOTP / MFA / OTP.
- [ ] Every new route in S and T: Zod on body and query, Swagger JSDoc, a `can()` or a stated reason it is public (the sign-in steps), and tests for 401 / 403 / 404 where they apply.
- [ ] `settings` has its `can` phrases, is in `NEVER_DELEGATED` and `NOT_FOR_OWNERS`, and is in the frontend `RESOURCES`; the delegation and preset-role tests are green.

**For every part (the reviewer runs these, not only reads the summary)**

- [ ] `git log --oneline` on each branch: one commit per phase, one line, imperative, no co-author line.
- [ ] Backend `npm run check` run **alone**, then frontend `npm run check` and `npm run build`; paste the totals; zero skipped tests added.
- [ ] Each mutation check listed in a phase was done (the summary says which test failed when the code was broken).
- [ ] No real customer, receipt or statement data in fixtures; no secret or `.env` value in a commit (`git diff master --stat` and a grep for `KEY=`).
- [ ] Root §7 has one rollout note per branch, in deploy order, and the CLAUDE.md sections named in each part are updated in the same branch.

## Not in this round (say so if asked)

- A server-side "active business" (not needed; scope is enforced per record).
- Holding material on drafts, or a "Ready to make" step (owner chose "only show", 2026-12-13).
- The business in the web address like Shopify / Stripe (owner chose redirect + guard for now).
- A cursor ("older than this") for every list, not only the Khata (lists drop repeated rows instead).
- Paging the courier-invoice open-item list (it is short; only its order changes).
- Grouping the Khata by day if the table rewrite is larger than expected (P2 step 2 says what to report).
- Passkeys / security keys (WebAuthn) as a second step: a good next step after authenticator codes, not needed for this request.
- Remembering a device for 30 days without a code (deliberately not: shop phones are shared).
- An enforcing Content-Security-Policy on the web app (report-only first, Part S ops).

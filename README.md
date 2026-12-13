# B Ledger — Backend API

REST API for the **B Ledger** operations platform: several e-commerce
businesses (Shopify storefronts, social pages, WhatsApp) run from one system —
orders, dispatch, payments, expenses, double-entry accounting and per-business
profit & loss.

Node.js · Express · MongoDB · Socket.io · JWT auth.

> **Coding standard:** [`CLAUDE.md`](./CLAUDE.md) owns the conventions, folder
> rules and the authorization model. Read §6 before touching any route.

---

## Round 27 rollout (`feat/round27`)

The same notes as the workspace `CLAUDE.md` §7, kept here because that file is not in a repo. The plan is
[`docs/plans/PLAN-round27.md`](docs/plans/PLAN-round27.md). Order: Part S, then the round, then two-step sign-in, **backend first**.

- **Round 27, Part S (Node 26 and security).** Back up first. On the VPS: `nvm install 26.15.0 && nvm alias default 26.15.0`,
  and upgrade `/usr/bin/node` to 26 the way it was installed (both `node -v` and `/usr/bin/node -v` must say v26; keep 24 in nvm
  for a rollback). Run the read-only count `db.refreshtokens.countDocuments({ session: { $exists: false }, expiresAt: { $gt:
new Date() } })` — it must be 0 before the backend merges. Then merge the backend, check health and the log for deprecations,
  then the frontend. Behaviour: a token or cookie with no device session is refused, and a temporary password now blocks every
  call but me / change password / sign out. Ops to decide or do: clock synchronized (`timedatectl`), security headers on the
  web app's nginx site (CSP report-only first, allowing `img-src 'self' data:`), rotate the inherited VAPID keys, and turn
  `ALLOW_DATA_RESET` off if no longer needed.
- **Round 27 rollout** (branch `feat/round27` in both repos, one PR each, **backend first**). No data migration; the new journal
  index `{business, lines.party, date}` builds at boot (check the log). In order: Part S below, then the rest of the round —
  10 rows per load everywhere, newest-first Khata, the courier check before saving a typed number, material on draft batches,
  one business on screen and the business search. The old `GET /parties/:id/statement` and `getPartner.rows` stay for phones still on
  the old app: delete them in the next PR.
- **Two-step sign-in rollout** (same branch, after Part S). Add `TWO_STEP_SECRET_KEY` (64 hex, **new**) to the API `.env`, restart and back it
  up off the server. Deploy backend then frontend. The Admin sets up their own first (account menu), saves the backup codes, signs out and in
  with a code, then Settings → switch on. Tell staff to have their phone and an authenticator app. Recovery: `npm run two-step:reset` (backend README).

## Two-step sign-in

Add `TWO_STEP_SECRET_KEY` (64 hex characters, its own, never the courier key) to `.env` and back it up off the server: losing it means
everyone sets up two-step again. If nobody can sign in (lost key, or the only Admin lost their phone and codes), on the server:
`npm run two-step:reset -- --user <email|phone> --switch-off --apply` (without `--apply` it only says what it would do).

## Table of contents

- [Prerequisites](#prerequisites)
- [Quick start](#quick-start)
- [Environment variables](#environment-variables)
- [Running the server](#running-the-server-dev--prod)
- [Seeding the first admin](#seeding-the-first-admin)
- [Scripts](#scripts)
- [Testing](#testing)
- [Logging](#logging)
- [The API](#the-api)
- [How money is recorded](#how-money-is-recorded)
- [Connect Shopify with one click — the Shopify app](#connect-shopify-with-one-click--the-shopify-app)
- [Deploying to production](#deploying-to-production)
- [Troubleshooting](#troubleshooting)

---

## Prerequisites

| Tool        | Version                | Notes                                                                     |
| ----------- | ---------------------- | ------------------------------------------------------------------------- |
| **Node.js** | **26 LTS** (`26.15.0`) | pinned in `.nvmrc` — run `nvm use`. Needs ≥ 20.6 anyway for `--env-file`. |
| **MongoDB** | 6 or 7                 | local (`mongodb://localhost:27017`) or MongoDB Atlas.                     |
| **Mailpit** | optional               | local email catcher for dev — SMTP `1025`, inbox `:8025`.                 |

```bash
nvm use            # picks up .nvmrc (26.15.0)
```

There is **no `dotenv`** — the npm scripts load env with Node's built-in
`--env-file=.env`.

---

## Quick start

```bash
npm install
cp example.env .env      # then open .env and fill in the required values
npm run seed             # creates the Admin role + your first admin user
npm run dev              # starts on http://localhost:5000 with hot reload
```

The **minimum** you must set in `.env` before this works:

- `MONGODB_URI` — a reachable MongoDB.
- `JWT_SECRET` — any long random string (generate one below).
- `SEED_ADMIN_PASSWORD` (+ email/phone) — the seeder refuses to run without a
  password; there is deliberately no default.

Generate a JWT secret:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

> The server **fails fast**: if `MONGODB_URI` or `JWT_SECRET` is missing it
> exits immediately with a message naming the variable (see `config/env.js`),
> rather than breaking later at first login.

### Running the whole stack (API + web app)

Two terminals, two repos:

```bash
# terminal 1 — this repo
cd backend  && npm install && cp example.env .env && npm run seed && npm run dev

# terminal 2 — the web app
cd frontend && npm install && cp .env.example .env && npm run dev
```

The frontend dev server (`:3000`) proxies `/api` to this API (`:5000`), so both
run **same-origin** in development — no CORS to configure. See
[`../frontend/README.md`](../frontend/README.md).

---

## Environment variables

Every variable, copied from [`example.env`](./example.env). **Required** ones
have no safe default; the rest fall back sensibly for local dev.

### Core

| Variable    | Required | Example / default             | Purpose                                                            |
| ----------- | :------: | ----------------------------- | ------------------------------------------------------------------ |
| `NODE_ENV`  |    –     | `development`                 | `development` \| `production` \| `test`.                           |
| `PORT`      |    –     | `5000`                        | Port the API listens on.                                           |
| `APP_NAME`  |    –     | `B Ledger`                    | Shown in emails and the seeder.                                    |
| `LOG_LEVEL` |    –     | `info` (prod) / `debug` (dev) | pino level: `trace`…`fatal`, or `silent`. See [Logging](#logging). |

### Database & auth

| Variable                      | Required | Example                             | Purpose                                                                                                                   |
| ----------------------------- | :------: | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `MONGODB_URI`                 | **yes**  | `mongodb://localhost:27017/bledger` | The database. Atlas / VPS URI in production.                                                                              |
| `JWT_SECRET`                  | **yes**  | _(48-byte random hex)_              | Signs the access token. Keep it secret.                                                                                   |
| `JWT_ACCESS_EXPIRE`           |    –     | `15m`                               | Short access-token lifetime (the client refreshes it from the cookie).                                                    |
| `REFRESH_TOKEN_EXPIRE_DAYS`   |    –     | `30`                                | Refresh-token (httpOnly cookie) lifetime, in days.                                                                        |
| `REFRESH_REUSE_GRACE_SECONDS` |    –     | `30`                                | How long after a refresh the phone may ask again with the old cookie (a lost answer) without being signed out; `0` = off. |
| `COOKIE_SAMESITE`             |    –     | `lax`                               | Refresh-cookie SameSite. `lax` same-origin; `none` (HTTPS) cross-origin.                                                  |
| `COOKIE_SECURE`               |    –     | _(auto in prod)_                    | Force `Secure` on the cookie outside production (e.g. behind a TLS proxy).                                                |

**Auth model.** Login returns a short **access** JWT in the body (sent as
`Authorization: Bearer`) and sets a long-lived **refresh** token as an
**httpOnly** cookie. The client trades the cookie for a new access token at
`POST /auth/refresh` (rotated on every call — a replay is rejected). Logout,
password change and reset bump a per-user `tokenVersion` that `protect`
re-checks, so a token can be revoked server-side.

### URLs & CORS

| Variable          | Required | Example                   | Purpose                                                                                                                                 |
| ----------------- | :------: | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `FRONTEND_URL`    |    –     | `http://localhost:3000`   | Builds invite / password-reset links **and** is an allowed origin.                                                                      |
| `ALLOWED_ORIGINS` |    –     | `https://app.b-ledger.pk` | Extra allowed origins, comma-separated. Governs **both** REST CORS and the **Socket.io** handshake. `localhost:3000` is always allowed. |
| `SERVER_URI`      |    –     | `http://localhost:5000`   | This API's public URL, shown in Swagger.                                                                                                |

> **Cross-origin production:** if the web app is served from a different host
> than this API, that host's URL **must** appear in `ALLOWED_ORIGINS` (or
> `FRONTEND_URL`) or its WebSocket handshake is rejected by CORS.

### Email (SMTP)

| Variable                   | Required | Dev (Mailpit)          | Purpose                                                                                                |
| -------------------------- | :------: | ---------------------- | ------------------------------------------------------------------------------------------------------ |
| `SMTP_HOST`                |    –     | `localhost`            | SMTP server.                                                                                           |
| `SMTP_PORT`                |    –     | `1025`                 | `465` = implicit TLS, else STARTTLS/plain.                                                             |
| `SMTP_USER`                |    –     | _(blank)_              | Leave blank for Mailpit (no auth).                                                                     |
| `SMTP_PASS`                |    –     | _(blank)_              |                                                                                                        |
| `SMTP_REJECT_UNAUTHORIZED` |    –     | _(unset = verify)_     | The mail server's certificate is checked. `false` turns that off — only for a self-signed certificate. |
| `FROM_NAME`                |    –     | `B Ledger`             | Sender name.                                                                                           |
| `FROM_EMAIL`               |    –     | `no-reply@b-ledger.pk` | Sender address.                                                                                        |

### Web Push (PWA notifications)

| Variable               | Required | Purpose                                                                                                                                                                                                                                                    |
| ---------------------- | :------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VAPID_PUBLIC_KEY`     |    –     | Public half — **must equal** `VITE_VAPID_PUBLIC_KEY` in the frontend.                                                                                                                                                                                      |
| `VAPID_PRIVATE_KEY`    |    –     | Private half — **secret**, never commit.                                                                                                                                                                                                                   |
| `API_PUBLIC_URL`       |    –     | The API's public address (e.g. `https://backend.bledger.org`). Needed for Shopify: without it the Connect Shopify button says the app is not set up. Shopify's own webhooks tell us at once when an order is placed; a check every hour is the safety net. |
| `SHOPIFY_API_KEY`      |    –     | B Ledger's Shopify app Client ID (see _Connect Shopify with one click_). With the next three it turns the one-click connection on.                                                                                                                         |
| `SHOPIFY_API_SECRET`   |    –     | That app's Client secret — **secret**, server only, never `VITE_`.                                                                                                                                                                                         |
| `SHOPIFY_SCOPES`       |    –     | What the app asks the store for (default `read_orders,read_customers,read_products`).                                                                                                                                                                      |
| `SHOPIFY_INSTALL_URL`  |    –     | The app's install link from the Dev Dashboard (Distribution). The "Connect Shopify" button sends the browser there.                                                                                                                                        |
| `SHOPIFY_SYNC_SECONDS` |    –     | How often to ask Shopify for new orders (default 600; never below 10).                                                                                                                                                                                     |
| `VAPID_MAILTO`         |    –     | Contact URI for the push service, e.g. `mailto:admin@…`.                                                                                                                                                                                                   |

Generate a fresh pair (do this per environment):

```bash
npx web-push generate-vapid-keys
```

### Testing aids

| Variable             |        Required        | Purpose                                                                                                                                                                                                                                              |
| -------------------- | :--------------------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COURIER_SECRET_KEY` | ✔ to connect a courier | 64 hex characters (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`). Encrypts each courier's saved API key. **Secret, never commit.** Losing or changing it makes saved courier keys unreadable (re-enter them).          |
| `POSTEX_API_KEY`     |           –            | Local only — used by `npm run postex:stages` to try a key read-only. The app itself never reads it; each courier's key is saved in the app.                                                                                                          |
| `ALLOW_DATA_RESET`   |           –            | `true` enables `POST /system/reset` — an admin-only wipe of **all business data** (users and roles are kept). **Leave unset in production.** Anything else refuses.                                                                                  |
| `ALLOW_LEDGER_CLEAR` |           –            | `true` enables `POST /system/ledger-clear` — deletes the hand-entered money entries of **one** business and keeps its orders, customer payments, PostEx wallet and connections. Works on a protected business. **Turn on for the day, then remove.** |

> ⚠️ The reset is for testing. Before real business data goes in, remove this
> variable and revert the reset feature, and set up `mongodump` backups — the
> wipe can not be undone.

### Seeder (`npm run seed`)

| Variable              | Required | Purpose                                         |
| --------------------- | :------: | ----------------------------------------------- |
| `SEED_ADMIN_NAME`     |    –     | First admin's display name.                     |
| `SEED_ADMIN_EMAIL`    | **yes**  | First admin's login email.                      |
| `SEED_ADMIN_PHONE`    | **yes**  | First admin's phone.                            |
| `SEED_ADMIN_PASSWORD` | **yes**  | First admin's password (≥ 8 chars). No default. |

---

## Running the server (dev & prod)

| Mode            | Command       | What it does                                                                    |
| --------------- | ------------- | ------------------------------------------------------------------------------- |
| **Development** | `npm run dev` | `node --watch` + `--env-file=.env`, restarts on change, pretty colourised logs. |
| **Production**  | `npm start`   | `node --env-file=.env`, JSON logs. Set `NODE_ENV=production`.                   |

On a platform that injects env vars for you (Render, Railway, a Docker image),
you can run `node server.js` directly and drop `--env-file`.

---

## Seeding the first admin

```bash
npm run seed          # create the Admin role + first admin (idempotent — safe to re-run)
```

`seed` reads the `SEED_ADMIN_*` variables. Log in as that admin, then create
other roles and users from the app.

---

## Scripts

| Command          | Purpose                                                  |
| ---------------- | -------------------------------------------------------- |
| `npm run dev`    | Development server with hot reload.                      |
| `npm start`      | Production server.                                       |
| `npm run seed`   | Create Admin role + first admin (idempotent).            |
| `npm test`       | `node:test` suite against a throwaway Mongo (see below). |
| `npm run lint`   | oxlint.                                                  |
| `npm run format` | Prettier write. `format:check` verifies without writing. |
| `npm run check`  | lint + format check + tests — **run before pushing**.    |

---

## Testing

Tests run on the real driver against a **throwaway database** — no mocks of
Mongo. Point them at any MongoDB you don't mind being wiped:

```bash
# defaults to mongodb://127.0.0.1:27017/b_ledger_test
MONGO_TEST_URI="mongodb://127.0.0.1:27017/b_ledger_test" npm test
```

They cover the accounting invariants (balanced double-entry, order/walk-in/
courier posting, partner distribution, year-end close), the money flows
(charges at delivery/return/exchange, the courier invoice, You gave /
You got per party type, salary and advances, customer part-payments, the cash
book), the permission resolver, and the request-validation middleware. CI spins up a Mongo service
and runs `npm run check` on every push.

---

## Logging

Structured logging via **pino** + **pino-http** (`utils/logger.js`):

- **Development** — one concise, colourised line per request
  (`GET /api/v1/orders 200 (12ms)`).
- **Production** — newline-delimited **JSON** with full `req`/`res` for log
  aggregators.
- **Test** — `silent`, so `npm test` output stays clean.
- Every request carries a **correlation id**; the `authorization` / `cookie`
  headers and any `password` field are **redacted**.

Control verbosity with `LOG_LEVEL` (`trace` `debug` `info` `warn` `error`
`fatal` `silent`). The `/api/v1/health` probe is never logged.

---

## The API

- **Base path:** `/api/v1`
- **Interactive docs (Swagger):** `/api-docs`
- **Health check:** `/api/v1/health`
- **Auth:** `Authorization: Bearer <token>` from `POST /api/v1/auth/login`.

Resources: `auth`, `users`, `roles`, `categories`, `products`, `orders`,
`customers`, `businesses`, `parties`, `finance`, `production`, `consignments`,
`partners`, `notifications`, `push`, and `system` (the testing-only data reset).

**Response envelope** — always `success` first, never a bare array:

```jsonc
{ "success": true, "data": { } }                                  // single
{ "success": true, "count": 10, "total": 42, "pagination": {}, "data": [] } // list
{ "success": false, "error": "…" }                                // error (string or array)
```

**Authorization in a paragraph:** each user has one **role** carrying a grid of
`resource → actions` (`read` `create` `update` `delete`) with a read **scope**
(`all` = every row, `own` = rows in the user's `assignedBusinesses`). Per-user
**overrides** grant or deny on top — **deny always wins**. The **Admin** role
has `fullAccess`, bypassing the grid; it can't be edited or deleted.
`GET /api/v1/roles/registry` lists every permissionable resource.
**"Accountant tools"** (`accounting`) is its own resource: the raw debit/credit
entry, depreciation and year-end close need it, so only admins can reach them
unless a role is granted it.

---

## How money is recorded

The users are not accountants, so the API keeps **full double-entry books** but
every write is a **named action** — nobody sends a debit, a credit or an account.
The rules are in [`CLAUDE.md` §10](./CLAUDE.md); the endpoints:

| What happens                             | Endpoint                                                                                  |
| ---------------------------------------- | ----------------------------------------------------------------------------------------- |
| Order dispatched / delivered / returned  | `PUT /orders/:id/status` — tracking id at dispatch; the courier's charge at the outcome   |
| Order exchanged                          | `POST /orders/:id/exchange` — with the courier's pickup charge                            |
| "You gave" / "You got" on anyone         | `POST /parties/:id/transactions` — the party's type picks the account                     |
| A courier's weekly payment               | the same, on a courier (`direction: got`) — marks its delivered orders paid, oldest first |
| Shop expense, salary, loan, owner money… | `POST /finance/expenses`, `/salary`, `/loans`, `/capital`, `/assets`                      |
| Cash book for a day                      | `GET /finance/cashbook?business&account=cash\|bank&from&to`                               |
| Home numbers (cash, bank, to get/give)   | `GET /finance/summary?business`                                                           |
| Totals owed each way                     | `GET /parties/summary?business`                                                           |

Swagger (`/api-docs`) documents every field.

---

## Deploying to production

> **Backups:** hourly encrypted `mongodump` to Backblaze B2, with the setup and
> restore steps in [`ops/backup/README.md`](./ops/backup/README.md). Set it up
> before real data goes in.

> **Uptime:** an external monitor for alerts plus a per-minute on-server log.
> Run `sudo bledger-uptime` (or `sudo bledger-uptime 30`) to see availability,
> outages and gaps. Setup and how to read it:
> [`ops/monitoring/README.md`](./ops/monitoring/README.md).

### Auto-deploy to the VPS

Merging to `master` deploys automatically: the **CI** workflow runs the check,
and only if it passes does its `deploy` job SSH into the VPS and run `git pull --ff-only`, `npm ci --omit=dev` and `sudo systemctl restart bledger-api` in `/var/www/sites/b-ledger-backend`, then waits for `/api/v1/health` to answer.
Every PR runs the same check once — make it required so nothing merges red.

**One-time setup** (do it once per repo — backend and frontend):

1. **A deploy key.** On your own machine:

   ```bash
   ssh-keygen -t ed25519 -C "github-deploy" -f bledger_deploy -N ""
   ```

   Append `bledger_deploy.pub` to `~/.ssh/authorized_keys` on the VPS, for the
   **same user that runs the API** (`User=` in `ops/systemd/bledger-api.service`).
   Both repos can share this key.

2. **The server's host key**, so the deploy refuses an impostor:

   ```bash
   ssh-keyscan -p 22 <vps-host> > known_hosts.txt
   ```

3. **GitHub → repo → Settings → Secrets and variables → Actions:**

   | Kind     | Name              | Value                                  |
   | -------- | ----------------- | -------------------------------------- |
   | Secret   | `VPS_HOST`        | the VPS IP or hostname                 |
   | Secret   | `VPS_USER`        | the SSH user that owns the app         |
   | Secret   | `VPS_SSH_KEY`     | the whole contents of `bledger_deploy` |
   | Secret   | `VPS_KNOWN_HOSTS` | the contents of `known_hosts.txt`      |
   | Secret   | `VPS_PORT`        | only if SSH isn't on 22                |
   | Variable | `DEPLOY_ENABLED`  | `true` — the switch; unset it to pause |

4. **Require the check:** Settings → Branches → add a rule for `master` →
   _Require status checks to pass_ → select **`check`**.

5. The VPS must already be able to `git pull` this repo (as it does today).

A failed deploy shows red on the commit in GitHub → Actions, with the server's
output. If the API doesn't come up healthy the deploy fails — look at
`journalctl -u bledger-api -n 50` on the server.

### First-time server setup

1. **Host:** deploy to a platform that runs a **persistent Node process** —
   Render, Railway, Fly, a VPS, a container. ⚠️ **Vercel/Lambda serverless
   functions cannot hold the Socket.io WebSocket**, so real-time notifications
   won't work there. If you don't need real-time, serverless is possible, but
   file writes to `public/` won't persist — use object storage.
2. **Env:** set every required variable (above) in the host's dashboard, with
   `NODE_ENV=production`. Use a **strong, unique** `JWT_SECRET` and a **fresh**
   VAPID pair (never the committed one).
3. **Database:** a managed MongoDB (Atlas). Whitelist the host's IP.
4. **CORS:** set `ALLOWED_ORIGINS` (or `FRONTEND_URL`) to the **web app's**
   deployed origin, or both its API calls and its WebSocket are rejected.
5. **Start command:** `npm start` (or `node server.js` if the platform injects
   env). Run `npm run seed` **once** to create the first admin.
6. **Verify:** `GET /api/v1/health` returns `{ success: true, status: "ok" }`.

### Running the API under systemd (VPS)

The API runs as a systemd service, **not** under pm2. On 2026-10-18 pm2's daemon
was killed by a SIGHUP and nothing restarted it, so the API sat down for four
days: systemd counts SIGHUP/SIGTERM as a clean exit, so pm2's own unit
(`Restart=on-failure`) never revives it. `ops/systemd/bledger-api.service` uses
`Restart=always`, so the API comes back within seconds whatever the reason, and
at every boot. While it is down the browser shows a **CORS error** on login,
because nginx has nothing to forward to.

One-time switch, as the deploy user, from `/var/www/sites/b-ledger-backend`:

```bash
/usr/bin/node -v                                    # must be v26.x (the unit uses this node)
sudo install -m 644 ops/systemd/bledger-api.service /etc/systemd/system/
sudo install -m 440 ops/systemd/bledger-api.sudoers /etc/sudoers.d/bledger-api
sudo visudo -cf /etc/sudoers.d/bledger-api          # must say: parsed OK

pm2 delete bledger-api && pm2 save --force && pm2 kill   # stop the pm2 copy, empty its list
sudo systemctl disable pm2-mianhamza                     # or a second copy would start at boot
sudo systemctl daemon-reload
sudo systemctl enable --now bledger-api
sudo systemctl enable mongod nginx cron
sudo loginctl enable-linger mianhamza
```

Check it:

```bash
systemctl is-active bledger-api                     # active
curl -s http://127.0.0.1:5000/api/v1/health         # use the PORT from .env
journalctl -u bledger-api -n 30 --no-pager          # the API's logs live here now
```

**Prove it survives a kill.** This is the test that failed on 2026-10-18:

```bash
sudo kill -HUP "$(systemctl show -p MainPID --value bledger-api)"
sleep 6; systemctl is-active bledger-api            # active again, new PID
```

**A restart takes seconds.** `sudo systemctl restart bledger-api` (and every deploy) should finish in about
two seconds: the API stops its timers, closes connections and the database, then exits (`utils/shutdown.js`). If
the journal ever shows `State 'stop-sigterm' timed out. Killing.`, the API is hanging on shutdown again — that was
a 90-second outage on every deploy until 2026-10-27, caused by a `SIGTERM` listener that stopped a timer but never
exited. Time it: `time sudo systemctl restart bledger-api`.

Then `sudo reboot`, wait two minutes, and the health check must answer without
you touching anything. Add an external uptime check (for example UptimeRobot,
free) on `https://backend.bledger.org/api/v1/health` so an outage reaches you instead of
your users.

---

## Connect Shopify with one click — the Shopify app

An owner presses **Connect Shopify** in B Ledger, approves on Shopify's own screen, and is connected: no keys, no Client ID, no secret. That
works because B Ledger is itself a Shopify app (an **unlisted public app**: only people with our install link can find it; Shopify still
reviews it). The code is in `utils/shopify/` and `controllers/shopifyOAuthController.js`; the rules are in `CLAUDE.md` §10.11.

### One-time setup (the owner, in the Shopify Dev Dashboard)

1. Make an app named **B Ledger** in your Shopify Partner organization. Distribution: **Public → Unlisted**.
2. Fill its settings from `shopify/shopify.app.toml` (change the two `https://backend.bledger.org` addresses and `client_id` first) and
   deploy them with the Shopify CLI (`shopify app deploy`). That sets the App URL, the redirect address, the `orders/create` and
   `app/uninstalled` webhooks and Shopify's three privacy topics, once for every store.
3. **Protected customer data**: Dev Dashboard → _Settings → Access requests → Protected customer data_. Request Level 1 and Level 2, and the
   fields **name, address and phone** (not email — B Ledger does not read it). Reason to give: "Cash-on-delivery orders are booked with a
   courier, which needs the customer's name, phone and address." **Until Shopify approves this, a real store returns orders without those
   fields** and they all land in "needs you" — so do not move a real business before approval. A development store works without it.
4. Make a **development store**, install the app on it from the install link, and press Connect Shopify in B Ledger. Place a test order.
5. Put the values in the API's `.env` and restart (`SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_INSTALL_URL`, `API_PUBLIC_URL`,
   `FRONTEND_URL`). The Client secret goes nowhere else — not the repo, not the frontend.
6. Submit the app for Shopify's review. The reviewer needs a **demo B Ledger login** with a demo business: make one and put it in the
   submission notes. Ask Shopify Partner Support **before** submitting whether B Ledger's own subscription on its own website is allowed
   (Shopify's rule is that public apps charge through Shopify unless it approves otherwise) — the question is in
   `client_details/PLAN-round17-cleanup-and-shopify-app.md` §B.11.

### If the review is slow or refused: a Shopify app for one business

An admin can give one business an app of its own ("custom distribution": Shopify does not review it): make an app the same way (steps 1–2,
distributed to that one store), then `PUT /api/v1/integrations/shopify/app` with `{ business, clientId, clientSecret, installUrl }`. Everything
else works the same. The secret is saved encrypted and never returned.

### What the server keeps, and for how long

Tokens are saved encrypted (`COURIER_SECRET_KEY`), never returned and never logged. Shopify's access token lasts an hour and is renewed
by itself from a refresh token (90 days; the hourly-safe order check keeps it fresh). If a store removes the app, or a renewal is refused,
the connection stops and the card says **Reconnect**. When Shopify sends `shop/redact` (48 hours after the app is removed) B Ledger deletes
the connection, the waiting Shopify orders and the product matches. **Orders already brought in stay** — they are the business's own
records, like an order typed by hand. Say so in the privacy policy.

---

## Troubleshooting

| Symptom                                              | Cause & fix                                                                                  |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Server exits at boot naming a variable               | A required env var is missing. Fill it in `.env` (see the table above).                      |
| `MongooseServerSelectionError` / can't connect       | MongoDB isn't running or `MONGODB_URI` is wrong. Start Mongo or fix the URI.                 |
| `npm run seed` refuses                               | `SEED_ADMIN_PASSWORD` is unset or under 8 chars. Set it in `.env`.                           |
| Login works but WebSocket fails in production        | The web app's origin isn't in `ALLOWED_ORIGINS`/`FRONTEND_URL`, or the host is serverless.   |
| Emails don't send in dev                             | Start Mailpit (SMTP `1025`, inbox `http://localhost:8025`), or leave SMTP blank to skip.     |
| `[vite] ws proxy error` in the **frontend** terminal | Dev-proxy noise — usually this API being down/restarting. See the frontend README.           |
| "Data reset is disabled on this server"              | `ALLOW_DATA_RESET` isn't `true`. Intended in production — see [Testing aids](#testing-aids). |
| A user gets 403 on General entry / year-end close    | Those need "Accountant tools" (`accounting`). Grant it on the role, or use an admin.         |

> Never commit `.env`. `example.env` holds placeholders only. A leaked secret is
> burned even after you delete the commit — **rotate it**.

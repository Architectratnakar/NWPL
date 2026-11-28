# Navarth Wellness — Distributor Portal

A full-stack direct-selling (binary MLM) portal, organised in **two folders**:

```
MLM-Portal/
├── Backend/    Node.js REST API · Prisma · PostgreSQL · Swagger
└── Frontend/   React web app
```

| Layer | Technology |
|---|---|
| Frontend | React 18 + TypeScript, Vite, Tailwind CSS v4, TanStack Query, React Router, Recharts |
| Backend | Node.js + TypeScript, Express 5, REST API documented with **Swagger / OpenAPI 3** |
| Data access | **Prisma 6** ORM (`@prisma/adapter-pg` driver) |
| Database | **PostgreSQL 15+** |

The architecture, data model and business rules are explained in **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

---

## 1. What you need

- **Node.js 20 or 22** (LTS) — check with `node -v`
- **PostgreSQL 15 or newer**, running locally (no Docker needed)
- A terminal (PowerShell, Terminal, or bash)

## 2. Create the database

Use pgAdmin (*Databases → Create → Database… → name `mlm`*) or the command line:

```bash
createdb -U postgres mlm
```

## 3. Set up and start the Backend

```bash
cd Backend
cp .env.example .env          # Windows: copy .env.example .env
```

Open `Backend/.env` and set **`DATABASE_URL`** to your PostgreSQL user/password, for example:

```
DATABASE_URL=postgresql://postgres:YOUR_PASSWORD@localhost:5432/mlm?schema=public
```

Then:

```bash
npm install                    # also builds the typed Prisma client (prisma generate)
npx prisma migrate dev              # creates all tables (applies every migration in prisma/migrations)
npm run db:extras              # optional but recommended: DB safety rules, triggers, views
npm run db:seed                # demo data (products, packages, ranks, logins, a 40-member team)
npm run dev                    # Backend API on http://localhost:4000
```

- **Swagger docs:** <http://localhost:4000/api/docs>. Log in with `POST /auth/login`, copy `accessToken`, click **Authorize**.
- Health check: <http://localhost:4000/api/v1/health>

> **No Prisma Migrate?** You can create the tables with plain SQL instead:
> `psql -U postgres -d mlm -f prisma/sql/schema.sql` then `psql -U postgres -d mlm -f prisma/sql/extras.sql`, then `npx prisma generate` and `npm run db:seed`.

## 4. Start the Frontend

In a **second** terminal, from the main folder:

```bash
cd Frontend
npm install
npm run dev                    # http://localhost:5173
```

Open **<http://localhost:5173>**. The Frontend dev server forwards `/api` calls to the Backend on port 4000.

### Database connection problems

Run **`npm run db:check`** in `Backend`. It tests the password in `.env` against PostgreSQL and tells you exactly what is wrong.

**How to set a new PostgreSQL password**
- *With pgAdmin* (it usually remembers the password): open your server → **Login/Group Roles** → right-click **postgres** → **Properties** → **Definition** → enter a new password → **Save**. Then put that password in `Backend/.env` → `DATABASE_URL`.
- *Without pgAdmin:* in `C:\Program Files\PostgreSQL\<version>\data\pg_hba.conf` (edit as Administrator) change `scram-sha-256` to `trust`. Restart the **postgresql-x64-<version>** service. Run `psql -U postgres -h localhost` and then `ALTER USER postgres WITH PASSWORD 'NewPass123';`. Change `trust` back and restart the service again.
- Special characters in `DATABASE_URL` must be encoded: `@` → `%40`, `#` → `%23`, `%` → `%25`.

## 5. Demo logins

The login page has these as one-click buttons.

| Who | User ID | Password | What to try |
|---|---|---|---|
| **Distributor** (Ramesh Kumar) | `NW100001` | `Demo@123` | Dashboard, genealogy tree, income, wallet & withdraw, shop, KYC |
| **New member** (not activated) | `9123456789` (mobile) | `Demo@123` | Activate with a 40 BV / 100 BV package (demo payment) |
| **Super Admin** | `admin@navarth.demo` | `Admin@123` | Everything, incl. staff users, plan settings and **Autopool**. Login OTP is off by default (`SUPER_ADMIN_OTP=false`); with it on, the OTP goes by SMS to `SUPER_ADMIN_OTP_MOBILE` |
| **Franchise** (Sunita Devi, FR0001) | `NW100002` | `Demo@123` | Franchise panel: new sale at the counter, stock, sales, commission — plus her own distributor area |
| **Finance** | `finance@navarth.demo` | `Finance@123` | Approve & post closings, process withdrawals |
| **Operations** | `ops@navarth.demo` | `Ops@123` | Distributors, KYC, orders, returns |
| **Support** | `support@navarth.demo` | `Support@123` | Support tickets |
| **Compliance** | `compliance@navarth.demo` | `Compliance@123` | KYC, reports, audit log |
| Company root ID | `NW100000` | `Demo@123` | Top of the binary tree |

Distributors can log in with their **Distributor ID, mobile number or email**.

### A 5-minute demo script

1. Log in as the **new member** (mobile `9123456789`), go to **Activate / Upgrade**, buy the 100 BV package and click **Pay (demo)**. The ID becomes active and its BV flows up the tree.
2. Log in as **admin**, open **Closings** and click **Run today's closing**. You get a preview with the payout total and payout % of sales; nothing is paid yet.
3. Try **Approve** as admin. It is refused (maker-checker).
4. Log in as **finance**, open the closing, click **Approve**, then **Post & credit wallets**.
5. Log in as **NW100001**: the wallet is credited, the *Star* rank is awarded and **Income** shows the full calculation for each line.
6. As NW100001, request a **withdrawal**. As finance: **Approve → Bank file → Mark paid** with a UTR.

## Deploy on Render

**Option A: Blueprint (easiest).** Push the repo to GitHub. In Render, choose **New → Blueprint**, pick the repo, and Render reads `render.yaml`. It creates a PostgreSQL database and one web service that serves the API and the React app on the same URL, so login cookies work without extra settings.

**Option B: your existing Render web service.** In *Settings*, set:

| Setting | Value |
|---|---|
| Root Directory | *(empty — the repo root)* |
| Build Command | `cd Frontend && npm install --include=dev && npm run build && cd ../Backend && npm install --include=dev && npm run build` |
| Start Command | `cd Backend && npm run start:prod` |
| Health Check Path | `/api/v1/health` |

Environment variables: `NODE_VERSION=22`, `NODE_ENV=production`, `DATABASE_URL` (use the **Internal Database URL** of your Render PostgreSQL), `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `ENCRYPTION_SECRET` (long random strings), `WEB_ORIGIN=https://<your-service>.onrender.com`, and `SEED_DEMO_DATA=true` to load the demo logins on first start (set it to `false` afterwards).

Notes:
- `--include=dev` is required. Render sets `NODE_ENV=production`, which would otherwise skip TypeScript and the Prisma CLI that the build needs.
- `npm run start:prod` creates or updates the tables before the server starts. It uses `prisma migrate deploy` when `Backend/prisma/migrations` is committed, and `prisma db push` otherwise.
- Render's disk is temporary: uploaded KYC files are lost on every deploy. Attach a Render Disk mounted at `Backend/uploads`, or move uploads to S3, before real use.

## New in November 2026

### Use Income wallet money for shopping (Wallet → **Use for shopping**, also in the Pay window and Shop for Others)
- A member moves money from the **Income wallet** to the **Billing wallet**, then activates, upgrades or shops as usual.
- **Old admin credits** still in the Income wallet move **free**. This covers wallet adjustments and closing lines of type ADJUSTMENT, and needs no KYC.
- **Earnings** are paid out like a withdrawal: **TDS + admin charge** from Plan settings come off, and KYC must be approved. They are recorded as a PAID withdrawal with UTR `TO-BILLING-WALLET`, so they show on the TDS report. The net lands in the Billing wallet.
- Plan settings: switch on/off, deduct charges yes/no, KYC needed yes/no, minimum amount (default ₹100).
- Billing wallet money never goes back to the Income wallet and is never withdrawn. No database change.

### Shop for another member (member menu → **Shop for Others**)
- **Own products for a package** (Activate ID / Upgrade): after choosing the package, click **Change products**.
  - The member can change quantities, remove products or add others.
  - The chosen products must be worth at least the package price at DP. The member pays the products' DP total, and the BV stays the package BV.
  - Plan settings can switch this off.
- **Join a new person** tab: a member enters the new person's name, mobile, password, sponsor (themselves by default) and side, picks a joining package, and pays from **their own Billing wallet**.
  - The new ID is registered and activated in one go.
  - Everything is checked before the ID is created: package, price, balance, mobile, agreement.
  - The new member logs in with their mobile and that password, and should change it.
- A distributor enters another distributor's ID and sees the name, masked mobile, status and package. No wallet or address details are shown.
- They can **activate (joining)**, **upgrade** or **repurchase** for that ID and pay from their **own Billing wallet**. The Income wallet is never used.
- The order, the invoice, the BV, the activation and the income belong to the other member. The invoice says "ordered and paid by …".
- Delivery goes to the other member's address or to the buyer's own address.
- The order is paid in one step and a double click makes one order. If the order is returned, the money goes back to the **buyer's** Billing wallet.
- The member sees "Paid by …" on My orders. The buyer has the tab "Orders I paid for others", and Admin → Orders shows who paid.
- Plan settings → "Members can shop for other members": **For any member** (default), **Only for their own team**, or **Off**.
- Products are picked from a full product list (search + categories, Add / − / +). Company stock is only checked when Plan settings → "Refuse … when company stock is not enough" is on (off by default, like the member's own Shop).
- No database change.

### Billing (office counter · live online "Pay now" · GST invoices)
- **Billing counter** (Admin → Finance → Billing counter, Super Admin + Finance). Enter a distributor ID, then choose:
  - the bill type: joining / upgrade / repurchase / retail (types that aren't allowed show why);
  - a package, or products with quantities (company stock is checked);
  - counter hand-over or courier;
  - the payment mode: cash, UPI, card, bank transfer, cheque or Billing wallet. The required reference is checked, and a UTR can't be used twice.

  The bill is created, paid, invoiced and printed in one step (A4 invoice or 80 mm receipt), and a double click makes one bill. The **Office bills** tab has filters, day totals by payment mode and CSV.
- **Admin → Orders → Mark paid** now asks for the payment mode and reference, and records the staff member.
- **Online "Pay now" (Razorpay)**:
  - The amount always comes from the server, and the payment is checked with Razorpay before the order is paid.
  - A webhook catches payments where the member closed the page, and an order is never paid twice.
  - Money for a cancelled order, a second payment or a wrong amount is put in Finance → **Online payments → To check**.
  - Refunds to the card / UPI need a second staff member.
- **Demo payments:** with `DEMO_PAYMENTS=true` and `PAYMENT_GATEWAY=demo` (the defaults) "Pay now" is the demo button — orders are marked paid **without taking money**, also on the live site. The server log and the Online payments page show a warning. Switch to Razorpay when the account is ready.
- **GST invoices:**
  - GST is worked out per product.
  - Buyer in the company's state → CGST + SGST; another state → IGST.
  - Company GSTIN, address and state are set in Plan settings → Company & invoice. A franchise with its own GSTIN is the seller on its invoices.
  - Invoices show the amount in words.
  - A credit note (`CN/2026-27/…`) is issued for every approved return.
- **Unpaid orders** older than 7 days are cancelled once a day (Plan settings; 0 = never). The member sees the reason.
- No database change. Office details are kept on `Payment.raw`, and credit notes and refund requests as `PendingAction` records.
- Render, when Razorpay is ready: set `DEMO_PAYMENTS=false`, `PAYMENT_GATEWAY=razorpay`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET`. Webhook URL: `https://<your-site>/api/v1/payments/razorpay/webhook` (events `payment.captured`, `order.paid`, `payment.failed`).

### Daily royalty (Plan settings → **Daily royalty**; Admin → Finance → **Daily royalty**)
- Rule: every IST day, **10 % of the company's turnover** makes a pool. Every distributor who has sponsored **2 direct IDs** shares it **equally**. Example: Ram has 2 directs, turnover ₹10,000 → pool ₹1,000. Ram alone → ₹1,000; 4 qualifiers → ₹250 each. Paise are rounded down.
- Switch: `features.royaltyCto` ("Daily royalty"), **OFF** by default. When you switch it on, the start date is set to today. Rules are in `settings.royalty`: pool %, directs needed, active directs only, member must be active, Company ID excluded, turnover base (before GST / incl. GST / BV), billing-wallet orders excluded, daily limit, carry unpaid forward, start date.
- How it is paid: only through the normal closing, as `ROYALTY` lines into the **Income wallet** (maker-checker, ledger, TDS at withdrawal all apply). Each day is worked out once, in the first closing that ends after that day's IST midnight. Skipped days are paid one by one, today is never paid early, and with 3 closings a day it is still paid once. Deleting a preview closing frees its days.
- Turnover of a day = orders paid that day, minus orders whose return was approved that day.
- Screens: Plan settings card with a live example · closing detail "Daily royalty" section · admin **Daily royalty** report (Super Admin, Finance, Ops, Compliance) with day filters, distributor search, drill-down and CSV · distributor detail card (all staff) · member Income page card and "Daily royalty" tab · member dashboard tile "Today's royalty pool so far".
- No database change: each paid day is kept as a `PendingAction` record (`ROYALTY_DAY`).
- Engine: `Backend/src/engine/royalty.ts`, tests `royalty.test.ts`.
- New installs now default to **TDS 2 %** and **admin charge 3 %**. Saved settings are not changed — set them in Plan settings.

### Autopool (Super Admin → Finance → **Autopool**)
- One company-wide **4 × 4 matrix**, levels 1–9, filled in joining order ("non-working": placement does not depend on the sponsor). Position *p* has its children at 4(p−1)+2 … 4(p−1)+5, so level progress is plain arithmetic — fast at any size (`Backend/src/engine/autopool.ts`).
- Plan from the "आटोपुल नॉनवर्किंग 1 से 9 तक" sheet: team 4, 16 … 2,62,144; income ₹400 … ₹2,62,14,400; repurchase condition 20 BV … 5,120 BV on the member's own ID. All numbers are editable in **Settings** (saved as a new plan-settings version).
- Repurchase rule: **CUMULATIVE** (default — every level needs its own repurchase, so level 3 needs 20+40+80 BV) or **THRESHOLD** (total repurchase BV ≥ the level figure).
- Income is paid **only through the normal closing** (run → approve by a second person → post) as an `AUTOPOOL` income line, so maker-checker, wallet ledger, income reports and TDS all apply. A level can never be paid twice (unique `(entryId, level)`).
- New activations take the next position automatically; **Add active IDs** places existing members (oldest activation first). Screens: level table, positions list, matrix view, position detail. Distributors see their own progress under **Earnings → Autopool**.
- The feature is **OFF** by default — see the legal note below.

### Franchise (Admin → Franchise → **Franchises**)
- Give a franchise to an **existing distributor** (their login gets a Franchise panel and keeps the member area) or to a **new partner** (a franchise-only login).
- **Allot** company stock to the franchise / **take it back**; every movement is in a stock ledger.
- The partner logs in and bills distributors at the counter (**New sale**: repurchase, joining package or upgrade; cash / UPI / card). Stock comes out of the franchise stock, the buyer gets the BV, a GST invoice is generated, and a joining sale activates the ID.
- **Commission** (% per franchise) on the taxable value of every sale; Finance marks it paid with a UTR. Returns put the stock back to the franchise and cancel unpaid commission.
- Suspend (no new sales) / close / re-activate a franchise. Roles: Super Admin & Operations manage; Finance pays commission.

### Wallet adjustments (Finance → **Wallet Adjustments**)

Credit (add) or debit (take) money in a distributor's wallet by hand, with two people involved, as with closings.

1. **Raise:** on a distributor's page a Super Admin or Finance admin clicks **Adjust wallet** and chooses Credit or Debit. They enter the amount (₹0.01 – ₹5,00,000, at most 2 decimals) and a reason (at least 10 characters). Nothing moves yet.
2. **Approve or reject:** a *different* admin (Super Admin or Finance) does this under **Wallet Adjustments → Pending**. With the plan setting *makerChecker* switched off, the Super Admin may approve their own request; a Finance admin never can.
   - **Approve** is one database transaction: the wallet is credited or debited, the request is marked approved, and a numbered **Credit Note** (`CN/2026-27/000001`) or **Debit Note** (`DN/2026-27/000001`) is issued. The same request can never be posted twice.
   - A debit is refused if the balance is too low.
   - **Reject** needs a reason and leaves the wallet unchanged.
- **Only one admin?** With maker-checker **on** (the default), a request stays **Pending** until a *different* Super Admin or Finance admin approves it, and the money is not in the wallet until then. Either add a Finance admin under *Staff Users*, or switch maker-checker **off** in *Plan settings*. With it off, the Super Admin gets **Credit now / Debit now**, which approves in the same click, and can approve requests that are already waiting.
- The distributor sees the entry as **Admin credit / Admin debit** with the reason, and can open the note from **Wallet**.
- A credit is allowed while the wallet is on hold; withdrawals stay blocked. Blocked or terminated distributors cannot get adjustments.
- **Credits go to the Billing wallet** (orders only, can't be withdrawn). A debit takes from the Billing wallet by default, or from the Income wallet to correct income that was paid by mistake. Adjustments are **not income**: no TDS, and they don't appear in income reports.
- Mistakes are corrected with an opposite adjustment. Ledger rows are never edited or deleted.
- Every request, approval and rejection is in the audit log with the balance before and after. The list downloads as CSV.
- No database change: it uses the existing `PendingAction`, `WalletTxn` and `Counter` tables.

### Two wallets: Income and Billing

| Wallet | What goes in | What it can do |
|---|---|---|
| **Income wallet** (`Wallet.balance`) | Closing income | Can be **withdrawn** to the verified bank account (TDS + admin charge deducted) |
| **Billing wallet** (`Wallet.billingBalance`) | Admin wallet credits and **Add fund** money | Can **only pay the member's own orders**. Never withdrawn, transferred or counted as income |

Each ledger entry records which wallet it moved (`WalletTxn.wallet`: INCOME / BILLING).

### Add fund (member → **Add Fund**, admin → **Fund Requests**)

1. The member pays the company account shown on the page (set it in **Plan settings → Add fund**). They then submit the amount (₹100 – ₹2,00,000), method, UTR, payment date (within 30 days) and a proof screenshot or PDF (max 5 MB). They can have at most 3 open requests, and can cancel a request while it is still waiting for Finance.
2. **Step 1:** Finance checks that the money reached the bank, then **Verifies** or **Rejects** it (a reason is required).
3. **Step 2:** the **Super Admin** **Approves** or **Rejects** it. Approving adds the money to the Billing wallet in one transaction and issues a numbered **Fund Receipt** (`FR/2026-27/000001`). The same person can't do both steps while maker-checker is on; with it off, the Super Admin can **Verify & approve** in one click.
4. Each UTR can be used only once. A request can never be added twice.

**Raised by an admin:** use **Fund Requests → New fund request**, or **Add fund** on a distributor's page. This is for cash paid at the office, or a bank credit the distributor didn't report. Proof is optional, and the UTR can be a receipt number.
- Raised by a **Finance admin**: counts as step 1, so it waits for the Super Admin.
- Raised by the **Super Admin**: Finance verifies first. With maker-checker off, the Super Admin can add it at once.
- The distributor sees it marked "Added by the office".

**Paying with it:** the pay screen has **Pay from Billing wallet**. If such an order is returned, the refund goes back to the Billing wallet.

### Withdrawals (Income wallet only)

- **Member:** the Wallet page shows both wallets. Before submitting, the member sees a preview of TDS, admin charge, net amount and bank. The system checks:
  - KYC is approved and the bank account is **verified**;
  - the amount is between the minimum and **maximum** (Plan settings), has at most 2 decimals and isn't more than the Income wallet;
  - there is only one open request at a time.
- **Cancel:** the member can **cancel** a new request; the money goes back at once. Paid withdrawals have a printable **payout slip**.
- **Admin:**
  - Rejecting needs a reason, which the member sees.
  - With maker-checker on, the admin who approved can't also mark it paid.
  - The UTR is checked (6–30 letters or digits, never used twice).
  - The list has filters for status, IST dates and distributor, with totals and a CSV.

### Moving earlier admin credits (automatic)

Admin credits given before the Billing wallet existed sit in the **Income wallet**. **The server moves them to the Billing wallet by itself every time it starts.** It is safe to repeat: once moved, nothing more moves. To switch this off, set `AUTO_MOVE_ADJUSTMENTS=false`. The Super Admin can also check and run it under **Wallet Adjustments → Earlier admin credits**, or run it by hand:

```bash
cd Backend
npx tsx scripts/move-adjustments-to-billing.ts --dry-run   # shows the list, changes nothing
npx tsx scripts/move-adjustments-to-billing.ts             # moves for real (safe to run again: second run moves nothing)
```

It moves `min(credits − debits, current income balance)` per distributor, with two ledger entries and an audit row each, and prints a CSV of what moved.

### Cancelling and deleting orders

- **Distributor (My orders):** an unpaid order can be cancelled, with an optional reason. A cancelled order can then be **removed** from the list. Cancelled orders are hidden unless *Show cancelled* is ticked.
- **Admin (Orders):** Super Admin and Ops can cancel an unpaid order; a reason is required. The **Super Admin** can delete an order only if it was never paid:
  - its status is Pending payment or Cancelled;
  - it has no invoice number, no successful payment, no BV posting, no return and no franchise sale.
  The delete button first shows what, if anything, blocks it. Cancelled orders are hidden unless the status filter is *Cancelled* or *All incl. cancelled*.
- **Paid orders** (invoiced, shipped, delivered, returned) are never deleted, because they are GST records with BV postings. Use a return / buy-back instead.
- Stock leaves company or franchise stock only when an order is paid, so cancelling or deleting an unpaid order has no stock to put back.
- Every cancel and delete is written to the audit log with who did it, the order number, the amount, the status before and the reason.

### Super Admin login OTP
- **Off by default** (`SUPER_ADMIN_OTP=false`): the Super Admin signs in with ID + password. With `SUPER_ADMIN_OTP=true`, after the correct password a Super Admin must enter a **6-digit OTP sent by SMS** to `SUPER_ADMIN_OTP_MOBILE` (set to **+917250227201**). 5-minute expiry, 5 wrong tries per OTP, resend after 30 s, max 6 OTPs per 15 min, single use, every step in the audit log.
- SMS providers: `console` (development), `fast2sms`, `msg91`, `twilio` — see `Backend/.env.example`. Other staff roles and distributors log in as before.

### Upgrading an existing database
- Prisma Migrate (Render does this automatically): `npx prisma migrate deploy`
- Plain SQL: `psql -d mlm -f prisma/sql/update-2026-11-autopool-franchise-otp.sql`

## 6. Screens included

**Public:** Login (logo + plan slides carousel, demo logins, Hindi/English) · Register (sponsor lookup, left/right placement) · Forgot password

**Distributor (13):** Dashboard · Activate/Upgrade · Shop & cart · My orders (+ GST invoice, return request) · Genealogy tree · My team (directs / left / right) · Income (with calculation) · Wallet & withdrawals · Ranks & rewards · KYC upload · Profile (details, bank, nominee, password) · Support tickets · Business plan

**Admin (19):** Dashboard · **Distributor Income** (Super Admin: income of every distributor, filters, calculation per line, CSV) · Distributors (+ detail, block, wallet hold, special-bonus verify, **reset / generate password** — Super Admin) · Genealogy viewer · KYC review · **Staff user management** · Orders & dispatch · Returns/buy-back · Products (+ versioned prices) · Packages (bundle editor; **price optional** — empty = total DP of the products) · Closings (run → preview → approve → post) · Withdrawals (+ bank CSV) · Ranks & rewards · Reports (CSV) · Plan settings (versioned) · Support tickets · Audit log

## 7. Useful commands

| Command (in `Backend`) | What it does |
|---|---|
| `npm run dev` | API with auto-reload |
| `npm test` | Unit tests for the pair-matching engine |
| `npm run db:seed` | Load demo data (only into an empty database) |
| `npm run db:reset` | **Deletes everything**, recreates the tables, reseeds |
| `npx prisma studio` | Browse the database in the browser |
| `npm run build && npm start` | Production build of the API |

**Production:** run `npm run build` in the main folder (builds Backend and Frontend). Then `npm start` serves the API **and** the built Frontend from one Node process on port 4000. To host the Frontend separately, see `Frontend/README.md`. Put it behind HTTPS (nginx / a cloud load balancer) and set `NODE_ENV=production` and strong secrets in `.env`.

## 8. Before going live: must-do list

- [ ] **Set up the SMS gateway for the Super Admin OTP** (`SMS_PROVIDER`, `SMS_API_KEY`, template id in `Backend/.env`). Until then the OTP only appears in the server log. Indian SMS needs a DLT-registered sender ID and template.
- [ ] Switch **Autopool** on (Admin → Autopool → Settings) only after the legal review below, and confirm the repurchase rule (each level separately vs. total BV).

- [ ] Replace the **demo payment button** with a real gateway (Razorpay / PayU / Cashfree) and its webhook → `markOrderPaid()` in `Backend/src/services/orders.ts`.
- [ ] Use the same SMS gateway for **password reset** (`/auth/forgot-password` currently only logs the request).
- [ ] Change every demo password, and set long random `JWT_*` and `ENCRYPTION_SECRET` values.
- [ ] Fill in the company **GSTIN, address, HSN codes and GST rates** (invoice template: `Backend/src/services/invoice.ts`).
- [ ] Confirm the open business rules with the company: rank 1–7 thresholds, TDS %, cooling-off days, and whether pairs over the cap are flushed or carried.
- [ ] Get a **legal review** of the plan under the Consumer Protection (Direct Selling) Rules, 2021. Autopool and "₹7,500 after 2 directs" are switched **off** in Plan Settings.
- [ ] Move KYC files to a private S3 bucket, take daily database backups, and run a security test (VAPT).

## 9. Project layout

```
MLM-Portal/
├── Backend/                      Node.js REST API  (see Backend/README.md)
│   ├── .env.example
│   ├── package.json
│   ├── prisma/
│   │   ├── schema.prisma         data model (29 tables)
│   │   ├── seed.ts               demo data
│   │   └── sql/                  schema.sql (plain SQL) · extras.sql (triggers, checks, views)
│   ├── uploads/                  KYC files
│   └── src/
│       ├── app.ts · server.ts
│       ├── config/  lib/         env, auth/roles, Swagger helper, errors, crypto, audit, settings
│       ├── engine/               pair rules (+ tests) · BV propagation · closing
│       ├── services/             members · orders · wallet · invoice
│       └── modules/              REST endpoints (member + admin)
│
├── Frontend/                     React web app  (see Frontend/README.md)
│   ├── .env.example
│   ├── package.json · vite.config.ts · index.html
│   ├── public/brand/             logo + plan slides + price list
│   └── src/
│       ├── api/ · auth/ · i18n/ · lib/
│       ├── components/           UI kit, layout, binary tree
│       └── pages/                auth/ · member/ · admin/
│
├── docs/
│   ├── ARCHITECTURE.md           solution architecture, data model, flows
│   └── screenshots/
├── package.json                  helper scripts for both folders
└── README.md                     this file
```

**Helper scripts (run in the main folder):** `npm run install:all` · `npm run db:setup` · `npm run dev:backend` · `npm run dev:frontend` · `npm run build` · `npm start`

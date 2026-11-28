# Working on Sollux with the demo portfolio

For anyone helping build Sollux. You work against **invented data**, never a real account: the demo
portfolio (`backend/scripts/dev/demo.ts`) is a made-up landlord's whole operation, with different
people, addresses, account numbers, amounts and history from any real one. Every PDF it makes is
stamped "SAMPLE".

What it holds (dated back from the day you run it, so the newest bills are this month's):

| Area | In the demo |
| --- | --- |
| Properties | 10 — a fourplex, a storefront with apartments, the owner's home, a duplex + ADU, single-family houses in Imperial County and Florida, a vacant house, a lot, one sold |
| Rent | 16 units, 17 leases, 27 tenants; two years of rent — on time, late with late fees, paid in two parts, Section 8 with the tenant's share, cash and checks, one tenant falling behind (arrears, 3-day notice, eviction case); a pending lease, an ended one, a scheduled increase, a commercial tenant with NNN utility charges |
| Bills | 32 accounts (SDG&E, SoCalGas, IID, FPL, City of Oceanside, Vista Irrigation, City of Imperial / El Centro / Brawley, WM, Republic, Cox, AT&T, T-Mobile, an HOA, a solar loan, insurance); ~650 bills and ~620 payments over two years, with late fees, a payment arrangement, a part payment, two bills unpaid with a shut-off notice, net-metering true-up, bimonthly and quarterly billing, personal bills, an escrowed policy, a premium-financed policy |
| Loans | 10 — mortgages (one escrowing tax and insurance), commercial, DSCR, HELOC, seller note paid by check, a solar loan billed through its account, a relative's auto loan; every payment split into principal, interest and escrow; one returned payment |
| Money | 4 bank accounts with balances, bank lines matched and unmatched, money in flight, cash / checks / Venmo wallets, 3 credit cards with a year of statements and transactions, ~150 expenses, other income, utility reimbursement invoices |
| Everything else | insurance policies and claims, three years of property tax (one parcel in default), improvements, code compliance, repairs with messages, legal matters, a build project abroad, tax forms and estimated payments, insights, AI usage, two household members |

## On your own computer (recommended)

Needs Node 22, a local Postgres and (optionally) Redis. No Sollux keys at all: sign-in is stubbed,
files are kept on disk, and nothing talks to the production database, bucket or Clerk.

```bash
# 1. Database
export DATABASE_URL=postgresql://localhost:5432/sollux_dev
export DIRECT_DATABASE_URL=$DATABASE_URL
cd backend && npm install
npx prisma db push
npm run seed:dev          # wipes the local database and loads the demo (about 6 s)

# 2. API, signed in as the demo owner
[ -f .dev-encryption-key ] || openssl rand -hex 32 > .dev-encryption-key
ENCRYPTION_KEY=$(cat .dev-encryption-key) PORT=3001 npm run dev:local

# 3. The app
cd ../frontend && npm install
npx vite --mode mock      # http://localhost:5173, every request is the demo owner
```

- `seed:dev` refuses any database that is not on `localhost`. `DEMO_SEED=7 npm run seed:dev` makes another
  portfolio of the same shape.
- `npm run dev:local` swaps Clerk and S3 for local stand-ins (`scripts/dev/devAuth.cjs`): every request
  is the demo owner; uploads and the sample PDFs live in `backend/.dev-files` and open through signed
  links on `127.0.0.1:3901`. It refuses to start in production.
- In the app, the tenant view is the demo's unit A tenant: set `localStorage['sollux.mockUser'] = 'tenant'`.
- AI features (reading a bill, Ask Sollux, insights) need **your own** `ANTHROPIC_API_KEY` in
  `backend/.env`; everything else works without one. Bank linking (Plaid), Gmail, Stripe and the
  connector need their own sandbox keys and are not needed to work on the pages.
- `cd frontend && npm run screens` opens every screen at phone size against this API and fails on any
  page error — run it before a pull request.

## On a hosted copy

To let someone use a deployed Sollux without a local setup, give them their own account filled with
the demo — never access to a real one:

```bash
cd backend
DATABASE_URL=<that deployment's database> DEMO_EMAIL=helper@example.com \
  npx tsx scripts/seed-demo-account.ts --confirm helper@example.com
```

They sign in once first. The script only fills an account that is empty or a demo it made before
(re-running it starts the demo over), never an admin, and sets an active Portfolio plan so nothing is
limited. Sample PDFs upload only when `AWS_S3_BUCKET` and `AWS_*` are set for that deployment.

## What not to hand over

The production `DATABASE_URL`, Render, Neon, Vercel, the AWS bucket and keys, Clerk's production keys,
Plaid, Stripe, Gmail/Google OAuth secrets, `ENCRYPTION_KEY`, `AUDIT_TOKEN`, the Anthropic key the app
uses, and the owner's sign-in. None of them is needed to build features against the demo.

Write tests and examples with made-up details only ("1200 Elm Grove Ln", "account 123456-654321",
"Jordan Sample") — never a real owner's or tenant's names, addresses, account numbers or amounts.

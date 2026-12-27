# Working on Sollux with the demo portfolio

For anyone helping build Sollux. You work against **invented data**, never a real account: the demo
portfolio (`backend/src/demo/portfolio.ts`) is a made-up landlord's whole operation, with different
people, addresses, account numbers, amounts and history from any real one. Every PDF it makes is
stamped "SAMPLE". On top of the everyday history it stages **every situation Sollux has been built to
handle** (`backend/src/demo/scenarios.ts`, listed below and in the app under Settings → Account →
Demo data), each on the page where you would meet it.

What it holds (dated back from the day you run it, so the newest bills are this month's):

| Area | In the demo |
| --- | --- |
| Properties | 10 — a fourplex, a storefront with apartments, the owner's home, a duplex + ADU, single-family houses in Imperial County and Florida, a vacant house, a lot, one sold |
| Rent | 16 units, 17 leases, 27 tenants; two years of rent — on time, late with late fees, paid in two parts, Section 8 with the tenant's share, cash and checks, one tenant falling behind (arrears, 3-day notice, eviction case); a pending lease, an ended one, a scheduled increase, a commercial tenant with NNN utility charges |
| Bills | 38 accounts (SDG&E, SoCalGas, IID, FPL, City of Oceanside, Vista Irrigation, City of Imperial / El Centro / Brawley, WM, Republic, Cox, AT&T, T-Mobile, an HOA, a solar loan, insurance); ~710 bills and ~670 payments over two years, with late fees, a payment arrangement, a part payment, two bills unpaid with a shut-off notice, net-metering true-up, bimonthly and quarterly billing, personal bills, an escrowed policy, a premium-financed policy |
| Loans | 10 — mortgages (one escrowing tax and insurance), commercial, DSCR, HELOC, seller note paid by check, a solar loan billed through its account, a relative's auto loan; every payment split into principal, interest and escrow; one returned payment |
| Money | 4 bank accounts with balances, bank lines matched and unmatched, money in flight, cash / checks / Venmo wallets, 3 credit cards with a year of statements and transactions, ~150 expenses, other income, utility reimbursement invoices |
| Everything else | insurance policies and claims, three years of property tax (one parcel in default), improvements, code compliance, repairs with messages, legal matters, a build project abroad, tax forms and estimated payments, insights, AI usage, two household members |

## The shared dev login (the team)

Everyone works in one hosted account filled with the demo — a separate Sollux login, never the
owner's:

1. Create the login (sign up on the deployed Sollux with a dedicated email, e.g. a team inbox).
2. On the server (Render → the API service → Environment), set `DEMO_LOGINS` to that email
   (comma-separate several). Only a login listed there can load the demo, and never an admin's.
3. Sign in with it → Settings → Account → **Demo data** → *Load the demo portfolio*. A minute or two
   later the account holds the whole demo and an active Portfolio plan (no trial to run out).
4. Share the login with the team. A banner on every page says it is the demo account.
5. *Start the demo over* (same card) replaces everything with a fresh copy, dated from that day —
   use it when the data has been worked over, or after new scenarios ship.

A demo account (`users.isDemo`) is never fetched from a provider's or county's website (its accounts
are made up), the nightly AI passes and the daily auditor skip it, and nothing in it is anyone's.
`scripts/seed-demo-account.ts` does the same from a terminal with the database URL.

## On your own computer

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

## From a terminal (a hosted copy)

```bash
cd backend
DATABASE_URL=<that deployment's database> DEMO_EMAIL=helper@example.com \
  npx tsx scripts/seed-demo-account.ts --confirm helper@example.com
```

The person signs in once first. Like the in-app loader, it only fills an account that is empty or
already the demo (re-running it starts the demo over), never an admin, and sets an active Portfolio
plan. Sample PDFs upload only when `AWS_S3_BUCKET` and `AWS_*` are set for that deployment.

## Every situation in the demo

When you fix something or build something new, add the situation it handles to
`backend/src/demo/scenarios.ts` (with where to see it), so the next person finds it in the demo.

1. **A city portal that shows each bill as a page, never a PDF** — Each bill is the page Sollux saved (marked "Saved from the provider’s website"), the newest one saved the day it was billed. The bill before it is still unpaid: it stays Overdue — a newer page does not prove it paid — and Owed now counts both.  
   *Where:* Palo Verde Triplex → City of El Centro (website login: customer ID and account number on a Tyler self-service page)
2. **A city adds 10% to an unpaid balance without listing a late fee** — Two bills left unpaid; each next bill carried the balance in 10% bigger. Sollux finds the difference and puts it on the bill paid late as a late fee ("Late fee (added to the next bill)"). A shut-off notice is open.  
   *Where:* Sandpiper House → City of Imperial; Bills → Fees; Overview → Needs attention
3. **A payment logged in Sollux that the city had not received by its next bill** — Last month’s bill has a payment logged three days before the new bill went out, but the city’s bill printed "Payment received $0.00" and carried the balance in with 10% added. The past due stays on the new bill — it is not dropped as "counted twice" because of the payment on file — its own charge is what its box prints, and last month’s bill shows the 10% as a late fee. Check with the city whether the payment posted.  
   *Where:* Sandpiper House → City of Imperial (Irrigation meter)
4. **A water district’s late notice was filed as a bill** — The late notice (the last bill’s balance plus a $20 late payment penalty, due by a shut-off date) is a notice, not a month of its own: the account shows a shut-off countdown and "Service shut off … unless paid" instead of "Pay by … to avoid a penalty", no fake bill compared with the last one, and the overdue bill it is about. Its balance is the newest bill’s checkpoint: the $49 door-hanger fee and the $20 penalty charged since show on that bill ("+ $69.00 late fee") and in what is owed, as the district’s own balance does.  
   *Where:* Quail Run Duplex + ADU → Vista Irrigation District; Overview → urgent notices
5. **A utility bill fell between two tenant invoices** — The last utility invoice was made before one of its bills was in Sollux, and the next one starts after that bill’s period ended. A new invoice picks it up, marked "not on the last invoice"; struck out, it is offered once more and then left alone.  
   *Where:* Seaview Fourplex → Tenants → unit D → Utility reimbursement → Preview this month
6. **An HOA statement is a running ledger that reprints older payments** — Only the ledger’s credits dated after the bill before count as payments since; a quarter paid late brought a $25 late charge into the next statement’s balance.  
   *Where:* Heron Cove Bungalow → Keystone HOA
7. **A credit union’s loan statement prints everything on one run-together row** — Each statement is read as a loan statement: the bill is the regular payment, and the loan on file takes the ending balance, rate, payment and due day; the loan page lists each payment split into principal and interest.  
   *Where:* Home → Coastline Credit Union (and the loan it made under Money → Loans)
8. **Premium financing showed as a loan and as bills — counted twice** — The finance company’s loan lives on its account: off the Loans tab and the Bills page’s loan rows, counted once in costs. A copy entered by hand ("Financing" vs "Finance") was set aside with a note.  
   *Where:* Seaview Fourplex → Harbor Premium Finance; Money → Loans (inactive copy)
9. **An insurer’s installment bills read one at a time didn’t add up** — Bills on file carry an overdue installment counted as a bill’s own charge, a fee read as a payment arrangement and a second copy of one bill; payments were logged on other dates, once at the invoice’s figure and once twice. More… → Line up with Granite Shield’s records, with the insurer’s two pages (Documents), makes each installment one bill, puts each fee on the bill it was paid with, and corrects the payments (an extra $15 kept as a processing fee).  
   *Where:* Sandpiper House → Granite Shield Insurance → More… → Line up with the insurer’s records
10. **An insurer with no statement login — only a make-a-payment page** — The account’s website is the FAIR Plan’s make-payment page; Portal login asks for the mailing ZIP, and the policy number is typed with its space ("CFP 0012345"). Sollux saves the amount-due page as the bill and never pays.  
   *Where:* Mesquite Cottage → California FAIR Plan → Portal login
11. **A part payment on a new policy read as Paid** — The statement printed "payments received $2,400.00" and the same $2,400.00 is logged against it; it is counted once, so the bill reads Overdue with $1,580.40 owed, and Owed now takes the part payment off.  
   *Where:* Quail Run Duplex + ADU → Summit Surplus Lines
12. **A bill known only from an email that gives one total** — The email’s total included last month’s unpaid bill; Sollux carries the bill before’s total and makes only the rest this bill’s charge, so nothing is counted twice.  
   *Where:* Heron Cove Bungalow → Brevard County Water
13. **A bill whose charge plus carried balance isn’t its printed total** — The bill printed a total $48.35 above its charge with no carried balance read; Sollux cannot tell which figure is wrong, so it waits in Needs you → Bills that don’t add up.  
   *Where:* Overview → Needs you; Calle Ventana Storefront → Waste Management
14. **Bills an email run couldn’t place, and a bill whose PDF disagrees with figures typed by hand** — Two bills wait for an account (one unknown address, one of two SDG&E accounts); the Vista Irrigation bill typed by hand and its PDF disagree by $9.00 — choose which is right.  
   *Where:* Overview → Needs you; Add → Bills by email → Review
15. **A website rejected the saved password; another turns automated sign-in away** — SDG&E (Seaview) needs its password fixed — listed in Needs you and Settings → Setup; Cox Business is a site that blocks robots, listed but not counted, with the connector as the way round; a run the owner cancelled on FPL left that account as it was. Each account’s fetch history is on its page.  
   *Where:* Overview → Needs you; Seaview Fourplex → SDG&E; Settings → Setup
16. **Loan payments seen in an email or the bank that Sollux couldn’t be sure of** — A Zelle to the seller-note holder for $2.08 more than the payment, and a bank debit to Valley Mortgage a few cents off, wait in Payments to check; earlier seller-note payments were logged from the Zelle emails by their memo; Sunshine Coast’s receipt email logged its payment, and next month’s scheduled payment is pending on the account; this month’s seller-note check is in the mail.  
   *Where:* Money → Loans → Payments to check; Settings → Banking (pending); Overview → Needs you
17. **Records that start partway make paid months look unpaid** — Valley Mortgage has payments logged only for the last seven months and Palo Verde unit 3’s rent only for six (and every lease before the two years of history): Mark mortgages paid to date and Mark rent paid to date fill them in, undone in one stroke. Republic Services’ bills before nine months ago have no payments on file and still read paid, because the bills after them carry nothing in.  
   *Where:* Money → Loans → Mark mortgages paid to date; Rent → Mark rent paid to date; Quail Run → Republic Services
18. **A bank deposit of several checks matches no one’s rent** — The feed shows one $3,120.00 DEPOSIT; this month’s rent from the Sandpiper and Palo Verde unit 3 tenants isn’t logged. Read a bank deposit… with the deposit details (Documents) splits it into the two checks, rent first and the rest utilities.  
   *Where:* Money → Income → Incoming payments → Read a bank deposit…; Documents
19. **Money the bank hasn’t moved yet** — A rent check deposited two days ago (in, not credited), the seller-note check and the scheduled mortgage payment (out), a check that cleared last week, and one the owner put back as still pending; each account’s balance after they clear.  
   *Where:* Settings → Banking; Ask Sollux → pay plan
20. **Cash, checks on hand and app balances were invisible** — A Venmo cash-out seen in both the bank feed and Venmo’s email is one move (never read as rent); an ATM withdrawal went into Cash; cash and check rent shows in the wallets until deposited; an old typed-in cash balance is shown but not counted.  
   *Where:* Money → Cash, checks & apps; Settings → Banking; Overview → Cash position
21. **A tenant pays the water and trash back with the rent** — One Zelle covers the rent and the utility invoice: the month’s rent first, the rest to the invoice; a payment logged as rent was moved to utilities.  
   *Where:* Seaview Fourplex → unit D; Rent → Tenants
22. **Tenants paying in the portal** — This month’s rent from Seaview unit A is a bank debit still clearing (pending), an earlier month was by card with the fee on the tenant.  
   *Where:* Rent → This month; Seaview Fourplex → unit A
23. **Payments that aren’t one payment for one bill** — SDG&E at Seaview: one payment split across two bills. SoCalGas: a payment arrangement with an extra installment toward it. Cox Business: an autopay that failed and was paid again. AT&T at home: autopay scheduled. City of Brawley: paid by card with a convenience fee each time, and a late fee logged on its own.  
   *Where:* The accounts named; Log payment on any of them
24. **Money leaking out in small ways** — Late fees (SDG&E Suite 100, City of Brawley), card convenience fees (City of Brawley), a bill up a third on last year (SDG&E Suite 100), the home insurance premium up, internet left on at the vacant Mesquite Cottage, two internet accounts at home, and high-rate loans (DSCR, HELOC) — each with a yearly figure and one action; Look into it researches offers.  
   *Where:* Insights → Where you can save
25. **A parent’s and a brother’s money tracked alongside the owner’s** — Personal shows Everyone, Me, Rosa and Daniel: Rosa’s card, phone bill and expenses (she has her own family login), Daniel’s car loan; the owner’s and Rosa’s own checking accounts; the owner’s personal bills sit with the home but stay out of the property’s costs.  
   *Where:* Personal; Bills → Personal
26. **A card whose newest statement is two months old** — Daniel’s Everyday Visa is past its due date but nothing newer is on file, so Personal lists it under May already be paid, not Late; with no limit entered it is left out of how much of the limits is used, and Worth doing offers to fill it in.  
   *Where:* Personal → Overview
27. **A property manager’s statement mixes rent, fees and repairs** — Sunrise’s statements for Heron Cove: last month’s applied (its rent already on record is flagged, not doubled), this month’s waiting for review with a repair to record.  
   *Where:* Money → Income → Manager statements
28. **Card statements, card fees, and a card entered twice** — Business Cash Visa’s statements come from the issuer’s website (login saved, fetched after each closing date); the store card paid at the minimum shows interest and a late fee, and its newest statement a payment missed on the one before (Late, though its own due date is ahead); the same Visa was added twice — Worth doing offers to merge.  
   *Where:* Personal → Overview, Pay down debt
29. **The same bill on file twice (the portal’s PDF and the email)** — Waste Management at Seaview has this month’s bill twice; Bills → Duplicates finds it.  
   *Where:* Bills → Duplicates; Seaview Fourplex → Waste Management
30. **Did every bill come in this month?** — Statements by month lists each account’s bill and how it came (portal, email, upload, saved page); IID at Sandpiper House is expected and not here yet, with when it is due and why; Fetch now / Fetch the missing.  
   *Where:* Settings → AI usage → Statements by month
31. **County tax sites block automated browsers** — The connector (your own Chrome) is offline since two days ago; Seaview’s lookup read three years, Mesquite Cottage’s found a defaulted year with the amount to redeem, Heron Cove’s failed with why, and the lot has no parcel number — pick from the parcels found.  
   *Where:* Taxes; Settings → AI usage → Connector
32. **Loans that aren’t one fixed payment** — The HELOC floats on prime (rate history kept), the storefront loan has two parts, the seller note’s balloon was extended a year, one Heron Cove payment came back (NSF) and was sent again.  
   *Where:* Money → Loans
33. **Stored figures that drifted from what the PDF says** — Check against PDFs found the newest City of Oceanside bill’s charge $12.40 short and its due date two days early — Fix re-reads that one bill.  
   *Where:* Bills → Check against PDFs…
34. **Everyday situations across the portfolio** — Net-metering true-up (home SDG&E), escrowed home insurance and Seaview property tax, a premium-financed policy, a payment arrangement, a tenant falling behind with a 3-day notice and an eviction case, Section 8, a commercial NNN tenant, a pending lease, a vacant house in turnover, a property-tax default, insurance claims, code citations, repairs with messages, a project abroad, tax forms.  
   *Where:* Throughout

## What not to hand over

The production `DATABASE_URL`, Render, Neon, Vercel, the AWS bucket and keys, Clerk's production keys,
Plaid, Stripe, Gmail/Google OAuth secrets, `ENCRYPTION_KEY`, `AUDIT_TOKEN`, the Anthropic key the app
uses, and the owner's sign-in. None of them is needed to build features against the demo.

Write tests and examples with made-up details only ("1200 Elm Grove Ln", "account 123456-654321",
"Jordan Sample") — never a real owner's or tenant's names, addresses, account numbers or amounts.

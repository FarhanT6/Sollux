# Local dev stack and phone screen tests

Run the whole app on your machine with the demo portfolio (invented data — see
[DEMO.md](DEMO.md)), signed in without Clerk and with no AWS bucket, and
screenshot every screen at iPhone size.

## 1. Database and sample data
```bash
# any local Postgres works; e.g. Postgres.app or `brew services start postgresql`
export DATABASE_URL=postgresql://localhost:5432/sollux_dev
export DIRECT_DATABASE_URL=$DATABASE_URL
cd backend
npx prisma db push          # create the tables
npm run seed:dev            # wipes and fills the demo: 10 properties, 38 accounts, 2 years of history and every staged situation
```
`seed:dev` refuses any DATABASE_URL that is not on localhost.

## 2. API without Clerk
```bash
cd backend
# one key for this machine, kept: data encrypted under one key cannot be read
# under another, so a fresh key each run breaks the vault and saved logins
[ -f .dev-encryption-key ] || openssl rand -hex 32 > .dev-encryption-key
ENCRYPTION_KEY=$(cat .dev-encryption-key) PORT=3001 npm run dev:local
```
`scripts/dev/devAuth.cjs` swaps `@clerk/express` for a stub, so every request
is the seeded owner (`owner@example.com`), and the AWS S3 client for
`scripts/dev/s3Stub.cjs`, so files are kept in `backend/.dev-files` and open
through signed links on `127.0.0.1:3901`. It refuses to load when
`NODE_ENV=production` or on Render, and nothing in `src/` imports it.
Redis connection warnings are expected (the queues are not used here).

## 3. Phone screenshots
```bash
cd frontend
npm run screens                       # all tab screens → frontend/.screens/
npm run screens -- out /dashboard     # a folder and some routes
SCHEME=light npm run screens          # light mode
```
Starts Vite with `--mode mock` (`src/dev/clerkMock.tsx` stands in for
Clerk; refused for builds), opens each route as an iPhone 15 (393×852, 3x,
touch) and saves a PNG. It uses the API on :3001 when it is up, else the
sample answers in `scripts/mock-api.mjs`. A page error, console error, failed
request or sideways scrolling page fails the run.

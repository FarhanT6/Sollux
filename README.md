# Sollux · Property operations and reconciliation

Two providers billed the same property for trash collection for nearly two years. Each bill looked reasonable on its own. Comparing the services by property helped us recover **nearly $2,000**.

I built Sollux to bring utility statements, bank activity and rent balances into one place. The project grew from a family portfolio into paid trials with other property managers.

**TypeScript · React · Node.js · PostgreSQL · Prisma · Redis · BullMQ · Playwright**

## Two engineering decisions

**Record the workflow once.** Every utility portal has its own path to a statement. A recorder captures the steps a user takes to find a bill so a background worker can repeat the process.

**Leave ambiguity visible.** A deposit can cover several rent payments. The matcher works in integer cents and checks for a unique combination before assigning payments. If more than one combination fits, a manager reviews the deposit.

For example, a $2,050 deposit could cover $950 plus $1,100. If another tenant owes exactly $2,050, the total alone cannot determine who paid.

## Code tour

| Area | Start here |
| --- | --- |
| Data model | [Properties, accounts, statements and rent](backend/prisma/schema.prisma) |
| Background jobs | [Worker entry point](backend/src/workers/index.ts) |
| API | [Statement retrieval](backend/src/routes/statements.ts) · [Rent payments](backend/src/routes/rentPayments.ts) · [Reconciliation](backend/src/routes/reconciliation.ts) |
| Developer commands | [Frontend](frontend/package.json) · [Backend](backend/package.json) |

## Local setup

Use a development database, Redis instance and test accounts. Copy the sample configurations into the corresponding directories on a fresh checkout, then fill in local settings before starting the services.

```sh
(cd frontend && npm install && cp .env.example .env)
(cd backend && npm install && cp .env.example .env)
```

After configuring the database, run the following from the repository root.

```sh
(cd backend && npm run prisma:generate && npm run prisma:migrate)
(cd backend && npm test)
```

Start each process in a separate terminal.

```sh
(cd backend && npm run dev)
(cd frontend && npm run dev)
(cd backend && npm run workers)
```

<details>
<summary>Integration notes</summary>

### Credential encryption
All utility credentials are encrypted with AES-256-GCM before database storage.
Key lives in `ENCRYPTION_KEY` env var (32-byte hex). See `backend/src/crypto/encrypt.ts`.

### Scraper pattern
Each utility provider has a scraper in `backend/src/scrapers/providers/`.
All scrapers implement the `ScraperProvider` interface from `backend/src/scrapers/base.ts`.
Scrapers are invoked by the BullMQ worker in `backend/src/workers/scrapeWorker.ts`.

### AI insights
The insight engine runs nightly via BullMQ. See `backend/src/ai/insightEngine.ts`.
It uses the Claude API to generate natural-language recommendations from scraped data.

### Gmail parsing
Gmail OAuth flow is in `backend/src/parsers/gmailParser.ts`.
After connecting, it runs every 6 hours to pull new utility emails and extract statement data.

</details>

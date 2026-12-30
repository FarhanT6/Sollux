# Sollux runtime audit and first 30 days

Baseline `5c341444257e214bf93d2d32c15e53be66e25a05`. This is a source review. No production metrics were sampled or jobs changed.

## Scope and evidence

Followed relative imports from the API, worker, and web entry points, including lazy pages. Parsed 622 distinct TypeScript and TSX files plus the forked local OCR entry point. The backend routes directory contained 80 reachable files with 591 router method calls by text count. Prisma defined 105 models and 117 explicit indexes. Reviewed the deployment blueprint, build scripts, both package manifests and locks, and the build agent and auditor workflows. Reviewed shutdown, archive claims, Drive imports, error handling, auth context and monthly payment reads in detail.

This inventory can miss unreferenced code, computed imports, other clients, scripts and deployment overrides. Parsing does not check types, authorization or runtime behavior. The connector supplied a source graph rather than a complete Git checkout. Dependency advisories, real permissions, restore readiness and capacity remain unverified.

## Findings and decisions

| Priority | Evidence | Work and acceptance test |
| --- | --- | --- |
| P0 | Both Render builds invoke the backend build, which runs migrate-deploy. The build transpiles modules individually. | Keep this branch off production during migration. Separate the release migration step with one release owner and a tested restore before changing deployment. Require an independent type check. |
| P0 | API startup owns Drive and Gmail consumers and an archive loop. The separate worker can also extract archives. The old API exit timer allowed 1.5 seconds. | This change closes intake, waits for requests and consumers, and keeps a 25 second API cutoff. The combined worker process retains its own deadline. Rehearse both configurations with a long job. |
| P0 | Archive tasks have conditional claims, a 15 minute lease and a stored-document retry path. The older Drive job enumerates a folder in memory and records progress after each file. | Preserve claim logic. Test interruption before and after storage. Verify one original per source, matching bytes, no lost review entries, and recovery after claim expiry. A counter alone does not prove a safe resume. |
| P0 | Redis transport, shared API errors and background logs handle sensitive data. | Verify the TLS chain in staging. Check error IDs against logs. Review route-specific replies, persisted job errors and other loggers separately. The shared handler still permits intentional client validation messages. |
| P1 | Auth middleware distinguishes the signed-in actor and effective owner. Household reads add member filters. | Test owner, shared reader, revoked member and unrelated owner on list, detail, export and write paths using synthetic records. Require zero unexpected reads or writes before onboarding another organization. |
| P1 | The monthly cards route repeatedly scanned notices and receipts. | This change builds per-request indexes, keeps suffix checks and preserves ambiguous receipts. A synthetic 500-card, 10,000-receipt test reads 10,000 card IDs versus 5 million in the old nested filter. This measures lookup work only. Per-card comparison and database time remain separate costs. |
| P1 | The API accepts large JSON uploads, up to 120 MB on a specialized path. OCR also consumes memory outside the JS heap. | Measure process and child peak RSS with concurrent uploads. Stage streaming and bounded batches. Keep existing client limits until clients can migrate. |
| P2 | Eight files in each reachable source tree exceeded 1,000 lines. PDF import and the property hub exceeded 4,000 each. Web routes already use lazy loading. | Extract parser rules and property data access behind fixture tests. Profile requests and page render time before changing bundles. |
| P2 | Lockfiles contain 7 backend and 10 frontend entries marked deprecated. | Trace direct parents and check current advisories in CI. Deprecation alone does not establish security impact. Roll upgrades separately from migration work. |

## Execution plan

1. **Days 1–7.** Land offline tests on a review branch. Record baseline p50/p95 by route template, 5xx rate, event-loop lag, RSS per process, pool waits, oldest queued job, claims by state, retry counts, verified originals per hour and outstanding review count. Use aggregate metrics without document names or user identifiers. Confirm current service settings before selecting a release window.
2. **Days 8–14.** Use disposable Postgres, Redis and object storage. Exercise duplicate delivery, interrupted OCR, pool exhaustion, unavailable queues, repeated imports, owner separation and revocation. Restore an isolated backup and reconcile counts and sample checksums. Capture recovery time and recovery point.
3. **Days 15–21.** Replay a representative synthetic portfolio at baseline and double concurrency. Compare API p95, queue age and RSS. Inspect query plans for slow lists. Use cursor paging or indexes only where measurements support them. Trial a separate import consumer with a single owner for each queue and verified heartbeat before transferring work.
4. **Days 22–30.** Rehearse release and rollback. Require zero unexplained missing or duplicate originals, zero scope violations, no sustained queue growth at baseline load and no more than 10% p95 regression at equal load. These are proposed release criteria. Choose hosting capacity from observed headroom.

## Verification and release

From the repository root on Node 22.18 or newer, run the independent checks with no service credentials.

```sh
node --test backend/scripts/runtimeSafety.test.mjs backend/scripts/cardReconcile.test.mjs backend/scripts/import-drive.test.cjs frontend/scripts/monthlyPayments.test.mjs
```

The first pass ran 24 checks above plus 261 tests from 47 dependency-free unit files transpiled in an isolated workspace. Run the complete backend unit and integration suites and both projects' type checks in a clean environment with dependencies and generated Prisma client before release. Use an isolated database for integration tests. Do not use the backend build as a validation command against live data.

Before rollout, confirm Redis trust with the target provider. For a private root, provision REDIS_CA_PEM in both services before starting them. Test invalid trust failure and verified connection success. Validate X-Error-Id on a controlled staging error. Send SIGTERM during idle, short and over-deadline staging jobs. Inspect the durable queue after restart. Shutdown is bounded and long work can still be interrupted.

Wait for a safe migration checkpoint with no active writes before a production restart. Record queue counts, artifact counts and current release IDs. Stop rollout on unexpected TLS failures, repeated claims, missing originals or latency regression. Restore the last known working service release after checking database compatibility. Preserve storage, leases and queued jobs. Reconcile outstanding claims before retrying work. This patch changes no schema, queue names, job payloads or worker placement.

## Release rehearsal

The follow-up review covered the compiled server, the web type check and hook lint, household and archive scope, deployment ordering, and restarts with synthetic workloads.

- A local PostgreSQL 16 and Redis 6.2 environment used test authentication and local object storage. A stopped database copy restored into another directory retained 4,500 archive tasks, 120 cards and 120 payments. This validates the fixture restore only. A provider backup restore remains a separate operations exercise.
- Two archive loops competed for an expired claim while a second claim was still valid. The active claim stayed unchanged, the expired task recovered, and the two-page report included one OCR page. The stored PDF bytes were identical and only one document existed.
- With a short active task, both the normal API and combined worker configuration exited cleanly after waiting. A 32-second synthetic job hit the API cutoff at roughly 25 seconds and exited with a failure signal. Schedule releases between jobs.
- The Redis certificate check passed with a trusted local root and refused both an untrusted root and a mismatched host. It sent no application data. The Render build now compiles first and verifies the configured TLS endpoint before the migration command. Plain Redis URLs skip this check.
- The administrator speed check reports the latest 512 completed or interrupted requests within 15 minutes on the responding API instance. Median and p95 use completed requests only. The memory value covers the API process, excluding its OCR child. The sample clears on restart.

### Performance comparison

An initial sequential comparison overlapped other test workloads and showed higher tail latency. To control for machine load, the paired runs below used two warmed local API processes against the same restored data, alternating request order and then reversing startup order. Each build handled 120 measured requests per row, split between monthly cards and archive summaries. All returned the expected record counts.

| Run | Concurrent requests | Baseline p95 | Candidate p95 |
| --- | ---: | ---: | ---: |
| A | 1 | 44.5 ms | 40.9 ms |
| A | 2 | 61.2 ms | 54.6 ms |
| B | 1 | 30.3 ms | 26.5 ms |
| B | 2 | 49.2 ms | 37.0 ms |

These are local comparisons. Production capacity, the effects of multiple simultaneous organizations and restart behavior during a provider incident remain unmeasured. Use the in-app sample alongside hosting metrics and queue age for decisions about scaling.

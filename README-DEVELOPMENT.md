# Development

English | [简体中文](README-DEVELOPMENT.zh-CN.md)

LLMOJ is based on [LibreOJ](https://github.com/libreoj/libreoj) and released under the MIT license; keep the notices of every component. For what LLMOJ does and how to install it, see the [README](README.en.md) and the [wiki](wiki/Home.en.md).

## Toolchain

- Node.js 24.21 (`.node-version`; installations use exactly 24.21.0) and pnpm 11.13.1 (`packageManager` in `package.json`). The other pinned versions, what isn't upgraded yet, and how to check the dependencies for advisories are in [Dependencies](wiki/Dependencies.md).
- For the judge's native code: Linux on amd64 or arm64, CMake, a C++ compiler and libfmt. C and C++ submissions build for the judge machine's architecture (`apps/judge/src/architecture.ts`); arm64 has no 32-bit toolchain.
- To actually run programs in the sandbox: namespaces and cgroup v2.

## Building

```bash
pnpm install --frozen-lockfile
pnpm build:artifacts            # shared protocol and bootstrap packages
pnpm --filter simple-sandbox build
pnpm build:native               # the sandbox and judge's native add-ons
pnpm build
pnpm check-types
```

testlib is included in source archives. Run `git submodule update --init --recursive` only if `apps/judge/vendor/testlib/testlib.h` is missing.

`pnpm check` runs what CI's first step runs: the build, type checks, lint and formatting checks.

### The frontend's API client

`packages/frontend/src/api-generated` is generated from the backend's controllers and DTOs, and `packages/frontend/test/api-contract.test.cjs` fails when it's out of date. After changing a controller or a DTO, build the backend and regenerate the client. No running server is needed:

```bash
pnpm --filter @libreoj/backend build
node packages/frontend/scripts/generate-api.js --from-backend-build
```

## Layout and configuration

| Directory | Contents |
| --- | --- |
| `apps/backend` | NestJS backend |
| `apps/judge` | Judge |
| `packages/frontend` | React frontend |
| `packages/judge-protocol` | Messages shared by the backend and the judge |
| `packages/simple-sandbox` | Native sandbox |
| `deploy` | Installer, upgrader and maintenance scripts, and their tests |
| `wiki` | Documentation, published to the GitHub wiki (see [Publishing](wiki/Publishing.md)) |

`config/*.example` are templates. Real configuration, passwords, data, dependencies, the sandbox image and build output never go into the repository; the installer creates them. Services keep their `libreoj-*` names and the `HYHOJ_*` variables keep their names for compatibility. The site's display name comes from `--site-name` (`OJ_SITE_NAME`).

The judge's sandbox image is built with Docker, and submissions run in the native `simple-sandbox`. The English and Chinese installers share the same code and differ only in their messages; a test checks that their download scripts stay identical apart from that. See [Docker sources](wiki/Docker-Sources.md).

## Redis locks

`LockService` (`apps/backend/src/redis/lock.service.ts`) and `LockLease` (`apps/backend/src/redis/lock-lease.ts`) wrap both exclusive locks and reader/writer locks in owned leases:

- **Lease window:** each acquisition is a 5-second lease, renewed every 2.5 seconds; the backend treats it as held only until 100 ms before expiry, counted from when the last successful lock or renewal request was sent. Lock commands use a dedicated Redis connection with a 2.5-second timeout and no offline queue or replay.
- **Loss and write fencing:** when a renewal fails, is refused, the lock connection closes, or the lease's validity window runs out (or the backend shuts down), the lease is lost: renewal stops, the lease's `AbortSignal` fires, and the operation ends with `LockLeaseLostError` (HTTP 500 `LOCK_LEASE_LOST`). A callback that keeps running can't write:
  - `LockLeaseSubscriber` (`apps/backend/src/redis/lock-lease.subscriber.ts`) checks the local deadline before queries (still allowing `ROLLBACK` and TypeORM savepoint rollbacks) and verifies Redis ownership before transaction commits and autocommit non-`SELECT` statements;
  - Redis writes through `writeWithLockLeases` (`apps/backend/src/redis/lease-redis-command.ts`, also used by `RedisService.cacheDelete`) check every enclosing lease atomically in Lua;
  - lock-protected object-storage writes in `FileService` recheck Redis ownership and the local deadline before dispatching to MinIO.
  Callbacks receive the lease (`lease.signal`, `lease.assertHeld()`); nested locks inherit their enclosing leases.
- **Rules for new code:** keep a lock-protected mutation's SQL and its commit in one transaction (an autocommit statement waiting on a row lock could otherwise finish after the loss); make Redis and object-storage writes under a lock through the checked helpers (`writeWithLockLeases`, `RedisService.cacheDelete`, `FileService`); after a lost lease, re-read state before retrying, because a step dispatched while the lease was still valid can have completed.
- **Reader/writer locks:** `apps/backend/src/redis/scripts/read-write-lock.lua` (`rwlock-v2:<name>:write-intent`, `rwlock-v2:<name>:write-lock`, `rwlock-v2:<name>:readers`) gives each reader its own token in a Redis sorted set with its expiry time as the score. A reader whose lease expired can't release or renew another reader's lease, a dead reader stops counting once its lease runs out, and a waiting writer still goes before new readers.

## Running it locally

`deploy/dev/stack.mjs` starts a disposable MariaDB, Redis and MinIO for the backend and the frontend's development server, adds sample data if you want, and removes it all again, without root: see [Local development](wiki/Development.md). To attach a disposable judge (requires `sudo`, a dedicated non-login account and a sandbox rootfs), use `deploy/dev/stack.mjs backend` and `deploy/dev/judge.mjs`. [Using the API](wiki/API.md) describes the HTTP API's conventions, and [Capacity](wiki/Capacity.md#repeating-the-measurement) describes the benchmark kits in `deploy/benchmark` (including `deploy/benchmark/ai/` and `deploy/benchmark/judge-load.mjs`).

## Tests

```bash
pnpm test
```

runs the six portable default groups through [deploy/test/run-tests.mjs](deploy/test/run-tests.mjs) — `ai`, `judge`, `backend`, `frontend`, `deploy` and `wiki` — and ends with a summary. Name groups to run only those, for example `pnpm test backend frontend`, or pass `native` (`node deploy/test/run-tests.mjs --ci native`) for the explicit seven-suite native plan described under [Judge and sandbox](#judge-and-sandbox). Build first (`pnpm build`): the schema and API contract suites read the built backend. CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs the six portable groups in **Code** with `--ci` and the `native` plan in **Native** on `amd64` and `arm64`.

Before any suite starts, the runner checks that every test file in the repository belongs to exactly one group or to an exclusion with a written reason ([deploy/test/suite-inventory.mjs](deploy/test/suite-inventory.mjs)): a new test file that isn't registered, or one registered twice, stops the run. Register a new suite in `deploy/test/run-tests.mjs` (a MariaDB suite also needs its database in `deploy/test/setup-community-ci.mjs`). The deployment suites are classified there, each with its reason: portable ones run as a normal user, those that need root run through `sudo` (in CI too), and host acceptance tests that need a real installation or a separately prepared fixture stay out of CI.

Local runs allow `NODE_OPTIONS` test filters (`--test-name-pattern`, `--test-skip-pattern`, `--test-only`) even when a filter selects zero cases. With `--ci`, the runner:
- refuses inherited `--test-name-pattern`, `--test-skip-pattern` and `--test-only` flags (including underscore forms) in `NODE_OPTIONS` during preflight, before service checks, writing an incomplete zero-case report for each requested group;
- stops before suites start if any fixture CI promises is missing (the database variables, `redis-server`, the socket-only MariaDB fixtures `LLMOJ_REGISTRATION_TEST_DATABASE` and `LIBREOJ_ADMIN_TEST_SOCKET`, an executable `LLMOJ_MINIO_BINARY`, or root/`sudo` for `deploy` and `native`);
- fails any of the five promised service suites (`registration-review.mariadb.test.cjs`, `registration-settings.mariadb.test.cjs`, `file-sealing.minio.test.cjs`, `bootstrap-admin.test.mjs` and `verify-backup.test.py`) if a case or Python subtest is skipped, or if zero cases ran;
- requires at least one executed case (`executed > 0`) independently for every requested group after its suites finish, enforced both by the runner and by CI's post-step check.

### Run evidence and supervision

`deploy/test/run-tests.mjs` and [deploy/test/suite-report.mjs](deploy/test/suite-report.mjs) write one JSON file per group (`<group>.json`) under `deploy/verification/test-runs/` (or `LLMOJ_TEST_REPORT_DIR`), atomically after each suite. Each file records `group`, `job` (`GITHUB_JOB` or `local`), `node`, `platform`, `arch`, `sha` (`GITHUB_SHA`, local `HEAD`, or `unknown` when Git metadata is unavailable), `cwd`, the runner's `command`, `plannedSuites`, `complete`, group-level `counts` (`executed`, `passed`, `failed`, `skipped`) and optional Python `subtests` totals, optional `error`, and each suite's `file`, `format`, measured `command` vector, `durationMs`, process `exitStatus`, `outcome` (`passed`, `failed` or `excluded`), case counts, `countsComplete`, optional `subtests`, `error`, and every named skip with its reason in `skips` (Python subtest skips carry `scope: "subtest"`).

- A suite whose process exited with status `0` still records `outcome: "failed"` (and fails the run) when its evidence has a failed case or subtest, or incomplete counts. Conversely, a suite whose failure was fully counted still has `countsComplete: true`, and a group where every planned suite returned complete counts without a setup or runner error has `complete: true`.
- Suites excluded by policy (such as `host-acceptance` under `--ci`) record `outcome: "excluded"`, `command: null` and their written reason.
- Preflight or setup failures before execution write incomplete zero-case reports (`complete: false`). In CI, an `always()` system-Python step fills any group file still missing — even if checkout or Node setup failed — with zero counts, `complete: false`, `command: null` and `blockedBy` (`{ step, outcome }`), while preserving group reports already written on disk.
- GitHub Actions uploads `test-evidence-code` (all six Code group `.json` files), `test-evidence-native-amd64` (`native.json`) and `test-evidence-native-arm64` (`native.json`), pinned to `actions/upload-artifact` v4.6.2.

Human console output keeps each suite's configured reporter while outcomes are collected separately:

- **Node (`node:test`):** a prefix preload ([deploy/test/node-test-preload.cjs](deploy/test/node-test-preload.cjs); `node-test-report.mjs` and `node-test-worker.mjs` remain compatible with earlier recorded commands) writes typed JSONL events synchronously to an absolute private sidecar file (`LLMOJ_NODE_TEST_EVENTS`), scoped to the launched Node process (or `SYSTEMD_EXEC_PID` in `systemd-run`) and its authorized isolated file workers. Top-level `node --test` file placeholders and nested `node:test` runs or child processes cannot supply required case names or inflate counts; cancelled cases count as failures. Completed cases and named skips survive abrupt exit or interruption, with `countsComplete: false`. Because the preload hooks into pinned Node.js 24.21.0 internals, recheck the ownership, isolated-worker and interruption tests in `deploy/test/suite-report.test.mjs` whenever `.node-version` changes.
- **Python (`unittest`):** [deploy/test/unittest-report.py](deploy/test/unittest-report.py) keeps the human log on standard error and emits outer test methods and class/module fixture errors or skips separately from `subTest` counts and subtest skip reasons, ignoring nested `TextTestRunner` runs.
- **Standalone scripts:** the two legacy backend harnesses (`apps/backend/src/access/access-permissions.test.cjs` and `apps/backend/src/contest/contest-scoring.test.cjs`) require their `… assertions passed.` line plus exit status `0` (silent scripts supply no evidence and fail); `deploy/test/upgrade-migration.integration.mjs` reports each of its individual cases (or `SKIP: …`).
- **Linux supervision:** [deploy/test/suite-process.mjs](deploy/test/suite-process.mjs) and [deploy/test/suite-process.py](deploy/test/suite-process.py) run `/usr/bin/python3` (standard library only, as a child subreaper inside the suite's privilege boundary) to kill the suite's process group and reap any detached descendants before private report files are removed. Suite timeouts fail the suite (`ETIMEDOUT`). `SIGINT` and `SIGTERM` clean up the active suite, write the partial group report and stop scheduling further suites. For privileged `sudo` and `systemd-run` suites, the JSON artifact's `command` keeps the actual supervisor invocation too.

### Portable baseline cases

Seven backend and judge suites include 22 portable `defect baseline` regression cases that run in memory or temporary directories without accounts or external services (`node --test --test-isolation=none --test-reporter=tap --test-name-pattern='defect baseline' …`). Originally added as pre-fix baselines, they now assert the corrected behavior alongside passing controls:

- `apps/backend/src/submission/submission-data-version.mariadb.test.cjs` (3 portable cases outside its MariaDB test): a failed version lookup during submission creation aborts with retryable HTTP 503 `DATA_VERSION_UNAVAILABLE` without committing a `null` pin; a dangling explicit version fails closed (`System Error`) instead of silently reading edited problem data; and the valid-pin control dispatches the original pinned version.
- `apps/backend/src/problem-type/judge-info-defaults.test.cjs` (3 cases) and `apps/judge/src/task/submission/testcaseResources.test.cjs` (4 cases): Traditional validation rejects an explicit 80-point subtask or an explicit 80-point `Sum` testcase (`SUM_OF_POINTS_NOT_100`) and scoring refuses misconfigured totals instead of crashing; a 50-point `Sum` subtask earning `0.1` points (`0.2%`) satisfies unrounded positive subtask dependencies (`score > 0`) and evaluates the dependent 50-point subtask (`50.1` total); the explicit 100-point control finishes `Accepted`/100; and converting an unsubmitted problem resets stale incompatible judge settings unless `expectedType` matches (`PROBLEM_TYPE_MISMATCH`).
- `apps/judge/src/checkers/score.test.cjs` (5 cases alongside the `testlib` exit control): `domjudge` exit `42` scores `100` (`Accepted`) and exit `43` scores `0` (`WrongAnswer`), `qduoj` and `hustoj` exit `0` score `100` and exit `1` score `0` (`WrongAnswer`), `testlib` exit `1` scores `0` with its diagnostic, and unexpected checker exits remain `JudgementFailed`.
- `apps/backend/src/hack/hack-reference.test.cjs` (3 cases): creating a practice or contest Hack and copying a submission with **Use as problem STD** read the target submission's pinned data version (file I/O settings and custom checker files) alongside the independent reference and validator.
- `apps/backend/src/judge/judge-gateway-scope.test.cjs` (2 cases): simultaneous `JudgeGateway` task claims on one judge serialize capacity checks, lease claims and active-task registration so live-contest thread reservations and AI slot caps cannot be overrun.
- `apps/backend/src/archive/safe-zip.test.cjs` (2 cases): both the backend and editor auto-matchers sort filenames in deterministic code-point order and reject ambiguous `x.ans`/`x.out` pairs with `AMBIGUOUS_ZIP_PAIR` regardless of enumeration order.

Suites that need something this machine lacks skip those cases, and the summary says what was missing:

- **MariaDB:** the [database tests](#database-tests) below need their variables, and the registration tests and `bootstrap-admin.test.mjs`'s transaction case need a private socket-only MariaDB (`deploy/test/with-service-fixture.py`);
- **redis-server**, for the judge queue and Redis suites (including `apps/backend/src/redis/{read-write-lock,lock-caller-recovery,lock-pause,lock-lease.mariadb}.test.cjs`; `lock-lifecycle.test.cjs` runs without it);
- **root**, for the deployment suites' cases that create accounts, mount file systems or run services. The runner uses passwordless `sudo` when it can, as CI does (set `LLMOJ_TEST_NO_SUDO=1` to stop it even trying), and runs Python with `-B` so that no root-owned cache files appear in the tree;
- **MinIO** (`LLMOJ_MINIO_BINARY`, or an installation's `runtime/minio`), for the upload sealing test and the backup verifier's content check. CI builds it from the same pinned, checksum-verified Go 1.26.8 and MinIO source the installer uses (`deploy/minio-source.sh`, `deploy/test/build-minio.sh`) and caches the executable by commit and recipe;
- **2 GiB in `TMPDIR`**, for the AI suites' ZIP archives. The runner uses `/var/tmp` when the temporary directory is smaller;
- **Chrome or Chromium** (`LLMOJ_TEST_CHROME`, or `google-chrome` or `chromium` on `PATH`), for the service-worker retirement test (`deploy/test/service-worker-retirement.test.mjs`) and the contest drafts browser test (`packages/frontend/test/contest-drafts-browser.test.cjs`). Both run the browser headless and without its sandbox, on local test pages only.

These use temporary directories and simulated services: they don't replace trying an installation or upgrade on a real Ubuntu server.

### Database tests

Tests named `*.mariadb.test.*` (and a few others) use a real MariaDB. Each skips its database cases unless its variable names a private YAML file with a `services.database` section, or for registration a JSON file (`submission/submission-data-version.mariadb.test.cjs` still runs its portable content-addressing and baseline cases without its variable). A skipped test proves nothing.

**Only ever point them at a disposable database**: they create and drop tables, and some require an empty database. Never use a production database, data or sessions. Run suites that share a database one after another.

| Variable | Tests |
| --- | --- |
| `HYHOJ_DISCUSSION_TEST_DB_CONFIG` | `discussion/discussion-{boundaries,visibility,solutions}.mariadb.test.cjs` |
| `HYHOJ_PROBLEM_TEST_DB_CONFIG` | `problem/problem-mutations.mariadb.test.cjs`, `study-list/study-list.mariadb.test.cjs` |
| `HYHOJ_SUBMISSION_TEST_DB_CONFIG` | `submission/submission-delete.mariadb.test.cjs` |
| `HYHOJ_COUNT_TEST_DB_CONFIG` | `group/group-discussion-counts.mariadb.test.cjs` |
| `HYHOJ_COMMUNITY_SCHEMA_TEST_DB_CONFIG` | `deploy/test/community-schema.mariadb.test.mjs` |
| `HYHOJ_AI_TEST_DB_CONFIG` | `ai/ai-*.mariadb.test.cjs` (see the [AI test guide](apps/backend/src/ai/README.md)) |
| `LLMOJ_TEAM_TEST_DB_CONFIG` | `team/team-workflows.mariadb.test.cjs` (empty database) |
| `LLMOJ_TEAM_AUDIT_DB_CONFIG` | `team/team-permission-audit.mariadb.test.cjs` (empty database) |
| `LLMOJ_FAKE_TEST_DB_CONFIG` | `submission/submission-fake.mariadb.test.cjs`, `deploy/fake-migration.test.cjs` |
| `LLMOJ_SELF_EVAL_TEST_DB_CONFIG` | `hack/hack-list.mariadb.test.cjs`, `self-eval/self-eval.mariadb.test.cjs` |
| `LLMOJ_TWO_FACTOR_TEST_DB_CONFIG` | `auth/two-factor/two-factor.mariadb.test.cjs` |
| `LLMOJ_JUDGE_QUEUE_TEST_DB_CONFIG` | `judge/judge-queue.test.cjs` |
| `LLMOJ_DATA_VERSION_TEST_DB_CONFIG` | `submission/submission-data-version.mariadb.test.cjs` |
| `LLMOJ_AI_BUDGET_TEST_DB_CONFIG` | `ai/ai-budget.mariadb.test.cjs` (empty database; also covers `ai_job_event` retention, the 128-batch advisory-locked cap and `IDX_ai_usage_owner_job_created`) |
| `LLMOJ_AI_JOB_ACTION_TEST_DB_CONFIG` | `ai/ai-job-action.mariadb.test.cjs` (durable AI job action reservations; database `llmoj_test_ai_job_action`, empty) |
| `LLMOJ_AI_SCHEDULER_TEST_DB_CONFIG` | `ai/ai-scheduler.mariadb.test.cjs`, `deploy/benchmark/polled-reads.mjs --mariadb` (lightweight AI queue scans; database `llmoj_test_ai_scheduler`, empty) |
| `LLMOJ_AI_MANIFEST_TEST_DB_CONFIG` | `ai/ai-manifest.mariadb.test.cjs` (staged AI test-data manifests and shadow score comparisons; database `llmoj_test_ai_manifest`, empty) |
| `LLMOJ_AI_WORKSPACE_TEST_DB_CONFIG` | `ai/ai-sql.mariadb.test.cjs`, `ai/ai-parallel.mariadb.test.cjs` (empty database; do not run both at the same time on the same database) |
| `LLMOJ_AI_LIFECYCLE_SCHEMA_TEST_DB_CONFIG` | `deploy/test/ai-lifecycle-schema.mariadb.test.mjs` (incremental AI and review-publication schema migration; database `llmoj_test_ai_lifecycle_schema`, empty) |
| `LLMOJ_CONTEST_REJUDGE_TEST_DB_CONFIG` | `contest/contest-rejudge.mariadb.test.cjs` (durable and reviewed candidate contest rejudges; database `llmoj_test_contest_rejudge`, empty; also needs `redis-server`) |
| `LLMOJ_CONTEST_CLARIFICATION_TEST_DB_CONFIG` | `contest/contest-clarification.mariadb.test.cjs` (contest questions, bilingual answers and announcements; database `llmoj_test_contest_clarification`, empty) |
| `LLMOJ_PROBLEM_ARCHIVE_PLAN_TEST_DB_CONFIG` | `problem/problem-archive-plan.mariadb.test.cjs` (stored test-data ZIP check/apply plans; database `llmoj_test_problem_archive_plan`, empty) |
| `LLMOJ_PROBLEM_ARCHIVE_UPLOAD_TEST_DB_CONFIG` | `problem/problem-archive-upload.mariadb.test.cjs` (resumable archive upload state machine; database `llmoj_test_problem_archive_upload`, empty) |
| `LLMOJ_PROBLEM_PACKAGE_TEST_DB_CONFIG` | `problem/problem-package.mariadb.test.cjs` (portable problem package export, inspect and draft import; database `llmoj_test_problem_package`, empty) |
| `LLMOJ_ACCESS_MATRIX_TEST_DB_CONFIG` | `access/permission-matrix.mariadb.test.cjs` (empty database) |
| `LLMOJ_OPERATIONS_TEST_DB_CONFIG` | `metrics/operational-metrics.mariadb.test.cjs`, `contest/contest-score-revision.mariadb.test.cjs`, `ai/ai-execution.mariadb.test.cjs` (drops all its tables) |
| `LLMOJ_JUDGE_INFO_CACHE_TEST_DB_CONFIG` | `problem/problem-judge-info-cache.mariadb.test.cjs` (cached judge settings after a type change; also needs `redis-server`) |
| `LLMOJ_STATISTICS_CACHE_TEST_DB_CONFIG` | `submission/submission-statistics-cache.mariadb.test.cjs` (practice statistics cache against late reads; also needs `redis-server`) |
| `LLMOJ_CONTEST_VIRTUAL_TEST_DB_CONFIG` | `contest/contest-virtual-start.mariadb.test.cjs` (starting virtual runs against concurrent submissions and edits; database `llmoj_test_contest_virtual`, empty) |
| `LLMOJ_DIAGNOSTIC_BUNDLE_TEST_DB_CONFIG` | `site-management/diagnostic-bundle.mariadb.test.cjs` (the diagnostic bundle's stored jobs, queue and judge state; database `llmoj_test_diagnostic_bundle`, empty; also needs `redis-server`) |
| `LLMOJ_LOCK_LEASE_TEST_DB_CONFIG` | `redis/lock-lease.mariadb.test.cjs` (owned lock leases against row locks, pauses and Redis restarts; database `llmoj_test_lock_lease`, empty, JSON config; also needs `redis-server`) |
| `LLMOJ_NARROW_WRITES_TEST_DB_CONFIG` | `user/user-narrow-writes.mariadb.test.cjs`, `submission/submission-visibility.mariadb.test.cjs` (concurrent changes during profile, email and visibility updates; their own random tables) |
| `LLMOJ_SCHEMA_TEST_DB_CONFIG` | `deploy/test/initialize-schema.test.mjs` |
| `LLMOJ_REGISTRATION_TEST_DATABASE` | `auth/registration-review.mariadb.test.cjs`, `site-management/registration-settings.mariadb.test.cjs` |

Paths under `apps/backend/src/` are shortened. `LLMOJ_REGISTRATION_TEST_DATABASE` names a JSON file with `socketPath`, `database`, `username` and optionally `password`; the socket must match `/tmp/llmoj-registration-*/data/mariadb/mysql.sock` or `/var/tmp/llmoj-registration-*/mariadb/mysql.sock`, and the database name must start with `llmoj_registration_test` or `test_registration_v2`.

Some suites also accept an output file for their results (`HYHOJ_DISCUSSION_TEST_EVIDENCE`, `HYHOJ_COUNT_TEST_RESULTS`, `HYHOJ_SUBMISSION_TEST_OUTPUT`, `HYHOJ_PROBLEM_TEST_REPORT`, `LLMOJ_TEAM_TEST_REPORT`, `HYHOJ_AI_TEST_RESULTS`), whose directory must already exist, or a baseline source file to compare against (`HYHOJ_COUNT_TEST_SERVICE_BASELINE`, `HYHOJ_SUBMISSION_TEST_BASELINE`, `HYHOJ_PROBLEM_TEST_BASELINE`). Other test-only variables: `LLMOJ_TEST_REPORT_DIR` (directory for the runner's per-group `<group>.json` files, `deploy/verification/test-runs` by default), `LLMOJ_REQUIRE_NATIVE` (`1` turns missing built-checker, Linux `/proc/self/fd`, `g++` and `libfmt` skips into failures; `run-tests.mjs` sets it for `native`), `TEST_JUDGE_GATEWAY_SOURCE` and `TEST_JUDGE_GATEWAY_RESULTS` (judge gateway test), `HYHOJ_TEST_CHECKER_BINARY` (native checker test: another built `builtin_checker` program), `HYHOJ_TEST_EVIDENCE_DIR` (AI browser test screenshots), `LIBREOJ_ADMIN_TEST_SOCKET` and `LIBREOJ_TEST_NODE` (administrator script tests), `LLMOJ_MARIADB_BINARY` (the `mariadb` client used by the Fake migration test), and `ENTRY_FIXTURE`, `TEST_DOCKER_FAILURE` and `TEST_DOCKER_EXPORT` (installer test fixtures).

In CI, a disposable MariaDB service runs on port 3307 and `deploy/test/setup-community-ci.mjs` creates a separate database and restricted account for each suite, writing their configuration under `RUNNER_TEMP`. It refuses to run outside CI; locally, create your own disposable databases.

The CI **Code** job also runs `backend frontend` and `deploy` under `deploy/test/with-service-fixture.py`, which starts a private socket-only MariaDB for each group (a database-scoped account for `registration`, socket root for `admin`), verifies its server identity and networking, and tears it down afterwards, alongside the pinned MinIO executable built by `deploy/test/build-minio.sh` (which `run-tests.mjs` passes across `sudo` to `verify-backup.test.py`). To run the same locally as an ordinary test account with your disposable `*_TEST_DB_CONFIG` variables set (needs `gnupg`, `mariadb-client`, `mariadb-server`, `nginx`, `python3-cryptography`, `python3-yaml`, `redis-server`, the `libreoj` system user, and passwordless `sudo` for `deploy`):

```bash
pnpm --filter @libreoj/judge-protocol build
pnpm --filter @libreoj/backend build
source deploy/minio-source.sh
export LLMOJ_MINIO_BINARY="${TMPDIR:-/var/tmp}/llmoj-minio-$MINIO_COMMIT/minio"
bash deploy/test/build-minio.sh "$LLMOJ_MINIO_BINARY"

python3 -B deploy/test/with-service-fixture.py registration -- node deploy/test/run-tests.mjs --ci backend frontend
python3 -B deploy/test/with-service-fixture.py admin -- node deploy/test/run-tests.mjs --ci deploy
```

### Upgrade migration and restore rehearsals

Two rehearsals verify database upgrades on a private socket-only MariaDB created by `deploy/test/with-service-fixture.py`:

1. **Audited-tree migration (`--audited migration`).** `deploy/test/upgrade-audited.mjs` checks upgrades from the audited baseline commit (`efd20690c1b68b8207629aca13a087bb8b9b067f`, Git tree `cb8d5281d72d8cbb27813f8eb1d23e42c124e440`: 66 historical tables plus 15 additive tables across 27 allowlisted DDL statements). Run the offline allowlist check anywhere, or the live MariaDB clone-rehearsal, adjacent migration, unknown-column refusal, interrupted autocommit DDL recovery, official result/pin preservation and downgrade-refusal checks with `mariadb-server`:

   ```bash
   node deploy/test/upgrade-audited.mjs --metadata-only
   python3 -B deploy/test/with-service-fixture.py --audited migration
   ```

2. **Pre-registration SQL dump migration (`--baseline DUMP migration`).** `deploy/test/upgrade-migration.integration.mjs` tests the historical registration data migration on a real database (run it by hand: no pre-registration dump is tracked in Git):

   ```bash
   BASELINE=/var/tmp/llmoj-registration-fixture/baseline.sql
   sha256sum "$BASELINE"
   python3 -B deploy/test/with-service-fixture.py --baseline "$BASELINE" migration
   ```

   The wrapper creates a fresh private socket-only MariaDB matching the `llmoj-registration-*` layout, sets `UPGRADE_TEST_MARIADB_SOCKET`, `UPGRADE_TEST_ALLOW_DATABASE_CREATION=1` and `UPGRADE_TEST_BASELINE_SQL`, runs `upgrade-migration.integration.mjs` (16 cases, including file-size normalization), and tears the server down afterwards. Dumps that switch databases or run client commands are refused. It creates and drops databases named `libreoj_upgrade_<16 hex digits>`. Running `upgrade-migration.integration.mjs` directly without its variables prints SKIP.

For a **disposable full-site restore smoke check** on a loopback `hyhoj_test_*` stack (`HYHOJ_TEST_CONFIG`, `HYHOJ_TEST_STATE`, `HYHOJ_TEST_BASE`, `HYHOJ_AI_FIXTURE_USER`), run `node apps/backend/src/ai/ai-integration.test.mjs`, capture preserved state with `node deploy/rehearse-site.mjs [--remote] --before "$OUT/preserved.json"`, restore the disposable database and object storage from a backup, and verify login, TOTP, team file SHA-256, AI configuration usability and post-restore submission judging with `node deploy/rehearse-site.mjs [--remote] --after "$OUT/preserved.json"`. Never run `rehearse-site.mjs` against a real site.

### Judge and sandbox

```bash
pnpm --filter @libreoj/judge test:native
node --test packages/simple-sandbox/test/cgroup-events.test.mjs
```

`test:native` runs `apps/judge/native/builtin_checkers/smoke-test.mjs` (3 built-in checker smoke cases plus 18 `tokens`, `lines` and `floats` comparisons in `tokens.test.mjs`: 21 `node:test` cases). The second checks readable Linux procfs at `/proc/self/fd`, then builds a small C++ program around the sandbox's cgroup event waiter with `g++` and `libfmt` and checks that it closes its descriptors, also when the events file is malformed. In ordinary and **Code** runs, a missing built `builtin_checker` executable (for the two `required native:` probes in `apps/judge/src/checkers/builtin.test.cjs`), missing Linux procfs or unreadable `/proc/self/fd`, or missing `g++` or `libfmt` produces an explained skip; with `LLMOJ_REQUIRE_NATIVE=1`, each of those fails the required native probe instead. The `judge` group of `pnpm test` runs `builtin.test.cjs` and `cgroup-events.test.mjs` alongside `packages/simple-sandbox/test/sandbox-process.test.cjs`, which checks the sandbox's cleanup when its native calls fail.

After building `simple-sandbox` and the native add-ons (`pnpm --filter simple-sandbox build && pnpm build:native`), on a Linux machine with systemd cgroup v2 delegation and root or passwordless `sudo` (and `LLMOJ_TEST_NO_SUDO` unset), run the full native plan, the sandbox demo directly, or the judge self-test against an installation:

```bash
node deploy/test/run-tests.mjs --ci native
sudo systemd-run --wait --pipe --collect --property="Delegate=cpu memory pids" \
  --property=DelegateSubgroup=supervisor --property=OOMPolicy=continue \
  --working-directory="$PWD" "$(command -v node)" packages/simple-sandbox/demo/demo.js
sudo bash /opt/LLMOJ/deploy/sandbox/self-test.sh
sudo bash /opt/LLMOJ/deploy/qualify.sh --prefix /opt/LLMOJ
```

`deploy/qualify.sh` (`node deploy/qualify.mjs --prefix /opt/LLMOJ [--json] [--ci]`) runs the 78-case verdict corpus (`deploy/qualification-corpus.mjs`, `apps/judge/qualify.mjs`: 74 portable expectations across all checker protocols, built-in checkers, scoring types, languages, task types and error limits, plus 4 x86 32-bit `-m32` cases) in an isolated delegated systemd unit (`libreoj-judge-qualification`) without writing to live problems or object storage.

`node deploy/test/run-tests.mjs --ci native` sets `LLMOJ_REQUIRE_NATIVE=1` and runs the explicit seven-suite native plan in [deploy/test/suite-inventory.mjs](deploy/test/suite-inventory.mjs): `packages/simple-sandbox/test/cgroup-events.test.mjs`, `packages/simple-sandbox/test/io-redirection.test.mjs`, `apps/judge/native/builtin_checkers/smoke-test.mjs`, `apps/judge/src/checkers/builtin.test.cjs`, `apps/judge/src/architecture.test.cjs`, and, in delegated `systemd-run` units as root, `packages/simple-sandbox/demo/demo.js` and `apps/judge/test/launcher-server.root.cjs`. It verifies all 43 mandatory case names by passing identity (including the 21 checker smoke comparisons and both `required native:` wrapper probes in `builtin.test.cjs`). Only `optional (prlimit): a check without descriptors rejects and cleans up` in `builtin.test.cjs` may skip in **Native** (when `prlimit` is absent).

In CI, the `native-inputs` job pipes Git's NUL-delimited `git diff --name-status -z --find-renames` change list (comparing before and after on pushes, and the merge base to `HEAD` on pull requests, checking both paths of renames and copies) into [deploy/test/native-inputs.mjs](deploy/test/native-inputs.mjs). Only changes limited to recognized Markdown documentation (`wiki/**.md`, root `README*.md`, `THIRD_PARTY_NOTICES.md`, `deploy/*.md`, `deploy/sandbox/README.md` and `apps/backend/src/ai/README.md`) skip the `Native (amd64)` and `Native (arm64)` matrix; unknown paths, unusable or empty diffs, selector errors and manual `workflow_dispatch` runs select both architectures.

### AI

Default AI tests use simulated models, databases and sandboxes, and need no credentials or sandbox image. The fixture checks compile small programs with the local C++ compiler. Real compilation, resource limits and protocol execution need a disposable backend and judge. See the [AI test guide](apps/backend/src/ai/README.md) and [test data validation](wiki/AI.md#test-data-validation-and-coverage).

### Passkeys

[webauthn-conformance.test.cjs](apps/backend/src/auth/two-factor/webauthn-conformance.test.cjs) runs the site's WebAuthn verifier on the W3C test vectors, on changed copies of them that must be refused, and on a software authenticator's ceremonies ([webauthn-fixtures.cjs](apps/backend/src/auth/two-factor/webauthn-fixtures.cjs)). To weigh another implementation, such as a maintained library, write an adapter for the `WebAuthnVerifier` interface in [webauthn.ts](apps/backend/src/auth/two-factor/webauthn.ts) and run it on the same cases. Replace the verifier only when the answers agree, or each difference is understood: libraries also check attestation, which this site doesn't request, and may accept ceremonies in another site's frame, which this site refuses.

### In a browser

Check pages you change at desktop and mobile widths, in both languages, including empty lists, long content and horizontal scrolling of wide tables. The pages are built for the [supported browsers](wiki/Dependencies.md#supported-browsers).

Every control must also work with the keyboard alone (see [Keyboard and screen readers](wiki/Accessibility.md)):

- **Clickable items:** Semantic UI renders a `Menu.Item`, `Label` or `Icon` that only has an `onClick` as an element that Tab never reaches. Spread `actsAsButton` from `@/utils/keyboard` on it, and give an icon an `aria-label`.
- **Dropdowns built from `Dropdown.Item` children** (instead of `options`) need `keyboardMenu`, so the arrow keys and Enter can choose their items.
- **Messages for screen readers:** `announce()` from `@/utils/announce` reads one out. Toasts already are.

`packages/frontend/test/keyboard-access.test.cjs` fails on clickable elements that have neither. `locale-parity.test.cjs` fails on a message missing from one language, or a translation that drops a placeholder.

## Source archives

```bash
python3 deploy/prepare-github.py --archive release/llmoj-source.tar.gz
```

This only creates a local file from what Git tracks; it never commits, pushes or publishes. See [Publishing](wiki/Publishing.md).

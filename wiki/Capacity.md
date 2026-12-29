# Capacity

[简体中文](Capacity.zh-CN.md) | English | [Wiki home](Home.en.md) | [Operations](Operations-Configuration.md)

This page records how a small site performed under a measured load, to help you size a server. Your numbers depend on your hardware, data and visitors; to watch your own site, see [Metrics](Operations-Configuration.md#metrics).

## What was measured

| | |
| --- | --- |
| Server | Intel Core i7-11370H (4 cores, 8 threads), 3.3 GiB of memory, SSD, Ubuntu 26.04. MariaDB 11.8, Redis and MinIO on the same server; one backend process (`server.clusters: null`, as installed); a judge with 2 slots on one CPU. |
| Data (synthetic) | 2,000 users; 1,500 problems (1,400 public) with statements in two languages and two tags each; 300,000 practice submissions over a year; 30 contests of 6 problems (about 1,000 submissions each when ended, 2,551 in the running one); 3,000 discussions with 5 replies each; 300 study lists of 50 problems and one of 1,000. About 300 MB of data. |
| Visitors | Page views arrive at a fixed rate. Each one sends the API requests that page sends in a browser (recorded with Chromium), with varying problems, submissions, users and discussions. 75% are signed in. The mix: running contest 20%, its standings 10%, a problem 20%, the submission list 12%, a submission 8%, the problem set 8%, the home page 6%, and other contests, discussions, users and study lists. |
| Judging | A C++ submission every 2 seconds throughout, judged for real |
| Rates | 20 page views a second for 2 minutes, which is about a 300-student contest where everyone reloads every 15 seconds; then 40 for 90 seconds and 80 for 60 seconds |
| Revisions | The release measured was `5a1d5cf` (2026-10-18); "before this release" below is its parent, `3f1c52d`. |
| Workload | The scripts used for this measurement weren't kept. The [benchmark kit](https://github.com/houyhlouis/LLMOJ/tree/main/deploy/benchmark) now builds the same data and page mix again; see [Repeating the measurement](#repeating-the-measurement). |

Requests went straight to the backend, so Nginx and TLS aren't included. Rate limiting was off, because all simulated visitors shared one address.

## Results

| Page views a second | Requests a second | Page view p50 / p95 | Request p95 | Wait for a judge p95 | Backend CPU average / peak | MariaDB CPU |
| --- | --- | --- | --- | --- | --- | --- |
| 20 | 29 | 12 / 35 ms | 20 ms | 16 ms | 28% / 63% | 11% |
| 40 | 59 | 11 / 30 ms | 16 ms | 14 ms | 40% / 57% | 19% |
| 80 | 116 | 12 / 37 ms | 22 ms | 19 ms | 71% / 95% | 34% |

No request failed. The backend used about 450 MB of memory, and MariaDB about 200 MB. 100% CPU is one core.

The slowest page is a study list of 1,000 problems (about 100 ms). The proposed goal of a p95 below 300 ms for page reads holds with a wide margin at all three rates. Near 120 requests a second, the backend process uses most of one core, so that's where this server's single process would reach its limit. Running several backend processes (`server.clusters`) wasn't part of this measurement.

### Before this release

The same load against the previous release: at 20 page views a second, pages took 6.2 s at the median and 15.5 s at p95, and submissions waited up to 90 seconds for a judge. The backend process was saturated (152% CPU, counting garbage collection), and at 40 a second it fell minutes behind. Contest pages computed the standings from all of the contest's submissions on every view, the problem set read each problem's tags separately, and a study list read each problem separately (2,118 queries for 1,000 problems). These are now:

| Page | Queries before → now | Time before → now (one at a time) |
| --- | --- | --- |
| Running contest, standings | 13–14 → 12–13, with standings kept until a submission changes | 75–115 ms → 9–20 ms |
| Problem set (50 problems) | 103–109 → 5–11 | 31–49 ms → 11–19 ms |
| Study list of 1,000 problems | 2,118 → 120 | 1,242 ms → 108 ms |
| Discussion | 24–50 → 13–18 | 10–19 ms → 7–12 ms |

An open contest page also requests its detail once when it opens instead of twice, and stops refreshing while its browser tab is hidden.

## Cached results

Some results are kept between requests:

| What | Kept for at most | Computed again |
| --- | --- | --- |
| A problem's judge settings as judges receive them (with the test cases found in its data), in Redis | 5 minutes | when its settings, test data or type change |
| A problem's practice statistics (the score distribution and the fastest, smallest-memory, shortest-code/answer and earliest accepted practice submissions, breaking ties by each user's lowest `submissionId` and then lowest `userId` up to the top 100 under `rank-v3`), in Redis | 60 seconds | when a submission's result changes: judging, rejudging, Fake, Hacked or deletion |
| A contest's scores, in each backend process (keyed by contest and authorized audience: official vs merged virtual; `contest/detail` skips scoring and revision reads completely when a hidden scoreboard isn't visible to a visitor, and queries/scores only the viewer's own submissions when only personal results are visible). Official cache holds up to 50 entries / 16 MiB; virtual timelines hold up to 8 timelines (8 scored prefixes each) / 32 MiB | 60 seconds | when any submission of the contest (or published contest rejudge revision) changes; up to 256 owner deltas (`contest_score_change.submitterId`) recompute only the affected users before reranking |

A change moves the cached result's generation on, so a request that started reading the old data before the change can't store it afterwards. If Redis can't be reached when something changes, the backend that made the change discards the cached result as soon as Redis is back, and the time limits above bound how long anything else could show it. Without Redis, results are computed from the database every time. Since November 2026, these Redis entries have new names: an upgrade doesn't need to clear Redis, and the old entries are no longer read (they expire by themselves within 30 days).

## Database indexes

All of the backend's queries during these pages were logged with MariaDB's slow query log at 0 seconds and their plans examined. None was slow: the most rows any query examined was 4,500 (counting visible discussions). The submission list answered in 3 to 19 ms with each of its filters (problem, user, status, language and their combinations) over 330,000 submissions, using the composite indexes it already has. So this release adds no index.

## Strict IOI scoring

Computing a Strict IOI contest's scores reads each submission's judging result, for its subtasks. Versions before November 2026 read each submission's whole stored detail, source code included; it now reads only the result. Measured on 2026-11-20 on the server above with `deploy/benchmark/strict-ioi.mjs` (MariaDB 11.8, a finished Strict IOI contest of 1,000 submissions with 64 KiB of source each; both ways in the same build):

| Read | From MariaDB | Time | Peak memory of the scoring process |
| --- | --- | --- | --- |
| Whole detail rows (earlier) | 66.2 MB | 204 ms | 372 MiB |
| Judging results only (now) | 0.58 MB | 35 ms | 143 MiB |

Both give the same scores: the tool compares a digest of every ranked row. The peak memory includes the backend's own startup, about 140 MiB.

With `submission_subtask_score` in place, contest scoring joins the narrow projection table (task, fence, nullable version, result digest, status and exact subtask grade) and checks `submission_detail.scoreInvalidatedAt` by primary key instead of scanning or hashing full `submission_detail` rows. Missing or dirtied projections are filled in the background by `contest_score_backfill` (starting 1 second after startup, resuming or rechecking through the new high ID, up to 32 submissions per `READ COMMITTED` batch, 100 ms yield, 10 s retry), while falling back in groups of at most 32 details inside the same snapshot until repaired. Large contest standings can also be read in pages of up to 200 rows (`pageSize` on `POST /api/contest/ranklist`). See [Contest rules](Contest-Rules.md#ready-score-tables-and-paged-standings).

## Polled reads, AI progress writes and comparing two builds

Under `LLMOJ_AI_ENGINE=graph` (opt-in; `legacy` by default), jobs share three SQL operation pools (`model`: 16 slots / 8 per owner, `judge`: 8 / 4, `local`: 8 / 4; 30-second leases renewed every 10 seconds), live event streams are bounded to 4 per account across processes (Redis `ai:v2:streams:<ownerId>`) and 64 per backend process, `GET /api/ai/v2/jobs/{id}?ifRevision=N` returns the unchanged reply without scanning history, and progress updates write bounded payloads rather than full serialized program state. `deploy/benchmark/ai/engines.mjs` runs a paired same-tree comparison between `legacy` and `graph` (with `--offline` for an in-memory scheduling check without SQL or native sandboxes; no five-profile or native speedup is claimed here).

AI job queue scans and 500 ms running-job heartbeats select only lightweight columns (`id`, `ownerId`, `problemId`, `status`, `runToken`), hydrating large `input`, `state` and `timeline` JSON columns (such as statement images) only after an advisory-locked winning claim. During AI program generation, replaceable counter updates are coalesced inside a 250 ms trailing window (at most 1 active write plus 1 latest counter per phase, up to 32 phases), while phase transitions and terminal completion or failure flush immediately. Within one run attempt, sample inputs are prepared and verified once as an immutable snapshot and reused across candidate qualifications and the final generation run, and `LLMOJ_AI_REMOTE_PROMOTION` (enabled by default; set `0` to disable) promotes eligible distinct whole remote-judge uploads via conditional server-side object copies.

`deploy/benchmark/compare.mjs` (`node deploy/benchmark/compare.mjs [--seed 1] [--mariadb] [--live PLAN.json]`) runs the audited baseline (`efd20690c1b68b8207629aca13a087bb8b9b067f`) and the current build side by side on deterministic synthetic fixtures:

- **Synthetic SQLite comparison (`node deploy/benchmark/compare.mjs --seed 1`, three 1-second windows of 20 scheduled polls across 120 users, 8 problems and 2,400 Strict IOI submissions, plus 199 queued AI jobs and 1 running lease):**
  - `guest-cold`: `780,428 B` → `0 B` per poll, mean p95 `40.10 ms` → `0.15 ms`, peak RSS `355.04 MiB` → `194.76 MiB` (`guest-warm`: mean p95 `0.36 ms` → `0.15 ms`);
  - `own-cold`: `780,428 B` → `6,504 B` per poll, mean p95 `49.17 ms` → `2.53 ms`, peak RSS `361.98 MiB` → `197.98 MiB` (`own-warm`: mean p95 `0.27 ms` → `0.18 ms`);
  - `ai` scheduler poll: `3,426,998 B` → `15,306 B` per poll, mean p95 `10.60 ms` → `2.10 ms`, peak RSS `255.21 MiB` → `193.61 MiB`.
- **Coalesced AI progress writes (`deploy/benchmark/ai-writes.mjs`, SQLite, 20 trials, 64 seeds + 20 cases):** `ai_job` and `ai_execution` progress updates drop from `104` to `4` per run (`ai_job` UPDATE bytes `447,554` → `4,691`; `ai_execution` UPDATE bytes `23,287` → `1,173`), with zero terminal completion lag behind coalesced counters.
- **Sample snapshot reuse and remote promotion (`deploy/benchmark/transfers.mjs`):** measures `refetch`, `reuse` and `promote` transfer modes across cold/warm runs and idle/contestant load (reusing the attempt's sample snapshot avoids 4 of 5 sample transfers on a cold 4-target run).

These synthetic SQLite and in-memory fixture runs check query, write and object-transfer reductions only; they don't measure network, MariaDB or MinIO latency or ARM hardware performance. Pass `--mariadb` (with `LLMOJ_AI_SCHEDULER_TEST_DB_CONFIG`) to measure polled reads against a disposable MariaDB instance, or `--live PLAN.json` to drive two matched disposable loopback stacks at 20, 40 and 80 page views a second with optional real C++ submissions (`LLMOJ qualification sum`), recording web page and API p95, per-class queue-wait histogram upper bounds, peak `oldestQueuedSeconds` and summed worker RSS.

## Repeating the measurement

The kit in `deploy/benchmark` runs this kind of measurement on a disposable stack (see [Local development](Development.md)), never on a real site:

| File | What it does |
| --- | --- |
| `seed.mjs` | Writes the synthetic data described above into a new database, the same for the same `--seed` and `--as-of` date, at any size (`--scale 0.1` for a tenth). `--strict-submissions N` and `--source-bytes N` add a finished Strict IOI contest for `strict-ioi.mjs`. It refuses a database that already has data, and one whose name doesn't start with `llmoj_bench` or `llmoj_dev` unless it's given `--yes-this-is-disposable`. |
| `capacity.json` | The page mix: the API requests each page sends, as the site's pages send them, and its share of page views. |
| `load.mjs` | Opens pages at a fixed rate whatever the answers (`--rate`, `--seconds`, `--signed-in`), and reports the p50, p95 and maximum of every page and API request, the errors, and the rate achieved, in `PREFIX.json` and `PREFIX.txt` (`--out PREFIX`). With `--metrics-url` it adds the SQL queries per request, the backend's memory, and judge queue waits. It checks that it's talking to the seeded stack before sending anything, and needs `--yes-this-is-disposable` for an address that isn't on this machine. |
| `metrics.mjs` | Compares two readings of the backend's metrics, for `load.mjs`. |
| `strict-ioi.mjs` | The Strict IOI comparison above. |
| `polled-reads.mjs` | Measures hidden-guest and own-only Strict IOI `contest/detail` reads and AI scheduler/heartbeat polls (`--mariadb` runs against a disposable `llmoj_test_ai_scheduler` MariaDB database). |
| `ai-writes.mjs` | Measures uncoalesced vs coalesced `ai_job` and `ai_execution` progress writes across a synthetic 64-seed + 20-case generation run. |
| `transfers.mjs` | Measures `refetch`, `reuse` (attempt sample snapshot) and `promote` (`LLMOJ_AI_REMOTE_PROMOTION`) sample and generated-case transfers under cold/warm and idle/contestant-load fixtures. |
| `compare.mjs` | Compares the audited baseline and current build on `polled-reads.mjs` and `ai-writes.mjs` (`--seed 1`, `--mariadb`), and with `--live PLAN.json` compares two matched disposable loopback sites at 20, 40 and 80 page views/s with optional real C++ judging. |

The rates in the first table, at full size:

```bash
BENCH=/var/tmp/llmoj-capacity-$(id -u)
node deploy/dev/stack.mjs start --dir "$BENCH" --base-port 28600
# Every simulated visitor has the same address: set security.rateLimit to null in "$BENCH/backend.yaml" now
node deploy/benchmark/seed.mjs --config "$BENCH/backend.yaml" --seed 42 --as-of 2025-01-01 --scale 1
```

Then start the backend on that stack in another terminal, `(cd apps/backend && . "$BENCH/backend.env" && node dist/main)`, and:

```bash
for run in '20 120' '40 90' '80 60'; do
  read -r rate seconds <<< "$run"
  node deploy/benchmark/load.mjs --manifest "$BENCH/benchmark.json" --seed 42 --signed-in 0.75 \
    --metrics-url http://127.0.0.1:28601/metrics --rate "$rate" --seconds "$seconds" --out "load-$rate"
done
```

Stop the backend and remove the stack afterwards with `node deploy/dev/stack.mjs reset --dir "$BENCH"`.

What the kit doesn't reproduce:

- **Judging.** The measurement above judged a C++ submission every 2 seconds. The kit's problems have judging turned off and its submissions are already judged, so it measures page reads only; for waits for a judge, connect a judge and submit separately.
- **The smaller pages' shares.** How the last 16% of page views divided between other contests, discussions, users and study lists wasn't recorded: the kit gives each 4%. Every share can be changed in `capacity.json`.
- **The browser.** Requests go straight to the backend: no static files, Nginx or TLS, no live updates, polling or filters a visitor opens.
- **CPU and caches.** The kit doesn't record CPU use (watch it with `top` or `pidstat` during a run), and the backend exports no cache hit or miss counts.
- **One machine.** Unless you run `load.mjs` elsewhere, it shares the machine with what it measures.

To publish results, keep the JSON files with the revision (`git rev-parse HEAD`, and `git status --short` for uncommitted changes), the machine (CPU, memory, operating system, MariaDB and Redis versions) and whether the caches were warm. Compare two releases only with runs made the same way on the same machine.

On 2026-11-20 the kit was checked on the server above, with the code of that date, at a tenth of the size (`--scale 0.1`, seed 42), the rate limit off and no judging: 20 page views a second for 60 seconds took 9.4 ms at p50 and 17.5 ms at p95, and 40 a second for 30 seconds 7.8 and 13.7 ms, with no errors and about 11 SQL queries per request. This shows that the kit works; these numbers can't be compared with the full-size results above.

## AI benchmark kit and capacity comparison

The scripts under `deploy/benchmark/ai/` and `deploy/benchmark/judge-load.mjs` compare AI workflows and ordinary judging capacity on fresh disposable stacks (see [Local development](Development.md#judging)). They never modify an installed site under `/opt/LLMOJ`, and every run uses a private directory under `/var/tmp` (the batch parent may belong to your user with traversal permission, such as `0711`), disjoint port ranges, a dedicated unused non-login judge account, a read-only sandbox rootfs, an independent MinIO executable (`LLMOJ_MINIO_BINARY` or `runtime/minio`), and a valid `sudo` ticket for transient `systemd-run` units. File ownership is checked only inside the selected stack directory; retained output under `judge-output` requires root-owned `origin.json` receipts, and SWC native caches live in a private executable `tmpfs` under the unit's `RuntimeDirectory` (`/run`).

| Script | Purpose |
| --- | --- |
| `deploy/benchmark/ai/build.mjs` | `js`, `native` and `verify` build private verified snapshots from a checkout (`--tree DIR --build DIR`), recording source, dependency and output digests. The `js` step requires a new destination; `verify` rechecks source and built outputs. |
| `deploy/benchmark/ai/run.mjs` | Runs one problem on a fresh stack with a loopback scripted provider (or an opt-in private `--provider-config FILE` outside CI only, with `allowPaid=true`, positive `budget.requests` and `budget.tokens`, and `llm.{type,baseUrl,apiKey,model,maxTokens}`). Supports `--arm current\|B0\|B1\|B1-shared\|B1-receipts\|B1-promotion`, `--variant`, `--problem`, `--track T2\|T4\|T5\|T7\|T8\|T9`, `--count`, `--execution local\|judges`, `--adapter chat\|responses\|anthropic`, `--failure 429\|poll-429\|timeout\|truncated\|broken`, `--interrupt model\|judge\|transfer\|sealed\|publication`, `--cache cold\|warm`, `--timing realistic\|fast`, `--time-scale N` and `--timeout-ms N`. |
| `deploy/benchmark/ai/arms.mjs` | Generates a seeded, pair-randomized JSONL trial plan (`--base-tree`, `--base-build`, `--tree`, `--build`, `--stack-root`, `--output-dir`, `--account`, `--rootfs`, `--seed`, `--repetitions`, `--track`, `--timing`, `--time-scale`, `--base-port`) across the frozen arms in `arms.json`. |
| `deploy/benchmark/ai/reconcile.mjs` | Compares independent provider, usage-ledger, trace, judge-operation, storage and checkpoint observations, separating `measured` from `unknown` (missing or disagreeing values). On complete traces, absent additive events establish zero. |
| `deploy/benchmark/ai/compare.mjs` | Pairs matched JSON results (`--baseline`, `--candidate`, optional `--capacity`), reports completion, spending, nearest-rank tails, paired deltas and a 2,000-draw problem-clustered bootstrap interval (unknown with fewer than two problems). Failed or unverified pairs withhold latency gates. `principalSample` is `true` only when every matched workload group has at least 5 repetitions with no unmatched rows. |
| `deploy/benchmark/ai/offline.cjs` | Replays workflow callbacks and serialized state sizes without a database, judge or provider (`--physical`, `--before-batch`, `--transfers`). |
| `deploy/benchmark/ai/execution.mjs` | Paired two-version AI execution comparison on fresh disposable stacks across `cold-local`, `warm-local`, `cold-remote`, `warm-remote` and `failover` scenarios (scripted fast provider, `signal`, `T4`, 10 cases, 3 slots, 2,048 MiB, 2 AI slots, base port `28840`). |
| `deploy/benchmark/ai/fixtures/check.mjs` | Compiles and checks the 12 checked-in benchmark fixtures (`ledger`, `pairs`, `weave`, `cairns`, `signal`, `summit`, `interval`, `transit`, `ferry`, `reservoir`, `lantern`, `relay`: traditional, custom checker, subtasks, interactive and communication grader). |
| `deploy/benchmark/judge-load.mjs` | Measures ordinary page views and real compiled submissions on a single fresh stack **without** and **with** concurrent AI jobs (`--dir`, `--rootfs`, `--account`, `--base-port`, `--slots`, `--memory-mib`, `--ai-slots`, `--execution local\|judges`, `--rate`, `--seconds`, `--submissions`, `--jobs`, `--contest`, `--timing fast\|realistic`, `--time-scale N`, `--out FILE`, plus `--tree`, `--build`, `--arm`, `--variant` and `--adapter` to bind the run to a verified snapshot), or compares two versions side by side with `--baseline`, `--baseline-build`, `--baseline-account` and `--pairs`, and merges compatible runs with `--merge`. Reports page, submit, verdict, queue, event-loop, cgroup CPU/memory and scheduler slot readings; standalone runs compare `submitP95Ratio` against `1.05` (`withinTarget: null` means missing data or incomplete AI overlap, never a pass). |
| `deploy/benchmark/judge-comparison.mjs` | Statistical pairing and verdict helper used by `judge-load.mjs` for matched two-version runs: schedules alternating `AB`/`BA` windows, reads admission histogram deltas (`libreoj_request_sql_*`, pool wait, transaction time), and computes whole-window bootstrap intervals and verdicts. |

### Timing presets, host samples, capacity gate and logs

- **Timing presets (`--timing fast|realistic`, `--time-scale`).** `run.mjs` and `arms.mjs` default to `realistic` and `--time-scale 1` (600 s deadline for `realistic` or `T5`, 120 s for other `fast` runs; `--timeout-ms` overrides). `judge-load.mjs` defaults to `fast` and `--time-scale 1`. `--time-scale` divides simulated provider delays only (including search and scripted timeouts); it doesn't change reported token consumption, limits, backoff or judge time. Keep both `--timing` and `--time-scale` identical on both sides of any comparison (`compare.mjs` refuses to pool mixed timing settings).
- **Modeling assumptions (`deploy/benchmark/ai/arms.json`).** These values are assumptions for reproducible comparisons, not measurements of a real provider. Tokens count 1 per 4 UTF-8 bytes rounded up, with 25% of input cached (rounded down) and Messages also reporting 1/8 as cache writes. `fast` assumes 15 ms to first token, 10,000 output tokens/s and no hidden reasoning. `realistic` assumes 1,200 ms + 150 ms per 1,000 uncached input tokens + 20 ms per 1,000 cache reads, decoding at 90 output tokens/s (rounded up to whole ms before scaling), plus hidden reasoning of `ceil(visible output × role factor × difficulty factor)` (`1` for ordinary, `2` for difficult; role factors: `0` for `test`/`tool-result`, `0.1` for `translate`, `0.25` for `import`/`source`/`tags`, `0.5` for `contract`/`small-make`/`validator`, `1` for `difficulty`/`tutorial`/`make`/`oracle`/`challenge`/`tool`, `1.5` for `plan`/`checker`/`interactor`/`manager`/`grader`, `2` for `quality-plan`/`std`/`alternative`). Reasoning is part of output and priced once.
- **Host load samples.** `run.mjs` records `host.start` and `host.end` with a timestamp, the 1-, 5- and 15-minute load averages, and `freeMemoryBytes`. `compare.mjs` exposes each pair's samples alongside the comparison.
- **Capacity gate matching.** A capacity result decides a candidate's `submissionP95Regression` gate only when `compare.mjs` verifies that the capacity report matches every candidate repetition on build digests and revision, `arm`, `settings`, `draftPolicy` (kept at `private-unsubmittable-v1` across arms), `provider`/`adapter`/`model`/`maxTokens`, `execution`, `slots`, `memoryMiB`, `aiSlots`, `sandboxImage`, `timingPreset`, `timeScale` and `timing`. Unbound standalone reports (`identity: null`) or mismatched runs remain visible separately with `capacity.compatible: false`, `capacity.mismatchedFields`, and `gates.unknown.submissionP95Regression`.
- **Logs and phase errors.** Each stack directory keeps private `judge.log` and `backend.log` files (mode `0600`) after cleanup. On failure, `run.mjs` and `judge-load.mjs` report the phase, a phase-specific error code (such as `JUDGE_RECONNECT_TIMEOUT` or `JUDGE_BUILD_MISMATCH`) and those log paths. Both results record `ownership.proofs` and `ownership.retried` for the driver's connected sockets (and `before.ownership`/`during.ownership` per capacity window); a failed ownership proof aborts the run and names the phase and port.

The scripted provider (`deploy/benchmark/ai/provider.mjs`) listens only on loopback, logs counters and labels without request or answer bodies, and uses invented timing and price values from `arms.json`. Results obtained on a shared machine or with the scripted provider check plumbing and paired deltas only; they are not performance, cost or quality claims about a real provider or uncontended production server. No paid trial is required to run the frozen controls.

## AI jobs before and after the changes of December 2026

Whole AI jobs of commit `965f1b4` (before) and of `558dcca` (after) were compared, each on a fresh disposable stack on a GitHub runner, `488` jobs in all, with the scripted provider (`deploy/benchmark/ai/final.mjs`). 76 of them ran with other settings and are not listed here. The table shows the jobs with `realistic` timing; the counts below it also include those with `fast` timing.

| Job | Version | Pairs | Median time | 95th percentile | Tokens | Cost | Model requests | Compilations |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Solution, tested on five cases | before | 2 | 78.2 s | 93.9 s | 100% | 100% | 9 | 14 |
| | default settings | 2 | 85.6 s (109%) | 101.9 s (109%) | 111% | 112% | 10 | 8 |
| | new engine | 2 | 31.0 s (40%) | 33.8 s (36%) | 111% | 112% | 10 | 8 |
| | agent | 2 | 16.7 s (21%) | 18.5 s (20%) | 24% | 27% | 2 | 4 |
| Test data, 10 cases | before | 52 | 77.3 s | 113.1 s | 100% | 100% | 10 | 16 |
| | default settings | 52 | 77.8 s (101%) | 114.0 s (101%) | 102% | 102% | 10 | 10 |
| | new engine | 10 | 34.8 s (44%) | 41.9 s (37%) | 101% | 102% | 10 | 10 |
| | agent | 52 | 32.7 s (42%) | 52.0 s (46%) | 61% | 70% | 6 | 11 |
| Test data, 100 cases | before | 2 | 104.8 s | 128.7 s | 100% | 100% | 10 | 16 |
| | default settings | 2 | 109.6 s (105%) | 133.0 s (103%) | 101% | 102% | 10 | 10 |
| | new engine | 2 | 54.1 s (52%) | 64.3 s (50%) | 101% | 102% | 10 | 10 |
| | agent | 2 | 51.8 s (49%) | 60.1 s (47%) | 64% | 74% | 6 | 11 |
| More data for an existing problem | before | 2 | 89.4 s | 111.3 s | 100% | 100% | 10 | 16 |
| | default settings | 2 | 90.7 s (101%) | 112.6 s (101%) | 102% | 102% | 10 | 10 |
| | new engine | 2 | 39.1 s (44%) | 48.6 s (44%) | 102% | 102% | 10 | 10 |
| | agent | 2 | 33.9 s (38%) | 39.6 s (36%) | 64% | 74% | 6 | 11 |
| Data, one program doesn't compile | before | 2 | 104.8 s | 124.8 s | 100% | 100% | 12 | 17 |
| | default settings | 2 | 96.0 s (92%) | 113.8 s (91%) | 86% | 89% | 11 | 11 |
| | new engine | 2 | 41.8 s (40%) | 44.1 s (35%) | 86% | 89% | 11 | 11 |
| | agent | 2 | 38.0 s (36%) | 38.4 s (31%) | 56% | 66% | 7 | 12 |
| Whole problem from its statement | before | 2 | 120.3 s | 139.2 s | 100% | 100% | 16 | 16 |
| | default settings | 2 | 116.7 s (97%) | 132.9 s (96%) | 103% | 101% | 17.5 | 10 |
| | new engine | 2 | 59.0 s (49%) | 60.8 s (44%) | 99% | 99% | 17.5 | 10 |

Every percentage compares with the same jobs before the changes.

Jobs that ended with a verified result: before 124/124, default settings 124/124, new engine 40/40, agent 124/124. Correct solutions rejected: 0. Illegal test cases: 0. Wrong solutions that the models never saw check the data: on the same jobs, the agent's data caught 211 of 232, and the data before the changes 212.

The provider is simulated and its prices are invented, so these numbers compare two versions and do not predict a bill or the time with a real provider. With default settings an upgraded site works as before, because the new engine and the agent stay off until an administrator opens them. Every distinct program still has to be compiled once, which limits how far compilations can fall.

Stopping a job: 100 running jobs were stopped on a computer with 8 cores, while a model answered, a program compiled, or data was checked or generated. From the click until the job was shown as stopped, its model requests were closed and the judge ran none of its programs any more, it took at most 0.4 seconds with local execution and 1.5 seconds through a separate judge.

## Paired judging comparison of two versions

`deploy/benchmark/judge-load.mjs` (with `deploy/benchmark/judge-comparison.mjs`) also compares two revisions directly on the same machine so that shared runner noise affects both sides equally.

Ordinary submissions beside AI jobs were measured on 29 December 2026 for the two commits named in the section above (six configurations, 7,488 submissions per version, two judging slots, default settings). While two AI jobs ran, the 95th percentile of the time from submitting to the verdict changed by −9.4% to +1.7%; without AI jobs, by −2.4% to +1.1%. No submission was lost and no page failed. GitHub's machines were overloaded at times: the load generator skipped 213 of its 161,280 page requests over both versions. The tool marks such windows and ends with an error.

### Running on GitHub Actions

Start the manual workflow dispatch with a baseline commit (when `baseline` is set, CI runs `judging-benchmark` and `ai-benchmark` instead of the normal test jobs):

```bash
gh workflow run ci.yml --ref BRANCH -f baseline=COMMIT
```

- **Prerequisite:** the workflow restores the tested amd64 sandbox image from cache (`native-rootfs-v1-amd64-<rootfs>`, `fail-on-cache-miss: true`). A run of `main` must have cached that image first.
- **Matrix:** `execution` (`judges`, `local`) × `rate` (`10`, `20`, `40` page views/s). Each cell runs two repetitions (`--seed 1` and `--seed 2`) and merges them into `combined.json`, using `--slots 2 --memory-mib 1024 --ai-slots 1 --pairs 8 --seconds 6 --submissions 13 --jobs 2 --timing fast`.
- **Timing and pacing:** one run stops taking new pairs after 22 minutes and is interrupted after 24 minutes (the workflow applies a 26-minute timeout wrapper). It waits until at least 10.5 seconds after the start of the previous window before launching its AI jobs (because a person gets 20 proof-of-work challenges in 10 seconds), so both versions are measured in the same phase (`aiStart: "make-after-rest-v1"`). A window with AI jobs starts only once their programs are running (`runningAi > 0`), and a window whose AI programs never started or overlapped is flagged as an error. For `execution: "judges"`, `ai.leases` records how long each AI step held its slot (`operation`, `startMs`, `heldMs`, `outcome`). In `deploy/benchmark/ai/evaluate.mjs`, a submission that ends with a system error keeps its reason (`systemMessage`) in the private result.
- **Artifacts:** download `judging-<execution>-<rate>`, containing `1.json`, `2.json`, `combined.json` and `logs.txt`.

### Running on your own machine

Run paired comparisons only on an isolated machine with disposable services and the build toolchain—**never beside a live site**. It starts two private stacks at the same time (ports `28700` and `28710` plus offsets), needs two dedicated idle non-login judge accounts (`llmoj-dev-judge` and `llmoj-dev-base` or similar) whose UIDs differ from the sandbox user's inside the image (`999`; the workflow uses `761` and `762`—otherwise the judge refuses to start and logs the reason in `judge.log`), a read-only standalone sandbox rootfs, `LLMOJ_MINIO_BINARY` and a valid `sudo` ticket. Build both snapshots first (outside timed runs), then invoke `judge-load.mjs` and merge repetitions:

```bash
for arm in base current; do
  tree=$PWD
  [ "$arm" = current ] || tree=/path/to/baseline
  for action in js native verify; do
    node deploy/benchmark/ai/build.mjs "$action" --tree "$tree" --build "$results/$arm"
  done
done

for seed in 1 2; do
  node deploy/benchmark/judge-load.mjs \
    --baseline /path/to/baseline --baseline-build "$results/base" --baseline-account llmoj-dev-base \
    --tree "$PWD" --build "$results/current" --account llmoj-dev-judge \
    --rootfs "$image" --dir "$batch/judges-20-$seed" --base-port 28700 \
    --slots 2 --memory-mib 1024 --ai-slots 1 --execution judges --rate 20 \
    --pairs 8 --seconds 6 --submissions 13 --jobs 2 --timing fast --seed "$seed" \
    --out "$results/judges-20-$seed.json"
done
node deploy/benchmark/judge-load.mjs \
  --merge "$results/judges-20-1.json" --merge "$results/judges-20-2.json" --out "$results/combined.json"
```

### Reading the verdicts

Each run evaluates six strata (`live`, `contest` and `practice`, each `WithoutAi` and `WithAi`; 104 submissions per stratum per arm at defaults) in alternating `AB`/`BA` windows. For paired runs, queue wait measures job enqueue to first committed lease attempt (before task preparation) in integer microseconds of one backend process's monotonic clock (`queueClock: "backend-monotonic-us-v1"`). This differs from the Prometheus `libreoj_judge_task_queue_time_seconds` histogram (which runs through preparation) and from worker-local scheduler wait. Reports using different `queueClock` profiles (for example, old SQL-clock reports vs. `backend-monotonic-us-v1`) cannot be merged.

Nearest-rank pooled p95 and 4,000 deterministic paired bootstrap resamples over whole windows produce both the relative 95% interval (`interval95`, for `100 × (current / baseline − 1)`) and the signed absolute difference (`absoluteDifference` = `current − baseline`) with its paired 95% interval (`absoluteInterval95`). Queue wait samples are ranked, subtracted and resampled in integer microseconds, then converted to milliseconds for reporting:

| Verdict | Condition |
| --- | --- |
| `better` | Both the observed change and the entire 95% interval are below `−5%` (for queue wait p95, the difference and `absoluteInterval95` must also lie at or below `−2 ms`; otherwise `undecided`). |
| `worse` | Both the observed change and the entire 95% interval are above `+5%` (for queue wait p95, the difference and `absoluteInterval95` must also lie at or above `+2 ms`; otherwise `undecided`). |
| `within 5%` | The observed change and entire 95% interval lie inside `[−5%, +5%]`, and both arms pass `stablePercentile` (at least 5 upper ranks past the cutoff, cutoff or higher observed in at least 4 windows, and both adjacent ranks within 5% of that arm's p95). |
| `within 2 ms` | Queue wait p95 only: `stablePercentile` passes (adjacent ranks within both 5% and `2 ms`) and `absoluteDifference` and `absoluteInterval95` lie **strictly inside** `(−2 ms, +2 ms)`; exactly `2 ms` does not qualify. |
| `undecided` | Otherwise—including fewer than 8 pairs, fewer than 100 latency samples, non-positive baseline, incomplete measurements, errors or an unstable tail. |

`submitWithinTarget` is `true` when both the observed change and upper interval bound are at most `+5%` with `stablePercentile`, `false` when `verdict` is `worse`, and `null` otherwise. `queueWithinTarget` applies only the 2 ms allowance to queue wait p95: `true` when `stablePercentile` passes and either the relative upper bound is at most `+5%` or the absolute upper bound is strictly below `2 ms`, `false` when `verdict` is `worse`, and `null` otherwise. Admission routes also report window-mean deltas for `libreoj_request_sql_queries`, `libreoj_request_sql_seconds` (queries over 1 ms), `libreoj_submission_admission_pool_wait_seconds` and `libreoj_submission_admission_transaction_seconds`; missing baseline metrics leave the relative verdict `undecided`. Always inspect `runs[].complete` and `summary.*.errors` before reading a verdict.

## Paired AI execution comparison

`deploy/benchmark/ai/execution.mjs` (and the optional `ai-benchmark` job in `.github/workflows/ci.yml`) compares a baseline checkout and the current build across five scenarios on fresh disposable stacks. No measured numbers are published here yet.

### Running on GitHub Actions

Dispatching `ci.yml` with `-f baseline=COMMIT` starts `ai-benchmark` alongside `judging-benchmark`:

```bash
gh workflow run ci.yml --ref BRANCH -f baseline=COMMIT
```

- **Prerequisite:** the cached amd64 sandbox image (`native-rootfs-v1-amd64-<rootfs>`).
- **Matrix:** `scenario` in `cold-local`, `warm-local`, `cold-remote`, `warm-remote` and `failover` (`signal` with a `testlib` validator on both arms — compare only matching fixture identities because its frozen digest changed — `T4`, 10 cases, 3 slots, 2,048 MiB, 2 AI slots, scripted `fast` provider; `remote` sets `LLMOJ_AI_EXECUTION=judges`, and the current arm enables the default execution switches including `LLMOJ_AI_WHOLE_PROGRAM`).
- **Limits:** 55-minute job timeout, 22-minute outer command timeout (`--kill-after=45s`), 9-minute per-arm deadline (`540,000 ms`) and 5-minute workflow timeout (`--timeout-ms 300000`).
- **Artifacts:** download `ai-execution-<scenario>`, containing `<scenario>.json` with build identities, settings, counts and verification outcomes only.

### Running on your own machine

Use clean checkouts, two idle non-login judge accounts whose UIDs differ from `999` (the workflow uses `761` and `762`), the read-only sandbox rootfs, `LLMOJ_MINIO_BINARY` and an active `sudo` ticket. Build both snapshots first with `deploy/benchmark/ai/build.mjs` (as above), then run each scenario:

```bash
stacks=$(mktemp -d /var/tmp/llmoj-ai-XXXXXXXX)
chmod 0711 "$stacks"
for scenario in cold-local warm-local cold-remote warm-remote failover; do
  mkdir -m 0711 "$stacks/$scenario"
  timeout --kill-after=45s 22m node deploy/benchmark/ai/execution.mjs \
    --baseline /path/to/baseline --baseline-build "$results/base" --baseline-account llmoj-dev-base \
    --tree "$PWD" --build "$results/current" --account llmoj-dev-judge \
    --rootfs "$image" --dir "$stacks/$scenario" --base-port 28840 \
    --scenario "$scenario" --out "$results/$scenario.json"
done
```

### What the numbers can and can't show

- `warm-*` completes a different job first and resets provider counts (warm process and OS caches, private per-job evidence).
- `failover` kills the worker after its 12th successful program start and requires a second lease of the same operation and exactly one activation.
- Results check installed data, distinct counts, legality, target kills, repeated resource witnesses and operation/storage/compiler counts with no paid calls.
- One pair cannot establish statistical latency, cross-platform equivalence, real model quality or contest capacity; an abrupt crash can hide unreported bytes or a start before acknowledgement. Use separate output paths for repeats.

## Final AI benchmark suite (`deploy/benchmark/ai/final.mjs`)

`deploy/benchmark/ai/final.mjs` defines a credential-free comparison across `B0` and `B1` (frozen commit), `defaults` (current settings), `legacy`, `graph` and `agent` on 12 pilot problems (10 traditional plus protocol fixtures) across tracks `T2`, `T4`, `T5`, `T6` and `T7` (including `--count 1000` on `T5` and a one-file generator repair on `T7`). The results are in [AI jobs before and after the changes of December 2026](#ai-jobs-before-and-after-the-changes-of-december-2026).

- **Planning and parts:** run `--plan` to print the schedule and current minimum part count; run each part with `--part K/N` (as printed by `--plan`) in a fresh disposable directory (up to four isolated child runs, 9 min each plus 1 min cleanup), passing `--baseline`, `--baseline-build`, `--baseline-account`, `--tree`, `--build`, `--account`, `--rootfs`, `--dir` and `--out part-001.jsonl`. Failed or lost parts can be rerun alone.
- **Joined table:** combine completed parts with `--join --out result.json part-*.jsonl` (duplicate IDs, foreign plans and mixed commits are refused). The table reports attempt and failure counts, missing observations, median/p90/p95, ratio of the requested aggregate, and median matched ratio with 2,000 deterministic problem-clustered bootstrap resamples (single clusters have no interval; missing or inapplicable comparisons stay unmeasured). The private defect bank loads only in the evaluator; scripted timings and prices do not establish live-provider quality or cost.

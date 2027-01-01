# AI environment and fixed limits

[简体中文](AI-Environment.zh-CN.md) | English | [Wiki home](Home.en.md) | [AI](AI.md) | [Environment variables](Environment.md) | [Judge configuration](Judge-Configuration.md)

This page is for server administrators: the directories, keys and socket the AI features use, and their fixed limits. Each user's provider, key, model, output limit and number of jobs are set on the **AI API Configuration** page (see [AI](AI.md)); no environment variable such as `OPENAI_API_KEY` replaces it. The site-wide pause and budgets are set in **Site management** (see [AI](AI.md#site-limits)).

## Environment variables

The installer sets these in the services' systemd units, using your installation directory; the defaults below apply only when a variable is missing or empty.

| Variable | Read by | Default | Purpose |
| --- | --- | --- | --- |
| `HYHOJ_AI_STATE_DIR` | backend | `/opt/LLMOJ/data/ai` | Holds `master.key`, `two-factor.key` and `dataset-v1.key`. Never delete or replace a key while the database holds data encrypted with it. |
| `HYHOJ_AI_GENERATED_DIR` | backend | `/opt/LLMOJ/data/ai-generated` | Where the backend reads the AI worker's results. Must match `aiGeneratedDirectory` in the local `judge.yaml`. |
| `HYHOJ_AI_SAMPLE_INPUTS_DIR` | backend and judge | `/opt/LLMOJ/data/ai-sample-inputs` | Private samples and input files handed to the AI worker. Both services must use the same directory. |
| `HYHOJ_AI_RUNNER_SOCKET` | backend | `/opt/LLMOJ/data/judge/ai-runner.sock` | The local AI worker's socket. Must match `aiRunnerSocket` in the local `judge.yaml`. |
| `LLMOJ_AI_EXECUTION` | backend | automatic | Where AI jobs run their programs: `local` (the local AI worker's socket) or `judges` (the judge queue, on judges of judge protocol 9 that announce quality policy 2 and receipt version 1; see [Distributed judging](Distributed-Judging.md#ai)). Without it, `local` when the socket exists, otherwise `judges`. Files a judge generates are downloaded to the backend's `TMPDIR` (`data/tmp`) before they're published, up to 8 GiB for a job. |
| `HYHOJ_ARCHIVE_WORK_DIRECTORY` | backend | `/opt/LLMOJ/data/backend-archives` | Temporary space for archives, including AI ZIP attachments, problem test-data ZIPs and problem packages while they're checked |
| `HYHOJ_AI_PRIVATE_HOSTS` | backend | none | Hosts approved for every account, in addition to the [addresses approved in Site management](AI.md#which-addresses-accounts-may-use), separated by commas or spaces, each with an optional port, for example `llm.lan, 10.0.0.5:8000, [fd00::5]:8080`. Prefer Site management, which needs no restart and shows who uses what. |
| `LLMOJ_AI_TRACE_RETENTION` | backend | `7` | How many whole days (`1` to `90`) AI timing trace batches are kept in `ai_job_event`. Out-of-range or non-integer values stop startup with the variable's name. See [Timing traces and price table](#timing-traces-and-price-table). |
| `LLMOJ_AI_PRICE_TABLE` | backend | none | Optional JSON price table used to compute estimated AI job costs from reported token and search-credit usage. See [Timing traces and price table](#timing-traces-and-price-table). |
| `LLMOJ_AI_ENGINE` | backend | `legacy` | Selects the AI execution engine at admission: `legacy` (default) or `graph`. `graph` applies only to direct `testdata` jobs on `Traditional` problems with `dispatch` capability, a problem ID and no mandatory source search; all other jobs stay on `legacy`. Existing jobs keep the engine recorded at admission. |
| `LLMOJ_AI_ARTIFACT_RETENTION` | backend | `30` | Days (`1` to `3650`) to retain graph-job working files after a job settles. Operations, sessions and event history stay 30 days. |
| `LLMOJ_AI_WORKSPACE_QUOTA` | backend | `268435456` | Per-job workspace byte quota for graph jobs (default 256 MiB). |
| `LLMOJ_AI_AGENT_MAX_TURNS` | backend | class default | Optional extra site cap on model turns (`1` to `100000`); omitted leaves class defaults. Also bounded by **Model and search requests per job** in **Site management**. |
| `LLMOJ_AI_MAX_JOB_SECONDS` | backend | class default | Optional extra site cap on wall-clock seconds (`1` to `604800`); omitted leaves class defaults. |
| `LLMOJ_AI_AGENT_MAX_TOOL_CALLS` | backend | class default | Optional extra site cap on tool/judge/verify operations (`1` to `100000`); omitted leaves class defaults. |
| `LLMOJ_AI_PROVIDER_RETENTION` | backend | `background` | Site ceiling for provider data retention: `none`, `continuation` or `background`. Owners may choose a stricter mode. |
| `LLMOJ_AI_TASK_BUDGETS` | backend | `{}` | Optional JSON object overriding per-task limits for `solve`, `data`, `complete`, `verify`, `repair`, `extraction`, `metadata`, `difficulty` and `tutorial`. |
| `LLMOJ_AI_AGENT_MAX_CONTEXT` | backend | class default | Optional extra context ceiling (`32768` default, `49152` standalone); omitted leaves class defaults. The server lowers output allowance or omits optional tools in fixed order when fitting. |
| `LLMOJ_AI_AGENT_ENABLED` | backend | `0` (off) | Set `1` to enable **Solve and verify** and **Verify existing solution** on `/api/ai/v2/estimate` and `/api/ai/v2/jobs`. Exposed read-only via `getSessionInfo` as `serverPreference.misc.aiSolutions`. |
| `LLMOJ_AI_VERIFICATION_POLICY` | backend | `default` | `default` allows independent or sample-only `solve`; `independent` requires the independent verification session. |
| `LLMOJ_AI_URL_IMPORT_JUDGES` | backend | empty (none) | Comma-separated list of judges allowed for [problem URL imports](AI.md#permissions-and-jobs): `atcoder`, `codeforces`, `luogu`, `qoj`, `uoj`. Empty hides the source. Unknown or duplicate names stop startup with the variable's name. See [Problem URL imports](#problem-url-imports). |

These are absolute file system paths, not URLs. Setting one doesn't move existing data or change the other service's configuration, and `HYHOJ_ROOT` doesn't change them at runtime.

Model and search requests are made by the backend; when `LLMOJ_AI_URL_IMPORT_JUDGES` is set, the backend also makes direct HTTPS requests to the enabled judges and their `robots.txt` during URL import previews (see [Problem URL imports](#problem-url-imports)). The local judge compiles and runs generated programs. Only the `all` role has the local AI worker: remote judges have it turned off, and a `web` site has none and sends its AI runs to remote judges instead. See [Distributed judging](Distributed-Judging.md).

### Problem URL imports

`LLMOJ_AI_URL_IMPORT_JUDGES` accepts a comma-separated subset of `atcoder`, `codeforces`, `luogu`, `qoj` and `uoj` (empty by default, so **Problem URL** isn't offered). Unknown or duplicate names stop backend startup with a message naming `LLMOJ_AI_URL_IMPORT_JUDGES`. Changes require restarting `libreoj-backend`. Read each judge's terms of use before enabling it, and enable one judge at a time identically across every backend replica.

- **Turning a judge off:** removing a judge and restarting stops new previews and confirmations for it (`URL_UNSUPPORTED` / `judge_disabled`); already-admitted jobs keep their stored snapshot and go on.
- **Outgoing connections:** only direct HTTPS (`443`) to the enabled judge hosts (`atcoder.jp`, `codeforces.com`, `www.luogu.com.cn`, `qoj.ac`, `uoj.ac`) and their `/robots.txt`, using `User-Agent: LLMOJ-Import/1.0`, no proxy (`agent: false`), fresh sockets, strict TLS certificate validation, and no redirects. Both A and AAAA DNS records are resolved and pinned; any non-public address is refused with no private-address exceptions.
- **Limits and caching:** **10 seconds** total deadline per preview (including an uncached `robots.txt` fetch), **2 MiB** maximum wire and decoded response size (`text/html` UTF-8 for pages, `text/plain` for `robots.txt`, `gzip` or `identity`), **1** active and **10/min** per account (`ai:url:account:<userId>`), **2** active and **30/min** per judge host (`ai:url:host:<host>`), and upstream `429`/`503` `Retry-After` cooldowns defaulting to **60 seconds** (clamped `1` to `3600` seconds, `ai:url:host:<host>:cooldown`). `robots.txt` is cached in process memory for **3 minutes** when any `disallow` rule exists or fetching fails, and **24 hours** when all rules allow.
- **Bot checks:** a judge may answer automated requests with a bot check or challenge page at any time. The import then stops with "The judge blocks automated retrieval of this page." (`URL_ACCESS_DENIED` / `blocked`). LLMOJ doesn't work around bot checks.

## Workflow switches

These optional backend environment variables control AI prompt projection, dispatch metrics and pilot execution paths. Every on/off setting accepts **only `0` or `1`**; anything else, and any unknown `LLMOJ_AI_*` name (outside test-only `*_TEST_DB_CONFIG`, `LLMOJ_AI_BENCHMARK_*` and `LLMOJ_AI_LIFECYCLE_TEST_SCHEMA`), **stops backend startup** with a message naming the setting. They are read when a new job is enqueued and snapshotted into `job.input.features`, so changing one requires restarting `libreoj-backend` and doesn't alter jobs already queued or running (each job keeps the engine, execution mode, policy, features and limits it was admitted with; role and job preferences may tighten limits only). Receipt features that depend on `LLMOJ_AI_DISPATCH_IDENTITY` remain off if dispatch is off. Set them identically on every backend worker, and let jobs using an opt-in pilot switch finish before rolling back to an older release.

| Variable | Default | Purpose |
| --- | --- | --- |
| `LLMOJ_AI_DISPATCH_IDENTITY` | `1` (on) | Records an immutable per-operation dispatch identity, binds background provider recovery to the original provider/account/model, and records per-role `metrics` on jobs. Required by `LLMOJ_AI_DEPENDENCY_RECEIPTS` and `LLMOJ_AI_SHARED_QUALIFICATION`. |
| `LLMOJ_AI_PROJECT_PROMPTS` | `1` (on) | Uses role-projected prompts and reuses the canonical authored task-contract summary across stages. |
| `LLMOJ_AI_AUTHORING_RECOVERY` | `1` (on) | With dispatch identity enabled, use the versioned initial plan and bounded corrections for standard authoring. Existing settings are pinned. An explicit retry can opt an older job missing this flag into recovery after `INVALID_TEST_PLAN`, `INVALID_GENERATED_CODE` or `AI_NOVEL_TARGET_REQUIRED`. Set to `0` to stop new admissions and this adoption. |
| `LLMOJ_AI_GROUP_SCORING` | `1` (on) | With dispatch identity and authoring recovery, enable group methods, dependencies, per-group limits and linked interaction plans for new jobs. Saved plans keep their version. |
| `LLMOJ_AI_TUTORIAL_REVISION` | `1` (on) | With dispatch identity, budget one revision for a language that fails a tutorial fact check in a new job. |
| `LLMOJ_AI_TUTORIAL_SCORING` | `1` (on) | Feeds effective active subtask scoring facts into tutorial generation and correction, and checks both locales against them before publishing. |
| `LLMOJ_AI_COMPACT_CALIBRATION` | `1` (on) | Uses the compact all-anchor Codeforces difficulty calibration table. |
| `LLMOJ_AI_CALIBRATION_SHORTLIST` | `0` (off) | Trial retrieval shortlist across rating bands for difficulty calibration (independent of `LLMOJ_AI_COMPACT_CALIBRATION`). |
| `LLMOJ_AI_BOUNDED_SOURCE_REVIEWS` | `1` (on) | Ranks and deduplicates source-review excerpts within a bounded UTF-8 budget and records negative-decision evidence digests. |
| `LLMOJ_AI_SOURCE_REVIEW_BYTES` | `49152` | UTF-8 byte budget (`8192` to `131072`; invalid values stop startup with the variable's name) per source review, including system instructions. |
| `LLMOJ_AI_WHOLE_PROGRAM` | `1` (on) | Compiles standalone AI GCC `testlib.h` generators and validators with `-fwhole-program` and runs a link check without `-fwhole-program` (`-O0 -D__OPTIMIZE__=1 -U__NO_INLINE__ -D_FORTIFY_SOURCE=3`) on Traditional jobs before publication (requires judges advertising `wholeProgram` and `selfEvalProbe`). Set `0` at admission to keep previous flags. |
| `LLMOJ_AI_BUILD_RECEIPTS` | `1` (on) | Admission returns an immutable build receipt bound to source, dependencies, headers, ABI, options, role and runtime (`ai_verification_receipt`). Set `0` for legacy replay without build receipts. |
| `LLMOJ_AI_DEPENDENCY_RECEIPTS` | `0` (off) | Reuses compatible independent quality programs on targeted `std` retries through verifiable dependency receipts (requires `LLMOJ_AI_DISPATCH_IDENTITY=1`). |
| `LLMOJ_AI_VERIFICATION_RECEIPTS` | `1` (on) | Reuses confirmed correctness observations by immutable input and execution identity, never timing, memory, protected samples or independent 64-input final checks (requires `LLMOJ_AI_DISPATCH_IDENTITY=1` and build receipts). Set `0` for legacy correctness behavior. |
| `LLMOJ_AI_SHARED_QUALIFICATION` | `1` (on) | Shared preflight qualification of wrong and slow candidates in one operation for compatible Traditional jobs, confirming time/memory limit witnesses twice (requires `LLMOJ_AI_DISPATCH_IDENTITY=1`). Set `0` for individual qualification. |
| `LLMOJ_AI_DEVELOPMENT_CASES` | `16` | Distinct legal development draws (`16` to `64`; invalid values stop startup with the variable's name). The two-per-subtask minimum can raise the budget. |
| `LLMOJ_AI_DATASET_SEEDS` | `1` (on) | Enables private per-job deterministic dataset roots (`ai_dataset_seed`, encrypted with `dataset-v1.key`) and the `testlib` `registerGen` v1 generator contract without entropy. Set `0` for new entropy-policy jobs during rollout. |
| `LLMOJ_AI_REQUIRE_VERIFIED_PROVENANCE` | `0` (off) | Set `1` to require a verified source across the whole site before publishing test data (`AI_PROVENANCE_POLICY`), overriding per-user `sourcePolicy`. |

**Turning on or going back from `LLMOJ_AI_ENGINE=graph`.** Deploy the additive schema (`deploy/ai-operation-schema.mjs`) before starting backend workers, and deploy a judge supporting `operationWorkspace=1` before enabling `graph` on local workers (upgrade all judge gateways as well for durable positive stop confirmations). Setting `LLMOJ_AI_ENGINE=graph` applies only to newly admitted direct `testdata` jobs on `Traditional` problems with `dispatch` capability and no mandatory source search; import, composite, non-Traditional and missing-engine jobs remain `legacy`, and changing the variable never switches an existing job. To stop admitting new graph jobs, set `LLMOJ_AI_ENGINE=legacy` (or unset it) on all backend workers and restart `libreoj-backend`. Let existing graph jobs finish or cancel them before rolling binaries back to a release without graph support.

**Enabling or stopping Solve and verify (`LLMOJ_AI_AGENT_ENABLED`).** It is **off** by default. Before setting `LLMOJ_AI_AGENT_ENABLED=1` and restarting `libreoj-backend`, deploy the existing graph schema and the updated backend and judge together (no new DDL, Redis key, package or judge protocol version; the updated judge reports `inputIdentity=tokens` and optional compiler measurements required for token diversity and definitive compile rejections). Workers must advertise `compoundExecution`, `buildReceipts`, and `wholeProgram` when captured; legacy workers can still run ordinary judging. The same switch also enables verified **Traditional** test-data and helper jobs (`data` without `fromSolution`, `strengthen`, `validator`, `checker`, `repair`) and **Interaction** / **Communication** goals (`solve`, `verify`, `helper`, `data`) with no new environment variable, migration, Redis key or worker type; keep `LLMOJ_AI_TESTDATA_MANIFEST=1`. Update the shared package and compatible judges **first**, then the backend: helpers require `buildReceipts` and `semanticControls` version 1 (plus `wholeProgram` if selected), verified Traditional packages additionally require `verifiedTargets` version 1, `datasetSeeds`, `verificationReceipts`, `protectedSamples`, `sharedQualification`, `filteredQualification`, `selfEvalProbe` and `holdoutExclusion`, and interactive/communication jobs require `protocolExecution: 1` (GNU `nm` in sandbox binutils) plus `protocolDefaults: 1` where omitted signal checks use a relaxed grammar (judge protocol 9, quality policy 2 and receipt version 1 remain valid; capabilities are checked before spending and at delivery). Optional owner-reviewed examples (up to 1 MiB total) stay out of model requests, logs and report bodies; sealed manifests, controls and helper drafts remain private. Back up the database, private sealed objects and service keys together. `LLMOJ_AI_DEVELOPMENT_CASES` sets the independent case count (`16`–`64`, default `16`). Default ceilings are `solve`: 4 soft / 12 hard turns, 40 tool operations, 2 sessions, 15 min, 3 repairs, 180,000 tokens; `verify`: 3 soft / 8 hard turns, 30 operations, 2 sessions, 15 min, 120,000 tokens; context ceiling up to `49152` (or lower `LLMOJ_AI_AGENT_MAX_CONTEXT`); judge development caps per job: 2,000 cases, 1,200,000 CPU ms (20 min), 64 MiB request/execution bytes and 512 artifacts under the workspace quota. To stop rollout, set `LLMOJ_AI_AGENT_ENABLED=0` (or remove it) and restart backend workers; keep workers, keys, private artifacts, reservations and queues until existing jobs settle, and drain new verified jobs before rolling back. For offline matched comparisons with scripted replies (no live provider), run `node deploy/benchmark/ai/solve.mjs --profile fast` or `--profile realistic` from a built checkout with `g++`.

### Operation pools, event streams and collection

For `graph` jobs, ready work from all jobs shares three SQL-backed operation queues with short 30-second leases (renewed every 10 seconds) and advisory pool locks held only through claim `COMMIT`:

| Pool | Operation kinds | Site slots | Per-owner slots |
| --- | --- | ---: | ---: |
| `model` | `model`, `search` | `16` | `8` |
| `judge` | `judge`, `verify` | `8` | `4` |
| `local` | `tool`, `seal`, `publish` | `8` | `4` |

On a small server, live provider concurrency limits (**AI requests at the same time** in **Site management**) and judge slots still bound physical execution alongside these pool caps. A local judge advertising `operationWorkspace=1` runs concurrent graph requests (including multiple from the same owner); an older socket or legacy local job keeps one directory and single-request exclusion. If a pool is full, work stays `ready` in SQL and claims fairly (least busy owner, oldest work first). If a worker stops or restarts, expired leases return to `ready` after 30 seconds; provider operations whose dispatch acknowledgement was uncertain stay `blocked` (`uncertain`) with their reservation held until the owner explicitly retries.

The live author API stream (`/api/ai/v2/jobs/{id}/events`) holds at most **4 concurrent streams per account** across backend processes (tracked in Redis sorted set `ai:v2:streams:<ownerId>` with a 30-second lease renewed every 10 seconds) and **64 streams per backend process**, with a 12-second heartbeat, 2-second SQL revision check, and at most 64 replayed changes before sending a `reset` snapshot. Session and permissions are rechecked before every outbound block.

A background sweep (`AiJobMaintenance`) runs every **minute**. Operations, sessions and history events expire **30 days** after terminal settlement, and working artifacts after **`LLMOJ_AI_ARTIFACT_RETENTION` days** (default 30). Retryable failures stay pinned until retried or abandoned. Active actions, leases, executions, response checkpoints, reservations, observations, pending reviews, candidate comparisons, pending cache invalidations, installed manifests and retained problem data versions pin surviving artifacts and their parent/dependency chains; file deletion runs through the durable `problem_cleanup` outbox after commit.

### Test-data publication switches

Unlike the per-job workflow switches above, these backend variables control how AI test-data manifests and candidate previews behave across the site. Configure them identically on every backend worker and restart `libreoj-backend` after changing them:

| Variable | Default | Purpose |
| --- | --- | --- |
| `LLMOJ_AI_TESTDATA_MANIFEST` | `1` (on) | Enables private staged AI test-data manifests (`ai_testdata_manifest`), candidate review endpoints and 10-minute manifest cleanup sweeps. Setting `0` refuses new AI test-data jobs with `AI_MANIFEST_DISABLED`, turns candidate review routes off, and freezes staged objects while leaving installed problem data intact. |
| `LLMOJ_AI_CANDIDATE_PREVIEW` | `0` (off) | Default for the per-job **Generated test data** option when it is set to **Follow the site setting** (`candidatePreview` omitted): `0` activates validated test data straight away, and `1` holds it for the job owner's approval with private shadow score comparisons (see [AI](AI.md#reviewing-generated-test-data)). |
| `LLMOJ_AI_RESULT_BUNDLE` | enabled | Packs remote AI result files into one signed 16 MiB `results-v1.bundle` at delivery (up to 12 MiB data, 10,000 members, 1 MiB per member) when build receipts are on; larger or excess objects stay separate for server-side copy. Set `0` to disable packing; older judges keep individual uploads. |
| `LLMOJ_AI_REMOTE_PROMOTION` | enabled | Directly promotes eligible distinct whole remote-judge-generated case files into private staged manifest objects via conditional server-side copies (falls back to download and upload if the copy is unsupported). Set `0` to disable storage-side copy during collection. Requires `LLMOJ_AI_TESTDATA_MANIFEST=1`; see below. |

**Turning `LLMOJ_AI_REMOTE_PROMOTION` on and off.** On a site running AI programs through the judge queue (`--role web` or `LLMOJ_AI_EXECUTION=judges`), `LLMOJ_AI_REMOTE_PROMOTION` is enabled unless set to `0`: the backend promotes eligible distinct whole case files that a remote judge uploaded to temporary targets directly into reserved private manifest UUIDs via conditional server-side object copies, reading back and verifying each sealed destination's size and SHA-256 under storage authentication while still enforcing permissions, problem baselines, whole-set quotas and prior-version UUID reference checks (so pinned submissions and Hacks retain their bytes). If storage reports that conditional copy isn't supported, collection falls back to downloading and uploading. To turn it off, set `LLMOJ_AI_REMOTE_PROMOTION=0` across all backend workers and restart `libreoj-backend`: collection uses download-and-reupload only, and already-sealed manifests and pinned data versions stay readable in either mode. Before downgrading binaries to an earlier release, let active admissions, reservations, uploads, AI attempts and pending candidates drain first.

### AI rollout

In **Site management** (`/site-management`), **AI rollout** controls which accounts receive the `graph` engine and the agent for new jobs (stored in the existing settings table under `ai-rollout`; no extra schema is needed). Existing jobs keep their admitted engine, execution mode, policy, features and limits.

- **Two stops:** **Stop new agent jobs** and **Stop new jobs of the graph engine**. Running jobs go on. New jobs fall back to the old engine where possible (ordinary data tasks) or are refused (`AI_GRAPH_STOPPED`, `AI_AGENT_STOPPED`, shown as **This site isn't accepting new jobs of this kind right now.**). Turning a stop off and saving allows new jobs again and clears the affected signal counters. The separate **Pause AI** switch pauses all AI requests as before.
- **Five kinds of work:** **Import and metadata** (`import`), **Tutorials** (`tutorial`), **Test data** (`data`), **Solve and verify** (`solve`), and **Interactive and communication problems** (`protocol`). Imports, metadata, translations, tutorials, complete authoring and ordinary (Traditional) test data can use either engine; test data for interactive and communication problems stays on the old engine, and `solve`, `verify` and solution handoffs require graph and agent access.
- **Own rules or site defaults:** with **Own rules for this kind of work** off, the site's environment configuration decides. When enabled, the first non-null match wins in order:
  1. **Administrators**;
  2. **Listed accounts** (**Account IDs, separated by commas (up to 1,000)**);
  3. **Share of the other accounts** (`0`, `5`, `25`, `50`, or `100 %`) with **They get** (**Old engine**, **Graph engine**, **Graph engine and agent**, or **Old engine, agent allowed**; **No rule of their own** skips the first two groups).
  All other accounts use the old engine without the agent. Sampling uses a deterministic SHA-256 of the work class and integer account ID modulo 100, so a larger share keeps every account that already had it. Choices never grant permissions.
- **Data approval:** for **Test data** and **Interactive and communication problems**, **Generated data has to be approved before it's used** overrides any request for automatic publication.
- **Automatic stops and signals.** **Signals of the last 15 minutes** shows aggregate counters only (no prompts, source, URLs or handles):
  - **Infrastructure or protocol errors:** stops at `30%` after at least `10` samples across at least `3` affected accounts. Only execution-harness failures of the engine itself count (including `DATABASE_CONFLICT` and `DATABASE_CONFLICT_UNCERTAIN`); provider, key, quota and statement failures are shown as **Not counted** and stop nothing.
  - **Cost over the limit** / **Time over the limit** (over `150%` of a finite admitted ceiling; missing costs do not count as free): stops at `20%` after at least `10` samples across at least `3` affected accounts.
  - **Ordinary submissions waiting over 30 s** (sampled every 15 s while graph work runs, counting only ordinary UUIDv4 `Submission` tasks that arrived after the last resume, to the millisecond): stops at `25%` after at least `20` samples.
  - **Incorrect test data was activated** or **A check failed after publication:** stops both immediately.
  There is no automatic restart: investigate first, then manually clear the stop with recent authentication.
- **Report an incident:** click **Report an incident**, pick **Incorrect test data was activated** or **A check failed after publication**, and click **Stop both now** to stop both immediately.
- **Concurrent edits and limits.** Both **AI rollout** and the AI limits form (`getAiPolicy`/`updateAiPolicy`) save with revisions and recent authentication: an older page cannot lift a pause or overwrite newer settings (HTTP 409 `AI_ROLLOUT_CHANGED` or `AI_POLICY_CHANGED`; **The settings were changed in the meantime. Reload them before saving.** + **Reload and discard my changes**), and both forms are reloaded after a save. **Effective limits** shows the merged site and per-task ceilings (**No extra limit** when `null`) enforced across all engines (ordinary and graph jobs share the same durable reservation ledger); role and job preferences may tighten limits only, and without a price a job with a finite money limit is not sent.
- **Suggested rollout order:** administrators → listed accounts → `5%` → `25%` → `50%` → `100%` per work class after checking error classes, unknown spend, queues and native results. See [AI jobs before and after the changes of December 2026](Capacity.md#ai-jobs-before-and-after-the-changes-of-december-2026) for the simulated comparison.

### Authoring, search policy and private uploads

Step-by-step authoring (`/api/ai/v2/estimate`, `/api/ai/v2/jobs`) uses no extra schema tables, Redis keys, dependencies or secret keys:

- **Search policy (`sourcePolicy`, `LLMOJ_AI_REQUIRE_VERIFIED_PROVENANCE=1`).** Each user's `sourcePolicy` defaults to `optional`. Setting `sourcePolicy: "required"`—or `LLMOJ_AI_REQUIRE_VERIFIED_PROVENANCE=1` in the backend environment for the whole site—requires a verified source before test data is published (`AI_PROVENANCE_POLICY`) and locks **Find source** on in authoring previews. A similar problem never proves origin.
- **Search session pooling (`ai-search-session.ts`).** Each backend process keeps up to **64** process-local MCP/search sessions (keyed by owner, endpoint, account and tool), at most **2** concurrent queries per session, **16** cached results per session for **2 minutes** (negative results included), and a **5-minute** idle expiry; sessions send HTTP `DELETE` on eviction or shutdown and recheck permissions even on cache hits.
- **Private upload staging and lifetimes.** Previewing an uploaded statement or package stores the bounded body under the existing private object-store upload prefix and returns an opaque, owner- and digest-authenticated `materialHandle` valid for **9 minutes** (re-estimates keep the original expiry). Separate ZIP uploads (`POST /api/ai/prepareAttachment`, up to 64 MiB) keep their **24-hour** owner-bound upload token lifetime, independent of the preview handle.
- **Reserved usage.** Provisional streaming counts and unconfirmed debits remain held against the user's limits until confirmed by terminal provider usage (searches are counted separately and may incur extra charges). Site request/token limits set to `0` mean unlimited at that layer; provider binding, pause state and permissions are rechecked before each paid request.

## Timing traces and price table

AI jobs record structured timing spans in `ai_job_event` and numeric usage snapshots in `ai_usage.accounting`. Neither stores prompt text, source code, model replies, SQL text, SQL parameters or result rows: SQL measurements keep only query byte length, returned or affected row count, elapsed time and a subtotal for locking statements.

- **`LLMOJ_AI_TRACE_RETENTION`** sets how long `ai_job_event` rows are kept, in whole days from `1` to `90` (default `7`; non-integer or out-of-range values stop startup with the variable's name). A sweep runs every minute and deletes up to 1,000 expired rows per pass. Expiry of trace rows does not delete `ai_usage` ledger rows.
- **`LLMOJ_AI_PRICE_TABLE`** is an optional JSON object with a valid `YYYY-MM-DD` `date`, a three-letter uppercase ISO `currency` (for example `USD`), `models` keyed by `<provider>/<exact-model>` (the configured transport `chat`, `responses` or `anthropic`, a slash, and the exact model ID), and an optional `searchCredit` rate. Model rates are per **1,000,000 tokens** (`input`, `read`, `write`, `output`); `searchCredit` is per individual search credit. Never put API keys or secrets in this variable. Example with invented prices:

  ```json
  {"date":"2026-12-24","currency":"USD","models":{"chat/fixture-v1":{"input":2,"read":0.2,"write":2.5,"output":6}},"searchCredit":0.01}
  ```

- **Unknown usage and costs.** Reasoning tokens are a subset of reported output tokens and are not charged a second time. If the table is missing or invalid, a required rate is absent (`reasoning` inherits `output` when omitted), or a provider omits or contradicts usage counts (including contradictory `total_tokens` or decreasing cumulative poll reports, whose settled high-water marks stay visible with incomplete coverage), the affected total or cost is left unknown (`null`), never counted as zero. A missing traced billable search call or generation (MCP setup calls excluded) likewise leaves tokens and cost unknown. Background response polls carry cumulative snapshots; recovery and cancellation keep the model and dated rates captured when the generation was claimed (`ai_response_checkpoint.pricing`), so legacy handles without a price snapshot stay unpriced. Only retained records are summed, and the provider's bill is what counts.
- **Provider protocols, retention and stored answers.** `responses` always sends `store=false` and supports native `function_call`/`function_call_output`, background recovery and encrypted continuation items when retention allows; `chat` (including DeepSeek thinking preservation) uses `tool_calls` and `stream_options.include_usage`; `anthropic` uses `tool_use`/`tool_result` with exclusive `input`, `cache_read_input_tokens` and `cache_creation_input_tokens`. When native tool capabilities are unverified or retention is `none`, sessions fall back to one validated JSON action per turn (`mode: "action"`) unless `fallback: "refuse"` or a capability is mandatory. Compatibility checks keep only capability outcomes and usage for **7 days** (no reply text). Local encrypted continuations (AES-256-GCM using a key derived from `master.key`, up to **4 MiB**) expire after at most **10 minutes** and are deleted independently of pending reviews or charges. `ai_model_budget` tracks lifetime per-job spend separately from 48-hour rolling `ai_reservation` holds.
- **Task defaults and operator checks.** Default task ceilings (`softTurns`/`turns`/`toolCalls`/`sessions`/`wallSeconds`/`tokens`/`outputTokens`/`reasoningTokens`) are: `solve` `4/12/40/2/900/180000/8192/4096`, `data` `7/24/100/2/2700/400000/12288/6144`, `complete` `10/32/150/3/3600/600000/16384/8192`, `verify` `3/8/30/2/900/120000/8192/4096`, `repair` `2/6/20/1/600/90000/8192/4096`, `extraction` `1/3/6/1/300/56000/8192/2048`, `metadata` `2/9/8/1/540/144000/8192/2048`, `difficulty` `1/6/8/1/360/96000/1536/1024`, `tutorial` `2/6/10/1/600/90000/8192/4096` (each `cost` defaults to `null`). `LLMOJ_AI_AGENT_MAX_TURNS`, `LLMOJ_AI_AGENT_MAX_TOOL_CALLS` and `LLMOJ_AI_MAX_JOB_SECONDS` also cap these rows. Approved-endpoint checks run fresh before every paid call (check requests use the saved owner's endpoint/key/permissions and never accept URLs or keys from the browser; administrators may run confirmed checks for another account, but cannot read or edit another owner's preferences or budgets). For **manual, operator-only** live checks (never in CI), run `node deploy/benchmark/ai/run.mjs --check-provider <responses|chat|deepseek|anthropic> --site-access "$OWNER_JSON" --max-cost USD:0.10` from a trusted terminal after explicit owner consent.
- **Collection limits and clock skew.** Each job trace writes asynchronously through a process-wide FIFO queue (up to 128 pending batches) on a dedicated short-lived database connection outside the main pool (250 ms connect and statement timeouts, 750 ms total write timeout, up to 400 ms flush on shutdown; the TCP transport is destroyed on timeout or abort). Each flush holds up to 64 observations plus a terminal root when needed, and a per-job advisory lock caps stored batches at 128 per job. Excess observations or queue pressure are dropped with omission counts (missing batch ordinals are tracked separately as `sequenceGaps`) rather than blocking a job; a crash or busy queue can lose the unflushed tail. `stateBytes` sums the UTF-8 lengths of the serialized `state` parameters actually bound to checkpoint `UPDATE` statements. Remote queue wait (`remoteQueue`) is measured per lease from each lease's own eligible enqueue or requeue time (`availableAt`) to dispatch; a judge report (`judgeReport`) that never arrives leaves affected physical work unknown and the trace incomplete, while a valid report that arrives late restores completeness and adds its work without replacing accepted results. Backend totals rely on the backend monotonic clock, while judge clocks contribute only breakdowns; keep clocks synchronized between backend and judge hosts.

## Directories, keys and the socket

With `libreoj` as the backend's user and group, an installation has:

| Path | Owner and mode | Notes |
| --- | --- | --- |
| `data/ai` | `libreoj:libreoj`, `0700` | The backend checks the owner and tightens the mode when it starts. |
| `data/ai/master.key` | backend's user, `0600` | A regular 32-byte file with a single link; symbolic links are refused. If encrypted configurations exist but the key is missing, the backend won't start. |
| `data/ai/two-factor.key` | backend's user, `0600` | The same rules. Encrypts authenticator secrets of [two-factor sign-in](Two-Factor-Sign-In.md); created when first needed. If users have authenticator apps set up, a missing key is never replaced and their codes stop working. |
| `data/ai/dataset-v1.key` | backend's user, `0600` | The same rules. Encrypts per-job, per-revision private dataset roots in `ai_dataset_seed` (AES-256-GCM bound to key version, policy version, owner, job, revision and row UUID). Every serving backend needs the same protected key; include it in backups and never delete it while dependent seeds or restore windows remain. |
| `data/ai-generated` | the judge's account and the backend's group (`libreoj-judge:libreoj`), `2750` | Written by the local AI worker, which runs as the judge's unprivileged account; the root sandbox launcher prepares the directory when the judge starts. The set-group-ID bit gives new files the backend's group (`aiRunnerGid`), so the backend can read them. Must be a real directory, not a link. |
| `data/ai-sample-inputs` | `libreoj:libreoj`, `0700` | Written by the backend; the worker checks paths, owners and sizes before reading. |
| `data/judge/ai-runner.sock` | `root:libreoj`, `0660` | Its group is `aiRunnerGid` from `judge.yaml`. It's a local socket, not a network port. |
| AI folders under `backend-archives` | backend's user, `0700` | Temporary; removed when the operation ends. |

Don't fix access problems with `0777`, and don't let a copied `master.key` end up owned by root. When moving a key, keep it with its database, byte for byte, with the same owner and mode, and keep its backups secure. See [AI](AI.md#where-ai-runs-and-where-keys-are-kept).

### Changing a directory

1. Let running AI jobs finish, back up the configuration, and stop the services involved, so that no job uses both the old and the new path.
2. Change the services' environment. For the results directory or the socket, change `judge.yaml` too; for the sample directory, change both services. Create the new directory with the right owner and mode, and move the data it needs.
3. Run `systemctl daemon-reload` and restart the services. Setting the variable in your shell, or `daemon-reload` alone, doesn't change running services.
4. Check that the services are healthy and the directories and socket look right, then try ordinary judging and a small AI job. Never paste keys, configurations, sessions or signed upload links into logs or reports.

For example, to move only the archive workspace to a prepared `/srv/libreoj/backend-archives`, run `sudo systemctl edit libreoj-backend.service` and add:

```ini
[Service]
Environment=HYHOJ_ARCHIVE_WORK_DIRECTORY=/srv/libreoj/backend-archives
```

Once the backend's user can reach that directory and its parents:

```sh
sudo systemctl daemon-reload
sudo systemctl restart libreoj-backend.service
sudo systemctl is-active libreoj-backend.service
```

Use a drop-in like this rather than editing the main unit files, which the configuration scripts rewrite. To change CPUs or judge slots, use [Judge configuration](Judge-Configuration.md); AI settings don't configure CPUs.

## Common mix-ups

| Name | What it is |
| --- | --- |
| `llm.maxTokens`, `maxConcurrentJobs` | Each user's settings on the AI configuration page: the output limit of one request, and how many of their jobs run at once. Not `NODE_OPTIONS`, and not judge slots. |
| Pause, budgets, AI requests at the same time | Site-wide settings in **Site management**, stored in the database; see [AI](AI.md#site-limits). Not environment variables. |
| `aiRunnerSocket`, `aiGeneratedDirectory`, `aiRunnerGid` | Settings in `judge.yaml`; see [Judge configuration](Judge-Configuration.md). |
| `autoOnSave` | Kept for compatibility and always `false`; requests with `automatic: true` are ignored. |
| Browser read and upload time limits | Fixed in the frontend; no variable changes them. |

## Fixed limits

These are fixed in the code; setting variables with similar names has no effect.

| Stage | Limit |
| --- | --- |
| Reading a file in the browser | 60 seconds. A read or permission error is shown, and nothing is uploaded. |
| Starting an import | 30 seconds each for preparing the attachment and starting the job; 120 seconds and one attempt for the ZIP upload. These limits apply only to AI uploads. |
| Model requests | Up to 30 minutes for a generation; 30 seconds for a model list |
| Search and MCP | 60 seconds per request (MCP's initialization, listing and call are separate requests) |
| Connection recovery | Polls every 2 seconds, backing off to 10 seconds after errors; 30 seconds per poll; gives up after 120 seconds without a connection, or 30 minutes after the request started |
| Jobs | 8 running on the site; 100 running or queued per user; 1 to 8 running per user (3 by default); one per problem. The local worker accepts 8 requests and runs 3 pipelines at once, sharing judge slots. |
| Worker socket | Stored requests up to 16 MiB (local seeded delivery frame up to 32 MiB; remote socket envelope up to 64 MiB); terminal verification evidence up to 48 MiB (remote bodies over 4 MiB move to temporary storage with a size and SHA-256 pointer); 32 connections, closed after 30 seconds without a request |
| Result bundle | `results-v1.bundle` up to 16 MiB (12 MiB data + trailer), at most 10,000 members and 1 MiB per member; larger or excess objects upload separately |
| Closed-domain probing | Up to 4,096 validator calls (members and all probes combined), 1,000 members, 4,096 bytes and 128 tokens per input (`validator-neighbours-v1`); full printable ASCII (`!`–`~`) substitutions on every short token, including numeric-looking words |
| Dataset seed retention | Superseded dataset revisions wait at least 90 days (`expiresAt`), stay pinned while referenced by active jobs, executions, manifests or observations, and retire to identity tombstones (`ciphertext = NULL`, `retiredAt` set) |
| Remote completion wakeup | Redis channel `judge-jobs-available` (`ai-finished:<taskId>`) with jittered 4.5–5.5 s fallback polling |
| Worker output and disk | 16 MiB per output file, 256 MiB per sample input (up to 1,000 sample pairs, 8 GiB in total; one immutable verified sample snapshot per attempt is reused across qualifications and final generation, protected by reader leases and swept after 1 day of inactivity every 10 minutes); generation needs 2 GiB of free disk |
| Generation progress writes | Replaceable counter updates coalesce in a 250 ms trailing window (at most 1 active write plus 1 latest counter per phase, up to 32 phases); phase transitions and terminal completion or failure flush immediately |
| Test data checks | At least 64 small inputs (the worker accepts 64 to 1000), one second solution (the worker accepts 1 to 3), 1 to 4 challenge programs, and up to 16 extra counterexamples (the worker accepts 32) |
| Auxiliary programs | 5 seconds and 512 MiB for each run of the small-input generator and the oracle; second solutions and challenges use the problem's own limits |
| Waiting for the worker | Scales with the number of cases and checks, up to 4 hours in total. Not a limit on how long a generated program may run. |
| Temporary results | Kept for 24 hours; cleaned up hourly. Completed `graph` results still waiting to be sealed are retained longer so age alone never discards the only copy (the backend decides local cleanup). Published problem data is stored separately. |
| Budget holds | Kept 48 hours, then deleted; they count only within the last 24 hours |
| Repairs of failed programs | 3 made by the job itself and 8 in all, for the job's life; the same programs run again at most 2 times after infrastructure failures, until you retry |
| Retry and replay reservations | 30-minute SQL lease (`ai_job_action`, using database time); 1 active replay per job and per account (`AI_REPLAY_BUSY`), mutually exclusive with retry, case-count approval and tutorial correction (`AI_JOB_BUSY`) |
| Timing traces | `1` to `90` days retention (default `7`); 64 observations per flush (+ terminal root), 128 pending batches in process memory, 128 stored batches per job; 250 ms connect/statement timeout, 750 ms write timeout, 400 ms shutdown flush; 1-minute sweep deleting up to 1,000 rows per pass; readers load up to 128 batches and 1,000 `ai_usage` rows, returning up to 256 critical-path items, 128 judge operations and 256 spans when expanded |

Browser reads also depend on the operating system: Firefox installed as a Snap couldn't read test files owned by root, while copies owned by the desktop user worked. Use such copies; don't turn off AppArmor or the browser's sandbox.

## Test-only variables

Never set these in production services. They point tests at disposable resources, and the tests write to databases, create problems and jobs, and replace their fixture account's configuration.

| Variable | Purpose |
| --- | --- |
| `HYHOJ_AI_TEST_DB_CONFIG` | YAML file with `services.database` for the `ai-*.mariadb.test.cjs` tests, which use a real database and temporary tables. Point it at a disposable database. Without it, they're skipped. Their ZIP cases need 2 GiB free in the temporary directory (`TMPDIR`). |
| `LLMOJ_AI_BUDGET_TEST_DB_CONFIG` | YAML file with `services.database` for `ai-budget.mariadb.test.cjs`, which needs an empty disposable database |
| `LLMOJ_AI_JOB_ACTION_TEST_DB_CONFIG` | YAML file with `services.database` for `ai-job-action.mariadb.test.cjs`, which needs an empty disposable database (for example `llmoj_test_ai_job_action`) |
| `LLMOJ_AI_SCHEDULER_TEST_DB_CONFIG` | YAML file with `services.database` for `ai-scheduler.mariadb.test.cjs` and `deploy/benchmark/polled-reads.mjs --mariadb`, which need an empty disposable database (for example `llmoj_test_ai_scheduler`) |
| `LLMOJ_AI_MANIFEST_TEST_DB_CONFIG` | YAML file with `services.database` for `ai-manifest.mariadb.test.cjs`, which needs an empty disposable database (for example `llmoj_test_ai_manifest`) |
| `LLMOJ_AI_WORKSPACE_TEST_DB_CONFIG` | YAML file with `services.database` for `ai-sql.mariadb.test.cjs` and `ai-parallel.mariadb.test.cjs`, which need an empty disposable database and must not run at the same time on the same database |
| `HYHOJ_AI_TEST_RESULTS` | Optional JSON results file for some database tests; its directory must exist |
| `HYHOJ_TEST_CONFIG` | Backend YAML for the integration tests: the database name must start with `hyhoj_test_`, the host must be a loopback address, and Redis must be a dedicated non-zero database on loopback (not port 16379) |
| `HYHOJ_TEST_STATE` | JSON file with the integration tests' fixture `users` and `tokens`; keep it private |
| `HYHOJ_TEST_BASE` | The test API's address: loopback HTTP or HTTPS only, without credentials, query or path; ports 2002 and 29533 are refused |
| `HYHOJ_AI_FIXTURE_USER` | The account the mock-provider tests use (`ai_fixture` by default, never `admin`); its configuration is replaced only if it points at the mock at `127.0.0.1:2230` |
| `HYHOJ_TEST_SPJ`, `HYHOJ_TEST_INVALID_INPUT` | `1` turns on the special-judge and invalid-input cases of `ai-integration.test.mjs` |
| `HYHOJ_TEST_EVIDENCE_DIR` | Where `ai-browser.test.mjs` saves screenshots; none are saved without it |
| `BACKEND_ROOT`, `LAN_HOST` | Used by `ai-network-policy.test.cjs` to find the backend's dependencies and pick a local network interface |

Mock providers test protocols and error handling, not the quality of a real service. More test variables are listed in the [development guide](../README-DEVELOPMENT.md#database-tests).

## Sources

[ai-configuration.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-configuration.service.ts), [ai-workflow.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-workflow.service.ts), [ai-artifact-publisher.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-artifact-publisher.service.ts), [ai-crypto.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-crypto.ts), [ai-admission.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-admission.service.ts), [aiRunner.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/aiRunner.ts), [configure-local.py](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/configure-local.py), [configure-judge.py](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/configure-judge.py), [install-support.py](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/install-support.py), [readBrowserFile.ts](https://github.com/houyhlouis/LLMOJ/blob/main/packages/frontend/src/utils/readBrowserFile.ts), [ai-provider.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-provider.ts), [ai-responses.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-responses.ts), [ai-testdata-quality.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-testdata-quality.ts), [aiQuality.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/aiQuality.ts).

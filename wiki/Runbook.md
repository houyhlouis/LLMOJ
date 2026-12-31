# Runbook

[简体中文](Runbook.zh-CN.md) | English | [Wiki home](Home.en.md)

What to do when [doctor](Operations-Configuration.md#doctor) warns or fails, a [metric](Operations-Configuration.md#metrics) crosses its line, or users report a problem. Start with:

```bash
sudo bash /opt/LLMOJ/deploy/doctor.sh
```

Doctor only reads. Each section below names doctor's message, what it means, and what to do. The backend's log (`sudo journalctl -u libreoj-backend --since "1 hour ago"`) has the details of most problems; an error ID a user reports finds its lines (`grep 'ID'`). To ask someone else for help, send them a [diagnostic bundle](#collecting-a-diagnostic-bundle).

## The site is down or not ready

**"The backend doesn't answer"** or **"The backend isn't ready"**
- `sudo systemctl status libreoj-backend` shows whether it runs. If it restarts again and again, read its log.
- **The log says "The database lacks what this release needs"**: the database is older than the code, for example after restoring a backup of an older version. Run the upgrader, or restore a backup that matches the installed version. See [The database at startup](Upgrade.md#the-database-at-startup).
- **The log says the configuration is invalid**: a recent edit to `config/backend.yaml` broke it. Undo it and restart the backend.

**"The backend can't reach the database / Redis / object storage"**: that service is down. See its section below, then check again; the backend reconnects by itself.

**"Nginx doesn't pass requests to the backend"**: `sudo systemctl status libreoj-nginx`. After editing `config/nginx.conf`, test it as [Nginx](Operations-Configuration.md#nginx-confignginxconf) describes before reloading.

**"The certificate … expires in N days"** or **"expired"**: renew it ([HTTPS](HTTPS.md)). Browsers refuse an expired certificate.

**Stopping or restarting the backend** (`systemctl stop`, `systemctl restart`, or an upgrade): the backend shuts down in an orderly way and quickly. It closes open HTTP and judge connections and ends its active lock leases. With several cluster workers (`server.clusters`), each worker gets up to 5 seconds to finish before it is stopped forcefully, and anything still left is forced to exit after 10 seconds. Judges reconnect to the backend by themselves once it is back, and work they hadn't finished is queued again.

## Redis

**"Redis doesn't answer"**: `sudo systemctl status libreoj-redis`. Users are signed out and live updates stop until it's back; queued judging is kept in the database.

**"Redis couldn't write its data to disk"**: the disk is usually full. Free space (see [The server](#the-server)); Redis retries by itself.

**"Redis evicts keys when full"**: set `maxmemory-policy noeviction` in `config/redis.conf`, as installed ([Redis](Operations-Configuration.md#redis-configredisconf)), and restart Redis. Eviction can drop sessions and queued work.

**"Redis has N connections"**: something keeps opening connections. `sudo systemctl restart libreoj-backend` releases them; report it, with the version, because it's a bug.

**`LOCK_LEASE_LOST` in responses or the backend log**: an operation lost the Redis lock that protected it (Redis became unreachable, slow, restarted or evicted the lock, or the backend process paused past the lock's 5-second lease). Each response carries a request ID; search the backend log for that ID to see the cause. Check Redis reachability and latency, whether Redis is evicting keys, the server's memory pressure or swapping, and whether the backend is paused or overloaded. While Redis is unreachable, operations that need a lock fail at once instead of waiting: lock commands time out after 2.5 seconds and aren't queued for a reconnect.

**Pending logouts (`auth.logout.pending` or `SESSION_REVOCATION_UNAVAILABLE`)**: when `POST /api/auth/logout` can't confirm deletion of the session in Redis, the backend records that device's revocation in the `session_revocation` table and logs `auth.logout.pending` in the audit log (confirmed logouts log `auth.logout`; if the database audit write fails, a local backend log entry is written without credential values). Every signed session check — including WebSocket subscriptions — consults `session_revocation` and fails closed with HTTP `503` (`SESSION_STORE_UNAVAILABLE`) when session resolution itself fails. If neither Redis nor `session_revocation` can record the logout, the endpoint returns HTTP `503` (`SESSION_REVOCATION_UNAVAILABLE`) and the browser keeps the local token so the user can retry. Every 30 seconds, a background worker retries idempotent Redis deletion on up to 100 oldest `session_revocation` rows and removes each row once Redis confirms the session is gone.

## Database and object storage

**"MariaDB doesn't answer"**: `sudo systemctl status libreoj-mariadb` and `sudo journalctl -u libreoj-mariadb`. A full disk is the usual cause.

**"MariaDB has N of M connections in use"**: a burst of requests, or queries that don't finish. If it persists, restart the backend, then look for slow queries in its log (`LIBREOJ_SLOW_QUERY_MS`).

**"MinIO doesn't answer"**: `sudo systemctl status libreoj-minio`. Uploads, downloads and judging, which downloads test data, stop until it's back.

**"The database differs from this release's definitions in N ways"**: the backend works with it, but a column is defined differently or an index is missing, so some pages may be slower or a constraint looser. The backend's log names the first ones when it starts. If an upgrade left them, report it with that log.

**"MariaDB named time zones are unavailable. Profile activity uses application time zones"** (or **"Could not check MariaDB named time zones…"**): informational only (`INFO`). Profile activity calendars (`user/getUserDetail`) compute local day boundaries in application code without database zone tables. If a user sees `activityAvailable: false`, check the requested IANA time zone name.

**Request IDs, slow requests and bootstrap failures**: browsers may send their own 36-character RFC variant UUID in `X-Request-Id` (invalid or repeated values are replaced; always check the response header). When a client disconnects or a request takes 60 seconds or more, `libreoj-backend` logs one warning line: `[<requestId>] <route template> <status or client gone> <elapsed>ms` (no headers, query strings or bodies). Bootstrap failures return HTTP 500 `Cache-Control: no-store` plain text with a new ID and log `[<requestId>] Bootstrap response failed (500)`. For audit-log investigations, `user/queryAuditLogs` filters by inclusive `from` and exclusive `until` ISO timestamps with offsets; site administrators can open full `details` on demand via `detailId` (before/after statements are rendered as plain text). On self-evaluation history, HTTP 503 `SELF_EVAL_HISTORY_UNAVAILABLE` means a temporary read failure, not an empty history.

## Judging

**"Judge connections unknown on worker slots …; answering workers report X accepting and Y draining"**: `server.clusters` is enabled in `config/backend.yaml`, and one or more worker metrics ports (`metrics.basePort + slot`) couldn't be read, returned incomplete gauges, or reported a `libreoj_backend_scrape_time_seconds{slot}` timestamp older than 30 seconds. Check that ports `basePort + 1` through `basePort + N` aren't taken by other programs, that `metrics.allowedIps` includes `127.0.0.1`, and check `sudo journalctl -u libreoj-backend` for workers restarting or stalling.

**"All connected judge machines are draining"**: no new submission is judged. On **Judge Machine**, click the play icon (**Resume**) for each machine you're done with.

**"N submissions wait; the oldest for …"**
- **No judge machine is connected** (the `libreoj_judge_clients` metric, or **Judge Machine**): start the judge (`sudo systemctl start libreoj-judge`) or check the remote judges' logs.
- **They're connected but busy**: a rejudge or an AI run may be taking the threads. [Which task comes next](Distributed-Judging.md#which-task-comes-next) explains the order. Add judge slots ([Judge configuration](Judge-Configuration.md#changing-the-number-of-slots)) or a judge machine.

**"N submissions to running contests wait"**: contest submissions come first, so every thread is busy with long tasks. In **Site management** → **Judging**, keep a task thread or two per judge machine for running contests.

**"N judging tasks lost their judge machine"**: a backend process stopped while its judges were working. Their tasks are queued again within about 15 seconds; if the number stays, the backend may be stopping repeatedly: read its log.

**"N judging tasks failed in the last day"**: see **Judge queue** on **Judge Machine** for each task's reason. A task fails after 5 interruptions (for example a submission that crashes the judge) or 10 failures to prepare it (for example missing test data). Its submission shows **System Error**. Fix the cause, then rejudge it. A submission whose judge reports a finished run without all required verdicts fails immediately instead of recording a wrong score: its status is **System Error** (`SystemError`), its score is 0, and its `systemMessage` (and the job's `lastError`, truncated to 255 characters) reads `Invalid submission evidence: <reason>` (such as `Incomplete subtask results`, `Incomplete testcase references`, or `Missing or invalid verdict for ...`); private rejudge candidates stay unpublished. Fix or update that judge, then rejudge the submission.

**"The sandbox image doesn't match"**, **"The judge can't limit …"** or **"judge workspaces aren't mounted"**: the judge's setup changed since it was installed. [Changing the number of slots](Judge-Configuration.md#changing-the-number-of-slots), even to the current number, sets up its workspaces and service again; then run `sudo bash /opt/LLMOJ/deploy/sandbox/self-test.sh`.

**Checking older problems, data pins, custom checkers and hacks (`deploy/judge-inventory.sh`)**: after upgrading an older site or seeing `DATA_VERSION_UNAVAILABLE` or unexpected custom-checker `JudgementFailed` results, run `sudo bash /opt/LLMOJ/deploy/judge-inventory.sh --prefix /opt/LLMOJ` (add `--json` for JSON). It opens one read-only `REPEATABLE READ` transaction ending with `ROLLBACK` — changing no grades or queues and printing no source code, file contents, sessions or user names — and reports `configurations` (invalid subtask point allocations, empty groups, or ambiguous `subtasks: null` test files), `legacyNullPins` and `danglingPins`, `checkerFailures` (`JudgementFailed` on `domjudge`, `qduoj` or `hustoj` checkers), `hackTargets` (missing targets, data versions or retained files, non-Accepted references, or stale in-flight target fingerprints), sorted `affectedProblemIds`, and `notDeterminableFromDatabase`. It exits with `0` when all counts are zero, `1` when findings exist, or `2` (`JUDGE_INVENTORY_UNAVAILABLE`) when it couldn't run. Use `affectedProblemIds` to fix judge settings and rejudge only the affected problems.

**Rising `libreoj_problem_active_data_total{result="stale"}`, `mismatch` or `expired`**:
- **`stale`** means a pointer row's revision no longer matches the current guard signature, sample limit, problem type, version digest or retained row—expected after edits by an older writer during rollback, a changed `problemSamplesToRun`, missing/changed triggers, or direct SQL changes. After an upgrade or newly installed triggers, every pointer is `stale` once; the first admission of each problem repairs it, serialized one at a time per problem.
- **`mismatch`** means a sampled or maintenance check found a difference between the active pointer/retained snapshot digest or its recorded file checksums and the live judging inputs/file registry (or damaged retained JSON). Checksums recorded in a retained data version are compared with the file registry during the cross-check, by `deploy/check-judging-data.mjs`, and before dispatch; a version whose checksum differs is quarantined (`invalid-<id>`) and rebuilt, never used. Mismatches and stale rows log the numeric problem ID only.
- **`expired`** means the problem's **current** test data have missing files (upload them again). Older versions whose files retention cleanup removed are left unchanged—not quarantined—and are refused for rejudging and as Hack targets.
- **What to do:** The backend refreshes trigger metadata every 30 seconds, so a trigger dropped or replaced by hand is noticed only after at most 30 seconds. Change test data and triggers by hand only while the site is stopped. Afterwards, run `LIBREOJ_CONFIG_FILE=/opt/LLMOJ/config/backend.yaml /opt/LLMOJ/runtime/node/bin/node /opt/LLMOJ/deploy/check-judging-data.mjs` (read-only; JSON counts `activeExpired` for current problems with missing files, which exit `1`, and `historicalExpired` for older cleaned-up versions, which are counted only; exits `0` clean, `1` on `activeExpired`, unrepaired discrepancies or errors, `2` setup failure). Re-upload missing files for any `activeExpired` problem, rerun with `--repair` if other discrepancies are reported, rerun read-only until it exits `0`, and then start the site again.

**Missing worker metrics (`libreoj_judge_execution_*`) or `executionStatus` readings**: worker reports are sent every 5 seconds and expire after 15 seconds without updates or on disconnect. Missing gauges for an online judge mean it predates `executionScheduling: 1` (or stopped reporting): drain, update and restart that remote judge for the local reservation policy and metrics.

**Judge capacity table and hints (`capacity/status`, `capacity/hint`)**: on **Judge Machine** → **Judge capacity**, rows with queued tasks and zero compatible judges are moved to the top and highlighted. The sampler runs every 15 seconds and counts only connected judges with a live session heartbeat (within 60 seconds) and capabilities bound to that session; samples expire after at most 30 seconds or when any counted heartbeat hits 60 seconds (an offline judge with no revocation record does not make the sample `unknown`; offline, draining and revoked judges are excluded). `Shared slots` can overlap across task types, so don't add them together; `Tasks waiting` and `Oldest eligible task` count only eligible ready jobs (excluding leases and deferred retries). Legacy judges without capability announcements count for `Submission` only, and 32-bit C/C++ builds require compatible x64 judges. Authors see one-line hints via `capacity/hint` stating how many matching tasks are waiting (no order or timing promise); hints never disable submission. If a file was deleted by retention cleanup, Hacks may return HTTP 400 `HACK_TARGET_DATA_UNAVAILABLE` and self evaluations or rejudges HTTP 503 `DATA_VERSION_UNAVAILABLE` (refresh the problem or result and verify its data version).

**Trigger privilege or MariaDB error `1419`**: if the database lacks `TRIGGER` privilege, or has `log_bin=1` with `log_bin_trust_function_creators=0` and no `SUPER`, initialization and upgrade skip the ten invalidation triggers with a warning; admissions safely fall back to full reconstruction. Check `mysql` grants and verify there are no orphan trigger `DEFINER`s after any logical restore.

## Counts

**"Problem and user counts are … behind"**: count changes are applied within a minute. If they stay behind, read the backend's log, then check and repair them with `deploy/rebuild-statistics.sh` ([Submission and accepted counts](Operations-Configuration.md#submission-and-accepted-counts)).

**Waiting rows in `problem_cleanup` or `contest_score_change`**:
- **`problem_cleanup`** stores retired judge task cancellations (`kind='task'`) and unregistered storage object deletions (`kind='file'`) that still need confirmation. A background worker polls every minute (up to 250 rows per batch), pushes `availableAt` forward by 60 seconds while working so interrupted batches retry safely, and deletes each row once cancelled or discarded. Persistent rows usually mean object storage or the judge queue is unreachable or returning errors; check backend logs for `Problem cleanup deferred`.
- **`contest_score_change`** holds one independent row per official or virtual grade change inside the grade's transaction (with nullable `submitterId` for owner-scoped incremental cache refreshes; `NULL` invalidates the entire scope). Every 10 seconds a background worker folds up to 5,000 committed rows into `contest_score_revision` (`officialRevision`, `virtualRevision`) in a `READ COMMITTED` transaction using `FOR UPDATE SKIP LOCKED` and deletes only the folded rows. Backlogs clear once the database catches up; check backend logs for `Contest score compaction deferred`.
- **`submission_subtask_score`, `submission_detail.scoreInvalidatedAt` and `contest_score_backfill`**: MariaDB marks `scoreInvalidatedAt` on every insert or update to `submission_detail` (including writes from older binaries during rollback), and only the projection writer clears it to `NULL`. Starting 1 second after startup, the background worker resumes an interrupted `contest_score_backfill` pass or rechecks a completed range through the new high ID, locking the checkpoint and up to 32 submissions per `READ COMMITTED` transaction (checking markers in bulk, repairing only dirty or missing rows, 100 ms yield between pages, 10 s retry on errors). Check backend logs for `Contest score backfill deferred`.
- **`contest_grade_generation`, `contest_grade_delta` and `contest_grade_release`**: `contest_grade_generation` lets reviewed rejudge verification run outside publication and submission locks; large reviewed contest rejudges (> 16 results) keep a release pointer in `contest_grade_release` while copying 16 pairs per turn into ordinary tables (advancing past any submission deleted after the release committed). While active, mutating an uncopied grade returns HTTP 409 and starting another batch returns `REJUDGE_IN_PROGRESS`. Check backend logs for `Contest rejudge recovery`.
- **`active_task_file`**: tracks file UUIDs pinned by pending Hack and Self Eval tasks (rebuilt from live task rows in SQL on startup before the first cleanup runs, and released when each task completes, fails, cancels or is replaced).
- **`submission_operation` and `site_operation`**: keep idempotent receipts for 30 days (`submission_operation` covers practice/contest submissions, Hack creation/retries, individual Self Eval runs and keyed `problem-create` requests; `site_operation` covers keyed discussions, replies, teams, new contests and manual AI jobs) and sweep up to 5,000 expired rows per minute per backend. Redis keys (`SubmissionOperation_<ownerId>_<uuid>_<resource>` and the post-commit `contest-score-revision` / `contest-virtual-score-revision` announcements) are advisory only; SQL is authoritative.

## AI

**Recover a blocked import.** Keep the existing draft private. Follow the [job recovery guide](AI.md#when-an-import-stops-after-creating-a-draft). Check source review and any uncertain provider operations first. Run a single reviewed pilot with a separate account or task ceiling under [AI limits](AI-Environment.md). The default `complete` ceiling is 32 turns and 600000 tokens, `data` is 24 turns and 400000 tokens. Lower site and user limits still apply. Check the preview, current file set, scoring and available budget. Confirm that the candidate stays staged until approval. Verify the installed files, samples, independent solution, differential checks, challenge witnesses and both tutorials. Pause expansion on repeated identical failures or unexpected publication.

**Monitor recovery.** `libreoj_ai_authoring_last_day` groups recent projected jobs by engine, workflow and stage. Admitted jobs and summed attempts are separate. Older rows may lack the projection. Baseline and novelty count candidate checks, including repeated qualification. `libreoj_ai_authoring_ratio_last_day` reports baseline share and missing usage share when denominators exist. `libreoj_ai_installed_mean_seconds_last_day` measures admission to staging for installed datasets, excluding approval wait. `libreoj_ai_installed_mean_tokens_last_day` averages reported generation tokens only for installed jobs with complete usage. Inspect `complete_usage_datasets` alongside it. `libreoj_ai_transport_errors_last_day` groups failed polls and searches by status class. A recovered poll error can occur in a successful job.

**Roll back recovery.** Set `LLMOJ_AI_AUTHORING_RECOVERY=0` for new admissions and restart the backend using the normal deployment procedure. Drain affected jobs with a compatible worker. Reconcile pending generations before retrying. Discard unapproved candidates through the job page. For incorrect active data, suspend use and restore the verified previous problem version. Preserve job and approval history.

**"N AI jobs wait"**
- **AI is paused** in **Site management**: resume it when you're ready.
- **The limits are full**: `libreoj_ai_provider_requests{state="waiting"}` grows. Raise **AI requests at the same time** in **Site management**, or wait.
- **The provider fails**: users see the reason on their jobs, and **Usage** on the AI configuration page counts failed requests.

**"The AI runner socket is missing"**: the judge on this server runs AI programs. Start it (`sudo systemctl start libreoj-judge`).

**"The AI job scheduler had N errors"**: read the backend's log; each error type is logged once a minute.

**"N AI requests in the last day had no usage reported"**: the provider doesn't report token usage, so each such request counts against the budgets at its maximum, and accounts reach their limits sooner. Choose a provider or API format that reports usage, or raise the limits.

**Users get "A private or local API address can be used only once a site administrator approves it"** or **"…allows only API addresses a site administrator approved"**: check the address in **Site management** → **AI addresses** → **Addresses in use**, and approve it if it's meant to be used ([Which addresses accounts may use](AI.md#which-addresses-accounts-may-use)).

**An AI job failed at `testdata.candidate-preflight` with `INVALID_SANDBOX_RESPONSE: The runner didn't report how it made its result`** (on the job page, `INVALID_SANDBOX_RESPONSE` shows **"The sandbox response or test-data validation is incomplete."**): a runner built before the qualification-record fix returns results without the complete record of how they were made, and the backend rightly rejects them. That runner still announces the same execution protocol, quality-policy and receipt versions (`9` / `2` / `1`), so it stays eligible: versions don't distinguish an old runner from a fixed one, and an artifact digest is not a commit.
1. Identify the backend and every runner eligible for AI jobs, local and remote: on the web server (`all` or `web`), run `sudo /opt/LLMOJ/runtime/node/bin/node /opt/LLMOJ/deploy/active-revision.mjs --prefix /opt/LLMOJ --json`, confirm it exits `0` with `"status": "verified"`, and compare its 40-character `"commit"` against `git -C /opt/LLMOJ rev-parse HEAD` on every remote judge (don't read `config/install-complete.json`, which records only the initial install and doesn't exist on remote judges; an older running backend without startup `releaseBindingSha256` reports `"status": "unknown"` and `"reason": "unverifiable_running_backend"` until upgraded and restarted). Also check **Deployment identity** on the AI configuration page (the backend's digest and source — `source <commit>` or `source tree <treeSha256>` **(verified)**, **differs from its release manifest**, or **source unknown** — and each judge's **Build** and whether it is **(this server's release)** or **source unknown**) and the **Release** row under **Capacity** on **Judge Machine** (**This server's release** or **Not this server's verified release; its source isn't known**; on a `web`-only server, which has no local judge program digest, remote judges always show the latter in the UI and must be checked with `active-revision.mjs` and `git rev-parse HEAD`). Record each one's digest and source; don't infer what is running from a checkout alone.
2. Update and restart every runner whose commit or digest doesn't match the web server's verified release (for remote judges, see [Updating a remote judge](Remote-Judge.md#updating-a-remote-judge)), or take it out of service until it does. Keep strict validation on; there is nothing to relax.
3. Retry the job with **Review retry** on the job page (**Retry failed step** when test data is withheld or from **My AI jobs**; an empty list of alternative retry modes doesn't disable it). It keeps the job's source and program artifacts, clears generated test data and quality results, and qualifies the existing candidate again. A changed runner may recompile programs, and later steps may call the provider again.
4. Watch the new attempt: it should pass `testdata.candidate-preflight` on an identified, updated runner.
5. Record two outcomes separately: whether `testdata.candidate-preflight` passed (which confirms the defect is fixed in the deployment) and the job's final outcome. Only a completed job means the job recovered; a later, different failure is a new problem to investigate on its own, not the old defect returning. Use **Export diagnostics** on the job page to keep the evidence.

**When a job seems stuck (especially under `LLMOJ_AI_ENGINE=graph`):**
- Open **Technical details** on the job page to confirm the job ID, `engine` (`graph` or `legacy`), attempt, revision and grouped receipt counts, and **Usage and history** for open reservations or provider cancellation status.
- **Restart or lost worker:** operation leases expire after 30 seconds (renewed every 10 seconds) and return to `ready` so a healthy coordinator resumes them without re-dispatching a completed remote final run or stored draft proposal. Provider operations with unknown dispatch acknowledgement stop as `blocked` (`uncertain`) with their reservation held until the owner explicitly retries.
- **Full operation pool:** ready `graph` operations share `model` (`16`/`8`), `judge` (`8`/`4`) and `local` (`8`/`4`) SQL queues (see [AI environment](AI-Environment.md#operation-pools-event-streams-and-collection)), bounded additionally by **AI requests at the same time** in **Site management** and judge slots.
- **Local socket capability:** concurrent local graph jobs require the local judge to advertise `operationWorkspace=1`; a captured isolated job fails closed if the worker loses that capability.
- **Live updates stop or return HTTP 429 (`STREAM_LIMIT`):** check Redis reachability (account leases live in `ai:v2:streams:<ownerId>`, 4 per account across processes, 64 per process) and confirm upstream proxies preserve `X-Accel-Buffering: no`, disable buffering and allow at least 60 s between reads.
- **Deferred cleanup or cancellation:** check backend logs for `AI workspace collection deferred` or `AI cancellation cleanup deferred` (sweeps run every minute; persistent rows usually mean database, storage or judge connectivity issues). Completed `graph` results awaiting sealing are kept beyond the usual 24-hour cache so age alone does not discard them.

**When a compatibility check fails, costs show "Unknown", or `INVALID_SITE_MODEL_POLICY` appears:**
- **Check stuck or busy (`AI_BUSY`):** each account holds one 90-second check claim (`runningUntil`). Wait for it to expire and refresh **AI API Configuration** before starting a new preview.
- **Check fails or stops early:** verify the saved endpoint is allowed (**Site management** → **AI addresses**; `ENDPOINT_NOT_APPROVED` / `PRIVATE_ENDPOINT_BLOCKED`), look for HTTP 429 (stops remaining checks), check whether a numeric reasoning budget is ≥ 128 tokens (skips reasoning and native tool checks), and note that `PROVIDER_MODEL_CHANGED` revokes proof when the provider reports a different model or fingerprint behind the same alias.
- **Cost shows "Unknown" or jobs stop with `AI_PRICE_UNKNOWN`:** check `LLMOJ_AI_PRICE_TABLE` JSON (`date`, uppercase 3-letter `currency`, exact `<provider>/<model>` key, `input`, `read`, `write`, `output`, optional `reasoning`, optional `searchCredit`). Missing rates, decreasing cumulative reports, provisional streaming counts, periods over 2,000 transport rows (`truncated`), or legacy handles saved without `pricing` remain `null` (**Unknown**).
- **`INVALID_SITE_MODEL_POLICY`:** validate `LLMOJ_AI_PROVIDER_RETENTION` (`none`, `continuation` or `background`), `LLMOJ_AI_TASK_BUDGETS` JSON, and numeric `LLMOJ_AI_AGENT_MAX_TURNS`, `LLMOJ_AI_AGENT_MAX_TOOL_CALLS` and `LLMOJ_AI_MAX_JOB_SECONDS` across all backend workers.

**When a Solve and verify job stops:**
- `AI_SOLUTION_DISABLED`: `LLMOJ_AI_AGENT_ENABLED=1` is not enabled on the backend.
- `AI_INDEPENDENT_REQUIRED`: `LLMOJ_AI_VERIFICATION_POLICY=independent` refuses sample-only `solve`.
- `AI_CAPABILITY_UNSUPPORTED`: no single online judge advertises `compoundExecution` and `buildReceipts` (plus `wholeProgram` when captured); verified helper jobs also need `semanticControls` version 1, and verified data packages add `datasetSeeds`, `verificationReceipts`, `protectedSamples`, `sharedQualification`, `filteredQualification`, `selfEvalProbe` and `holdoutExclusion`. Update the judge or verify it is not draining.
- `AI_REVIEW_REQUIRED`: expected stop for an ambiguous statement, solver/oracle disagreement, coverage shortfall (fewer than `max(8, ceil(cases / 2))` distinct token sequences), unstable timing or exhausted repair rounds (max 3).
- `SANDBOX_UNAVAILABLE`: interrupted builds/checks exhausted up to 2 retries on unchanged sources.
- `AI_NO_PROGRESS`, `AI_UNCHANGED_PATCH`, `INVALID_TOOL_CALL`, `AI_PROPOSAL_REQUIRED`: stopped safely without further spending; new paid work requires a fresh estimate and confirmation.
- `AI_SCOPE_CHANGED`, `STALE_REVISION`, `AI_OPERATION_CONFLICT`: problem, settings or source changed, or an operation ID was reused with different input; refresh before confirming again.

**Auditing earlier AI imports (`deploy/ai-import-audit.mjs`)**: to inspect historical import jobs that lack a reviewed `attachmentSelection.digest`, run `node deploy/ai-import-audit.mjs --config /path/to/backend.yaml`. It only reads (`SELECT` access to `ai_job`, `problem` and `problem_file`), scanning in 200-row batches inside a read-only `REPEATABLE READ` transaction ending with `ROLLBACK`. It fetches no file bodies, prints no filenames, performs no automatic remediation, and cannot prove who uploaded or downloaded anything in the past. Output is JSON Lines: one row per flagged or unavailable job (`jobId`, `problemId`, `reasons` such as `ORIGINAL_ZIP`, `ARCHIVE`, `VALIDATION_DATA`, `HELPER_OR_HEADER`, `UNCLASSIFIED` or `PROBLEM_UNAVAILABLE`, `visibility`, `provenance: "unconfirmed"` and `historicalAccess: "unknown"`), followed by `{"counts":{"scanned":...,"flagged":...,"unknown":...}}`. Exit code `0` means no flags, `1` means items need review, and `2` (`IMPORT_INVENTORY_UNAVAILABLE`) means the database was unavailable or the arguments were invalid.

**AI rollout stops, object deletions and rehearsals:**
- **`AI_ROLLOUT_CHANGED`, `AI_POLICY_CHANGED`, `AI_GRAPH_STOPPED`, `AI_AGENT_STOPPED`:** reload both **Site management** → **AI rollout** and the AI limits form before saving again (pause toggles and signal updates also advance the composite revision). Automatic stops latch with no automatic restart and count only engine execution-harness failures affecting at least 3 accounts: investigate the signal counts first, then manually clear the stop with recent authentication.
- **Persistent object deletions and upload holds:** maintenance logs report `checked`, `requested` and acknowledged `deleted` separately. Unconfirmed object deletions retry from 30 s doubling to 1 h with no retry cap discarding them; completed tombstones stay at least 30 days. Uploads being accepted are protected from cleanup by temporary `file_pin` rows (`ai-upload`, 24-hour crash bound) until registration transfers ownership to the job.
- **Disposable rehearsal commands (never run against a live site):** run `UPGRADE_TEST_BASE_COMMIT=965f1b4 node deploy/test/upgrade-audited.mjs --metadata-only`, `UPGRADE_TEST_BASE_COMMIT=965f1b4 python3 -B deploy/test/with-service-fixture.py --audited migration`, `python3 -B deploy/test/with-service-fixture.py --audited migration`, `node --test --test-isolation=none deploy/test/ai-lifecycle-schema.mariadb.test.mjs`, `node --test --test-isolation=none apps/backend/src/ai/ai-job-workspace.mariadb.test.cjs`, `node --test --test-isolation=none apps/backend/src/site-management/registration-settings.mariadb.test.cjs`, and `python3 -B deploy/test/verify-backup.test.py FullCheckTests` (with `LLMOJ_MINIO_BINARY`).

## The server

**Disk space or file entries (inodes) running out**: old upgrade backups in `backups/upgrade` are the usual cause (doctor says how much they take); delete those you no longer need. Then old backups in `backups/` (`backup.sh --keep` deletes them for you), then logs (`sudo journalctl --vacuum-time=30d`).

**Little memory available**: the judge's memory budget ([Judge configuration](Judge-Configuration.md)) and the number of slots decide most of it. Reduce the slots, or add memory.

**"The clock isn't synchronized"**: `sudo timedatectl set-ntp true`. Authenticator codes and session times depend on it.

## Backups

**"No backup was made"** or the latest one is old: doctor checks both encrypted (`*.tar.gz.gpg`) and plaintext (`*.tar.gz`) archives in `backups/`, ordering them by the UTC timestamp in `libreoj-<UTC time>.tar.gz[.gpg]` names (or modification time for renamed copies). Run `sudo bash /opt/LLMOJ/deploy/backup.sh`, and schedule it ([Backups](Operations-Configuration.md#backups) has a nightly timer).

**`verify-backup.sh` reports `partial` (exit `1` with `--strict`) or `failed`**
- **`partial` under `--strict`**: no corruption was found, but verification wasn't complete — for example `.sha256` was missing, `--no-contents` was passed, older files have `sha256 IS NULL` (`objects.hashless > 0`), or MinIO or the Node.js key checker couldn't run on the machine verifying the archive. Run `verify-backup.sh --strict --json` on an installation host with `mariadbd`, `runtime/minio` and `runtime/node/bin/node`, and wait for background file hashing before taking the next backup.
- **"doesn't match its .sha256 checksum"**: the copy is damaged or incomplete. Copy it again, or use another backup.
- **"can't be decrypted"**: import the private key the backup was encrypted for on the machine that verifies.
- **"files are missing from storage"** or **"differ from their recorded content hash"**: the site's storage was already damaged when the backup was made, or the copy was. Check the site's own storage with a new backup; restore the missing files from an older backup that has them.
- **"data/ai/master.key doesn't decrypt"**: the key file doesn't belong to this database. Saved AI settings in a restored site would be unreadable. Find the matching key; users would otherwise have to enter their keys again.
- **"data/ai/dataset-v1.key"** or **"Inconsistent private dataset records"**: `dataset-v1.key` is missing or doesn't decrypt `ai_dataset_seed.ciphertext`, or a row violates `(ciphertext IS NULL) <> (retiredAt IS NOT NULL)`. Restore the matching `dataset-v1.key` (mode `0600`, owned by the backend user) before dispatching AI jobs; investigate inconsistent database rows rather than overwriting them blindly. Strict checks also recompute the SHA-256 digests of pinned `operation` receipts and refuse changed or expired ones.

## Upgrades

**"The upgrade … stopped halfway"**: see [If the upgrade fails](Upgrade.md#if-the-upgrade-fails): fix the cause and run the upgrader again with the same options, or [roll back](Upgrade.md#rolling-back).

## Collecting a diagnostic bundle

Refresh a previously open tab after upgrading. The browser accepts version 2 only. If a download fails, check the status of the single export request and reload matching backend and frontend versions. `libreoj_diagnostic_exports_total` counts audited exports. In the browser, `performance.getEntriesByType("mark")` includes `llmoj.diagnostics.` marks for `requested`, `response-rejected`, `handoff-failed` or `started`. A start records the browser handoff. Confirm the saved JSON file in Downloads before sharing it privately.

To send whoever supports your site what it needs to look into a problem, download a **diagnostic bundle**: **Site management** → **Diagnostic bundle** (site administrators only). It's one JSON file (format version 2, `bundleVersion: 2`) with:

- the site's version, backend artifact digest (`backendBuild`), verified build provenance (`backendProvenance` and full commit in `revision`, or `null` when no commit is verified), Node.js version, platform, uptime and a summary of its non-secret settings;
- the health checks of the database, Redis and storage;
- the judge machines (state, protocol, architecture, capacity, announced judge program digest and provenance) and the judge queue;
- recent unexpected errors of the backend process that answered: their request IDs, times, routes and error classes;
- the AI pause, limits and the status of recent failed AI jobs;
- if you name them, the metadata of particular submissions and AI jobs (including redacted per-role usage `metrics` on AI jobs, or `metricsOmitted: true` when trimmed to fit the bundle size cap).

The `sections` array reports each section's `retentionDays` (`1` for `errors`, otherwise `null`), `limited` and `omitted` counts: `judging` counts machines above 100, `ai` counts failed jobs above 20 plus omitted metric projections, `errors` counts process error totals without retained HTTP detail, and `selected` counts missing IDs plus omitted testcases or metric projections.

Next to each artifact digest, diagnostics (the bundle, **Judge Machine**, and the AI page's **Deployment identity** and **Export diagnostics** download, export version 2 / `exportVersion: 2`) show the source it was built from only when that was verified at build time from `deploy/release-manifest.json` (see [Upgrading](Upgrade.md#release-manifest); from a terminal on the web server, `sudo /opt/LLMOJ/runtime/node/bin/node /opt/LLMOJ/deploy/active-revision.mjs --prefix /opt/LLMOJ --json` checks the manifest, source tree, built artifacts, published frontend files and running backend's startup `releaseBindingSha256`). A digest is never presented as a commit:

- `verified`: the source commit, or the source tree's SHA-256 when upgraded from a trusted local source tree;
- `mismatch`: the files on disk differ from what was recorded when the release was built;
- `unknown`: no manifest or an invalid one, or a modified or unattributed build.

The backend keeps the last 20 verified backend builds in the database (`deployment.buildHistory`), so an older AI job's diagnostic export can name the source of the backend that ran an earlier timeline step; older digest-only entries and entries that have aged out stay `unknown`, while a recorded mismatch stays `mismatch`. For judge machines, provenance shows **This server's release** (`server_release`) only when the judge's announced judge program digest equals this server's verified release, otherwise `unknown`.

It never contains code, test data, inputs or outputs, compiler or checker messages, prompts, passwords, keys or other secrets, even for the submissions and jobs you name. Each download is recorded in the audit log. A user's report with a request ID (see [Using the API](API.md#answers-and-errors)) and the bundle's recent errors can be matched by that ID.

# Upgrading

[简体中文](Upgrade.zh-CN.md) | English | [Wiki home](Home.en.md)

The upgrader installs a newer version of LLMOJ on a server set up by the installer, keeping your configuration and data: accounts, problems, submissions, files, AI settings and keys, judge slots, CPU settings and your own service customizations. It doesn't run the installer again or recreate the administrator.

It tests every database change on a copy of your database before touching the real one, and switches over only during a short maintenance window.

## The changes of December 2026

Summary for administrators of an existing site. Details are linked below.

What changes for visitors and authors:
- Exact decimal weights and single rounding compute subtask and submission scores; decimal weights work in the editor. Historical scores stay as recorded (`deploy/score-inventory.mjs` lists differences).
- Problems can be archived and restored. Deleting a problem shows linked records first and blocks deletion while dependencies exist.
- Submissions, Hacks, Self Eval runs, discussions, replies, teams, new contests and manual AI jobs carry client keys so lost replies do not duplicate work.
- Bilingual statements share samples and standard sections, keep browser drafts, detect concurrent edits by revision, and support translation suggestions.
- Large contest standings keep precomputed subtask scores and page 200 rows at a time; reviewed contest rejudges publish in resumable steps; lists and teams page on the server.
- AI imports start as private drafts with a pre-start preview; statements in the site's Markdown format need no model call; ZIP uploads separate public attachments from private files.
- AI jobs show live progress, per-role models and limits, retry previews and separate stop facts; optional actions add verified data, helper checks and interactive/communication protocol checks.
- Private data stays protected across copies, packages and AI prompts; judges keep room for official submissions.

What happens by itself during the upgrade:
- The upgrader adds only new tables (`ai_job_event`, `problem_statement_revision`, `ai_generated_file`, `problem_active_data`, `ai_verification_receipt`, `ai_dataset_seed`, `active_task_file`, `site_operation`, `submission_subtask_score`, `contest_score_backfill`, `contest_grade_delta`, `contest_grade_release`, `contest_grade_generation`, `ai_session`, `ai_operation`, `ai_operation_dependency`, `ai_artifact`, `ai_model_budget`, `object_deletion`, `file_pin`) and additive columns listed in [Feature upgrades](Community-Upgrade.md).
- Existing records are backfilled from current rows, `problem_active_data` refreshes on first admission, and `submission_subtask_score` fills in the background after startup. Time depends on database size; the upgrader tests the whole migration on a copy first.

Off until switched on:
- `LLMOJ_AI_ENGINE=graph` (default `legacy`): graph execution engine ([AI environment](AI-Environment.md#workflow-switches)).
- `LLMOJ_AI_AGENT_ENABLED=1` (default `0`): independent solutions, verified data, helper checks and interactive/communication jobs ([AI environment](AI-Environment.md#workflow-switches)).
- `LLMOJ_AI_CANDIDATE_PREVIEW=1`, `LLMOJ_AI_REQUIRE_VERIFIED_PROVENANCE=1`, `LLMOJ_AI_DEPENDENCY_RECEIPTS=1`, `LLMOJ_AI_CALIBRATION_SHORTLIST=1` (all default `0`), and per-class rules in **Site management** > **AI rollout** ([AI environment](AI-Environment.md#ai-rollout)).

Before and after:
- Before: check free disk space for the build, backup and database copy. Take a backup that includes `data/ai/master.key`, `two-factor.key` and `dataset-v1.key` ([Backups](Operations-Configuration.md#backups)). Drain remote judges. Fix invalid `LLMOJ_AI_*` settings: switches accept only `0` or `1`, invalid numbers and unknown `LLMOJ_AI_*` names stop startup.
- After: update remote judges first for new AI capabilities ([Distributed judging](Distributed-Judging.md#ai)). Run `deploy/judge-inventory.sh` or `deploy/check-judging-data.mjs` when upgrading an older site ([Runbook](Runbook.md#judging)). Check `doctor` and **AI rollout**.

Compatibility:
- Older judges keep running ordinary judging; new AI requirements stay in `judge_job.requirements` so older judges skip them.
- Older browser tabs cannot lift a pause or overwrite newer AI policy or rollout settings (`AI_POLICY_CHANGED`, `AI_ROLLOUT_CHANGED`).
- Existing API routes remain usable alongside `/api/ai/v2/estimate` and `/api/ai/v2/jobs`.
- Going back keeps the additive schema and is refused while open obligations remain; see [Rolling back](#rolling-back).

## What it supports

- Installations made by the installer, with the `all` or `web` role, using the default service layout and the local MariaDB, Redis and MinIO.
- Changes to the site's code, the judge and the sandbox. On an `all` installation, a changed sandbox or judge is rebuilt and tested before switching over: changes under `apps/judge/native/` (including its built-in checker test harnesses), `apps/judge/CMakeLists.txt` or `apps/judge/vendor/` rebuild the judge's native add-ons and `builtin_checker` and run `test:native`, and changes anywhere under `packages/simple-sandbox/` (including its demo and tests) rebuild `simple-sandbox` and run the host sandbox check (`verify-installed.mjs`), alongside the judge regressions and [self-test](Judge-Configuration.md#sandbox-syscall-filter-and-self-test). Test-only scripts under `deploy/test/` need no new package or database migration.
- Changes to dependencies and the lockfile: see [Dependency changes](#dependency-changes).
- Changes to the sandbox image recipes that leave the recipe of the installed image (the server's architecture) as it is, such as the other architecture's (see [ARM64 servers](ARM64.md#upgrades)). The plan lists them under `rootfsRecipe`.
- The database changes made by LLMOJ's own features, each checked against its exact expected form. See [Feature upgrades](Community-Upgrade.md) for the list.

It refuses:
- installations managed with Git, custom layouts, custom database connections, `EnvironmentFile` overrides of the backend or judge, or custom AI directories;
- database differences it doesn't recognize, and changes to the Node.js and pnpm versions (24.21.0 and 11.13.1; see [Dependencies](Dependencies.md));
- removing or changing values the judge protocol or the database already uses (new values may be added at the end);
- a change to the recipe of the installed sandbox image, which an upgrade keeps;
- changes to the judge's protocol and task files on an installation whose source isn't known to be what was installed: the installer records the source tree it installed, and each completed upgrade the one it deployed. An installation made before this record (before arm64 support) that was never upgraded has neither: upgrade it once to the version it already runs (`--ref` with that commit), then to the new one.

These need a separate, planned migration. Don't get round a refusal by deleting data or reinstalling.

New installations go to `/opt/LLMOJ`; an installation in `/opt/LibreOJ` stays there, so pass `--prefix /opt/LibreOJ`.

## Planning

Download the upgrader and look at its plan first. `upgrade.sh` prints English and `upgrade.zh-CN.sh` Chinese; otherwise they're the same.

```bash
curl -fsSL https://raw.githubusercontent.com/houyhlouis/LLMOJ/main/upgrade.sh -o /tmp/llmoj-upgrade.sh
sudo bash /tmp/llmoj-upgrade.sh --prefix /opt/LLMOJ --plan
```

The script turns `main` into a specific commit before downloading it; use `--ref FULL_COMMIT_SHA` to install a particular commit. The plan checks the installation and lists what will be checked later. It doesn't build anything, copy the database or stop services, so a successful plan isn't a finished upgrade.

## Upgrading

1. Choose a quiet time. Stop new submissions, imports and AI jobs, and wait until all queued and running work has finished, including hacks, Self Eval runs and pretest preparation, and work on remote judges. The upgrader checks the database for running work, but can't stop remote judges for you.
2. Run the upgrader without `--plan`:

   ```bash
   sudo bash /tmp/llmoj-upgrade.sh --prefix /opt/LLMOJ
   ```

   It asks you to type `UPGRADE` to confirm that everything has finished. Without questions, use `--apply --drained` instead; `--drained` is your confirmation that work has stopped, and doesn't stop anything itself.

The upgrader then:
1. takes the maintenance lock, which keeps backups and judge resizing out, and checks the services, free disk space and database preflight (only the ten named judging invalidation triggers are admitted, with exact tables, events, timing and bodies checked before dumping; orphan trigger `DEFINER`s are refused before writes; if `log_bin=1`, `log_bin_trust_function_creators=0` and `SUPER` is absent, new judging triggers are skipped with a MariaDB `1419` risk warning);
2. builds the new version with its own copy of the dependencies, installing the new ones if they changed, checks the files, and checks that the new backend accepts your `config/backend.yaml`;
3. backs up the configuration, the AI master key and the database (portable SQL dumps use `--skip-triggers`, so the target schema application recreates guards under the destination account), loads the backup into a temporary database, and tests every schema and data change there;
4. stops Nginx, the judge and the backend, makes a fresh database backup and checks it again;
5. switches to the new files and applies the database changes;
6. waits up to three minutes until the new backend is [ready](Operations-Configuration.md#liveness-and-readiness) (it reaches the database, Redis and object storage) and checks the local judge, then starts the services that were running before, Nginx last.

After upgrading an older site, you can run `sudo bash /opt/LLMOJ/deploy/judge-inventory.sh --prefix /opt/LLMOJ` (`--json` for JSON; exits `0` when clean, `1` when findings exist, `2` when it couldn't run). It performs one read-only database check and lists `affectedProblemIds` for problems with invalid subtask point totals, ambiguous `subtasks: null` files, legacy null or missing data-version pins, `JudgementFailed` results on `domjudge`, `qduoj` or `hustoj` custom checkers, or broken hack targets, so you can fix settings and rejudge only those problems (see [Runbook](Runbook.md#judging)). To verify `problem_active_data` pointers against current judging inputs, run `LIBREOJ_CONFIG_FILE=/opt/LLMOJ/config/backend.yaml /opt/LLMOJ/runtime/node/bin/node /opt/LLMOJ/deploy/check-judging-data.mjs` (read-only; add `--repair` to fix, then rerun read-only). Update and restart each [remote judge](Remote-Judge.md#updating-a-remote-judge) to match the server's active verified revision before resuming it.

## Following an upgrade

After you type `UPGRADE`, the upgrader shows each of its 17 steps as it starts and finishes, with how long it took; a step this upgrade doesn't need shows as **not needed**. In a terminal, the running step counts its time. Without one (`--apply --drained` in a script, or output into a file), a long step says every minute that it's still running. The website keeps running until step 9, and the upgrader says when it goes offline and when it's back. For example:

```text
[ 6/17] Building the backend: done (1 min 52 s)
[ 7/17] Building the website … 1 min 10 s
```

To follow an upgrade from another terminal, or to see how the last one ended:

```bash
sudo bash /tmp/llmoj-upgrade.sh --prefix /opt/LLMOJ --status
```

Once this version is installed, `sudo bash /opt/LLMOJ/deploy/upgrade.sh --prefix /opt/LLMOJ --status` does the same. It only reads: the step running and for how long, whether the website is online, each step's state and time, and where the logs are. For an upgrade that stopped without finishing, it says whether anything was changed and what to do. [Doctor](Operations-Configuration.md#doctor) names the running step too.

Each upgrade records its progress in its backup directory: `progress.log` lists the steps with their UTC times, and `build.log` has the output of the build and its tests.

If your connection drops, the upgrade goes on: once you've typed `UPGRADE`, losing the terminal doesn't stop it. Connect again and use `--status`. **Ctrl+C** still stops it: before the website goes offline nothing is changed, and afterwards the previous version is put back.

The upgrader won't start while an earlier upgrade that stopped halfway, with the website offline, hasn't been rolled back. It shows the `--rollback` command to run first.

The judge runs as the account `libreoj-judge`, and only its [sandbox launcher](Judge-Configuration.md#the-judges-account-and-its-sandbox-launcher) runs as root. On an `all` installation, the upgrader creates that account before the judge's self-test if it doesn't exist yet. The plan shows it as `judgeAccount`. An account of that name that can log in is refused. A rollback keeps the account; an older judge runs as root and doesn't use it.

Backups and build logs stay in `<prefix>/backups/upgrade/<UTC time>-<random>/`, and the upgrader prints the path. They contain secrets, so keep them private, and delete old ones yourself when you no longer need them; the upgrader never deletes data or backups. After an upgrade completes, it deletes only the build's copy of the dependencies (`staging/node_modules`, about 1 GiB), which nothing uses afterwards, not even a rollback. When the upgrade changed the dependencies, that copy became the installed one instead, and the previous dependencies stay in `previous/node_modules` for a rollback. Upgrade backups from before this version still hold that copy; [doctor](Operations-Configuration.md#doctor) tells you how many. For an upgrade that completed, you can delete it: `sudo rm -rf /opt/LLMOJ/backups/upgrade/<UTC time>-<random>/staging/node_modules`.

The upgrader installs `/etc/systemd/system/libreoj-backend.service.d/90-libreoj-schema-sync.conf`, which sets `LIBREOJ_SCHEMA_SYNC=0` so that the backend never changes the database structure by itself; the upgrader makes those changes explicitly. Your other drop-ins, the Nginx configuration, credentials and judge capacity are left alone.

Settings saved in the site, such as the [registration mode](Registration-Approval.md) and the homepage, are kept.

## Release manifest

Both the installer and the upgrader generate `deploy/release-manifest.json` after building. It's a generated file, not tracked in Git or included in source archives (see [Publishing](Publishing.md#starting-a-new-repository-from-a-source-archive)). During an upgrade, the upgrader writes it in the staged copy before switching, so it switches in together with the code; a rollback (automatic or with `--rollback`) brings back the previous release's manifest, or removes it when rolling back to a release that didn't have one.

The manifest records the build time, the source attribution — the GitHub repository, source commit, archive SHA-256 and source tree SHA-256 when downloaded from GitHub (or the commit and tree SHA-256 for a clean Git checkout, the tree SHA-256 alone for a trusted local source upgrade, and `dirty` or `unknown` for modified, overlaid or unattributed trees) — and the SHA-256 digests of the built artifacts (the backend, the deployed frontend's offline manifest, and the judge program on `all` installations; `web`-only installations record `null` for the judge program). It contains no secrets, credentials or file paths. The backend reads it once at startup to verify the loaded files for [diagnostics](Runbook.md#collecting-a-diagnostic-bundle).

To check the server's currently active verified revision on either an `all` or a `web` installation, run:

```bash
sudo /opt/LLMOJ/runtime/node/bin/node /opt/LLMOJ/deploy/active-revision.mjs --prefix /opt/LLMOJ --json
```

It checks `deploy/release-manifest.json`, the source tree SHA-256, the built backend digest, `public/offline-manifest.json` and every listed published file's size and SHA-256, the local judge program digest (`null` on `web`), and live `/api/health/identity` including the running backend's startup `releaseBindingSha256`. It prints `{status, reason, commit, treeSha256, backendSha256, judgeProgramSha256}` and exits with `0` when `status` is `"verified"`, `1` when `"unknown"` (all identity fields `null`, with `reason` such as `no_manifest`, `locally_modified`, `unverifiable_source`, `unverifiable_artifacts`, `manifest_mismatch`, `unverifiable_running_backend` on older running backends that predate startup release binding, `running_release_mismatch`, `release_changed_during_verification` or `unverifiable`), or `2` on invalid arguments. Unlike `config/install-complete.json` — which is written once at initial installation on `all` (`rootfsId` set) and `web` (`rootfsId: null`) servers, never rewritten by upgrades or rollbacks, and absent on standalone remote judges — `active-revision.mjs` checks what is actually deployed and running now.

## The database at startup

Before it serves anything, the backend compares the database with the tables and columns its version uses, the same comparison the upgrader's schema check makes:

- **Something it needs is missing** (a table or a column): it doesn't start, and its log names what's missing. This happens when a database was restored from an older version, or the code was updated without the upgrader. Upgrade the database with the upgrader, or restore a backup that matches the installed version.
- **A column is defined differently, or an index is missing**: it starts, logs the first differences, and [doctor](Operations-Configuration.md#doctor) warns about them. The site works, though perhaps more slowly or less strictly; tell the project if an upgrade left such a difference.
- **What a newer version added** (columns, indexes): ignored, so a rollback starts as before.

`LIBREOJ_SCHEMA_CHECK=0` in the backend's environment skips the check, for example to export data from a damaged installation. Don't leave it set.

## Dependency changes

When the new version changes `package.json` files, `pnpm-lock.yaml`, `pnpm-workspace.yaml` or `.npmrc`, the upgrader installs the new lockfile (frozen: exactly the locked versions, checked against their hashes) into the build's copy of the dependencies. It downloads the new packages from the npm registry into `<prefix>/runtime/pnpm-store`, so the server needs to reach `registry.npmjs.org`. Only the packages that `allowBuilds` in `pnpm-workspace.yaml` allows run install scripts.

The plan shows the change as `dependencies`: how many packages the new lockfile has and how many it adds and removes, each changed direct dependency of the backend, judge, frontend, judge protocol and sandbox, and the packages allowed to run install scripts (`buildScriptsChanged` says whether that list changed).

With new dependencies, every native add-on is rebuilt and the sandbox check and the judge's self-test run, as for a sandbox change. The new dependencies are switched in with the code, during the maintenance window. A rollback, automatic or with `--rollback`, restores the previous ones from the backup.

The Node.js and pnpm versions can't change this way. An upgrade whose `packageManager` names another pnpm, or whose installer pins another Node.js, is refused. See [Dependencies](Dependencies.md) for the supported versions.

## Upgrading from a local source tree

To upgrade from a complete copy of the source you've reviewed (not a ZIP of changed files), use its own upgrader:

```bash
sudo bash /path/to/LLMOJ/deploy/upgrade.sh \
  --prefix /opt/LLMOJ --source /path/to/LLMOJ --plan
```

Check the `sourceSha256` it reports, then run it again with both `--source` and `--source-sha256 <the 64-digit digest>`. `python3 /path/to/LLMOJ/deploy/upgrade.py --source /path/to/LLMOJ --source-digest` prints the digest without changing anything. The digest shows the tree hasn't changed since you checked it; it doesn't make an unreviewed tree trustworthy.

## If the upgrade fails

- If building or testing on the database copy fails, the site keeps running the old version. The upgrader names the step that failed; the build's output is in `build.log` in the backup directory.
- If switching over fails, the upgrader tries to restore the old files and services. If that also fails, the site stays stopped and the upgrader tells you where its backup is. Never assume the site is fine after an error message.

Fix the cause and run the upgrader again with the same options. Database changes that were already made aren't repeated. Don't delete configuration, keys or the database to retry.

## Rolling back

Stop new work and wait for it to finish again, then give the backup directory the upgrader printed:

```bash
sudo bash /opt/LLMOJ/deploy/upgrade.sh --prefix /opt/LLMOJ \
  --rollback /opt/LLMOJ/backups/upgrade/ACTUAL_BACKUP --drained
```

This restores the old code. It keeps the current database and files, and never loads an old database backup over newer data; database backups are for disaster recovery, which you plan separately.

The upgrader refuses to roll back to a version that can't handle data you now have, because that version would ignore its rules. This applies when the site has teams, solutions, Fake or Hacked submissions, hack reference programs or history, Self Eval data, Strict IOI contests, saved contest options, the new permissions granted or denied, accounts with [two-factor sign-in](Two-Factor-Sign-In.md), a saved registration mode, or registration applications. In those cases fix the new version instead. For example:

- If a registration mode is saved in **Site management** and the old version doesn't have that page, first click **Restore server configuration** and check that the mode in `backend.yaml` is what you want.
- While there are pending or rejected registration applications, an old version could let those people sign in without approval, so rollback is refused. If the upgrade moved old pending or rejected accounts into applications, rollback stays refused even after they're approved.
- While in-flight work remains that the target version can't recover or clean up — pending `session_revocation` rows (older backends wouldn't enforce pending logouts), unexpired 30-minute `ai_job_action` reservations, running contest rejudge batches or dispatched rejudge items, pending or unfinished reviewed contest rejudge candidates, active resumable test-data ZIP or problem-package uploads, unexpired unapplied archive or package inspection plans, or staged/pending AI test-data manifests, pending judge-info cache invalidations or active candidate score comparisons — rollback is refused until that work finishes, is cancelled or discarded, and drains. Rollback is also refused while:
  - any problem is archived (`problem.isArchived = 1`) and the target backend lacks archive enforcement;
  - any `problem_cleanup` row remains and the target backend lacks the cleanup worker;
  - any `submission_operation` receipt (for submissions, Hacks, individual Self Eval runs or keyed `problem-create` requests) is still within its 30-day retention window and the target backend lacks support for those receipts;
  - any `site_operation` receipt (for keyed discussions, replies, teams, new contests or manual AI jobs) is still within its 30-day retention window and the target backend lacks support for those receipts (`dist/common/create-operation.js`);
  - any `contest_grade_release` row remains (a large reviewed contest rejudge is still copying results into ordinary tables) and the target backend lacks release-pointer support (`dist/contest/contest-publication.js`) — wait until copying finishes and `contest_grade_release` is empty first;
  - any AI import with an uploaded attachment whose attachment hasn't been installed yet and whose task is queued, running or failed (failed ones count because their owner can retry them, and an expired upload token doesn't clear this): on the current version, let the task finish, retry it or cancel it before rolling back;
  - any pending change that would let older backend writers run alongside new `evidence.comparisons` JSON (which they could misread and approve inactive comparison failures);
  - any pending or applied reviewed contest rejudge candidate uses the revision-bearing v2 baseline/publication format (`v2:...`) and the target backend lacks `contestCandidateRejudge` version 2 or newer (discard pending candidates and revert applied candidates first, or stay on this release);
  - any `ai_configuration` row stores saved advanced model preferences (its encrypted value starts with the `models1:` prefix) and the target backend lacks preference support (do not strip or overwrite those rows; stay on this release, or have the affected owners click **Use site defaults** and save before rolling back);
  - any unsupported `ai-rollout` rule or stop, unfinished model settings, live leases, receipts, private seeds, live graph data, open model budgets and reservations, live or headerless continuations, bundles, explicit file pins, pending object deletions, or active contest/publication obligations remain (complete or reconcile the named obligation, or stay on the compatible build — never clear a row, remove a key, or restore an old database over later activity). Failed jobs that could still be retried (holding only dormant ready nodes or expired leases) do not hold up a drain, and settled history (fully confirmed ledgers and terminal journal history) may remain on the additive schema during a downgrade.

  Automatic rollback after a failed cutover (including lockfile-only dependency upgrades) also keeps services that were stopped or masked before the upgrade stopped.

With `LIBREOJ_SCHEMA_SYNC=0` left in place, the additive `problem_active_data`, `ai_verification_receipt`, `ai_dataset_seed`, `ai_model_budget`, `ai_session`, `ai_artifact`, `ai_operation` and `ai_operation_dependency` tables, `ai_response_checkpoint.pricing`, `ai_job.clientOperationId`, `ai_job.requestDigest` (`UQ_ai_job_owner_operation`), `submission.judgePriority`, `submission.judgePriorityTaskId` and `judge_job.requirements` columns (added in place with `ALGORITHM=INSTANT` on existing queues; apply the upgrade before starting the new backend) and the ten invalidation triggers remain safely installed across rollbacks: older writers ignore the additions (startup check classifies the extra tables and columns as `extra`, and older code inserts `NULL` and preserves existing values when updating by named columns) while their writes still invalidate pointers. In-flight model generations recovered across an upgrade or restart keep their original checkpoint model, request hash and dated `pricing` snapshot without paying twice; legacy handles without `pricing` remain unpriced. Preserve `ai_model_budget`, `ai_response_checkpoint.pricing` and unreconciled reservations across rollbacks (no new Redis key, dependency or encryption key). Existing jobs without `input.engine` stay readable and finish on `legacy`. **Solve and verify** adds no new database table, column, Redis key, dependency or judge protocol version, but deploy the shared package and updated judges **first** (for `inputIdentity=tokens` and compiler measurements) and keep `LLMOJ_AI_AGENT_ENABLED=0` until the graph schema and capable judges are in place (verified Traditional test-data and helper jobs under the same switch require `semanticControls` version 1, `verifiedTargets` version 1 and `buildReceipts` first, plus `LLMOJ_AI_TESTDATA_MANIFEST=1`; interactive and communication jobs require `protocolExecution: 1` and, for omitted signal checks, `protocolDefaults: 1`; drain them before rolling back). To stop admitting new `graph` jobs without rolling back binaries, set `LLMOJ_AI_ENGINE=legacy` and restart backend workers. On servers with a local judge, update the backend and judge together, because the backend now decides when finished AI result directories can be released. Let jobs started on `LLMOJ_AI_ENGINE=graph` finish or cancel before rolling back to a release that lacks graph support, because the previous version cannot resume or collect `ai_operation`/`ai_artifact`/`ai_session` graph runs. Drain AI jobs that require newer execution features before rolling back a backend, keep `data/ai/dataset-v1.key` on all serving backends, and retain the additive tables, AI state directory and case objects. Do not enable old schema sync or drop the triggers. When upgrading again, use the new release's upgrader (an older upgrader rejects those triggers as custom schema), and note that reinstalling any missing trigger invalidates all existing pointer rows before re-enabling fast hits.

## Redis locks

The reader/writer lock uses new Redis keys (`rwlock-v2:…`) and a new protocol. Old and new backends must not run against the same Redis at the same time. The official upgrader stops Nginx, the judge and the backend before switching code, and does the same on rollback, so a normal upgrade needs nothing extra; keys the old version left behind expire within one lease (5 seconds).

Only a custom installation with several backend servers sharing one Redis needs extra care: stop every old backend before starting a new one, both when upgrading and when rolling back. This same all-writer cutover rule also covers problem archives, SQL contest score revisions, exact submission grades, statement revisions, private test-data classification, candidate comparison waivers, contest score projections (`submission_subtask_score`, `submission_detail.scoreInvalidatedAt`, `contest_score_backfill`), reviewed rejudge publication pointers (`contest_grade_generation`, `contest_grade_delta`, `contest_grade_release`), task file pins (`active_task_file`) and create-once receipts (`site_operation`) — mixed old and new writers could bypass archive rules, leave SQL revisions or subtask projections stale, overwrite statements without revisions, skip `problem.privateTestData` classification, approve inactive comparison failures, miss task file pins during cleanup, or ignore an active `contest_grade_release` pointer. Stop all backend writers, apply the additive schema (including `submission_detail.scoreInvalidatedAt` via `ALGORITHM=INSTANT` and the `problem.privateTestData` backfill) and new code (building `@libreoj/judge-protocol`, backend, judge and frontend), then start the new backends (which backfill `active_task_file` before the first cleanup and resume or recheck `submission_subtask_score` in the background via `contest_score_backfill`, detecting any detail dirtied by older writers during rollback via `scoreInvalidatedAt`); coordinate remote judge rollout separately (the backend computes new submission grades from pinned case evidence on either judge generation, and existing judges handle ordinary requests with conservative evidence fallback; roll judges forward before using independent case retirement). Include `active_task_file`, `site_operation`, `submission_subtask_score`, `contest_score_backfill`, `contest_grade_generation`, `contest_grade_delta`, `contest_grade_release`, `submission_detail.scoreInvalidatedAt` and `contest_score_change.submitterId` in database backups (restore any active `contest_grade_release` together with its private candidate images in `contest_rejudge_candidate_result`). A prior review implementation may reject the new compact published digest as stale, so revert on the current backend. No extra configuration change is needed for this.

## Registration approval migration

When upgrading from the first release with registration approval, the upgrader moves pending and rejected accounts into separate applications. It rehearses this on the database copy first and stops for manual review if any of these accounts has content, permissions, a custom profile or a conflicting username or email. See [Registration approval](Registration-Approval.md#upgrading). Don't upgrade by replacing only the frontend, and don't delete the old review tables.

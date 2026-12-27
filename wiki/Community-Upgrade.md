# Feature upgrades and database changes

[简体中文](Community-Upgrade.zh-CN.md) | English | [Wiki home](Home.en.md)

LLMOJ's features beyond the original LibreOJ, such as teams, solutions, Fake moderation, hacks, Self Eval, Strict IOI, two-factor sign-in, durable judging and test data versions, need changes to the database as well as new code. The [upgrader](Upgrade.md) makes these changes for you. This page lists exactly what it may change, and how to apply the changes on an installation the upgrader doesn't support.

Updating only the web pages doesn't install these features, and turning on automatic schema synchronization (`LIBREOJ_SCHEMA_SYNC`) to migrate an unknown database isn't safe.

## What the upgrader may change

The upgrader accepts only these changes, each in its exact expected form. Anything else (unknown columns, changed types, nullability or defaults, removed or reordered values, or SQL that would delete data) makes it stop.

**Teams**
- Eight tables: `team`, `team_member`, `team_member_group`, `team_resource`, `team_assignment`, `team_file`, `team_invitation` and `team_file_upload` (which tracks space reserved by uploads in progress).
- `file.size` and `team_file.size` grow from `int` to `bigint`, without losing data.
- Every team's space, and the default for new teams (`team.quotaLimit`), becomes 10 GiB (10,737,418,240 bytes).

**Solutions:** `discussion.type varchar(20) NOT NULL DEFAULT 'Discussion'` with the index `IDX_discussion_type`. Existing discussions stay discussions. AI-written posts become solutions only when the AI job's record names both the post and the problem, and the post's author matches.

**Moderation:** `Fake` and then `Hacked` are added at the end of the fourteen existing `submission.status` values, which keep their order. A database that already has `Fake` is accepted.

**Hacks and Self Eval**
- Two hack tables, `hack` and `hack_problem`. A `hack_problem` table from the first hack release gets the nullable `standardContent` column (`longtext`) for the problem's reference code.
- Three Self Eval tables: `self_eval_set`, `self_eval` and `self_eval_quota`.

**Contests:** `contest.rule` grows from `varchar(8)` to `varchar(16)` without losing data, and the nullable `contest.ruleOptions longtext` is added for contest options. Only the rules `noi`, `ioi`, `acm` and `strictioi` are accepted.

**Permissions:** `ViewTeam`, `CreateTeam`, `ManageTeams`, `FakeSubmission`, `ViewHack`, `CreateHack`, `ManageHack`, `CreateSelfEval` and `ManageRegistrationReviews` are added at the end of the permission list; existing values, their order and existing grants are kept.

**Registration approval:** the `registration_application` table; see [Registration approval](Registration-Approval.md#upgrading).

**Two-factor sign-in:** the tables `user_two_factor` and `user_passkey`.

**Durable judging:** the tables `judge_job` and `judge_job_attempt`, and `judge_client.draining` for draining judge machines.

**Test data versions:** the tables `problem_data_version`, `deferred_file_deletion`, `submission_result_history` and `statistics_outbox`, and the nullable `submission.problemDataVersionId`.

**AI budgets:** the table `ai_reservation`.

**AI model budgets and response pricing (`deploy/ai-model-schema.mjs`, `deploy/ai-lifecycle-schema.mjs`):**
- `ai_model_budget`: InnoDB table (`jobId varchar(36)` PK, `ownerId int`, `ledger longtext`) tracking lifetime per-job model/tool/token/cost spend separately from 48-hour rolling `ai_reservation` rows.
- `ai_response_checkpoint.pricing longtext NULL`: stores the model and dated rates captured when a background/recoverable generation was claimed (never synthesized for old rows).

Apply these additive additions before starting backend and judge workers. No new Redis key, dependency, encryption key or required setting is added. Existing unmarked `ai_configuration` rows remain readable; rows saved with owner preferences use the `models1:` prefix outside the encrypted envelope and block rollback to incompatible backends (see [Upgrading](Upgrade.md#rolling-back)). Older judges cannot run compound development checks.

**AI runs on judge machines:** the table `ai_execution` (plus nullable `operationKey char(64)`, `operation varchar(20)` and `collectedAt datetime(3)` added by `deploy/ai-operation-schema.mjs`).

**AI operation graph, artifacts, sessions and job admission keys (`deploy/ai-operation-schema.mjs`):** four additive InnoDB tables (plain IDs, no SQL foreign keys to `ai_job`) plus two nullable columns and one unique index on `ai_job` —
- `ai_session` (`UQ_ai_session_role`, `IDX_ai_session_owner`, `IDX_ai_session_expiry`): model session bindings and continuation references.
- `ai_artifact` (`UQ_ai_artifact_revision`, `IDX_ai_artifact_digest`, `IDX_ai_artifact_object`, `IDX_ai_artifact_operation`, `IDX_ai_artifact_expiry`): immutable server-object metadata (`objectUuid` registered in `file` with size and SHA-256, covered by existing file backup verification).
- `ai_operation` (`UQ_ai_operation_logical`, `IDX_ai_operation_ready`, `IDX_ai_operation_lease`, `IDX_ai_operation_owner`, `IDX_ai_operation_job`, `IDX_ai_operation_expiry`): durable logical operations with leases and fences.
- `ai_operation_dependency` (`PRIMARY (operationId, ordinal)`, `IDX_ai_dependency_upstream`, `IDX_ai_dependency_artifact`): ordered input and upstream dependency edges.
- `ai_job.clientOperationId varchar(36) NULL`, `ai_job.requestDigest char(64) NULL`, and unique index `UQ_ai_job_owner_operation (ownerId, clientOperationId)` (existing `NULL` keys coexist).

Apply this schema before starting new backend workers, and deploy a socket-capable judge (`operationWorkspace=1`) before enabling `LLMOJ_AI_ENGINE=graph` on local workers (upgrade all gateways for durable positive remote stop confirmations). `LLMOJ_AI_ENGINE` defaults to `legacy`. Existing jobs without `input.engine` stay readable and finish on `legacy`. **Solve and verify** (`LLMOJ_AI_AGENT_ENABLED=1`) needs no additional DDL, only this existing schema plus the updated backend and judge deployed together. Let active `graph` jobs finish or cancel before rolling back to a release without graph support; see [Upgrading](Upgrade.md#rolling-back).

**Content hashes and judge runtimes:** the table `judge_runtime`, and the nullable `file.sha256`, `judge_job_attempt.judgeRuntimeId`, `submission.judgeRuntimeId` and `submission_result_history.judgeRuntimeId`. Existing files get their hashes in the background after the upgrade.

**Virtual contest runs:** the table `contest_virtual_participation`.

**Session revocations and AI job action leases:** the tables `session_revocation` and `ai_job_action`.

**Durable and reviewed contest rejudges:** the tables `contest_rejudge_batch`, `contest_rejudge_item`, `contest_rejudge_candidate` and `contest_rejudge_candidate_result`.

**Resumable archive uploads and inspection plans:** the tables `problem_archive_upload` and `problem_archive_plan` (used for both problem test-data ZIPs and scope-`0` problem packages).

**AI test-data manifests and candidate previews:** the tables `ai_testdata_manifest`, `ai_manifest_file` and `ai_candidate_score`.

**Contest questions and announcements:** the tables `contest_clarification`, `contest_clarification_answer` and `contest_clarification_read`.

**AI measurements and accounting:** the table `ai_job_event`, the nullable `ai_usage.accounting longtext` column, and the index `IDX_ai_usage_owner_job_created` on `ai_usage (ownerId, jobId, createdAt, id)` (`deploy/ai-measurements-schema.mjs`). Older readers ignore these additions, and they are kept across rollbacks.

**AI execution receipts and private dataset seeds (`deploy/ai-execution-schema.mjs`):** two additive InnoDB tables with no destructive DDL —
- `ai_verification_receipt`: stores immutable build, correctness, operation and storage receipts (`id`, `jobId`, `operationId`, `kind`, `subjectDigest`, `basisDigest`, `policyHash`, `runtimeHash`, `profileHash`, `attemptId`, `fresh`, `outcome`, nullable `evidenceArtifactId`, `summary`, `createdAt`, nullable `expiresAt`; unique `UQ_ai_receipt_attempt (operationId, attemptId, kind, subjectDigest, basisDigest)`, indexed on `jobId`, subject and expiry).
- `ai_dataset_seed`: stores encrypted 32-byte per-job, per-revision dataset roots (`id`, `jobId`, `ownerId`, `datasetRevision`, `policyVersion`, `keyVersion`, nullable `ciphertext varbinary(128)`, `createdAt`, nullable `expiresAt`, nullable `retiredAt`; unique `UQ_ai_seed_revision (jobId, datasetRevision)`, indexed on `ownerId` and expiry). Superseded revisions expire after at least 90 days, remain pinned while referenced, and retire to identity tombstones (`ciphertext = NULL`, `retiredAt` set).

Before enabling new AI execution policies, install the same protected `data/ai/dataset-v1.key` on all serving backend hosts and update or drain judges so compatible peers advertise the optional capabilities (`buildReceipts`, `verificationReceipts`, `protectedSamples`, `sharedQualification`, `filteredQualification`, `holdoutExclusion`, `datasetSeeds`, `generatorReplay`, `wholeProgram`, `selfEvalProbe`, `resultBundle`). Drain jobs requiring newer features before rolling back a backend, and retain both tables, the AI state directory and case objects in backups.

**Grades, score revisions, problem archiving/cleanup and submission receipts (`deploy/submission-integrity-schema.mjs`):** five additive changes with no destructive DDL or historical backfill — `contest_score_revision` (`contestId`, `officialRevision`, `virtualRevision`), `contest_score_change` (`id`, `contestId`, `isVirtual`, indexed on `(contestId, isVirtual)`), `problem.isArchived tinyint NOT NULL DEFAULT 0`, `problem_cleanup` (`kind`, `uuid`, `availableAt`, indexed on `availableAt`) and `submission_operation` (`ownerId`, `operationId`, `resource`, `digest`, `acceptedAt`, `submissionId`, indexed on `acceptedAt`). Include these four new tables in database backup and restore checks together with still-owned storage objects.

**Statement revisions, private test-data classification and generated-file history (`deploy/problem-authoring-schema.mjs`):** three additive changes — the InnoDB table `problem_statement_revision` (`problemId int NOT NULL` primary key, `revision bigint NOT NULL`, `digest char(64) NOT NULL`, `updatedAt datetime(3) NOT NULL`, with foreign key `FK_problem_statement_revision_problem` to `problem(id)` `ON DELETE CASCADE`), the nullable column `problem.privateTestData tinyint NULL`, and the InnoDB table `ai_generated_file` (`problemId int NOT NULL`, `sha256 char(64) NOT NULL`, primary key `(problemId, sha256)`, with foreign key `FK_ai_generated_file_problem` to `problem(id)` `ON DELETE CASCADE`). `ai_generated_file` records, for each problem, the SHA-256 of every file that an AI task generated, keeping generated test files private even after they are renamed, uploaded again or used as hidden samples. While writers are stopped, the upgrade fills `ai_generated_file` from the data that is still there: kept manifests, registered manifest files, earlier data versions and stored corpora (files that no longer appear anywhere can't be reconstructed). The `problem.privateTestData` backfill first marks `NULL` or `0` rows whose current `problem_file` entries or `problem_data_version` snapshots carry managed names (`sample-managed-`, `ai-managed-` or `original-<UUID>.zip`, ignoring case and `__`-flattened paths), then classifies remaining `NULL` rows from approved `ai_testdata_manifest` rows and historical `ai_job` receipts (existing private classifications are never cleared). Old `problem` rows need no `problem_statement_revision` backfill. Include `problem_statement_revision`, `problem.privateTestData`, `ai_generated_file`, `ai_job`, `ai_testdata_manifest`, `ai_observation`, audit logs and stored objects together in backups.

**Ordinary judging pointers, admitted priorities and invalidation triggers (`deploy/judging-schema.mjs`):** additive changes with no destructive DDL —
- the InnoDB table `problem_active_data` (`problemId int NOT NULL` primary key, `versionId int NOT NULL`, `digest char(64) NOT NULL`, `revision char(64) NOT NULL`, `generation bigint NOT NULL`, foreign key `FK_problem_active_data_problem` to `problem(id)` `ON DELETE CASCADE`);
- two nullable columns on `submission`: `judgePriority double NULL` and `judgePriorityTaskId varchar(36) NULL` (storing the admitted priority and binding it to the current task ID so queue recovery keeps it even after a contest ends; unmarked operations retain the historical medium fallback);
- one nullable column on `judge_job`: `requirements varchar(255) NULL` (sorted comma-separated task requirements such as 32-bit C/C++ builds, added in place with `ALGORITHM=INSTANT` on existing queues; an engine that cannot add it instantly refuses instead of rebuilding the table);
- ten MariaDB `AFTER` triggers: nine `AFTER INSERT/UPDATE/DELETE` triggers on `problem_judge_info`, `problem_sample` and `problem_file` (`TestData` rows only), plus one `AFTER UPDATE` trigger (`invalidate_problem_data_version_update`) on `problem_data_version`. They clear `problem_active_data.revision` for affected problems (including both sides of a move) whenever a writer doesn't publish a replacement or an out-of-band edit touches a retained version.

Creating the triggers requires the `TRIGGER` privilege. When binary logging is enabled (`log_bin=1`) with `log_bin_trust_function_creators=0` and no `SUPER`, creating them risks MariaDB error `1419`, so initialization and schema planning warn and skip new triggers without changing global logging policy. Without the triggers (or if any definition, count or creation timestamp is missing, modified or expired during the startup/30-second refresh), the backend reconstructs judging data on every admission instead of using the fast pointer.

Stop all old backend writers and workers before applying the schema and switching code: build `@libreoj/judge-protocol` before the backend and judge (and regenerate the frontend client from the built backend), then start matching versions together. Existing judges still handle ordinary requests with conservative evidence fallback; roll judges forward before using independent case retirement, and drain, update and restart every remote judge for the local reservation policy, reduced file checks and `executionScheduling: 1` metrics.

**Task file references and create-once receipts (`deploy/site-projection-schema.mjs`):** two additive InnoDB tables with no destructive DDL and no new indexes on old tables —
- `active_task_file` (`uuid char(36)`, `taskId char(36)`, primary key `(uuid, taskId)`, index `IDX_active_task_file_task (taskId)`): tracks files pinned by waiting Hack and Self Eval tasks. On startup before the first cleanup runs, the backend rebuilds references idempotently in SQL (`JSON_TABLE`) from `hack`, `self_eval` and `self_eval_set`.
- `site_operation` (`ownerId int`, `operationId char(36)`, `action varchar(16)`, `digest char(64)`, `recordId varchar(36)`, `acceptedAt datetime(3)`, primary key `(ownerId, operationId, action)`, index `IDX_site_operation_age (acceptedAt)`): stores 30-day create-once receipts for discussions, replies, teams, new contests and manual AI jobs (no foreign-key cascade).

**Persistent object deletions and explicit file pins (`deploy/object-deletion-schema.mjs`):** two additive InnoDB tables for durable object cleanup (the **AI rollout** rules and global pause reuse the existing settings table under `ai-rollout` and `ai-policy`, requiring no schema change) —
- a persistent object deletion queue recording `storage`, UUID or SHA-256 prefix, exact key, file hash, attempt, decimal fence, eligibility, lease, category and completion time. A worker wakes every 30 s (up to 250 rows, 120 s lease), rechecks registrations and pins under lock, backs off from 30 s to 1 h with no retry cap discarding unconfirmed work, and retains completed tombstones for at least 30 days. Maintenance logs report `checked`, `requested` and acknowledged `deleted` counts separately;
- an explicit file pin table (`pinFile` / `releaseFilePins`) protecting files in active sessions, uploads and artifacts until explicitly released (expiry is for review, never an automatic release).

Stop old backend writers before applying these tables and starting new writers or cleanup workers (do not mix old and new cleanup workers).

**Contest score projections and stepped rejudge publication (`deploy/contest-score-schema.mjs`):** five additive InnoDB tables (with four cascading foreign keys), one instant nullable column on `submission_detail`, plus one nullable column on existing `contest_score_change` tables (already included in `CREATE TABLE` on fresh installs) —
- `submission_subtask_score` (`submissionId int` primary key, FK `FK_subtask_score_submission` → `submission(id)` `ON DELETE CASCADE`, `versionId int NULL`, `taskId varchar(36) NULL`, `fence int NULL`, `resultDigest char(64)`, `status varchar(32)`, `grade longtext`, `updatedAt datetime(3)`): stores one narrow lossless subtask grade projection per current contest verdict.
- `submission_detail.scoreInvalidatedAt datetime(3) NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)` (added with `ALGORITHM=INSTANT`; engines that cannot add it instantly refuse): MariaDB automatically sets a non-`NULL` marker on any detail insert or update — including writes from an older backend during rollback — and only the projection writer clears it to `NULL`.
- `contest_score_backfill` (`id int` primary key, `lastId int`, `throughId int`): singleton checkpoint for the background backfill (starts 1 second after startup, resumes an interrupted pass or rechecks a completed range through the new high ID, locks at most 32 submissions per `READ COMMITTED` transaction, yields 100 ms between pages, retries failures after 10 seconds).
- `contest_grade_generation` (`contestId int` primary key, FK `FK_grade_generation_contest` → `contest(id)` `ON DELETE CASCADE`, `token char(36)`): generation token letting reviewed rejudge verification run outside publication and submission locks; any grade, setting, slot, virtual run or release change deletes it under a contest lock.
- `contest_grade_delta` (`batchId int`, `submissionId int`, primary key `(batchId, submissionId)`, FK `FK_grade_delta_candidate` → `contest_rejudge_candidate(batchId)` `ON DELETE CASCADE`, `originalHash char(64)`, `judgedHash char(64)`, `prior longtext`, `judged longtext`): compact prepared pairs for large reviewed contest rejudges.
- `contest_grade_release` (`contestId int` primary key, FK `FK_grade_release_contest` → `contest(id)` `ON DELETE CASCADE`, `batchId int`, `actorId int`, `action varchar(6)`, `activatedAt datetime(3)`, `lastId int`): single release pointer while copying more than 16 reviewed results into ordinary tables.
- `contest_score_change.submitterId int NULL`: records the affected submitter for owner-scoped incremental cache updates (`NULL` invalidates the entire scope).

Stop and drain old backend writers before activating the schema and workers; avoid running different writer versions concurrently (older writers during rollback automatically dirty changed `submission_detail` rows via `scoreInvalidatedAt`, so a subsequent upgrade detects and repairs them without erasing projections). A prior review implementation may reject the new compact published digest as stale, so revert on the current backend. Include `active_task_file`, `site_operation`, `submission_subtask_score`, `contest_score_backfill`, `contest_grade_generation`, `contest_grade_delta`, `contest_grade_release`, `submission_detail.scoreInvalidatedAt` and `contest_score_change.submitterId` in backups, and restore any active `contest_grade_release` together with its private candidate images (`contest_rejudge_candidate_result`).

Existing IDs, replies, accounts, problems and submitted code are never changed. When MariaDB rebuilds an index around a known change, the upgrader checks the index's definition first and never drops anything.

### Judge changes

Changes to the judge and its protocol are accepted when they only add things; see [Upgrading](Upgrade.md#what-it-supports). The first move from the original judge to the one with hacks and Self Eval is a special case: the exact files allowed are listed with their old and new hashes in `deploy/community-runtime-contract.json`, whose own hash is fixed in the upgrader. It's done automatically only for the `all` role. On a `web` installation the upgrader refuses it, because remote judges must be updated in step with the site; update them first, with the same version.

## Installations the upgrader doesn't support

For a custom installation, `deploy/migrate-community-features.mjs` applies the same checked changes to the database. It connects only to the database: it doesn't start the backend or any service, make backups or switch code. It needs an existing database; new installations get theirs from the installer.

1. Get the complete source of the version you're installing and build it:

   ```bash
   pnpm install --frozen-lockfile
   pnpm build:artifacts
   pnpm --filter @libreoj/judge run check-types
   pnpm --filter @libreoj/backend run build
   pnpm --filter @libreoj/frontend run build
   ```
2. Check the database (this changes nothing):

   ```bash
   node deploy/migrate-community-features.mjs \
     --root /path/to/complete-source \
     --config /path/to/instance/config/backend.yaml
   ```
3. Stop new work and wait for all judging, hacks, Self Eval runs, pretest preparation and AI jobs to finish, including on remote judges. Stop the backend and back up the database and configuration. Try the next step on a copy of the database first.
4. Apply the changes:

   ```bash
   node deploy/migrate-community-features.mjs \
     --root /path/to/complete-source \
     --config /path/to/instance/config/backend.yaml --apply --drained
   ```

   `--drained` is your confirmation that work has stopped. The database account needs permission to change tables; its password is never printed.
5. Start the new backend with `LIBREOJ_SCHEMA_SYNC=0`, publish the matching frontend and judge, and check the contest rules, permissions, teams, solutions, moderation, hacks and Self Eval before opening the site again.

`deploy/teams-migration.sql`, `deploy/solutions-migration.sql` and `deploy/fake-migration.sql` are kept for review. They cover only the first three features, not the later tables, statuses, permissions and contest columns, and running them by hand skips the backups and checks.

## Running it again and rolling back

Running the upgrader or the helper again is safe: once everything is applied, there's nothing left to do. If a database doesn't match, investigate rather than deleting tables, reordering values or recreating accounts.

Rolling back to code without one of these features is refused while data that depends on it exists, so that private team content isn't exposed, moderation isn't undone and saved denials aren't ignored. Specifically:
- data for teams, solutions, moderation, reference code, hacks, Self Eval, Strict IOI or the new permissions;
- reference code that uses its own input and output file names, which older code would replace with the contest's;
- 10 GiB team space or uploads in progress, which the older upload code can't handle; finish or cancel uploads first;
- files larger than 2 GiB, which don't fit the older file size columns;
- pending `session_revocation` rows, unexpired `ai_job_action` reservations, running contest rejudge batches or dispatched rejudge items, pending or unfinished reviewed contest rejudge candidates, active resumable test-data ZIP or problem-package uploads, unexpired unapplied archive or package inspection plans, or staged/pending AI test-data manifests, pending judge-info cache invalidations or active candidate shadow comparisons (finish, cancel or discard that work and wait for pending revocations and leases to drain first);
- archived problems (`problem.isArchived = 1`), waiting `problem_cleanup` rows, unexpired `submission_operation` receipts (within 30 days, covering submissions, Hacks, individual Self Eval runs and keyed `problem-create` requests), unexpired `site_operation` receipts (within 30 days, covering keyed discussions, replies, teams, new contests and manual AI jobs), any remaining `contest_grade_release` row (wait for publication copying to finish and empty the table before rolling back to a reader without release support), any AI import with an uploaded attachment whose attachment hasn't been installed yet and whose task is queued, running or failed (failed ones count because their owner can retry them, and an expired upload token doesn't clear this; on the current version, let the task finish, retry it or cancel it), or pending/applied reviewed contest rejudge candidates in v2 revision-bearing format (`v2:...`) when the target backend lacks support for them (`contestCandidateRejudge` below version 2). Do not run older backend writers alongside new ones or older attachment workers on those import jobs (older writers could approve inactive comparison failures).

`problem_active_data`, `submission.judgePriority`, `submission.judgePriorityTaskId`, `judge_job.requirements` and the ten invalidation triggers can stay in place on rollback with `LIBREOJ_SCHEMA_SYNC=0`: earlier writers ignore the new table and columns (inserting `NULL` and preserving existing `requirements` values on named-column updates) while their writes still invalidate pointers. Do not drop the triggers or turn old schema sync on; use the new release's upgrader when upgrading again, since an older upgrader rejects those triggers as custom schema.

Repair the new version instead. Old database backups are never loaded over current data, and the setting that stops the backend changing the database stays in place.

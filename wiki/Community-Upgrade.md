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

**AI runs on judge machines:** the table `ai_execution`.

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
- archived problems (`problem.isArchived = 1`), waiting `problem_cleanup` rows, unexpired `submission_operation` receipts (within 30 days, covering submissions, Hacks, individual Self Eval runs and keyed `problem-create` requests), any AI import with an uploaded attachment whose attachment hasn't been installed yet and whose task is queued, running or failed (failed ones count because their owner can retry them, and an expired upload token doesn't clear this; on the current version, let the task finish, retry it or cancel it), or pending/applied reviewed contest rejudge candidates in v2 revision-bearing format (`v2:...`) when the target backend lacks support for them (`contestCandidateRejudge` below version 2). Do not run older backend writers alongside new ones or older attachment workers on those import jobs (older writers could approve inactive comparison failures).

`problem_active_data`, `submission.judgePriority`, `submission.judgePriorityTaskId`, `judge_job.requirements` and the ten invalidation triggers can stay in place on rollback with `LIBREOJ_SCHEMA_SYNC=0`: earlier writers ignore the new table and columns (inserting `NULL` and preserving existing `requirements` values on named-column updates) while their writes still invalidate pointers. Do not drop the triggers or turn old schema sync on; use the new release's upgrader when upgrading again, since an older upgrader rejects those triggers as custom schema.

Repair the new version instead. Old database backups are never loaded over current data, and the setting that stops the backend changing the database stays in place.

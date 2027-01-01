# Environment variables and maintenance scripts

[简体中文](Environment.zh-CN.md) | English | [Wiki home](Home.en.md) | [Configuration overview](Configuration.md)

Variables are grouped by what reads them. The old prefixes `LIBREOJ_`, `HYHOJ_` and `OJ_` are still in use; don't rename them.

Setting a variable in your shell doesn't affect a running service. To change a service's environment, add a systemd drop-in, run `systemctl daemon-reload` and restart the service (see [Operations](Operations-Configuration.md#systemd-services)). Don't paste secret values into bug reports or logs.

## Services

| Variable | Meaning |
| --- | --- |
| `LIBREOJ_CONFIG_FILE` | Path of the backend's YAML file (required); `<root>/config/backend.yaml` when installed |
| `LIBREOJ_JUDGE_CONFIG_FILE` | Path of the judge's YAML file (required); `<root>/config/judge.yaml` when installed |
| `LIBREOJ_JUDGE_LOG_LEVEL` | Judge log level: `error`, `warn`, `info` (default) or `debug` |
| `LIBREOJ_SCHEMA_SYNC` | Whether the backend may change the database structure when it starts. Installed services never do this unless it's exactly `1`; `0` turns it off everywhere. Installations create the database with `deploy/initialize-schema.mjs`, and the [upgrader](Upgrade.md) applies checked changes and sets this to `0`. Don't turn it on to get round the upgrader's checks. |
| `LIBREOJ_SCHEMA_CHECK` | `0` skips the backend's [check of the database at startup](Upgrade.md#the-database-at-startup), which otherwise refuses a database lacking tables or columns its version needs. For emergencies only. |
| `LIBREOJ_LOG_SQL` | Log every SQL query. Any non-empty value turns it on, even `0` or `false`; remove the variable to turn it off. |
| `LIBREOJ_SLOW_QUERY_MS` | Log SQL queries that take at least this many milliseconds, without their parameters; `1000` by default. At most 10 are logged a minute; [metrics](Operations-Configuration.md#metrics) count all of them. |
| `NODE_ENV` | `production` in the installed services, which also makes the backend log only warnings and errors |
| `NODE_OPTIONS` | `--max-old-space-size=512` in the installed services and `2300` for builds: the Node.js heap size in MiB, not the total memory of the process or of programs it runs |
| `UV_THREADPOOL_SIZE` | Judge thread pool, at least twice the number of judge slots plus two; the judge configuration sets it. See [Judge configuration](Judge-Configuration.md). |
| `TMPDIR` | `<root>/data/tmp` for the backend; must be writable by `libreoj` |
| `PATH` | The services use the installation's own Node.js (`<root>/runtime/node/bin`) first, which may differ from the one in your shell |
| `LLMOJ_CONTEST_REJUDGE_CANDIDATES` | `1` turns on [reviewed contest rejudges](Contest-Rules.md#reviewed-contest-rejudges) (shadow judging with grade and rank-change previews, publish, discard and revert); `0` (the default) leaves only direct durable contest rejudges enabled. Set it identically on every backend worker. |
| `LLMOJ_CONTEST_CLARIFICATIONS` | `1` turns on built-in [contest questions and announcements](Contest-Rules.md#questions-and-announcements); `0` (the default) omits `clarifications` from `contest/detail` and refuses clarification endpoints with `CLARIFICATIONS_DISABLED`. Set it identically on every backend worker. |
| `LIBREOJ_MIGRATION_CONFIG_FILE` | Makes the backend run the one-off migration from old LibreOJ instead of serving the site; see [below](#migrating-from-old-libreoj) |

The AI directory variables (`HYHOJ_AI_STATE_DIR`, `HYHOJ_AI_GENERATED_DIR`, `HYHOJ_AI_SAMPLE_INPUTS_DIR`, `HYHOJ_AI_RUNNER_SOCKET`, `HYHOJ_ARCHIVE_WORK_DIRECTORY`, `HYHOJ_AI_PRIVATE_HOSTS`), the AI tracing and pricing variables (`LLMOJ_AI_TRACE_RETENTION`, `LLMOJ_AI_PRICE_TABLE`), the AI engine, workspace and retention variables (`LLMOJ_AI_ENGINE`, `LLMOJ_AI_ARTIFACT_RETENTION`, `LLMOJ_AI_WORKSPACE_QUOTA`, `LLMOJ_AI_AGENT_MAX_TURNS`, `LLMOJ_AI_MAX_JOB_SECONDS`, `LLMOJ_AI_AGENT_MAX_TOOL_CALLS`, `LLMOJ_AI_PROVIDER_RETENTION`, `LLMOJ_AI_TASK_BUDGETS`, `LLMOJ_AI_AGENT_MAX_CONTEXT`, `LLMOJ_AI_AGENT_ENABLED`, `LLMOJ_AI_VERIFICATION_POLICY`, `LLMOJ_AI_URL_IMPORT_JUDGES`), the AI test-data publication and delivery switches (`LLMOJ_AI_TESTDATA_MANIFEST`, `1` by default; `LLMOJ_AI_CANDIDATE_PREVIEW`, `0` by default; `LLMOJ_AI_RESULT_BUNDLE`, enabled unless `0`; `LLMOJ_AI_REMOTE_PROMOTION`, enabled unless `0`) and the per-job AI workflow switches (`LLMOJ_AI_DISPATCH_IDENTITY`, `LLMOJ_AI_PROJECT_PROMPTS`, `LLMOJ_AI_TUTORIAL_SCORING`, `LLMOJ_AI_COMPACT_CALIBRATION`, `LLMOJ_AI_CALIBRATION_SHORTLIST`, `LLMOJ_AI_BOUNDED_SOURCE_REVIEWS`, `LLMOJ_AI_SOURCE_REVIEW_BYTES`, `LLMOJ_AI_WHOLE_PROGRAM`, `LLMOJ_AI_BUILD_RECEIPTS`, `LLMOJ_AI_DEPENDENCY_RECEIPTS`, `LLMOJ_AI_VERIFICATION_RECEIPTS`, `LLMOJ_AI_SHARED_QUALIFICATION`, `LLMOJ_AI_DEVELOPMENT_CASES`, `LLMOJ_AI_DATASET_SEEDS`, `LLMOJ_AI_REQUIRE_VERIFIED_PROVENANCE`, `LLMOJ_AI_EXECUTION`) are described in [AI environment](AI-Environment.md).

The registration mode chosen in **Site management** is stored in the database, not in an environment variable; see [Registration approval](Registration-Approval.md).

## Installer and configuration scripts

These are read by the installer and the scripts that generate configuration. They never change configuration that already exists.

| Variable | Meaning |
| --- | --- |
| `HYHOJ_ROOT` | Installation directory for the configuration scripts and backups; `/opt/LLMOJ` by default. Setting it doesn't move an installation. |
| `NODE_BINARY` | Node.js used by the scripts; `<root>/runtime/node/bin/node` by default |
| `HYHOJ_PORT` | The site's port; `80` by default |
| `HYHOJ_PUBLIC_ORIGIN` | The site's public address; the installer passes the one you chose |
| `OJ_LISTEN_ADDRESS` | `0.0.0.0` (default) or `127.0.0.1` |
| `OJ_INSTALL_ROLE` | `all` (default) or `web`. It can't switch an existing installation to another role. |
| `OJ_SITE_NAME` | Site name for a new `backend.yaml` and for the frontend build; `LLMOJ` by default |
| `OJ_JUDGE_REMOTE` | `1` to configure a remote judge; `0` by default |
| `OJ_JUDGE_SERVER` | The site's address, for a remote judge (required) |
| `OJ_JUDGE_KEY_FILE` | Absolute path of the remote judge's key file, owned by root with mode `0600` (required) |
| `OJ_JUDGE_SLOTS` | Number of judge slots for a new `judge.yaml`. Without it, the automatic number is used (see [Installation](Installation.md#choosing-the-number-of-judge-slots)); `0` isn't accepted here. `HYHOJ_JUDGE_SLOTS` is an older name, read only when `OJ_JUDGE_SLOTS` isn't set. |
| `LLMOJ_INSTALL_LANG` | Language of the installer's messages: `zh-CN` for Chinese, anything else for English. `install.sh` and `install.zh-CN.sh` set it. |
| `LLMOJ_LANG` | Language of the upgrade and resize scripts' messages: `zh-CN` for Chinese, anything else for English. The `.zh-CN.sh` entry scripts set it to `zh-CN`; the others to `en`. |
| `OJ_SOURCE_REPOSITORY`, `OJ_SOURCE_COMMIT` | The repository and commit the download script installed, recorded for reference |
| `LIBREOJ_ROOT` | Installation directory for `bootstrap-admin.mjs` when `--root` isn't given; `/opt/LLMOJ` by default |
| `INVOCATION_ID`, `JOURNAL_STREAM` | Set by systemd. The administrator script uses them to avoid printing passwords into service logs; don't set them yourself. |

## Builds and the sandbox image

| Variable | Meaning |
| --- | --- |
| `HYHOJ_PUBLIC_DIR`, `HYHOJ_QUOTE_FILE`, `PNPM_BINARY` | Frontend build settings; see [Frontend configuration](Frontend-Configuration.md) |
| `CMAKE_BUILD_PARALLEL_LEVEL` | Parallel jobs for native builds; the installer uses `2` |
| `npm_config_nodedir` | Node.js headers for native builds; the installer uses `<root>/runtime/node` |
| `pnpm_config_verify_deps_before_run` | The installer sets it to `false` |
| `RUNTIME_DIRECTORY` | Where the sandbox image build keeps its files; `<repository>/runtime` by default |
| `OUTPUT_DIRECTORY` | Where the sandbox image archive is written; `<runtime>/sandbox-archives` by default |
| `LIBREOJ_X32_SUPPORTED` | `1` (default) or `0`. The installer uses `0` to skip the x32 test of the sandbox image on the host; the other tests still run. |
| `ARCHIVE`, `CHECKSUM`, `DESTINATION_PARENT` | Paths for installing a sandbox image archive, normally set by `deploy/sandbox/build.sh` |
| `BUILDX_BUILDER` | Docker Buildx builder; see [Docker sources](Docker-Sources.md#separate-judge-servers) |
| `CLOUDFLARE_WORKER_NAME`, `CLOUDFLARE_ACCOUNT_ID` | For the optional Cloudflare bootstrap build, which the installer doesn't use |
| `ALIYUN_ACCESS_KEY_ID`, `ALIYUN_ACCESS_KEY_SECRET`, `ALIYUN_OSS_BUCKET`, `ALIYUN_OSS_ENDPOINT` | For the optional Aliyun OSS bootstrap build, which uploads to external storage and isn't used by the installer |

The installer sets `NODE_OPTIONS`, `CMAKE_BUILD_PARALLEL_LEVEL`, `npm_config_nodedir` and `pnpm_config_verify_deps_before_run` itself, so setting them beforehand has no effect. The sandbox image ID (`ROOTFS_ID`) is calculated from the image recipe and can't be chosen.

Variables used only by tests are listed in the [development guide](../README-DEVELOPMENT.md#database-tests).

## Migrating from old LibreOJ

`LIBREOJ_MIGRATION_CONFIG_FILE` names a YAML file with the old site's settings: `database.host` (text), `database.port` (number), `database.username`, `database.password` and `database.database` (text), and `uploads` (the old attachment directory). None has a default. With it set, the backend copies the old site into a new one instead of serving the site, and exits. It isn't how you upgrade LLMOJ itself: use the [upgrader](Upgrade.md) for that.

The migration is a one-off copy, not a job that can resume. Plan it like this:

1. **Back up** the old database and its `uploads` directory, and stop the old site, or work on a copy of both. The migration only reads them, but it reads each table page by page, so rows that change meanwhile can be skipped or copied twice.
2. **Prepare an empty target.** The migration refuses a database that has any user, and a new installation creates its `admin` account. Use a database of its own that has LLMOJ's tables and no accounts: for example, create it with `node deploy/initialize-schema.mjs --root <built source checkout> --config <backend configuration naming that database>` and don't create an administrator (the old site's administrators come along).
3. **Give it its own Redis database.** At the start and at the end, the migration empties (`FLUSHDB`) the Redis database in the backend configuration: use one that no running site uses (another database number, or a separate Redis).
4. **Run it** from `apps/backend`, after building it: `LIBREOJ_CONFIG_FILE=<backend configuration> LIBREOJ_MIGRATION_CONFIG_FILE=<migration file> node dist/main.js`. It copies users, problems (with their test data and attachments from `uploads` into the configured object storage), submissions (with answer files) and discussions, logs its progress for each table, and exits when it's done.
5. **If it stops partway** (an error, a lost connection, an interruption), the target isn't empty any more and the migration can't continue: drop and recreate the target database, use an empty bucket (files it already copied stay behind in the old one), fix the cause, and start again from step 2.
6. **Afterwards**, remove the variable, start the site normally on the new database, check it, and make a [backup](Operations-Configuration.md#backups). Users sign in with their old user name and password; the first sign-in completes their account's migration, and asks for a new user name where the old one isn't allowed any more. Keep the old database and `uploads` until you're sure.

## Maintenance scripts

| Script | Options and behavior |
| --- | --- |
| `upgrade.sh`, `upgrade.zh-CN.sh` | Upgrade the site: `--prefix`, `--plan`, `--ref`, `--source`, `--source-sha256`, `--apply --drained`, `--rollback BACKUP --drained`. `upgrade.sh` prints English, `upgrade.zh-CN.sh` Chinese. See [Upgrade](Upgrade.md). |
| `deploy/resize-judge.sh`, `deploy/resize-judge.zh-CN.sh` | Change the number of judge slots: `--prefix` (default `/opt/LLMOJ`), `--slots`, `--plan`, `--apply --drained`, `--rollback BACKUP --drained`, `--mode auto\|all\|remote`. `resize-judge.sh` prints English, `resize-judge.zh-CN.sh` Chinese. See [Judge configuration](Judge-Configuration.md). |
| `deploy/judge_capacity.py` | Show how many judge slots the server can run, without changing anything: `--remote`, `--json`, `--slots N` |
| `deploy/rebuild-statistics.sh` | Compare the submission and accepted counts with the submissions, and with `--apply` correct them; `--prefix`. See [Operations](Operations-Configuration.md#submission-and-accepted-counts). |
| `deploy/sandbox/self-test.sh` | Judge a few fixed programs with the installed judge to check the sandbox: `--prefix`, `--only cpp,java,…`. The upgrader runs it when the judge changes. |
| `deploy/sandbox/verify-installed.mjs` | Run real sandbox checks against the installation (`--root`, default `/opt/LLMOJ`) |
| `deploy/backup.sh` | Back up the site (`--prefix`, `--encrypt-to KEY.asc`, `--copy-to DESTINATION`, `--keep N`), keeping already stopped, masked or newly stopped services down; see [Operations](Operations-Configuration.md#backups) |
| `deploy/verify-backup.sh`, `deploy/verify-backup.zh-CN.sh` | Check that a `.tar.gz` or `.tar.gz.gpg` backup can be restored, without touching the site: `BACKUP`, `--prefix`, `--work-dir` (default `/var/tmp`), `--keep`, `--no-contents`, `--strict`, `--json` (exits `0` on `complete` or `partial` by default, or only `complete` with `--strict`; `1` on `failed`, or `partial` with `--strict`; `2` when unable to run; `130` when interrupted). See [Operations](Operations-Configuration.md#verifying-a-backup). |
| `deploy/doctor.sh`, `deploy/doctor.zh-CN.sh` | Read-only health report of the installation: `--prefix`, `--json`. See [Operations](Operations-Configuration.md#doctor). |
| `deploy/active-revision.mjs` | Verify and print the web server's currently active deployed revision (`all` or `web`): `--prefix DIRECTORY`, `--json` (exits `0` when `status` is `"verified"`, `1` when `"unknown"`, `2` on invalid arguments). See [Upgrading](Upgrade.md#release-manifest) and [Remote judges](Remote-Judge.md). |
| `deploy/judge-inventory.sh` | Read-only database audit of problem scoring configurations, legacy/dangling data-version pins, custom checker `JudgementFailed` results and hack targets: `--prefix DIR`, `--json` (`deploy/judge-inventory.mjs` also accepts `--root DIR` and `--config FILE`; exits `0` with no findings, `1` when findings exist, `2` when unable to run). See [Runbook](Runbook.md#judging). |
| `deploy/check-judging-data.mjs` | Verify `problem_active_data` pointers against current judging inputs against the built backend (`LIBREOJ_CONFIG_FILE` required; scans in ID pages of 128, one locked transaction per problem; no app startup, Redis or object access). Read-only by default; `--repair` retains missing versions and repairs pointers (rerun read-only afterwards). Reports missing files separately in JSON as `activeExpired` (current test data: upload again, exits `1`) and `historicalExpired` (older versions whose files retention cleanup removed: counted only). Exits `0` clean, `1` on `activeExpired`, unrepaired discrepancies or unreadable problems, `2` on setup failure. See [Runbook](Runbook.md#judging). |
| `deploy/ai-import-audit.mjs` | Read-only inventory of AI import jobs without a reviewed `attachmentSelection.digest` and their current `AdditionalFile` mappings: `--config FILE` (exits `0` with no flags, `1` when flagged or unknown rows need review, `2` with `IMPORT_INVENTORY_UNAVAILABLE` when unavailable or invalid arguments). See [Runbook](Runbook.md#ai). |
| `deploy/bootstrap-admin.mjs` | Create the first administrator: `--root`, `--config`, `--email` (default `admin@localhost.invalid`), `--show-credentials`. It isn't a way to reset a password. |
| `deploy/bootstrap-services.mjs` | Used by the installer: `--root` and `--phase storage\|judge\|verify-judge` create the storage bucket, register the local judge, or check its connection |
| `deploy/initialize-mariadb.py` | Used by the installer to create the database (`--root`); see [Installation](Installation.md#mariadb-initialization-failures-and-safe-retries) |
| `deploy/install-support.py` | Used by the installer for its individual steps; not for upgrades |
| `deploy/build-frontend-offline.mjs` | Build and publish the frontend: `--build`, `--assets-only`; see [Frontend configuration](Frontend-Configuration.md) |
| `deploy/docker-support.py` | Check Docker sources (`--source`, `--mirrors`), and with `--configure` write the mirrors to Docker's configuration without restarting Docker |
| `deploy/sandbox/build.sh` | Build the sandbox image: `plan` (default), `build`, or `stage ARCHIVE` |
| `deploy/qualify.sh`, `deploy/qualify.mjs` | Run the 78-case native verdict corpus (74 portable plus 4 x86 32-bit specific) against an `all` installation's real judge and sandbox in an isolated delegated systemd unit without writing to live problems or storage: `--prefix DIRECTORY` (default `/opt/LLMOJ`), `--json` (`qualify.mjs` also accepts `--ci`; exits `0` when all cases pass, `1` on a mismatch or unverified revision/runtime, `2` on invalid flags). See [Installation](Installation.md#after-installing). |
| `deploy/rehearse-site.mjs` | Guarded before/after restore smoke check on a disposable loopback `hyhoj_test_*` stack (`HYHOJ_TEST_CONFIG`, `HYHOJ_TEST_STATE`, `HYHOJ_TEST_BASE`): `--before FILE`, `--after FILE`, `--remote`. Never run against a live site. |
| `deploy/export-wiki.py` | Export the wiki: `--repository OWNER/REPO --output DIR`, or compare with a wiki checkout (`--compare DIR`); see [Publishing](Publishing.md) |
| `deploy/prepare-github.py` | Create a source archive (`--archive PATH`) from the files Git tracks; it never replaces an existing archive |

Sources: [configure-local.py](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/configure-local.py), [configure-judge.py](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/configure-judge.py), [install.sh](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/install.sh), [main.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/main.ts), [migration-config.schema.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/migration/migration-config.schema.ts), [judge config.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/config.ts).

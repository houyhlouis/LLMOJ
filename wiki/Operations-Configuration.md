# Operations

[简体中文](Operations-Configuration.zh-CN.md) | English | [Wiki home](Home.en.md) | [Configuration overview](Configuration.md)

This page lists the settings the installer writes for Nginx, Redis, MariaDB, MinIO and systemd, explains which settings must change together, and covers health checks, statistics and backups. `<root>` is the installation directory, `/opt/LLMOJ` by default. For settings not listed here, see the documentation of that program's version.

Before changing anything, back up the file and note the original values. Plan a quiet period for database or storage changes.

## Nginx: `config/nginx.conf`

| Setting | Value written by the installer |
| --- | --- |
| `user`, `worker_processes`, `events.worker_connections` | `www-data`, `auto`, `1024`. These are Nginx's own processes and have nothing to do with judging. |
| `pid`, `access_log`, `error_log`, `log_format` | PID file `<root>/data/nginx/nginx.pid`, logs in `<root>/logs/nginx`. The `private_request` log format records paths without query strings, which may contain keys. |
| `include`, `default_type` | `/etc/nginx/mime.types`, `application/octet-stream` |
| `client_max_body_size` | `128m` for files sent through `/storage/`; `32m` for `/api/`, the backend's own limit. A proxy in front or a backend limit for a particular kind of file may be lower. |
| `client_body_temp_path`, `proxy_temp_path` | `<root>/data/nginx/client_body` and `<root>/data/nginx/proxy`; `www-data` must be able to write to them |
| `listen`, `server_name`, `root` | The address and port chosen at installation (`0.0.0.0:80` by default), `_`, and `<root>/public` |
| `map $http_upgrade $connection_upgrade` | Lets WebSocket connections through |
| `location /api/` | Forwards to the backend at `http://127.0.0.1:2002` with HTTP/1.1 and the Host, X-Real-IP, X-Forwarded-For and X-Forwarded-Proto headers. For AI job event streams (`/api/ai/v2/jobs/{id}/events`), upstream proxies must preserve `X-Accel-Buffering: no`, disable caching, compression and response buffering, and allow at least 60 seconds between upstream reads (the server sends a heartbeat about every 12 seconds). |
| `location /api/socket`, `location /socket.io/` | WebSocket connections to the backend, kept open up to an hour (`3600s`). The judge connection `/api/socket` isn't logged, and only critical errors are. |
| `location /storage/` | Forwards to MinIO at `http://127.0.0.1:19000/`, setting the Host header MinIO's download signatures expect, with buffering turned off |
| `location /` | Serves the frontend, falling back to `/index.html` so that links to any page work |

To check and apply a change (adjust the paths for your installation):

```bash
sudo /usr/sbin/nginx -t -p /opt/LLMOJ/ -c /opt/LLMOJ/config/nginx.conf
# only if the check succeeded:
sudo systemctl reload libreoj-nginx
```

If the check fails, don't reload: restore your backup and check again.

## Redis: `config/redis.conf`

| Setting | Value written by the installer |
| --- | --- |
| `bind`, `port`, `protected-mode`, `requirepass` | `127.0.0.1`, `16379`, `yes`, and a random password, which must match the backend's Redis address |
| `dir`, `appendonly`, `appendfsync`, `save` | `<root>/data/redis`, `yes`, `everysec`, and snapshots after `900 1` and `300 10` |
| `maxmemory`, `maxmemory-policy` | `192mb`, `noeviction`: when Redis is full, writes fail instead of deleting data. Keep an eye on its memory; don't switch to a policy that evicts keys, as it would drop sessions and queued work. |
| `logfile`, `daemonize` | Empty and `no`: logs go to systemd |

## MariaDB: `config/mariadb.cnf`

| Setting | Value written by the installer |
| --- | --- |
| `user`, `bind-address`, `port` | `mysql`, `127.0.0.1`, `13306` |
| `datadir`, `socket`, `pid-file`, `log-error` | Data in `<root>/data/mariadb` (with `mysql.sock` and `mysql.pid`), log in `<root>/logs/mariadb/error.log` |
| `character-set-server`, `collation-server` | `utf8mb4`, `utf8mb4_unicode_ci`. Changing them doesn't convert existing tables. |
| `innodb-buffer-pool-size`, `max-connections`, `skip-name-resolve` | `128M`, `60`, on. Size them for your memory and load; the backend's own connection pool is configured separately. |

If MariaDB fails to initialize during installation, see [Installation](Installation.md#mariadb-initialization-failures-and-safe-retries). Don't work round it by turning off AppArmor or deleting the database.

## MinIO: `config/minio.env` and its service

| Setting | Value written by the installer |
| --- | --- |
| `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD` | Storage credentials, in `minio.env`, which only root can read. They must match `accessKey` and `secretKey` in `backend.yaml`. |
| `MINIO_BROWSER`, `MINIO_UPDATE`, `MINIO_CALLHOME_ENABLE` | All `off` |
| `--address`, `--console-address`, data directory | `127.0.0.1:19000`, `127.0.0.1:19001` and `<root>/data/minio`, given in the service's `ExecStart` |

## systemd services

| Setting | What the installer writes |
| --- | --- |
| `User`, `Group` | MariaDB runs as `mysql`, Redis as `redis`, the backend and MinIO as `libreoj`; Nginx's workers run as `www-data`. The judge's users are described in [Judge configuration](Judge-Configuration.md). |
| `WorkingDirectory`, `ExecStart`, `Environment`, `EnvironmentFile` | Paths in the installation directory; the backend runs in `apps/backend`; MinIO reads `minio.env`. Environment variables are listed in [Environment variables](Environment.md). |
| `After`, `Requires`, `PartOf`, `Wants`, `WantedBy` | The backend needs MariaDB, Redis and MinIO; Nginx needs the backend. All services are part of `libreoj.target`, which starts at boot. |
| `Restart`, `RestartSec`, `UMask`, `LimitCORE` | Web and storage services restart 3 seconds after a failure, with umask `0077` and no core dumps; the judge uses umask `0022`. |
| `StandardOutput`, `StandardError` | `journal` |
| `TimeoutStartSec` | MariaDB: 120 seconds |
| `Type`, `ExecReload`, `KillSignal` | Nginx: `simple`, reloads with its own configuration, stops on `SIGQUIT` |
| `AllowedCPUs`, `UV_THREADPOOL_SIZE`, `TasksMax`, `Delegate`, `RequiresMountsFor` | The judge's CPU, thread and mount settings, which must match `judge.yaml`; see [Judge configuration](Judge-Configuration.md) |

The services in use are in `/etc/systemd/system`; `deploy/systemd` holds the templates they're generated from. To change an environment variable or a resource limit permanently, add a drop-in, for example with `sudo systemctl edit libreoj-backend`, then run `sudo systemctl daemon-reload` and restart the service. Check that a drop-in doesn't override settings the installer or the resize command writes, such as `AllowedCPUs`. The full unit and its environment may contain secrets, so only look at them in a trusted terminal.

The installer also sets `vm.overcommit_memory=1` for Redis in `/etc/sysctl.d/99-libreoj-redis.conf` (unless that file already exists) and installs the AppArmor rules the judge's sandbox needs. Docker sources are described in [Docker sources](Docker-Sources.md). The versions of Node.js, Go and pnpm and the sandbox image are part of each release, not settings.

### Server errors

When a page reports a server error, the message ends with an error ID. The backend's log has the details under the same ID, in brackets at the start of the line. For AI pages, the log names only the kind of error, never its details. Every API response also carries its ID in the `X-Request-Id` header, and a browser or client may send its own single 36-character RFC variant UUID (versions 1–8) there (invalid or repeated values are replaced; always prefer the response header). Client disconnects and requests lasting 60 seconds or more log one line containing the ID, the registered route template (without headers, query parameters or bodies), the status or `client gone`, and elapsed milliseconds. Bootstrap failures return HTTP 500, `Cache-Control: no-store`, localized plain text with a new request ID, and log only that ID with a constant message. Every other line the backend logs while answering that request is marked `[request <ID>]`, so one search finds them all.

```bash
sudo journalctl -u libreoj-backend --since today | grep 'ERROR-ID-FROM-THE-MESSAGE'
```

## Health checks

### Doctor

```bash
sudo bash /opt/LLMOJ/deploy/doctor.sh
```

`doctor.zh-CN.sh` prints the same in Chinese. Doctor only reads: it starts, stops and writes nothing, and prints no password, key or token. It checks:

| Area | What it checks |
| --- | --- |
| Installation | The version and the last upgrade; an upgrade that stopped halfway |
| Services | Each service runs and hasn't been restarting after failures; `libreoj.target` starts at boot |
| Backend | The backend answers and reaches the database, Redis and object storage; Nginx passes requests to it; HTTPS certificates set in `nginx.conf` are valid for at least 14 more days; the database matches the release's definitions (see [The database at startup](Upgrade.md#the-database-at-startup)) |
| Redis | It saves its data to disk; how full it is (writes fail when it's full); that it never evicts keys; its number of connections |
| Database, object storage | MariaDB and MinIO answer; the size of the site's data; whether MariaDB named time-zone tables are available (informational only: profile activity uses application time zones either way) |
| Judging on this server | The sandbox image is the configured one; the judge can limit CPU, memory and processes; its workspaces are mounted; the AI runner socket exists |
| Judge capacity | The backend samples connected, non-draining, non-revoked judges (active session heartbeat within 60 seconds and session-bound capabilities) and eligible queued jobs every 15 seconds. Samples expire after at most 30 seconds or when any counted heartbeat reaches 60 seconds; an offline judge without a revocation record does not make the sample `unknown`. Site administrators view the table on **Judge Machine** → **Judge capacity** (`capacity/status`), where rows with waiting tasks and no compatible judge appear first; signed-in authors receive one-line hints via `capacity/hint` before expensive work |
| Work queues | Connected judge machines (with `server.clusters` set, each worker slot `1..N` is read on `metrics.basePort + slot` with a 30-second freshness check on `libreoj_backend_scrape_time_seconds{slot}`, while queue-wide figures come once from `metrics.basePort`; unreachable or stale worker slots are named explicitly alongside the known judge subtotal), waiting submissions and how long the oldest has waited, waiting submissions to running contests, tasks that lost their judge machine, failed tasks, how far the problem and user counts are behind, waiting AI jobs, which AI addresses accounts may use, AI requests whose usage wasn't reported. Needs the backend's [metrics](#metrics), which the installer turns on. |
| This server | Free disk space and file entries, available memory, whether the clock is synchronized |
| Files and permissions | Configuration (including `config/install-complete.json`), keys, data directories and the latest 10 backup archives (`*.tar.gz` and `*.tar.gz.gpg`) have the owners the installer gives them, and other users can't read them |
| Backups | Counts of encrypted (`*.tar.gz.gpg`) and plaintext (`*.tar.gz`) `backup.sh` archives (ordered by the UTC timestamp in `libreoj-<UTC time>.tar.gz[.gpg]` names, or file modification time for renamed copies), the age and `.sha256` checksum presence of the latest archive, and the space upgrade backups use |

Each line is **OK**, **INFO**, **WARN** or **FAIL**, and the command exits with `1` if anything failed, `0` otherwise, or `2` when not run as root. [Runbook](Runbook.md) says what to do about each warning and failure. `--json` prints the result as JSON, for monitoring; `--prefix` checks another installation directory. Doctor doesn't run programs in the sandbox, because that competes with judging: for an in-depth check of the sandbox and every language, run `sudo bash /opt/LLMOJ/deploy/sandbox/self-test.sh`.

### Liveness and readiness

The backend answers two addresses without a session, also on sites that visitors can't view:

| Address | Answer |
| --- | --- |
| `/api/health/live` | `200` and `{"status":"ok"}` while the process answers requests |
| `/api/health/ready` | `200` when the database, Redis and object storage each answer within 2 seconds; otherwise `503`, with `"failed"` for each one that didn't. Probes within one second share a check. |

The installer and the upgrader wait for `/api/health/ready` before they open the site. A monitor can use `http://<your site>/api/health/ready` through Nginx. The answers name only which dependency failed; the backend logs the reason, at most once a minute.

### Metrics

With `metrics` set in `backend.yaml` (the installer sets `127.0.0.1:2020`), `http://127.0.0.1:2020/metrics` serves Prometheus metrics. Besides request times and Node.js figures, these describe the work queues. They're read from the database when the metrics are read:

| Metric | Meaning | Look into it when |
| --- | --- | --- |
| `libreoj_judge_clients{state}` | Judge machines connected to this backend process, `accepting` or `draining` | none is accepting |
| `libreoj_judge_jobs{state}` | Judging tasks waiting (`Queued`) or being judged (`Leased`) | |
| `libreoj_judge_oldest_queued_job_seconds` | How long the oldest waiting task has waited | it keeps growing |
| `libreoj_judge_expired_leases` | Tasks whose judge machine stopped answering and that aren't queued again yet | it stays above 0 for more than a minute |
| `libreoj_judge_failed_jobs_last_day` | Tasks that failed in the last 24 hours | above 0: see **Judge queue** on the **Judge Machine** page |
| `libreoj_judge_queued_jobs_by_class{class}` | Waiting tasks by [class](Distributed-Judging.md#which-task-comes-next): `live_contest`, `practice`, `rejudge`, `hack_and_self_evaluation`, `ai` | `live_contest` stays above 0 |
| `libreoj_judge_task_queue_time_seconds{type,priority_type}` | Wait from `availableAt` to successful claim and preparation (`priority_type`: `0` live contest, `1` practice, `2` rejudge/preparation, `3` Hack/Self Eval/candidate, `4` background). Separate from the paired comparison's queue wait, which uses a single backend process's monotonic clock from enqueue to first lease attempt (before preparation; see [Capacity](Capacity.md#reading-the-verdicts)). | tails grow under normal load |
| `libreoj_judge_assigned_tasks{judge,class}` | Active gateway task assignments per numeric judge ID and work class (`live_contest`, `ordinary`, `verification`, `background`) | |
| `libreoj_submission_admission_pool_wait_seconds` | Time waiting to check out a database connection for a submission or direct rejudge (including failures; 20 exponential buckets from `0.0001` s doubling) | pool wait climbs during bursts |
| `libreoj_submission_admission_transaction_seconds` | Time from connection checkout through final commit or rollback for an admission (including retries; same buckets) | transaction time grows |
| `libreoj_submission_priority_total{source}` | Committed admissions only (counted once across retries) by priority source: `snapshot`, `fallback` (missing or ≥30 s stale occupancy snapshot), or `static` | `fallback` rises while `dynamicTaskPriority` is enabled |
| `libreoj_problem_active_data_total{result}` | Active judging pointer checks: `hit`, `match`, `missing`, `stale`, `mismatch`, `expired` (current test data have missing files; at most 1 in 256 warm admissions and 1/s per backend recomputes full digests) | `stale`, `mismatch` or `expired` rises: see [Runbook](Runbook.md#judging) |
| `libreoj_judge_execution_{slots,ai_slots,budget_mib,official_reserve_mib,running_ai,ai_memory_mib}{judge}` | Worker capacity, reserve and live AI usage per numeric judge ID (reported every 5 s by `executionScheduling: 1` judges; disappear after 15 s silence or disconnect; absent on older judges) | missing for a connected judge |
| `libreoj_judge_execution_compiler_{samples,peak_bytes,limit_at_peak_bytes,max_limit_ratio,over_estimate,memory_failures}{judge}` | Observed compiler-affinity sandbox memory usage against the 512 MiB scheduling estimate and actual sandbox limits, cumulative since judge start | `over_estimate` or `memory_failures` rises |
| `libreoj_judge_execution_{waiting,running,reserved_mib,oldest_wait_ms,admitted,wait_ms,max_wait_ms,bypassed,protected_starts,exclusive_starts}{judge,class}` | Per-judge, per-class scheduler state and cumulative counters since judge start (`live_contest`, `ordinary`, `verification`, `background`) | `oldest_wait_ms` or `bypassed` climbs |
| `libreoj_statistics_outbox_pending`, `libreoj_statistics_outbox_oldest_seconds` | [Count changes](#submission-and-accepted-counts) not applied yet, and the age of the oldest | the age passes a few minutes |
| `libreoj_ai_jobs{state}`, `libreoj_ai_oldest_queued_job_seconds` | AI jobs `queued` and `running`, and how long the oldest has waited | |
| `libreoj_ai_provider_requests{state}` | Model requests `running`, and `waiting` for a free slot under the AI limits in **Site management** | many wait for long |
| `libreoj_ai_paused` | 1 while AI is paused | |
| `libreoj_ai_unreported_usage_last_day` | AI requests in the last 24 hours whose provider reported no usage; they count against budgets at their maximum | it grows: the provider may not report usage |
| `libreoj_ai_approved_endpoints`, `libreoj_ai_approved_endpoints_only` | [AI addresses](AI.md#which-addresses-accounts-may-use) approved in **Site management**, and 1 when accounts may use only those | |
| `libreoj_database_schema_differences{kind}` | How the database differs from the release's definitions, as the backend found when it started: `changed` (a column definition, a missing index), `extra` (what a newer release added) | `changed` is above 0 |
| `libreoj_ai_worker_errors{stage}` | Errors of the AI job scheduler (`worker`) and internal errors of jobs (`job`) since the backend started | it grows: see the backend log |
| `libreoj_error_count{error}` | Server errors by type, including lost database or Redis connections | it grows |
| `libreoj_request_sql_queries{api}` | SQL queries per request, by address | a page's average grows with the amount of data (a query per item) |
| `libreoj_request_sql_seconds{api}` | Time of a request's SQL queries over 1 ms, added up (queries that run at the same time can add up to more than the request took) | |
| `libreoj_sql_slow_queries` | SQL queries that took over 1 second (`LIBREOJ_SLOW_QUERY_MS`) since the backend started; each is logged without its parameters | it grows |

A value that couldn't be read is `NaN`, with the reason in the backend's log, never an old number. No metric carries a user, source code or key. For what a small site handles, see [Capacity](Capacity.md).

## Settings that change together

| To change | Also change |
| --- | --- |
| CPUs, memory or judge slots | Use the [resize command](Judge-Configuration.md), which updates `judge.yaml`, the judge service and its checks together. |
| Site name or logo | `preference.siteName` and `preference.misc.appLogo` in `backend.yaml`, then [rebuild the frontend](Frontend-Configuration.md) for the name shown while pages load. |
| The site's port or listening address | `listen` in `nginx.conf`; the address people use; if the public port changes, the MinIO addresses `forUserUpload`, `forUserDownload` and `forJudge.urlEndpoint`; the port in a local `downloadEndpointOverride`; `serverUrl` in each remote judge's `judge.yaml`; the firewall and any proxy in front. |
| The domain, or HTTP to HTTPS | All three MinIO `urlEndpoint` values become `https://<new domain>/storage/`; the HTTPS proxy and its forwarded headers; `serverUrl` on remote judges; the addresses allowed in emailed links. See [HTTPS](HTTPS.md). |
| Database, Redis or file storage | Back up and move the data first, then make the backend's connection settings match the servers' addresses and passwords. Percent-encode special characters in a password in the Redis URL. Editing `secrets.json` alone changes nothing. |
| Turning on email and email verification | Set `services.mail.address` and a real `transport` and check that mail arrives before turning on `preference.security.requireEmailVerification`. The default `jsonTransport` doesn't send anything. |
| Larger uploads | `client_max_body_size` in Nginx and any proxy in front, the matching `resourceLimit` in `backend.yaml`, and free disk space |
| More memory for services | Plan Node.js (`NODE_OPTIONS`), Redis `maxmemory`, the MariaDB buffer pool, judging and temporary file systems separately; judge slots are only part of it. |
| Enabling **Solve and verify** (`LLMOJ_AI_AGENT_ENABLED=1`) | Deploy the existing graph schema and updated backend and judge together (judges must advertise `compoundExecution`, `buildReceipts`, and `wholeProgram` when captured); restart `libreoj-backend`. |

After a change, restart what it affects: `libreoj-backend` for `backend.yaml`, and MariaDB, Redis or MinIO at a quiet time for theirs. Then check more than that the home page loads: sign in, make a submission, upload and download a small file, check that remote judges reconnect, and run a small AI job.

## Submission and accepted counts

The submission and accepted counts of each problem, and the submission and accepted-problem counts of each user, always match the non-contest submissions. Each change is recorded together with the submission and applied straight after it; if the backend stops in between, another backend process, or the same one after restarting, applies it within about a minute.

To check the counts against the submissions, for example after restoring a backup or going back to an older version:

```bash
sudo bash /opt/LLMOJ/deploy/rebuild-statistics.sh
```

It prints one line of JSON: for `problems` and `users`, how many rows differ, with up to 20 examples showing the `stored` and `counted` values. To correct them:

```bash
sudo bash /opt/LLMOJ/deploy/rebuild-statistics.sh --apply
```

Both are safe while the site is running. Use `--prefix` for another installation directory.

## Secrets and installation records

- `config/secrets.json` records the passwords and keys generated at installation (`database`, `redis`, `minioAccess`, `minioSecret`, `session`, `maintenance`, `judge`, `instanceId`). Editing it doesn't change them anywhere: to change one, change it in the service that uses it, in `backend.yaml` and on the judges. Never delete the file and reinstall.
- `config/admin-credentials.json` records the first administrator's password; changing the file doesn't change the account.
- `config/install-state.json` records the original installation options and progress, not later changes such as resizing.
- `config/install-complete.json` is written once (`root:root`, mode `0600`) when a full (`all`) or web-only (`web`) installation finishes, recording the initial options, architecture, sandbox `rootfsId` (`null` on a `web`-only installation), `treeSha256`, `sourceRepository` and `sourceCommit`. Standalone remote judges (configured with `deploy/configure-judge.py`, not the installer) have no `config/install-complete.json`. Upgrades and rollbacks never rewrite this file; to read the server's currently active verified commit on either an `all` or a `web` installation, run `sudo /opt/LLMOJ/runtime/node/bin/node /opt/LLMOJ/deploy/active-revision.mjs --prefix /opt/LLMOJ --json` (see [Upgrading](Upgrade.md#release-manifest) and [Remote judges](Remote-Judge.md)).
- The AI state directory holds the AI master key, `two-factor.key` and `dataset-v1.key`. They decrypt users' AI keys (`ai_configuration.encrypted`; rows with saved advanced model preferences carry a `models1:` prefix outside the AES-256-GCM envelope), authenticator secrets (`user_two_factor`) and per-job private dataset roots (`ai_dataset_seed.ciphertext`) in the database, so a database backup is only usable with the matching keys (include a custom `HYHOJ_AI_STATE_DIR` explicitly, along with `ai_verification_receipt`, `ai_dataset_seed`, `ai_model_budget`, `ai_response_checkpoint.pricing` and stored objects). Short-lived model continuations derive their encryption key from `master.key` (no extra key file). Step-by-step import staging reuses the existing private object-store upload prefix and expiry sweep (no new schema table, Redis key or secret key; preview handles expire after 9 minutes). Superseded dataset revisions wait at least 90 days and stay pinned while referenced; retiring one clears `ciphertext` and sets `retiredAt` as an identity tombstone. To move the directory, see [AI environment](AI-Environment.md).

Don't change the owner of the whole installation directory recursively: the sandbox image and judge directories need specific owners and mounts.

## Backups

```bash
sudo bash /opt/LLMOJ/deploy/backup.sh
```

It backs up `/opt/LLMOJ`, or the directory given with `--prefix` (or `HYHOJ_ROOT`). It:

1. refuses to run while an installation, upgrade or judge resize is in progress;
2. leaves `libreoj.target` in its observed state (starting the target would pull deliberately stopped `Wants=` services back up), holds a transient systemd ordering unit (`libreoj-backup-*.service`) before the installed services, stops active services so the site is down while the archive is written, and stops active masked units without queueing a start for them;
3. writes `config`, `data` and `deploy` to `backups/libreoj-<UTC time>.tar.gz` (or `.tar.gz.gpg` with `--encrypt-to`) with a `.sha256` checksum, leaving out `data/judge`, `data/tmp`, `data/nginx` and `data/ai-generated`;
4. releases the ordering unit under the maintenance lock so only unmasked services that were active before the backup start again (`systemctl try-restart --no-block --job-mode=ignore-requirements`), whether the backup succeeded, failed, or received `SIGINT`/`SIGTERM`. Services that were already stopped or masked stay down, and running `systemctl stop` on a previously active service during the backup cancels its pending restart so it stays stopped;
5. with the options below, copies the backup elsewhere and deletes older ones, after the site is back.

| Option | What it does |
| --- | --- |
| `--encrypt-to KEY.asc` | Encrypts the backup for an OpenPGP public key file, as it's written: the backup is `libreoj-<UTC time>.tar.gz.gpg`, and no unencrypted copy is ever on disk. Only the matching private key reads it; keep that key off the server, so a stolen backup or a compromised server doesn't expose the site's secrets. |
| `--copy-to DESTINATION` | Copies the backup and its `.sha256` with `rsync`, to a directory (for example a mounted network share) or to `user@host:directory` over SSH, using root's SSH keys. A failed copy leaves the backup in place and exits with 3. |
| `--keep N` | After a successful backup, keeps only the newest `N` archives (`libreoj-*.tar.gz` and `libreoj-*.tar.gz.gpg`, with their `.sha256` files) in `backups/` (upgrade backups in `backups/upgrade` are never touched). The copies elsewhere are for you to rotate. |

The `.sha256` file names the backup by its file name, so `sha256sum -c libreoj-<UTC time>.tar.gz.sha256` checks a copy wherever it is.

To make the key, on another machine: `gpg --quick-gen-key "LLMOJ backups" future-default encrypt never`, then `gpg --armor --export "LLMOJ backups" > llmoj-backups.asc`, and copy only `llmoj-backups.asc` to the server. Keep the private key (`gpg --armor --export-secret-keys "LLMOJ backups"`) safe: without it, an encrypted backup can't be restored.

To back up every night at 3:00, keeping a week of backups here and a copy on another machine, create `/etc/systemd/system/llmoj-backup.service`:

```ini
[Unit]
Description=LLMOJ backup

[Service]
Type=oneshot
ExecStart=/bin/bash /opt/LLMOJ/deploy/backup.sh --encrypt-to /root/llmoj-backups.asc --copy-to backup@nas.example.org:llmoj/ --keep 7
```

and `/etc/systemd/system/llmoj-backup.timer`:

```ini
[Unit]
Description=Nightly LLMOJ backup

[Timer]
OnCalendar=*-*-* 03:00:00
Persistent=true

[Install]
WantedBy=timers.target
```

then run `sudo systemctl daemon-reload && sudo systemctl enable --now llmoj-backup.timer`. Every run takes the site down for a short while; choose a quiet time.

The backup doesn't include the sandbox image, the installed runtimes, systemd drop-ins in `/etc/systemd/system`, unpublished worker scratch, local generated files in `data/ai-generated`, sample staging, temporary extraction, caches, abandoned unregistered uploads (reviewed imports, sealed archives and required execution/evidence bytes are kept in storage), or remote judges. `backup.sh` rejects linked state/storage roots and an explicitly supplied external `HYHOJ_AI_STATE_DIR` (back up any custom external AI state with the same quiesced snapshot). Physical backups made by `backup.sh` archive the MariaDB datadir including accounts, hosts and triggers. When taking a portable logical SQL dump (as `upgrade.py` does), pass `--skip-triggers`, restore into an empty database, and apply the target release's schema under the destination account to recreate the judging invalidation triggers; never replay an orphan `DEFINER` or import over running writers. Include all tables added for contest scoring, rejudge publication, task file pins and create-once receipts in backups alongside object storage: `active_task_file`, `site_operation` (30-day receipts for discussions, replies, teams, contests and AI jobs), `submission_subtask_score`, `contest_score_backfill`, `contest_grade_generation`, `contest_grade_delta`, `contest_grade_release`, `submission_detail.scoreInvalidatedAt` and the `contest_score_change.submitterId` column (restore any in-progress `contest_grade_release` together with its candidate images in `contest_rejudge_candidate_result`). Do not modify test data directly in SQL while the site runs: stop all writers for direct SQL, trigger DDL or restores, then check and repair with `deploy/check-judging-data.mjs` (read-only, `--repair`, recheck read-only) and restart backends. Keep copies of anything else you need, store backups on another machine, and practise restoring one. A backup holds every secret of the site: encrypt the ones that leave the server.

### Verifying a backup

```bash
sudo bash /opt/LLMOJ/deploy/verify-backup.sh --strict /opt/LLMOJ/backups/libreoj-<UTC time>.tar.gz
```

`verify-backup.zh-CN.sh` prints the same in Chinese (`verify-backup.sh` runs `deploy/verify-backup.py`). Pass either a `.tar.gz` or an encrypted `.tar.gz.gpg` archive. It checks that the backup can be restored, while the site keeps running:

1. the archive matches its `.sha256` file and holds only what `backup.sh` writes: no paths or links that leave it, no device files. An encrypted backup (`.tar.gz.gpg`) is decrypted into the private working directory with the private key in root's GnuPG keyring: import it first (`sudo gpg --import llmoj-backups-private.asc`) on the machine that verifies, preferably not the server itself;
2. it unpacks the archive into a private temporary directory in `/var/tmp`. Use `--work-dir` for another directory with room for the unpacked backup; it must be under `/var/tmp` or `/tmp`, the only places outside its own where AppArmor lets MariaDB work;
3. it starts a separate MariaDB on that copy of the database, without network access and on its own socket, checks for orphan database trigger `DEFINER`s, and runs `CHECK TABLE` on every table;
4. it checks that each file the database lists is in the backup's object storage;
5. it starts a temporary MinIO on that copy of the storage (on the local interface only, as an unprivileged user) and reads every file whose content hash the database records, comparing the hash and the size. If the temporary MinIO does not finish starting (`XMinioServerNotInitialized` persists after retries), file contents count as unread (a warning and `partial` result; exit code `1` with `--strict`), and the backup is not reported as damaged. `--no-contents` skips this read; files without a recorded hash (`sha256 IS NULL`, or backups from before content hashes) count as `hashless` and `unchecked`;
6. it tries `data/ai/master.key`, `data/ai/two-factor.key` and (when `ai_dataset_seed` exists) `data/ai/dataset-v1.key` on the saved AI settings (`ai_configuration.encrypted`, supporting both legacy ciphertext and `models1:` preferences), authenticator secrets (`user_two_factor.totpSecret`), private dataset roots (`ai_dataset_seed.ciphertext`: rejecting inconsistent tombstones where `(ciphertext IS NULL) <> (retiredAt IS NOT NULL)`), and authenticated model continuations (a still-live headerless continuation prevents strict completion until resumed, closed or cleaned up). With `--strict`, it also enforces `0700`/`0600` modes, no symlinks (tolerating Python versions that pass the key directory through the tar filter twice), recomputes the canonical SHA-256 digests of pinned `operation` receipts (refusing changed or expired ones), and checks registered files, pending/staging/sealed AI manifests (following job-to-manifest references including graph seals and digests, and recognizing matching retired manifest identities and explicitly retired terminal standalone graph evidence), uninstalled reviewed imports, unexpired evidence, completed execution bundles (exact trailer plus every ordered member and loose file) and graph workspace/artifact references listed in `deploy/backup-inventory.json` (samples up to 20 encrypted rows per key by default, or every row in batches of 100 with `--strict`);
7. it stops the temporary servers and deletes the copy. `--keep` keeps the copy for inspection; delete it afterwards, because it holds secrets.

Every run ends with a status of `complete`, `partial` or `failed`:

- `complete`: no errors or warnings, every stored file in the database was content-checked (`objects.unchecked == 0`; an empty `file` table needs no MinIO reader), and every encrypted AI, two-factor, dataset and continuation row was decrypted (`checked == total` with `0` failed; empty tables need no key checker).
- `partial`: no restore-blocking failure was found, but coverage was incomplete or a warning occurred — for example shallow mode sampled 20 of more than 20 encrypted rows, `--no-contents` skipped reading hashed files, legacy files had no recorded `sha256`, unhashed live execution requests/transfers or live headerless continuations remained, `.sha256` was missing, or MinIO or the Node.js key checker wasn't available.
- `failed`: the archive, configuration, database tables, stored files, pending/staging/sealed objects, bundle members, or encryption keys failed a check (including missing `dataset-v1.key`, wrong modes or inconsistent `ai_dataset_seed` tombstones).

`--json` prints `{status, objects: {seen, hashed, hashless, unchecked}, keys: {ai, twoFactor, dataset?}, checks: [{level, message}]}` without any file contents or secrets (`dataset` is included when `ai_dataset_seed` exists). Exit codes depend on whether `--strict` is set:

| Exit code | Default (shallow) | `--strict` |
| --- | --- | --- |
| `0` | `complete` or `partial` | `complete` only |
| `1` | `failed` | `partial` or `failed` |
| `2` | The verifier couldn't run (not root, backup path isn't a file, `gpg` missing for `.gpg`, `mariadbd` missing, or environment/cleanup failure) | Same as default |
| `130` | Interrupted (`SIGINT` or `SIGTERM`) | Same as default |

Use `--strict --json` for automated backup checks and restore rehearsals. While it runs, it needs disk space for the unpacked copy and some memory for the temporary MariaDB, which gets a 64 MB buffer pool. It can't show that a restored site judges submissions: for that, practise a restore on a spare machine.

### Restoring a backup

Restore into an installation of the same LLMOJ version, with the same role (site and judge, or site only) and installation directory. On a new machine, install that version first. The backend refuses to start on a database that lacks tables or columns its version needs ([The database at startup](Upgrade.md#the-database-at-startup)), so a backup of an older version needs that version installed, then an upgrade. These steps replace the site's configuration and data with the backup's; the current ones are moved aside, not deleted. The site is down while you do this.

An encrypted backup is decrypted first, where the private key is: `gpg --output libreoj-<UTC time>.tar.gz --decrypt libreoj-<UTC time>.tar.gz.gpg`. Then:

```bash
sudo bash /opt/LLMOJ/deploy/verify-backup.sh --strict /path/to/libreoj-<UTC time>.tar.gz
sudo systemctl stop libreoj.target
sudo systemctl stop libreoj-nginx libreoj-judge libreoj-backend libreoj-minio libreoj-redis libreoj-mariadb
findmnt -rn -o TARGET | grep '^/opt/LLMOJ/data/'
```

On a site-only installation, leave `libreoj-judge` out. Continue only when the last command prints nothing: the judge's workspaces must be unmounted. If it lists some, stop them with `sudo systemctl stop 'opt-LLMOJ-data-judge-work-*.mount'` and check again.

```bash
cd /opt/LLMOJ
sudo mv config config.before-restore
sudo mv data data.before-restore
sudo tar --numeric-owner -xzf /path/to/libreoj-<UTC time>.tar.gz config data
for name in judge tmp nginx ai-generated; do if [ -e "data.before-restore/$name" ]; then sudo mv "data.before-restore/$name" data/; fi; done
```

The last line brings back what backups leave out: the judge's directories, temporary files and Nginx's working directories. On another machine, the system users may have other IDs, so give the restored files their owners:

```bash
sudo chown -R mysql:mysql data/mariadb data/mariadb-init
sudo chown -R redis:redis data/redis
sudo chown -R libreoj:libreoj data/minio data/ai data/ai-sample-inputs data/backend-archives
sudo chmod 0600 data/ai/dataset-v1.key # if present; restore to the backend owner before dispatch
sudo chgrp libreoj config/backend.yaml
sudo chgrp mysql config/mariadb.cnf
sudo chgrp redis config/redis.conf
```

Then start the site and check it:

```bash
sudo systemctl start libreoj.target
sudo bash /opt/LLMOJ/deploy/doctor.sh
```

Sign in, upload and download a small file, and judge a submission. Sessions from the time of the backup still work; to sign everyone out, put a new random `security.sessionSecret` (for example from `openssl rand -hex 32`) in `config/backend.yaml` before starting. If the new machine has different CPUs, fit the judge to them with the [resize command](Judge-Configuration.md). Once the site works, delete `config.before-restore` and `data.before-restore` yourself.

Sources: [configure-local.py](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/configure-local.py), [nginx.conf.example](https://github.com/houyhlouis/LLMOJ/blob/main/config/nginx.conf.example), [configure-judge.py](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/configure-judge.py), [backup.sh](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/backup.sh), [doctor.py](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/doctor.py), [verify-backup.py](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/verify-backup.py).

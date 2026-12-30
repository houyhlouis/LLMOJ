# Distributed judging

[简体中文](Distributed-Judging.zh-CN.md) | English | [Wiki home](Home.en.md)

A site can judge on its own server, on separate judge servers, or both.

- **`all` site plus remote judges:** the site keeps its own judge and the local AI worker, and remote judges share ordinary judging. AI programs run on the site's own judge.
- **`web` site plus remote judges:** the site does no judging and doesn't build a sandbox; remote judges do all judging, and also run AI programs (see [AI](#ai)).

```mermaid
flowchart LR
    Browser[Browser] --> Nginx[Nginx]
    Nginx --> Frontend[Frontend]
    Nginx --> Backend[Backend]
    Backend --> DB[MariaDB]
    Backend --> Redis[Redis]
    Backend --> MinIO[MinIO]
    Judges[Local or remote judges] <-->|Authenticated WebSocket /api/socket| Backend
    Judges --> Sandbox[Each judge's own sandbox]
    Judges -->|Signed /storage/ downloads| Nginx
    Backend -->|all role: local socket| AIWorker[Local AI worker]
    Judges -->|web role: AI files, signed uploads| Nginx
```

Judges connect to the site, so they need no open incoming port. They have no database, Redis or MinIO credentials: they receive tasks from the backend, download and cache test data through signed links, and send back results. There is one backend and one database; this isn't a high-availability cluster.

## Setting up the site

For a site that only serves the web:

```bash
sudo bash /tmp/llmoj-install.sh --repository houyhlouis/LLMOJ \
  --role web --public-url http://oj.example.com
```

Judges send their key when they connect, so set up [HTTPS](HTTPS.md) before connecting judges over the internet, or use a private network you control.

The installer already sets up WebSocket connections on `/api/socket` and points judge downloads (`services.minio.forJudge.urlEndpoint`) at `/storage/` on the public address. The database and MinIO stay reachable only from the site's server.

## Adding a judge

1. As a site administrator, open **Judge Machine** (`/judge-machine`), click **Add**, enter a name such as `judge-01` and confirm.
2. Click the key icon in the new judge's row to show its key, and save it in the judge server's private key file. Don't paste it anywhere else.
3. Set up the judge server as described in [Remote judges](Remote-Judge.md): run `sudo /opt/LLMOJ/runtime/node/bin/node /opt/LLMOJ/deploy/active-revision.mjs --prefix /opt/LLMOJ --json` on the web server (for both `all` and `web` sites — don't read `config/install-complete.json`, and don't rely on protocol version numbers alone), require `"status": "verified"`, check out that exact `commit` and matching sandbox image recipe on the judge, and confirm `git -C /opt/LLMOJ rev-parse HEAD` matches it on initial setup and after every upgrade or rollback.
4. When the judge's log shows "Successfully authorized as …", its row on **Judge Machine** shows **Online**.
5. Submit a simple C++ program and check that it's downloaded, compiled, run and Accepted. Also try a compile error, a time limit, a memory limit and cancelling, on each judge.

Register every judge separately with its own key: when a second connection uses the same key, it replaces the first. The `allowedHosts` field of a judge isn't checked when it connects; to restrict where judges may connect from, use a firewall, VPN or reverse proxy.

## The judge queue

Judge tasks are stored in the database (table `judge_job`), not only in Redis: a submission, hack or Self Eval run is saved together with its task, so restarting the backend or Redis loses no queued work. Redis only wakes up waiting judges, which also check for tasks every few seconds.

- Each task goes to one judge connection at a time, under a lease that the backend renews while the judge stays connected. The result is saved together with finishing the task, and a result from an older lease (for example from before a reconnect) is ignored.
- When a judge disconnects, its unfinished tasks are queued again at once. When the backend itself stops, its leases expire after 90 seconds, and another backend process, or the restarted one, queues them again. So a task may be judged more than once, but its result counts once.
- A task is given up after 5 interruptions, or after 10 failures to prepare it (for example because test data is missing). Its submission then shows **System Error** with the reason, and can be rejudged.
- Site administrators see the queue at the bottom of **Judge Machine**: tasks waiting or being judged, the judge holding each, retries, and the tasks given up in the last 7 days. The `libreoj_judge_jobs` metric reports waiting and running tasks.
- Every lease is recorded in `judge_job_attempt` with how it ended. Finished tasks and their records are deleted after 30 days.

## Which task comes next

When a judge's task thread is free, it gets the waiting task of the first class, and within a class the one queued first:

1. **Live contests** (`live_contest`, priority 0): new submissions to a contest that hasn't ended.
2. **Practice** (`practice`, priority 1): other new submissions. A user with many submissions waiting, or who used much judging time in the last 15 minutes, comes after others (`preference.serverSideOnly.dynamicTaskPriority` in `backend.yaml`).
3. **Rejudges**, and preparing Self Eval (`rejudge`, priority 2).
4. **Hacks** and **Self Eval** runs (`hack_and_self_evaluation`, priority 3).
5. **AI** program runs and priority-4 shadow submissions (`ai`, priority 4). Multi-consumer judges count both together, run at most their AI slots of them at once, and always keep at least one thread for official work. When an AI step with `aiCleanupAck` ends and a submission still in flight had to wait, the freed slot stays reserved for submissions for as long as that submission waited, at most one second and at most a quarter of the finished AI step.

Two settings in **Site management** → **Judging** change this. They apply within a few seconds and are recorded in the audit log:

- **Task threads each judge machine keeps for running contests** (0 by default): while a contest is running, a judge whose other tasks fill all but this many of its threads gives the rest only to contest submissions. A long rejudge or AI run then can't delay a contest. A judge needs more task threads than this to keep any, and the threads idle when no contest submission waits.
- **Minutes before a waiting task is moved ahead** (30 by default): each backend counts nonempty, non-reserved claim opportunities per eligibility group (sorted task-type set, excluded requirements and background eligibility). Every fifth opportunity offers the oldest eligible job past this age first, **even under sustained live arrivals**; live-only reserved threads never participate, and contention retries retain that turn. 0 turns this off.

The `libreoj_judge_queued_jobs_by_class`, `libreoj_judge_task_queue_time_seconds`, `libreoj_judge_assigned_tasks` and `libreoj_judge_execution_*` [metrics](Operations-Configuration.md#metrics) report queue waits and per-judge execution state, and [doctor](Operations-Configuration.md#doctor) warns when contest submissions wait.

For judges that report capacity, selecting a lease is separated from preparing and delivering the task: a slow preparation on one task thread (for example, an AI task or comparison) occupies only that thread's slot and no longer holds up other task threads. Judges without capacity information keep serialized assignment. Every search starts from the front (`priority`, creation time, then task ID; aged turns work as above). Simultaneous selections from a judge's `taskConsumingThreads` still respect contest-reserved threads and the joint AI and background cap; if delivery fails or the lease cannot be confirmed, the lease is released with its attempt fence.

## Draining, keys and capabilities

These actions are on the **Judge Machine** page for site administrators. Every change is recorded in the audit log (`judge_client.add`, `delete`, `reset_key`, `drain`, `resume`).

- **Drain** (pause icon) stops sending new tasks to a judge; it finishes those it has. Its status shows **Draining** while it's still judging, then **Drained**: you can now stop, upgrade or resize it without interrupting judging, while the other judges take the queue. It stays drained after reconnecting, or after the backend restarts, until you **Resume** it (play icon). Draining doesn't affect the local AI worker, which doesn't use the queue; AI program runs on judges are queued and drain like other tasks.
- **Reset key** and **Delete** take effect at once: the judge is disconnected from every backend process, and its unfinished tasks are queued again for other judges. Reset a key that may have leaked, then put the new key on the judge server.
- **Capacity:** when a judge connects, it reports its protocol version, the task types it can run, its task threads, judge slots, slots for AI checks and memory budget, shown in the **Capacity** column. The backend sends it only the task types it reported. An older judge reports nothing and is marked **Legacy**: it receives only submissions, so hacks and Self Eval runs wait until an updated judge is online.
- **Runtime:** a judge of protocol version 3 also reports its judge program (a digest of its source files), its sandbox image and its Node.js version, shown with its capacity. Each result records them, with the judge machine ([What judged a result](Submissions.md#what-judged-a-result)). When online judges report different judge programs or sandbox images, the page warns that a submission may get a different result depending on which one judges it: update them to the same version. Judges of protocol version 3 also check test data against its [content hashes](Submissions.md#content-hashes); older ones still judge, without either.
- **Failure evidence:** a judge of protocol version 6 also keeps the evidence of a failed AI run; see [AI](#ai).
- **AI program settings:** a judge of protocol version 7 runs each AI program with the compile options, limits and CPU class it will be judged with, seeing only its own compiled program; see [AI](#ai).
- **Recoverable AI runs:** a judge of protocol version 8 reports how it made each AI program run's result (its judge program and sandbox image, and what it reused) with the SHA-256 of every case, keeps a job's compiled programs and the inputs its generators made so that a run a restart interrupted, or the run after a repair, runs again with them, and runs replays of kept failures. See [AI](#ai).
- **Execution models and policy versions:** a judge of protocol version 9 also announces the AI execution models it supports (batch, interactive, communication run twice; not persistent two-role sessions), the AI quality policies and result receipt versions it understands, and compiles and links programs against a task's grader and headers. Only judges of protocol 9 that announce quality policy 2 and receipt version 1 are sent AI program runs, checked before any program or file address is sent; a task whose execution model no judge supports stops as needing configuration. Ordinary judging works with older judges as before. Judges that also advertise `exactSubmissionScoring` run exact fractional scoring directly; for older judges, the backend computes canonical scores from the returned per-case verdicts (see [Subtask and testcase weights](Judge-Configuration.md#subtask-and-testcase-weights)). Protocol 9 judges that advertise `executionScheduling: 1` enforce local class queues, overtake protection and `officialMemoryReserve`, and send `executionStatus` snapshots on connect and every 5 seconds (expiring after 15 seconds without reports or on disconnect); older protocol 9 judges remain compatible without those local guarantees or worker metrics, so drain, update and restart every remote judge to enable them. For the newer AI execution guarantees (reusable build and correctness receipts, shared candidate checks, protected samples, holdout exclusion, deterministic dataset seeds, seeded generator replay, whole-program helper optimization with the pre-publication link check, and bundled results), judges advertise optional capabilities (`buildReceipts`, `verificationReceipts`, `protectedSamples`, `sharedQualification`, `filteredQualification`, `holdoutExclusion`, `datasetSeeds`, `generatorReplay`, `wholeProgram`, `selfEvalProbe`, `resultBundle`, `semanticControls` version 1 and `verifiedTargets` version 1 for verified test data and helper checks, plus `protocolExecution: 1` and `protocolDefaults: 1` for interactive and communication jobs) while keeping protocol 9, quality policy 2 and receipt version 1. Update judges first before enabling these policies for new jobs: each job writes its sorted requirements into `judge_job.requirements`, so older judges leave newer jobs alone while continuing to take ordinary and compatible older work (one fully capable judge can serve new operations in a mixed fleet). Site administrators see each judge's versions under **Deployment identity** on the AI configuration page; see [AI](AI.md#deployment-identity-and-diagnostics).
- **Architecture:** a judge of protocol version 5 also reports the C and C++ architectures it builds: amd64 judges both 64-bit and 32-bit, arm64 judges 64-bit only. What a task needs beyond every judge's abilities (today, 32-bit programs) is stored with its job in `judge_job.requirements` (submitted C/C++ architecture on admission or rejudge; checker, interactor or grader requirements discovered on preparation are saved when requeuing). Because it is stored in the database, every backend shares it across restarts and requeues, so judges that lack the requirement leave the task alone while supporting judges take it. The page compares sandbox images only between judges of the same architecture. See [ARM64 servers](ARM64.md#mixed-judge-machines).

To change a judge's number of slots, see [Judge configuration](Judge-Configuration.md#changing-the-number-of-slots). Work on one judge at a time, and check it before moving on to the next.

## AI

AI features that only call a model, such as editing, translation and search, work in every layout. Checking AI reference solutions and generating test data also compile and run programs: generators, reference solutions, validators and checkers.

- **`all` site:** the site's own judge runs them through its local AI worker, through a local socket and private directories. Remote judges don't take over this work, unless `LLMOJ_AI_EXECUTION=judges` sends it through the judge queue as on a `web` site.
- **`web` site** (no local AI worker): each run is a task in the judge queue, shown as **AI program run**, which any online judge of judge protocol 9 that announces quality policy 2 and receipt version 1 (plus any optional capability the job requires in `judge_job.requirements`) takes (one of protocol version 4 to 8 still judges submissions, but is sent no AI runs: update it). The judge downloads the hidden samples through signed links and checks them against their [content hashes](Submissions.md#content-hashes), runs the programs in its sandbox within its AI slots, and uploads what they generate through signed forms. When build receipts and `LLMOJ_AI_RESULT_BUNDLE` are enabled (default; `0` disables packing), eligible result files up to 1 MiB each (12 MiB of data and 10,000 members in all) are packed into one signed 16 MiB `results-v1.bundle` with verified trailer and SHA-256 digests, while larger or excess objects stay individually addressable (packing can fall back per delivery for older judges). When `LLMOJ_AI_REMOTE_PROMOTION` is enabled (default; `0` disables storage-side copy; see [AI environment](AI-Environment.md#test-data-publication-switches)), eligible distinct whole case files uploaded to temporary targets are promoted directly into private staged manifest objects via conditional server-side copies and authenticated size and SHA-256 readback; if storage doesn't support conditional copy (or the switch is `0`), the backend falls back to downloading each file and uploading it again. When a remote run finishes and commits, the backend wakes waiting AI jobs immediately over the existing Redis channel `judge-jobs-available` (`ai-finished:<taskId>`, distinct from the ordinary queue message `"1"`). The waiter registers before reading SQL so a commit during that read isn't missed, rechecks the database row and job lease on wakeup, and still polls on a jittered 4.5–5.5 second interval if the message is lost. A remote AI worker that announces cleanup acknowledgements (`aiCleanupAck: 1`) keeps its AI place taken until it acknowledges that it cleaned up (cancellations follow the same acknowledgement path); if it doesn't finish cleanup within five minutes after its final report, the backend disconnects it so the place can't stay taken, while the committed result already wakes its AI job immediately. Older judges that don't announce this release the place with their final report as before. The AI job's result is the same either way. When a run fails, a judge of protocol version 6 uploads its evidence (the input, outputs and diagnostics involved) through signed forms before it reports the failure, and the backend checks each file against what the judge reported before keeping it; see [Failure details](AI.md#failure-details). An older judge's failures show only their message. The runs give each program the settings of its role, as the backend sends them: a checker, interactor or manager the problem already has keeps its own compile options and limits, and one the AI job writes gets the explicit limits it's published with; see [Scoring and judging settings](AI.md#scoring-and-judging-settings). If the backend restarts while a judge runs one, the AI job waits for the same run again, and a judge that restarts gets its unfinished tasks back as soon as it reconnects (any task, not only AI runs; before, they waited for their 90-second lease to run out); see [When a job is interrupted](AI.md#when-a-job-is-interrupted).

AI runs wait behind all other judging. A judge with several task threads keeps at least one for other work, and runs at most as many AI runs at once as its AI slots; a judge with a single task thread runs none. If no capable judge takes a run within 15 minutes, an accepted AI job fails (`SANDBOX_UNAVAILABLE` if none connected, or `AI_CAPABILITY_UNSUPPORTED` when judges are too old for the job's checks: **The judges are too old for this job's checks** / **Update the judges, then retry.**). New job estimates refuse at once without waiting. To choose where AI programs run, set `LLMOJ_AI_EXECUTION` for the backend (see [AI environment](AI-Environment.md)).

Model and search keys stay on the site: a judge only gets the programs and data to run, as when judging. A judge running AI programs sees the reference solution and hidden samples, just as it sees test data and checkers when judging. Don't replace the local socket with an open TCP port or a shared directory.

## Troubleshooting

- **A judge can't connect:** check the site's address, HTTPS, WebSocket forwarding of `/api/socket`, and the judge's key.
- **A judge is online but downloads fail:** check whether the download links point to `127.0.0.1`, port 19000 or an address the judge can't reach, and check how `/storage/` is forwarded.
- **Judges keep disconnecting each other:** two of them share a key.
- **cgroup errors:** check systemd delegation, cgroup v2 and the kernel.
- **AI checks fail with `SANDBOX_UNAVAILABLE` on a `web` site:** no judge took the run within 15 minutes. Update a judge to the current version (protocol version 9, which lists **AI program run** under **Capacity**), resume it if it's drained, and give it at least two task threads.
- **Hacks or Self Eval runs keep waiting:** check that an online judge that isn't drained runs the current version (not **Legacy**) and lists them under **Capacity**.
- **A judge gets no tasks:** check whether it's drained, and resume it.
- **A submission fails with "doesn't match its recorded content":** the stored file changed after it was accepted (in object storage, or by a second upload with the same upload form). Upload the file again and rejudge. If it happens for many files, check the object storage's disk.

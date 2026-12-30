# Using the API

[简体中文](API.zh-CN.md) | English | [Wiki home](Home.en.md)

Everything the website does goes through the backend's HTTP API, so scripts can do the same: list problems, submit, follow judging, export results. This page describes the conventions every endpoint shares. For who may call what, see [Permissions](Permissions.md).

## Endpoints and their description

- Endpoints are `https://<your site>/api/<module>/<action>`, for example `/api/problem/queryProblemSet`. Almost all are `POST` with a JSON body (`Content-Type: application/json`) and a JSON answer; a few reads are `GET`.
- The backend describes every endpoint, its request and its answer in OpenAPI: the page `/docs` and the document `/docs-json` on the backend itself. An installation's Nginx passes only `/api/` on, so open them on the server (`http://127.0.0.1:2002/docs`, or through an SSH tunnel), or on a [development stack](Development.md).
- The website's TypeScript client is generated from that description, in `packages/frontend/src/api-generated` (`types.d.ts` has every request and answer type). After changing the backend's API, regenerate it with `node packages/frontend/scripts/generate-api.js --from-backend-build` once the backend is built.

## Signing in

1. `POST /api/auth/login` with `{"username": "...", "password": "..."}` (or `"email"` instead of `"username"`). It needs a [proof of work](#proof-of-work-and-human-verification).
2. The answer has a `token`. Send it with every later request: `Authorization: Bearer <token>`.
3. An account with [two-factor sign-in](Two-Factor-Sign-In.md) gets a `twoFactorChallenge` instead. `POST /api/twoFactor/completeLogin` with that `challenge` and a `totpCode` from the authenticator app (or a `recoveryCode`) then gives the token.
4. `POST /api/auth/logout` with `{}` ends the current device's session. It accepts `Authorization: Bearer <token>` or a same-origin session cookie with `X-Session-Mode: cookie` (the bearer token takes precedence when both are sent), always expires the cookie, and returns one of:
   - `201 {"outcome": "revoked"}` when Redis removed the session immediately (audited as `auth.logout`).
   - `201 {"outcome": "not_signed_in"}` when no valid signed session credential was sent or the session was already gone.
   - `201 {"outcome": "pending", "error": "SESSION_REVOCATION_PENDING"}` when Redis could not confirm deletion immediately and the backend recorded a durable `session_revocation` row (audited as `auth.logout.pending`). Every backend rejects that session ID at once while a background worker retries Redis removal in batches of 100 every 30 seconds; discard your local token or session marker as usual.
   - `503 {"outcome": "pending", "error": "SESSION_REVOCATION_UNAVAILABLE"}` when neither Redis nor SQL could confirm or record the revocation.
   When a session has expired or been revoked, a later request's answer has the header `X-Session-Ended: 1` and is handled as a visitor's; sign in again. If Redis or `session_revocation` is temporarily unreachable while checking a validly signed session credential, the server returns `503 {"error": "SESSION_STORE_UNAVAILABLE"}` instead of `X-Session-Ended: 1` — keep the token and retry once service recovers.

The website's own pages, on the API's origin, keep their session in an HttpOnly cookie instead (they send `X-Session-Mode: cookie`, and get a marker `cookie:<session ID>` that is no credential). Scripts and pages on other origins always use the token. A token is a full session of the account: keep it secret, and use an account with only the permissions the script needs.

Some changes (a password or email address, two-factor settings, ...) need a recent password entry: the answer is the error `REAUTHENTICATION_REQUIRED`, and nothing was changed. Confirm the password as described in [Confirming sensitive changes](Two-Factor-Sign-In.md#confirming-sensitive-changes), then send the request again.

## Proof of work and human verification

Requests that cost the site something (signing in, registering, sending email codes, resetting a password, creating a problem or adding a file to one, preparing an answer file upload, submitting, creating a discussion or reply) need a proof of work:

1. `POST /api/proofOfWork/issueChallenge` with `{"action": "submit_problem"}` (the action of the request; the generated client names them). The answer has an `id`, `randomData`, a `difficulty` and `expiresAt`.
2. Find a number `nonce` (0, 1, 2, ...) for which the SHA-256 of `randomData` followed by the nonce in decimal, written as hexadecimal, starts with `difficulty` zeros.
3. Send the request with the header `X-Proof-Of-Work: {"id": "...", "nonce": 12345, "response": "<the hexadecimal hash>"}`.

A challenge works once, for one action, from the address (and session) it was issued to, for 5 minutes. A client can get at most 20 challenges in 10 seconds. The difficulty is `security.proofOfWork.difficulty` (submitting has `expensiveActionDifficulty`) in the [backend configuration](Backend-Configuration.md). When the site has human verification on, submitting also needs the header `X-Captcha-Result`, which scripts can't produce.

Accounts with the privilege **Skip human verification** (set by an administrator on the account's **Privileges** page) need neither. Give it to a dedicated account for robots and virtual judges, not to people.

## Answers and errors

- **Success:** HTTP 200 or 201 with a JSON answer.
- **Expected failures** are part of the answer, with HTTP 200 or 201: `{"error": "NO_SUCH_PROBLEM"}`, `{"error": "PERMISSION_DENIED"}`, `{"error": "STATEMENT_CHANGED", "current": ...}`, `{"error": "PROBLEM_IN_USE", "summary": ...}`, `{"error": "PROBLEM_ARCHIVED"}`, `{"error": "OPERATION_CONFLICT"}`, `{"error": "OPERATION_OWNER_CHANGED"}`, `{"error": "RECEIPT_NOT_FOUND"}`, `{"error": "JUDGE_INFO_CONFLICT", "currentRevision": 4}` (when `expectedRevision` on `problem/updateProblemJudgeInfo` is stale), `{"error": "AMBIGUOUS_ZIP_PAIR"}` / `{"error": "AMBIGUOUS_TESTCASE_FILES"}` / `{"error": "EXPLICIT_TESTCASES_REQUIRED"}`, `{"error": "PLAN_CONFLICT"}` / `{"error": "PLAN_MISMATCH"}` / `{"error": "PLAN_EXPIRED"}`, `{"error": "ATTACHMENT_REVIEW_CHANGED"}` / `{"error": "INVALID_ATTACHMENT_SELECTION"}`, `{"error": "AI_JOB_BUSY"}` / `{"error": "AI_REPLAY_BUSY"}`, `{"error": "AI_PROTOCOL_HELPER_MISSING"}` / `{"error": "AI_PROTOCOL_HELPER_UNSUPPORTED"}`, `{"error": "INVALID_AI_TRANSLATION"}` / `{"error": "INVALID_AI_STATEMENT"}` / `{"error": "DISCUSSION_CHANGED_DURING_AI"}`, `{"error": "CANDIDATE_REGENERATION_REQUIRED"}`, `{"error": "CANDIDATE_FINISHED", "candidate": ...}`, and so on. The generated client lists each endpoint's codes.
- **HTTP errors:** 400 for a malformed request or a refused request state (such as `HACK_TARGET_DATA_UNAVAILABLE` when a hack or STD copy's pinned target data is gone, `VIRTUAL_RUNS_EXIST` on `contest/save` when changing whole-second `startTime` or `endTime` after virtual participation started, `INVALID_JOB_CURSOR` on `ai/jobsSummary`, `INVALID_COMPARISON_WAIVER`, or omitting `confirm: true` on `contest/applyRejudge`), 403 when a site permission, feature switch (`CLARIFICATIONS_DISABLED`, `CLARIFICATIONS_CLOSED`, `AI_MANIFEST_DISABLED`) or a proof of work refuses it, 404, 409 when the request conflicts with active or changed state (such as `REJUDGE_IN_PROGRESS`, `REJUDGE_OPERATION_MISMATCH`, `CANDIDATE_MODE_DISABLED`, `CANDIDATE_INCOMPLETE`, `CANDIDATE_COMPARISONS_CHANGED`, `CANDIDATE_STALE`, `CANDIDATE_DIGEST_MISMATCH`, `OPERATION_OWNER_CHANGED`, `OPERATION_CONFLICT`, or publishing a reviewed contest rejudge while copying rows), 429 when the address sent too many requests (`security.rateLimit`: 200 in 10 seconds by default, or `RATE_LIMITED` within the 30-second per-user cooldown on `contest/ask`), 500 for an unexpected server failure, and 503 when a backing store is temporarily unavailable:
  - Exception responses have the shape `{"statusCode": <number>, "error": "<UPPERCASE_CODE>", "requestId": "<uuid>"}` (with `error` matching `^[A-Z][A-Z0-9_]*$`, falling back to a status code name such as `BAD_REQUEST`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `PAYLOAD_TOO_LARGE`, `RATE_LIMITED`, `INTERNAL_ERROR` or `SERVICE_UNAVAILABLE`). Two exceptions include typed recovery fields: `REJUDGE_IN_PROGRESS` keeps `batchId`, and `SESSION_REVOCATION_UNAVAILABLE` keeps `outcome: "pending"`.
  - `{"error": "INTERNAL_ERROR", "requestId": "..."}` (HTTP 500) for an unexpected failure.
  - `{"error": "LOCK_LEASE_LOST", "requestId": "..."}` (HTTP 500) when an operation lost the Redis lock that protected it (Redis became unreachable, slow, restarted or evicted the lock, or the backend process paused past the lock's lease). Nothing the operation would have written after the loss is written; a step it completed before the loss may have been saved, so reload the resource before retrying.
  - `{"error": "SESSION_STORE_UNAVAILABLE"}` (HTTP 503) when a signed session credential cannot be verified because Redis or `session_revocation` is temporarily unavailable; keep the credential and retry.
  - `{"error": "DATA_VERSION_UNAVAILABLE"}` (HTTP 503) on `submission/submit`, `contest/submit`, `submission/rejudgeSubmission` or `contest/rejudge` when judging data version metadata cannot be captured; nothing unpinned was saved or replaced, so retry after recovery.
  - `{"error": "SELF_EVAL_HISTORY_UNAVAILABLE"}` (HTTP 503) on `selfEval/list` when reading self-evaluation history fails operationally (distinct from an empty list).
  - `{"outcome": "pending", "error": "SESSION_REVOCATION_UNAVAILABLE"}` (HTTP 503) on `auth/logout` when neither Redis nor SQL could confirm or record sign-out.
- **Request IDs:** every answer has an `X-Request-Id` header, and a server error repeats it in its body. A client may send a single 36-character RFC variant UUID (versions 1–8) in `X-Request-Id`; invalid or repeated values are replaced with a newly generated UUID. Prefer the returned header. Quote it when you report a problem: the server's log line for the request has the same ID. Client disconnects and requests lasting 60 seconds or more log one line containing the ID, the registered route template (never query strings, headers or bodies), the status or `client gone`, and elapsed milliseconds. Bootstrap failures return HTTP 500, `Cache-Control: no-store`, `text/plain; charset=utf-8`, a new `X-Request-Id`, and localized plain text with the ID (Chinese when `Accept-Language` starts with `zh`, English otherwise). In the browser, read requests wait up to 60 seconds without response data, changes up to 5 minutes, and long operations (such as packages, archives, contest exports/rejudges and AI checks) up to 60 minutes.

## Pages of results

Lists are read in pages: `skipCount` (how many to skip) and `takeCount` (how many to return), with an upper limit per endpoint (`queryLimit` in the backend configuration; a larger `takeCount` is refused). Answers give the total `count` where the endpoint has one. Contest lists use `page` instead (30 rows per page). Results change while you read: to read everything, use a cursor where supported, or go by ID ranges or filters rather than page numbers alone.

### Cursors alongside offsets

Four list endpoints accept an optional string `cursor` alongside the existing `skipCount` / `page`:

| Route | Order | Response cursors and count |
| --- | --- | --- |
| `user/getUserList` | `rating` or `acceptedProblemCount` descending, then `id` descending | `{userMetas, count, nextCursor, previousCursor}` |
| `discussion/queryDiscussion` | `sortTime` (latest activity) descending, then `id` descending | `{discussions, count, nextCursor, previousCursor, ...}` |
| `contest/list` | `startTime` descending, then `id` descending | `{contests, total, canCreate, nextCursor, previousCursor}` |
| `user/queryAuditLogs` | `time` descending, then `id` descending | `{results, count, nextCursor, previousCursor}` |

Omit `cursor` for the first page. For Next, pass the current `nextCursor` unchanged as `cursor`; for Back, pass `previousCursor` (for example `"before:rating:1500:71"`) the same way, keeping the same filters, sort order, locale and page size. Either cursor being `null` disables that direction. Both directions return rows in normal descending order, so no reversal or cursor stack is needed. Supplying `cursor` overrides `skipCount` or `page`. The site's own pages follow these cursors, while an address with `?page=N` still opens page `N` directly. Reset when the account, filter or sort changes. `count` / `total` covers all matching records before seeking. On `user/getUserList` (`userMetas[].rank`) and the homepage (`topUsers[].rank`), `rank` is the global competition rank (1 plus the count of users with a strictly higher value), shared across ties and across pages (for example `1, 2, 2, 4`). A cursor only records position and never grants access; invalid or sort-mismatched cursors return HTTP 400 `BAD_REQUEST` (restart from the first page).

`POST /api/contest/ranklist` enables paging only when a top-level `pageSize` (integer `1..200`, `page` defaults to `1`, max `100000`) is sent; omitting `pageSize` still returns the full board (see [Contest rules](Contest-Rules.md#ready-score-tables-and-paged-standings)).

### Team lists, audit details, activity calendar and capacity

- **Team lists (`team/get`, `team/members`, `team/assignment`).** All three accept optional 1-based `page` (default `1`, default size `30`; `team/members` and `team/assignment` accept `pageSize` `1..100`, resources stay at `30`) and `search` (up to 200 characters, trimmed, case-insensitive substring match with `%`, `_` and `\` matched literally). A decimal `search`, with or without `#` (such as `"31"` or `"#31"`), also matches the exact returned `id` on `team/get` or `userId` on `team/members` and `team/assignment`, sorting a visible exact match first (including in `ids`) while preserving literal text matching and all other filters. `team/get` returns `resourceTotals` per kind (`problems`, `contests`, `discussions`, `assignments`, `files`) and accepts `resource` and `archived`. `team/get` and `team/members` also accept independent `groupPage` and `groupPageSize` (`1..200`), returning `groupPage`, `groupPageSize`, `groupTotal` and `groups` in ascending group ID order. `team/members` accepts `status` (`all`, `active`, `pending`, `blocked`), `group` (numeric ID or `"none"`), `ids: true` (member managers only; up to 1,000 matching user IDs across pages), and `userIds` (1–1,000 distinct positive integers, e.g. from an assignment's `assignedUserIds`; unknown, nonmember and hidden users are omitted before intersecting with other filters), returning `total` and unfiltered visible `memberTotal`. `team/assignment` returns `page`, `pageSize` and `total`; `team/exportAssignment` always exports all authorized assigned members.
- **Audit logs (`user/queryAuditLogs`).** Accepts optional `from` (inclusive) and `until` (exclusive) ISO timestamps with offsets; reversed or empty ranges return HTTP 400. When both `userId` and `username` are sent, they must refer to the same account (otherwise `{error: "NO_SUCH_USER"}`). Summaries return nine scalar fields plus object metadata and `canViewDetails`, omitting statement bodies, reply content and detailed change payloads (`details` is omitted or `null` except redacted AI summary metadata). Only site administrators may pass `detailId` with `takeCount: 1` (no `cursor` or `skipCount`) to read one entry's `details` (for statement edits, `{oldStatement, newStatement}`); non-admins receive `PERMISSION_DENIED`. Missing or restricted references yield `null` object metadata and `null` details.
- **Activity calendar (`user/getUserDetail`).** Adds `activityAvailable: boolean`. When `true`, `submissionCountPerDay` contains 377 local-day practice submission counts (oldest through today in the requested `timezone`, possibly all zeroes). When `false`, `submissionCountPerDay` is `[]`.
- **Problem list projection (`problem/queryProblemSet`).** Each row's `submission` carries only `id`, `isPublic`, `codeLanguage`, `answerSize`, `score`, `status`, `submitTime`, `timeUsed` and `memoryUsed` (problem metadata retains `isArchived`).
- **Judge capacity (`capacity/hint`, `capacity/status`).** Both require site access and reject unauthorized callers with HTTP 403. Reads come from a process cache refreshed every 15 seconds; only a fresh report of a connected judge counts (active session heartbeat within 60 seconds and capabilities bound to that session; samples expire after at most 30 seconds or when a counted heartbeat reaches 60 seconds, and an offline judge with no revocation record no longer makes the sample `unknown`). Pages should not poll `capacity/hint`.
  - `POST /api/capacity/hint` (any signed-in site user): send `{"role": "Submission"|"Hack"|"SelfEvalPrepare"|"SelfEval"|"AiExecution", "architecture"?: "64"|"32", "locale"?: "zh_CN"|"en_US"}` before expensive work (default `architecture` `"64"`, default English). Returns `{state: "available", queued: 0}`, `{state: "waiting", queued, message}` (e.g. `"1 task of this kind is waiting."` or `"3 tasks of this kind are waiting."`, with no order or timing promise), or `{state: "unavailable"|"unknown", message}`.
  - `POST /api/capacity/status` (site administrators only, body `{}`): returns `{status: "unknown"}` or `{status: "ok", checkedAt, onlineJudges, rows}` with ten role × target rows (`role`, `architecture`, `requiredProtocol`, `compatibleJudges`, `slots`, `protocols`, `hosts`, `queued`, `oldestEligibleAt`, `ageSeconds`). `slots` are compatible shared capacity (do not sum across roles); `queued` counts only eligible waiting jobs (excluding leases and deferred retries).

`POST /api/ai/jobsSummary` uses opaque value cursors instead of offsets: pass `section` (`"history"` or `"attention"`), optional `problemId`, `limit` (`1..100`, default `50`), optional `cursor` from the previous page's `nextCursor`, and optional `ifVersion` (allowed only on the first `history` page without `problemId` or `cursor`). Each job's `createdAt` has 6-digit UTC microsecond precision, `nextCursor` is `null` at the end of that owner/section/problem slice, and a cursor from another account, section or problem filter (or a malformed cursor) returns HTTP 400 `INVALID_JOB_CURSOR`. `contest/rejudgeBatch`, `contest/rejudgeCandidate` and `contest/clarifications` also page by `cursor` / `nextCursor` (up to 50 items per page; `contest/clarifications` marks only the returned page read).

Advisory preview and candidate-review endpoints let clients check consequences before committing changes or spending model credits: `problem/validateJudgeData` (dry-run judge-data report on unsaved draft settings), `ai/importPreflight` and `ai/retryPreview` (model routing and logical generation estimates without starting a job or holding a reservation), `ai/candidate` with `ai/approveCandidate` and `ai/discardCandidate` (when AI test data waits for owner approval), and `contest/startRejudge` (`mode: "official"` or `"candidate"`) with `contest/rejudgeCandidate`, `contest/applyRejudge`, `contest/discardRejudge` and `contest/revertRejudge`.

`POST /api/ai/jobDetail` accepts an optional JSON boolean `includeSpans` (strings, integers, objects and `null` fail DTO validation with HTTP 400). When the owner has an explicit `ReadProblemData` denial, `ai/jobDetail` returns `testDataWithheld: true` and keeps only state, times, counts, tutorials, translation suggestions and basic actions—omitting data, programs, checks, failures, candidate, usage details (`metrics: null`, `measurements: null`) and diagnostics export (and `ifRevision` does not short-circuit so a revocation replaces cached views). Changed owner replies include nullable `measurements`; omitting `includeSpans` or passing `false` leaves out `criticalPath`, `operations` and `spans` while reporting `pathOmitted`, `operationsOmitted` and `spansOmitted`, and `includeSpans: true` returns bounded lists (up to 256 critical-path items, 128 judge operations and 256 spans). Authorized `ifRevision` matches still return `{unchanged: true, id, revision}` even when `includeSpans` is `true`, and administrator-only reads of another owner's job return the closed four-field shape `{unchanged: false, id, revision, metrics}` (`metrics` nullable `AiJobMetricsDto`, with no `summary`, `job`, `measurements` or other owner fields even when `includeSpans` is `true`). `measurements` tracks `sequenceGaps` separately from `omitted`, records `judgeReport` and per-lease `leaseFence`/`remoteQueue` wait (from each lease's `availableAt` to dispatch; missing or unfenced waits leave the total `null` and `complete: false`; a report that never arrives leaves affected physical work `null` and the trace incomplete, while a valid report that arrives late restores completeness and adds its work without replacing the winning result), and sums `stateBytes` from bound checkpoint `UPDATE` parameters. Decreasing cumulative usage reports keep their settled high-water totals with incomplete coverage and `null` cost; missing billable search or generation rows mark `truncated: true` and leave token totals, `searchCredits` and `cost` unknown (`null`). On interrupted leases, legacy `metrics.phases.compilations` and `seedRuns` withhold partial counts (`null`) while complete physical telemetry restores compilation totals on owner detail. Recent `POST /api/ai/usage` rows can include a nullable numeric `accounting` snapshot (cumulative for background polls; use `jobDetail` for reconciled totals). `POST /api/ai/exportDiagnostic` (`exportVersion: 2`) and `POST /api/site-management/diagnosticBundle` (`bundleVersion: 2`) include `sections` retention and omission metadata.

## Uploading files

Files (answer archives, test data, attachments, team files) never pass through the backend. Each upload takes three steps:

1. Call the endpoint with `uploadInfo: {"size": <bytes>, "uuid": null}` (some endpoints have a separate prepare call, such as `submission/prepareFileUpload`). The answer has a `signedUploadRequest`: `method`, `url`, `extraFormData`, `fileFieldName` and the upload's `uuid`.
2. Send the file to that `url`: for `POST`, as a multipart form with the `extraFormData` fields and the file in `fileFieldName`. The form works for 10 minutes and accepts exactly the declared size.
3. Call the endpoint again with `uploadInfo: {"size": <bytes>, "uuid": "<the upload's uuid>"}`.

In step 3 the backend copies the uploaded object to one that no form can write, checks its size and records its SHA-256, and only then registers the file with the change. `FILE_NOT_UPLOADED` means the upload isn't there (expired or not sent), and a size that doesn't match is refused.

Large ZIP archives — problem test-data ZIPs (`problemId` set) and portable [problem packages](Problem-Authoring.md#7-export-or-import-a-problem-package) (format version `2` with `protectedFileHashes`; version `1` imports with all test data treated as protected; `purpose: "package"` without `problemId`; `problem/exportPackage` mints a 10-minute signed download URL) — use resumable upload sessions under `POST /api/problem/archiveUpload/{prepare,part,status,complete,cancel}` (proof of work `add_problem_file` on `prepare`, 22 bytes to 8 GiB, one signed form up to 32 MiB or 32 MiB parts from part `1` above 32 MiB, 10-minute renewable forms, 24-hour idle and 7-day absolute session limits, 48-hour sealed claim window). Once `complete` seals the archive, inspect it first (`problem/inspectTestDataZip` or `problem/inspectPackage`, creating a 1-hour plan with a verified `digest`), then either commit (`problem/applyTestDataZip` or `problem/importPackage`, retaining a 24-hour idempotent receipt) or discard the plan (`problem/discardTestDataZip` or `problem/discardPackage`) before cancelling an unused sealed upload.

## Following judging live

Submission pages update live through Socket.IO 4:

- Connect to the site's address with path `/api/socket`, namespace `/submission-progress`, transport `websocket` only, and the [msgpack parser](https://github.com/socketio/socket.io-msgpack-parser).
- The handshake query has `subscriptionKey`: the `progressSubscriptionKey` that `submission/querySubmission` and `submission/getSubmissionDetail` return while submissions are being judged. A key belongs to the account and session that got it, and works for 24 hours.
- The server sends `message` events with a submission ID and a [jsondiffpatch](https://github.com/benjamine/jsondiffpatch) delta against the previous message for that submission on this connection; the first one for a submission is against nothing. Permissions are checked again before every message.
- **After a disconnection**, a new connection starts over: each submission's first message is complete again, so apply deltas only within one connection. When the server closes the connection itself (it no longer accepts the key, for example after signing out), don't retry with the same key: read the submissions through the API again, which gives a fresh key while they're still being judged.

The `/judge` namespace on the same path is for [judge machines](Distributed-Judging.md), not for clients.

## An example

With `curl` and a token from signing in:

```bash
curl -s https://oj.example.com/api/problem/queryProblemSet \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"locale": "en_US", "skipCount": 0, "takeCount": 20}'
```

The answer lists the problems this account can see, and `count`. To try requests without touching a real site, start a [development stack](Development.md) and use its backend.

## Archiving and deleting problems

- `problem/getProblem` and `problem/queryProblemSet` include `isArchived: boolean` in each problem's metadata; `contest/problem` adds top-level `isArchived: boolean` and returns `submittable: false` when archived. Both submit routes and both upload-preparation routes return `{"error": "PROBLEM_ARCHIVED"}` for archived problems.
- `problem/queryProblemSet` accepts optional `archived: boolean` (absent or `false` returns active problems only; `true` returns archived only). `permissions.filterArchived` (returned in normal non-title-only queries) indicates whether the caller may filter all archived problems; other signed-in users may filter their own by passing their own `ownerId`. Otherwise `archived: true` returns `PERMISSION_DENIED`.
- `studyList/get` omits archived items from `list.items` and details, while keeping their notes and original positions on the server when the visible list is saved. Archiving, restoring or deleting a hidden problem increments the list editor's version; handle the resulting HTTP 409 by reloading the list.
- `problem/getProblemDeletionSummary`, `problem/archiveProblem`, `problem/restoreProblem` and `problem/deleteProblem` all take `{"problemId": 42}` (internal ID), require `ViewProblem` and the problem's `Delete` permission (team policy still applies), and return `{error?: "NO_SUCH_PROBLEM" | "PERMISSION_DENIED" | "PROBLEM_IN_USE", summary?: ...}`. Archive and restore are idempotent and return `{}` on success. Delete rechecks dependencies under lock; a blocking count returns `PROBLEM_IN_USE` with a fresh `summary`. There is no forced delete or silent archive. `keptVersions` counts explicitly kept data versions (positive blocks deletion until released). `files` counts distinct linked file IDs, including data snapshots.

```json
// POST /api/problem/getProblemDeletionSummary {"problemId": 42}
{"summary":{"isArchived":false,"canDelete":false,"contests":1,"retainedGrades":12,"keptVersions":0,"pendingWork":0,"practiceSubmissions":4,"hacks":1,"selfEvals":0,"selfEvalSets":0,"aiJobs":0,"teams":0,"studyLists":2,"discussions":3,"files":8}}
```

## Operation receipts and account checks

Submissions, problem creation, Hack creation/retries and individual Self Eval runs accept an optional client UUID `operationId` and an optional numeric `expectedOwnerId` (independent of `operationId`). On all seven routes below, a supplied `expectedOwnerId` is checked against the signed-in session before `ViewSite`, other global privileges and DTO validation; a mismatch or missing session returns HTTP 200 with only `{"error": "OPERATION_OWNER_CHANGED"}`. Never replace `expectedOwnerId` with a new user's ID on retry.

| POST route | Request fields | Keyed success response |
| --- | --- | --- |
| `problem/createProblem` | top-level `operationId`, `expectedOwnerId` | `{id, operationId, acceptedAt, replayed}` |
| `submission/submit` | top-level `operationId`, `expectedOwnerId` | `{submissionId, operationId, acceptedAt, replayed}` |
| `contest/submit` | `data.operationId`, `data.expectedOwnerId` (`problemId` is the **slot ID**) | `{submissionId, operationId, acceptedAt, replayed}` |
| `submission/getSubmissionReceipt` | top-level `operationId`, `expectedOwnerId`, `problemId`, optional `contestId` | `{submissionId, operationId, acceptedAt, replayed}` |
| `hack/create` | top-level `operationId`, `expectedOwnerId` | `{id, operationId, acceptedAt, replayed}` |
| `hack/rejudge` | top-level `operationId`, `expectedOwnerId` | `{ok: true, id, operationId, acceptedAt, replayed}` |
| `selfEval/create` | top-level `operationId`, `expectedOwnerId` (`problemId` is the internal ID) | `{id, operationId, acceptedAt, replayed}` |

`hack/get` accepts only `{id}` and has no `operationId` or `expectedOwnerId`.

- `acceptedAt` is a UTC ISO timestamp; `replayed` is `false` on the initial response and `true` on recovery. Omitting `operationId` preserves the legacy response shape.
- Receipts are retained for **30 days** from acceptance, scoped by owner, action and target (internal problem for practice, contest + slot for official/virtual contest, submission for `hack/create`, Hack for `hack/rejudge`, contest + internal problem for `selfEval/create`). Reusing a key with different request content (or a different prepared `uploadInfo.uuid`) returns `{"error": "OPERATION_CONFLICT"}`.
- `submission/getSubmissionReceipt` requires the signed-in owner, `ViewSubmission` and current submission visibility (including after contest close; no proof of work, captcha, upload or `SubmitProblem` right is needed). An unknown, expired or still-in-progress key returns `{"error": "RECEIPT_NOT_FOUND"}`. Denied reads can return HTTP 403 or 404. Receipts confirm admission only (no verdict or code).
- For Hack and Self Eval, there is no separate lookup route: repeat the original keyed `POST` to recover the receipt. Replays recheck current access to the record; fresh work still requires all normal permissions, challenges and quotas.

Examples:

```json
// POST /api/submission/submit
{"problemId":42,"operationId":"2d57e475-10cc-4e8b-a35d-ff76bd43b673","expectedOwnerId":21,"content":{"language":"cpp","code":"int main(){}","compileAndRunOptions":{}}}

// POST /api/contest/submit (problemId is the slot ID)
{"id":3,"problemId":7,"data":{"operationId":"2d57e475-10cc-4e8b-a35d-ff76bd43b673","expectedOwnerId":21,"content":{},"uploadInfo":{"uuid":"70ef5349-4973-4465-b4b0-53490de541a2","size":123}}}

// POST /api/submission/getSubmissionReceipt (omit contestId for practice)
{"contestId":3,"problemId":7,"operationId":"2d57e475-10cc-4e8b-a35d-ff76bd43b673","expectedOwnerId":21}
// -> {"submissionId":984,"operationId":"2d57e475-10cc-4e8b-a35d-ff76bd43b673","acceptedAt":"2026-12-24T13:08:01.452Z","replayed":true}

// POST /api/hack/create
{"submissionId":984,"inputData":"1\n","operationId":"2d57e475-10cc-4e8b-a35d-ff76bd43b673","expectedOwnerId":21}

// POST /api/hack/rejudge
{"id":17,"operationId":"2d57e475-10cc-4e8b-a35d-ff76bd43b673","expectedOwnerId":21}

// POST /api/problem/createProblem
{"type":"Traditional","statement":{"localizedContents":[{"locale":"en_US","title":"Sum","contentSections":[]}],"samples":[],"problemTagIds":[]},"operationId":"b52e297b-e577-4422-a4fc-58536df040b6","expectedOwnerId":21}
// -> {"id":42,"operationId":"b52e297b-e577-4422-a4fc-58536df040b6","acceptedAt":"2026-12-26T01:00:00.000Z","replayed":false}

// POST /api/selfEval/create
{"contestId":3,"problemId":42,"submissionId":984,"operationId":"2d57e475-10cc-4e8b-a35d-ff76bd43b673","expectedOwnerId":21}
```

### Creating discussions, replies, contests, teams and AI jobs once

Five create endpoints accept optional top-level `operationId` (client UUID, matched case-insensitively) and `expectedOwnerId` (positive integer), stored in `site_operation` inside the same database transaction as the new record:

| POST route | Place alongside | Original response kept |
| --- | --- | --- |
| `discussion/createDiscussion` | `{title, content, problemId?, type?}` | `{discussionId}` |
| `discussion/createDiscussionReply` | `{discussionId, content}` | `{reply}` |
| `contest/save` | new contest only (omit `id`), top-level alongside `data` | `{id}` |
| `team/create` | `{name, description?, joinPolicy?}` | `{teamId}` |
| `ai/start` | manual jobs (`{action, problemId?, ...}`; records the job UUID even when coalesced with an active job) | `{job}` |

- Receipts hold for **30 days** (swept up to 5,000 expired rows per minute per backend), scoped by owner, action and UUID, with no foreign-key cascade so deleting the created record does not recreate it on replay. After expiry, a retry may create a new record.
- Replays recheck current access to the original record and return the endpoint's normal response shape. For `ai/start` imports, retry within 30 days with the original request and `operationId` (keeping `problemId` omitted): even after the draft problem exists or the staging upload expires, an authorized retry returns the original `job.id` and its assigned `job.problemId` while the draft still exists and remains editable (a deleted job returns `NO_SUCH_JOB`, a deleted problem `NO_SUCH_PROBLEM`, and lost access `PERMISSION_DENIED`). Fresh writes still run all permission, session, captcha and proof-of-work checks.
- A mismatched `expectedOwnerId` returns HTTP 409 `OPERATION_OWNER_CHANGED`; reusing the same key with different request content returns HTTP 409 `OPERATION_CONFLICT`. Do not automatically retry across accounts, permission loss or deletion; use a new UUID for a new edit. Unkeyed writes keep their existing behavior (verify uncertain writes before resending). Statement edits still use `revision` and `STATEMENT_CHANGED`.

## Statements, AI imports, estimates and publication

- **Statement reads and saves.** `problem/getProblem` with `localizedContentsOfAllLocales: true` returns `statementRevision` (opaque string) alongside the ordered `localizedContentsOfAllLocales`, `samples`, `tagsOfLocale`, `meta.difficulty` and `meta.originalProblem` from one snapshot. `problem/updateStatement` accepts `revision` and `removedLocales`. Only `removedLocales` deletes a language; unmentioned saved locales are kept after submitted ones in their saved order even without `revision`. A request without `revision` keeps working, cannot delete a language, and cannot detect overwrites of fields it sends. On a stale edit that would change data, the server writes nothing and returns `{"error": "STATEMENT_CHANGED", "current": ...}` with the full current snapshot; a byte-equivalent retry returns the current revision without another write or audit entry. Without test-data access, `problem/getProblem` with `judgeInfo: true` still returns public limits, `runSamples`, `fileIo` (`Traditional`), released grader aliases (`Communication`), and `userOutputFilename` per case (`SubmitAnswer` only, falling back to `outputFile`), omitting private file paths, recipes and `judgeInfoRevision`.

```json
// POST /api/problem/updateStatement (remove English, keep Chinese)
{"problemId":42,"revision":"r7","removedLocales":["en_US"],"localizedContents":[{"locale":"zh_CN","title":"求和","contentSections":[]}],"samples":[],"problemTagIds":[],"difficulty":null,"originalProblem":""}
// -> {"revision":"r8"}
// Or on conflict: {"error":"STATEMENT_CHANGED","current":{"revision":"r9","localizedContents":[...],"samples":[...],"problemTagIds":[3],"difficulty":800,"originalProblem":""}}
```

- **Translation modes.** `ai/start` with `action: "translate"` accepts optional `translationTarget` (`"zh_CN"` or `"en_US"`) and `translationMode` (`"fill_missing"` by default, or `"review"`). Review mode writes nothing and may return `translationReview` on `ai/jobDetail`, bound to a saved `revision` and zero-based section indices.

```json
// ai/jobDetail translationReview example
{"translationReview":{"revision":"r9","locale":"zh_CN","state":"partial","changes":[{"field":"text","sectionIndex":0,"current":"求和","proposed":"求两个整数的和。"}]}}
```

- **Import review and attachment selection.** New clients use `POST /api/ai/v2/estimate` and `POST /api/ai/v2/jobs` (see [Authoring, Solve and verify (`api/ai/v2/estimate`, `api/ai/v2/jobs`)](#authoring-solve-and-verify-apiaiv2estimate-apiaiv2jobs)). The older `POST /api/ai/importPreflight` and `POST /api/ai/start` routes remain usable (accepting `workflow: "draft_only"` for `import`, `workflow: "metadata_only"` on the older `POST /api/ai/start` only, `metadataSteps`, `skipTutorial`, `stageMaterial`, `materialHandle` and `scopeDigest`). When using the older routes after `ai/prepareAttachment`, pass `attachmentSelection: {digest, publicFileIds}` (`[]` or omitting keeps all files private). On `ATTACHMENT_REVIEW_CHANGED` or `INVALID_ATTACHMENT_SELECTION`, clear the selection and preview again.

- **Tutorial status (`POST /api/ai/tutorialStatus`).** Send `{"discussionId":123}`. Returns `{"tutorial":null}` when unavailable or unauthorized; otherwise returns the existing `status`, `samplesPassed` and `corrected` fields plus `assurance` (`"untested"`, `"sample-tested"`, `"independently-verified"`, `"active"`, `"data-tested"`, `"superseded"`, `"rejected"`). `"data-tested"` applies to active installed data without a second independent program (such as interaction or communication problems). Show `assurance` first; legacy fallback maps `no-code`/`unchecked` to `untested`, `passed-samples` to `sample-tested`, `qualified` to `active`, and keeps `rejected`/`superseded`. Tests cover code only. In multi-step jobs without any usable reference, the tutorial is omitted with warning `TUTORIAL_REFERENCE_UNAVAILABLE`. Corrections still use `POST /api/ai/correctTutorial`, preserving discussion IDs, titles and visibility.

- **Generation estimates.** `ai/importPreflight.estimatedGenerations` and `ai/retryPreview.newGenerations` report logical new model generations for one attempt: `ordinary` (`{min, max}`), `contingent` (`{min, max}`), `maximum` (whole-attempt bound; do not sum individual `contingencies`), and `contingencies` (`[{step, max}]`). Legacy `min` and `max` mirror `ordinary.min` and `maximum`. Both retry previews also return `attemptSeconds` (number or `null` for no recorded time cap), bound into confirmation.

```json
{"min":0,"max":1,"ordinary":{"min":0,"max":0},"contingent":{"min":0,"max":1},"maximum":1,"contingencies":[{"step":"testdata.std","max":1}]}
```

- **Publication and case counts.** `ai/jobs`, `ai/jobsSummary` and `ai/jobDetail` include `publication` (`state`: `"none" | "pending" | "active" | "stale" | "superseded" | "discarded" | "expired" | "unknown"`, `activated`: number or `null`), and `ai/jobDetail` includes `counters.cases` (`requested`, `planned`, `generated`, `qualified`, `activated`). Only `"active"` contributes nonzero `activated`; `"unknown"` yields `null`.

```json
{"publication":{"state":"pending","activated":0},"counters":{"cases":{"requested":20,"planned":20,"generated":20,"qualified":20,"activated":0}}}
```

- **Candidate comparisons and waivers.** `ai/candidate` includes `comparisons` (`status`: `"none" | "running" | "complete" | "incomplete" | "waived"`, `requested`, `authorized`, `completed`, `failed`, `skipped`, `revoked`, `running`, `digest`, `canWaive`). Ordinary approval sends `{jobId, digest}` to `ai/approveCandidate`. When `status` is `"incomplete"`, `running` is `0`, and `canWaive` is `true`, an owner with `ManageProblem` may add `waiver: {digest, reason}` (1–500 Unicode code points after trimming). On `CANDIDATE_COMPARISONS_CHANGED` or `CANDIDATE_DIGEST_MISMATCH`, clear the waiver and refresh `ai/candidate`.

```json
// POST /api/ai/approveCandidate (with waiver)
{"jobId":"<job UUID>","digest":"<candidate digest>","waiver":{"digest":"<comparison digest>","reason":"The comparison worker failed. I verified the affected grading rule independently."}}
```

- **Protected evidence.** In `ai/failures`, withheld entries set `protected: true`, `evidence: "unavailable"`, empty artifacts and a fixed summary with no content, diff, name, preview or replay; `ai/failureArtifact`, `ai/downloadFailureArtifact`, `ai/repairChange`, `ai/replayFailure` and `ai/exportDiagnostic` withhold protected material.

## AI job API (`api/ai/v2/jobs/{id}`)

Base path `/api/ai/v2/jobs/{id}` (lower-case UUID). Reads return HTTP `200`, writes return HTTP `201`, and responses carry `Cache-Control: private, no-store`. Every route requires the signed-in **owner** (including administrators; reading another user's metrics continues to use `POST /api/ai/jobDetail`) with `ViewSite`, AI, problem edit and evidence rights. Send `X-Session-Mode: cookie` with same-origin cookies or `Authorization: Bearer <token>` on an external origin; on `X-Session-Ended: 1`, treat the session as ended. Existing routes (`ai/start`, `ai/jobs`, `ai/jobsSummary`, `ai/jobDetail`, `ai/candidate`, `ai/approveCandidate`, `ai/discardCandidate`, `ai/failures`, `ai/failureArtifact`, `ai/downloadFailureArtifact`, `ai/replayFailure`, `ai/repairChange`, `ai/correctTutorial`, `ai/exportDiagnostic`) remain available.

| Method and path | Query / Body | Response DTO | Notes |
| --- | --- | --- | --- |
| `GET /api/ai/v2/jobs/{id}` | optional `?ifRevision=<positive int>` | `AiJobStatusV2Dto` or `AiUnchangedV2Dto` | Authorizes before checking `ifRevision`; match skips history scans and returns `{version, id, revision, unchanged: true}`. Force a full read (no `ifRevision`) on focus, after actions, and every 30 s while a review/pause/publication is open. |
| `GET /api/ai/v2/jobs/{id}/events` | `?cursor=<serial>` or `Last-Event-ID` (`Last-Event-ID` wins; omit or `0` for snapshot) | `text/event-stream` (`AiJobEventDto`, `AiJobStatusV2Dto`) | Sets `Cache-Control: private, no-store, no-transform` and `X-Accel-Buffering: no`. Heartbeat comment `: heartbeat` every ~12 s, SQL revision check every ~2 s, `retry: 3000`. |
| `GET /api/ai/v2/jobs/{id}/artifacts` | none | `AiArtifactsV2Dto` | At most 128 entries (`truncated: true` if more). `expired: true` means the retired workspace. Only author-readable records include `ref`, `bytes` and `expiresAt`; protected entries carry `null` metadata with availability (`retained`, `legacy`, `expired`, `missing`). |
| `GET /api/ai/v2/jobs/{id}/verification` | none | `AiVerificationV2Dto` | `obligations`, `publication`, `coverage`, `agreement` (`passed`, `failed`, `unknown`), `receipts` grouped by `build`/`run`/`comparison`/`operation`/`storage`/`qualification`/`final` (do not sum across kinds; `fresh` overlaps outcomes), `evidence` (`retained`, `expired`), `expired`. |
| `GET /api/ai/v2/jobs/{id}/retry` | `?mode=<mode>` (and required `&role=<role>` only for `mode=repair`) | `AiRetryPreviewV2Dto` | Read-only preview. Allowed `mode`: `continue`, `validate-samples`, `std`, `replace-scoring`, `regenerate`, `repair`. Returns `previewDigest`, `attemptSeconds` (number or `null` for older jobs without a time cap), `keep`, `repeat` and `paid` (`minimum`, `ordinary`, `maximum`, `uncertain`, `resumable`, `heldTokens`). For `mode=replace-scoring` only, also returns `proposedDigest` (64 lower-case hex SHA-256): show `scoringReview` and enable confirmation only when freshly authorized detail matches `scoringReview.proposedDigest === preview.proposedDigest` at the same owner, job and revision. |
| `POST /api/ai/v2/jobs/{id}/retry` | `AiRetryV2Dto`: `{mode, role?, expectedRevision, previewDigest}` | `AiRetriedV2Dto` (`{version, id, revision, queued, previewDigest}`) | Confirmation binds `expectedRevision`, `previewDigest` and `attemptSeconds` (send no extra digest field). A confirmed retry resets the attempt clock within admitted and current site ceilings; insufficient remaining budget returns `AI_BUDGET_EXCEEDED`, and a changed `replace-scoring` proposal returns `RETRY_PREVIEW_CHANGED`. Repeating the exact confirmed body replays the saved queue receipt while retained, even after work starts. |
| `POST /api/ai/v2/jobs/{id}/cancel` | `AiCancelV2Dto`: `{expectedRevision, attempt?}` | `AiCancelledV2Dto` (`{version, id, revision, status, cancellation, publication}`) | Names the revision that was seen (never substitute a later revision automatically). When `attempt` is sent: a mismatched attempt returns HTTP `409` `STALE_ATTEMPT`, a completed or cancelled job returns HTTP `409` `JOB_FINISHED` (with current `publication` in the body), and `expectedRevision > job.revision` returns `STALE_REVISION`. When `attempt` is omitted, repeated cancels stay idempotent without adding a second fence, and a completed job returns its status, `cancellation: null` and current `publication`. |

### Meaning of `null`, cursors and events

- **`null` means unknown, never zero.** Known zeros are returned as `0`. `expiresAt: null` means no fixed release time. Older cancellations without stop rows may return `state: "unknown"`, `fence: null` and empty `facts`.
- **Cursors** are decimal strings up to `9223372036854775807` (compare as `BigInt`). Gaps between IDs are normal.
- **SSE events:**
  - `change`: carries `AiJobEventDto` (`{id, jobId, createdAt, payload}`). Payload `kind` is one of `phase` (`phase`, `obligation?`, `blocker?`, `resumable?`), `progress` (`obligation`, `count`, `total: number | null` — replaceable, never increment locally), `operation` (`operationId`, `operationKind`, `status`, `outcome?`), `workspace` (`revisionNumber`) or `cancellation` (`fact`). Adjacent progress events for the same obligation and attempt are coalesced.
  - `snapshot`: full `AiJobStatusV2Dto` on connect and after changes; always apply even at equal ID/revision.
  - `reset`: full `AiJobStatusV2Dto` replacing local state and cursor when the requested cursor is missing, expired, foreign or more than 64 changes behind (may return cursor `0`).
- **Stream limits and reconnects:** 4 concurrent streams per account across processes (Redis `ai:v2:streams:<ownerId>`, 30 s lease) and 64 per process. Session and permissions are rechecked before every block; revocation closes the stream silently. On unexpected EOF or 25 s silence, clear sensitive panels, check authorized `GET`, and reconnect after 3, 6, 12, 24 and 30 s (wait at least 30 s on HTTP `429`).

### Cancellation facts

`cancellation.state` is `requested`, `stopping`, `stopped` or `unknown`. `fence` is the revision that blocked further publication. `provider` is `pending`, `confirmed`, `unknown` or `none`; `remote` is `pending`, `acknowledged`, `expired`, `unknown` or `none` (expiry never constitutes acknowledgement; `acknowledged` requires the original judge connection to confirm termination with the same task and fence, or an already-finished task). `cleanup` and `settled` are reported independently. Ordered `facts` come from `requested`, `stopping`, `local-stopped`, `remote-acknowledged`, `provider-confirmed`, `provider-unknown`, `cleanup-complete`, `accounting-complete`.

### Error codes

Expected failures return `{"error":"<CODE>","message":"<CODE>"}` (`AiConflictV2Dto` on `409`). Never fall back to a legacy mutation route after an error.

| HTTP | Codes |
| --- | --- |
| `400` | `INVALID_AI_CONTRACT`, `INVALID_JOB_CURSOR` (clear cursor once and fetch a snapshot), `INVALID_RETRY_MODE` or a safe AI refusal |
| `403`, `404` | `PERMISSION_DENIED`, `NO_SUCH_JOB`, `NO_SUCH_PROBLEM` (stop reconnecting, clear cached data, recheck sign-in) |
| `409` | `STALE_REVISION`, `STALE_ATTEMPT`, `JOB_FINISHED` (includes `publication` on cancel with `attempt`), `RETRY_PREVIEW_CHANGED`, `AI_JOB_BUSY`, `PROBLEM_AI_BUSY`, `JOB_NOT_FAILED`, `AI_PAUSED`, `ARTIFACT_UNAVAILABLE`, `WORKSPACE_QUOTA` (refresh and obtain a new preview before retrying) |
| `429` | `STREAM_LIMIT`, `TOO_MANY_ACTIVE_JOBS` (back off and keep one polling loop) |
| `5xx` / network loss | Preserve `X-Request-Id`; reauthorize reads and reconcile uncertain writes with the original body before sending anything new |

## AI model settings, checks and usage costs

All routes below are `POST` under `/api/ai/` returning HTTP `201`. Expected domain failures return HTTP `201` with `{"error":"<CODE>","message":"<CODE>"}` (branch on `error` first); DTO validation uses HTTP `400`. All require `ManageAiConfiguration` (or administrator status). Only `previewModelCheck` and `checkModel` accept an optional `ownerId` (self or administrator, using that owner's saved key, endpoint and network permissions—never browser-supplied credentials or URLs).

- **`POST /api/ai/saveConfiguration`** adds `resetRoles: Role[]` (treat missing as `[]`). Switching provider type or endpoint clears incompatible `preferences.roles` overrides so those roles inherit the default model; limits, retention and fallback are preserved.
- **`POST /api/ai/modelSettings`** (body `{}`): returns `{revision, adapterRevision, preferences, resetRoles, siteRetention, retention, fallback, runningUntil, roles, budgets}`. `adapterRevision` is `4`. Each role (`default`, `solver`, `verifier`, `generator`, `validator`, `checker`, `tutorial`, `extraction`, `metadata`, `difficulty`, `repair`) returns `{role, provider, endpoint, model, reasoning, configured, prices, status, check}`, where `status` is freshness (`unchecked`, `current`, `stale`, `expired`) rather than pass/fail. `resetRoles` stays listed until the next successful `saveModelSettings`. `budgets` returns `{task, site, effective}` for the nine task classes (`solve`, `data`, `complete`, `verify`, `repair`, `extraction`, `metadata`, `difficulty`, `tutorial`).
- **`POST /api/ai/saveModelSettings`** (`{revision, preferences}`): replaces the owner's full preferences and returns fresh settings (clears `resetRoles`). Send `{}` for `preferences` to restore site defaults. `preferences` accepts `retention` (`none`, `continuation`, `background`, up to `siteRetention`), `fallback` (`action`, `refuse`), `currency` (3-letter uppercase matching the site price table when setting any `cost`), `roles` (model 1–200 chars, reasoning ≤50 chars) and `budgets` (integers `0`–`1000000000`, fractional or `null` for `cost`; `0` disallows use). Unknown keys are rejected.
- **`POST /api/ai/previewModelCheck`** (`{role, ownerId?}`): no provider traffic. Returns `{confirmation, expiresAt, plan}` where `expiresAt` is a 5-minute Unix timestamp in ms and `plan` carries `{provider, endpoint, model, reasoning, retention, background, budget: {generations: 14, inputTokens: 24576, outputTokens: 1792, seconds: 60}, sends, estimate, capabilities, revision: 4, validDays: 7}`.
- **`POST /api/ai/checkModel`** (`{role, ownerId?, confirmation, expiresAt}`): disables automatic retries; consumed on claim (90-second `runningUntil` lock). Refreshes authorization before each paid request, stops remaining checks on HTTP `429`, caps each reply at 128 output tokens (numeric thinking budget ≥128 leaves reasoning and native tool checks `untested`/`blocked`), and returns `{revision, checkedAt, expiresAt, retention, results}` valid for **7 days**. Refresh `modelSettings` afterwards for the new `revision`.
- **`POST /api/ai/usage`** (`{"days": 30}`, integer `1`–`366`): adds `accounting` (`{requests, covered, complete, truncated, input, uncached, read, write, output, visible, reasoning, searchCredits, cost, currency, priceTableVersion}`). Use exclusive components (`uncached + read + write` and `visible + reasoning`); never add inclusive totals to components. `null` means unknown; over 2,000 transport records sets `truncated: true` with unknown totals. Recovery and cancellation keep the model and dated rates captured at claim (`ai_response_checkpoint.pricing`).

Common error codes: `MODEL_SETTINGS_CHANGED`, `INVALID_MODEL_SETTINGS`, `INVALID_SITE_MODEL_POLICY`, `AI_BUSY`, `AI_PAUSED`, `AI_BUDGET_EXCEEDED`, `AI_REQUEST_EXCEEDS_BUDGET`, `AI_JOB_REQUEST_LIMIT`, `AI_TOOL_LIMIT`, `AI_CAPABILITY_REQUIRED`, `PROVIDER_RETENTION_DENIED`, `AI_PRICE_UNKNOWN`, `RESPONSE_PROVIDER_BINDING_CHANGED`, `PROVIDER_MODEL_CHANGED`, `PROVIDER_OUTPUT_LIMIT_EXCEEDED`, `PROVIDER_DATA_BLOCKED`, `PROVIDER_RATE_LIMITED`, `PROVIDER_ACKNOWLEDGEMENT_UNKNOWN`, `PROVIDER_RESULT_UNRECOVERABLE`, `DATABASE_CONFLICT` (database busy, nothing sent to the provider, safe to retry), `DATABASE_CONFLICT_UNCERTAIN` (a request may have been sent and charged; check usage before retrying, job waits for its owner like after a lost acknowledgement), `RESPONSE_RECOVERY_EXPIRED`, `RESPONSE_RECOVERY_INTERRUPTED`, `RESPONSES_RECOVERY_UNSUPPORTED`, `INVALID_RESPONSES_RECOVERY`, `PROVIDER_CANCEL_UNSUPPORTED`, `INVALID_TOOL_CALL`, `CONTINUATION_UNAVAILABLE`, `CONTINUATION_TOO_LARGE`, `AI_TOOL_RESULT_LIMIT`, `TURN_IDENTITY_CONFLICT`, `TOOL_RESULT_MISMATCH`.

## Authoring, Solve and verify (`api/ai/v2/estimate`, `api/ai/v2/jobs`)

These two routes handle step-by-step authoring as well as Solve and verify; `goal` selects the work (`import`, `metadata`, `translate`, `tutorial`, `complete`, `solve`, `verify` or `data`). Writes return HTTP `201` with `Cache-Control: private, no-store`. Check the existing HTTP `201` `{error, message?}` envelope before reading a success body. Never log material, handles, prompts, search results or provider replies.

### Authoring goals (`import`, `metadata`, `translate`, `tutorial`, `complete`)

`POST /api/ai/v2/estimate` (`AiAuthoringDto`) performs no model, search or judge calls; it may store an upload and return an opaque `materialHandle`. Do not send `null`s.

| `goal` | Input | Work |
| --- | --- | --- |
| `import` | Upload | Private draft only; no metadata, tutorial or test data |
| `metadata` | Upload or `problemId` | Private draft if uploaded, then selected metadata |
| `translate` | `problemId` | Statement translation (defaults to filling missing content) |
| `tutorial` | `problemId` | Two solution discussions from an active verified reference program |
| `complete` | Upload or `problemId` | Draft if needed, selected metadata, Traditional test data and optionally tutorial |

- **Material input:** provide `markdown` (1–500,000 chars), `image` (PNG/JPEG/WebP/GIF data URL, max 15,000,000 chars; 10 MiB client limit), or both; `attachmentToken` alone indicates a native v1/v2 site problem package (extracts statements, samples, type, named files and limits only—no local tags, identities, private assets, judge code or active data; use the dedicated package importer for a full restore); or `problemUrl` (up to 2,048 chars, HTTPS direct link to an enabled judge: `atcoder`, `codeforces`, `luogu`, `qoj`, `uoj`). A separate `.zip` accompanying text/image uses `POST /api/ai/prepareAttachment` (22–67,108,864 bytes), uploaded once to `signedUploadRequest`. Read `serverPreference.misc.aiUrlImportJudges` from `GET /api/auth/getSessionInfo` (lists enabled judges when the signed-in user holds `UseAi` and `ImportProblem`, otherwise `[]`).
- **Problem URL rules:** `problemUrl` is accepted only on `POST /api/ai/v2/estimate` with `goal` in `import`, `metadata` or `complete`, and never alongside `problemId`, `expectedRevision`, `markdown`, `image`, `attachmentToken`, `attachmentSelection`, `problemType`, `communicationMode` or `materialHandle`. Never send `problemUrl` on `POST /api/ai/v2/jobs` (refused with `INVALID_IMPORT_MATERIAL`); reuse the returned `materialHandle` to re-estimate or confirm.
- **Material handles and file selection:** the first upload estimate returns `materialHandle` and `materialExpiresAt` (**9 minutes**; keep the original expiry across repeat estimates—it does not extend the ZIP upload's 24-hour lifetime). Subsequent estimates send `materialHandle` **instead of** `markdown`, `image`, `attachmentToken` and `problemUrl` (mixing raw material and a handle is invalid). Once confirmed, the reviewed ZIP copy is kept with the job so a long queue or restart needs no new upload (retired on installation or final cancellation). When an archive is included, `attachmentReview` (`{digest, entries, skippedFiles, originalPrivate: true}`) lists entries; send `attachmentSelection: {digest, publicFileIds}` on re-estimate and start (`[]` or omitted keeps all files private; never expose checkboxes for `private_helper`, `validation_pair`, `unknown` or skipped files).
- **Authoring options:** `problemType` (`"Traditional"`, `"Interaction"`, `"Communication"`, omit to detect), `communicationMode` (`"run-twice"` or `"grader"`), `metadataSteps` (unique subset of `["source","translate","tags","difficulty"]`, omit for all four), `skipTutorial: true` on `complete`, `workflow` (`"default"` or `"qualify_first"`), `count` (`5`–`1000`, default `20`), `corpusPolicy` (`"private"`, `"summaries"`, `"model_visible"`), `allocationMode` (`"coverage"`, `"score_ratio"`), `candidatePreview` / `candidateSubmissionIds` (up to 10 distinct positive IDs; a selection forces review), `translationTarget` (`"zh_CN"`, `"en_US"`), `translationMode` (`"fill_missing"`, `"review"`), and on existing problems `problemId` plus optional `expectedRevision`.
- **Preview response:** includes `engine`, `materialHandle` / `materialExpiresAt` (uploads) or `expectedRevision` (existing problems), `scopeDigest` (64 lowercase hex), `scope` (`actions`, `requirements`, `unavailable`, `optionalUnavailable`, `gaps` such as `UNSUPPORTED_AI_TASK_CONTRACT`, `TUTORIAL_CORRECTION_UNAVAILABLE`, `UNVERIFIED_AI_FILE_IO`), `sources` (`{kind: "photo" | "markdown" | "text" | "package" | "url", attachment}`), `extraction` (`"structured"` or `"model"`), optional `urlReview` (`{judge, problemKey, canonicalUrl, retrievedAt, resourceLabels, statementDigest, sourceTags, statement}` for `problemUrl` previews), `searchPolicy` (`"off" | "optional" | "required"`), `expectedCases`, `estimatedGenerations`, `phases` (`[{action, purpose, model?, optional}]`) and `limits` (`paused`, `jobRequests`, `userDailyRequests`, `userDailyTokens`, `concurrentRequests`; `0` means no limit). `extraction: "structured"` requires non-empty sections, adjacent sample pairs, explicit units (such as `1000 ms` and `256 MiB`) and clear named-file hints (also after samples); anything unclear, including the kind of a communication problem, goes to a model or the author. For `tutorial`, the preview checks the active reference's named files against current judge settings. Disable Start until `unavailable` and `gaps` are empty. On `POST /api/ai/jobDetail`, owner reads of URL `import` jobs include `importOrigin` (`{judge, problemKey, canonicalUrl, retrievedAt}`).

```json
// POST /api/ai/v2/estimate (first upload)
{"goal":"import","markdown":"# Sum\n## Description\nAdd a and b.\n## Input\nTwo integers.\n## Output\nTheir sum.\n## Sample Input\n```\n1 2\n```\n## Sample Output\n```\n3\n```"}

// POST /api/ai/v2/estimate (problem URL)
{"goal":"import","problemUrl":"https://uoj.ac/problem/1"}
// -> {"engine":"graph","extraction":"structured","sources":{"kind":"url","attachment":false},"searchPolicy":"optional","materialHandle":"<opaque>","materialExpiresAt":"...","scopeDigest":"<64 lowercase hex>","urlReview":{"judge":"uoj","problemKey":"1","canonicalUrl":"https://uoj.ac/problem/1","retrievedAt":"...","resourceLabels":{"time":"1 s","memory":"256 MiB"},"statementDigest":"<64 lowercase hex>","sourceTags":[],"statement":{...}}}

// Re-estimate with handle and narrowed metadata
{"goal":"metadata","materialHandle":"<opaque>","metadataSteps":["translate","difficulty"]}

// POST /api/ai/v2/jobs (confirm exact scope; never send raw material or problemUrl)
{"goal":"import","materialHandle":"<opaque>","scopeDigest":"<64 lowercase hex>","expectedOwnerId":7,"clientOperationId":"970c37ab-f17c-41d7-9b1d-939c095b123e"}
// -> {"id":"880fd264-3d60-46b9-9ca5-9bde7c5545dc","revision":1}
```

For all `POST /api/ai/v2/jobs` goals, send the exact confirmed options, `materialHandle` or `expectedRevision`, the fresh `scopeDigest`, `expectedOwnerId` and a per-confirmation UUID `clientOperationId`. Confirmed model, search and retention settings are pinned: if they change before execution, the job stops with `AI_SCOPE_CHANGED` and sends nothing. Editing the statement invalidates an earlier source check, and a refused answer is generated again only on a confirmed retry (which can cost again). Retry a lost reply with the identical body (including `clientOperationId`); a changed choice needs a new estimate, confirmation and UUID. Older `ai/importPreflight` and `ai/start` routes remain usable.

| Error | Client action |
| --- | --- |
| `AI_SCOPE_CHANGED`, `AI_SCOPE_CONFIRMATION_REQUIRED` | Re-estimate and confirm again |
| `OPERATION_CONFLICT`, `OPERATION_OWNER_CHANGED` (`409`) | Stop; check the signed-in account and job list |
| `PROBLEM_CHANGED_DURING_AI`, `PROBLEM_AI_BUSY` | Reload the problem or open the running job |
| `INVALID_IMPORT_MATERIAL`, `INVALID_ATTACHMENT_TOKEN`, `ATTACHMENT_SIZE_MISMATCH`, `ATTACHMENT_REVIEW_CHANGED` | Clear expired or changed handle, upload again and review releases |
| `INVALID_ATTACHMENT_SELECTION` | Clear the selection and inspect the current review |
| `INVALID_IMAGE`, `INVALID_AI_SAMPLE`, `INVALID_AI_RESOURCE_LIMITS`, `INVALID_AI_FILE_IO`, `UNVERIFIED_AI_FILE_IO`, `UNREADABLE_STATEMENT`, `INVALID_AI_STATEMENT`, `INVALID_PACKAGE`, `INVALID_ZIP` | Keep the editor state and fix the input |
| `AI_PROBLEM_TYPE_MISMATCH`, `INVALID_AI_PROTOCOL`, `AI_IMPORT_TYPE_UNSUPPORTED`, `UNSUPPORTED_AI_TASK_CONTRACT` | Check type/file evidence; offer private draft only where supported |
| `PERMISSION_DENIED`, `LLM_NOT_CONFIGURED`, `SEARCH_NOT_CONFIGURED`, `AI_PAUSED`, `AI_BUDGET_EXCEEDED`, `AI_JOB_REQUEST_LIMIT` | Show the missing right, setting or limit; offer a narrower goal |
| `AI_PROVENANCE_POLICY`, `TUTORIAL_CORRECTION_UNAVAILABLE` | Keep the draft; verify source or activate a compatible reference first |
| `PROVIDER_DATA_BLOCKED`, `RESPONSE_PROVIDER_BINDING_CHANGED` | Stop and check provider settings; do not show provider content |
| `URL_UNSUPPORTED`, `URL_ACCESS_DENIED`, `URL_NOT_FOUND`, `URL_ID_MISMATCH`, `URL_INCOMPLETE`, `URL_FORMAT_UNSUPPORTED` (`400`) | Body includes `reason` (and 1-based `sample` when relevant); fix the link or offer manual entry on access/incomplete/format refusals |
| `URL_TIMEOUT` (`504`) | Body includes `reason` (`timeout` or `unreachable`); retry later |
| `URL_RATE_LIMITED` (`429`) | Body includes `reason` (`account`, `judge`, `upstream`) and `retryAfter` (seconds); wait before retrying |

### Solve and verify goals (`solve`, `verify`, `data`)

Read `serverPreference.misc.aiSolutions` from `/api/auth/getSessionInfo` (read-only boolean, `true` exactly when `LLMOJ_AI_AGENT_ENABLED=1`). Fetch the saved problem via `POST /api/problem/getProblem` with `localizedContentsOfAllLocales: true` and pass its full `statementRevision` (including `.digest`) as `expectedRevision`. `expectedOwnerId` must be the signed-in account.

- **`POST /api/ai/v2/estimate`** (`AiEstimateV2Dto` → `AiEstimateViewV2Dto`): repeatable, no paid work, no reservations, no object writes. Supported goals are `solve`, `verify` and `data`:
  - `solve`: `{goal: "solve", problemId, expectedOwnerId, expectedRevision, independent?: boolean, reading?: string, limits?: {...}}`. `independent` defaults to `true`; `false` requires at least one public sample. Optional `reading` (nonblank UTF-8, ≤512 chars, no NUL) is sent to both roles as owner-provided problem data.
  - `verify`: `{goal: "verify", problemId, expectedOwnerId, expectedRevision, source, limits?: {...}}`. Requires nonempty UTF-8 C++ source without NUL (≤256 KiB); `independent` cannot be `false`.
  - `data`: `{goal: "data", problemId, expectedOwnerId, expectedRevision, fromSolution: {id, revision, digest}, count}` (`count` `5`–`1000`). Runs official qualification in a separate `graph` job with mandatory candidate review; does not accept `source`, `independent` or `limits`.
  - Optional `limits` on `solve`/`verify` may only tighten `turns`, `toolCalls`, `sessions`, `wallSeconds`, `tokens`, `outputTokens`, `reasoningTokens`, `costMicros` (nonnegative integers; omit rather than sending `0` for defaults).
  - Returns `scopeDigest`, `engine` (`hybrid` or `graph`), `review` (`private` or `candidate`), `permissions`, `obligations`, `samples`, `cases`, `assurance` (`samples`, `independent-small`, `official-candidate`), `models`, `context`, `retentionDays`, `execution`, `requires`, `generations` (`{minimum, ordinary, maximum}`), `budget` and nullable `price` (`{currency, date, maximumMicros}`).
- **`POST /api/ai/v2/jobs`** (`AiStartV2Dto` → `AiAdmittedV2Dto` `{version, id, revision: 1}`): echo the exact selection from `estimate` plus `optIn: true`, a per-confirmation UUID `clientOperationId`, and the returned `scopeDigest`. Replaying the identical body returns the creation receipt (`revision: 1`) even after work starts or completes; fetch `GET /api/ai/v2/jobs/{id}` for live state. Never fall back to `ai/start`.
- **`solution` fields on existing resources:**
  - `GET /api/ai/v2/jobs/{id}` (and SSE snapshots) add optional `solution` (`{sessions, turns, tools, operations, maxOperations, checks, repairs, plannedCases, compiled, samples, differential, error, result}`) with `engine: "hybrid"`. `result` is `null` until sealed; `error` is a safe code or `null`.
  - `GET /api/ai/v2/jobs/{id}/verification` adds `resources` (`{assignments, wallMs, cpuMs, cases, comparisons, launches, bytes, storedBytes, artifacts, costMicros, currency}`) and `solution` (`null` before result or after expiry): `verdict` (`passed`, `counterexample`, `rejected`, `review`), `reason` (`request`, `attribution`, `repeat`, `limit`, `unstable`, `inconclusive`, `similar`, `coverage`), `assurance` (`samples`, `independent-small`, `none`), `digest` (only on completed pass), `samples`, `confirmations`, `differential` (`{checked, distinct, compared}` or `null`), `decision` (`{question, alternatives}` on `reason: "request"`), `reading`, `explanation`, `complexity`, `explanationCurrent`, `checks[]` (`phase`, `kind`, `subject`, `current`, `requested`, `passed`, `cases`, `comparisons`, `outcome`, `failure`) and `repairs[]` (`before`, `after`, `check`, `diff`, `added`, `removed`, `truncated`). Render all text/diffs literally as untrusted text.
- **`GET /api/ai/v2/jobs/{id}/solution?digest={digest}`**: returns `application/octet-stream` (`solution.cpp`) only for a completed pass with matching digest, retained seal and fresh author access. Abort on logout/session change and recheck session before saving.
- **Additional error codes:** `AI_SOLUTION_DISABLED`, `AI_INDEPENDENT_REQUIRED`, `AI_SCOPE_CHANGED`, `AI_OPERATION_CONFLICT`, `SOLUTION_UNAVAILABLE`, `AI_NO_PROGRESS`, `AI_UNCHANGED_PATCH`, `AI_PROPOSAL_REQUIRED`, `AI_REVIEW_REQUIRED`, `AI_CAPABILITY_UNSUPPORTED`, `SANDBOX_UNAVAILABLE`, `INVALID_TOOL_CALL`, `AI_HELPER_SETTINGS_UNSUPPORTED`, `INVALID_AI_FILE_IO`, `AI_MANIFEST_DISABLED`.

### Verified data and helper goals (`data` without `fromSolution`, `strengthen`, `validator`, `checker`, `helper`, `repair`)

Under the same `serverPreference.misc.aiSolutions` flag, `POST /api/ai/v2/estimate` and `POST /api/ai/v2/jobs` dispatch `data` (without `fromSolution`), `strengthen`, `validator`, `checker`, `helper` and `repair` to `VerificationGoals`. Send no `null`s, no extra keys and no hidden tests or submission text. Always confirm with `optIn: true`, the returned `scopeDigest` and a fresh lowercase UUID `clientOperationId`.

- **Estimate inputs:** `{goal, problemId, expectedOwnerId, expectedRevision}` plus:
  - `count` (`5`–`1000`) on `data` (default `20`) and `strengthen` (optional; defaults to existing count plus room for new witnesses, capped at `1000`).
  - Optional `candidateSubmissionIds` (up to 10 distinct positive IDs) on `data` and `strengthen`.
  - Optional `controls` (Traditional only; any subset of 1-based subtasks; `input` and `subtask` required; validator rows add `boundary`, `invalidInput`, `whitespace: "tokens" | "strict"`; checker rows add `answer`, `alternative`, `invalidOutput`; optional `bounds`, `edges`, `partial` score `1`–`99`; max `65,536` bytes per example, `1 MiB` total). Never sent to a model.
  - Optional `protocol` (on `Interaction` or `Communication` goals `solve`, `verify`, `helper` and `data`; omit `fromSolution`, `reading`, `controls` and `independent`): `{contract?, stages?, examples?}`. Supply `contract` (`version: 1`, `mode`: `"interactive_stdio"` or `"sequential_communication"`, `lifetime`: `"single_session"` or `"two_fresh_processes"`, `interface: {headers, functions}`, `roles`, `framing`, `scoring: {scope: "case", reduction: "binary", metric}`), shared `stages` defaults, and/or up to `100` `examples` (1-based `sample` or development `input`, ≤65,536 bytes each, 1 MiB total; never hidden data or dialogue). Each stage accepts `framing` (`"line"` or `"length"`), `payloadBytes` (`1`–`16384`), optional `integer: {min, max}`, optional `queries: {max: 0..240, command, answer, opening?}`, and ordered `incoming` (`oneOf` 1–16 prefix-free literals, or stage-2 `{forward: true, prefix, suffix}`; omit for helper-directed exchanges, `[]` forbids messages).
  - On `repair`, pass `repair: {id, revision, artifact}` (`"validator"`, `"checker"`, `"generator"`, or `"solution"`) pointing to your retained verification job for the same problem, and omit `controls` and `count`.
- **Shared estimate additions:** `AiEstimateViewV2Dto` adds optional `baseline` (digest or `null`), `existingHelper` (boolean), `reviewedSubtasks` (`number[]`) and, on protocol goals, `unchecked` (using the same names as `protocol.unchecked`, including `independence` and `malformed.E.S` for skipped 1-based example `E` and stage `S`), with `engine: "hybrid"`, `review: "candidate" | "private"`, model roles `solution`/`oracle`/`alternative`/`validator`/`checker` (plus `contract` when protocol extraction runs), and `requires` from `buildReceipts`, `compoundExecution`, `wholeProgram`, `semanticControls`, `verifiedTargets`, `protocolExecution`, `protocolDefaults`, `datasetSeeds`, `verificationReceipts`, `protectedSamples`, `sharedQualification`, `filteredQualification`, `selfEvalProbe`, `holdoutExclusion`. When provenance is mandatory, the estimate and job include `source` after `snapshot`; without configured search, preview returns `SEARCH_NOT_CONFIGURED`.
- **Owner views under `/api/ai/v2/jobs/{id}`** (`private, no-store`, require current job and evidence access):
  - `GET /api/ai/v2/jobs/{id}/verification` adds optional `solution.protocol` for `solve`/`verify`; `GET /api/ai/v2/jobs/{id}/verification-report` returns `{version: 1, id, revision, goal, report, repairs}`. `repairs` lists eligible roles (`validator`, `checker`, `generator`, `solution`). When non-null, `report` has `state` (`"pass" | "fail" | "inconclusive"`), `similar`, `obligations[]` (`id`, `outcome`, `evidence: ("samples"|"derived"|"independent"|"reviewed")[]`, `missing?` such as disputed example codes like `subtask-2-illegal`), `coverage[]` (`id`, `cases`, `distinct`), `targets[]` (`family`, `kind`, `applicable`, `tested`, `unknown`, `kills`), optional `uncoveredFamilies`, diagnostic `mutations` (`{family, tested, rejected, unknown}`), `performance` (omitted without an applicable slow target), `changes` (`added`, `removed`, `replaced`, `newlyDetected`, `surviving`, `lost`, `unknown`), `helper` (`{role, source}` draft text only, including `"interactor"` or `"manager"`), and optional `protocol`.
  - **`solution.protocol` / `report.protocol` (`version: 1`):** `{version, pin, declared, unchecked, assurance: "independent" | "author-only" | "none", agreement: "agree" | "disagree" | "unknown", roles, checks[], omitted}`. `unchecked` names omitted, unavailable or budget-skipped constraints (`information_flow`, `illegal_query`, `excess_queries`, `non_numeric`, `out_of_range`, `simulation`, `independence`, `framing`, and `malformed.E.S`); unchecked items never pass. Each check has `{kind: "inspect"|"link"|"simulate"|"malformed", simulator: "author"|"draft"|"independent"|"none", example, fault, stage, status, diagnosis: {cause, role, declaration?} | null, transcript[], truncated}`; each transcript row carries only `{stage, direction: "to_solution"|"to_helper", atMs, bytes, frame}` (max 64 rows, no contents or private state).
  - `GET /api/ai/v2/jobs/{id}/review`: returns `{candidate}` matching `POST /api/ai/candidate` (`null` when no proposal is reviewable).
  - `POST /api/ai/v2/jobs/{id}/approve`: `{digest, waiver?: {digest, reason}}` returning `{candidate}`; uses the existing comparison and waiver rules.
  - `POST /api/ai/v2/jobs/{id}/discard`: `{}` returning `{candidate}`; abandons the pending candidate.
- **Error codes:** `STALE_REVISION`, `AI_SCOPE_CHANGED`, `PROBLEM_CHANGED_DURING_AI`, `AI_OPERATION_CONFLICT`, `AI_SOLUTION_DISABLED`, `AI_CAPABILITY_UNSUPPORTED`, `INVALID_AI_CONTRACT`, `INVALID_AI_PROTOCOL`, `SEARCH_NOT_CONFIGURED`, `AI_BUDGET_EXCEEDED`, `AI_REVIEW_REQUIRED`, `PROBLEM_AI_BUSY`, `PERMISSION_DENIED`, plus candidate errors (`CANDIDATE_INCOMPLETE`, `CANDIDATE_COMPARISONS_CHANGED`, `CANDIDATE_DIGEST_MISMATCH`, `CANDIDATE_STALE`, `CANDIDATE_EXPIRED`).

## AI rollout API (`api/site-management/*`)

Site administrators only (recent authentication on writes, `private, no-store` on reads):

- **`GET /api/site-management/getAiPolicy` / `POST /api/site-management/updateAiPolicy`:** `getAiPolicy` adds an opaque string `revision`. `updateAiPolicy` sends the full policy with that `revision` and returns the updated policy and `revision` (a stale revision or a pause change without a revision returns HTTP `409` `AI_POLICY_CHANGED`; older numeric-only saves can still succeed when `paused` matches). Treat the revisions of the two forms separately and reload both after either save.
- **`GET /api/site-management/getAiRollout`** → `AiRolloutDto`: `{revision, paused, stopAgent, stopGraph, rules, stops, signals, limits}`. Signal rows include `excluded`, `accounts` (capped at `3`) and `minimumAccounts` (`3` for job alerts; provider, key, quota and statement failures are excluded from all three job rates).
- **`POST /api/site-management/updateAiRollout`** (`UpdateAiRolloutDto` → `AiRolloutDto`): send only `{revision, paused, stopAgent, stopGraph, rules}` with all five rules (`"import"`, `"tutorial"`, `"data"`, `"solve"`, `"protocol"`) once each (no partial update). Copy `revision` verbatim; clearing `stopAgent`/`stopGraph` to `false` clears the stop and resets affected signal counters. Each rule carries `{work, enabled, administrators: Choice | null, accountIds: number[], listed: Choice | null, share: 0 | 5 | 25 | 50 | 100, sample: Choice, review}` where `Choice` is `{engine: "legacy" | "graph", agent: boolean}`. `accountIds` accepts 0–1,000 distinct positive safe integers. Imports, metadata, translations, tutorials, complete authoring and Traditional data can use either engine; non-Traditional data stays on `legacy`.
- **`POST /api/site-management/reportAiIncident`** (`{revision, reason: "incorrectActivation" | "publicationCheck"}` → `AiRolloutDto`): immediately stops both `agent` and `graph` new jobs; never attach content.
- **Error codes:** HTTP `409` `AI_ROLLOUT_CHANGED` / `AI_POLICY_CHANGED` (reload both forms before saving; pause and signal updates also advance the composite `revision`), HTTP `400` invalid settings, HTTP `403` forbidden; job error envelopes may include `AI_GRAPH_STOPPED`, `AI_AGENT_STOPPED`, or `AI_SOLUTION_DISABLED`.

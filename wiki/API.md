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
- **Expected failures** are part of the answer, with HTTP 200 or 201: `{"error": "NO_SUCH_PROBLEM"}`, `{"error": "PERMISSION_DENIED"}`, `{"error": "PROBLEM_IN_USE", "summary": ...}`, `{"error": "PROBLEM_ARCHIVED"}`, `{"error": "OPERATION_CONFLICT"}`, `{"error": "OPERATION_OWNER_CHANGED"}`, `{"error": "RECEIPT_NOT_FOUND"}`, `{"error": "JUDGE_INFO_CONFLICT", "currentRevision": 4}` (when `expectedRevision` on `problem/updateProblemJudgeInfo` is stale), `{"error": "AMBIGUOUS_ZIP_PAIR"}` / `{"error": "AMBIGUOUS_TESTCASE_FILES"}` / `{"error": "EXPLICIT_TESTCASES_REQUIRED"}`, `{"error": "PLAN_CONFLICT"}` / `{"error": "PLAN_MISMATCH"}` / `{"error": "PLAN_EXPIRED"}`, `{"error": "AI_JOB_BUSY"}` / `{"error": "AI_REPLAY_BUSY"}`, `{"error": "CANDIDATE_FINISHED", "candidate": ...}`, and so on. The generated client lists each endpoint's codes.
- **HTTP errors:** 400 for a malformed request or a refused request state (such as `HACK_TARGET_DATA_UNAVAILABLE` when a hack or STD copy's pinned target data is gone, `VIRTUAL_RUNS_EXIST` on `contest/save` when changing whole-second `startTime` or `endTime` after virtual participation started, `INVALID_JOB_CURSOR` on `ai/jobsSummary`, or omitting `confirm: true` on `contest/applyRejudge`), 403 when a site permission, feature switch (`CLARIFICATIONS_DISABLED`, `CLARIFICATIONS_CLOSED`, `AI_MANIFEST_DISABLED`) or a proof of work refuses it, 404, 409 when the request conflicts with active or changed state (such as `REJUDGE_IN_PROGRESS`, `REJUDGE_OPERATION_MISMATCH`, `CANDIDATE_MODE_DISABLED`, `CANDIDATE_INCOMPLETE`, `CANDIDATE_STALE` or `CANDIDATE_DIGEST_MISMATCH`), 429 when the address sent too many requests (`security.rateLimit`: 200 in 10 seconds by default, or `RATE_LIMITED` within the 30-second per-user cooldown on `contest/ask`), 500 for an unexpected server failure, and 503 when a backing store is temporarily unavailable:
  - `{"error": "INTERNAL_ERROR", "requestId": "..."}` (HTTP 500) for an unexpected failure.
  - `{"error": "LOCK_LEASE_LOST", "requestId": "..."}` (HTTP 500) when an operation lost the Redis lock that protected it (Redis became unreachable, slow, restarted or evicted the lock, or the backend process paused past the lock's lease). Nothing the operation would have written after the loss is written; a step it completed before the loss may have been saved, so reload the resource before retrying.
  - `{"error": "SESSION_STORE_UNAVAILABLE"}` (HTTP 503) when a signed session credential cannot be verified because Redis or `session_revocation` is temporarily unavailable; keep the credential and retry.
  - `{"error": "DATA_VERSION_UNAVAILABLE"}` (HTTP 503) on `submission/submit`, `contest/submit`, `submission/rejudgeSubmission` or `contest/rejudge` when judging data version metadata cannot be captured; nothing unpinned was saved or replaced, so retry after recovery.
  - `{"outcome": "pending", "error": "SESSION_REVOCATION_UNAVAILABLE"}` (HTTP 503) on `auth/logout` when neither Redis nor SQL could confirm or record sign-out.
- **Request IDs:** every answer has an `X-Request-Id` header, and a server error repeats it in its body. Quote it when you report a problem: the server's log line for the request has the same ID.

## Pages of results

Lists are read in pages: `skipCount` (how many to skip) and `takeCount` (how many to return), with an upper limit per endpoint (`queryLimit` in the backend configuration; a larger `takeCount` is refused). Answers give the total `count` where the endpoint has one. Contest lists use `page` instead, 50 rows each. Results change while you read: to read everything, go by ID ranges or filters, not by page numbers alone.

`POST /api/ai/jobsSummary` uses opaque value cursors instead of offsets: pass `section` (`"history"` or `"attention"`), optional `problemId`, `limit` (`1..100`, default `50`), optional `cursor` from the previous page's `nextCursor`, and optional `ifVersion` (allowed only on the first `history` page without `problemId` or `cursor`). Each job's `createdAt` has 6-digit UTC microsecond precision, `nextCursor` is `null` at the end of that owner/section/problem slice, and a cursor from another account, section or problem filter (or a malformed cursor) returns HTTP 400 `INVALID_JOB_CURSOR`. `contest/rejudgeBatch`, `contest/rejudgeCandidate` and `contest/clarifications` also page by `cursor` / `nextCursor` (up to 50 items per page; `contest/clarifications` marks only the returned page read).

Advisory preview and candidate-review endpoints let clients check consequences before committing changes or spending model credits: `problem/validateJudgeData` (dry-run judge-data report on unsaved draft settings), `ai/importPreflight` and `ai/retryPreview` (model routing and logical generation estimates without starting a job or holding a reservation), `ai/candidate` with `ai/approveCandidate` and `ai/discardCandidate` (when AI test data waits for owner approval), and `contest/startRejudge` (`mode: "official"` or `"candidate"`) with `contest/rejudgeCandidate`, `contest/applyRejudge`, `contest/discardRejudge` and `contest/revertRejudge`.

`POST /api/ai/jobDetail` accepts an optional JSON boolean `includeSpans` (strings, integers, objects and `null` fail DTO validation with HTTP 400). Changed owner replies include nullable `measurements`; omitting `includeSpans` or passing `false` leaves out `criticalPath`, `operations` and `spans` while reporting `pathOmitted`, `operationsOmitted` and `spansOmitted`, and `includeSpans: true` returns bounded lists (up to 256 critical-path items, 128 judge operations and 256 spans). Authorized `ifRevision` matches still return `{unchanged: true, id, revision}` even when `includeSpans` is `true`, and administrator-only reads of another owner's job return the closed four-field shape `{unchanged: false, id, revision, metrics}` (`metrics` nullable `AiJobMetricsDto`, with no `summary`, `job`, `measurements` or other owner fields even when `includeSpans` is `true`). `measurements` tracks `sequenceGaps` separately from `omitted`, records `judgeReport` and per-lease `leaseFence`/`remoteQueue` wait (from each lease's `availableAt` to dispatch; missing or unfenced waits leave the total `null` and `complete: false`; a report that never arrives leaves affected physical work `null` and the trace incomplete, while a valid report that arrives late restores completeness and adds its work without replacing the winning result), and sums `stateBytes` from bound checkpoint `UPDATE` parameters. Decreasing cumulative usage reports keep their settled high-water totals with incomplete coverage and `null` cost; missing billable search or generation rows mark `truncated: true` and leave token totals, `searchCredits` and `cost` unknown (`null`). On interrupted leases, legacy `metrics.phases.compilations` and `seedRuns` withhold partial counts (`null`) while complete physical telemetry restores compilation totals on owner detail. Recent `POST /api/ai/usage` rows can include a nullable numeric `accounting` snapshot (cumulative for background polls; use `jobDetail` for reconciled totals). `POST /api/ai/exportDiagnostic` (`exportVersion: 2`) and `POST /api/site-management/diagnosticBundle` (`bundleVersion: 2`) include `sections` retention and omission metadata.

## Uploading files

Files (answer archives, test data, attachments, team files) never pass through the backend. Each upload takes three steps:

1. Call the endpoint with `uploadInfo: {"size": <bytes>, "uuid": null}` (some endpoints have a separate prepare call, such as `submission/prepareFileUpload`). The answer has a `signedUploadRequest`: `method`, `url`, `extraFormData`, `fileFieldName` and the upload's `uuid`.
2. Send the file to that `url`: for `POST`, as a multipart form with the `extraFormData` fields and the file in `fileFieldName`. The form works for 10 minutes and accepts exactly the declared size.
3. Call the endpoint again with `uploadInfo: {"size": <bytes>, "uuid": "<the upload's uuid>"}`.

In step 3 the backend copies the uploaded object to one that no form can write, checks its size and records its SHA-256, and only then registers the file with the change. `FILE_NOT_UPLOADED` means the upload isn't there (expired or not sent), and a size that doesn't match is refused.

Large ZIP archives — problem test-data ZIPs (`problemId` set) and portable [problem packages](Problem-Authoring.md#7-export-or-import-a-problem-package) (`purpose: "package"` without `problemId`; `problem/exportPackage` mints a 10-minute signed download URL) — use resumable upload sessions under `POST /api/problem/archiveUpload/{prepare,part,status,complete,cancel}` (proof of work `add_problem_file` on `prepare`, 22 bytes to 8 GiB, one signed form up to 32 MiB or 32 MiB parts from part `1` above 32 MiB, 10-minute renewable forms, 24-hour idle and 7-day absolute session limits, 48-hour sealed claim window). Once `complete` seals the archive, inspect it first (`problem/inspectTestDataZip` or `problem/inspectPackage`, creating a 1-hour plan with a verified `digest`), then either commit (`problem/applyTestDataZip` or `problem/importPackage`, retaining a 24-hour idempotent receipt) or discard the plan (`problem/discardTestDataZip` or `problem/discardPackage`) before cancelling an unused sealed upload.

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

Submissions, Hack creation/retries and individual Self Eval runs accept an optional client UUID `operationId` and an optional numeric `expectedOwnerId` (independent of `operationId`). On all six routes below, a supplied `expectedOwnerId` is checked against the signed-in session before `ViewSite`, other global privileges and DTO validation; a mismatch or missing session returns HTTP 200 with only `{"error": "OPERATION_OWNER_CHANGED"}`. Never replace `expectedOwnerId` with a new user's ID on retry.

| POST route | Request fields | Keyed success response |
| --- | --- | --- |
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

// POST /api/selfEval/create
{"contestId":3,"problemId":42,"submissionId":984,"operationId":"2d57e475-10cc-4e8b-a35d-ff76bd43b673","expectedOwnerId":21}
```

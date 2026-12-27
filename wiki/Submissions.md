# Submissions

[简体中文](Submissions.zh-CN.md) | English | [Wiki home](Home.en.md)

## Submission previews

In **Submissions** and **My submissions**, click a submission's status, score or language to open its details in a preview window; in a contest's **Submissions**, click the submission ID. The list stays as it was, with its filters, page and scroll position. The **Hacks** list works the same way: a hack's status or time opens the hack, and its target submission ID opens that submission (see [Hacks](Hacks.md)).

The preview shows the submission's normal page (1100 × 720 pixels, smaller on small screens) without the site's top navigation, so code, testcases, downloads, moderation, Hack and live updates all work as usual and follow the same permissions. Contest rules still apply, for example NOI / OI contests showing only compilation results during the contest.

- Click **#ID** in the preview's heading to open the full page; a contest submission opens within its contest. Ctrl/Cmd-click, Shift-click, middle-click and copying the link behave as for any link.
- Close the preview with **×**, **Escape** or a click outside it. Escape first closes any dialog or menu open in the preview. A long page scrolls inside the preview.
- Links in the preview open inside it; lists opened there use ordinary links, so previews never nest.
- If you can't access the submission or it was deleted, the preview shows the page's usual error instead of the code. The preview never grants more access than the page itself.

## Live updates

A submission's page and the submission list update while the submission is judged. Interim progress entries are stored under `submission-progress:v2:<id>` with task ID, fence, sequence and a refreshed 120-second TTL, rechecked against SQL before delivery. The server also reconciles subscribed IDs in groups of up to 100 every 5 seconds, so reconnecting with a valid key recovers a terminal result after a lost notification. Pending rows in submission lists may omit `progressType` when no current progress update is available. If the connection drops, the page says so and retries, and offers to reload when it can't reconnect. Screen readers hear the result when judging finishes. See [Keyboard and screen readers](Accessibility.md#live-updates).

## When a submission's reply is lost

If the network drops or a server error occurs while you submit, the page keeps a random operation ID for that attempt and checks with the server automatically (immediately, then after 1.5, 4 and 8 seconds) to see whether the submission arrived:

- **Found:** The page shows “Submission #{id} was received at {time}. No need to submit again.” with a **View submission #{id}** link. A receipt confirms admission only, not the verdict.
- **Not found yet or unreachable:** The page shows “No receipt yet. Your original request may still be processing.” (or “Could not check the receipt.”) with **Check again** and **Retry this submission**. Both keep the same attempt and never create a second submission.
- **After a page reload:** Only the operation ID and timestamps are kept in the tab's session storage; your code, files, captcha and proof of work are never stored. Because the page no longer has the code, it shows “No receipt yet for the submission you sent at {time}. That request may still be processing.” with **Check again** and **Stop checking**. The page never forgets an unresolved attempt on its own.
- **Changed content:** If you edit your submission while an earlier attempt is still unresolved, the page warns “Your earlier submission may have been received. Sending this content creates another attempt and may affect penalties or attempt limits.” and offers **Check again** and (while submissions are open) **Send as a new submission**.
- **Conflict:** If the same operation ID was sent with different content or a different prepared upload, the page reports “This operation ID was used for different content. Check the original submission first.” and links to the original submission when available.
- **Account changed:** If another account signs in meanwhile in the same browser, the page refuses to send the old attempt for the new account and shows “This browser is now signed in to another account, so this page can't submit any more. Copy your work, then reload the page.”
- **Expired:** The server keeps receipts for 30 days from acceptance. To allow for clock differences, the page treats an attempt as too old after 29 days, shows “Your earlier submission is too old to look up. Check your submissions before you send it again.”, and lets you send it as a new submission (if submissions are still open). After 30 days, only **Your submissions** tells whether it arrived.

Recovery also works after a contest ends, as long as you still have permission to view the submission. Older API clients that omit `operationId` do not get receipt recovery; check the submission list before submitting again.

For **Submit answer** files, the server records the submission time when it observes the uploaded bytes, not when upload preparation started. Sealing the copy may finish later without affecting that time. An upload whose bytes arrive after a contest deadline is too late. Replacing the file with different bytes requires a fresh observation and counts as different content.

Archived problems accept no new submissions or upload preparation. Existing links, submission records and rankings remain visible. See [Authoring a problem](Problem-Authoring.md#archiving-or-deleting-a-problem).

## Answer archives

For a **Submit answer** problem, the submitted ZIP archive holds the output files. The judge reads only the files the problem asks for, by their names in the archive: UTF-8 names, or GB18030 names from Chinese Windows. A test case gets:

| Result | When |
| --- | --- |
| **Output Limit Exceeded** | Its file is larger than the output limit, or no longer fits once the files before it in the archive take up 4 GiB. |
| **File Error**, "The archive contains this file more than once." | Its name appears twice, also when the two differ only in Unicode form (é written as one character or two). Before, one of them was judged, whichever was written last. |
| **File Error**, "This file inflates to more bytes than the archive says it holds." | Its data is larger than the size the archive records. Such a file stops unpacking as soon as it passes that size. |
| **File Error**, "This file's data in the archive is damaged …" | Its data doesn't inflate, or doesn't match its size or checksum. |
| **File Error**, "The archive uses a feature that isn't supported …" | It's encrypted, or compressed with a method other than stored or deflated. |
| **File Error**, "The submitted file isn't a ZIP archive that can be read." | The whole archive can't be read: not a ZIP file, truncated, or with more than 65,536 entries. Every test case gets it. Before, this was a **System Error**. |
| **File Error** (no message) | Its file isn't in the archive, as before. |

Other files in the archive are skipped without being unpacked. Each judging of a submission, rejudges included, unpacks into a private directory of its own, which is removed before the judge takes its next task. A judge whose disk lacks the space the archive's files declare, plus 256 MiB, ends the submission with **System Error** instead of filling the disk.

## Checker scores

A custom checker gives each test case a score from 0 to 100:

| Checker | Score and exit codes |
| --- | --- |
| testlib, `points X` (`quitp`) | X, with its decimal part: `points 37.5` scores 37.5. Before, the decimal part was dropped (37). |
| testlib, `partially correct (N)` (`_pc`) | N / 2, with its decimal part: N = 75 scores 37.5 (before, 37). |
| Lemon, legacy | The whole number it writes. |
| DOMjudge (`domjudge`) | Exit code `42` scores 100 (**Accepted**); `43` scores 0 (**Wrong Answer**); any other normal exit is **Judgement Failed** (with `judgemessage.txt` when written). |
| QDUOJ (`qduoj`) | Exit code `0` scores 100 (**Accepted**); `1` scores 0 (**Wrong Answer**); `255` or any other normal exit is **Judgement Failed** (with `message.txt` when written). |
| HUSTOJ (`hustoj`) | Exit code `0` scores 100 (**Accepted**); any other normal exit scores 0 (**Wrong Answer**). |

For every custom checker interface, termination by a signal, exceeding time, memory or output limits, or failing to start is **Judgement Failed** rather than **Wrong Answer**. For testlib, Lemon and legacy checkers, the score must be a whole token, ended by a space or the end of the message. A malformed score (`points 37abc`, `1e2`, `-5`, a decimal for Lemon) or one above 100 (`points 100.9`) is the checker's failure: **Judgement Failed**, with the reason. Before, such a score was cut short (37, 100). A testlib checker that reports `ok` must also exit with 0, as before. Scores already judged don't change until the submission is rejudged. New submissions compute subtask weights and sums exactly as fractions and round only the final total once, half up (capped at 100), so a score shown as 100 can still be a partial verdict (see [Judge configuration](Judge-Configuration.md#subtask-and-testcase-weights)).

## Test data versions and earlier results

Every new submission (`submission/submit`, `contest/submit`) and every rejudge (`submission/rejudgeSubmission`, `contest/rejudge`) captures a required **data version** — the problem's judge settings, test data files and samples, numbered per problem (#1, #2, …) — in the same database transaction that saves the submission or new attempt, queues its judge task and records its statistics update. Editing the problem afterwards doesn't change how a waiting submission is judged; submissions and rejudges accepted after the edit capture the new version. **Rejudge** always captures the problem's current data version. The backend reads the current immutable version through the `problem_active_data` pointer (guarded by database invalidation triggers and sampled digest checks; missing, stale or unverified pointers fall back to full reconstruction). After an upgrade or new triggers, every pointer is `stale` once and is repaired on each problem's first admission, one at a time per problem. File checksums recorded in a retained version are compared with the file registry during the cross-check, by `deploy/check-judging-data.mjs`, and before dispatch; a version whose checksum differs is quarantined (`invalid-<id>`) and rebuilt, never used. An older version with missing files (for example after retention cleanup) stays unchanged, is refused for rejudging and as a Hack target, and is counted separately as `historicalExpired` (whereas missing files in a problem's current test data report `activeExpired`, emit `expired` on `libreoj_problem_active_data_total`, and require uploading them again). Because trigger metadata is refreshed every 30 seconds, a trigger dropped or replaced by hand is noticed only after at most 30 seconds; change test data and triggers by hand only while the site is stopped, and run `deploy/check-judging-data.mjs` before starting it again (see [Runbook](Runbook.md#judging)).

- If judging data version metadata cannot be captured at that moment, submitting or rejudging returns HTTP 503 (`DATA_VERSION_UNAVAILABLE`) without saving an unpinned submission, queuing a task or replacing an existing result. Try again once the service recovers.
- Stored data versions remain complete, while ordinary judging tasks send only the required test case, helper, enabled hidden sample and language-specific compiler files and their hashes (plus the submitted answer file UUID). UUIDs appearing in source code, text or `taskId` do not grant file access.
- Users who can rejudge a submission see its data version below the result, marked **current** or **changed since**. Only submissions stored before data versions were introduced have no recorded version (`null`) and use the problem's live settings, files and samples until rejudged; a rejudge gives them a pinned version.
- If a submission's recorded data version row is missing from the database, task preparation finishes the submission with **System Error** naming the missing version, problem and submission instead of falling back to live problem settings.
- If a stored problem with automatic test case matching has ambiguous file names, or if a stored `Sum` subtask or top-level subtask list has explicit point shares that don't add up to 100, judging finishes with **Configuration Error** naming the offending files or subtask group (see [Authoring a problem](Problem-Authoring.md)).
- Replaced or removed test data files stay while something still needs them (see [How long removed test data stays](#how-long-removed-test-data-stays)). Removed attachments are deleted at once.
- A rejudge moves the result it replaces to **Earlier results** only when the transaction that pins and queues the new attempt commits (a durable contest rejudge batch pins the selected problems' current data versions when the batch starts, and moves each submission's replaced result to **Earlier results** and sets its status to `Pending` when that item is dispatched; see [Contest rules](Contest-Rules.md#rejudging-a-contest)). Users who can rejudge the submission see the five most recent under **Earlier results**: when each was replaced, its status, score, time, memory, data version and what judged it. Deleting the submission deletes them too.

### Changing a problem's type

A problem's type (traditional, interactive, communication, answer submission) can change only while it has no submissions. The change replaces its judge settings with the new type's defaults and increments the judge settings revision; existing data versions keep the settings they recorded. The new settings are used at once: every backend stops using the old ones as soon as the change is saved, and a data version made afterwards records the new type's settings. Saving **Judge Settings** checks `expectedRevision` and the locked problem type, so a browser tab left open from before the conversion gets `JUDGE_INFO_CONFLICT` (or `INVALID_JUDGE_INFO` naming `currentType`) instead of overwriting the new defaults. Whether the problem accepts submissions doesn't change. A problem that accepts them and becomes interactive or communication accepts them before its interactor or manager is set up, so set it up, or turn submissions off first.

### How long removed test data stays

A data version names its test data files, but a result can only be judged again with the same data while those files exist. When test data is replaced or removed, its files aren't deleted at once. A cleanup every ten minutes deletes those that nothing keeps any more:

- **Always kept:** files that a waiting submission's data version uses, files pinned by `queued` or `dispatched` items of a contest rejudge batch (or by a pending or applied reviewed contest rejudge candidate, including during a revert while a `contest_grade_release` pointer is still copying rows), files that a waiting hack or self-evaluation was given (tracked per task ID in `active_task_file` and released when the task finishes, fails, cancels or is replaced), and the data versions a problem manager chose to keep. Every removed file also stays at least 15 minutes.
- **Kept by the site's policy** (**Site management**, **Removed test data**): files that submissions to a contest were judged with stay while the contest runs and 30 days after it ends; files that results were judged with stay 7 days after their removal, and 7 days after a rejudge replaces such a result. Administrators can change both numbers; 0 keeps nothing beyond the always-kept cases.

Users who can rejudge a submission see whether its data version's test data is all still there, next to the version and in **Earlier results**:

- nothing extra while the problem still uses it all;
- **Test data kept until** a date, or **while needed**, when some of it was removed. Point at it to see why it's kept;
- **Test data deleted** when a file is gone: the result stays as it was, but it can't be judged again with the same data. A version number alone never means the data is still there.

**Keep** next to an older version keeps its test data until someone clicks **Release**, whatever the policy, for example while an appeal is open. It needs permission to edit the problem, and is refused once some of the data is deleted. Keeping and releasing are recorded in the audit log.

**Site management** shows how much removed test data still exists, and a dry run of the next cleanup: each removed file, with its problem and data versions, whether the cleanup deletes or keeps it, until when, and why. The cleanup makes the same decisions, and decides once more just before deleting, so a version kept in between keeps its files.

Rejudging still uses the problem's current data; keeping an older version's test data doesn't change that. If a file has been removed, a Hack may return HTTP 400 `HACK_TARGET_DATA_UNAVAILABLE`, and a self evaluation or rejudge may return HTTP 503 `DATA_VERSION_UNAVAILABLE` (refresh the problem or result and verify its data version before retrying). In the cleanup report, the reason names `WaitingHack`, `WaitingSelfEval` and `WaitingSubmission` remain unchanged.

### Content hashes

Every stored file gets a SHA-256 when it's accepted: uploaded test data, attachments and answer files, imported archives, and files that AI and Self Eval add. Files stored before this was introduced are hashed in the background, up to 1 GiB a minute; `deploy/doctor.sh` shows how many are left. A data version records the hashes of its test data files, and problem managers see a file's SHA-256 by pointing at its size on the problem's files page.

Before judging, a judge checks each test data file and each submitted answer file against its hash, also the copies it kept from earlier tasks. Metadata checks (`stat`) are bounded to 16 concurrent calls and streamed SHA-256 hashes to 4 per process (independent of `maxConcurrentDownloads`), processed in batches of at most 512. Concurrent tasks share in-flight checks and repairs per UUID while each waiter verifies its own expected hash. The judge binds each verified hash in memory to the local file's nanosecond metadata (`device`, `inode`, `size`, `mtime` and `ctime`), waits past a one-second filesystem timestamp tick before caching a freshly written file's hash, checks metadata on unchanged warm copies without rereading the file, rechecks file identity after hydration and before each digest reuse within a task (failing closed after three hydration rounds), and verifies and repairs (downloads to a temporary file while hashing, then renames atomically) any local copy that changed. A file whose stored content in object storage changed after it was accepted makes the submission fail with **System Error** ("… doesn't match its recorded content") instead of being judged with other data than the other judges; upload that file again, then rejudge. Files without a hash yet are used as before.

### What judged a result

Users who can rejudge a submission also see what judged its result: the judge machine, its **judge program** (a digest of the judge's source files) and its **sandbox image** (which identifies its compilers and interpreters). Click it for the Node.js version, system and CPU. **Earlier results** show the same for each replaced result. Results from before this was introduced, and from judges older than protocol version 3, show **not recorded**.

# Contest rules

[简体中文](Contest-Rules.zh-CN.md) | English | [Wiki home](Home.en.md)

A contest uses one of four rules. **NOI / OI** is a single rule (stored as `noi`).

| Rule | Score | Feedback during the contest | Scoreboard |
| --- | --- | --- | --- |
| NOI / OI | Last submission to each problem | Compilation result only | Hidden until the end |
| IOI | Best score on each problem | Your full judging results | Live |
| ICPC / XCPC | Problems solved, then total time | Verdict only, without test details | Live |
| Strict IOI | Best result on each subtask across all valid submissions, added up per problem | Your full judging results | Hidden until the end |

**ICPC:** each wrong attempt before a problem is accepted adds 20 minutes. Compile errors, file-format errors and system errors add nothing, and submissions after the first accepted one don't change the problem's result. Contest start and end times, submission times and scoreboard penalties are counted and shown to the exact second.

**Score-based rules** multiply each problem's score by its weight. NOI / OI and IOI break ties by the exact time in seconds of the submissions that scored; Strict IOI ranks equal totals equally. In Strict IOI, a contestant who scores 40/40 and 0/60 on the two subtasks in one submission, and 0/40 and 60/60 in another, gets 100 for the problem, though neither submission scored 100.

**Strict IOI and changed problems.** Subtask results add up only between submissions judged with the same [data version](Submissions.md#test-data-versions-and-earlier-results) of the problem and the same subtask weights. A changed problem can reorder or redefine its subtasks without changing their weights, so results of two versions never combine. If a problem changes during a contest, a contestant's score for it is their best combination within one version. On the scoreboard, such a score is marked with **\***; point at it for the number of versions. Results from before data versions combine only with each other.

**Accepted means full marks.** A Strict IOI problem counts as accepted only when every subtask has full marks. Problem scores are shown and ranked rounded to whole points, so 50/50 and 49.6/50 show as 100 points but aren't accepted (green on the scoreboard, counted as solved). The best combination is chosen by its exact score.

**Fake and hacked submissions** score 0, and their original subtask results never count towards Strict IOI. Under IOI and Strict IOI, the contestant's other valid submissions still count. Rejudging many submissions at once skips them; restoring one needs explicit permission (see [Fake moderation](Submission-Moderation.md)).

## Who sees what

Contest managers see everything, at any time. Everyone else can open the problems once the contest starts. While it runs, they see:

| | NOI / OI | IOI | ICPC / XCPC | Strict IOI |
| --- | --- | --- | --- | --- |
| Other contestants' submissions | After the end | After the end | Verdicts only | After the end |
| How many tried and solved each problem | After the end | Live | Live | After the end |

- Contest pages never show other contestants' code. After the end, they show everyone's results, but still not their code.
- **Hide problem statistics** (under **Edit contest**) hides the counts until the end, whatever the rule.
- Under NOI / OI and Strict IOI, other contestants can't see a hack's input and messages until the end.
- Opening a contest overview page checks scoreboard visibility before computing scores: visitors who can't view a hidden scoreboard trigger no scoring queries or score-revision reads, and contestants who can see only their own progress have their official or virtual row computed from their own submissions only (including Strict IOI subtask merging). Standings and CSV exports continue to apply the virtual elapsed clock.

## Choosing a rule

Contest owners and managers choose the rule and the start and end times under **Edit contest**. Start and end times are shown, edited and saved to the whole second (fractional seconds are truncated), untouched timestamps stay verbatim, and equivalent instants written in different time zones or across daylight-saving transitions compare as unchanged. The rule can't be changed once the contest has submissions. Team contests use the same four rules.

The site's permissions for contests, submissions and scoreboards always apply, and team permissions never override a site-wide deny. The **View hidden scoreboards** permission shows a hidden scoreboard, but the user also needs ordinary scoreboard access.

## Hacks and Self Eval

- [Hacks](Hacks.md) are possible only when the contest allows them, and only in the time window it sets.
- [Self Eval](Self-Evaluation.md) is an option of **NOI / OI contests only**, off by default. When it's on, contest problem pages show a **Self Eval** button that runs your code on hidden pretests prepared before the contest, judged with the problem's own checker.

Neither gives bonus points or changes how scores are calculated, and Self Eval never reveals official scores or test data.

## Writing your code

A contest problem page has the same code editor as the problem set. What you write there is kept as a **draft in your browser**, so reloading the page, closing the tab or following a link doesn't lose it:

- There is one draft for each account, contest, problem and language. Choosing another language brings back that language's draft; if it has none, the code in the editor moves to it.
- The page opens with the draft you changed last. Submitting keeps the draft, so the code is still there to fix after a wrong answer.
- The draft is saved half a second after you stop typing, and at once when the tab is hidden or you leave the page. It stays in this browser: it isn't sent to the server, and it isn't a submission.
- When submissions have closed, the page still shows your draft, read-only, so you can copy it.
- **Discard draft** deletes the draft of the selected language, after asking, and empties the editor; any save that was still waiting is cancelled, so the draft stays deleted.
- Signing out deletes all drafts kept in that browser at once — even if server-side session revocation is queued for background retry (`SESSION_REVOCATION_PENDING`) — including any save that was still waiting, and nothing waiting is written back afterwards. When you sign out in one tab, or another account signs in on that browser, contest pages open in other tabs stop keeping drafts and show a notice ("This page has stopped keeping drafts: someone signed out, or another account signed in, on this browser. Reload the page."). Code still in such a page's editor isn't saved as a draft; copy it before reloading if you need it.
- If your login session merely ends (it expired, or was ended on another device) without signing out in this browser, your drafts stay, so you find them after signing in again with the same account. If another account signs in on that browser, your drafts are deleted. Drafts are also deleted 14 days after their last change. On a shared computer, sign out when you leave.
- A browser keeps at most 50 drafts, the most recently changed ones, and none longer than 1 MiB (the most code a submission takes). Where the browser can't keep a draft (its storage is full or turned off, as in some private windows), the page says so.

## Submitting

A submission is checked when it is accepted, against the contest as it is at that moment. If a manager removes the problem from the contest, or stops allowing the submission's language or standard, before it is accepted, the submission is refused (a removed problem as "not found", a disallowed language as "not allowed in this contest") and nothing is judged; a submission accepted first stays, and the problem can no longer be removed once it has submissions. Changes to a problem's input/output file names or "subtask all or nothing" setting apply to submissions accepted afterwards. An answer-file submission counts from when it was sent: one sent before the end is accepted even if storing the file finishes after it, and a refused answer file can be submitted again. The same rules hold in official contests and in virtual runs.

## Virtual participation

After a contest has ended, someone who didn't take part can take it later, as if it were live: a **virtual run**.

- **Who:** any user who may open the contest and enter contests, if they made no submission in the contest while it ran (any submission counts, even one judged Fake or canceled; one an administrator deleted doesn't). The contest's managers can't. Each user gets one virtual run per contest.
- **How long:** the run starts when you press **Start virtual participation** on the contest page and lasts as long as the contest did. It can't be paused.
- **During the run** the contest behaves as if it were running, under its own rule: you submit, you get the feedback the rule gives contestants, and Hacks and Self Eval aren't available. Contests running live are judged first, so a virtual run's submissions can wait longer when the judges are busy. The scoreboard shows the contest as it stood at the same point in time: the official contestants' submissions made up to that moment, other virtual runs' submissions made up to the same point of theirs, and yours. A rule that hides the scoreboard during a contest (NOI / OI, Strict IOI) hides it during your run too.
- **For managers:** once anyone has started a virtual run, changing the contest's start or end instant is refused with `VIRTUAL_RUNS_EXIST`; editing other settings (such as the title or description) without changing the start or end second still works, even when the contest starts or ends on a nonzero second. Virtual submissions can't be hacked, but Fake moderation and rejudging apply to them as to any other.
- **Afterwards** the contest is ended for you as for everyone. Your run counts nowhere officially: the scoreboard, its export and the statistics stay the official ones. **Show virtual participants** on the scoreboard adds the virtual runs, marked, ranked together with the official contestants by the same rule, with their times counted from the start of each run.

## Rejudging a contest

Contest managers who also hold the **Rejudge submissions** permission can rejudge a whole contest or selected problems under **Manage** (`/contest/:id/edit`) → **Rejudge** (`contest/startRejudge`, `rejudgeBatches`, `rejudgeBatch`, `resumeRejudge`, `cancelRejudge`; calling `contest/rejudge` with a single `submissionId` still rejudges that submission synchronously, while omitting `submissionId` starts a durable batch):

- **Scope, cutoff and pinned versions.** Choose **All problems** or check specific contest problems, click **Rejudge contest submissions** (or **Rejudge the selected problems**), and click **Confirm rejudge**. Each batch carries one client `operationId` UUID (retrying a lost response returns the same batch; reusing the UUID for a different problem selection returns `REJUDGE_OPERATION_MISMATCH`, and starting while another batch is running returns `REJUDGE_IN_PROGRESS`), records the starting manager (`operatorName`), sets a fixed submission `cutoff` (the highest contest `submissionId` at batch creation, so later submissions aren't swept in), and pins the current [data version](Submissions.md#test-data-versions-and-earlier-results) of each selected problem (`503 DATA_VERSION_UNAVAILABLE` aborts creation before changing anything).
- **Dispatch, priority and history.** Items move through five states: `queued`, `dispatched`, `done`, `skipped` and `failed`. A background worker claims a 30-second lease and dispatches slices at ordinary rejudge priority with at most **8** outstanding judge tasks per batch, so rejudging a large contest doesn't block live contests or practice. Each submission's previous official result moves to **Earlier results** (`submission_result_history`) and its status becomes `Pending` **when its item is dispatched**. Fake, Hacked, deleted, owner-changed, removed-from-contest or already-superseded submissions are marked `skipped` with a reason code (`SUBMISSION_FAKE`, `SUBMISSION_HACKED`, `SUBMISSION_DELETED`, `SUBMISSION_OWNER_CHANGED`, `SUBMISSION_LEFT_CONTEST`, `SUBMISSION_SUPERSEDED`); stopped or failed items record `CANCELLED_BY_OPERATOR`, `PERMISSION_DENIED`, `DATA_VERSION_UNAVAILABLE`, `DISPATCH_FAILED` or `JUDGE_TASK_FAILED`.
- **Stopping, inspecting and resuming.** **Stop** (`cancelRejudge`) halts new dispatches; items already `dispatched` finish judging so no submission is stranded halfway. Any contest manager with **Rejudge submissions** can inspect the latest 20 batches and their cursor-paginated items (50 per page, filterable by status) and click **Resume** (`resumeRejudge`) to continue remaining `queued` and `failed` items of a stopped batch, or **Retry failed** to rerun `failed` items in a `completed` batch under the batch's originally pinned data versions. Finished batches are kept for **30 days** after inactivity (or deleted with the contest), and pinned data versions stay protected while `queued` or `dispatched` items still need them.

### Reviewed contest rejudges

When the backend has `LLMOJ_CONTEST_REJUDGE_CANDIDATES=1` (`0` by default; set it identically across all backend processes — `contest/rejudgeBatches` reports `candidateMode: true`, and ordinary `mode: "official"` rejudges remain available), confirming a rejudge offers **"Review before publishing: the new results don't affect official results or standings until published"** (`mode: "candidate"` on `contest/startRejudge`), so contest managers with **Rejudge submissions** can inspect every grade and rank change before publishing it:

- **Shadow judging and baseline.** Starting a candidate batch captures a baseline digest of the contest's rule, options, start and end times, problem slots, virtual runs, prior publication revision, and all contest submissions and details (if any selected queued submission is still `Pending`, creation stops with HTTP 409 `CANDIDATE_INCOMPLETE`; if the selection moved while creating the batch, it stops with `CANDIDATE_STALE`). Items run as private shadow tasks (`contest_rejudge_candidate`, `contest_rejudge_candidate_result`) at low priority without changing official verdicts, **Earlier results**, statistics, hacks or AI evidence.
- **Previewing grade and rank changes (**Review**, `contest/rejudgeCandidate` with `{id, batchId, cursor?}`).** Clicking **Review** on a candidate batch opens **Review the rejudge**, showing the candidate's `state` (`judging` / **Judging**, `ready` / **Ready for review**, `applied` / **Published**, `discarded` / **Discarded**, `reverted` / **Reverted**, or `stale` / **Out of date**), `digest`, `counts` (`total`, `judged`, `changed`), up to **50** submission grade changes per cursor page, and up to **50** rank changes (`virtual: false` on official standings and `virtual: true` marked **virtual** on merged virtual standings, requiring scoreboard view permission).
- **Publish (**Publish the results**, `contest/applyRejudge` with `{id, batchId, digest, confirm: true}`).** Check **"I've reviewed these changes; publishing replaces the official results."** and click **Publish the results**. It requires `state === "ready"`, `confirm: true` (HTTP 400 without it), matching `digest` (`CANDIDATE_DIGEST_MISMATCH`), and an unchanged contest baseline, problem data versions and team/participant access (`CANDIDATE_STALE`). In one transaction under sorted problem locks, it moves replaced official results to **Earlier results**, writes the new official verdicts and details, records an audited publication revision (`contest.rejudge.apply`, used directly by contest score caches and `REPEATABLE READ` Strict IOI / submission-detail reads), and invalidates cached contest scores.
- **Discard (**Discard**, `contest/discardRejudge` with `{id, batchId}`).** Cancels active shadow tasks, marks unfinished items `skipped` (`CANDIDATE_DISCARDED`), and records `contest.rejudge.discard` (available even if `LLMOJ_CONTEST_REJUDGE_CANDIDATES` was turned off later).
- **Revert (**Revert the publication**, `contest/revertRejudge` with `{id, batchId}`).** Publishes the captured `prior` official results back as a **new** audited official revision (`contest.rejudge.revert`), moving the applied results to **Earlier results**. If any submission, moderation state or contest setting changed after `applyRejudge`, reverting is refused with HTTP 409 `CANDIDATE_STALE`.
- Calling `applyRejudge`, `discardRejudge` or `revertRejudge` after a candidate already reached a terminal state returns HTTP 201 `{error: "CANDIDATE_FINISHED", candidate}` with the winning state. Candidate records are retained for **30 days** after the batch finishes (or until the contest is deleted), and both the prior and judged data versions stay protected while a candidate is pending or applied.

## Questions and announcements

When the backend has `LLMOJ_CONTEST_CLARIFICATIONS=1` (`0` by default; set it identically across all backend processes — when off, `clarifications` is omitted from `contest/detail` and clarification endpoints return HTTP 403 `CLARIFICATIONS_DISABLED`), contests show a **Questions** tab (`/contest/:id/clarifications`, with a red unread count badge) backed by an isolated Q&A and announcement feed (`contest_clarification`, `contest_clarification_answer`, `contest_clarification_read`), kept separate from site and team discussions, discussion search and CSV exports:

- **Asking (**Ask the jury**, `contest/ask` with `{id, problemId?, content}`).** Under **Ask the jury**, choose **General question** or a contest problem (`problemId`; `404 NO_SUCH_PROBLEM` if not in the contest) and click **Ask**. A contestant may ask only while official submissions are open to them (`ParticipateContest` and `SubmitProblem` during the live contest — asking is **closed during virtual participation** and after the contest ends with HTTP 403 `CLARIFICATIONS_CLOSED`; contest managers may ask at any time). Each question, reply or announcement text allows up to **4,000** Unicode code points (8,000 UTF-16 code units; `CLARIFICATION_TOO_LONG`). Each non-manager may ask at most **30** questions per contest **including hidden ones** (`CLARIFICATION_LIMIT`), with at least **30 seconds** between questions (`429 RATE_LIMITED`).
- **Private replies, public answers and announcements (`contest/answerClarification`, `contest/announce`).** Only contest managers may click **Reply** (or **Edit reply**) or use **Post an announcement** (**Publish**, `{id, contents: {en_US?, zh_CN?}}`; `PERMISSION_DENIED` otherwise). Choosing **Reply to the asker only** (`visibility: "private"`, **Private**) shows the reply only to the question's author and contest managers. Choosing **Publish to every participant** (`visibility: "public"`, **Public**) or posting an **Announcement** makes it visible to every eligible contest reader, even when the scoreboard is hidden under NOI / OI or Strict IOI. Non-managers see their own `author` identity on their own questions and `null` (**A participant**) on everyone else's questions, answers and announcements; managers see all authors, `answeredBy`, all locales in `contents` and hidden items.
- **Bilingual fallback and visibility changes.** Answers and announcements support `en_US` and `zh_CN`. Listing picks the requested `locale`, then the user's content or interface language preference, then `Accept-Language`, falling back to whichever language exists. Answering a question again in the other language with the **same** `visibility` keeps both translations; changing `visibility` between `private` and `public` starts a fresh translation set so an earlier private translation is never published inadvertently.
- **Live and virtual timing, hiding and republishing (**Hide** / **Show**, `contest/setClarificationHidden`).** Live readers see public answers and announcements at once. During an active **virtual run**, a viewer sees only announcements and public answers whose `publicSince` and `answeredAt` are at or before `contest.startTime + elapsedVirtualTime` (showing the latest public answer version as of that virtual instant); once the virtual run ends, ordinary post-contest visibility applies. Clicking **Hide** (`hidden: true`) or changing a public answer back to `private` removes it **immediately** from both live and active virtual views, and clicking **Show** (`hidden: false`) or republishing starts a new `publicSince` timestamp.
- **Unread notifications.** `contest/detail` returns `clarifications: {unread, total}` without marking items read (and without running the contest scorer). `contest/clarifications` returns up to **50** items per descending-ID cursor page (`nextCursor`, **More**) and marks **only the returned page** read (`unread` on each returned item reflects its state before that read; edits and new answers mark items unread again). Audit entries record IDs, revision, visibility and hidden state without private text.

## Exports and summaries

**Export** (on the scoreboard) downloads a CSV file for spreadsheets: UTF-8 with a byte order mark, reporting tie-break time / penalty in exact seconds (`Time (seconds)`) just like the scoreboard. Text that a spreadsheet could take for a formula gets a leading apostrophe, also when it follows spaces or control characters. Team assignment exports follow the same rules.

**My summaries** keeps the notes you wrote about each contest. If you can no longer open a contest (you left its team, or it became private), your notes stay, but the list shows **Contest unavailable** instead of the contest's current title.

## Sources

The original scoring rules follow the [Luogu contest manual](https://help.luogu.com.cn/manual/luogu/contest). Strict IOI's per-subtask scoring and hidden scoreboard follow [Hydro's contest implementation](https://github.com/hydro-dev/Hydro/blob/master/packages/hydrooj/src/model/contest.ts).

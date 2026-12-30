# Problem authoring

[简体中文](Problem-Authoring.zh-CN.md) | English | [Wiki home](Home.en.md)

This page walks through making a problem by hand: the statement, the test data, the judge settings of each of the four problem types, testing, and sharing or publishing it. To have AI draft a statement or generate test data, see [AI](AI.md); the result is edited the same way.

## 1. Create the problem

In the problem set, **Add Problem** opens a new problem. You need the **Create problems** permission (see [Permissions](Permissions.md)); by default every signed-in user may create problems (`preference.security.allowEveryoneCreateProblem`).

A new problem is **hidden**: only you, administrators and those you share it with can open it, and it has no ID in the problem set until one is set (see [Publishing](#6-share-or-publish)). If a network reply is lost when creating a problem, the browser's draft also keeps the request that created the problem (`operationId`, `type` and `statement`), and submitting again sends it with the signed-in account's `expectedOwnerId` so it finds the problem that was already created, also after the page was reloaded or closed (on a first attempt, a clear refusal clears the saved attempt; after an unanswered attempt, the page keeps the request over every refusal except `NO_SUCH_PROBLEM_TAG`, since only that shows the server looked for the earlier problem and found none; `OPERATION_CONFLICT` if content changed, `OPERATION_OWNER_CHANGED` if another account signed in in the meantime). To escape a kept request that the server keeps refusing (for example because it is too large), click **Forget that attempt** on the notice: after a warning that submitting again may create a second problem (**Forget it**), the next submit sends a new request with what the editor shows now. If somebody changed the problem that was found this way in the meantime, submitting first asks what to keep.

You can also create a private draft from `/ai/import` using text or an image, a site problem package (statement, samples, type, named files and limits only), or—when enabled by site administrators—a direct **Problem URL** from AtCoder, Codeforces, Luogu, QOJ or UOJ. Reading a URL uses no model, keeps the draft private, and shows the exact statement for comparison before confirming; see [Importing a problem step by step](AI.md#permissions-and-jobs). For restoring a full problem package, use [Export or import a problem package](#7-export-or-import-a-problem-package).

## 2. Write the statement

**Edit** opens the statement editor.

- **Languages and standard sections.** A statement can have several languages (`en_US` and `zh_CN`), each with its own title and sections. Every language opens with the same standard sections in the same order: **Description**, **Input**, **Output**, **Sample**, and **Limits And Hints** (in Chinese: **题目描述**, **输入格式**, **输出格式**, **样例**, **数据范围与提示**). With zero samples, no sample section is added; with multiple samples, they use one-based headings (**Sample 1**, **Sample 2**, …) linked to zero-based sample IDs. **Standard sections** adds only the missing standard sections (**Add them**) and never changes existing sections or their order (an empty, untitled text section may be given the missing heading; when none are missing, it reports **All standard sections are there.**).
- **Empty and titleless languages.** A language in which nothing was entered yet isn't saved (**Nothing is entered in this language yet, so it isn't saved.**). A language can be saved without a title as long as another language has a title.
- **Default language.** The first saved language is the **Default language**, shown to readers whose language has no statement. If the default language has no title while another language does, the page asks **The default language has no title**, offering **Make {titled} the default and submit** or **Go back**.
- **Removing a language.** A saved language is removed only when you click **Remove this language** (confirm with **Remove {language}**) and submit the next time. Until then it stays marked as pending removal and can be restored with **Keep it**. An unsaved language is removed immediately.
- **Sections** are **Text** (Markdown, with `$...$` and `$$...$$` for formulas) or **Sample**. Move, add and delete them from each section's menu; empty sections aren't shown.
- **Samples** belong to the problem, not to one language: each has an input, an output and, per language, an explanation. A **Sample** section shows one of them. The sample editor warns when a sample isn't shown in a language, or is shown twice.
- **Tags** are chosen from the site's tags (up to 20). Creating and renaming tags needs **Manage problem tags**.
- **Difficulty and source.** Difficulty is a whole number from 0 to 4000 (optional); **Original problem** accepts up to 2048 characters.

Samples are part of the statement. The data that judges submissions is separate (next step), although the samples can be run first (**Run samples when judging**).

### Browser drafts

Unsaved changes are kept automatically as a draft in this browser's `localStorage` (shared with contest code drafts, up to 50 drafts per browser): one per account and problem, plus one for a new problem. Drafts are saved shortly after you pause typing and immediately when the tab is hidden or closed, and restored when you reopen the page (**Your unsaved changes from {time} are back.**).

- **Retention and deletion:** drafts are deleted when you sign out, when another account signs in on this browser, after **14 days** without changes, when you click **Discard draft** (**Discard my changes**), or when you submit or confirm **Discard Changes and Back**. Signing out or another account signing in starts a new draft session, so already-open tabs stop keeping drafts and ask you to reload.
- **Size limit:** statements larger than **1 MiB** can't be kept as a draft. If a statement exceeds 1 MiB, or browser storage is full or disabled, the page warns you to submit before leaving.

### Concurrent edits and lost replies

When you open an existing problem, the editor records the statement's revision. Pressing **Submit** again after a lost reply is safe: if the saved statement already matches what you sent, no duplicate edit or audit entry is written.

If someone else or an AI task saved the statement while you were editing, the page keeps your changes and opens **The problem was changed while you were editing** (**Review their changes**):

- Changes that only you made are kept automatically.
- Changes that only the other side made are marked **Only they changed this** and preselected as **Take theirs** so nothing is lost.
- Changes that both sides made are marked **Both of you changed this** and require choosing **Keep mine** or **Take theirs** (bulk buttons **Keep all of mine** and **Take all of theirs** are also available).
- The editor knows its own samples wherever they were moved, even after their data was changed; only for the other side's version can it be impossible to tell which sample is which. When that happens—or when a sample is deleted—the explanation is kept as a **Text** section with a hint (**This explained a sample that was deleted or can't be told from the others. Set the type to Sample to link it again.**); setting its type to **Sample** links it again.
- Clicking **Apply** combines the chosen versions in the editor (**Not now** leaves the dialog without discarding anything). **Nothing is saved until you click Submit.**

### Translation suggestions

When an AI translation task runs in review mode (**Review suggestions only: Chinese statement** / **Review suggestions only: English statement**; see [AI](AI.md#permissions-and-jobs)), it leaves existing text unchanged and shows a link on the job page to open the editor with those suggestions (`/p/.../edit?suggestions=<jobId>`). In either translation mode, if the model leaves out or leaves blank any part that was asked for, nothing is saved and the task fails with **The model did not complete the result. Please retry.** (`MODEL_OUTPUT_INCOMPLETE`). The editor checks suggestions against the saved revision (warning if the statement changed since, so you can rerun the translation) and opens **Translation suggestions for {language}**:

- Each item shows **Now** beside **Suggestion** (and notes **You have changed this since** if you edited that field locally).
- Nothing is selected by default; choose items with **Use the suggestion** (or **Select all** / **Select none**) and click **Take over {count}**.
- The chosen suggestions are placed into the editor, and nothing is saved until you click **Submit**.

## 3. Upload the test data

**Files** has two lists:

- **Test Data**: the files judging uses (inputs, outputs, checkers, interactors, graders, extra source files). For ordinary human-created public problems, users can read them unless denied; for private AI imports and AI-generated test data, viewing the problem alone isn't enough — users need an explicit **Read problem test data** grant or **Modify** (and no explicit deny; see [Permissions](Permissions.md)). When hidden, **Files** shows **You don't have permission to view this problem's test data.**
- **Additional Files**: attachments users can download from the problem page. When importing a problem with AI, only files you explicitly select before starting become **Additional Files**; the original ZIP stays private in **Test Data** (see [AI](AI.md#importing-a-zip-archive)). When using a site problem package as an AI import source, only the statement, samples, type, named files and limits are taken; use **Import package** below for a full transfer.

Name test cases `1.in` and `1.out` (or `1.ans`), `2.in` and `2.out`, and so on: without explicit subtasks (`subtasks: null`), automatic discovery and **Test Data** ZIP import (`importTestDataZip`) pair files by their full case-folded stem before `.in`, `.out` or `.ans`:

- **By problem type:** **Traditional** pairs each `.in` with a required `.out` or `.ans`. **Interaction** and **Communication** ignore `.out` and `.ans` files during automatic discovery and turn each `.in` into a test case. **Submit answer** matches each `.out` or `.ans` with an optional `.in`.
- **Order:** every run of decimal digits in the full path is compared as an integer; when leading numbers match, a name with fewer numeric runs sorts first, and the full UTF-16 name breaks remaining ties.
- **Managed names:** AI-managed (`ai-managed-<uuid>-<n>.in` / `.out`) and sample-managed (`sample-managed-<uuid>-…`) files, including nested ZIP paths flattened with `__`, are skipped by automatic discovery. Explicit `subtasks` can still select unusual or managed filenames.
- **Ambiguous pairs:** when more than one candidate or leading file shares a case-folded stem (for example `1.in` with both `1.out` and `1.ans`, or `A.in` and `a.in`), automatic pairing reports the conflict instead of choosing by file order.

### Uploading a test data ZIP

Click **Upload ZIP** under **Test Data** to open **Import test data ZIP**. Single-file uploads and **Download as Archive** work as before, and older exported ZIPs remain compatible.

1. **Resumable upload and seal** (`problem/archiveUpload/prepare`, `part`, `status`, `complete`, `cancel`, gated by proof of work `add_problem_file` on `prepare`): archives may be 22 bytes to 8 GiB, with up to 4,096 files, at most 256 MiB per extracted file and 8 GiB extracted in total, within the problem's storage limits. Archives up to 32 MiB (`33,554,432` bytes) upload through one signed form (`partCount: 0`); larger archives upload in 32 MiB parts numbered from `1`. If the connection drops, **Continue and check** checks which parts arrived and resumes from the remaining parts; **Stop upload** cancels the upload session. Each signed form lasts 10 minutes (requesting a part mints a fresh signature). An upload session expires after 24 hours without progress or 7 days after creation; once sealed (`complete`), it can be claimed for 48 hours (including by legacy `problem/importTestDataZip`).
2. **Check without changing the problem** (`problem/inspectTestDataZip`): **Upload and check** unpacks and hashes the sealed archive on the server without modifying the problem's files or judge settings, and saves an inspection plan valid for up to 1 hour (capped by the upload session's expiry). Check **Replace existing files with matching names** before inspecting if matching names in the ZIP should replace existing test-data files instead of failing as duplicates. Stored judge settings survive a ZIP import: if `subtasks: null` would have ambiguous pairs and you haven't saved explicit test cases, the report marks `EXPLICIT_TESTCASES_REQUIRED` (save explicit test cases in **Judge Settings** first, or rename the files; when ambiguity exceeds 500 rows it reports `TOO_MANY_AMBIGUOUS_TESTCASES`, so split the archive or configure explicit test cases first). When explicit settings already exist and the archive has ambiguous outputs, the report lets you pick the output file for each input.
3. **Import or discard** (`problem/applyTestDataZip`, `problem/discardTestDataZip`): **Back** (or closing the dialog) discards the inspection plan first and cancels any unapplied upload session. **Import** sends `planId` and the reviewed `report.digest` (covering the problem type, judge settings and sorted `(filename, size, sha256)` tuples) and verifies `baseRevision` (covering the problem type, judge settings, **Submittable** and current `(filename, UUID)` list). If the problem's type, settings, submittability or files changed after inspection, importing stops with `PLAN_CONFLICT` so you inspect again. A completed import installs the files atomically, refreshes the file list (reconciling case-only filename replacements), and keeps a 24-hour replay receipt so retrying a lost response doesn't import twice. A background sweep every 10 minutes removes expired upload sessions and unapplied plans.

**Download as Archive** downloads a list as a ZIP. Changing the test data or judge settings creates a new [data version](Submissions.md#test-data-versions-and-earlier-results): submissions are judged with the version current when they were submitted, and **Rejudge** uses the current one. When `LLMOJ_AI_AGENT_ENABLED=1` is turned on, **Traditional** problems also offer **Generate official data**, **Strengthen existing data**, **Check or generate a validator**, and **Check or generate a checker**, and **Interaction** / **Communication** problems offer **Solve and verify**, **Verify existing solution**, **Generate official data**, and **Check or draft the helper** under **AI assistance** → **Run a step**; see [Verified test data and helper programs](AI.md#verified-test-data-and-helper-programs) and [Interactive and communication problems](AI.md#interactive-and-communication-problems).

## 4. Choose the judge settings

**Judge Settings** sets the problem type and how submissions are judged. Every setting is also available as YAML under **Edit Raw**; the examples below are in that form. Limits are in milliseconds and MiB, and can't exceed the site's limits (`resourceLimit` in the [backend configuration](Backend-Configuration.md)).

The **problem type** can be switched only while the problem has no submissions, and switching resets the judge settings to the new type's defaults (see [Changing a problem's type](Submissions.md#changing-a-problems-type)). **Submittable** turns submissions on and off.

Loading **Judge Settings** returns an opaque revision token (`judgeInfoRevision`) covering the problem type, canonical raw settings, **Submittable**, and sorted `(filename, UUID)` test-data pairs from one snapshot (replacing a file under the same name changes the revision too). Saving sends `expectedRevision` and validates against the locked current problem type and test data. If any of `type`, `judgeInfo`, `submittable` or `files` changed since you opened the page, saving returns `JUDGE_INFO_CONFLICT` with the changed fields instead of overwriting the concurrent edit: reload the current settings and files, then reapply your changes. Even without `expectedRevision`, validation checks the locked current problem type (`INVALID_JUDGE_INFO` with `currentType`).

Click **Validate judge data** (`problem/validateJudgeData`) at any time to check your current unsaved draft settings and **Submittable** state against the locked test-data files without saving or running code. The report shows:

- exact summary totals (`counts`, `testcaseCount` and `totalPoints`) even when detailed lists of subtasks, test cases, missing references, unused files or diagnostics are capped at 500 rows (`truncated: true`);
- each subtask's scoring mode, effective point share, test case count, and whether its pairs were found automatically (`auto`) or listed explicitly (`explicit`);
- missing referenced files (`checker`, `interactor`, `manager`, `grader`, `extra`, `hiddenSample`, `selfEvalGenerator`, `selfEvalValidator`, `selfEvalStandard`), unused test-data files, and warnings or errors (`NO_TESTCASES`, `PROBLEM_NOT_SUBMITTABLE`, `EXPLICIT_TESTCASES_REQUIRED`, `ARCHIVE_METADATA`);
- both the content `digest` (problem type, judge settings and `(filename, size, sha256)` tuples) and the snapshot `baseRevision` (problem type, judge settings, **Submittable** and `(filename, UUID)` pairs).

### Settings every type shares

- **Subtasks.** `subtasks: null` finds the test cases automatically (one `Sum` subtask, using the pairing rules above). If automatic discovery finds ambiguous files, pick a counterpart for each ambiguous leading file (or leave it out) in the editor, which saves explicit `subtasks`; saving `subtasks: null` with unresolved ambiguity fails with `AMBIGUOUS_TESTCASE_FILES`. An older stored `subtasks: null` problem with ambiguous files finishes submissions with **Configuration Error** naming the conflicting files before any test case runs. Explicit subtasks list their test cases, each with its own optional limits and points.
- **Scoring of a subtask** (`scoringType`): `Sum` adds the test cases' scores, `GroupMin` takes the lowest, `GroupMul` multiplies them (each as a fraction of full marks).
- **Points** are percentages: a subtask's share of the problem, and a test case's share of its subtask. Decimal numbers from 0 to 100 are supported and computed exactly without floating-point rounding drift. When every subtask (or every test case in a subtask) specifies `points`, the shares must add up to **100** (checked in exact decimals; totals below or above 100 fail with `POINTS_SUM_UP_TO_LESS_THAN_100_*` or `POINTS_SUM_UP_TO_LARGER_THAN_100_*`, using one-based subtask numbers). When at least one share is left out, the specified shares may not exceed 100 and the remaining items split the rest equally as exact fractions (including thirds). Saving checks explicit test case shares on `Sum`, `GroupMin` and `GroupMul` alike; when judging already-stored problems, invalid subtask or `Sum` totals end with **Configuration Error**, while `GroupMin` and `GroupMul` groups ignore test case weights because they grade by minimum or product. `Sum` reduces test cases in their original order.
- **Dependencies** (`dependencies: [0, 1]`: the subtasks' positions, counting from 0) skip a subtask, scoring 0, only when a subtask it depends on scored an unrounded 0; any positive unrounded subtask percentage enables its dependents (even at zero subtask weight and even for `GroupMul` products smaller than floating-point precision). Subtask weights apply without intermediate rounding, and only the final nonnegative submission score rounds once, **half up**, capped at 100. A score displayed as 100 can therefore still be a partial verdict. Cycles are refused. Scores recorded earlier stay as they are; operators can audit historical differences with the read-only `deploy/score-inventory.mjs` script (see [Judge configuration](Judge-Configuration.md#subtask-and-testcase-weights)).
- **Limits** (`timeLimit`, `memoryLimit`) apply to the whole problem, and a subtask or test case can override them.

### The checker

The checker compares the program's output with the answer (traditional and submit-answer problems):

| Checker | Accepts |
| --- | --- |
| `integers` | The same integers, whatever the spacing |
| `floats` | Numbers within the given relative or absolute error (`precision: 6` means 10⁻⁶) |
| `tokens` | The same whitespace-separated tokens (optionally ignoring letter case) |
| `lines` | The same lines, ignoring spaces at line ends and empty lines at the end (optionally ignoring letter case) |
| `binary` | Byte-for-byte identical files |
| `custom` | Your own program, uploaded with the test data |

A custom checker names its `interface` (`testlib`, `legacy`, `lemon`, `hustoj`, `qduoj` or `domjudge`: the conventions it was written for; `testlib` is the usual one), its `language` and options, its `filename`, and optionally its own `timeLimit` and `memoryLimit`. Signals, resource limits and startup errors fail with **Judgement Failed**, while normal process exit codes and partial scores follow each interface's protocol; see [Checker scores](Submissions.md#checker-scores).

### Traditional

The program reads the input and writes its output; the checker compares it with the answer. For an existing Traditional problem, only the judge settings (`fileIo`; omitted or `null` means standard input and output) decide whether programs use files; file names mentioned in the statement matter only while a problem is being imported.

```yaml
timeLimit: 1000
memoryLimit: 512
runSamples: true
# fileIo: { inputFilename: game.in, outputFilename: game.out }   # leave out for standard input and output
subtasks:
  - scoringType: GroupMin
    points: 30
    testcases:
      - { inputFile: 1.in, outputFile: 1.out }
      - { inputFile: 2.in, outputFile: 2.out }
  - scoringType: GroupMin
    points: 70
    dependencies: [0]     # skipped if the first subtask scores nothing
    testcases:
      - { inputFile: 3.in, outputFile: 3.out }
      - { inputFile: 4.in, outputFile: 4.out, timeLimit: 2000 }
checker:
  type: custom
  interface: testlib
  language: cpp
  compileAndRunOptions: { compiler: g++, std: c++17, O: "2", m: "64" }
  filename: checker.cpp
```

`extraSourceFiles` adds files to the program's source directory when it's compiled, per language (`extraSourceFiles: { cpp: { "graph.h": graph.h } }`, destination name to test data file).

### Interaction

The program talks to an interactor, which you write, and the interactor decides the result. There are no output files.

```yaml
timeLimit: 1000
memoryLimit: 256
runSamples: true
subtasks: null            # every X.in is a test case
interactor:
  interface: stdio        # the two programs' input and output are connected by pipes
  language: cpp
  compileAndRunOptions: { compiler: g++, std: c++17, O: "2", m: "64" }
  filename: interactor.cpp
  timeLimit: 2000         # optional; the interactor's own limits
  memoryLimit: 256
```

With `interface: shm`, the two programs share a memory region of `sharedMemorySize` MiB (4 to 128) instead. Left out, the interactor's limits are the problem's (its time limit is never shorter than the problem's). A new interaction problem starts with a time limit of 1,000 ms and a memory limit of 512 MiB, or the site's limits where they are lower.

### Submit answer

Users upload a ZIP of output files, one per test case; the checker compares each with the answer.

```yaml
subtasks:
  - scoringType: Sum
    testcases:
      - { inputFile: 1.in, outputFile: 1.out, userOutputFilename: answer1.txt }
      - { inputFile: 2.in, outputFile: 2.out, userOutputFilename: answer2.txt }
checker:
  type: lines
  caseSensitive: false
```

`userOutputFilename` is the file's name in the user's ZIP (by default the same as `outputFile`); the input files are optional and only passed to a custom checker. Publish the inputs as **Additional Files** so users can download them. See [Answer archives](Submissions.md#answer-archives) for what the ZIP may contain.

### Communication

Two separate runs of the contestant's program exchange information only through a trusted **manager**, which you write: each run talks to the manager, never to the other.

```yaml
timeLimit: 1000
memoryLimit: 256
runSamples: true
subtasks: null
manager:
  interface: run-twice
  language: cpp
  compileAndRunOptions: { compiler: g++, std: c++17, O: "2", m: "64" }
  filename: manager.cpp
grader:                   # optional: a function interface
  filename: grader.cpp
```

With a `grader`, contestants implement both sides' functions in C++ without `main`, and the grader (a test data file ending in `.cpp`, not `main.cpp`) provides `main` and calls them; the contest page then offers C++ only. How the judge admits the two runs' memory is described in [Judge configuration](Judge-Configuration.md).

## 5. Test it

- Submit a correct solution, and wrong ones: one that's too slow, one with a wrong answer on an edge case, one that uses too much memory. Check each result against what you expect.
- **Statistics** show the problem's accepted practice rankings (fastest time, smallest memory, shortest code or smallest answer, and earliest accepted; contest submissions and attempts missing that measurement are excluded, ties within one user pick their lowest `submissionId`, and ties across users — including at the top-100 cutoff — break by lowest `userId`) and score distribution; **Rejudge** (with the permission) judges earlier submissions with the current data after you change it.
- A contest manager can add a problem they can edit to a contest while it's still hidden: contestants see it through the contest. For hacks, set up the trusted STD (see [Hacks](Hacks.md)).

## 6. Share or publish

- **Share** a hidden problem with **Permissions** on the problem page: give users or groups read access (to open it) or write access (to edit it). Whether owners may change this themselves depends on `preference.security.allowOwnerManageProblemPermission`; see [Permissions](Permissions.md) for which rule wins.
- **Publish** it with **Set ID** (its number in the problem set) and **Make Public**. Both need **Manage problem visibility and IDs** or the **Manage problem** privilege. Once a problem is public, its owner and those with write access can still edit it only if `preference.security.allowNonPrivilegedUserEditPublicProblem` is on.
- **In a contest**, a problem can have a different title, a score weight, its own input and output filenames, and **All tests in each subtask must pass to earn its score** (see [Contest rules](Contest-Rules.md)). These change the contest only, not the problem.
- **Archive or delete** manages the problem's lifecycle (next subsection); owners have this action only while `preference.security.allowOwnerDeleteProblem` is on and their permission allows it.

### Archiving or deleting a problem

Users with **View problems** and the problem's `Delete` permission (managers with **Manage problem** / `DeleteAnyProblem`, or owners when `preference.security.allowOwnerDeleteProblem` is on and `DeleteOwnProblem` isn't denied, subject to `allowNonPrivilegedUserEditPublicProblem` for public problems) see **Archive or delete** (or **Restore or delete** once archived) on the problem page. Team problems follow their team management flow and cannot be deleted through the global problem delete action.

- **Archive problem** hides the problem from the problem set, homepage latest updates, study lists (preserving hidden entries' notes and positions on the server) and team resource listings, refuses adding it to study lists or team assignments, and stops new practice and contest submissions and upload preparation (official and virtual). Existing direct links, statement, history, permissions, judge settings, existing contest slots, grades, rankings, downloads, discussions, Hack access and rejudging stay available.
- **Restore problem** reopens the problem under its existing visibility (`isPublic`) and submission rules. Both archive and restore are idempotent.
- **Filtering archived problems:** in the problem set, **Show archived problems only** (**Archived only**) is shown to managers who can view hidden problems, and signed-in users may filter their own archived problems by supplying their own owner filter.
- **Linked records:** opening **Archive or delete** loads the current linked-record counts (counts can overlap; **Linked files** counts distinct linked file IDs including data snapshots, not guaranteed physical deletions):

| Group | Linked records |
| --- | --- |
| Prevent permanent deletion | **Linked contests**, **Retained contest submissions**, **Explicitly kept data versions**, **Pending or running tasks** |
| Other linked records | **Practice submissions**, **Hacks**, **Self evaluations**, **Fixed evaluation sets**, **AI jobs**, **Teams**, **Study lists**, **Discussions**, **Linked files** |

There is no forced deletion and no silent archiving. If any blocking count is nonzero, **Delete permanently** is disabled. If linked records change before you confirm, deletion fails with `PROBLEM_IN_USE` and refreshes the table (“Linked records changed. Review the updated counts.”).

When deletion is allowed, click **Delete permanently**, enter the problem ID shown in the dialog (a leading `#` and letter case are ignored), and confirm. Permanent deletion cannot be undone: it removes the problem, its practice submissions, discussions, localized contents, dependent permissions, Hack configuration/records, and self-evaluation records/sets. Completed AI jobs keep their history.

## 7. Export or import a problem package

A **problem package** (`version: 2`) moves a complete problem — statements, samples, judge settings, test data and attachments — between LLMOJ sites as one ZIP archive containing `manifest.json` (UTF-8, up to 16 MiB) and binary `assets/0`, `assets/1`, … files. It uses the same 8 GiB archive and extracted-size limits, 256 MiB per-file limit and 4,096-entry limit (up to 4,095 problem files plus `manifest.json`, unpacked in `HYHOJ_ARCHIVE_WORK_DIRECTORY`) as test-data ZIPs.

- **What travels and what doesn't.** The manifest carries the problem type (`Traditional`, `Interaction`, `Communication`, `SubmitAnswer`), `submittable`, `privateTestData` (whether the problem has private test data), `protectedFileHashes` (the sorted, unique SHA-256 hashes of those package files that an AI task generated, so they stay protected on the site that imports them), localized titles and sections (`en_US`, `zh_CN`), ordered samples, difficulty, sanitized judge settings (`time` in `"ms"`, `memory` and `sharedMemorySize` converted exactly to `"bytes"`, `size` in `"bytes"`, `points` in `"percent"` with fractional weights preserved as JSON numbers, plus SHA-256 hashes of any checker, interactor, manager, grader, `extraSourceFiles` and `selfEval` files), test-data files and permitted attachments. A version 1 package doesn't carry `protectedFileHashes`, so all of its test data count as protected: they judge as usual, but a model never sees them. Older sites refuse a version 2 package with `PACKAGE_VERSION_UNSUPPORTED`, and a check of a package made before the upgrade has to be repeated. A package without `privateTestData`, made by an older version, is treated as private (non-boolean values are rejected with `INVALID_PACKAGE`), and importing or copying a problem only ever sets the private mark—never removes it (managed `TestData` filenames `sample-managed-`, `ai-managed-` and `original-<UUID>.zip`, ignoring case and `__`-flattened paths, also keep it private). Site-specific fields and history — problem ID, display ID, stored object UUIDs, site tags, source links, permissions and visibility, submissions, statistics, AI jobs and audit logs — are left out and listed under `package.omissions`.
- **Exporting (**Export package**, `POST /api/problem/exportPackage` with `{problemId}`).** Click **Export package** in the problem page's right-hand menu, or call `POST /api/problem/exportPackage`. Exporting requires `ViewSite`, permission to modify the problem, and **Read problem test data** (`ReadProblemData`). Including attachments also requires **Download problem attachments** (`DownloadProblemAttachments`); when denied on a problem that has attachments, attachments are omitted and `package.omissions` records `{path: "attachments/*", reason: "DownloadProblemAttachments permission required."}` without naming restricted files. The response includes `package`, semantic `digest`, and a signed `download` link (`problem-<id>.zip`) valid for **10 minutes**.
- **Who may upload and import.** Click **Import package** on the **Problem Set** page (`/p`) to open **Import a problem package**. Uploading and importing a package require `ViewSite`, `ViewProblem`, **the `ManageProblem` privilege or an explicit `Allow` rule on `CreateProblem`**, plus `EditOwnProblem` and `EditProblemData`. Open problem creation (`preference.security.allowEveryoneCreateProblem: true`) alone does **not** allow package uploads or imports.
- **Resumable upload, check, import and discard.** Nothing is created until the check is confirmed:
  1. Choose a `.zip` file and click **Upload and check** (**Continue and check** resumes an interrupted upload from where it stopped; **Stop upload** aborts it). Under the hood, `problem/archiveUpload/prepare` runs with `{purpose: "package", size, sha256?}` and no `problemId` (scope `0`; passing both `purpose: "package"` and `problemId`, or neither, returns `INVALID_UPLOAD_SCOPE`, gated by proof of work `add_problem_file`), uploads in one signed form up to 32 MiB or in 32 MiB parts above 32 MiB (`part`, `status`, `cancel`), and seals with `complete` (same 10-minute forms, 24-hour idle and 7-day absolute upload limits, and 48-hour sealed claim window as test-data ZIPs).
  2. `POST /api/problem/inspectPackage` (`{uploadSessionId}`) validates `manifest.json` (`PACKAGE_VERSION_UNSUPPORTED` or `INVALID_PACKAGE` on unsupported or malformed archives), units, file hashes, judge settings and storage limits (`TOO_MANY_FILES`, `TOTAL_SIZE_TOO_LARGE`, `ZIP_FILENAME_CONFLICT`) without creating database rows, and saves a plan valid for up to **1 hour** (capped by the upload session's expiry). The dialog shows **Left out of the package** (`package.omissions`) alongside the judge-data report (`judgeDataDigest`, `baseRevision: "package-v1"`) and a semantic `digest` covering statements, samples, difficulty, `submittable`, `privateTestData`, `protectedFileHashes`, judge settings, test data and attachments — independent of ZIP compression level or archive SHA-256.
  3. Click **Create the problem** (`POST /api/problem/importPackage` with `{planId, digest}`; `PLAN_MISMATCH` or `PLAN_EXPIRED` if stale) to create a **new hidden draft problem** (`isPublic: false`, `displayId: null`, no tags) owned by the importer. Before committing, the server reads back the stored SQL rows and object hashes and verifies they match `digest`, writes `problem.import_package` to the audit log, and retains a **24-hour** idempotent receipt (`{problemId}`) for safe retries. Closing the dialog with **Cancel** calls `POST /api/problem/discardPackage` (`{planId}`) to discard an unconfirmed plan before cancelling the sealed upload.

## See also

- [Statement downloads](Statement-Downloads.md): a statement as Markdown; a contest's problems as a ZIP.
- [Solutions](Solutions.md): tutorials on problem pages.
- [Self Eval](Self-Evaluation.md): hidden pretests in NOI / OI contests.
- [Study lists and discussions](Study-Lists-and-Discussions.md): personal problem lists, and moderating discussions.

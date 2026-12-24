# AI

[简体中文](AI.zh-CN.md) | English | [Wiki home](Home.en.md) | [Configuration overview](Configuration.md) | [AI environment](AI-Environment.md)

LLMOJ can use an AI model to import problems, translate and tag them, estimate difficulty, write solutions, find a problem's original source, and generate and check test data. Each user sets up AI with **their own** provider account and key: the site supplies no model, key or credits.

- **AI API Configuration** (`/ai/configuration`): your provider, model, web search and usage.
- **AI import** (`/ai/import`): create a problem from a statement.
- The **AI** panel on a problem's edit page: run AI actions on an existing problem.

The instructions LLMOJ sends to models are in English, but what the model writes follows the language asked for: imported statements keep their original language, `zh_CN` content is written in Chinese and `en_US` content in English. Your own text, problems and search results are sent as they are.

## Setting up

1. Ask an administrator for the permissions you need (see [Permissions](#permissions-and-jobs)), then open **AI API Configuration**.
2. Choose a **Provider preset**, or enter the **API format**, Base URL, key and model yourself. A preset fills in only the format and Base URL.
3. **Fetch models** saves the form and loads the provider's model list; choose a model and save again. If the provider can't list models, type the model ID.
4. If you want web search (used to find original sources), configure **Search / MCP**.
5. **Save and test connection** saves, then makes a real request: a short model reply or a search. This may cost provider credits. A failed test doesn't undo the save.

Saving doesn't start any AI work; start actions from the import page or a problem's AI panel.

**Base URLs** must use HTTP or HTTPS, be 1 to 2000 characters and contain no user name, password, query or fragment. LLMOJ adds the path itself, so don't include `/chat/completions`, `/responses`, `/messages` or `/models`; for MCP, give the full endpoint.

**Private addresses** need a site administrator's approval: see [Which addresses accounts may use](#which-addresses-accounts-may-use).

Set up [HTTPS](HTTPS.md) before anyone enters keys on a public site.

## Which addresses accounts may use

Model, search and MCP requests go out from the server, not from the user's browser. A private-network, loopback or link-local address would therefore let a user reach the server's own network, so it needs approval. Site administrators decide in **Site management** → **AI addresses**:

- **Approved addresses.** Each has a name, the API it speaks and a Base URL. An approved Base URL covers every request at or below its path, on the same scheme, host and port. Users see approved addresses first among the presets on the AI configuration page (search and MCP ones on the **Search / MCP** tab). Hosts listed in the server's `HYHOJ_AI_PRIVATE_HOSTS` ([AI environment](AI-Environment.md)) count as approved too.
- **Addresses that aren't approved.** Either public addresses are allowed (the default; private and local ones still need approval), or only approved addresses are. In the second case, a configuration with another address isn't saved (`ENDPOINT_NOT_APPROVED`), and requests to it are refused, also for configurations saved before.
- **Addresses in use.** The section lists the addresses accounts have saved, how many accounts use each and whether they can: approved, a public address, or refused for accounts other than administrators' (a private address, or one not approved where only approved addresses are allowed). **Approve** adds one to the list, ready to save.

Site administrators' own configurations may use any address. A refused private address gives `PRIVATE_ENDPOINT_BLOCKED`. Every resolved address is checked and pinned for the connection, so a host name can't switch to a private address afterwards, and redirects aren't followed. Changes apply within a few seconds and are recorded in the audit log.

A downgrade to a version without approved addresses is refused while only approved addresses are allowed: allow public addresses first.

## Configuration fields

These are the fields the configuration page saves. Both the model and the search settings are checked on every save, even if you changed only one.

| Field | Default | Meaning |
| --- | --- | --- |
| `llm.type` | `chat` | API format: `chat`, `responses` or `anthropic` (see below) |
| `llm.baseUrl` | `https://api.openai.com/v1` | Provider address |
| `llm.apiKey` | none | Up to 4096 characters. Leaving it empty keeps the saved key only if the Base URL is exactly the same; any change to the URL, even a trailing slash, clears it. |
| `llm.model` | empty | Model ID, up to 200 characters. Required to generate or test. |
| `llm.reasoning` | empty | Reasoning effort or token budget, up to 50 characters; empty uses the provider's default (see below) |
| `llm.maxTokens` | `16384` | **Maximum output tokens**, 512 to 1000000: the output limit, not the context length. For `api.deepseek.com` it's capped at 393216, and the page says so. |
| `llm.responsesRecovery` | `auto` | **Connection recovery** for the `responses` format: `auto`, `off` or `background` |
| `search.type` | `tavily` | `tavily` or `mcp` |
| `search.baseUrl` | `https://api.tavily.com` | Tavily adds `/search`; MCP uses the address as given. Choosing MCP fills in `https://mcp.tavily.com/mcp/`. |
| `search.apiKey` | none | Kept or cleared like the model key. Both Tavily and MCP need one. |
| `search.tool` | empty | MCP only: the tool to call, exactly as `tools/list` names it. Empty uses the first tool whose name contains `search`. |
| `maxConcurrentJobs` | `3` | **Maximum concurrent AI jobs** of yours that run at once, 1 to 8 |
| `llm.structuredOutput` | `off` | **Structured output for testing plans**: `json_schema` asks Chat/Responses providers that support it to answer in the plan's JSON Schema; `off` (and the `anthropic` format) describes the format in the prompt. LLMOJ validates the plan either way. |
| `sourcePolicy` | `optional` | **Source search**: `optional` (a failed search marks the source unverified and the job carries on), `required` (test data isn't published until the source is verified) or `off` |
| `modelPolicies.<purpose>` | none | **Models by purpose**, optional, for `reasoning`, `schema_repair`, `metadata` and `compiler_fix`: `model` (1–200 characters), `reasoning` (up to 50) and `maxTokens` (512–1000000). They use the same provider and key; a purpose left blank uses `llm.model`. |

Saved keys are never sent back to the browser; the page only shows whether one is saved. **Delete saved key** removes the key of the current tab.

### API formats and presets

| Format | Endpoint and authentication | Output limit and reasoning |
| --- | --- | --- |
| `chat` | `/chat/completions`, Bearer key | `max_completion_tokens` on `api.openai.com`, `max_tokens` elsewhere; reasoning as `reasoning_effort` |
| `responses` | `/responses`, Bearer key | `max_output_tokens`; reasoning as `reasoning.effort` |
| `anthropic` | `/messages`, `x-api-key` and `anthropic-version: 2023-06-01` | `max_tokens`; thinking as described below |

Models are listed from `/models` under the Base URL (for Anthropic, up to 20 pages). The presets are:

| Preset | Format | Base URL |
| --- | --- | --- |
| OpenAI | `responses` | `https://api.openai.com/v1` |
| Anthropic | `anthropic` | `https://api.anthropic.com/v1` |
| DeepSeek | `chat` | `https://api.deepseek.com/v1` |
| Google Gemini | `chat` | `https://generativelanguage.googleapis.com/v1beta/openai` |
| Groq | `chat` | `https://api.groq.com/openai/v1` |
| Mistral | `chat` | `https://api.mistral.ai/v1` |
| OpenRouter | `chat` | `https://openrouter.ai/api/v1` |
| SiliconFlow | `chat` | `https://api.siliconflow.cn/v1` |
| Alibaba Cloud | `chat` | `https://dashscope.aliyuncs.com/compatible-mode/v1` |
| Moonshot | `chat` | `https://api.moonshot.cn/v1` |

A preset only fills in the format and address: it doesn't mean every model of that provider has been tested with LLMOJ.

**Reasoning** is passed on as follows; your model must support what it receives.
- **DeepSeek** (`api.deepseek.com`): `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` or `ultra`. `none` turns thinking off; anything else turns it on with that effort.
- **Anthropic:** empty or `none` leaves thinking off. A number is a thinking budget in tokens: at least 1024 and less than the maximum output tokens. Any other value requests adaptive thinking with that effort.
- **Alibaba Cloud** (`dashscope.aliyuncs.com`, `chat`): `none` turns thinking off; anything else turns it on, and a number also sets the thinking budget.
- **OpenRouter** (`chat`): `none` turns reasoning off; anything else sets its effort.
- **Other `chat` providers** receive `reasoning_effort` as given.

### Connection recovery

With **Connection recovery**, a `responses` request runs in the background at the provider (`background: true`, `store: false`), and LLMOJ saves the response ID and polls for the result. If the connection drops, the job can pick up the same response instead of paying for a new one; LLMOJ never resends the original request when only its reply was lost. `auto` uses this only with the official `api.openai.com`; `background` turns it on for another provider that supports it (not `api.deepseek.com`); `off` turns it off.

Each logical model operation records an immutable dispatch identity (role, purpose, prompt version, rendered input digest and requested model) before checkpointing, so later edits to your model or purpose routing don't misroute or double-bill an in-flight job. A paid background response resumes only under its original provider address, account and model: if the saved Base URL or key changed while a response is pending, recovery stops with `RESPONSE_PROVIDER_BINDING_CHANGED`; if dispatch acknowledgement was uncertain, LLMOJ stops with `PROVIDER_ACKNOWLEDGEMENT_UNKNOWN` instead of sending a second paid request; and if the provider confirms with HTTP 404 or 410 that a response handle expired, the handle is retired.

### Search and MCP

Tavily is asked for up to five results with `advanced` search. MCP servers are reached over Streamable HTTP (JSON or event streams) with `initialize`, `notifications/initialized`, `tools/list` and `tools/call`; local stdio MCP servers aren't supported. The query is passed as `query`, `search_query` or `q`, whichever the tool accepts, with `max_results=5` when it's accepted; tools that need other parameters may not work. For Tavily's hosted MCP, LLMOJ adds the key to the address itself: don't put keys in Base URLs.

Without a search key, the **source** action fails with `SEARCH_NOT_CONFIGURED`, and combined actions skip source discovery and carry on. A source that couldn't be verified is never presented as the original problem.

Source discovery is optional by default: if the search service fails (for example with an HTTP 400), the job marks the source **unverified** and the statement, tutorial and test data carry on. The job details list each failed search with its HTTP status, a safe category (`invalid_request`, `authentication`, `permission`, `rate_limit`, `quota`, `transient`, `configuration`), the provider's request ID when it sent one, and a hash of the query instead of its text. An unchanged request that was rejected (400/422) isn't sent again; temporary failures are tried at most three times, counted across restarts. With **Source search** set to *required*, or `LLMOJ_AI_REQUIRE_VERIFIED_PROVENANCE=1` in the backend's environment for the whole site, test data isn't published until the source is verified (error `AI_PROVENANCE_POLICY`): that's a provenance rule, not a judging failure. An author-entered source is never overwritten; a verified match that differs from it asks for review (`SOURCE_REVIEW_REQUIRED`).

## Permissions and jobs

| To | You need |
| --- | --- |
| Change your AI configuration, list models, test the connection | `ManageAiConfiguration`, for your own configuration only |
| Start or retry AI actions on a problem | `UseAi` and permission to modify the problem |
| Generate test data (`testdata`, `all`) | also `GenerateTestdata`, and permission to edit the problem's data |
| Import a problem, including its ZIP attachment | `UseAi`, `ImportProblem`, `GenerateTestdata` and permission to create problems |
| See or cancel jobs and usage | Your own only. Administrators can't see other users' keys. |

Permissions are checked again before anything is written. If someone edits the statement, samples or judge settings, or your permission is removed, while a job runs, the job stops with a conflict or permission error instead of overwriting the changes.

- A job reads your configuration when it starts, and uses it throughout. Changes apply to jobs started (or retried) afterwards.
- At most 8 jobs run on the site at once, and one per problem. Each user has up to **Maximum concurrent AI jobs** running and at most 100 running or queued. Lowering your limit doesn't stop jobs already running.
- Generated programs are compiled and run by the local judge, which runs at most three AI pipelines at once and shares its judge slots with ordinary judging; see [Judge configuration](Judge-Configuration.md).
- **Import** runs: statement recognition, source, translation, tags, difficulty, solution, test data. **All** does the same without creating the problem; **metadata** runs source, translation, tags and difficulty only.
- **Order of work** (under **More options** on a problem, and on the import page): *Default* keeps that order, but first checks that the judges support the task's execution model (see [Execution models, plans and qualification](#execution-models-plans-and-qualification)). *Qualify first* makes and checks the test data before the source search, translation, tags, tutorial and difficulty, and finishes the tutorial around the checked programs. *Metadata only* runs the source search, translation, tags and difficulty, and writes no programs.
- **Generated test data** (under **More options** on a problem, and on the import page): chooses whether validated AI-generated test data is activated straight away or held for your review — **Follow the site setting** (uses the backend's `LLMOJ_AI_CANDIDATE_PREVIEW`, `0` by default), **Wait for my approval** (`candidatePreview: true`), or **Use it once it passes validation** (`candidatePreview: false`). See [Reviewing generated test data](#reviewing-generated-test-data).
- You can ask for 5 to 1000 test cases (20 by default). New jobs share the cases out by what each subtask needs to be covered (its minimum and maximum sizes and its targets), not by the ratio of subtask scores, so a score like 33.3 can't force hundreds of cases; the total may still be raised, up to 1000, when the required coverage needs it (`TEST_COUNT_COVERAGE_EXCEEDED` if it can't fit). Jobs started on earlier versions, before coverage-based allocation, keep the ratio method (`score_ratio`). A problem that has no test cases yet doesn't ask for a scoring or allocation approval; if the change would alter how many cases an existing partial-credit subtask has (Sum subtasks, where each case's share changes, or GroupMul), the job stops for your approval with the old and new counts (see [Job details](#job-details)). Import supports traditional, interactive and communication problems (communication mode `run-twice` or C++ `grader`, detected or chosen); create answer-only problems by hand.
- Import accepts statement files up to 10 MiB (Markdown or text, or PNG, JPEG, WebP or GIF images) and a ZIP attachment up to 64 MiB. ZIP attachment test case discovery uses the same deterministic pairing rules as problem ZIP import (`AMBIGUOUS_ZIP_PAIR` and invalid point-allocation errors are recorded on the job before running; see [Authoring a problem](Problem-Authoring.md#3-upload-the-test-data)).
- **Confirming an import before it starts.** Clicking **Import and run all** on `/ai/import` uploads any attachment, calls `POST /api/ai/importPreflight` with the start options — checking the same permissions, statement material, execution model, provider configuration and attachment token as starting an import — and opens **Confirm the import** before creating a job, holding a reservation or calling any paid model. The dialog shows the detected input source (`statement image`, `Markdown statement` or `text statement`, and whether a test-data attachment is included), expected test cases (`0` in *Metadata only*), web search mode (`off`, `optional` or `required`), an advisory estimate of logical model generations (`min`–`max`, for example `13–17` for a fresh monolingual Traditional built-in-checker problem with web search off and non-exact difficulty), and the ordered phases with each phase's effective model and **if needed** badge (`qualify` and `publish` call no model). Nothing starts or is billed until you click **Start the import**.

## Site limits

Site administrators can limit AI use in **Site management** (`/site-management`), under **AI**. Changes apply at once, to every account, and are recorded in the audit log.

| Setting | Default | Meaning |
| --- | --- | --- |
| **Pause AI** | off | While AI is paused, no AI request starts: no model calls, searches, model lists or connection tests. Requests already running finish. Queued and running jobs wait, and continue where they stopped when AI is resumed. |
| **Tokens per account in 24 hours** | 0 (no limit) | Input and output tokens the provider reports, over any 24 hours |
| **Model and search requests per account in 24 hours** | 0 (no limit) | Model generations and web searches, over any 24 hours |
| **Model and search requests per job** | 500 | Across all attempts of one job, including retries (0 for no limit) |
| **AI requests at the same time** | 16 | For the whole site (per backend process). Jobs wait for a free place; model lists and connection tests are refused when none is free. |

The limits count against the account whose configuration, and so whose provider key, a request uses. Model lists, progress checks of background responses and MCP handshakes aren't counted as requests, though they stop when AI is paused and wait for a free place like everything else. Connection tests do count: they make a real model request or search.

**How tokens are counted.** Before a model request is sent, it holds the most tokens it could use: its output limit plus a generous estimate of its input (about three English characters, or one Chinese character, per token, and 4096 per image). When the provider reports what the request used, the reported figure replaces the hold. If the provider reports nothing, the request is interrupted, or the provider answers with an error, the hold keeps counting at that maximum: an error answer alone doesn't prove the provider used nothing. Only a request LLMOJ refused itself before sending it (a private address that isn't approved, `PRIVATE_ENDPOINT_BLOCKED`) isn't counted. So a request is refused when what's already used plus what it might use would exceed the limit, and a single request whose output limit alone exceeds the limit is refused with a request to lower **Maximum output tokens**.

Under **Usage**, each user sees what they've used of the limits in the last 24 hours, including tokens still held.

When a limit stops a job, the job fails with a message saying which limit, and keeps its progress: retry it once the limit allows. Budgets aren't money: LLMOJ doesn't know providers' prices, and a provider may still charge for a request that was interrupted.

Pausing AI doesn't empty the queue: the [upgrader](Upgrade.md) still waits for queued AI jobs, so cancel them or let them finish before upgrading.

## Test data validation and coverage

For traditional problems, generated test data passes these checks before it's published:

1. **Plan.** The model analyses the limits, degenerate cases and complexity, and plans the coverage: correct algorithms, an exact checker for small inputs (the "oracle"), and one to four plausible wrong or too-slow programs to defeat, at least one of them wrong.
2. **Independent programs.** A small-input generator, the oracle and a second efficient solution are each written separately, from the statement, limits and plan only, without seeing the main generator or reference solution. The oracle prefers simple exhaustive methods; if no tiny inputs are legal, it uses an exact method that's feasible at the smallest legal size.
3. **Differential testing.** At least 64 legal small inputs (more if there are more than 64 subtasks), covering every subtask, are checked by an independent validator; the reference and second solution must then agree with the oracle on all of them.
4. **Cross-check.** Every final test case is checked with the second solution, using the real checker, so problems with several correct answers or floating-point output aren't compared literally.
5. **Challenges.** The planned wrong and slow programs are compiled and run, and each must fail on one of the exported final test cases.

Data is published only when all of these pass.

A challenge program must pass every official sample. A wrong program must pass at least one small input in each subtask it targets, and a slow one every small input it applies to. A wrong program is defeated by a wrong answer, runtime error, time limit or memory limit on a final test case; a slow program only by exceeding the real time or memory limit (a wrong answer or crash disqualifies the probe). Compile errors, checker failures and infrastructure errors never count as defeating a program.

The generator builds specific legal inputs for each target rather than relying on large random ones. For example, SPFA on a shortest-path problem is a "slow" target only if the limits allow a graph that really makes it time out; programs are never rejected by algorithm name, and valid alternative algorithms are accepted by the real checker.

**Room for counterexamples.** The first two cases of a subtask are its minimum and maximum, so a target needs a further case of its own in an applicable subtask. Once the quality plan is known, before any program is written, new jobs allocate by coverage (`coverage`, as described in [Permissions and jobs](#permissions-and-jobs)): each subtask gets its minimum and maximum case, plus one case per target assigned to it, and any remaining requested cases are shared out across the subtasks. Jobs started before coverage-based allocation keep `score_ratio`, which shares cases out in proportion to subtask points (at least the requested number) and then raises any subtask whose targets would otherwise have no case beyond the minimum and maximum. For example, with subtasks worth 98 and 2 points, 5 cases requested, and one target that applies only to subtask 2:

| Mode | Subtask 1 (98 points) | Subtask 2 (2 points) | Total |
| --- | ---: | ---: | ---: |
| `coverage` (new jobs) | 2 | 3 | 5 |
| `score_ratio` (jobs started before coverage allocation) | 49 | 3 | 52 |

Under `coverage`, the 5 requested cases are enough for both subtasks' minimum and maximum plus the target, so nothing is added (2 + 3 = 5); the total rises only when the required coverage exceeds the requested number. Under `score_ratio`, the point ratio gives 49 and 1, and subtask 2 is then raised to 3 instead of 1 for its target (52 in all). In either mode, a subtask's points don't change: its cases share them, so each case's share depends on how many cases its subtask has (under `score_ratio`, each case in a raised subtask is worth less than the others). The job says which subtasks received cases for targets and why (`CASE_CAPACITY_ADJUSTED`).

**Counterexamples found later.** If a target survives the first final tests, up to 16 further counterexamples are tried. Each one is checked like any final case (input validator, reference solution, second solution) and run against every applicable wrong or slow program, including those already defeated. It then replaces a case in the same subtask, never the minimum or maximum:

- a case that is no target's counterexample, if there is one;
- otherwise a case that is the counterexample of other targets, only if the new input defeats all of those targets too. Their counterexample moves to it, so no target loses its counterexample.

A counterexample that fits neither isn't placed, and the search goes on. The number of cases and subtask scores never change.

**Small counterexamples.** When a wrong program fails one of the small differential inputs but survives the final tests, that small input is tried first, before any new search. It's used only if it's legal for its subtask, the oracle, the reference solution and the second solution all agreed on it, and it defeats the program. It then replaces a case of its subtask by the same rules.

If a target still survives, generation fails and the data isn't published. The job says whether the search ran out of attempts or found no case it could replace.

**What the counts mean.** The job shows the differential counts and how many **distinct** inputs they were, the second solution's checks, each target's verdict, the test case that defeated it, and on how many of the final cases it was run. A target already defeated isn't run on later cases, so those outcomes stay unknown rather than counted. Repeated inputs are reported, not refused: a problem with few legal small inputs repeats them. The job warns when differential inputs or final cases repeat (`DIFFERENTIAL_INPUTS_REPEATED`, `FINAL_CASES_REPEATED`), since a repeat adds no coverage. Replaced cases say whether their counterexample came from the search or from differential testing, and which targets' counterexample moved to them.

`data.yaml` records:

- the plan (`qualityPlan`);
- the results (`qualityValidation`): distinct differential inputs (`fuzzDistinct`); which final cases each target was run on and which defeated it (`matrix`); the replacements and the search (`replacements`, `search`);
- the cases per subtask and any added for counterexamples (`allocation`);
- the number of distinct final inputs (`corpus.distinct`);
- the final case indices (`finalCaseIndices`);
- the SHA-256 hashes of the auxiliary programs (`verificationSources`).

`seed` is a scenario number, not a random seed: the exported input is the evidence. The auxiliary programs stay private to the job and aren't published with the data.

Interactive and communication problems keep their protocol simulation and checks but can't use this independent testing; they get a `TESTDATA_QUALITY_PROTOCOL_UNSUPPORTED` warning. However many tests pass, they can't prove that every wrong or slow program fails, or that the reference solution is correct. All this takes more model calls, money and time; see [AI environment](AI-Environment.md).

## Execution models, plans and qualification

These checks come before the expensive steps, so that a job that can't succeed stops early and spends as little as possible.

**Execution model.** Before writing a tutorial or programs, the job extracts the task's execution model from the statement: a batch program, an interactive program, a communication task run twice in turn, or a persistent session in which two isolated roles stay alive and call each other. It records the exact functions and headers, which side implements each one, what each role may know, and how the score is combined (per case, or across a subtask). Judges announce which models they support. A task they don't support, such as a persistent two-role session, stops as **Needs a capable judge** (`AI_TASK_NEEDS_CONFIGURATION`) with what it needs and what the judges offer; the statement stays a draft and no more model calls are made. Retry once a capable judge is installed. Older jobs' prose descriptions are shown as unverified rather than reinterpreted.

**Function interfaces.** For a task with a C++ grader, a generated or repaired program is held back until it compiles and links against the grader and headers. A program that adds its own `main()`, leaves out a callback or changes a signature is rejected (`AI_INTERFACE_MISMATCH`) and never becomes the job's program, and repairs are told to keep the interface, the process lifetime and what each role may know. Every generated program is compiled as soon as it's written; when one doesn't compile (`AI_ARTIFACT_COMPILE_FAILED`), the steps that depend on it don't run.

**Testing plan repair.** One definition of the plan's rules drives the check, the prompt and (when on) the JSON Schema, so the examples in the prompt follow the rules. Text is trimmed before lengths are checked, and identifiers are assigned by the server. When an answer breaks the rules, the job keeps it with the list of rejected fields and asks the model once to rewrite only those fields; the rest of the plan is kept as it was and the whole plan is checked again. That one field repair is a budget that survives restarts and retries. A plan whose problem is its content, such as an oracle that can't handle the input sizes, isn't repaired as formatting: the job stops for review, and **Start over with a new method and programs** makes a new plan. Targets are never deleted and constraints never relaxed to pass. A model chosen for **Plan field repair** in [Models by purpose](#configuration-fields) is used for the field repair.

**Uploaded samples.** The job keeps three groups apart: the statement's public examples, samples uploaded with the problem, and the final test data. **What the model may learn from uploaded samples** (on the start form) decides what of the uploaded samples is sent to the model: *Keep private* (the default) sends neither their contents nor descriptions; *Summaries only* sends server-computed facts such as sizes, or that the existing samples already catch a defect; *Failure previews allowed* also sends previews of a program's failure on them when repairing. Whole sample files are never uploaded to the model.

**Challenge candidates.** Each wrong or slow program the plan proposes to reject is compiled and checked on the samples as soon as it's written. If the samples already reject it, it's kept as a **baseline** target: it shows the existing data catches that defect, but it can't count as a new strengthening target (`AI_NOVEL_TARGET_REQUIRED` when the plan relies on it). Replace it with another reviewed defect; programs are never made to recognize samples. Compile errors and infrastructure failures never count as rejections.

**Early qualification and reuse.** Before the full run, the reference and alternative solutions are run on boundary cases of each subtask (smallest, largest and the plan's worst shapes). Every mismatch and time or memory limit failure the job has seen stays a regression check: a repair must pass all of them, plus the boundary cases, before the full run. Results of runs that succeeded are kept under the exact hashes of the programs, inputs, options, limits, runtime, checker and policy, and reused by later runs: changing one program reruns only its own results, a new checker reruns comparisons, and a new validator rechecks the inputs. Reused times are labelled *reused*; boundary checks and resource confirmations always run fresh. Reuse is local to each machine and bounded: a run moved to another judge, or one after the kept builds were pruned (a day after their last use) or when the disk is short, builds and generates again, and a generator's kept inputs are limited to 512 MiB. Timing out on the boundary cases is reported as such, with the limits and input size.

## Scoring and judging settings

Generating test data replaces a problem's test cases, not how they're judged.

- **Scoring.** If the problem has no test cases yet, the job doesn't ask for a scoring approval for an empty automatic group (though a newly matched file appearing before activation still invalidates the plan). If the problem's judging settings have subtasks of their own, the job keeps them: each subtask's points, how it's scored (the sum of its test cases, its lowest test case, which makes it all or nothing, or their product), the subtasks it depends on, and whether a submission that fails a sample gets no points. New jobs share the new test cases out by coverage (see above), within those subtasks; a job started on an earlier version shares them out by the points. The job stops right after planning, before writing any program, if the statement's subtasks don't match the problem's (another number, order or points), if a subtask has its own time or memory limit, or if test cases have their own points or limits (those belong to the cases being replaced). It then shows **The problem's settings** beside **Published if you approve**, and why. **Approve the new scoring and continue** publishes exactly that change, and the approval is recorded in the audit log; if the problem or the plan has changed since, the change is shown again. To keep the problem's scoring instead, change its subtasks in the judging settings and choose **Retry (subtasks changed)**. A problem without subtasks of its own gets the statement's, each the sum of its test cases.
- **Checkers, interactors and managers.** One the problem already has keeps its compile options (compiler, C++ standard, optimization, architecture) and its time and memory limits, and the job checks the data with exactly those. One the job writes is published with explicit limits, at least 5 seconds and 256 MiB (the problem's limits if they're higher): the ones it was checked with. A checker is never checked with more time or memory than it gets when judging submissions. Settings the job can't check with (limits over 60 seconds or 4,096 MiB) stop it before it starts.
- **Isolation.** Each program of a job (generators, reference solution, input validator, checker, oracle, second solution and challenges) runs seeing only its own compiled program, never another's: a challenge can't pass by running the reference solution.
- **In the job.** A finished job says whether it kept, set or replaced the scoring settings, and how its checker, interactor or manager was compiled and limited. `data.yaml` records the scoring decision with its SHA-256 digest (`scoring`), and each program's settings (`executionProfiles`).

AI test data programs run on judges of protocol version 9 (with quality policy 2 and receipt version 1); see [Distributed judging](Distributed-Judging.md#ai).

## Reviewing generated test data

Validated test data is staged as private server-owned objects (`ai_testdata_manifest` and `ai_manifest_file`, controlled by `LLMOJ_AI_TESTDATA_MANIFEST`, which is `1` by default) before anything on the problem changes:

- **Atomic installation and renamed files.** When AI test data is activated — either automatically or when you approve a candidate — the staged files, `judgeInfo`, `submittable: true` and judge-settings cache invalidation are installed together in one transaction (a 10-minute sweep retries cache invalidation if Redis was unreachable). Replacing earlier AI test data removes old AI-owned `TestData` files only while both their UUID and filename still match: if you rename an AI-generated file in **Files**, ownership transfers to you and later AI runs keep it. Setting `LLMOJ_AI_TESTDATA_MANIFEST=0` on the backend disables new AI test-data workflows (`AI_MANIFEST_DISABLED`), turns candidate review routes off, and pauses manifest sweeps while leaving already-installed problem data intact.
- **Site default and per-job choice.** The backend's `LLMOJ_AI_CANDIDATE_PREVIEW` sets the site default (`0` by default activates validated test data at once; `1` holds it for owner approval). Each job's **Generated test data** option (`candidatePreview` on `POST /api/ai/start`) offers three choices:
  - **Follow the site setting** (`candidatePreview` omitted);
  - **Wait for my approval** (`candidatePreview: true`);
  - **Use it once it passes validation** (`candidatePreview: false`).
- **Private shadow score comparisons.** When a job waits for your approval, its candidate data and settings stay private and don't alter the problem's live files, judge settings, official submission scores or statistics. By default (`candidateSubmissionIds` omitted on `ai/start`), up to **5** recent completed practice submissions (`contestId` absent, excluding Pending, Fake, Hacked and Canceled) whose full raw judging results you may view are shadow-judged at the lowest queue priority (`ai_candidate_score`). Passing `candidateSubmissionIds` (up to **10** unique IDs; `[]` runs no comparisons) can also select contest submissions whose full raw results you are currently permitted to view — checked at selection, dispatch and display, respecting live and active-virtual feedback secrecy and applying each submission's saved contest file I/O and all-or-nothing subtask rules.
- **Inspecting, approving and discarding (**Generated test data** on `/ai/jobs/ID`, `ai/candidate`, `ai/approveCandidate`, `ai/discardCandidate`).** On the job page, the **Generated test data** panel (`POST /api/ai/candidate` with `{jobId}`) shows the candidate's `state` (`pending` / **Waiting for your approval**, `approved` / **Approved and active**, `discarded` / **Discarded**, `stale` / **The problem changed, so this data set is out of date**, or `expired` / **Expired**), `digest`, `createdAt`, `expiresAt`, test-case counts (`added`, `removed`, `kept`), `referenceAgreement` (`agreed` / `total`), `rejectedPrograms` (`{name, verdict}`), `cost` (`metrics`), and allowlisted `scoreChanges` (`inspected`, `changed`, and `{submissionId, before, after}` rows). Click **Approve this data** (`POST /api/ai/approveCandidate` with `{jobId, digest}`) once shadow comparisons finish (`CANDIDATE_INCOMPLETE` while active): the server rechecks your permissions (`UseAi`, `GenerateTestdata`, problem modify and `EditProblemData`), provenance rules (`AI_PROVENANCE_POLICY`), storage quotas, problem baseline (`CANDIDATE_STALE` if the statement, settings or files changed or the job was cancelled) and `digest` (`CANDIDATE_DIGEST_MISMATCH`), then installs the candidate atomically (audited as `ai.candidate.approve`; repeating a completed approval returns the same installed result). Click **Discard** (`POST /api/ai/discardCandidate` with `{jobId}`) to discard the candidate and delete its staged objects (audited as `ai.candidate.discard`).
- **Retention and expiry.** Unfinished staging (`staging` or `sealed`) expires after **1 day**; a `pending` candidate waiting for approval expires after **7 days** (`CANDIDATE_EXPIRED` — retrying the job clears the expired manifest and generates fresh data); terminal receipts (`approved`, `discarded`, `stale`, `expired`) stay **30 days** (currently installed manifests extend retention so later replacements still know which file UUIDs AI owns). A cleanup sweep runs every **10 minutes**.

## Uploads, cancelling and failures

- A job is created only after its files have uploaded successfully. **Cancel upload** stops a preparation or upload, and leaving the page cancels them. Once the server has accepted a job, closing the page doesn't stop it: cancel it in **My AI jobs**. If starting a job timed out, look at **My AI jobs** before importing again.
- Cancelling can't undo what the provider has already charged or what the job has already published.
- Cancelling also asks the model provider to cancel a background response that's still running, where the provider supports it (OpenAI's background responses do). The job details show the two apart: *cancel requested locally* for this site, and for each model generation whether the provider confirmed it, wasn't asked because the answer had already finished, can't cancel, or the request failed. You can cancel a failed job too, because its background response may still be running; cancelling an already cancelled job again retries the provider cancellation. When a backend restarts and another one takes over a job, the job recovers its running generation under the same identity instead of cancelling or repeating it.
- Cancelling a job that's generating test data stops the program it's running at once (a compiler, a solution, or an interactive problem's solution and interactor together), on this server or on a judge machine, and none of its programs starts afterwards, even one that was waiting for its turn. A cancelled run isn't a failure: none of it is kept as failure evidence, and none of it is published.
- When a program fails while generating test data, the job repairs the one program it wrote that's at fault, runs the same programs again, or stops for your decision: see [When generation fails](#when-generation-fails). Uploaded checkers, interactors, managers and graders are never rewritten, and keep their own compile options and limits.
- Solutions are checked for claims about sources and scoring before they're published; this doesn't replace reviewing their algorithms yourself.
- If a browser can't read a file (for example Firefox installed as a Snap reading files owned by root), copy the file into a folder your desktop user owns. Don't turn off the browser's sandbox.

## When a job is interrupted

If the server restarts while a job generates test data (an upgrade, a crash), the job resumes where it stopped and doesn't start its test data over:

- If its programs were running on a judge machine, the job waits for that same run again. If the judge restarted too, it runs it again with the programs it had already compiled and the inputs it had already generated: the cases made before the restart are kept byte for byte, although generators draw fresh randomness. Their checks are run again.
- If the site's own judge runs them, the run stops with the restart; when the job resumes, it runs again with the compiled programs and inputs the judge kept.
- If the run had finished, its result is taken as it is, not made again, even if the job stopped while publishing it.

A job that fails after its run finished (for example because the problem changed meanwhile) keeps that result for 24 hours: retrying with exactly the same programs and settings publishes it instead of generating new data. Any change to a program, the cases or the settings makes a new run, which never takes the old one's result. It takes the compiled programs that didn't change and, while the generator is the same, the inputs it generated: a repaired reference solution is checked on the inputs the old one failed on.

A finished job says where its data was made: on this server or on a judge machine, whether the job collected a finished result again after it stopped, and how many compiled programs and inputs were reused. `data.yaml` records this (`generation.execution`) with the SHA-256 and size of every case (`generation.corpus`), and the published files are exactly those cases.

What a judge keeps for this (each job's compiled programs and each generator's inputs, in its data store under `ai-builds` and `ai-corpus`) is deleted when the job finishes, or a day after it was last used. Within one run attempt, the worker also prepares and verifies a single immutable snapshot of the job's sample inputs (`HYHOJ_AI_SAMPLE_INPUTS_DIR` locally or the judge's verified sample cache remotely) and reuses it across candidate qualifications and the final generation run instead of re-fetching or recreating the samples on every step; active reader leases protect the files while running, and inactive snapshots are swept after 1 day (every 10 minutes). While programs run, intermediate replaceable counter updates are coalesced (at most one active write plus the latest counter for up to 32 phases), while phase changes and terminal completion or failure flush immediately so a finished run isn't held behind intermediate progress writes. On a `web` site (or with `LLMOJ_AI_EXECUTION=judges`), setting `LLMOJ_AI_REMOTE_PROMOTION=1` on the backend (`0` by default; see [AI environment](AI-Environment.md#test-data-publication-switches)) promotes eligible remote-judge-generated case files directly from their temporary upload targets into reserved private manifest objects via verified server-side copies instead of downloading and re-uploading every case file.

## When generation fails

**When the testing plan is rejected.** Before any program is written, the job asks the model for a differential and adversarial testing plan: correct methods, an oracle for small inputs and the wrong or slow solutions to catch. An answer that is complete JSON can still break the plan's rules, for example a reason over 2,000 characters, a subtask written as `"1"` instead of `1`, or a kind that isn't exactly `wrong` or `slow` (target IDs are assigned by the server, so the model's own IDs never matter). The job keeps the rejected plan privately, lists each field with the rule it broke (its path, the limit and the actual size, never the text), and asks the model once to rewrite only those fields, as described in [Testing plan repair](#execution-models-plans-and-qualification). If the repaired plan still breaks the rules, or that one repair was already used, the job stops with **The testing plan has N invalid fields**. No program has run. **Retry** checks the same plan again; **Start over with a new method and programs** asks for a new one. A provider that cut the answer short (*output truncated*) or an answer that isn't JSON at all are reported as such, not as an invalid plan.

When a program of a test data job fails, the job decides what to do from what failed (see [Failure details](#failure-details)) instead of writing every program again:

- **The infrastructure failed** (the connection to a judge machine, storage or the sandbox, not the programs): the job runs the same programs again, without asking the model, up to 2 times. A correct solution (the reference solution or the second solution) that went over its time or memory limit is first run again on the kept input; if it doesn't fail again, the job runs everything again instead of rewriting it.
- **One program the job wrote is at fault**: the job asks the model to repair that program, sending it the failure, the evidence and the program's source. Every other program stays as it is, and so do the plan, the cases, the limits and the checks. For example, a second solution that doesn't compile is repaired without touching the generator, the oracle, the input validator, the reference solution or the checker. Which program is at fault:
  - a compilation error: the program that didn't compile;
  - the input validator rejects a statement sample: the validator (samples are legal);
  - the input validator rejects a generated input: the generator that made it (the validator is never loosened to accept it);
  - a differential input larger than the oracle's input limit (1 MiB, or less if the plan sets a smaller domain): the small-case generator, `small-make.cpp`. The differential test compares the solutions with an exact brute force on **small** cases only (full-size data is `make.cpp`'s, and the oracle never sees it), so such an input is an invalid test, not evidence that a solution is wrong or slow. Nothing is judged on it, and the oracle isn't rewritten for it. If the oracle runs out of its time or memory on a small input, that alone doesn't show which program is at fault: the job stops and you choose between the generator and the oracle (see below);
  - a program crashes, goes over a limit or writes too much: that program;
  - the reference solution's output differs from an official sample's, compared by a built-in checker: the reference solution;
  - a checker crashes or accepts malformed output: the checker;
  - a challenge program isn't a valid one: that challenge, for the same target;
  - a wrong or slow program wasn't rejected: the generator, given the target to build an input for.
- **The repair is tested first** against the kept failure: the program is compiled again, or run again on the kept input. If it still fails the same way, the job stops there. Otherwise all the programs run again.
- **The job stops for your decision** when nothing trusted says which program is wrong, or when the program isn't the job's to change:
  - the reference solution disagrees with the oracle, or the second solution with the reference solution (all AI-written: none is trusted over the other), or a sample's output with a checker the job wrote: choose the program to repair;
  - the problem's own checker, interactor or manager failed: fix it in the problem's judging settings, then retry (the job never changes them);
  - the reference solution is a tutorial's code: you may have it repaired, and it becomes a separate program; the tutorial stays as it is;
  - no test case could be replaced with a counterexample, the execution budget ran out, or nothing says which program failed;
  - a repair didn't change the failure, the model proposed the same program or one that isn't valid, or the job used its repairs.
- **Limits.** A job makes at most 3 repairs by itself and 8 in all. Restarts and retries don't reset these counts. Each repair is one model request, counted in your budgets like any other.

On its [details page](#job-details), a job that stopped says why, with **Repair** for each program involved, and **Write all programs again**, which writes every program again from the same plan (what retrying did before). **Run the same programs again** retries with the programs as they are, for example after the infrastructure recovered. **Repairs** lists each repair: the program, the failure it repaired, whether the job made it or you chose it, whether it passed the kept failure, and how the next run ended; a replay that tested a repair says so under **Failure details**. A finished job says how many repairs its data was made after, and `data.yaml` records the SHA-256 of every program the data was made and checked with, and the repairs (`generation.revision`). Repairs are recorded in the audit log (`ai.job.repair`).

The model is never sent the problem's own sample files whole. What it learns of them follows **What the model may learn from uploaded samples** (see [Uploaded samples](#execution-models-plans-and-qualification)): by default nothing; with *Failure previews allowed*, a repair request may include a short preview of a program's failure on one. Configured keys are removed from everything it's sent.

**When the runner's result is rejected (`INVALID_SANDBOX_RESPONSE`).** If a job fails at `testdata.candidate-preflight` with `INVALID_SANDBOX_RESPONSE: The runner didn't report how it made its result` (shown on the job page as **"The sandbox response or test-data validation is incomplete."**), the runner returned a result without saying how it was made. That is usually an outdated judge runner rather than a problem with the job's programs: ask a site administrator to update the runners and then use the job's ordinary **Retry** (**Retry failed step**). See the [Runbook](Runbook.md#ai).

## Failure details

When a run of an AI job's programs fails, the job keeps what failed and the exact data involved, before the run's working files are deleted. **Failure details** on the job's [details page](#job-details) (reached from **My AI jobs** or a problem's **AI** panel) lists them, latest first:

- **What failed**: a compilation error, a rejected input, outputs that differ, a runtime error, a time or memory limit, too much output, a checker that failed or accepted malformed output, an invalid challenge program, a wrong or slow program that wasn't rejected, the execution budget, or a failure of the judging infrastructure rather than the programs. **Ended the latest run** marks the one that failed the job's latest run.
- **Which program and which case**: for example std.cpp on *differential case 7, subtask 2*, or the alternative solution on a final test case. A case index isn't a random seed: generators draw fresh randomness each time, so only the kept input reproduces a failure.
- **How it ran**: the verdict, exit code, time and memory against their limits.
- **What it was compared with**: an official sample's output, the brute-force oracle's output (also AI-written, so a disagreement isn't proof that the reference solution is wrong), or the reference solution's output. For the built-in comparisons, where the outputs first differ.
- **The evidence**: the input, the program's output, the output it was compared with and the diagnostics (compiler messages, the checker's or the program's error output), each with its size and whether it's a public sample, hidden test data or the author's own. A preview shows the start (diagnostics without the compiler's terminal colours); **Show more** reads 64 KiB at a time, and **Download** gets the whole file, byte for byte, through a link valid for 2 minutes (downloads are recorded in the audit log).
- **A challenge that wasn't rejected** shows whether the extra search for counterexamples ran out of attempts or couldn't run because no test case could be replaced. A small input it failed during differential testing is shown as a related small counterexample: it isn't exported test data, so it doesn't count as rejecting the program.
- **A tutorial's solution** that failed its sample check is kept too, marked as such; the job went on with a model-written reference solution.

**Replay** runs a failure's check again with the exact data that was kept: the reference solution against the oracle (or the official sample's output) on the kept input, the input validator on the kept input, a generator with the same subtask and case index, a program on the kept input, or the checker on the kept files. It runs 3 times (a compilation once), where the job's programs run, with the job's programs as they are now and the problem's current settings. Each replay shows:

- **Reproduced** (every run failed the same way), **Not reproduced** (no run failed), **Unstable** (the runs didn't all end the same way) or **Failed another way**, and each run's outcome.
- Whether it ran the programs that failed or the job's programs as they are now (a retry may have rewritten them: a replay then says whether they still fail on that input), and whether the problem's judging settings changed since.

A failure that isn't about one input (a wrong or slow program that wasn't rejected, the execution budget, the judging infrastructure) or a tutorial's code can't be replayed, nor one whose evidence expired or wasn't kept whole; for interactive and communication problems, only compilations and input validation are. Replays, retries, case-count approvals and tutorial corrections coordinate through durable SQL reservations (`ai_job_action`, with a 30-minute lease using database time): at most one replay runs at a time per job and per account (`AI_REPLAY_BUSY`), none while the job is queued or running, and retrying, approving scoring or correcting a tutorial while another action holds the job — or after the job's status, revision or problem changed — returns `AI_JOB_BUSY` (reload the job first). Reservations left behind for more than 30 minutes expire on the next admission: an abandoned replay shows **Interrupted** (`REPLAY_INTERRUPTED`), and a late worker verifies its unexpired reservation under the job lock so it can't overwrite a newer replay. Replays are recorded in the audit log, and a failure keeps its 5 latest.

Only the job's owner sees these, and only while they could still run the job: the AI and test data permissions, and permission to modify the problem. The evidence is kept for **14 days**; the summary stays 90 days without the data. Each kept artifact is at most 16 MiB (only the start of a larger one is kept, and it says so) and 64 MiB per failed run; a job keeps at most 256 MiB and 64 failures, and the whole site 2 GiB. When evidence couldn't be kept (the limits, a storage failure, or a judge machine older than protocol version 6), the failure says so instead of showing data.

The evidence is stored with the site's files, as temporary objects under `temporary/ai-evidence/` that the backend deletes when they expire, and the failures in the `ai_observation` table. On a `web` site, the judge machine uploads the evidence of a failed run before it reports the failure; a failure reported while the backend was restarting is the outcome the job takes when it runs again (the run isn't made again), or the cleanup every 10 minutes records it.

## My AI jobs

**My AI jobs** (on the import page, and the three latest on each problem) is a compact list of the signed-in account's own jobs (even for site administrators). Jobs that need you (`attention`) and the full `history` are fetched apart with independent value cursors (`(createdAt, id)` at 6-digit UTC microsecond precision, scoped to owner, section and optional problem filter, up to 100 rows per page and 50 by default), so a long history can't hide jobs needing attention and **Show older jobs** pages past 100 rows through the entire list without skipping or repeating rows when jobs change status or a cursor row is deleted. Each row shows the problem, the state, the current stage with how long it has run, why it needs you, and one action (cancel, retry, or open the details). When jobs need you, the top of the list says how many, and **Show only these** lists just them (when the last attention item finishes, the view returns cleanly to the full list). Polling asks the server for changes once every two seconds (less often in a background tab), with one request at a time: it refreshes the head without discarding older loaded pages, merges rows by job ID, never lets an older answer replace a newer one, resets cursors when the account or problem filter changes, and restarts from the head if `INVALID_JOB_CURSOR` is returned.

## Job details

Each job has its own page, **/ai/jobs/ID**. It starts with what stops the job, in its own terms: for example *Unsupported persistent two-role session* with the capabilities needed and available, *N testing plan fields need repair* with the fields and the repair left, *Proposed challenge already rejected by an uploaded validation sample*, *Alternative solution timed out* with its limits and input size, or the provenance rule. Then:

- **Options**: the retries the job offers, with what a retry reuses and what it checks again, and an approval for a change of case counts (**Approve and continue** requeues it; permissions and the problem are checked again before publishing). Clicking any retry button first calls `POST /api/ai/retryPreview` — an owner-authorized advisory read that runs the same eligibility and lock checks as `ai/retry` without creating an `ai_job_action` reservation or modifying the job — and opens a **Retry** dialog listing estimated **New model generations** (`min`–`max`; `0` for **Run the same programs again**, which reuses existing sources), **These steps run again** (with each step's reason, such as the requested step, a missing artifact, unverified dependencies, runtime or input checks, witness revalidation, unfinished publication, a pending plan or provider recovery), and **Reused as they are**. When `LLMOJ_AI_DEPENDENCY_RECEIPTS=1` is enabled on the backend ([AI environment](AI-Environment.md#workflow-switches)), a targeted reference-solution (`std`) retry can reuse compatible, verifiable independent quality programs while still running the active judging and publication checks; when `LLMOJ_AI_SHARED_QUALIFICATION=1` is enabled, Traditional built-in-checker jobs on compatible runners qualify wrong and slow candidates together in one shared preflight operation while keeping independent solvers, private final cases and twice-confirmed time/memory witnesses. Confirming a retry, case-count approval or tutorial correction uses the same durable SQL reservation as replays, returning `AI_JOB_BUSY` if a replay or another mutation holds the job or if its status, revision or problem changed since the page loaded.
- **Counts**: test cases requested, planned, generated, qualified and activated; model generations apart from the polls that fetch background answers; failed provider requests, rejected plans, invalid candidates and failed qualifications, each counted apart. Reported tokens are shown as reported: usage a provider didn't report is unknown, not zero.
- **Cancellation**: see [Uploads, cancelling and failures](#uploads-cancelling-and-failures).
- **Timeline**: every attempt at every step, with the model and search requests made in it (model, purpose, requests, polls, failures, and what it reused or checked again). A request recovered after a restart is marked as a recovery, not a new generation. Times are wall-clock, including waiting for the model.
- **Usage**: a collapsible per-role usage table (`metrics` on `POST /api/ai/jobDetail`, absent on older jobs) listing each **Role** (`role · purpose`), **Model**, **Generations / resumed / retried**, **Searches / polls**, and **Tokens (input / cached / output)** using `reportedTokens` (`?` marks an unreported token component, and `not reported` means the provider reported none; prompt byte estimates are never shown as token billing). For jobs with timing records, this table sits inside **View operation details** under **Timing and usage**; older jobs without those records show it directly. Below the table, phase summaries report queue wait (`queueWaitMs`), model elapsed time (`providerMs`, summed across requests including recovery and backoff, so parallel roles can overlap), first usable draft (`firstDraftMs`), settings activation (`activationMs`), compilations (`fresh` / `reused`), data generation runs (`seedRuns`: `fresh` / `reused`), backend-measured `objectBytes`, and `unmeasuredRuns` from older judges (`priceTableVersion` mirrors the single configured `LLMOJ_AI_PRICE_TABLE` date when available, or `null`). On interrupted leases, the legacy `compilations` and `seedRuns` pairs withhold partial counts (`null`) while complete physical telemetry can restore compilation totals on owner detail. Compare jobs by `reportedTokens`, unknown markers and physical compilation/run counts. An administrator without access to the problem's content (after recent two-factor verification) sees a dedicated **AI job usage** view displaying *"You don't have access to this job's content, so only its usage is shown."* with only the collapsible **Usage** table (or *"No usage was recorded."*), and no summary, measurements, prompts or failure evidence. **Diagnostic bundle** includes redacted `metrics` for named AI jobs (`metricsOmitted: true` if trimmed for size).
- **Timing and usage**: on jobs that have trace or accounting records (`measurements` on `POST /api/ai/jobDetail`), the job page summarizes where time and cost went. **Unknown** means a value was not measured, omitted or contradicted—never zero. When records are still arriving or missing, a note says *Work is in progress. Some measurements have yet to arrive.* or *Some records are missing. The figures may be incomplete.*
  - **Running time**: the sum of backend claim durations (`wallMs`), split into **measured operations** (`criticalPathMs`, each claim's dependency path walked backward from its end so nested time is counted once) and time **elsewhere** (`unattributedMs`, residual gaps at claim level). **Slowest operation** names the longest single contribution on that path.
  - **Total service time**: the sum of measured top-level operations (`serviceMs`). Operations that overlap are each counted, so this can exceed **Running time**.
  - **Time awaiting review**: shown when a job passed through **Awaiting review** to **Dataset activated**. **Pending cache invalidations** appears when judge-settings cache invalidations are still queued.
  - **Tokens**: reported totals across retained requests, counting each durable response identity once: input (split into uncached, cache reads and cache writes when known) and output (including reasoning tokens, which are shown as a breakdown and never added again). For Chat and Responses transports, input already includes cached tokens; for Anthropic Messages, ordinary input, cache reads and cache writes are summed. An inconsistent `total_tokens`, decreasing cumulative usage reports (settled at their high-water marks for inspection with incomplete coverage), or a missing traced billable search call or generation (MCP setup calls excluded) leaves totals or cost **Unknown**.
  - **Cost** and **Usage reports**: estimated cost using `LLMOJ_AI_PRICE_TABLE` (with its date shown as *price table of YYYY-MM-DD*); otherwise *Missing usage or prices prevent a total.* **Usage reports** shows how many calls reported their full usage, and notes *(older records left out)* when more than 1,000 ledger rows exist.
  - **Milestones**: first observed timestamps (with time since job creation) for **Private draft created**, **First solution compiled**, **Samples passed**, **Independent verification passed**, **Dataset sealed**, **Awaiting review**, **Dataset activated**, **Cancellation requested**, **Local work stopped**, **Run resumed** and **Retry completed**. While test data is running, unreached steps show **Pending**. A historical **Dataset activated** entry is not proof that the dataset is still installed; check candidate state for current actions.
  - **View operation details**: closed by default so normal polls stay compact. Opening it requests the expanded lists (`includeSpans: true` on `POST /api/ai/jobDetail`, showing *Loading the recorded operations…* until they arrive) and displays breakdowns for **Model and search**, **Judging** (including CPU time, peak memory, per-lease remote queue wait measured from each lease's enqueue or requeue time to dispatch, and physical judge reports including displaced leases; a report that never arrives makes affected physical work **Unknown** and the trace incomplete, while a valid report that arrives late restores completeness and adds its work without replacing accepted results) and **Storage and database** (including total checkpoint size from bound `UPDATE` parameters and SQL statement count), plus **Operations that decided the running time (critical path)** (up to 256 items), **Judge operations** (up to 128), **View attempt IDs and timings** (up to 256 spans), and the older collapsible **Usage** table. A note states how many days records are kept (`LLMOJ_AI_TRACE_RETENTION`, default 7), that totals cover retained records, and that the provider's bill is what counts.
- **Execution model, candidates, kept failures and samples**, the source status and failed searches, difficulty evidence (`official` for an exact known Codeforces ID without calling a model, `rating_only` when the model returned a rating alone without invented rationale, or `calibrated` with its rating range, confidence, rationale, solution outline and comparison anchors; malformed partial evidence stops with `INVALID_AI_DIFFICULTY`, and an unverified source stays unverified), and the job's results, evidence, repairs and failure details as before.
- **Technical details**: problem type and mode, where it ran, limits, each program's compiler and limits, the program revision, the final data's size, failed provider requests (HTTP status, safe code, request ID; never the provider's message or your prompt), and how long saving the data took.

## Job evidence and cost

The details page has an **Evidence and cost** line for test data jobs:

- **Model generations**: how many answers the job asked a model for, what each was for (plans, programs, repairs, tutorial, translation, source search…), and how many requests failed. What a request is for is recorded when it's sent, so a request made just before a job failed is still counted under its purpose (jobs from versions that didn't record purposes count those as *other*).
  - **Polling requests** are counted apart: with [connection recovery](#connection-recovery), one generation can be checked on many times while the provider works on it, and each check is a request but not a new generation, nor billed as one.
  - **Rejected testing plans**: answers that arrived complete but broke the plan's rules (see [When generation fails](#when-generation-fails)). The provider request succeeded; the plan wasn't accepted.
  - **Tokens** the provider reported, with the cached input and reasoning output tokens when it reports them, the searches, and the generations whose usage no response reported. A background generation's usage arrives with the poll that completes it, so it isn't counted as unreported once that poll reports it, and a response recovered twice is counted once. These are counts, not prices: LLMOJ doesn't know what a provider charges.
- **Runs of the programs:** how many, and how long they took in all. **Show runs** lists each one: how it ended (all programs passed, or the failure), whether it was the run after a repair, or a replay that tested a repair, how long it took, where it ran, and how many compiled programs and inputs it reused. A job keeps its 20 latest runs.

Under **Repairs**, **Show change** shows what a repair changed in its program, as a diff: removed lines, then added lines, with 3 lines around them. A change of more than 64 KiB shows its start only.


## Deployment identity and diagnostics

Site administrators see **Deployment identity** at the bottom of the AI configuration page: fingerprints of the backend's loaded program files and of the deployed frontend files (not necessarily what a given browser loaded) — each with its verified build source beside its digest (`source <commit>` or `source tree <treeSha256>` **(verified)**, **differs from its release manifest**, or **source unknown**) — the AI execution protocol (9), quality policy (2) and receipt (1) versions, the database migration the upgrader recorded, and for each judge its build (with its verified source marked **(this server's release)** when its judge program digest matches this server's verified release, otherwise **source unknown**), protocol and whether it can take new AI jobs. None of it is read from a git checkout, and a digest is never presented as a commit: source attribution comes only from the build-time `deploy/release-manifest.json`, and `/api/health/identity` also publishes `backend.releaseBindingSha256` (captured at backend startup, `null` when unverified) so `deploy/active-revision.mjs` can confirm the running backend matches the verified release on disk (see [Upgrading](Upgrade.md#release-manifest)). A judge that can't run the new AI jobs is never given one; ordinary judging isn't affected. `deploy/doctor.sh` prints the same build digests from `/api/health/identity`.

On a job's details page, administrators can **Export diagnostics**: a JSON file (export version 2, `exportVersion: 2`) of at most 2 MiB with the deployment identity and build provenance, the job's stages (each timeline entry's backend build is attributed from the backend's history of the last 20 verified builds; older digest-only entries and entries that have aged out stay `unknown`, while a recorded mismatch stays `mismatch`), requests (status and safe codes only; `requests.items` can also carry numeric accounting snapshots), bounded timing measurements (`detail.measurements` always requests the expanded bounded lists regardless of the compact `jobDetail` default), plan issues, repairs and IO times. A `sections` object reports per-section `retentionDays` (`null` if unspecified), `omitted`, `truncated`, `missing` and `retentionMayHaveRemovedRows`. Even with proposal opt-in, free-form text, model names, hosts, evidence and arbitrary fields are dropped. It never contains keys, sessions, program or diff text, hidden test data, the model's reasoning or provider response handles. It's private evidence for troubleshooting: review it before sharing it anywhere.

## Where AI runs and where keys are kept

Model and search requests are made by the backend. Compiling and running generated programs uses the judge on the **same server** through a local socket (the `all` role), or, on a `web` site, a remote judge through the judge queue, with the same result. See [Distributed judging](Distributed-Judging.md#ai).

AI configurations are stored in the `ai_configuration` table, each encrypted with AES-256-GCM using the site's master key, `data/ai/master.key` by default (directory mode `0700`, key `0600`, both owned by the backend's user). If saved configurations exist but the key is missing, the backend refuses to start rather than create a new one. **Back up the database and the master key together**: no other key can decrypt them. See [AI environment](AI-Environment.md).

Usage records keep each request's provider, model, timing, reported usage and optional numeric `accounting` snapshot in `ai_usage`, never keys, prompts, source code, replies or SQL text. Timing traces are stored separately in `ai_job_event` for `LLMOJ_AI_TRACE_RETENTION` days (default `7`; see [AI environment](AI-Environment.md#timing-traces-and-price-table)). **Usage** shows 1 to 366 days (30 by default); usage a provider didn't report isn't estimated there, and failed and retried requests count as calls.

## Solutions and Self Eval

AI-written solutions appear in the problem's **Solutions** tab and in their author's **My discussions**; see [Solutions](Solutions.md). Tutorial generation and tutorial correction both read the problem's effective active judging inputs (each subtask's worked-out points, `Sum`, `GroupMin` or `GroupMul`, one-based dependencies and test case counts; pending or unapplied replacements remain marked uncertain) and check both language versions against those scoring facts before publishing.

With the default order of work, a job publishes its tutorial before its test data; with *Qualify first*, it makes and checks the test data first and finishes the tutorial around the checked programs. While making the test data it runs the tutorial's C++ code on the official samples as the reference solution; code that fails is set aside for a separate, model-written reference solution, which a repair may replace again. The job card says, for each tutorial (题解-AI and Tutorial-AI), what its code is now:

- **its code hasn't been checked** (or **it shows no C++ program the job could run**);
- **its code passed the N official samples; no test data is published yet**;
- **its code failed an official sample check (…)**, with the sample and the message, and the failure under **Failure details**;
- **its code is the reference solution the published test data was made and checked with**;
- **the published test data was made with another reference solution; its code wasn't checked as the reference**.

The tutorial's page shows its readers a short note with the same status, such as **This AI-written tutorial's code failed an official sample check, so it isn't the problem's reference solution.** A note says what the code passed, never that the explanation or proof is verified.

When a tutorial's code was rejected or set aside and the job completed with published test data, **Use the reference solution's code in the tutorials** rewrites both tutorials around the reference solution: the job puts exactly that program in each, rewrites the explanation where it describes another algorithm, and updates the same discussions (same links, titles and visibility). Nothing else of the job runs again, and a rewrite that doesn't show exactly the reference solution changes nothing. A problem judged with named files can't take this correction while its reference solution reads standard input and output.

Publishing official data for a traditional problem also saves the make.cpp, std.cpp and input validator that produced it, for later NOI / OI contests with [Self Eval](Self-Evaluation.md). In **Configure Self Eval**, **AI: generate official data and Self Eval programs** runs the test data action and uses the manager's own AI configuration and permissions. Self Eval runs that generator and validator with the time and memory limits the job checked them with.

## Sources

[ai.dto.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai.dto.ts), [ai.types.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai.types.ts), [ai-provider.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-provider.ts), [ai-admission.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-admission.service.ts), [ai-responses.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-responses.ts), [ai.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai.service.ts), [ai-workflow.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-workflow.service.ts), [ai-job-coordinator.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-job-coordinator.service.ts), [ai-artifact-publisher.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-artifact-publisher.service.ts), [ai-crypto.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-crypto.ts), [ai-testdata-quality.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-testdata-quality.ts), [aiQuality.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/aiQuality.ts), [aiRunner.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/aiRunner.ts), [aiEvidence.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/aiEvidence.ts), [ai-evidence.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-evidence.service.ts), [ai-observation.ts](https://github.com/houyhlouis/LLMOJ/blob/main/packages/judge-protocol/src/ai-observation.ts), [ai-session.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-session.ts), [ai-tutorial-binding.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-tutorial-binding.ts), [cancelScope.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/cancelScope.ts).

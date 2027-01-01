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

### Compatibility check and advanced settings

The basic form above is enough to start using AI: **Ready to use. Compatibility checks are optional.** You never need to run a check or open **Advanced** before your first job, and LLMOJ never starts paid compatibility requests automatically.

**Compatibility check (`Check compatibility`).** Save any changes to your provider, key, model or reasoning first (**Save your changes before checking this model.**). Clicking **Check compatibility** opens **Review compatibility check** before sending anything:

- It names **Charged account · {owner}** and **Send to {endpoint} · {model}**.
- It sends short test prompts, a simulated tool definition and a one-pixel image—never your problems, files or search queries. When continuation is allowed, it also sends a simulated tool result back with the previous reply; when background generation is enabled, the provider may temporarily store a test response to test retrieval and cancellation. Only capability results and usage are saved, not reply text.
- Allowance: up to **14 generations** in **60 seconds**, **24,576** estimated input tokens and **1,792** output tokens (at most 128 output tokens per reply; if your numeric reasoning budget is 128 or more, reasoning and native tool checks are skipped).
- It shows the estimated cost at the full allowance using the site's dated price table, or **Cost unknown. A price is missing. The provider may charge for this check.** Only clicking **Run check · may incur charges** starts the check (the preview expires after 5 minutes and is consumed once claimed). An HTTP 429 stops the remaining checks.
- Results stay valid for **7 days** (**{passed} capabilities verified · Checked {time} · Expires {expiry}**). Each capability shows **Verified**, **Not verified**, **Not tested** or **Disabled by retention settings**. Results become stale (**The settings, model or adapter changed. Check again to verify capabilities.**) whenever the endpoint, API format, key, model, reasoning, adapter revision (`4`), or a provider-reported model/fingerprint changes. These small tests don't prove maximum context length, output size or cache hit rate.

If a check reply is lost, the page shows **Check status unknown. Refresh before starting another paid check.** Click **Refresh** before requesting a new preview.

**Advanced** (closed by default; saved together with **Save advanced settings**, or cleared with **Use site defaults**; saving the basic form preserves your retention, fallback and task-limit settings):

- **Models by role:** pick another model (and optional reasoning setting) from the **same provider** for any role (**Solution**, **Independent verification**, **Data generator**, **Input validator**, **Answer checker**, **Tutorial**, **Extraction**, **Metadata**, **Difficulty rating**, **Repair**). Leaving a role empty uses the **Default model**. If you switch to a different API format or endpoint (or an older override becomes invalid), those role overrides reset to the default model and the page shows **{roles} now use the default model. Your limits and retention settings are unchanged.** with a **View models by role** button. Your limits and retention settings stay as you set them.
- **Provider retention:** you can choose a stricter setting than the site allows (the provider's own data policy still applies):
  - **No stored replies or private continuation** (`none`): every request stands alone; tool calls that need continuation run one action at a time instead.
  - **Allow short-lived continuation** (`continuation`): required response items are encrypted locally for up to 10 minutes and returned only to the same provider account.
  - **Also allow background generation** (`background`): the provider may temporarily retain a response for recovery, and explicit cache controls are allowed. (`responses` always sends `store=false`.)
- **When a capability is unverified:** **Use one validated action at a time when possible** (default) or **Stop before spending**. Jobs with mandatory requirements stop regardless if those capabilities are unavailable.
- **Limits by task:** set optional lower limits for each task class (`Solution`, `Official data`, `Complete authoring`, `Verify`, `Repair`, `Extraction`, `Metadata`, `Difficulty rating`, `Tutorial`). Leave a field empty to inherit the site limit; enter `0` to disallow it. The lowest of site, personal and job limits applies, and all sessions of a job share its limits (including pending charges). Editable fields are **Target turns**, **Maximum turns**, **Tool calls**, **Sessions per job**, **Elapsed time (seconds)**, **Total tokens**, **Output tokens per turn**, **Numeric reasoning budget per turn** and **Spending limit**.
- **Why a spending limit needs prices:** a spending limit can only be set and enforced when the site has a complete price table in the matching currency (**No complete price table. Ask the administrator before setting a spending limit.**). Token and turn limits still work without prices, and an existing spending cap can always be cleared.
- **How session tools work** (folded, administrators only): a read-only description of the tools the server selects per task and role. No tools are turned on or invoked from this page.

On the **Usage** tab, **Estimated cost** shows exclusive usage categories (**Uncached input**, **Cache read**, **Cache write**, **Visible output**, **Reasoning tokens**, **Search credits**) alongside the site price date and currency. **Unknown** means a rate or usage count is missing, inconsistent, still provisional, or the selected period exceeded 2,000 transport records (**Choose a shorter period to see detailed costs.**)—never zero. The provider's bill is what counts.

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

With **Connection recovery**, a `responses` request runs in the background at the provider (`background: true`, `store: false`), and LLMOJ saves the response ID and polls for the result. If the connection drops, the job can pick up the same response instead of paying for a new one; LLMOJ never resends the original request when only its reply was lost. `auto` uses this only with the official `api.openai.com`; `background` turns it on for another provider that supports it (not `api.deepseek.com`); `off` turns it off. The **Provider retention** setting under **Advanced** (and the server's `LLMOJ_AI_PROVIDER_RETENTION`) can restrict this further to short-lived continuation only or no retention at all.

Each logical model operation records an immutable dispatch identity (role, purpose, prompt version, rendered input digest and requested model) before checkpointing, so later edits to your model or purpose routing don't misroute or double-bill an in-flight job. A paid background response resumes only under its original provider address, account and model: if the saved Base URL or key changed while a response is pending, recovery stops with `RESPONSE_PROVIDER_BINDING_CHANGED`; if dispatch acknowledgement was uncertain, LLMOJ stops with `PROVIDER_ACKNOWLEDGEMENT_UNKNOWN` instead of sending a second paid request; and if the provider confirms with HTTP 404 or 410 that a response handle expired, the handle is retired.

### Search and MCP

Tavily is asked for up to five results with `advanced` search. MCP servers are reached over Streamable HTTP (JSON or event streams) with `initialize`, `notifications/initialized`, `tools/list` and `tools/call`; local stdio MCP servers aren't supported. The query is passed as `query`, `search_query` or `q`, whichever the tool accepts, with `max_results=5` when it's accepted; tools that need other parameters may not work. For Tavily's hosted MCP, LLMOJ adds the key to the address itself: don't put keys in Base URLs.

Without a search key, the **source** action fails with `SEARCH_NOT_CONFIGURED`, and combined actions skip source discovery and carry on. A source that couldn't be verified is never presented as the original problem.

Source discovery is optional by default: if the search service fails (for example with an HTTP 400), the job marks the source **unverified** and the statement, tutorial and test data carry on. The job details list each failed search with its HTTP status, a safe category (`invalid_request`, `authentication`, `permission`, `rate_limit`, `quota`, `transient`, `configuration`), the provider's request ID when it sent one, and a hash of the query instead of its text. An unchanged request that was rejected (400/422) isn't sent again; temporary failures are tried at most three times, counted across restarts. With **Source search** set to *required*, or `LLMOJ_AI_REQUIRE_VERIFIED_PROVENANCE=1` in the backend's environment for the whole site, test data isn't published until the source is verified (error `AI_PROVENANCE_POLICY`): that's a provenance rule, not a judging failure. A similar problem never proves the origin of the statement or its samples, and an author-entered source is never overwritten; a verified match that differs from it asks for review (`SOURCE_REVIEW_REQUIRED`).

## Permissions and jobs

| To | You need |
| --- | --- |
| Change your AI configuration, list models, test the connection | `ManageAiConfiguration`, for your own configuration only |
| Create a private draft from a statement (`import`) | `UseAi`, `ImportProblem` and `CreateProblem` |
| Edit a problem or attach a ZIP after creating a draft | also `ViewSite`, `ViewProblem` and `EditOwnProblem` |
| Import a site problem package as source | `UseAi`, `ImportProblem`, `ViewSite`, `ViewProblem`, package-level `CreateProblem`, `EditOwnProblem` and `EditProblemData` |
| Start or retry AI actions on an existing problem | `UseAi` and permission to modify the problem (`tags` also needs `ManageProblemTags`; `tutorial` also needs `CreateDiscussion`) |
| Generate test data (`testdata`, `complete`) | also `GenerateTestdata` and permission to edit the problem's data |
| See or cancel jobs and usage | Your own only. Administrators can't see other users' keys. |

Permissions are checked again before anything is written; losing site access (`ViewSite`) alone already stops a job from spending more or installing anything. If someone edits the statement, samples or judge settings, or your permission is removed, while a job runs, the job stops with a conflict or permission error instead of overwriting the changes.

- A job runs with the model, search, and retention settings confirmed in its preview; if they change before it runs, it stops with `AI_SCOPE_CHANGED` without sending anything. Restore those settings to continue, or start a newly previewed job.
- At most 8 jobs run on the site at once, and one per problem. Each user has up to **Maximum concurrent AI jobs** running and at most 100 running or queued. Lowering your limit doesn't stop jobs already running.
- Generated programs are compiled and run by the local judge, which runs at most three AI pipelines at once and shares its judge slots with ordinary judging; see [Judge configuration](Judge-Configuration.md).
- **Importing a problem step by step (`/ai/import`).** An import always starts with a private draft (`isPublic: false`, `displayId: null`), and you choose any extra work:
  - **1. Statement:** choose **Source** — **Text or image** (Markdown/plain text, or PNG, JPEG, WebP or GIF up to 10 MiB; optional **Attachment ZIP (optional, up to 64 MiB)**), **Problem URL** (shown only when the site enables at least one supported judge), or **Site problem package** (**Package ZIP (up to 64 MiB)**).
    - A statement written in the site's own Markdown format is recognized without a model call (**Statement recognized. No extraction call needed.**) when its sections are non-empty, each sample input is paired directly with its output, limits use explicit units (such as `1000 ms` and `256 MiB`), and any named-file hint (`fileio: a`, also accepted after the samples) is clear. Anything unclear—including images or the kind of a communication problem—goes to a model (**Model extraction needed**) or back to you instead of being guessed.
    - **Problem URL:** paste one direct HTTPS link (**Problem link (https)**), choose the work under **2. Work**, and click **Check and preview**. The server requests that one page once, and only when you ask for the preview; no model is used to read it. The preview displays the title, a link to the judge problem, **Language**, **Problem type**, **Time limit** and **Memory limit** (with the page's original wording), **Input and output**, **Samples** count, collapsible **Statement**, **Constraints and notes**, and **Samples** (noting empty parts, missing final line breaks, and trailing spaces; images stay disabled during preview). Compare it with the original page: the private draft gets exactly what is shown. Changing the work re-estimates with the preview handle without reading the page again; changing the link cancels any pending read and discards the preview. The preview handle stays usable for **9 minutes**; after it expires, click **Fetch again** to read the page anew. Make sure you have the right to reuse the statement.
      - Accepted links (ASCII HTTPS only, up to 2048 characters, optional `:443`, no `%`, `\`, `#`, or `@`, trailing `/` ignored):
        - **AtCoder** (`atcoder.jp`): `https://atcoder.jp/contests/<contest>/tasks/<task>` (optional `?lang=en`).
        - **Codeforces** (`codeforces.com`): `https://codeforces.com/problemset/problem/<id>/<index>` or `https://codeforces.com/contest/<id>/problem/<index>` (optional `?locale=en`).
        - **Luogu** (`www.luogu.com.cn`): `https://www.luogu.com.cn/problem/<id>` (optional `?lang=zh-CN` or `?lang=en-US`).
        - **QOJ** (`qoj.ac`): `https://qoj.ac/problem/<id>` (optional `/statement/en`, `/statement/zh`, or `/statement/zh-cn`; no query string).
        - **UOJ** (`uoj.ac`): `https://uoj.ac/problem/<id>` (no `/statement/...` suffix and no query string).
      - **Review the judge before starting.** For Luogu, the preview can list missing input or output sections, attachment names, sample format and varying limits. It never downloads or runs these attachments. Complete the missing fields, compare source and local limits, group scoring and output checks, then re-estimate and confirm. If there is no reliable mapping from the source limits to new cases, choose explicit common limits or keep a private draft for manual setup. Contest points are separate from the local 100-point scale.
      - **Special judges.** Use an ordinary comparator for a unique answer or a custom checker for multiple correct outputs. Choose tolerance or partial credit when specified, or keep an existing checker. Applicable checks include accepted alternatives, wrong answers, malformed output and boundaries. Resolve conflicts with saved settings before generation.
      - **Function-based interaction.** The site adapts supported interfaces behind the scenes. Contestants implement the original C++ function without `main`. A separate interactor holds private state. Supported examples include unambiguous single-entry integer callbacks and the APIO 2025 Hack! functions `hack()` and `collisions`. The latter accounts for each invocation separately and scores by peak usage in each group. A sample dialogue or harness stays illustrative. Approve simulator input separately.
      - Use a manually prepared statement or package for PDFs, essential images or attachments, unsupported layouts, machine translations and pages unavailable in English or Chinese. Output-only tasks, shared memory, persistent simultaneous roles and unrecognized callback signatures need manual setup.
      - If a link is refused:
        - **Unsupported link or judge:** use a direct HTTPS link from one of the judges enabled on this site.
        - **Access denied or blocked:** the page needs a sign-in, isn't public, is disallowed by `robots.txt` (or `robots.txt` couldn't be checked), or blocks automated retrieval (including bot checks). Wait if rules couldn't be checked, or switch to **Text or image**.
        - **Missing or mismatched problem:** the problem doesn't exist, redirected elsewhere, or doesn't match the requested link. Check the link and use the problem's direct address.
        - **Incomplete or unsupported content:** required sections, limits, or sample pairs are missing or unclear, the page arrived truncated, or it uses an unsupported format. Switch to **Text or image** and enter it manually.
        - **Timeout or rate limit:** the judge didn't answer in time, couldn't be reached, or too many requests were sent; wait (the page holds the button until the judge's requested wait time passes) and try again.
      - The page a statement was read from isn't necessarily the original source (**The page that was read isn't necessarily the original source.**). Source checking stays a separate step: with search `off`, no source lookup runs; with `optional`, search runs only when configured and a similar problem still doesn't prove origin; with `required`, **Find source** stays locked on, missing search refuses the preview (`SEARCH_NOT_CONFIGURED`), and test data isn't published until the source is verified.
    - A **Site problem package** source imports only the statement, samples, problem type, named files and limits (**Imports the statement, samples and limits. Use package import for a full transfer.**). Local tags, identities, private assets, judge code and active test data are not installed; for a full restore, use **Import package** on the problem set page (`/p`; see [Export or import a problem package](Problem-Authoring.md#7-export-or-import-a-problem-package)).
  - **2. Work:** choose **What should we do?**:
    - **Private draft only** (default): creates only the private draft, with no metadata, tutorial or test data.
    - **Complete metadata**: choose any subset of **Find source**, **Fill missing translation**, **Add tags** and **Estimate difficulty**. (If you uncheck all four when source isn't required, the form asks **Choose at least one.** and offers **Make it a private draft only**.)
    - **Complete authoring**: creates the draft if needed, runs the selected metadata tasks, generates test data (**Test cases (5–1000)**, default `20`, under **Advanced settings**), and optionally runs **Write bilingual tutorial** (checked by default).
    - For **Text or image**, choose **Problem type** (**Detect automatically**, **Traditional**, **Interactive**, or **Communication** with **Two separate runs (run-twice)** or **Function grader (Alice/Bob, C++ only)**). Answer-only problems are created by hand.
  - **3. Review and confirm:** click **Check and preview** (**This step calls no model and costs nothing.**). Before anything runs or is paid for, **Selected work** shows:
    - whether the statement was recognized without a model (**Statement recognized. No extraction call needed.**) or needs one (**Model extraction needed**);
    - the selected work in order (on the graph engine, independent metadata tasks run together and appear as one **Complete metadata** entry listing their parts);
    - **Draft stays private** and **Upload valid until {time}** (the uploaded material handle stays usable for **9 minutes**, and repeat previews do not extend that original expiry);
    - source policy notices: **A verified source is required before publication.** when required (which locks **Find source** on and blocks publication until verified), **A similar problem does not prove the origin of this statement or its samples.** whenever search is not off, and **Search is unavailable. Source lookup will be skipped.** when search isn't configured;
    - **Required permissions:** and, if blocked, **Missing permissions:** or specific conditions and what to do (for example `UNSUPPORTED_AI_TASK_CONTRACT`, `TUTORIAL_CORRECTION_UNAVAILABLE`, `UNVERIFIED_AI_FILE_IO`, or paused AI), with **Change scope** to narrow what you ask for;
    - the ZIP archive file release list (if you attached one; nothing is selected by default);
    - the expected model generations breakdown (including `0` when no model call is needed), **Searches may cost extra**, and **Costs and limits** (effective models per phase and limits for **Requests per job**, **Requests per day** and **Tokens per day**, where `0` displays **No limit**).
  - Changing any option or file selection automatically checks the new choices again without re-uploading. Nothing starts or is billed until you click the confirm button (**Create private draft**, **Start metadata work**, **Start translating**, **Start the tutorial**, or **Start authoring**; disabled while **This can start once the points above are settled.**).
  - If the upload handle expires (9 minutes) or you reload the page, the form clears it (**Upload expired. Upload again.**) and you must upload the material again. Once confirmed, the reviewed ZIP is kept with the job, so a long queue or restart needs no new upload. A refused answer is generated again only on a confirmed retry, which can cost again; editing the statement invalidates an earlier source check. If a confirmation reply is lost, the page warns **The job may have started. Avoid creating a duplicate.** and offers **Retry the same request** (retrying the exact same request with the same idempotency key so no second job is created) and **View jobs**.
- **Existing problems.** In the editor, the **AI assistance** panel works on the statement shown on the page; with unsaved changes nothing can be confirmed until you save (**Save the problem first.**), and saving re-estimates automatically. Four buttons open the same review panel:
  - **Complete authoring** (shown when you can generate test data for Traditional, Interactive or Communication problems);
  - **Complete metadata** (choose among the four metadata tasks);
  - **Translate statement**: choose **How should it be translated?** — **Fill in what is missing** (writes only absent text or missing sections, preserves authored headings and custom outlines, and skips generation when already complete) or **Review suggestions only: Chinese statement** / **Review suggestions only: English statement** (changes nothing; stores proposals for the editor, see [Translation suggestions](Problem-Authoring.md#translation-suggestions)). In either mode, if the model leaves out or leaves blank any part that was asked for, nothing is saved and the task fails with **The model did not complete the result. Please retry.** (`MODEL_OUTPUT_INCOMPLETE`).
  - **Generate tutorial**: **Needs an active reference program that matches the problem. Creates one tutorial in Chinese and one in English.** The preview already checks the active reference's named files against the current judge settings.
  - **Run a step** also offers single steps (`source`, `tags`, `difficulty`, `testdata`, plus **Solve and verify** / **Verify existing solution** on Traditional problems when enabled), with test-data settings under **Options for test data**.
- **Order of work** (under **Advanced settings** of **Complete authoring**, for both new and existing problems; **Options for test data** contains only the number of cases, **What the model may learn from uploaded samples**, and **Generated test data**): **Default** keeps the standard order, but first checks that the judges support the task's execution model (see [Execution models, plans and qualification](#execution-models-plans-and-qualification)). **Qualify first** makes and checks the test data before the source search, translation, tags, tutorial and difficulty, and finishes the tutorial around the checked programs. Jobs started earlier with **Metadata only** continue as they were; use **Complete metadata** for new metadata-only work.
- **Generated test data** (under **Advanced settings** and **Options for test data**): chooses whether validated AI-generated test data is activated straight away or held for your review — **Follow the site setting** (uses the backend's `LLMOJ_AI_CANDIDATE_PREVIEW`, `0` by default), **Wait for my approval** (`candidatePreview: true`), or **Use it once it passes validation** (`candidatePreview: false`). See [Reviewing generated test data](#reviewing-generated-test-data).
- You can ask for 5 to 1000 test cases (20 by default). New jobs share the cases out by what each subtask needs to be covered (its minimum and maximum sizes and its targets), not by the ratio of subtask scores, so a score like 33.3 can't force hundreds of cases; the total may still be raised, up to 1000, when the required coverage needs it (`TEST_COUNT_COVERAGE_EXCEEDED` if it can't fit). Jobs started on earlier versions, before coverage-based allocation, keep the ratio method (`score_ratio`). A problem that has no test cases yet doesn't ask for a scoring or allocation approval; if the change would alter how many cases an existing partial-credit subtask has (Sum subtasks, where each case's share changes, or GroupMul), the job stops for your approval with the old and new counts (see [Job details](#job-details)).
- ZIP attachment test case discovery uses the same deterministic pairing rules as problem ZIP import (`AMBIGUOUS_ZIP_PAIR` and invalid point-allocation errors are recorded on the job before running; see [Authoring a problem](Problem-Authoring.md#3-upload-the-test-data)).

### Importing a ZIP archive

The uploaded ZIP (22 bytes to 64 MiB, owner-bound token valid for 24 hours; the preview handle itself expires after 9 minutes without extending the ZIP upload's lifetime) stays private in **Test Data**. Before the import starts, **Selected work** lists the archive's files by purpose:

- **Can become attachments** (`public_attachment`): documents and images you may choose to release.
- **Interface headers** (`public_header`): declaration-only `.h`/`.hpp` files with a unique case-insensitive basename across the archive (conservatively inspected up to 128 KiB per file).
- **Judging programs, kept private** (`private_helper`), **Validation data, kept private** (`validation_pair`), **Files of unknown purpose, kept private** (`unknown`), and **Files that aren't used** (`skippedFiles`).

Nothing is selected by default. Only files you select become **Additional Files**, which everyone who sees the problem can download (subject to `DownloadProblemAttachments`). Selected interface headers may also be sent to the model (up to 16 headers, 256 KiB total). Judging programs, validation data, unknown or unused files, and the original ZIP never become attachments, and selecting files does not publish the problem. Nested paths show `archivePath → filename` when the flattened destination filename differs.

- If the archive or selection changed before confirmation (`ATTACHMENT_REVIEW_CHANGED` or `INVALID_ATTACHMENT_SELECTION`), nothing starts: the dialog reloads the file list with nothing selected so you can review again.
- If the upload token expired or the upload failed validation (`INVALID_ATTACHMENT_TOKEN`, `ATTACHMENT_SIZE_LIMIT`, `ATTACHMENT_SIZE_MISMATCH`), upload the ZIP again.
- The private original ZIP and installed sample copies count against test-data quotas; selected attachments count against attachment quotas. Earlier committed batches survive a later failure, and retrying finishes without duplicating files.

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

### When an import stops after creating a draft

Open the existing private draft from the job. Check its source, statement, examples, constraints and limits before retrying. A completed translation or tutorial does not make a dataset active. A tutorial that needs a verified solution can wait for the data. After activation, check both languages and request any missing tutorial on the same problem.

| Job detail | Next step |
| --- | --- |
| `PROBLEM_CHANGED_DURING_AI` | Review the current revision and start a fresh task on that problem. Keep the author's edits. A preview becomes invalid after a relevant edit. |
| `INVALID_TEST_PLAN`, `INVALID_MODEL_JSON` | Check the field and subtask index if recorded. A missing key, extra key, wrong type, duplicate ID or more than 12 coverage entries can trigger one initial-plan correction. The separate quality-plan repair allowance stays intact. |
| `score_total`, `resource_limits`, `protocol_conflict` | Review the statement and judging settings. Keep authoritative limits, comparison, file I/O and scoring. Resolve any scoring or allocation question explicitly. |
| `INVALID_GENERATED_CODE` | Check role and target number. An empty reply, broken fence, oversized source or missing entry point can use one challenge correction per job. Compilation and runtime checks still apply. |
| `AI_TARGET_INFEASIBLE` or `AI_NOVEL_TARGET_REQUIRED` | A challenge that fails an example proves no added coverage. Public failures or an infeasible method can trigger one target replacement round with a new generator and fresh qualification. A protected failure stops for review. |
| `replacement_invalid` or no remaining correction | Review the method and source. Repeating the same paid request may fail again. Old jobs can have an unknown field or reason. |

The initial plan uses unique integer IDs from 1 to 1000 and positive numeric points summing to 100 within `0.000001`. Each coverage string is at most 4000 UTF-16 units. The backend checks the same contract with and without structured output. The validation history contains up to 16 recent entries. Subtask indexes start at zero. Challenge and public example numbers start at one. Protected checks expose no example number, verdict or content to the model.

**Distinct input capacity.** If the final generator cannot produce enough distinct legal cases, inspect the domain first. On a seeded legacy authoring job, the first owner-confirmed **Redesign test data** for this failure can replace just the generator. It keeps the task, limits, solver sources and target slots, clears old qualification results and runs the checks again. The generator receives general variation rules without any rejected example. A second failure requires another review. Check the preview before choosing a full redesign.

If the small-case generator runs out of distinct inputs in preflight or differential testing, check the oracle's domain as well. On eligible seeded legacy jobs the first confirmed **Redesign test data** revises just the small-input strategy and the oracle method, then rewrites those two programs. The ordinary estimate includes these three calls. The saved full-size sources and challenge targets must still pass fresh qualification and final verification. A disagreement between solvers needs independent review before you choose any redesign. Neither the disputed input nor its answer goes into the new design request.

**Samples and coverage.** Published samples are checked separately. Each additional coverage entry has one slot. Use a family of similar cases with varied parameters instead of requiring another copy of a sample. Independent small-case checks may already use every tiny input. During verification the judge allows eight attempts per slot, numbered 0 to 7. Updated generators are instructed to broaden their choices from draw 2, including for the minimum and maximum slots. Existing plans keep their subtask constraints and challenge obligations. If a previous generator redesign used the older prompt, the next confirmed capacity retry can adopt the updated rule once.

**Remaining allowance.** The retry dialog warns when the possible number of new calls exceeds the remaining generation allowance. A retry never resets that allowance. If the budget runs out after data checks, review the staged files and approve only after checking them. Once the data is active, start the tutorial separately on the same draft if it is still missing. The budget stop stays in the original job's history.

**Review retry** lists work to keep and repeat, expected and maximum new generations, and any uncertain requests. A pending correction resumes its original generation. Compare the request warning before confirming. The comparison covers reproducible projected prompts on Traditional tasks. An unavailable comparison or changed prompt gives no guarantee of success. On eligible legacy retries, select **Stage the data for my approval before activation** and check the refreshed terms. An existing approval requirement stays in force. Check the staged candidate, case changes, judge settings, independent agreement, witnesses and any comparison results before approving once. A failed check, discarded candidate or unapproved preview leaves the active data unchanged.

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

**Counterexamples found later.** If a target survives the first final tests, the judge searches in parallel batches of up to 4 inputs and stops as soon as every target has failed. For each surviving wrong solution, it draws up to **227** new small inputs and **16** full-size inputs (a wrong solution that fails on at least 3% of the small inputs is missed with probability below 0.1%). Slow solutions get up to **227** full-size inputs only. Each candidate is checked like any final case (input validator, reference solution, second solution) and run against every applicable wrong or slow program, including those already defeated. It then replaces a case in the same subtask, never the minimum or maximum:

- a case that is no target's counterexample, if there is one;
- otherwise a case that is the counterexample of other targets, only if the new input defeats all of those targets too. Their counterexample moves to it, so no target loses its counterexample.

A counterexample that fits neither isn't placed, and the search goes on. The number of cases and subtask scores never change.

**Small counterexamples.** When a wrong program fails one of the small differential inputs but survives the final tests, that small input is tried first, before any new search. It's used only if it's legal for its subtask, the oracle, the reference solution and the second solution all agreed on it, and it defeats the program. It then replaces a case of its subtask by the same rules.

If a target still survives, generation fails and the data isn't published. The job says whether the search ran out of attempts or found no case it could replace. When the generator is corrected after an exhausted search, new random case values are used on the next run.

**What the counts mean.** The job shows the differential counts and how many **distinct** inputs they were, the second solution's checks, each target's verdict, the test case that defeated it, and on how many of the final cases it was run. A target already defeated isn't run on later cases, so those outcomes stay unknown rather than counted. Older jobs may report repeated draws. With independent verification, the runner redraws duplicates and can stop for review when it cannot establish enough distinct inputs or verify a finite domain. The job warns when differential inputs or final cases repeat (`DIFFERENTIAL_INPUTS_REPEATED`, `FINAL_CASES_REPEATED`), since a repeat adds no coverage. Replaced cases say whether their counterexample came from the search or from differential testing, and which targets' counterexample moved to them.

`data.yaml` records:

- the plan (`qualityPlan`);
- the results (`qualityValidation`): distinct differential inputs (`fuzzDistinct`); which final cases each target was run on and which defeated it (`matrix`); the replacements and the search (`replacements`, `search`);
- the cases per subtask and any added for counterexamples (`allocation`);
- the number of distinct final inputs (`corpus.distinct`);
- the final case indices (`finalCaseIndices`);
- the SHA-256 hashes of the auxiliary programs (`verificationSources`).

`seed` is a scenario number, not a random seed: the exported input is the evidence. For new jobs with deterministic dataset seeds enabled (`LLMOJ_AI_DATASET_SEEDS=1`, the default), each generator must use `testlib` `registerGen` version 1 with the server-provided case value (stdin token 3; redraw ordinal token 4) as its sole seed and no clock, address or fresh entropy. Seeded generators receive their input on a single-use anonymous pipe with no diagnostic stream (failure details omit stdin, free-form diagnostics, artifacts and previews; private replay re-derives the single case value from stored coordinates). Per generator and subtask, the server repeats the first two fresh draws, all official draws and 1 in 16 of the remaining draws (plus any successful search replacement before export); if a generator produces different bytes for the same value, it is routed to repair as a non-reproducible generator (sampling can still miss intermittent defects). Older jobs started before deterministic seeds keep their original entropy policy. The auxiliary programs stay private to the job and aren't published with the data.

Interactive and communication problems keep their protocol simulation and checks but can't use this independent testing; they get a `TESTDATA_QUALITY_PROTOCOL_UNSUPPORTED` warning. However many tests pass, they can't prove that every wrong or slow program fails, or that the reference solution is correct. All this takes more model calls, money and time; see [AI environment](AI-Environment.md).

## Execution models, plans and qualification

These checks come before the expensive steps, so that a job that can't succeed stops early and spends as little as possible.

**Execution model.** Before writing a tutorial or programs, the job extracts the task's execution model from the statement: a batch program, an interactive program, a communication task run twice in turn, or a persistent session in which two isolated roles stay alive and call each other. It records the exact functions and headers, which side implements each one, what each role may know, and how the score is combined (per case, or across a subtask). Judges announce which models and checks they support. A task whose execution model they don't support, such as a persistent two-role session, stops as **Needs a capable judge** (`AI_TASK_NEEDS_CONFIGURATION`) with what it needs and what the judges offer; the statement stays a draft and no more model calls are made. When the judges only lack newer check abilities, the job page shows **The judges are too old for this job's checks** and **Update the judges, then retry.**, and names what is missing. Already-accepted jobs wait up to 15 minutes for a capable judge before failing; new job estimates refuse at once. Retry once a capable judge is installed. Older jobs' prose descriptions are shown as unverified rather than reinterpreted.

**Function interfaces.** For a task with a C++ grader, a generated or repaired program is held back until it compiles and links against the grader and headers. A program that adds its own `main()`, leaves out a callback or changes a signature is rejected (`AI_INTERFACE_MISMATCH`) and never becomes the job's program, and repairs are told to keep the interface, the process lifetime and what each role may know. Every generated program is compiled as soon as it's written. When an AI-written program fails to compile before anything else is spent on it, the compiler's message is sent back once to the model that wrote it within the job's correction limit, and the job goes on without a click (owner-supplied programs, `std` with a grader, verification jobs, and protocol jobs are never rewritten through this path). If it still fails to compile (`AI_ARTIFACT_COMPILE_FAILED`), the steps that depend on it don't run, and a focused retry regenerates only the failed authors.

**Testing plan repair.** One definition of the plan's rules drives the check, the prompt and (when on) the JSON Schema, so the examples in the prompt follow the rules. Text is trimmed before lengths are checked, and identifiers are assigned by the server. When an answer breaks the rules, the job keeps it with the list of rejected fields and asks the model once to rewrite only those fields; the rest of the plan is kept as it was and the whole plan is checked again. That one field repair is a budget that survives restarts and retries. A plan whose problem is its content, such as an oracle that can't handle the input sizes, isn't repaired as formatting: the job stops for review, and **Start over with a new method and programs** makes a new plan. Targets are never deleted and constraints never relaxed to pass. A model chosen for **Plan field repair** in [Models by purpose](#configuration-fields) is used for the field repair.

**Uploaded samples.** The job keeps three groups apart: the statement's public examples, samples uploaded with the problem, and the final test data. **What the model may learn from uploaded samples** (on the start form) decides what of the uploaded samples is sent to the model: *Keep private* (the default) sends neither their contents nor descriptions; *Summaries only* sends server-computed facts such as sizes, or that the existing samples already catch a defect; *Failure previews allowed* also sends previews of a program's failure on them when repairing. Whole sample files are never uploaded to the model.

**Challenge candidates.** Each wrong or slow program the plan proposes to reject is compiled and checked on the samples as soon as it's written. If the samples already reject it, it's kept as a **baseline** target: it shows the existing data catches that defect, but it can't count as a new strengthening target (`AI_NOVEL_TARGET_REQUIRED` when the plan relies on it). Replace it with another reviewed defect; programs are never made to recognize samples. Compile errors and infrastructure failures never count as rejections.

**Early qualification and reuse.** Before the full run, the reference and alternative solutions are run on boundary cases of each subtask (smallest, largest and the plan's worst shapes). Every mismatch and time or memory limit failure the job has seen stays a regression check: a repair must pass all of them, plus the boundary cases, before the full run. On compatible judges, each unchanged program is compiled once per job and judge and reused through an immutable build receipt (`ai_verification_receipt`); an explicit diagnostic compile or replay always compiles fresh and never reads or populates that cache. Compatible wrong and slow candidates share their qualification checks in one preflight operation (built-in checkers can batch up to 16 KiB per side; custom checkers, interactors and managers stay isolated). Confirmed observations are reused by exact hashes of programs, inputs, options, limits, runtime, checker and policy for **correctness only** — never for time limits, memory limits, protected samples, explicit replays or the final independent differential check of at least 64 inputs. Reused times are labelled *reused*. Reuse is local to each machine and bounded: a run moved to another judge, or one after the kept builds were pruned (a day after their last use) or when the disk is short, builds and generates again, and a generator's kept inputs are limited to 512 MiB. Timing out on the boundary cases is reported as such, with the limits and input size.

**Helper compilation (`-fwhole-program` and link check).** With `LLMOJ_AI_WHOLE_PROGRAM=1` (the default), standalone AI GCC generators and validators that include `testlib.h` compile with `-fwhole-program` when capable judges run the job (`std`, graders, alternate solutions, the oracle and checkers keep their usual options). Because published helpers are compiled later without `-fwhole-program` (for example in problem preparation or Self Eval), final Traditional generation also runs a pure link check: `make.cpp` and `validator.cpp` are each compiled once without `-fwhole-program`, with `-O0` and the preprocessor macros of an optimized build (`-D__OPTIMIZE__=1 -U__NO_INLINE__ -D_FORTIFY_SOURCE=3`), and nothing is run. A program that doesn't link (such as an unused function referencing an unresolved symbol) fails with its compiler message and is repaired like any other compile error; a diagnostic replay repeats exactly this check. The 4 MiB limit isn't part of this check — it applies where Self Eval prepares its set. Old jobs and workers keep their previous flags.

**Subtasks with few possible inputs.** When a subtask's legal input domain is small and repeatedly produces collisions (after eight colliding draws), the judge revalidates the distinct inputs it saw and probes neighbouring integers (including zero-padded forms), counted lists and substitutions across the entire printable non-whitespace ASCII alphabet (`!` to `~`) at every position of every short token (`[!-~]{1,32}`, **including values that look like numbers**). One shared bound of 4,096 validator calls covers both the distinct members and all probes (plus 1,000 members, 4,096 bytes and 128 tokens per input). The neighbourhood is never silently truncated: if it exceeds the bound or a probe is inconclusive, finite closure isn't established. If the validator accepts a missing neighbour, the generator is routed to repair instead of silently missing cases. Once closed under those probes, the subtask runs once as explicit exhaustive coverage where every applicable slow target must pass every member (this covers the declared probes only, not disconnected grammars).

## Scoring and judging settings

Generating test data replaces a problem's test cases, not how they're judged.

- **Scoring.** If the problem has no test cases yet, the job doesn't ask for a scoring approval for an empty automatic group (though a newly matched file appearing before activation still invalidates the plan). If the problem's judging settings have subtasks of their own, the job keeps them: each subtask's points, how it's scored (the sum of its test cases, its lowest test case, which makes it all or nothing, or their product), the subtasks it depends on, and whether a submission that fails a sample gets no points. New jobs share the new test cases out by coverage (see above), within those subtasks; a job started on an earlier version shares them out by the points. The job stops right after planning, before writing any program, if the statement's subtasks don't match the problem's (another number, order or points), if a subtask has its own time or memory limit, or if test cases have their own points or limits (those belong to the cases being replaced). It then shows **The problem's settings** beside **Published if you approve**, and why. **Approve the new scoring and continue** publishes exactly that change, and the approval is recorded in the audit log; if the problem or the plan has changed since, the change is shown again. To keep the problem's scoring instead, change its subtasks in the judging settings and choose **Retry (subtasks changed)**. A problem without subtasks of its own gets the statement's, each the sum of its test cases.
- **Checkers, interactors and managers.** An existing checker's type, precision, case handling, compile options (compiler, C++ standard, optimization, architecture), files and time/memory limits are never changed by an AI task, and the job checks the data with exactly those (supported custom checkers are C++ `testlib` with their registered files, options and limits; missing helpers fail with `AI_PROTOCOL_HELPER_MISSING` and unsupported interfaces with `AI_PROTOCOL_HELPER_UNSUPPORTED`). For an existing Traditional problem, only the judge settings (`fileIo`; omitted or `null` means standard input and output) decide whether programs use files; file names in the statement matter only while a problem is being imported. To change a checker on purpose, edit it in the revision-checked **Judge Settings** editor (`problem/updateProblemJudgeInfo`) before starting a fresh AI job; scoring changes require the independent scoring review, and candidate approval never overrides checker or provenance checks. A helper the job itself writes is published with explicit limits, at least 5 seconds and 256 MiB (the problem's limits if they're higher): the ones it was checked with. A checker is never checked with more time or memory than it gets when judging submissions. Settings the job can't check with (limits over 60 seconds or 4,096 MiB) stop it before it starts.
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
- **Generated, qualified, awaiting approval and active now.** Each attempt tracks its test-data publication state separately from whether a review was once approved: `none` (no data), `pending` (**awaiting approval, not used for judging yet**), `active` (**used for judging now**), `stale` (**not used: the problem changed in the meantime**), `superseded` (**replaced by other data since**), `discarded` (**discarded**), `expired` (**not approved in time, and deleted**), or `unknown` (**it's unknown whether it is used for judging**). Generated and qualified cases can wait for approval with `0` active cases; `none`, `pending`, `stale`, `superseded`, `discarded` and `expired` contribute `0` active cases, and `unknown` reports `null`. An `approved` candidate records a past decision, not a guarantee that the data is still used now. A job's own changes to source, tags, difficulty or missing-field translation don't make its pending data out of date; changes to the statement, judging settings, samples or files do.
- **Private shadow score comparisons.** When a job waits for your approval, its candidate data and settings stay private and don't alter the problem's live files, judge settings, official submission scores or statistics. If `candidateSubmissionIds` is omitted on `ai/start`, up to **5** recent completed practice submissions (`contestId` absent, excluding Pending, Fake, Hacked and Canceled) whose full raw judging results you may view are shadow-judged at the lowest queue priority (`ai_candidate_score`). Passing `candidateSubmissionIds` with **1 to 10** distinct positive IDs forces review even if the site default is off (and may include contest submissions whose full raw results you can currently view — checked at selection, dispatch and display, respecting live and active-virtual feedback secrecy and applying each submission's saved contest file I/O and all-or-nothing subtask rules); passing `[]` requests no comparisons. Unavailable or initially inaccessible explicit IDs are recorded as skipped obligations.
- **Inspecting, approving, waiving and discarding (**Generated test data** on `/ai/jobs/ID`, `ai/candidate`, `ai/approveCandidate`, `ai/discardCandidate`).** On the job page, the **Generated test data** panel (`POST /api/ai/candidate` with `{jobId}`) shows the candidate's `state` (`pending`, `approved`, `discarded`, `stale`, or `expired`), `publication`, `digest`, `createdAt`, `expiresAt`, test-case counts (`added`, `removed`, `kept`), `referenceAgreement` (`agreed` / `total`), `rejectedPrograms` (`{name, verdict}`), `cost` (`metrics`), and allowlisted `scoreChanges` (`inspected`, `changed`, and `{submissionId, before, after}` rows). It also shows `comparisons` with its `status` (`none`, `running`, `complete`, `incomplete`, or `waived`) and counts: **requested**, **authorized**, **running**, **completed**, **failed**, **skipped**, and **access revoked**. Only currently comparable completed results contribute to `inspected` and `changed`; "no score or verdict changes" is reported only for completed comparisons.
  - While comparisons are running or incomplete (including historical records without admission proof), ordinary approval is blocked (`CANDIDATE_INCOMPLETE`).
  - Once all outstanding runs finish (`running` is `0`), an owner of the job who also has the **Manage problem** privilege (in addition to `UseAi`, `GenerateTestdata`, problem modify and `EditProblemData`) may click **Waive the incomplete comparisons…** to waive the exact incomplete set shown. A specific nonblank reason (1–500 Unicode code points after trimming) is required. The waiver is bound to both the candidate digest and the comparison outcome digest (`CANDIDATE_COMPARISONS_CHANGED` or `CANDIDATE_DIGEST_MISMATCH` clears the waiver and refreshes; `INVALID_COMPARISON_WAIVER` rejects empty or inapplicable waivers). The actor, reason, manifest, both digests, counters, ordered outcomes and timestamp are recorded atomically in `ai.candidate.approve` (without submission IDs, source code or grades; the decision reply and public views omit the reason). `waived` stays distinct from `complete`. If access to a previously completed comparison is later revoked, the live summary turns `incomplete` without undoing the past approval or audit entry.
  - Click **Approve and activate** (`POST /api/ai/approveCandidate` with `{jobId, digest}`, adding `waiver: {digest, reason}` when waiving): the server rechecks your permissions, provenance rules (`AI_PROVENANCE_POLICY`), storage quotas, problem baseline (`CANDIDATE_STALE` if the statement, settings or files changed or the job was cancelled) and `digest`, then installs the candidate atomically (repeating a completed approval returns the same installed result). Generated data waiting for approval that was made with another checker, other files or other limits than the problem has now can't be approved; the task has to generate it again (`CANDIDATE_REGENERATION_REQUIRED`). Click **Discard** (`POST /api/ai/discardCandidate` with `{jobId}`) to discard the candidate and delete its staged objects (audited as `ai.candidate.discard`).
- **Retention and expiry.** Unfinished staging (`staging` or `sealed`) expires after **1 day**; a `pending` candidate waiting for approval expires after **7 days** (`CANDIDATE_EXPIRED` — retrying the job clears the expired manifest and generates fresh data); terminal receipts (`approved`, `discarded`, `stale`, `expired`) stay **30 days** (currently installed manifests extend retention so later replacements still know which file UUIDs AI owns). A cleanup sweep runs every **10 minutes**.

## Uploads, cancelling and failures

- A job is created only after its files have uploaded successfully. **Cancel upload** stops a preparation or upload, and leaving the page cancels them. Once the server has accepted a job, closing the page doesn't stop it: cancel it in **My AI jobs**. If starting a job timed out, look at **My AI jobs** before importing again.
- Cancelling can't undo what the provider has already charged or what the job has already published.
- Cancelling also asks the model provider to cancel a background response that's still running, where the provider supports it (OpenAI's background responses do). The job page shows each stop stage apart: **Local work stopped**, **Judge confirmed** (or **Waiting for the judge**, **Judge lease expired without confirmation**, **Judge status unknown**), **Provider work resolved** (or **Waiting for the provider**, **Provider status unknown. Charges may apply.**), **Cleanup complete**, and **Usage settled** or **Usage pending**. Individual provider outcomes stay under **Usage and history**; for a cancelled job that still has an unfinished provider answer, **Ask the provider to cancel again** retries provider cancellation (**Cancel the provider's unfinished answer** on a failed or completed job). You can also click **Stop retrying** on a failed job to abandon retries and close it. When a backend restarts and another one takes over a job, the job recovers its running generation under the same identity instead of cancelling or repeating it.
- Cancelling a job that's generating test data stops the program it's running at once (a compiler, a solution, or an interactive problem's solution and interactor together), on this server or on a judge machine, and none of its programs starts afterwards, even one that was waiting for its turn. Stopping typically completes well under a second locally and in one to two seconds on a judge. A compilation that another job or a submission is also waiting for continues. A cancelled run isn't a failure: none of it is kept as failure evidence, and none of it is published.
- When a program fails while generating test data, the job repairs the one program it wrote that's at fault, runs the same programs again, or stops for your decision: see [When generation fails](#when-generation-fails). Uploaded checkers, interactors, managers and graders are never rewritten, and keep their own compile options and limits.
- Solutions are checked for claims about sources and scoring before they're published; this doesn't replace reviewing their algorithms yourself.
- If a browser can't read a file (for example Firefox installed as a Snap reading files owned by root), copy the file into a folder your desktop user owns. Don't turn off the browser's sandbox.

## When a job is interrupted

If the server restarts while a job generates test data (an upgrade, a crash), the job resumes where it stopped and doesn't start its test data over:

- If its programs were running on a judge machine, the job waits for that same run again. If the judge restarted too, it runs it again with the programs it had already compiled and the inputs it had already generated: the cases made before the restart are kept byte for byte (new jobs also use deterministic per-job case values; older jobs drew fresh randomness). Their checks are run again.
- If the site's own judge runs them, the run stops with the restart; when the job resumes, it runs again with the compiled programs and inputs the judge kept.
- If the run had finished, its result is taken as it is, not made again, even if the job stopped while publishing it.

A job that fails after its run finished (for example because the problem changed meanwhile) keeps that result for 24 hours: retrying with exactly the same programs and settings publishes it instead of generating new data. Any change to a program, the cases or the settings makes a new run, which never takes the old one's result. It takes the compiled programs that didn't change and, while the generator is the same, the inputs it generated: a repaired reference solution is checked on the inputs the old one failed on.

A finished job says where its data was made: on this server or on a judge machine, whether the job collected a finished result again after it stopped, and how many compiled programs and inputs were reused. `data.yaml` records this (`generation.execution`) with the SHA-256 and size of every case (`generation.corpus`), and the published files are exactly those cases.

What a judge keeps for this (each job's compiled programs and each generator's inputs, in its data store under `ai-builds` and `ai-corpus`) is deleted when the job finishes, or a day after it was last used. Within one run attempt, the worker also prepares and verifies a single immutable snapshot of the job's sample inputs (`HYHOJ_AI_SAMPLE_INPUTS_DIR` locally or the judge's verified sample cache remotely) and reuses it across candidate qualifications and the final generation run instead of re-fetching or recreating the samples on every step; active reader leases protect the files while running, and inactive snapshots are swept after 1 day (every 10 minutes). While programs run, intermediate replaceable counter updates are coalesced (at most one active write plus the latest counter for up to 32 phases), while phase changes and terminal completion or failure flush immediately so a finished run isn't held behind intermediate progress writes. On a `web` site (or with `LLMOJ_AI_EXECUTION=judges`), `LLMOJ_AI_REMOTE_PROMOTION` is enabled by default (`0` disables it; see [AI environment](AI-Environment.md#test-data-publication-switches)) and promotes eligible distinct whole remote-judge-generated case files directly from their temporary upload targets into reserved private manifest objects via verified server-side copies instead of downloading and re-uploading every case file.

## When generation fails

**When the testing plan is rejected.** Before any program is written, the job asks the model for a differential and adversarial testing plan: correct methods, an oracle for small inputs and the wrong or slow solutions to catch. An answer that is complete JSON can still break the plan's rules, for example a reason over 2,000 characters, a subtask written as `"1"` instead of `1`, or a kind that isn't exactly `wrong` or `slow` (target IDs are assigned by the server, so the model's own IDs never matter). The job keeps the rejected plan privately, lists each field with the rule it broke (its path, the limit and the actual size, never the text), and asks the model once to rewrite only those fields, as described in [Testing plan repair](#execution-models-plans-and-qualification). If the repaired plan still breaks the rules, or that one repair was already used, the job stops with **The testing plan has N invalid fields**. No program has run. **Review retry** checks the same plan again; **Redesign test data** (under **Other options** when more than one choice is offered) asks for a new one. A provider that cut the answer short (*output truncated*) or an answer that isn't JSON at all are reported as such, not as an invalid plan.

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

On its [details page](#job-details), a stopped job says why and offers the suggested retry as the primary button, with any remaining choices (**Repair {program}**, **Redesign test data**, **Check samples again**, **Rewrite reference solution**, **Approve new scoring**, or **Review retry**) under **Other options**. Every retry opens an inline **Review before retrying** preview before anything runs. **Repairs** lists each repair: the program, the failure it repaired, whether the job made it or you chose it, whether it passed the kept failure, and how the next run ended; a replay that tested a repair says so under **Checks**. A finished job says how many repairs its data was made after, and `data.yaml` records the SHA-256 of every program the data was made and checked with, and the repairs (`generation.revision`). Repairs are recorded in the audit log (`ai.job.repair`).

The model is never sent the problem's own sample files whole. What it learns of them follows **What the model may learn from uploaded samples** (see [Uploaded samples](#execution-models-plans-and-qualification)): by default nothing; with *Failure previews allowed*, a repair request may include a short preview of a program's failure on one. When a program includes a file that isn't public (such as a private header, grader, or extra source file), models, reports, evidence, and tools receive only up to four locations in `main.cpp` and the kind of error (for example `macro expansion`, `undefined reference`, or `syntax error`), never source lines or external filenames. A private problem program reports only that a private program failed to compile. Configured keys are removed from everything it's sent.

**When the runner's result is rejected (`INVALID_SANDBOX_RESPONSE`).** If a job fails at `testdata.candidate-preflight` with `INVALID_SANDBOX_RESPONSE: The runner didn't report how it made its result` (on the job page, `INVALID_SANDBOX_RESPONSE` shows **"The sandbox response or test-data validation is incomplete."**), the runner returned a result without saying how it was made. That is usually an outdated judge runner rather than a problem with the job's programs: ask a site administrator to update the runners and then use **Review retry** (**Retry failed step** when test data is withheld or from **My AI jobs**). See the [Runbook](Runbook.md#ai).

## Failure details

When a run of an AI job's programs fails, the job keeps what failed and the exact data involved, before the run's working files are deleted. **Failure details** on the job's [details page](#job-details) (reached from **My AI jobs** or a problem's **AI** panel) lists them, latest first:

- **What failed**: a compilation error, a rejected input, outputs that differ, a runtime error, a time or memory limit, too much output, a checker that failed or accepted malformed output, an invalid challenge program, a wrong or slow program that wasn't rejected, the execution budget, or a failure of the judging infrastructure rather than the programs. **Ended the latest run** marks the one that failed the job's latest run.
- **Which program and which case**: for example std.cpp on *differential case 7, subtask 2*, or the alternative solution on a final test case. Only the kept input is authoritative evidence for reproducing a failure (new jobs derive deterministic case values per job and revision; older jobs drew fresh randomness each time).
- **How it ran**: the verdict, exit code, time and memory against their limits.
- **What it was compared with**: an official sample's output, the brute-force oracle's output (also AI-written, so a disagreement isn't proof that the reference solution is wrong), or the reference solution's output. For the built-in comparisons, where the outputs first differ.
- **The evidence**: the input, the program's output, the output it was compared with and the diagnostics (compiler messages, the checker's or the program's error output), each with its size and whether it's a public sample, hidden test data or the author's own. A preview shows the start (diagnostics without the compiler's terminal colours); **Show more** reads 64 KiB at a time, and **Download** gets the whole file, byte for byte, through a link valid for 120 seconds (2 minutes; downloads are recorded in the audit log, and `ReadProblemData` is checked again right before each link is made).
- **A challenge that wasn't rejected** shows whether the extra search for counterexamples ran out of attempts or couldn't run because no test case could be replaced. A small input it failed during differential testing is shown as a related small counterexample: it isn't exported test data, so it doesn't count as rejecting the program.
- **A tutorial's solution** that failed its sample check is kept too, marked as such; the job went on with a model-written reference solution.

**Replay** runs a failure's check again with the exact data that was kept: the reference solution against the oracle (or the official sample's output) on the kept input, the input validator on the kept input, a generator with the same subtask and case index, a program on the kept input, or the checker on the kept files. It runs 3 times (a compilation once), where the job's programs run, with the job's programs as they are now and the problem's current settings. Each replay shows:

- **Reproduced** (every run failed the same way), **Not reproduced** (no run failed), **Unstable** (the runs didn't all end the same way) or **Failed another way**, and each run's outcome.
- Whether it ran the programs that failed or the job's programs as they are now (a retry may have rewritten them: a replay then says whether they still fail on that input), and whether the problem's judging settings changed since.

A failure that isn't about one input (a wrong or slow program that wasn't rejected, the execution budget, the judging infrastructure) or a tutorial's code can't be replayed, nor one whose evidence expired or wasn't kept whole; for interactive and communication problems, only compilations and input validation are. Replays, retries, case-count approvals and tutorial corrections coordinate through durable SQL reservations (`ai_job_action`, with a 30-minute lease using database time): at most one replay runs at a time per job and per account (`AI_REPLAY_BUSY`), none while the job is queued or running, and retrying, approving scoring or correcting a tutorial while another action holds the job — or after the job's status, revision or problem changed — returns `AI_JOB_BUSY` (reload the job first). Reservations left behind for more than 30 minutes expire on the next admission: an abandoned replay shows **Interrupted** (`REPLAY_INTERRUPTED`), and a late worker verifies its unexpired reservation under the job lock so it can't overwrite a newer replay. Replays are recorded in the audit log, and a failure keeps its 5 latest.

Only the job's owner sees these, and only while they could still run the job: the AI and test data permissions, permission to modify the problem, and no explicit refusal of `ReadProblemData` (an explicit `ReadProblemData` **Deny** wins over every right to edit the problem, including for viewing failures, replaying a stored failure, and generating download links to its files, and is checked again right before each link is made; owner links last 120 seconds). An editor who was explicitly denied `ReadProblemData` can still open their own task page—seeing its state, times, counts, tutorials, translation suggestions, cancel and ordinary retry—with the notice **You may not read this problem's test data, so the job's data, programs, checks and failure details aren't shown here.** (everything that could show test data—data, programs, checks, failures, candidate, usage details and diagnostics export—is left out, and `ai/jobDetail` returns `testDataWithheld: true`). Protected validation cases—including any hidden sample pair whose input or output an AI task generated, whatever its name (the pair is still used for judging)—show only their safe status (**This validation case is protected, so its details aren't shown. They aren't sent to a model either.**): no summary, diff, preview, replay or downloadable artifact is shown, and nothing from them is ever sent to a model or exported (including in diagnostic exports and under the `model_visible` corpus policy). The evidence is kept for **14 days**; the summary stays 90 days without the data. Each kept artifact is at most 16 MiB (only the start of a larger one is kept, and it says so) and 64 MiB per failed run; a job keeps at most 256 MiB and 64 failures, and the whole site 2 GiB. When evidence couldn't be kept (the limits, a storage failure, or a judge machine older than protocol version 6), the failure says so instead of showing data.

The evidence is stored with the site's files, as temporary objects under `temporary/ai-evidence/` that the backend deletes when they expire, and the failures in the `ai_observation` table. On a `web` site, the judge machine uploads the evidence of a failed run before it reports the failure; a failure reported while the backend was restarting is the outcome the job takes when it runs again (the run isn't made again), or the cleanup every 10 minutes records it.

## My AI jobs

**My AI jobs** (on the import page, and the three latest on each problem) is a compact list of the signed-in account's own jobs (even for site administrators). Jobs that need you (`attention`) and the full `history` are fetched apart with independent value cursors (`(createdAt, id)` at 6-digit UTC microsecond precision, scoped to owner, section and optional problem filter, up to 100 rows per page and 50 by default), so a long history can't hide jobs needing attention and **Show older jobs** pages past 100 rows through the entire list without skipping or repeating rows when jobs change status or a cursor row is deleted. Each row shows the problem, the state, the current stage with how long it has run, the test data's publication status when present (**Generated test data:** *awaiting approval, not used for judging yet*, *used for judging now*, *replaced by other data since*, etc.), why it needs you, and one action (cancel, retry, or open the details). When jobs need you, the top of the list says how many, and **Show only these** lists just them (when the last attention item finishes, the view returns cleanly to the full list). Polling asks the server for changes once every two seconds (less often in a background tab), with one request at a time: it refreshes the head without discarding older loaded pages, merges rows by job ID, never lets an older answer replace a newer one, resets cursors when the account or problem filter changes, and restarts from the head if `INVALID_JOB_CURSOR` is returned.

## Job details

Each job has its own page, **/ai/jobs/ID**, starting with the back link **← My AI jobs** and the localized action name and problem title. For an import job whose draft problem has no display ID yet, an **Open private draft** button links straight to `/p/id/<problemId>`, even if later work is still running or blocked. Job ID, attempt number, engine (`graph` or `legacy`) and revision live under **Technical details**.

If the owner has an explicit `ReadProblemData` **Deny**, the page shows **You may not read this problem's test data, so the job's data, programs, checks and failure details aren't shown here.** and leaves out the live stream, data, programs, checks, failures, candidate panel, usage details and diagnostics export, while keeping state, times, counts, tutorials, translation suggestions, **Cancel** and **Retry failed step**. An administrator without access to the problem's content (after recent two-factor verification) sees a dedicated **AI job usage** view displaying *"You don't have access to this job's content, so only its usage is shown."* with only the usage table (or *"No usage was recorded."*).

### Progress and steps

Progress arrives automatically while the page is open, over a live event stream (`api/ai/v2/jobs/{id}/events`) with no need to refresh. When the stream is reconnecting or busy (for example after a temporary disconnect or stream limit), the page falls back to polling every 3 seconds while active (15 seconds in a hidden tab) and shows **Reconnecting. Showing the last progress.** Once a job is stable, it refreshes every 30 seconds while visible if a review, pause or publication is open. Older details (`Checks`, `Usage and history`, `Technical details`) load only when opened and update at most every 10 seconds while running. On `403`/`404` the page clears cached data and shows **This job is unavailable.**

The top section shows one status badge, the current activity (for example **Reading the problem**, **Planning cases**, **Cases ready**), measured counts when reported (**Cases generated {n} / {total}**, **Generation tasks {m} · Judge tasks {j}** when graph operations are active, and **Elapsed {time}**), and an ordered list of steps (marked **Done**, **Visited**, **Current**, **Next**, or **Stopped here**):

| Order | Step | What happens |
| --- | --- | --- |
| 1 | **Plan test data** | Queued, problem snapshot and test plan |
| 2 | **Write programs** | Writing and compiling the generator, reference solution, validator, checker and test targets |
| 3 | **Check answers** | Official samples, small-case differential checks and answer agreement |
| 4 | **Generate and check cases** | Input validity, coverage, case checks, final cases and saving the sealed dataset |
| Optional | **Your review** | Shown before activation when review is required or was visited |
| 5 | **Activate data** | Activating the dataset for judging |

For **import**, **tutorial**, **translation** or **metadata** jobs, a single named step is shown; for **all**, **Prepare problem** comes first (and **Write tutorial** when active), followed by the data steps.

Common status badges:

- **Waiting for the model**: the job is waiting for a model response (or model slot).
- **Waiting for a judge**: the job is waiting for judge capacity to compile or run programs.
- **Fixing a program**: the job is repairing a program after a check failed (prior failures appear under **Checks**).
- **Jobs paused by the site**: AI is paused in **Site management**; the job waits until it resumes (you can still cancel).
- **Your review**: a candidate dataset, allocation, scoring or repair decision is waiting for you below the steps.
- **Cancellation requested** / **Stopping** / **Cancelled** (or **Cancelled. Stop details unavailable.** for older jobs with no recorded stop facts).

Prepared cases are always shown separately from active judging data (**Cases in use {n}**, **Awaiting review. Not active.**, **Not active**, **Problem changed**, **Replaced**, **Discarded**, **Expired**, or **Activation unknown**).

### Retrying and cancelling

When a job has failed, the single suggested retry appears as the primary button (**Review retry** for continuing, **Check samples again**, **Rewrite reference solution**, **Approve new scoring**, **Repair {program}**, or **Redesign test data**). Any other allowed choices sit behind the **Other options** dropdown.

Choosing any option does **not** start work immediately. It opens **Review before retrying** inline with:

- **Keep** and **Repeat** (the steps reused vs rerun; **None** when empty);
- **This attempt may take up to {N} min.** when the job has a time limit (`attemptSeconds`); a confirmed retry gets a new time allowance within the site's ceiling, and work that no longer fits the remaining budget is refused before it is accepted (`AI_BUDGET_EXCEEDED`);
- **Expected new generations {min}–{ordinary}. Up to {max} with extra work.** (one number when both bounds match), plus **Pending requests {n}.** and **Reserved tokens {n}.** when positive;
- when `uncertain` requests exist (dispatches whose acknowledgement or outcome is unknown or expired), an initially unchecked consent checkbox: **{n} requests may already have been billed. I agree to pay for new generations.**

Click **Confirm retry** to queue the retry, or **Back** (or **Escape**) to dismiss. A job that hits its deadline or fails to renew its lease ends as failed (never shown as cancelled) and can be continued; a rejected initial test-data plan is generated again only when you retry on purpose, which costs one generation. **Approve new scoring** confirms the exact proposal shown and must be reviewed again if it changes. If the job or its basis changed meanwhile, the preview reloads and asks you to review again (**The job changed. Review again.**). If the reply was lost, the page checks the job first (**Checking whether the action took effect.**) before offering another attempt.

While a job is queued or running, **Cancel job** appears as a secondary button (on a failed job it reads **Stop retrying**). Confirming inline warns: **You cannot resume this job after cancellation. Active data stays in use. Sent requests may be billed.** Click **Confirm cancellation** (sending the revision shown) or **Back**. Cancelling stops local work and fences future publication, asks any running judge task to stop, and requests cancellation of unfinished background provider responses. A cancelled job cannot be resumed, active data already installed stays in use, and sent provider requests may still be billed; late provider information may still complete its costs without reopening the job. After cancellation, status lines track each part separately:

- **Local work stopped** once local execution is confirmed stopped;
- **Judge confirmed** only when the judge connection confirms termination (or the task had already finished); otherwise **Waiting for the judge**, **Judge lease expired without confirmation** or **Judge status unknown**;
- **Provider work resolved**, **Waiting for the provider**, or **Provider status unknown. Charges may apply.**;
- **Cleanup complete** and **Usage settled** (or **Usage pending**).

For legacy detail compatibility, review panels (**Generated test data**, allocation review, scoring review, **Translation suggestions** linking to `/p/.../edit?suggestions=<jobId>`, tutorial binding and **Repairs**) continue to appear above the closed sections when applicable. Clicking a repair choice opens the same inline **Review before retrying** confirmation.

### Closed sections and working-file retention

Below the decision and result panels sit four sections, all closed by default and loaded only when opened:

1. **Checks**: aggregate counts (**Cases checked {n}**, **Small-case comparisons {n}**, **Incorrect solutions detected {n} / {total}** and agreement **Agreed** / **Disagreed** / **Unknown**), followed by coverage, judging and run summaries, evidence and **Failure details**. On failure, **View checks** near the top expands and focuses this section.
2. **Saved files**: up to 128 saved working files (**Showing the first 128 entries.** when truncated) with role, revision (`Revision {n}`), size when known, status (**Saved**, **Legacy record**, **Expired**, or **Unavailable**) and explicit expiry date (`Kept until ...`) if set. Raw identifiers and hashes are hidden by default. Working files on graph jobs are kept for **`LLMOJ_AI_ARTIFACT_RETENTION` days** (default **30 days**) after the job settles; operations, sessions and event history are kept **30 days**, and retryable failures remain pinned until retried or abandoned. When retired, this section shows **Working files expired.**
3. **Usage and history**: **Generation requests**, **Result polls**, **Input tokens**, **Output tokens**, **Usage unreported**, and **Reserved tokens** (with **Only reported usage is counted.**), setback counters, per-role usage metrics, provider cancellation rows (with **Ask the provider to cancel again** when a cancelled job still has unfinished provider work), and the **Timeline** (nesting dispatch entries inside their parent step until expanded).
4. **Technical details**: job ID, attempt, engine (`graph` or `legacy`), revision, update time, problem type, compiler and limits table, program revision, final data size, failed provider requests (HTTP status, safe code, request ID), grouped verification **receipt counts** (**Passed**, **Failed**, **Inconclusive**, **Fresh** for `build`, `run`, `comparison`, `operation`, `storage`, `qualification`, `final` — do not sum across kinds), **Measurements** (loading `includeSpans: true` only when expanded), and the admin-only **Export diagnostics** button.

Older graph jobs keep the exact `generation`, `revision`, `budget` and `timeline` guarantees described in [Job evidence and cost](#job-evidence-and-cost) and [Deployment identity and diagnostics](#deployment-identity-and-diagnostics).

## Solve and verify

**Solve and verify** writes and checks a C++17 solution for a problem; **Verify existing solution** checks C++17 code you paste or upload. Neither changes the problem, its statement, its test data or anything published.

- **Supported problems:** **Traditional** batch problems with a declared built-in comparator, uniform limits, no private source files and inline public samples (sample-only checks need at least one public sample), plus **Interaction** (standard I/O) and **Communication** (two fresh sequential processes, optionally with a C++ grader and callbacks) problems; see [Interactive and communication problems](#interactive-and-communication-problems). **Verify existing solution** accepts nonempty UTF-8 source up to **256 KiB** without NUL bytes.
- **Where to find them:** open a problem's **AI assistance** panel and look under **Run a step**. **Solve and verify** and **Verify existing solution** appear for **Traditional**, **Interaction** and **Communication** problems when you have `UseAi` permission and a site administrator has enabled `LLMOJ_AI_AGENT_ENABLED=1` (`serverPreference.misc.aiSolutions`).

### Starting a run

Save the problem first (**Save the problem first.**). Opening **Solve and verify** or **Verify existing solution** shows a dialog before anything is paid for:

- **Privacy:** **The provider receives the statement and public samples.** For **Verify existing solution**, **The judge runs your code. The model never receives it.** (Your code is tested on a judge and never sent to the model or the independent checker.)
- **Estimate:** shows the number of public samples and independent comparisons, expected generations and maximum (for verify: **A compile or sample failure may need no model call.**), and an upper-bound cost estimate at current prices—or **Cost unknown. Provider charges may apply.**
- **More options** (closed by default):
  - **Check samples only** (`Solve and verify` only): skips the independent session (**Independent comparisons will be skipped.**). Requires at least one public sample.
  - Optional tighter limits: **Generation limit**, **Time limit (minutes)** and (when site prices exist) **Spending limit**. Leave them blank to inherit the displayed ceilings.
  - Read-only summary of each role's model, mode (**Tool calls** or **One action at a time**), retention, execution pool (**Local** or **Judge pool**), retention days and link to **AI settings**.
- Click **Start solving** (or **Start checking**) to confirm that exact scope. If the reply is lost, click **Check creation**: it checks the same request ID without creating a second job.

### Progress and independent checks

On `/ai/jobs/ID`, solution jobs show three steps instead of the five data steps:

1. **Write solution** (or **Read solution** for verify)
2. **Compile and check samples**
3. **Check answers independently** (shown when independent checks are in scope)

Counts show `{t} turns · {u} tool calls · {c} checks`, plus `{r} repairs`, **Compiled**, `{n} public samples passed`, and `Independent comparisons {n} / {total}`. Active states read **Saving result**, **Waiting for the model**, **Waiting for a judge**, or **Repairing and rechecking**.

For independent checks, the candidate solution and the **Independent check** session are written at the same time by separate sessions. If the solution fails the public examples, only the solution is corrected and the independent answer is kept. The **Independent check** session sees **only** the public statement, public samples and optional owner reading—never the candidate solution or your uploaded code. It writes its own brute-force oracle, small generator and input validator, then compares answers on legal small cases. Passing requires agreement on every case and at least `max(8, ceil(cases / 2))` distinct token sequences (whitespace differences alone do not count as distinct).

### Results, counterexamples and unclear statements

| Result | Meaning |
| --- | --- |
| **Solution passed the selected checks** | Passed either **Passed independent small-case checks** (**A separate session computed small-case answers without seeing this solution.**) or **Passed public samples only**. **Official data was not checked. Errors may remain.** It is not a mathematical proof and does not prove provider independence or full-size performance. |
| **Counterexample found** | A failing input was found (the smallest minimized witness is shown first, with **Input**, **Expected output**, **Actual output** and **Compiler message**). On verify, this is a completed finding. |
| **Compilation failed** | The code failed to compile (interrupted builds are reported as inconclusive, not as a code error). |
| **Your review is needed** | Stopped for your decision: **The two solutions could not confirm each other. Check the answers.** (disagreement labels the other side **Other output**), **Repeated runs gave different results.**, **Repairs stopped. Review the code.**, **Too little evidence to decide.** (including too few distinct inputs), or **Question about the statement**. |

When a model writes **Solution explanation** and **Complexity** inside **Checks**, they are labeled **Model-written, unproven.** (and warn **The explanation covers an earlier version. Check it again.** if the code changed after they were written).

If the job stops with **Question about the statement**, choose an option under **Choose a reading** and click **Solve again with this reading**. You can edit **Reading for this solve** (up to 512 characters). **The models will receive this reading. The new job is billed separately. The statement stays unchanged.**

The four closed sections match other jobs:

1. **Checks**: summary counts, **Solution explanation** / **Complexity**, current checks and folded **Earlier checks**.
2. **Saved files**: **Solution changes** (candidate-only diffs tied to failing check numbers) above the saved-file inventory.
3. **Usage and history**: token budget plus **Sessions**, **Operations**, **Judge assignments**, **Launches**, **Comparisons**, **CPU time**, **Execution bytes**, **Stored size** and **Cost** (**Unknown** when incomplete or unpriced).
4. **Technical details**: job ID, engine (**Autonomous solution development**), receipts and diagnostics.

There is no in-place retry on a finished or failed solution job; start a new run from the dialog if you want more paid work. Working files follow `LLMOJ_AI_ARTIFACT_RETENTION` (default **30 days**; failed standalone jobs follow the same retention subject to safety pins). After expiry, **Working files expired. Only the result summary remains.**

### Next actions after a pass

A completed pass with a digest offers:

- **Download solution**: downloads `solution.cpp` after rechecking your session and permissions (aborts immediately on sign-out or account change).
- **Use as reference and generate data**: opens a separate paid candidate test-data job (**Case count (5–1000)**, default `20`; **Data generation can incur additional charges.**; **Generate candidate data**). **Prepare candidate data first. The reference and data take effect together only after approval.** Only approving the resulting candidate installs the reference and data on the problem.

## Verified test data and helper programs

When `LLMOJ_AI_AGENT_ENABLED=1` (`serverPreference.misc.aiSolutions`, the same switch as **Solve and verify**) and you have `UseAi` and `GenerateTestdata`, **Traditional** problems show four additional actions under **Run a step** in **AI assistance**:

| Action | What it does |
| --- | --- |
| **Generate official data** | Writes data and programs, checks them with independent sessions, and stages a candidate. Nothing takes effect before you approve it. |
| **Strengthen existing data** | Checks which defects the present data catches and proposes cases to add or replace (**Total cases (5–1000, may be left empty)**; defaults to the current count plus 4 per subtask, capped at `1000`). The present data stays as it is until you approve. |
| **Check or generate a validator** | Checks an existing validator without rewriting it, or writes a draft when none exists. The problem stays unchanged. |
| **Check or generate a checker** | Checks an existing checker without rewriting it, or writes a draft when none exists. The problem stays unchanged. |

Unlike the ordinary **Test data** step, these jobs use separate sessions that do not see each other's programs (solver/generator/validator vs. independent oracle/small generator vs. alternative solution), enforce positive and negative example controls, and always require owner approval before replacing active data. With `LLMOJ_AI_AGENT_ENABLED=1`, the work uses up to six smaller requests across three separate author sessions: five run at the same time (solution and input validator; generator; oracle, small generator and examples; wrong or slow solutions and targets; alternative solution), and blind labels run as a separate small request as soon as the oracle finishes. Small jobs and tight limits use fewer combined requests. So a typical run needs **two** model requests for a solution and usually **up to six** for data; more are used only for corrections, a source review, or discovering subtasks. An existing helper program is only checked, never rewritten (**An existing program is only checked, never rewritten. Without one, a draft is written. The problem stays unchanged.**); generated drafts are shown as text to download and upload yourself, and existing authored Self Eval recipes and referenced files are never overwritten (proposal sources and recipes use managed filenames).

- **Optional examples (`Examples you have checked (optional)`).** Collapsed and empty by default. Click **Add examples for a subtask** to supply **Legal input**, **Boundary input**, **Invalid input** (**Flexible whitespace** or **Strict format**), **Correct answer**, **Another valid answer**, and **Wrong answer** for any subset of subtasks. Public samples and independently written examples are used anyway; your own examples take precedence, are run against all solutions, and **are never sent to a model** (up to **65,536 bytes** per example, **1 MiB** total). Under **More options**, you can also enter up to **10** **Submissions to compare before the data is used (optional, up to 10)**.
- **Independence, partial credit, and defects.** An example claimed by one AI session (including whitespace labels) counts only when another blind session agrees; otherwise it is marked disputed for your review. Only a **zero score** counts as a wrong-answer witness (**partial credit is not detection**). Official small trials require majority agreement with no answer over **90%**, and answer variety is counted by meaning rather than raw text. Deterministic mutations are separate diagnostics (**Small changes to the reference (a hint only)**), never substitute witnesses. A wrong or slow solution that is unusable as a test target is replaced once, and the report names the reason (`Incorrect solution {n} is unsuitable: {reason}`): **it nearly always gives the same answer**, **it's right about one single answer only**, **it's wrong on every small input**, **it's meant to be slow, but it's wrong on a small input**, **it crashes or exceeds a limit on a small input**, or **the public samples already catch it**. Credited challenge authors are blind to the solution; a defect family counts as covered only after an independent control of that family (otherwise the table notes **(type of defect not confirmed)**), and families without a confirmed realistic target are listed under **Not covered, for want of a realistic wrong solution:** (`uncoveredFamilies`).
- **Limits.** Each private control assignment permits up to **256** distinct controls, a **6 MiB** serialized plan, **8** programs, **256 KiB** per source, and **300 seconds**.
- **Steps for helper jobs.** On `/ai/jobs/ID`, validator and checker jobs show four steps: **Read problem**, **Write programs**, **Check examples**, and **Save result**.
- **Reading the Verification report.** The headline shows **Verification passed**, **Verification failed**, or **Insufficient evidence. Review required**. If two solutions look too alike, a warning reads **The solutions look alike. Please review them.** (similarity triggers review; it is not proof). While unpublished, the report notes **The problem's present data is unchanged.** Failed or open checks appear first; passed checks are collapsed into a closed list (for example, **20 checks passed**).
  - **Evidence sources** per check: **public samples**, **derived examples**, **independently written examples**, and **your own examples**.
  - **Coverage table:** **Subtask**, **Cases**, and **Distinct inputs**.
  - **Defect table:** **Defect**, **Detected**, **Survived**, and **Untested**. **Untested** is never a pass.
  - **Changes to the present data** lists losses and unknowns first: **Lost detection**, **Untested combinations**, **Still not detected**, **Newly detected**, **Added cases**, **Replaced cases**, and **Removed cases**.
- **Repairing a failed draft (`Repair this file`).** Only eligible failed roles (`validator`, `checker`, `generator`, or `solution`) from a retained, attributable draft of the same owner and unchanged problem show a **Repair: {role}** button (currently controls on standalone validator/checker drafts and compile failures on package solution/generator drafts). Repairs rewrite only that one file, keep the original job's goal, checks, comparison selection, baseline and reviewed controls, restore unchanged files by digest, verify independent origins against the original job, and re-run every check; other failures and author-owned programs stay in review without rewriting.

## Interactive and communication problems

Under the same `LLMOJ_AI_AGENT_ENABLED=1` switch (`serverPreference.misc.aiSolutions`), **Interaction** (standard I/O) and **Communication** (two fresh sequential processes, optionally with a C++ grader and callbacks) problems show **Solve and verify** and **Verify existing solution** (with `UseAi`), plus **Generate official data** and **Check or draft the helper** (when you also have `GenerateTestdata`) under **AI assistance** → **Run a step**.

- **Unsupported setups:** **Simultaneous roles and scores across cases are unsupported.** Shared-memory interactors and custom protocol checkers are also unsupported.
- **Optional protocol details (`Protocol details (optional)`).** Nothing has to be declared: this section stays collapsed and blank by default, and **Public sample inputs are the starting states, and the rest comes from the problem's settings and statement.** When you supply a contract, framing, bounds or permitted messages, the preview re-checks them (an absent or incomplete contract adds one counted extraction step: **Extracting the protocol uses one generation.**). Communication problems show two ordered sections: **First program (sender)** and **Second program (receiver, in a fresh process)**.
  - **Framing:** **One message per line** (`line`) or **Length first, then the content** (`length`).
  - **Bytes per message, at most** (default `16384`), **Smallest integer in a message**, and **Largest integer in a message**.
  - **Query limit (0–240)**, **Query word** (default `?`), and **Answer word** (default `!`).
  - **Messages this program may receive:** one per line in order, with ` | ` between alternatives (for example `0 | 1`). Never include hidden data or dialogue.
  - Before anything is spent, the preview lists what stays unchecked. Without an example to run, it says: **There's no example to run. Only compiling with the problem's interface is checked. Nothing is simulated or verified independently.** When compulsory source checks are on, these jobs include the source step and are refused at preview without a configured search (`SEARCH_NOT_CONFIGURED`).
  - Anything left undeclared or skipped beyond the check budget that could not be checked is listed under **Not checked:** (**information flow**, **legality of queries**, **number of queries**, **messages that aren't numbers**, **numbers out of range**, **simulation**, **independent verification**, **malformed messages**, and **malformed messages in N examples**). **The helper judges what isn't declared, and the report names what wasn't checked.** Unchecked items never count as passed.
- **Existing helpers and data.** **An existing program is only checked, never rewritten. Without one, a draft is written. The problem stays unchanged.** Generated interactor or manager drafts appear as plain text to download and upload yourself; generated test data always requires candidate review before activation.
- **Reading the `Protocol` report.** A separate session writes a second simulator without seeing the candidate solution or the problem's helper:
  - **Both simulators agree.**: both passed or agreed independently (`agreement: "agree"`, `assurance: "independent"`).
  - **The simulators disagree. Review the protocol.**: conflicting results require your review.
  - **Only the problem's helper ran. Independent verification is missing.**: weaker author-only result, not independently verified.
  - Failed or open checks appear first with the attributed side (**Solution**, **Interface**, or **Both sides**) and cause (compilation, missing/extra/wrong-signature/wrong-owner symbol, own `main`, missing callback, wrong message format/length, unflushed output, deadlock, livelock, too many or illegal queries, unauthorized information flow, early exit, **The helper failed. The solution is undecided**, accepted malformed message, wrong answer, or time/memory limit). A helper failure is never blamed on the solution. Passed checks are collapsed into a closed list (for example, **33 protocol checks passed**).
  - **Message history** lists only **Direction** (**Solution → helper** or **Solution ← helper**), message kind, **Time** (rebased per role in `ms`) and **Bytes**. **Message contents and private state are left out.** When truncated, it notes **Some messages aren't shown.** (up to 64 events per check; earlier checks beyond the report cap are counted separately).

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

With the default order of work, a job publishes its tutorial before its test data; with *Qualify first*, it makes and checks the test data first and finishes the tutorial around the checked programs. A tutorial-only job needs an active, compatible verified reference program that matches the problem. In a job that does several steps (such as an import or complete authoring), a tutorial without any usable reference is left out with the warning `TUTORIAL_REFERENCE_UNAVAILABLE` instead of stopping the job. While making the test data, a job runs the tutorial's C++ code on the official samples as the reference solution; code that fails is set aside for a separate, model-written reference solution, which a repair may replace again. Each tutorial (题解-AI and Tutorial-AI) carries an assurance label on both the job page and the tutorial page:

- **Code untested** (`untested`) or **No code** (`no-code`): the code hasn't been checked, or no runnable C++ program was found;
- **Code passed samples** (`sample-tested`): passed the official samples, not verified with the test data in use;
- **Code independently verified, awaiting activation** (`independently-verified`): passed independent verification on a pending candidate that isn't active yet;
- **Active reference** (`active`): the reference solution that the test data in use was made and checked with;
- **Active reference, not independently verified** (`data-tested`): tested on the installed problem data without a second independent program (for example, interaction or communication problems; never shown for a pending candidate);
- **Superseded** (`superseded`): the test data in use was made with another reference solution;
- **Code rejected** (`rejected`): failed validation (see **Failure details**).

Beside every label, the site always states: **Code tests do not prove the explanation.** The label reflects the code currently shown: when the code changes, it resets until checked again.

When a tutorial's code was rejected or set aside and the job completed with that reference currently installed for judging, **Use the reference solution's code in the tutorials** opens an inline confirmation (**Replace the code and revise the explanation, preserving each discussion and its visibility.** with **Correct the tutorials** and **Cancel**). It puts exactly that program in both tutorials, revises the explanation where it describes another algorithm, and updates the same discussions (same links, titles and visibility). Nothing else of the job runs again; a rewrite that doesn't show exactly the reference solution changes nothing, and correction stops if the installed reference changes meanwhile. If somebody edits the tutorial's title or text while the AI rewrites it, the current text stays and the task reports `DISCUSSION_CHANGED_DURING_AI`. A problem judged with named files can't take this correction while its reference solution reads standard input and output.

Publishing official data for a traditional problem also saves the make.cpp, std.cpp and input validator that produced it, for later NOI / OI contests with [Self Eval](Self-Evaluation.md). In **Configure Self Eval**, **AI: generate official data and Self Eval programs** runs the test data action and uses the manager's own AI configuration and permissions. Self Eval runs that generator and validator with the time and memory limits the job checked them with.

## Sources

[ai.dto.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai.dto.ts), [ai.types.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai.types.ts), [ai-provider.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-provider.ts), [ai-admission.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-admission.service.ts), [ai-responses.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-responses.ts), [ai.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai.service.ts), [ai-workflow.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-workflow.service.ts), [ai-job-coordinator.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-job-coordinator.service.ts), [ai-artifact-publisher.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-artifact-publisher.service.ts), [ai-crypto.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-crypto.ts), [ai-testdata-quality.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-testdata-quality.ts), [aiQuality.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/aiQuality.ts), [aiRunner.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/aiRunner.ts), [aiEvidence.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/aiEvidence.ts), [ai-evidence.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-evidence.service.ts), [ai-observation.ts](https://github.com/houyhlouis/LLMOJ/blob/main/packages/judge-protocol/src/ai-observation.ts), [ai-session.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-session.ts), [ai-tutorial-binding.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-tutorial-binding.ts), [cancelScope.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/cancelScope.ts).

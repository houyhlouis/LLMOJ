# AI 环境与固定限制

简体中文 | [English](AI-Environment.md) | [Wiki 首页](Home.md) | [AI](AI.zh-CN.md) | [环境变量](Environment.zh-CN.md) | [评测配置](Judge-Configuration.zh-CN.md)

本页面向服务器管理员：介绍 AI 功能使用的目录、密钥和 socket，以及它们的固定限制。每位用户的服务商、密钥、模型、输出上限和任务数量都在 **AI API 配置** 页面设置（见 [AI](AI.zh-CN.md)）；`OPENAI_API_KEY` 之类的环境变量不能代替它。全站的暂停和预算在 **网站管理** 中设置（见 [AI](AI.zh-CN.md#站点限制)）。

## 环境变量

安装器会在服务的 systemd 单元中按你的安装目录设置这些变量；下面的默认值只在变量缺失或为空时使用。

| 变量 | 读取者 | 默认值 | 用途 |
| --- | --- | --- | --- |
| `HYHOJ_AI_STATE_DIR` | 后端 | `/opt/LLMOJ/data/ai` | 存放 `master.key`、`two-factor.key` 和 `dataset-v1.key`。只要数据库中还有用它们加密的数据，就绝不能删除或替换密钥 |
| `HYHOJ_AI_GENERATED_DIR` | 后端 | `/opt/LLMOJ/data/ai-generated` | 后端读取 AI 任务结果的目录。必须与本机 `judge.yaml` 中的 `aiGeneratedDirectory` 一致 |
| `HYHOJ_AI_SAMPLE_INPUTS_DIR` | 后端和评测机 | `/opt/LLMOJ/data/ai-sample-inputs` | 交给 AI 任务的私有样例和输入文件。两个服务必须使用同一个目录 |
| `HYHOJ_AI_RUNNER_SOCKET` | 后端 | `/opt/LLMOJ/data/judge/ai-runner.sock` | 本机 AI 任务的 socket。必须与本机 `judge.yaml` 中的 `aiRunnerSocket` 一致 |
| `LLMOJ_AI_EXECUTION` | 后端 | 自动 | AI 任务在哪里运行程序：`local`（本机 AI 任务的 socket）或 `judges`（评测队列，由声明质量策略 2 和回执版本 1 的判题协议 9 评测机运行；见[分布式评测](Distributed-Judging.zh-CN.md#ai)）。未设置时，socket 存在则为 `local`，否则为 `judges`。评测机生成的文件在发布前先下载到后端的 `TMPDIR`（`data/tmp`），每个任务最多 8 GiB |
| `HYHOJ_ARCHIVE_WORK_DIRECTORY` | 后端 | `/opt/LLMOJ/data/backend-archives` | 压缩包的临时空间，包括检查中的 AI ZIP 附件、题目测试数据 ZIP 和题目包 |
| `HYHOJ_AI_PRIVATE_HOSTS` | 后端 | 无 | 在[站点管理中批准的地址](AI.zh-CN.md#账号可以使用哪些地址)之外，为所有账号批准的主机，用逗号或空格分隔，可带端口，例如 `llm.lan, 10.0.0.5:8000, [fd00::5]:8080`。建议使用站点管理：无需重启，并能看到谁在使用哪些地址 |
| `LLMOJ_AI_TRACE_RETENTION` | 后端 | `7` | AI 耗时追踪批次在 `ai_job_event` 中保留的整天数（`1`～`90`）。非整数或超出范围的值会在启动时报错（输出变量名）并停止启动。见[耗时追踪与价格表](#耗时追踪与价格表) |
| `LLMOJ_AI_PRICE_TABLE` | 后端 | 无 | 可选的 JSON 价格表，用于根据服务商报告的 token 和检索额度计算估算费用。见[耗时追踪与价格表](#耗时追踪与价格表) |
| `LLMOJ_AI_ENGINE` | 后端 | `legacy` | 在任务入队时选择 AI 执行引擎：`legacy`（默认）或 `graph`。`graph` 仅用于具备 `dispatch` 能力、关联题目且不要求强制原题检索的传统题直接 `testdata` 任务；其余任务仍使用 `legacy`。已有任务始终沿用入队时记录的引擎 |
| `LLMOJ_AI_ARTIFACT_RETENTION` | 后端 | `30` | `graph` 任务结束后工作文件的保留天数（`1`～`3650`）。操作、会话和事件记录固定保留 30 天 |
| `LLMOJ_AI_WORKSPACE_QUOTA` | 后端 | `268435456` | 每个 `graph` 任务的工作区字节配额（默认 256 MiB） |
| `LLMOJ_AI_AGENT_MAX_TURNS` | 后端 | 类别默认值 | 可选的额外站点轮次上限（`1`～`100000`）；省略时沿用类别默认值。同时受 **网站管理** 中 **每个任务的模型和搜索请求数** 约束 |
| `LLMOJ_AI_MAX_JOB_SECONDS` | 后端 | 类别默认值 | 可选的额外站点总时限上限（秒，`1`～`604800`）；省略时沿用类别默认值 |
| `LLMOJ_AI_AGENT_MAX_TOOL_CALLS` | 后端 | 类别默认值 | 可选的额外站点工具/评测/校验操作上限（`1`～`100000`）；省略时沿用类别默认值 |
| `LLMOJ_AI_PROVIDER_RETENTION` | 后端 | `background` | 服务商数据保留的站点上限：`none`、`continuation` 或 `background`。用户可选择更严格的级别 |
| `LLMOJ_AI_TASK_BUDGETS` | 后端 | `{}` | 可选的 JSON 对象，按任务类别（`solve`、`data`、`complete`、`verify`、`repair`、`extraction`、`metadata`、`difficulty`、`tutorial`）覆盖默认上限 |
| `LLMOJ_AI_AGENT_MAX_CONTEXT` | 后端 | 类别默认值 | 可选的额外上下文长度上限（默认 `32768`，独立任务 `49152`）；省略时沿用类别默认值 |
| `LLMOJ_AI_AGENT_ENABLED` | 后端 | `0`（关闭） | 设为 `1` 后在 `/api/ai/v2/estimate` 和 `/api/ai/v2/jobs` 开启**求解并验证**与**验证已有解法**。`getSessionInfo` 仅以只读字段 `serverPreference.misc.aiSolutions` 返回 |
| `LLMOJ_AI_VERIFICATION_POLICY` | 后端 | `default` | `default` 允许独立核对或仅检查样例；`independent` 强制要求独立核对会话 |
| `LLMOJ_AI_URL_IMPORT_JUDGES` | 后端 | 空（未启用） | 允许[通过链接导入题目](AI.zh-CN.md#权限与任务)的网站列表，逗号分隔：`atcoder`、`codeforces`、`luogu`、`qoj`、`uoj`。为空时不显示该来源。未知或重复名称会报错并阻止启动（指出变量名）。见[题目链接导入](#题目链接导入) |

这些都是绝对的文件系统路径，不是 URL。设置它们不会移动已有数据，也不会修改另一个服务的配置；`HYHOJ_ROOT` 在运行时不会改变它们。

模型和搜索请求由后端发出；设置了 `LLMOJ_AI_URL_IMPORT_JUDGES` 时，后端在链接导入预览期间还会直接向已启用网站及其 `robots.txt` 发起 HTTPS 请求（见[题目链接导入](#题目链接导入)）。本机评测机负责编译和运行生成的程序。只有 `all` 模式有本机 AI 任务：远程评测机会关闭它，`web` 站点则没有，而是把 AI 运行任务交给远程评测机。见[分布式评测](Distributed-Judging.zh-CN.md)。

### 题目链接导入

`LLMOJ_AI_URL_IMPORT_JUDGES` 接受 `atcoder`、`codeforces`、`luogu`、`qoj`、`uoj` 中以逗号分隔的子集（默认为空，因此不提供 **题目链接** 来源）。未知或重复名称会阻止后端启动并指出 `LLMOJ_AI_URL_IMPORT_JUDGES`。修改后需重启 `libreoj-backend`。启用前请先阅读目标网站的使用条款，并在所有后端副本上按相同配置逐个启用。

- **关闭网站：** 移除某个网站并重启后，将停止该网站的新预览和确认（`URL_UNSUPPORTED` / `judge_disabled`）；已受理的任务保留其快照并继续执行。
- **出站连接：** 仅直连已启用网站主机（`atcoder.jp`、`codeforces.com`、`www.luogu.com.cn`、`qoj.ac`、`uoj.ac`）的 HTTPS（`443`）及其 `/robots.txt`，使用 `User-Agent: LLMOJ-Import/1.0`，不使用代理（`agent: false`），每次使用独立套接字并严格校验证书，不跟随重定向。同时解析并固定 A 与 AAAA 记录；只要包含任何非公网地址即拒绝，且没有私网例外。
- **限制与缓存：** 每次预览总时限 **10 秒**（含未缓存的 `robots.txt` 请求），传输和解压后响应体均不超过 **2 MiB**（页面须为 UTF-8 `text/html`，`robots.txt` 须为 `text/plain`，支持 `gzip` 或 `identity`）；每个账号 **1** 个并发、**10 次/分钟**（`ai:url:account:<userId>`）；每个网站 **2** 个并发、**30 次/分钟**（`ai:url:host:<host>`）；上游返回 `429`/`503`（带 `Retry-After`）时冷却，默认 **60 秒**（限制在 `1`～`3600` 秒，`ai:url:host:<host>:cooldown`）。`robots.txt` 在进程内存中缓存：含 `disallow` 或获取失败时 **3 分钟**，全部允许时 **24 小时**。
- **人机验证：** 网站随时可能对自动请求返回人机验证或拦截页。此时导入会以“该网站不允许自动读取此页面。”（`URL_ACCESS_DENIED` / `blocked`）停止，LLMOJ 不会绕过这类检查。

## 工作流开关

以下可选的后端环境变量控制 AI 提示词裁剪、分派指标与试点执行路径。每个开关**只接受 `0` 或 `1`**；其他任何取值，以及任何未知的 `LLMOJ_AI_*` 变量名（测试专用的 `*_TEST_DB_CONFIG`、`LLMOJ_AI_BENCHMARK_*` 与 `LLMOJ_AI_LIFECYCLE_TEST_SCHEMA` 除外），都会在启动时报错（消息指出变量名）并**阻止后端启动**。它们在新任务入队时读取并快照写入 `job.input.features`，因此修改后需要重启 `libreoj-backend`，且不会改变已排队或正在运行的任务（每个任务始终保留入队时的引擎、执行方式、策略、开关和上限；角色与任务偏好只能收紧上限）。依赖 `LLMOJ_AI_DISPATCH_IDENTITY` 的凭据功能在其关闭时也会保持关闭。多进程或多实例部署请保持所有后端工作进程设置一致；回滚到较早版本前，请先让启用了试点开关的任务完成。

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `LLMOJ_AI_DISPATCH_IDENTITY` | `1`（开启） | 为每次逻辑模型操作记录不可变的分派标识，将后台响应断线恢复绑定到原服务商/账号/模型，并在任务上记录分角色 `metrics`。`LLMOJ_AI_DEPENDENCY_RECEIPTS` 和 `LLMOJ_AI_SHARED_QUALIFICATION` 依赖此项开启 |
| `LLMOJ_AI_PROJECT_PROMPTS` | `1`（开启） | 按角色裁剪提示词，并在各阶段间复用规范化的任务契约摘要 |
| `LLMOJ_AI_AUTHORING_RECOVERY` | `1`（开启） | 开启派发标识后，普通出题任务可使用新版初始计划与限次修正。已保存的设置保持不变。缺少此开关的旧任务因 `INVALID_TEST_PLAN`、`INVALID_GENERATED_CODE` 或 `AI_NOVEL_TARGET_REQUIRED` 失败时，可在用户明确重试后启用恢复。设为 `0` 则新任务及上述重试均不再启用。 |
| `LLMOJ_AI_GROUP_SCORING` | `1`（开启） | 同时开启派发标识和出题恢复时，新任务使用含分组计分、依赖、分组限制和适配函数交互的计划。已有任务保留原版本。 |
| `LLMOJ_AI_TUTORIAL_REVISION` | `1`（开启） | 同时开启派发标识时，新任务可在预算内针对未通过事实检查的语言修正一次。 |
| `LLMOJ_AI_TUTORIAL_SCORING` | `1`（开启） | 将当前实际生效的子任务计分事实传入题解生成与修正，并在发布前校验中英文题解是否矛盾 |
| `LLMOJ_AI_COMPACT_CALIBRATION` | `1`（开启） | 使用紧凑的全锚点 Codeforces 难度校准表 |
| `LLMOJ_AI_CALIBRATION_SHORTLIST` | `0`（关闭） | 按分数段检索候选短名单进行难度校准的试验开关（与 `LLMOJ_AI_COMPACT_CALIBRATION` 相互独立） |
| `LLMOJ_AI_BOUNDED_SOURCE_REVIEWS` | `1`（开启） | 在固定 UTF-8 字节预算内对原题核对片段排序去重，并记录否定判定的证据摘要 |
| `LLMOJ_AI_SOURCE_REVIEW_BYTES` | `49152` | 单次原题核对（含系统指令）的 UTF-8 字节预算（`8192`～`131072`，无效值会在启动时报错并指出变量名） |
| `LLMOJ_AI_WHOLE_PROGRAM` | `1`（开启） | 使用 `-fwhole-program` 编译独立的 AI GCC `testlib.h` 数据生成器与输入校验器，并在传统题发布前执行不带 `-fwhole-program` 的纯链接检查（`-O0 -D__OPTIMIZE__=1 -U__NO_INLINE__ -D_FORTIFY_SOURCE=3`；需要评测机声明 `wholeProgram` 与 `selfEvalProbe`）。入队时设为 `0` 可保留原有编译选项 |
| `LLMOJ_AI_BUILD_RECEIPTS` | `1`（开启） | 编译准入返回绑定源码、依赖、头文件、ABI、选项、角色和运行环境的不可变构建凭据（`ai_verification_receipt`）。设为 `0` 时保持无构建凭据的旧版行为 |
| `LLMOJ_AI_DEPENDENCY_RECEIPTS` | `0`（关闭） | 仅重生成标程（`std`）时通过可核验的依赖凭据复用兼容的独立质量验证程序（需要 `LLMOJ_AI_DISPATCH_IDENTITY=1`） |
| `LLMOJ_AI_VERIFICATION_RECEIPTS` | `1`（开启） | 按不可变输入和执行身份复用已确认的正确性观测，绝不复用时间、内存、受保护样例或独立的 64 组最终验证（需要 `LLMOJ_AI_DISPATCH_IDENTITY=1` 和构建凭据）。设为 `0` 时保持旧版行为 |
| `LLMOJ_AI_SHARED_QUALIFICATION` | `1`（开启） | 在兼容运行器上对传统题在一次共享预检操作中验证错误与过慢候选程序，并对超时/超内存证据做二次确认（需要 `LLMOJ_AI_DISPATCH_IDENTITY=1`）。设为 `0` 时改回逐个预检 |
| `LLMOJ_AI_DEVELOPMENT_CASES` | `16` | 不同的合法开发阶段抽样数（`16`～`64`；无效值会在启动时报错并指出变量名）。每子任务至少 2 组的下限可能会提高预算 |
| `LLMOJ_AI_DATASET_SEEDS` | `1`（开启） | 开启每个任务独立的确定性私有数据集根种子（`ai_dataset_seed`，由 `dataset-v1.key` 加密）和无熵的 `testlib` `registerGen` v1 生成器规则。灰度期间设为 `0` 可为新任务保留旧版随机熵策略 |
| `LLMOJ_AI_REQUIRE_VERIFIED_PROVENANCE` | `0`（关闭） | 设为 `1` 时全站均须核实原题来源后才可发布测试数据（`AI_PROVENANCE_POLICY`），覆盖个人 `sourcePolicy` |

**启用与退回 `LLMOJ_AI_ENGINE=graph`。** 启动新版后端前须先应用增量表结构（`deploy/ai-operation-schema.mjs`）；在本机工作进程上启用 `graph` 前，须先部署支持 `operationWorkspace=1` 的评测机（并升级全部网关以获得持久化的远端停止确认）。`LLMOJ_AI_ENGINE=graph` 仅作用于新入队、具备 `dispatch` 能力、无强制原题检索的传统题直接 `testdata` 任务；导入、组合、非传统题及未记录引擎的任务均保留在 `legacy`，修改环境变量不会切换已有任务。如需停止接收新 `graph` 任务，请在所有后端工作进程将 `LLMOJ_AI_ENGINE` 设为 `legacy`（或移除）并重启 `libreoj-backend`。回滚到不支持 `graph` 的旧版本前，请先让现有 `graph` 任务完成或取消。

**启用与停止“求解并验证”（`LLMOJ_AI_AGENT_ENABLED`）。** 该功能默认**关闭**。设置 `LLMOJ_AI_AGENT_ENABLED=1` 并重启 `libreoj-backend` 前，须先部署已有图引擎表结构并同步更新后端和评测机（无新增 DDL、Redis 键、依赖或评测协议版本；新版评测机上报 `inputIdentity=tokens` 与可选编译测量值，用于区分输入多样性和判定真正的编译错误）。执行机须声明 `compoundExecution`、`buildReceipts`，并在启用完整程序编译时声明 `wholeProgram`；旧版评测机仍可承担普通评测。同一开关同时开启**传统题**经核验的测试数据与辅助程序任务（不带 `fromSolution` 的 `data`、`strengthen`、`validator`、`checker`、`repair`）以及**交互题/通信题**任务（`solve`、`verify`、`helper`、`data`），无新增环境变量、迁移、Redis 键或工作进程类型；请保持 `LLMOJ_AI_TESTDATA_MANIFEST=1`。须**先**更新共享协议包与兼容评测机，再更新后端：辅助程序要求 `buildReceipts` 和 `semanticControls` 版本 1（启用时另需 `wholeProgram`），经核验的传统题数据包另需 `verifiedTargets` 版本 1、`datasetSeeds`、`verificationReceipts`、`protectedSamples`、`sharedQualification`、`filteredQualification`、`selfEvalProbe` 与 `holdoutExclusion`，交互题与通信题任务另需 `protocolExecution: 1`（沙箱 binutils 提供 GNU `nm`），省略消息规则时还需 `protocolDefaults: 1`（协议 9、质量规则 2 和回执版本 1 继续有效；能力在消费前和实际下发时均会校验）。可选的作者核对样例（总计不超过 1 MiB）不会进入模型请求、日志或报告正文；封存清单、正反例与辅助程序草稿保持私有。备份时须同时包含数据库、私有封存对象与服务密钥。`LLMOJ_AI_DEVELOPMENT_CASES` 控制独立对拍组数（`16`～`64`，默认 `16`）。默认上限为：`solve` 4 目标 / 12 最大轮数、40 项操作、2 个会话、15 分钟、3 次修复、180,000 token；`verify` 3 目标 / 8 最大轮数、30 项操作、2 个会话、15 分钟、120,000 token；上下文上限最高 `49152`（或更低的 `LLMOJ_AI_AGENT_MAX_CONTEXT`）；每任务开发评测上限为 2,000 个测试点、1,200,000 CPU ms（20 分钟）、64 MiB 请求与执行字节和工作区配额内的 512 个产物。停止放量时将 `LLMOJ_AI_AGENT_ENABLED` 设为 `0`（或移除）并重启后端；现有任务结算前请保留工作进程、密钥、私有产物、预留与队列，回滚前须先排空新建的核验任务。如需在无真实服务商下运行离线配对基准（需已构建代码及 `g++`），可执行 `node deploy/benchmark/ai/solve.mjs --profile fast` 或 `--profile realistic`。

### 操作池、事件流与清理回收

在 `graph` 引擎下，所有任务的就绪操作共享三个基于 SQL 的操作队列，租约时长 30 秒（每 10 秒续期），池级咨询锁仅持有至领取事务 `COMMIT`：

| 操作池 | 操作类型 | 全站槽位 | 单用户槽位 |
| --- | --- | ---: | ---: |
| `model` | `model`、`search` | `16` | `8` |
| `judge` | `judge`、`verify` | `8` | `4` |
| `local` | `tool`、`seal`、`publish` | `8` | `4` |

在小型服务器上，实际物理并发仍同时受 **网站管理** 的 **同时进行的 AI 请求数** 与评测槽位限制。声明 `operationWorkspace=1` 的本机评测机可并发处理多个 `graph` 请求（包括同一用户的多个请求）；旧版套接字或 `legacy` 本机任务保持单目录与单请求互斥。池满时任务留在 SQL 队列中按公平顺序等待（当前占用最少的账号优先、最早就绪优先）。工作进程停止或重启时，租约在 30 秒后到期并退回 `ready`；派发确认状态不确定的模型操作会保持 `blocked`（`uncertain`）并继续占用预算预留，直到所有者显式重试。

作者端实时事件流（`/api/ai/v2/jobs/{id}/events`）跨后端进程限制**每个账号最多 4 个并发连接**（通过 Redis 有序集合 `ai:v2:streams:<ownerId>` 维护 30 秒租约、每 10 秒续期），**每个后端进程最多 64 个连接**，约每 12 秒发送心跳、约每 2 秒检查 SQL 修订号，重放超过 64 条变更时改发 `reset` 快照。每次输出数据块前都会重新核验会话与权限。

后台清理任务（`AiJobMaintenance`）**每分钟**运行一次。操作、会话与历史事件在任务终态结算后保留 **30 天**，工作文件按 **`LLMOJ_AI_ARTIFACT_RETENTION` 天**（默认 30 天）保留。可重试的失败任务会一直固定相关文件，直到重试或放弃。活动操作预留、租约、执行、响应检查点、预算预留、观察记录、待审核候选、对比评测、待刷新的缓存失效、已安装清单及保留的数据版本都会保护关联文件及其父子依赖链；物理文件删除在事务提交后通过 `problem_cleanup` 队列完成。

### 测试数据发布与审核开关

与上面在入队时快照的单任务工作流开关不同，以下两个后端变量实时控制全站 AI 测试数据清单的暂存、安装与候选审核行为。多工作进程部署请保持配置一致，修改后需重启 `libreoj-backend`：

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `LLMOJ_AI_TESTDATA_MANIFEST` | `1`（开启） | 开启私有暂存的 AI 测试数据清单（`ai_testdata_manifest`）、候选审核接口以及每 10 分钟一次的清单清理。设为 `0` 时以 `AI_MANIFEST_DISABLED` 拒绝新的 AI 测试数据任务、关闭候选审核接口并冻结暂存对象，已安装的题目正式数据不受影响 |
| `LLMOJ_AI_CANDIDATE_PREVIEW` | `0`（关闭） | 单任务选项 **生成的测试数据** 选择 **按站点设置**（省略 `candidatePreview`）时的站点默认值：`0` 为通过验证后直接启用，`1` 为默认等待任务所有者审核并运行私有影子分数对比（见 [AI](AI.zh-CN.md#审核生成的测试数据)） |
| `LLMOJ_AI_RESULT_BUNDLE` | 默认开启 | 启用构建凭据时，在下发阶段把远程 AI 结果文件打包为一个签名的 16 MiB `results-v1.bundle`（最多 12 MiB 数据、10,000 个成员、单成员 1 MiB）；更大或超出的对象保持独立以便服务端复制。设为 `0` 关闭打包；旧版评测机保持逐个上传 |
| `LLMOJ_AI_REMOTE_PROMOTION` | 默认开启 | 通过对象存储服务端条件复制把符合条件的独立完整远程生成测试点直接晋升为私有清单对象（不支持复制时回退为下载再上传）。设为 `0` 关闭服务端复制。依赖 `LLMOJ_AI_TESTDATA_MANIFEST=1`；见下文 |

**开启与关闭 `LLMOJ_AI_REMOTE_PROMOTION`。** 在经由评测队列运行 AI 程序的站点上（`--role web` 或 `LLMOJ_AI_EXECUTION=judges`），除非设为 `0`，否则 `LLMOJ_AI_REMOTE_PROMOTION` 默认开启：后端会把远程评测机上传到临时目标且符合条件的独立完整测试点文件，通过对象存储的服务端条件复制直接晋升到预留的私有清单 UUID 中，并在存储鉴权下读回核验每个封存目标对象的大小和 SHA-256，同时照常执行权限、题目基线、整套配额以及历史版本 UUID 引用检查（保证已绑定旧版本的提交和 Hack 字节不变）。如果存储不支持条件复制，收集流程会回退为下载再上传。如需关闭，请在所有后端工作进程上设置 `LLMOJ_AI_REMOTE_PROMOTION=0` 并重启 `libreoj-backend`：收集流程会改用下载再上传，此前已封存的清单和已锁定的数据版本在两种模式下都照常可用。若要降级程序二进制到更早版本，请先排空活动准入、预留、上传、AI 运行尝试和待审核候选。

### AI 开放范围

在 **网站管理**（`/site-management`）中，**AI 开放范围** 决定哪些账号的新任务使用图引擎和助手（保存在现有设置表的 `ai-rollout` 行中，无需新增表结构）。已开始的任务继续使用原引擎、执行方式、策略、开关和上限。

- **两个停止开关：** **停止新的助手任务** 与 **停止新的图引擎任务**。运行中的任务会继续。旧引擎能完成的新任务（普通数据任务）改用旧引擎，其余会被拒绝（`AI_GRAPH_STOPPED`、`AI_AGENT_STOPPED`，提示 **本站暂停接收此类新任务。请稍后再试，或联系站点管理员。**）。关闭开关并保存后恢复接收新任务，并清除对应信号计数。原有的 **暂停 AI** 开关仍用于暂停全站全部 AI 请求。
- **五类任务：** **导入和题目信息**（`import`）、**题解**（`tutorial`）、**测试数据**（`data`）、**求解并验证**（`solve`）和 **交互题和通信题**（`protocol`）。导入、题目信息、翻译、题解、完整出题以及普通（传统题）测试数据现在均可切换引擎；交互题和通信题的测试数据仍使用旧引擎，`solve`、`verify` 与从解答生成数据需要同时开放图引擎和助手。
- **单独设置或站点默认：** 关闭 **为此类任务单独设置** 时，由站点环境变量决定。开启后按以下顺序匹配首个非空设置：
  1. **管理员**；
  2. **指定账号**（**账号编号，用逗号分隔（至多 1000 个）**）；
  3. **其余账号的比例**（`0`、`5`、`25`、`50` 或 `100 %`）配合 **抽中的账号使用**（**旧引擎**、**图引擎**、**图引擎和助手** 或 **旧引擎，允许使用助手**；前两项可选 **不单独设置**）。
  其他账号使用旧引擎，不使用助手。比例抽样按任务类别和整数账号编号计算固定 SHA-256 取模 100，因此提高比例时已抽中的账号保持不变。分组不授予权限。
- **数据批准：** 对 **测试数据** 和 **交互题和通信题**，**生成的数据须经批准后才能启用** 会覆盖自动启用的请求。
- **自动停止与信号。** **最近 15 分钟的信号** 仅展示汇总计数（不含提示词、源码、URL 或句柄）：
  - **基础设施或协议错误**：至少 `10` 个样本、涉及至少 `3` 个不同账号且占比达到 `30%` 时停止。仅统计引擎自身的执行故障（含 `DATABASE_CONFLICT` 和 `DATABASE_CONFLICT_UNCERTAIN`）；服务商、密钥、配额和题面错误显示为 **不计入**，不会触发停止。
  - **费用超限** / **耗时超限**（超过任务有限上限的 `150%`；缺失费用不当作免费）：至少 `10` 个样本、涉及至少 `3` 个不同账号且占比达到 `20%` 时停止。
  - **普通提交等待超过 30 秒**（图任务运行期间每 15 秒采样一次，仅统计上次恢复之后到达的普通 UUIDv4 `Submission` 任务，精确到毫秒）：样本至少 `20` 个且占比达到 `25%` 时停止。
  - **启用了错误的测试数据** 或 **发布后检查失败**：立即停止两类新任务。
  停止后不会自动恢复：请先排查原因，再通过近期身份验证手动解除。
- **报告事故：** 点击 **报告事故**，选择 **启用了错误的测试数据** 或 **发布后检查失败**，再点击 **立即停止两类任务**，立即停止两类新任务。
- **并发修改与实际限制。** **AI 开放范围** 与 AI 限制表单（`getAiPolicy`/`updateAiPolicy`）均带版本号保存并要求近期身份验证：旧页面不能解除暂停或覆盖较新设置（返回 HTTP 409 `AI_ROLLOUT_CHANGED` 或 `AI_POLICY_CHANGED`；提示 **设置已被更改，请重新加载后再保存。** 及 **重新加载并放弃我的更改**），任一表单保存后都会同时重新读取两者。**实际限制** 展示合并后的站点与任务上限（`null` 显示为 **无额外限制**），所有引擎都会强制执行（普通引擎和图引擎共用同一持久化预留账本）；角色与任务偏好只能收紧上限，缺少价格时带有有限金额上限的任务不会发出。
- **建议开放顺序：** 管理员 → 指定账号 → `5%` → `25%` → `50%` → `100%`，每一步在核查错误类别、未知消费、普通队列和原生结果后再扩大。模拟对比结果见 [2026 年 12 月的变化前后的 AI 任务](Capacity.zh-CN.md#2026-年-12-月的变化前后的-ai-任务)。

### 分步出题、检索策略与私有上传

分步出题（`/api/ai/v2/estimate`、`/api/ai/v2/jobs`）不引入新的数据库表、Redis 键、依赖或密钥：

- **检索策略（`sourcePolicy`、`LLMOJ_AI_REQUIRE_VERIFIED_PROVENANCE=1`）。** 每位用户的 `sourcePolicy` 默认为 `optional`。设为 `required`，或在后端环境中为全站设置 `LLMOJ_AI_REQUIRE_VERIFIED_PROVENANCE=1` 时，必须在核实来源后才可发布测试数据（`AI_PROVENANCE_POLICY`），并在预检中锁定勾选 **查找来源**。相似题目不能证明出处。
- **检索会话池（`ai-search-session.ts`）。** 每个后端进程最多维护 **64** 个进程内 MCP/检索会话（按所有者、地址、账号与工具区分），每个会话最多 **2** 个并发查询，缓存 **16** 条结果 **2 分钟**（含未命中结果），空闲 **5 分钟**后过期；驱逐或关机时发送 HTTP `DELETE`，命中缓存时仍重新校验权限。
- **私有上传暂存与有效期。** 预检上传的题面或题目包会保存在现有私有对象存储上传前缀下，并返回绑定所有者、到期时间与摘要的不透明句柄 `materialHandle`，有效期 **9 分钟**（重复预估不会延长原到期时间）。随题面附加的 ZIP（`POST /api/ai/prepareAttachment`，最大 64 MiB）保持独立的 **24 小时**上传令牌有效期。
- **预留用量。** 流式响应中的临时计数与未确认扣减会继续计入用户限额，直到收到服务商终态用量（搜索另行计费）。站点请求数或词元上限设为 `0` 表示该层不限制；每次发起付费请求前都会重新核对服务商绑定、暂停状态与权限。

## 耗时追踪与价格表

AI 任务会把结构化耗时记录写入 `ai_job_event`，把纯数字用量快照写入 `ai_usage.accounting`。这两类记录都不保存提示词、源码、模型回复、SQL 文本、SQL 参数或查询结果行：SQL 统计只保留语句字节数、返回或受影响行数、耗时，以及加锁语句的耗时小计。

- **`LLMOJ_AI_TRACE_RETENTION`** 设置 `ai_job_event` 的保留天数，取 `1`～`90` 的整数（默认 `7`；非整数或越界会在启动时报错并指出变量名）。后端每分钟清理一次过期记录，每次最多删除 1,000 行。追踪记录过期不会删除 `ai_usage` 用量账本记录。
- **`LLMOJ_AI_PRICE_TABLE`** 是可选的 JSON 对象，包含合法的 `YYYY-MM-DD` 格式 `date`、三位大写字母的 ISO `currency`（例如 `USD`）、键名为 `<传输类型>/<精确模型名>`（配置的传输类型 `chat`、`responses` 或 `anthropic`，加斜杠和精确模型编号）的 `models`，以及可选的 `searchCredit` 单价。模型单价按**每百万 token** 计算（`input`、`read`、`write`、`output`）；`searchCredit` 按单个检索额度计算。切勿在价格表中填写 API 密钥或任何机密。以下为使用虚构单价的示例：

  ```json
  {"date":"2026-12-24","currency":"USD","models":{"chat/fixture-v1":{"input":2,"read":0.2,"write":2.5,"output":6}},"searchCredit":0.01}
  ```

- **未知用量与费用。** 推理 token 包含在报告的输出 token 中，不会重复计费。如果未配置价格表或格式无效、缺少必需单价（省略 `reasoning` 时继承 `output`），或者服务商未报告用量或报告矛盾（包括自相矛盾的 `total_tokens`，或累计轮询用量出现回落——回落时保留各分项高水位供排查，但标记覆盖不完整），相关总计或费用会留空显示为“未知”（`null`），绝不当作 0。缺少被追踪的可计费检索或生成记录（不含 MCP 初始化调用）同样会让总数和费用变为未知。后台响应轮询携带累计快照；恢复与取消始终沿用认领该次生成时记录的模型与价格快照（`ai_response_checkpoint.pricing`），因此没有价格快照的旧句柄保持未计价。仅统计保留下来的记录，实际账单以服务商为准。
- **服务商协议、数据保留与存储时长。** `responses` 始终发送 `store=false`，在保留策略允许时支持原生 `function_call`/`function_call_output`、后台恢复与加密续接项；`chat`（含 DeepSeek 思考保留）使用 `tool_calls` 和 `stream_options.include_usage`；`anthropic` 使用 `tool_use`/`tool_result` 以及互不重叠的 `input`、`cache_read_input_tokens` 与 `cache_creation_input_tokens`。原生工具能力未经验证或保留策略为 `none` 时，会话会回退为每轮一个经过校验的 JSON 操作（`mode: "action"`），除非设为 `fallback: "refuse"` 或存在必需能力。兼容性检查仅保存能力结果和用量 **7 天**（不保存回复正文）。本机加密续接项（基于 `master.key` 派生密钥的 AES-256-GCM，最大 **4 MiB**）最多保留 **10 分钟**，且独立于待审核候选或待结算费用被清理。`ai_model_budget` 单独记录任务全生命周期支出，不受 48 小时滚动 `ai_reservation` 清理影响。
- **任务默认上限与运维手动检查。** 各任务默认上限（`softTurns`/`turns`/`toolCalls`/`sessions`/`wallSeconds`/`tokens`/`outputTokens`/`reasoningTokens`）为：`solve` `4/12/40/2/900/180000/8192/4096`、`data` `7/24/100/2/2700/400000/12288/6144`、`complete` `10/32/150/3/3600/600000/16384/8192`、`verify` `3/8/30/2/900/120000/8192/4096`、`repair` `2/6/20/1/600/90000/8192/4096`、`extraction` `1/3/6/1/300/56000/8192/2048`、`metadata` `2/9/8/1/540/144000/8192/2048`、`difficulty` `1/6/8/1/360/96000/1536/1024`、`tutorial` `2/6/10/1/600/90000/8192/4096`（`cost` 默认为 `null`）。`LLMOJ_AI_AGENT_MAX_TURNS`、`LLMOJ_AI_AGENT_MAX_TOOL_CALLS` 和 `LLMOJ_AI_MAX_JOB_SECONDS` 也会同时约束这些上限。每次付费请求前都会重新执行已批准地址与权限校验（兼容性检查使用账号已保存的地址/密钥/网络权限，不接受浏览器传入地址或密钥；管理员可为指定账号发起经确认的兼容性检查，但不能读取或修改他人偏好或预算）。如需执行**仅限运维手动**的真实服务商检查（切勿在 CI 中运行），请在取得账号所有者同意后于可信终端运行 `node deploy/benchmark/ai/run.mjs --check-provider <responses|chat|deepseek|anthropic> --site-access "$OWNER_JSON" --max-cost USD:0.10`。
- **采集上限与时钟同步。** 追踪批次经由进程级 FIFO 队列（最多暂存 128 批）异步写入，使用主连接池之外的专用短连接（连接与单语句超时 250 ms、整次写入超时 750 ms、关闭时最多等待刷写 400 ms；超时或中止时直接销毁 TCP 连接）。每次刷写最多包含 64 条观测记录（必要时另附一条终态根记录），并由按任务加锁的咨询锁把每个任务保留的批次数限制在 128 批以内。队列繁忙或超出上限时只丢弃批次并累加省略计数（缺失的批次序号另行计入 `sequenceGaps`），不会阻塞任务；进程崩溃或写入繁忙可能丢失尚未刷写的尾部记录。`stateBytes` 汇总实际绑定到检查点 `UPDATE` 语句的序列化 `state` 参数的 UTF-8 字节长度。远程排队等待（`remoteQueue`）按每次租约独立计量（从该租约自身的入队或重入队时间 `availableAt` 到派发）；始终未到达的评测报告（`judgeReport`）会使受影响的物理工作统计变为未知且追踪不完整，而迟到的有效报告会恢复完整性并补入其工作统计，不会覆盖已接受结果。后端总耗时基于后端单调时钟，评测机时钟仅用于分项明细；请由运维保证后端与评测机主机之间的时钟同步。

## 目录、密钥与 socket

以 `libreoj` 作为后端的用户和组时，安装后有：

| 路径 | 所有者与权限 | 说明 |
| --- | --- | --- |
| `data/ai` | `libreoj:libreoj`，`0700` | 后端启动时会检查所有者并收紧权限 |
| `data/ai/master.key` | 后端用户，`0600` | 只有一个链接的 32 字节普通文件；拒绝符号链接。如果已有加密配置但密钥缺失，后端不会启动 |
| `data/ai/two-factor.key` | 后端用户，`0600` | 规则相同。用于加密[两步验证](Two-Factor-Sign-In.zh-CN.md)的身份验证器密钥，首次需要时创建。如果有用户设置了身份验证器，缺失的密钥永远不会被替换，他们的验证码将无法使用 |
| `data/ai/dataset-v1.key` | 后端用户，`0600` | 规则相同。用于加密 `ai_dataset_seed` 中各任务、各修订版的私有数据集根种子（AES-256-GCM 绑定密钥版本、策略版本、所有者、任务、修订版和行 UUID）。所有提供服务的后端必须共享同一把受保护的密钥；请将其纳入备份，并在依赖种子或恢复窗口期内保留 |
| `data/ai-generated` | 评测机账号和后端的组（`libreoj-judge:libreoj`），`2750` | 由本机 AI 任务写入，它以评测机的无特权账号运行；评测机启动时由 root 沙箱启动器准备该目录。set-group-ID 位让新文件属于后端的组（`aiRunnerGid`），后端因此可以读取。必须是真实目录，不能是链接 |
| `data/ai-sample-inputs` | `libreoj:libreoj`，`0700` | 由后端写入；AI 任务读取前会检查路径、所有者和大小 |
| `data/judge/ai-runner.sock` | `root:libreoj`，`0660` | 其所属组为 `judge.yaml` 中的 `aiRunnerGid`。这是本机 socket，不是网络端口 |
| `backend-archives` 下的 AI 目录 | 后端用户，`0700` | 临时目录，操作结束后删除 |

不要用 `0777` 解决访问问题，也不要让复制的 `master.key` 变成 root 所有。迁移密钥时，要与其数据库一起逐字节保留，并保持相同的所有者和权限，同时妥善保管其备份。见 [AI](AI.zh-CN.md#ai-在哪里运行密钥保存在哪里)。

### 修改目录

1. 等待正在运行的 AI 任务完成，备份配置，并停止相关服务，以免任务同时使用新旧两个路径。
2. 修改服务的环境变量。修改结果目录或 socket 时，还要修改 `judge.yaml`；修改样例目录时，两个服务都要修改。用正确的所有者和权限创建新目录，并迁移需要的数据。
3. 执行 `systemctl daemon-reload` 并重启服务。只在 shell 中设置变量，或只执行 `daemon-reload`，不会改变正在运行的服务。
4. 确认服务正常、目录和 socket 符合要求，然后试一次普通评测和一个小的 AI 任务。不要把密钥、配置、登录会话或带签名的上传链接贴到日志或报告中。

例如，只把压缩包工作目录移动到已准备好的 `/srv/libreoj/backend-archives`：运行 `sudo systemctl edit libreoj-backend.service` 并添加：

```ini
[Service]
Environment=HYHOJ_ARCHIVE_WORK_DIRECTORY=/srv/libreoj/backend-archives
```

确认后端用户可以访问该目录及其上级目录后：

```sh
sudo systemctl daemon-reload
sudo systemctl restart libreoj-backend.service
sudo systemctl is-active libreoj-backend.service
```

请像这样使用 drop-in，而不要直接修改主单元文件，配置脚本会重写它们。要修改 CPU 或评测槽，请使用[评测配置](Judge-Configuration.zh-CN.md)；AI 设置不能配置 CPU。

## 容易混淆的设置

| 名称 | 实际含义 |
| --- | --- |
| `llm.maxTokens`、`maxConcurrentJobs` | 每位用户在 AI 配置页面中的设置：单次请求的输出上限，以及其任务同时运行的数量。不是 `NODE_OPTIONS`，也不是评测槽 |
| 暂停、预算、同时进行的 AI 请求数 | **网站管理** 中的全站设置，保存在数据库中；见 [AI](AI.zh-CN.md#站点限制)。不是环境变量 |
| `aiRunnerSocket`、`aiGeneratedDirectory`、`aiRunnerGid` | `judge.yaml` 中的设置；见[评测配置](Judge-Configuration.zh-CN.md) |
| `autoOnSave` | 为兼容而保留，始终为 `false`；带 `automatic: true` 的请求会被忽略 |
| 浏览器读取和上传的时间限制 | 固定在前端中，没有变量可以修改 |

## 固定限制

以下限制固定在代码中；设置名称相似的变量不会有任何效果。

| 阶段 | 限制 |
| --- | --- |
| 在浏览器中读取文件 | 60 秒。读取或权限错误会显示出来，不会上传 |
| 开始导入 | 准备附件和启动任务各 30 秒；ZIP 上传 120 秒、只尝试一次。这些限制只适用于 AI 上传 |
| 模型请求 | 一次生成最长 30 分钟；获取模型列表 30 秒 |
| 搜索与 MCP | 每个请求 60 秒（MCP 的初始化、列出工具和调用是分开的请求） |
| 断线恢复 | 每 2 秒轮询一次，出错后逐步放慢到 10 秒；每次轮询 30 秒；连续 120 秒无法连接，或请求开始 30 分钟后放弃 |
| 任务 | 全站同时运行 8 个；每位用户运行中和排队中最多 100 个；每位用户同时运行 1～8 个（默认 3 个）；每道题同时一个。本机 AI 任务接受 8 个请求，同时运行 3 个流程，并共用评测槽 |
| AI 任务 socket | 持久化的请求最大 16 MiB（本机带种子下发帧最大 32 MiB；远程套接字信封最大 64 MiB）；终态验证证据上限 48 MiB（远程超过 4 MiB 的正文转存临时存储并附带大小与 SHA-256 指针）；最多 32 个连接，30 秒内没有请求即关闭 |
| 结果打包 | `results-v1.bundle` 最大 16 MiB（12 MiB 数据加清单尾注），最多 10,000 个成员、单成员 1 MiB；更大或超出的对象单独上传 |
| 封闭值域探测 | 成员与全部探测共用最多 4,096 次校验器调用上限，最多 1,000 个成员、每输入 4,096 字节和 128 个记号（`validator-neighbours-v1`）；每个短记号（含看似数字的词）均在每位尝试完整可打印 ASCII 字符（`!`～`~`） |
| 数据集种子保留 | 被替代的数据集修订版至少保留 90 天（`expiresAt`），只要仍被活动任务、执行、清单或观察记录引用就继续保留，退役后留作身份墓碑（`ciphertext = NULL`，写入 `retiredAt`） |
| 远程完成唤醒 | Redis 频道 `judge-jobs-available`（`ai-finished:<taskId>`），配合带抖动的 4.5–5.5 秒轮询回退 |
| AI 任务输出与磁盘 | 每个输出文件 16 MiB，每个样例输入 256 MiB（最多 1,000 对样例、总计 8 GiB；单次运行尝试内准备一份不可变的已校验样例快照供候选验证与正式生成复用，运行中受读取租约保护，闲置满 1 天后由每 10 分钟一次的清理回收）；生成时需要 2 GiB 空闲磁盘空间 |
| 生成进度写库 | 可被替代的中间计数更新在 250 毫秒窗口内合并（最多 1 个活动写入加最多 32 个阶段的最新计数）；阶段切换及最终完成或失败立即刷写 |
| 测试数据检查 | 至少 64 组小数据（AI 任务接受 64～1000 组）、一个另外的解法（接受 1～3 个）、1～4 个挑战程序，以及最多 16 次额外的反例构造（接受 32 次） |
| 辅助程序 | 小数据生成器和 oracle 每次运行 5 秒、512 MiB；另一个解法和挑战程序使用题目自己的限制 |
| 等待 AI 任务 | 随数据组数和检查数量增加，总计最多 4 小时。这不是生成的程序可以运行的时长 |
| 临时结果 | 保留 24 小时，每小时清理一次。已完成但仍待封存的 `graph` 结果会保留更久，避免仅因超过 24 小时就丢弃唯一副本（由后端决定本地目录清理）。已发布的题目数据另外保存 |
| 预算占用记录 | 保留 48 小时后删除；只在最近 24 小时内计入 |
| 修复失败的程序 | 每个任务在整个生命周期内最多自动修复 3 次、总共修复 8 次；评测环境故障后最多用同样的程序重新运行 2 次，直到你重试 |
| 重试与重放预留 | 30 分钟 SQL 租约（`ai_job_action`，以数据库时间为准）；每个任务、每个账号同时最多 1 个活动重放（`AI_REPLAY_BUSY`），且与重试、测试点数量确认和题解修正互斥（`AI_JOB_BUSY`） |
| 耗时追踪 | 保留 `1`～`90` 天（默认 `7` 天）；每批最多 64 条观测（另可含终态根记录），进程队列最多 128 批，每个任务最多存储 128 批；连接与单语句超时 250 ms、整次写入超时 750 ms、关闭时最多刷写 400 ms；每分钟清理最多 1,000 行过期记录；读取时最多载入 128 批和 1,000 行 `ai_usage`，展开明细最多返回 256 条关键路径、128 条评测操作和 256 条计时记录 |

浏览器读取文件还受操作系统限制：以 Snap 安装的 Firefox 无法读取 root 拥有的测试文件，而由桌面用户拥有的副本可以读取。请使用这样的副本；不要关闭 AppArmor 或浏览器的沙箱。

## 仅用于测试的变量

不要在生产服务中设置它们。它们让测试使用可丢弃的资源；测试会写入数据库、创建题目和任务，并替换夹具账号的配置。

| 变量 | 用途 |
| --- | --- |
| `HYHOJ_AI_TEST_DB_CONFIG` | 供 `ai-*.mariadb.test.cjs` 使用的、包含 `services.database` 的 YAML 文件；这些测试使用真实数据库和临时表。请指向可丢弃的数据库。不设置时跳过。其中的 ZIP 用例要求临时目录（`TMPDIR`）至少有 2 GiB 可用空间 |
| `LLMOJ_AI_BUDGET_TEST_DB_CONFIG` | 供 `ai-budget.mariadb.test.cjs` 使用的、包含 `services.database` 的 YAML 文件，需要一个空的可丢弃数据库 |
| `LLMOJ_AI_JOB_ACTION_TEST_DB_CONFIG` | 供 `ai-job-action.mariadb.test.cjs` 使用的、包含 `services.database` 的 YAML 文件，需要一个空的可丢弃数据库（例如 `llmoj_test_ai_job_action`） |
| `LLMOJ_AI_SCHEDULER_TEST_DB_CONFIG` | 供 `ai-scheduler.mariadb.test.cjs` 和 `deploy/benchmark/polled-reads.mjs --mariadb` 使用的、包含 `services.database` 的 YAML 文件，需要一个空的可丢弃数据库（例如 `llmoj_test_ai_scheduler`） |
| `LLMOJ_AI_MANIFEST_TEST_DB_CONFIG` | 供 `ai-manifest.mariadb.test.cjs` 使用的、包含 `services.database` 的 YAML 文件，需要一个空的可丢弃数据库（例如 `llmoj_test_ai_manifest`） |
| `LLMOJ_AI_WORKSPACE_TEST_DB_CONFIG` | 供 `ai-sql.mariadb.test.cjs` 和 `ai-parallel.mariadb.test.cjs` 使用的、包含 `services.database` 的 YAML 文件，需要空的可丢弃数据库，且两者不能在同一数据库上同时运行 |
| `HYHOJ_AI_TEST_RESULTS` | 部分数据库测试可选的 JSON 结果文件；其所在目录必须已存在 |
| `HYHOJ_TEST_CONFIG` | 集成测试使用的后端 YAML：数据库名必须以 `hyhoj_test_` 开头，主机必须是本机回环地址，Redis 必须是本机上专用的非零数据库（不能是 16379 端口） |
| `HYHOJ_TEST_STATE` | 包含集成测试夹具 `users` 和 `tokens` 的 JSON 文件；请勿公开 |
| `HYHOJ_TEST_BASE` | 测试 API 的地址：只能是本机回环的 HTTP 或 HTTPS，不含凭据、查询参数或路径；拒绝 2002 和 29533 端口 |
| `HYHOJ_AI_FIXTURE_USER` | 模拟服务商测试使用的账号（默认 `ai_fixture`，不能是 `admin`）；只有当其配置指向 `127.0.0.1:2230` 的模拟服务时才会被替换 |
| `HYHOJ_TEST_SPJ`、`HYHOJ_TEST_INVALID_INPUT` | 设为 `1` 时开启 `ai-integration.test.mjs` 中的 SPJ 和无效输入用例 |
| `HYHOJ_TEST_EVIDENCE_DIR` | `ai-browser.test.mjs` 保存截图的目录；不设置时不保存 |
| `BACKEND_ROOT`、`LAN_HOST` | `ai-network-policy.test.cjs` 用来找到后端的依赖并选择本机网络接口 |

模拟服务商只测试协议和错误处理，不代表真实服务的质量。更多测试变量见[开发说明](../README-DEVELOPMENT.zh-CN.md#数据库测试)。

## 来源

[ai-configuration.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-configuration.service.ts)、[ai-workflow.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-workflow.service.ts)、[ai-artifact-publisher.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-artifact-publisher.service.ts)、[ai-crypto.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-crypto.ts)、[ai-admission.service.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-admission.service.ts)、[aiRunner.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/aiRunner.ts)、[configure-local.py](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/configure-local.py)、[configure-judge.py](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/configure-judge.py)、[install-support.py](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/install-support.py)、[readBrowserFile.ts](https://github.com/houyhlouis/LLMOJ/blob/main/packages/frontend/src/utils/readBrowserFile.ts)、[ai-provider.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-provider.ts)、[ai-responses.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-responses.ts)、[ai-testdata-quality.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/ai/ai-testdata-quality.ts)、[aiQuality.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/aiQuality.ts)。

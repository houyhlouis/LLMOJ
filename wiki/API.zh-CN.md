# 使用 API

简体中文 | [English](API.md) | [Wiki 首页](Home.md)

网站上的所有操作都经过后端的 HTTP API，脚本也可以同样使用：列出题目、提交、跟踪评测、导出成绩。本页说明所有接口共同的约定。谁可以调用什么，见[权限](Permissions.zh-CN.md)。

## 接口与接口说明

- 接口地址是 `https://<你的站点>/api/<模块>/<操作>`，例如 `/api/problem/queryProblemSet`。几乎都是 `POST`，请求体为 JSON（`Content-Type: application/json`），回答也是 JSON；少数读取接口用 `GET`。
- 后端用 OpenAPI 描述每个接口及其请求和回答：后端自身的 `/docs` 页面和 `/docs-json` 文档。安装后的 Nginx 只转发 `/api/`，所以请在服务器上打开（`http://127.0.0.1:2002/docs`，或通过 SSH 隧道），或使用[开发环境](Development.zh-CN.md)。
- 网站自己的 TypeScript 客户端由这份说明生成，位于 `packages/frontend/src/api-generated`（`types.d.ts` 包含所有请求和回答的类型）。修改后端 API 后，先构建后端，再运行 `node packages/frontend/scripts/generate-api.js --from-backend-build` 重新生成。

## 登录

1. `POST /api/auth/login`，请求体为 `{"username": "...", "password": "..."}`（也可以用 `"email"` 代替 `"username"`）。需要[工作量证明](#工作量证明与人机验证)。
2. 回答中有 `token`。之后每个请求都带上它：`Authorization: Bearer <token>`。
3. 开启了[两步验证](Two-Factor-Sign-In.zh-CN.md)的账号会收到 `twoFactorChallenge`。再用 `POST /api/twoFactor/completeLogin` 提交这个 `challenge` 和验证器应用给出的 `totpCode`（或 `recoveryCode`），即可得到 token。
4. `POST /api/auth/logout`（请求体为 `{}`）结束当前设备的会话。它接受 `Authorization: Bearer <token>` 或带 `X-Session-Mode: cookie` 的同源会话 Cookie（同时发送时优先处理 Bearer token），总会让 Cookie 立即过期，并返回以下四种结果之一：
   - `201 {"outcome": "revoked"}`：Redis 已立即删除该会话（审计事件为 `auth.logout`）。
   - `201 {"outcome": "not_signed_in"}`：未附带有效的签名会话凭据，或该会话已不存在。
   - `201 {"outcome": "pending", "error": "SESSION_REVOCATION_PENDING"}`：Redis 未能立即确认删除，后端已在 `session_revocation` 表中写入持久化撤销记录（审计事件为 `auth.logout.pending`）。所有后端都会立即拒绝该会话编号，后台任务每 30 秒按每批 100 条重试从 Redis 中清除它；客户端仍应照常丢弃本地 token 或会话标记。
   - `503 {"outcome": "pending", "error": "SESSION_REVOCATION_UNAVAILABLE"}`：Redis 和 SQL 都未能确认或记录此次撤销。
   会话已过期或已被撤销时，后续请求的回答带有响应头 `X-Session-Ended: 1`，请求按访客处理，请重新登录。如果在校验有效签名的会话凭据时 Redis 或 `session_revocation` 暂时不可达，服务器会返回 `503 {"error": "SESSION_STORE_UNAVAILABLE"}`，而不会发送 `X-Session-Ended: 1`——请保留 token，待服务恢复后重试。

与 API 同源的网站页面把会话保存在 HttpOnly Cookie 中（它们发送 `X-Session-Mode: cookie`，得到的 `cookie:<会话编号>` 标记不是凭据）。脚本和其他来源的页面始终使用 token。token 就是该账号的完整会话：请妥善保管，并使用只具有脚本所需权限的账号。

有些修改（密码、邮箱、两步验证设置等）需要最近输入过密码：回答为错误 `REAUTHENTICATION_REQUIRED`，且没有做任何修改。按[确认敏感操作](Two-Factor-Sign-In.zh-CN.md#确认敏感操作)确认密码后，再次发送请求。

## 工作量证明与人机验证

会消耗站点资源的请求（登录、注册、发送邮箱验证码、重置密码、创建题目或给题目添加文件、准备答案文件上传、提交、发表讨论或回复）需要工作量证明：

1. `POST /api/proofOfWork/issueChallenge`，请求体为 `{"action": "submit_problem"}`（即该请求对应的操作；生成的客户端里有各操作的名称）。回答包含 `id`、`randomData`、`difficulty` 和 `expiresAt`。
2. 找一个整数 `nonce`（0、1、2……），使 `randomData` 后接十进制 nonce 的 SHA-256 十六进制结果以 `difficulty` 个 0 开头。
3. 发送请求时带上响应头 `X-Proof-Of-Work: {"id": "...", "nonce": 12345, "response": "<十六进制哈希>"}`。

一个挑战只能用一次，只用于一种操作，只对申请它的地址（和会话）有效，有效期 5 分钟。每个客户端 10 秒内最多申请 20 个挑战。难度由[后端配置](Backend-Configuration.zh-CN.md)中的 `security.proofOfWork.difficulty` 决定（提交使用 `expensiveActionDifficulty`）。站点开启人机验证时，提交还需要响应头 `X-Captcha-Result`，脚本无法生成它。

具有**跳过人机验证**特权（由管理员在账号的**特权**页设置）的账号两者都不需要。请把它授予专门给机器人或虚拟评测使用的账号，不要授予普通用户。

## 回答与错误

- **成功：** HTTP 200 或 201，回答为 JSON。
- **预期内的失败**放在回答中，HTTP 状态仍为 200 或 201：`{"error": "NO_SUCH_PROBLEM"}`、`{"error": "PERMISSION_DENIED"}`、`{"error": "STATEMENT_CHANGED", "current": ...}`、`{"error": "PROBLEM_IN_USE", "summary": ...}`、`{"error": "PROBLEM_ARCHIVED"}`、`{"error": "OPERATION_CONFLICT"}`、`{"error": "OPERATION_OWNER_CHANGED"}`、`{"error": "RECEIPT_NOT_FOUND"}`、`{"error": "JUDGE_INFO_CONFLICT", "currentRevision": 4}`（`problem/updateProblemJudgeInfo` 的 `expectedRevision` 已过期时）、`{"error": "AMBIGUOUS_ZIP_PAIR"}` / `{"error": "AMBIGUOUS_TESTCASE_FILES"}` / `{"error": "EXPLICIT_TESTCASES_REQUIRED"}`、`{"error": "PLAN_CONFLICT"}` / `{"error": "PLAN_MISMATCH"}` / `{"error": "PLAN_EXPIRED"}`、`{"error": "ATTACHMENT_REVIEW_CHANGED"}` / `{"error": "INVALID_ATTACHMENT_SELECTION"}`、`{"error": "AI_JOB_BUSY"}` / `{"error": "AI_REPLAY_BUSY"}`、`{"error": "AI_PROTOCOL_HELPER_MISSING"}` / `{"error": "AI_PROTOCOL_HELPER_UNSUPPORTED"}`、`{"error": "INVALID_AI_TRANSLATION"}` / `{"error": "INVALID_AI_STATEMENT"}` / `{"error": "DISCUSSION_CHANGED_DURING_AI"}`、`{"error": "CANDIDATE_REGENERATION_REQUIRED"}`、`{"error": "CANDIDATE_FINISHED", "candidate": ...}` 等。生成的客户端列出了每个接口的错误码。
- **HTTP 错误：** 400 表示请求格式不对或当前状态拒绝该请求（例如 Hack 发起/重测或复制 STD 时目标绑定数据已缺失返回 `HACK_TARGET_DATA_UNAVAILABLE`、已有虚拟参赛记录后在 `contest/save` 中修改整秒 `startTime` 或 `endTime` 返回 `VIRTUAL_RUNS_EXIST`、`ai/jobsSummary` 收到无效游标返回 `INVALID_JOB_CURSOR`、`INVALID_COMPARISON_WAIVER`，或 `contest/applyRejudge` 未传 `confirm: true`）；403 表示站点权限、功能开关（`CLARIFICATIONS_DISABLED`、`CLARIFICATIONS_CLOSED`、`AI_MANIFEST_DISABLED`）或工作量证明拒绝了请求；404；409 表示请求与在途工作或并发修改冲突（例如 `REJUDGE_IN_PROGRESS`、`REJUDGE_OPERATION_MISMATCH`、`CANDIDATE_MODE_DISABLED`、`CANDIDATE_INCOMPLETE`、`CANDIDATE_COMPARISONS_CHANGED`、`CANDIDATE_STALE` 或 `CANDIDATE_DIGEST_MISMATCH`）；429 表示该地址请求过多（`security.rateLimit`：默认 10 秒 200 个，或 `contest/ask` 触发单用户 30 秒提问冷却返回 `RATE_LIMITED`）；500 表示意外服务器故障；503 表示底层存储暂时不可用：
  - `{"error": "INTERNAL_ERROR", "requestId": "..."}`（HTTP 500）表示意外故障。
  - `{"error": "LOCK_LEASE_LOST", "requestId": "..."}`（HTTP 500）表示操作失去了保护它的 Redis 锁（Redis 无法连接、变慢、重启或淘汰了锁，或后端进程暂停超过了锁的租期）。失锁之后该操作本来要写入的内容都不会写入，但在失锁前已完成的步骤可能已经保存，因此重试前请先重新加载该资源。
  - `{"error": "SESSION_STORE_UNAVAILABLE"}`（HTTP 503）表示校验有效签名的会话凭据时 Redis 或 `session_revocation` 暂时不可达；请保留凭据并稍后重试。
  - `{"error": "DATA_VERSION_UNAVAILABLE"}`（HTTP 503）在 `submission/submit`、`contest/submit`、`submission/rejudgeSubmission` 或 `contest/rejudge` 无法捕获评测数据版本元数据时返回；系统不会写入未绑定版本的提交，也不会覆盖原结果，恢复后重试即可。
  - `{"outcome": "pending", "error": "SESSION_REVOCATION_UNAVAILABLE"}`（HTTP 503）在 `auth/logout` 期间 Redis 与 SQL 均无法确认或记录退出时返回。
- **请求编号：** 每个回答都有 `X-Request-Id` 响应头，服务器错误还会在响应体中重复它。报告问题时请附上它：服务器日志中该请求的记录带有同一编号。

## 分页

列表按页读取：`skipCount`（跳过多少条）和 `takeCount`（返回多少条），每个接口都有上限（后端配置中的 `queryLimit`；`takeCount` 超过上限会被拒绝）。有总数的接口会在回答中给出 `count`。比赛中的列表改用 `page`，每页 50 行。读取期间结果可能变化：要读取全部内容，请按编号范围或筛选条件读取，不要只靠页码。

`POST /api/ai/jobsSummary` 改用基于值的不透明游标分页：传入 `section`（`"history"` 或 `"attention"`）、可选的 `problemId`、`limit`（`1..100`，默认 `50`）、上一页 `nextCursor` 给出的 `cursor`，以及可选的 `ifVersion`（仅限未带 `problemId` 和 `cursor` 的 `history` 首页）。每条任务的 `createdAt` 精确到 6 位 UTC 微秒，到达该账号/分区/题目筛选切片末尾时 `nextCursor` 为 `null`；来自其他账号、其他分区或其他题目筛选条件的游标（或损坏的游标）会返回 HTTP 400 `INVALID_JOB_CURSOR`。`contest/rejudgeBatch`、`contest/rejudgeCandidate` 和 `contest/clarifications` 同样使用 `cursor` / `nextCursor` 游标分页（每页最多 50 条；`contest/clarifications` 只把本次返回的那一页标为已读）。

只读预检与候选审核接口可在真正落库或消耗模型额度前查看影响：`problem/validateJudgeData`（对未保存的评测设置草稿试跑数据报告）、`ai/importPreflight` 与 `ai/retryPreview`（不创建任务也不占用预留，预估阶段模型路由与逻辑生成次数）、`ai/candidate` 配合 `ai/approveCandidate` 与 `ai/discardCandidate`（AI 测试数据等待所有者确认时），以及 `contest/startRejudge`（`mode: "official"` 或 `"candidate"`）配合 `contest/rejudgeCandidate`、`contest/applyRejudge`、`contest/discardRejudge` 与 `contest/revertRejudge`。

`POST /api/ai/jobDetail` 接受可选的 JSON 布尔字段 `includeSpans`（传入字符串、整数、对象或 `null` 会触发 HTTP 400 参数校验错误）。当任务所有者被显式拒绝 `ReadProblemData` 时，`ai/jobDetail` 返回 `testDataWithheld: true`，仅保留状态、时间、计数、题解、翻译建议和基本操作，省略数据、程序、检查结果、失败详情、候选面板、用量详情（`metrics: null`、`measurements: null`）与诊断导出（此时 `ifRevision` 不会短路返回，确保撤销权限后立即替换缓存视图）。发生变更的所有者详情响应新增可空的 `measurements`；省略 `includeSpans` 或传 `false` 时不返回 `criticalPath`、`operations` 和 `spans`，但仍给出 `pathOmitted`、`operationsOmitted` 和 `spansOmitted`，传入 `true` 时返回有界列表（最多 256 条关键路径、128 条评测操作和 256 条计时记录）。通过鉴权的 `ifRevision` 命中时，即使 `includeSpans` 为 `true` 仍只返回 `{unchanged: true, id, revision}`；管理员读取他人任务时返回固定的四字段结构 `{unchanged: false, id, revision, metrics}`（`metrics` 为可空的 `AiJobMetricsDto`，即使传入 `includeSpans: true` 也不含 `summary`、`job`、`measurements` 或其他所有者字段）。`measurements` 将 `sequenceGaps` 与 `omitted` 分开计数，记录 `judgeReport` 与按租约计量的 `leaseFence`/`remoteQueue` 等待（从每次租约自身的 `availableAt` 至派发；缺失或无租约标记时总计为 `null` 且 `complete: false`；未到达的报告会让受影响的物理工作统计为 `null` 且追踪不完整，而迟到的有效报告会恢复完整性并补入其工作统计，不会覆盖胜出结果），按实际绑定的检查点 `UPDATE` 参数累加 `stateBytes`。累计用量出现回落时保留各分项高水位并标记覆盖不完整与 `cost: null`；缺少可计费检索或生成记录时标记 `truncated: true`，使 token 总计、`searchCredits` 与 `cost` 均为未知（`null`）。发生租约中断时，旧版 `metrics.phases.compilations` 与 `seedRuns` 暂扣部分计数（`null`），完整的物理遥测可在所有者详情中恢复编译总数。`POST /api/ai/usage` 的近期记录可能包含可空的纯数字 `accounting` 快照（后台响应轮询为累计值，汇总请以 `jobDetail` 为准）。`POST /api/ai/exportDiagnostic`（`exportVersion: 2`）与 `POST /api/site-management/diagnosticBundle`（`bundleVersion: 2`）均包含 `sections` 保留期与省略统计。

## 上传文件

文件（答案压缩包、测试数据、附件、团队文件）不经过后端。每次上传分三步：

1. 调用接口时带上 `uploadInfo: {"size": <字节数>, "uuid": null}`（有些接口有单独的准备接口，例如 `submission/prepareFileUpload`）。回答中有 `signedUploadRequest`：`method`、`url`、`extraFormData`、`fileFieldName` 和本次上传的 `uuid`。
2. 把文件发送到这个 `url`：如果是 `POST`，以 multipart 表单发送，带上 `extraFormData` 中的字段，文件放在 `fileFieldName` 字段。表单 10 分钟内有效，只接受声明的大小。
3. 再次调用接口，带上 `uploadInfo: {"size": <字节数>, "uuid": "<上传的 uuid>"}`。

第 3 步中，后端把上传的对象复制到任何表单都不能写入的新对象中，检查大小并记录 SHA-256，然后才随这次修改登记文件。`FILE_NOT_UPLOADED` 表示找不到上传的文件（已过期或未发送），大小不符会被拒绝。

大型 ZIP 归档——题目测试数据 ZIP（传入 `problemId`）和可迁移的[题目包](Problem-Authoring.zh-CN.md#7-导出与导入题目包)（格式版本 `2`，含 `protectedFileHashes`；版本 `1` 导入时全部测试数据按受保护处理；传入 `purpose: "package"` 且不传 `problemId`；导出接口 `problem/exportPackage` 签发 10 分钟有效的签名下载链接）——使用 `POST /api/problem/archiveUpload/{prepare,part,status,complete,cancel}` 断点续传会话（`prepare` 需 `add_problem_file` 工作量证明，支持 22 字节至 8 GiB；不超过 32 MiB 用单张签名表单，超过 32 MiB 从分片 `1` 起按 32 MiB 分片上传；表单签名 10 分钟有效且可续签，会话空闲 24 小时或创建满 7 天过期，封存后 48 小时内可认领）。调用 `complete` 封存后，先检查归档（`problem/inspectTestDataZip` 或 `problem/inspectPackage`，生成 1 小时有效的计划与校验 `digest`），再提交应用（`problem/applyTestDataZip` 或 `problem/importPackage`，保留 24 小时幂等回执）或先丢弃计划（`problem/discardTestDataZip` 或 `problem/discardPackage`）再取消未使用的封存上传。

## 实时跟踪评测

提交页面通过 Socket.IO 4 实时更新：

- 连接站点地址，路径为 `/api/socket`，命名空间为 `/submission-progress`，只用 `websocket` 传输，并使用 [msgpack 解析器](https://github.com/socketio/socket.io-msgpack-parser)。
- 握手参数中带 `subscriptionKey`：即提交仍在评测时 `submission/querySubmission` 和 `submission/getSubmissionDetail` 返回的 `progressSubscriptionKey`。它属于获取它的账号和会话，24 小时内有效。
- 服务器发送 `message` 事件，包含提交编号和一个 [jsondiffpatch](https://github.com/benjamine/jsondiffpatch) 差异，它相对于本连接上该提交的上一条消息；某个提交的第一条消息相对于空值。每条消息发送前都会重新检查权限。
- **断开之后**，新的连接会重新开始：每个提交的第一条消息又是完整的，所以只在同一个连接内应用差异。如果是服务器主动关闭了连接（例如退出登录后它不再接受这个 key），不要用同一个 key 重试：重新通过 API 读取这些提交；它们仍在评测时，会得到新的 key。

同一路径上的 `/judge` 命名空间供[评测机](Distributed-Judging.zh-CN.md)使用，不供客户端使用。

## 示例

用 `curl` 和登录得到的 token：

```bash
curl -s https://oj.example.com/api/problem/queryProblemSet \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"locale": "zh_CN", "skipCount": 0, "takeCount": 20}'
```

回答列出这个账号能看到的题目以及 `count`。想在不影响真实站点的情况下试验请求，请启动[开发环境](Development.zh-CN.md)并使用其中的后端。

## 题目归档与删除

- `problem/getProblem` 和 `problem/queryProblemSet` 在题目元数据中返回 `isArchived: boolean`；`contest/problem` 在顶层返回 `isArchived: boolean`，已归档时返回 `submittable: false`。两个提交接口和两个上传准备接口对已归档题目均返回 `{"error": "PROBLEM_ARCHIVED"}`。
- `problem/queryProblemSet` 接受可选参数 `archived: boolean`（省略或 `false` 仅返回未归档题目，`true` 仅返回已归档题目）。`permissions.filterArchived`（普通非仅标题查询中返回）指示当前调用者是否可以筛选全部已归档题目；其他登录用户可通过传入自己的 `ownerId` 筛选自己的已归档题目。否则传 `archived: true` 返回 `PERMISSION_DENIED`。
- `studyList/get` 会在 `list.items` 和详情中省略已归档条目，但在保存可见列表时服务端仍保留其笔记与原位置。归档、恢复或删除隐藏题目会推进题单编辑器版本；收到 HTTP 409 时请重新加载题单。
- `problem/getProblemDeletionSummary`、`problem/archiveProblem`、`problem/restoreProblem` 和 `problem/deleteProblem` 均接受 `{"problemId": 42}`（内部 ID），要求具备 `ViewProblem` 和该题的 `Delete` 权限（仍受团队政策约束），返回 `{error?: "NO_SUCH_PROBLEM" | "PERMISSION_DENIED" | "PROBLEM_IN_USE", summary?: ...}`。归档与恢复都是幂等的，成功返回 `{}`。删除会在加锁下重新核对依赖；存在阻止项时返回 `PROBLEM_IN_USE` 和最新 `summary`。系统不提供强制删除或静默归档。`keptVersions` 为明确保留的数据版本数（大于 0 时阻止删除，直到取消保留）。`files` 统计去重后的关联文件 ID（包含数据快照）。

```json
// POST /api/problem/getProblemDeletionSummary {"problemId": 42}
{"summary":{"isArchived":false,"canDelete":false,"contests":1,"retainedGrades":12,"keptVersions":0,"pendingWork":0,"practiceSubmissions":4,"hacks":1,"selfEvals":0,"selfEvalSets":0,"aiJobs":0,"teams":0,"studyLists":2,"discussions":3,"files":8}}
```

## 操作回执与账号核对

提交、创建题目、Hack 创建与重试以及单次自测接受可选的客户端 UUID `operationId` 和可选的数字 `expectedOwnerId`（与 `operationId` 相互独立）。在以下七个路由上，若提供了 `expectedOwnerId`，服务端会在 `ViewSite`、其他全局特权和 DTO 校验之前将其与当前登录会话比对；不一致或未登录时返回 HTTP 200 且仅包含 `{"error": "OPERATION_OWNER_CHANGED"}`。重试时切勿将 `expectedOwnerId` 替换为新账号的 ID。

| POST 路由 | 请求字段 | 携带 key 时的成功响应 |
| --- | --- | --- |
| `problem/createProblem` | 顶层 `operationId`、`expectedOwnerId` | `{id, operationId, acceptedAt, replayed}` |
| `submission/submit` | 顶层 `operationId`、`expectedOwnerId` | `{submissionId, operationId, acceptedAt, replayed}` |
| `contest/submit` | `data.operationId`、`data.expectedOwnerId`（`problemId` 为**题位 ID**） | `{submissionId, operationId, acceptedAt, replayed}` |
| `submission/getSubmissionReceipt` | 顶层 `operationId`、`expectedOwnerId`、`problemId`、可选 `contestId` | `{submissionId, operationId, acceptedAt, replayed}` |
| `hack/create` | 顶层 `operationId`、`expectedOwnerId` | `{id, operationId, acceptedAt, replayed}` |
| `hack/rejudge` | 顶层 `operationId`、`expectedOwnerId` | `{ok: true, id, operationId, acceptedAt, replayed}` |
| `selfEval/create` | 顶层 `operationId`、`expectedOwnerId`（`problemId` 为内部 ID） | `{id, operationId, acceptedAt, replayed}` |

`hack/get` 只接受 `{id}`，不包含 `operationId` 或 `expectedOwnerId`。

- `acceptedAt` 为 UTC ISO 时间戳；首次成功时 `replayed` 为 `false`，恢复时为 `true`。省略 `operationId` 时保留旧版响应格式。
- 回执从接收时起保留 **30 天**，作用域为所有者、操作类型与目标（练习为内部题目 ID，正式与虚拟参赛为比赛 ID + 题位 ID，`hack/create` 为提交 ID，`hack/rejudge` 为 Hack ID，`selfEval/create` 为比赛 ID + 内部题目 ID）。用相同 key 提交不同内容（或不同的预上传 `uploadInfo.uuid`）返回 `{"error": "OPERATION_CONFLICT"}`。
- `submission/getSubmissionReceipt` 要求登录所有者、`ViewSubmission` 和当前提交可见性（比赛结束后同样有效；无需工作量证明、验证码、上传或 `SubmitProblem` 权限）。未知、已过期或仍在处理中的 key 返回 `{"error": "RECEIPT_NOT_FOUND"}`。无权读取可能返回 HTTP 403 或 404。回执仅确认已接收（不含评测结果或代码）。
- Hack 与自测没有独立的查询接口：用原来的 key 重复发送原 `POST` 即可找回回执。重放时会重新检查对记录的当前访问权限；新操作仍需满足全部常规权限、挑战与配额要求。

示例：

```json
// POST /api/submission/submit
{"problemId":42,"operationId":"2d57e475-10cc-4e8b-a35d-ff76bd43b673","expectedOwnerId":21,"content":{"language":"cpp","code":"int main(){}","compileAndRunOptions":{}}}

// POST /api/contest/submit（problemId 为题位 ID）
{"id":3,"problemId":7,"data":{"operationId":"2d57e475-10cc-4e8b-a35d-ff76bd43b673","expectedOwnerId":21,"content":{},"uploadInfo":{"uuid":"70ef5349-4973-4465-b4b0-53490de541a2","size":123}}}

// POST /api/submission/getSubmissionReceipt（练习省略 contestId）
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

## 题面、AI 导入、预估与发布

- **题面读取与保存。** 调用 `problem/getProblem` 并传 `localizedContentsOfAllLocales: true` 时，响应会在同一快照中返回不透明的 `statementRevision`，以及有序的 `localizedContentsOfAllLocales`、`samples`、`tagsOfLocale`、`meta.difficulty` 和 `meta.originalProblem`。`problem/updateStatement` 接受 `revision` 与 `removedLocales`。只有 `removedLocales` 才能删除语言；即使不传 `revision`，未提及的已保存语言也会按原有顺序保留在提交语言之后。不传 `revision` 的旧请求仍可使用，不能删除语言，也无法检测所发字段的并发覆盖。如果过期的修改会改变数据，服务端不写入任何内容并返回 `{"error": "STATEMENT_CHANGED", "current": ...}`（附完整当前快照）；字节完全相同的重试直接返回当前修订号，不产生新写入或审计记录。无权查看测试数据时，请求 `judgeInfo: true` 的 `problem/getProblem` 仍返回公开限制、`runSamples`、`fileIo`（`Traditional`）、已公开的 grader 别名（`Communication`）以及各测试点的 `userOutputFilename`（仅 `SubmitAnswer`，回退至 `outputFile`），但省略私有文件路径、生成配方和 `judgeInfoRevision`。

```json
// POST /api/problem/updateStatement（移除英文，保留中文）
{"problemId":42,"revision":"r7","removedLocales":["en_US"],"localizedContents":[{"locale":"zh_CN","title":"求和","contentSections":[]}],"samples":[],"problemTagIds":[],"difficulty":null,"originalProblem":""}
// -> {"revision":"r8"}
// 或冲突时：{"error":"STATEMENT_CHANGED","current":{"revision":"r9","localizedContents":[...],"samples":[...],"problemTagIds":[3],"difficulty":800,"originalProblem":""}}
```

- **翻译模式。** `ai/start` 在 `action: "translate"` 时接受可选的 `translationTarget`（`"zh_CN"` 或 `"en_US"`）与 `translationMode`（默认 `"fill_missing"`，或 `"review"`）。`"review"` 模式不写入修改，并可能在 `ai/jobDetail` 中返回绑定至已保存 `revision` 与从 0 开始栏目下标的 `translationReview`。

```json
// ai/jobDetail 中的 translationReview 示例
{"translationReview":{"revision":"r9","locale":"zh_CN","state":"partial","changes":[{"field":"text","sectionIndex":0,"current":"求和","proposed":"求两个整数的和。"}]}}
```

- **导入预检与附件选择。** 通过 `ai/prepareAttachment` 上传 ZIP 后，在调用 `ai/start` 前先调用 `ai/importPreflight` 获取 `attachmentReview`（`digest`、`entries`、`skippedFiles`、`originalPrivate: true`）。确认启动时在 `ai/start` 中携带相同字段及 `attachmentSelection: {digest, publicFileIds}`（传 `[]` 或省略均保持全部文件私有）。遇到 `ATTACHMENT_REVIEW_CHANGED` 或 `INVALID_ATTACHMENT_SELECTION` 时，清空勾选并重新调用 `ai/importPreflight`。

```json
// POST /api/ai/start（确认导入并公开文件 ID "a"）
{"action":"import","markdown":"Add two integers.","attachmentToken":"<uploaded token>","attachmentSelection":{"digest":"<review digest>","publicFileIds":["a"]}}
```

- **生成次数预估。** `ai/importPreflight.estimatedGenerations` 与 `ai/retryPreview.newGenerations` 给出单次尝试的逻辑模型生成次数：`ordinary`（`{min, max}`）、`contingent`（`{min, max}`）、`maximum`（整次尝试上限，不要将 `contingencies` 逐项相加）及 `contingencies`（`[{step, max}]`）。兼容旧字段 `min` 和 `max` 分别等于 `ordinary.min` 与 `maximum`。

```json
{"min":0,"max":1,"ordinary":{"min":0,"max":0},"contingent":{"min":0,"max":1},"maximum":1,"contingencies":[{"step":"testdata.std","max":1}]}
```

- **发布状态与测试点计数。** `ai/jobs`、`ai/jobsSummary` 和 `ai/jobDetail` 包含 `publication`（`state`：`"none" | "pending" | "active" | "stale" | "superseded" | "discarded" | "expired" | "unknown"`，`activated`：整数或 `null`）；`ai/jobDetail` 还包含 `counters.cases`（`requested`、`planned`、`generated`、`qualified`、`activated`）。只有 `"active"` 的 `activated` 非零；`"unknown"` 为 `null`。

```json
{"publication":{"state":"pending","activated":0},"counters":{"cases":{"requested":20,"planned":20,"generated":20,"qualified":20,"activated":0}}}
```

- **候选对比与豁免。** `ai/candidate` 包含 `comparisons`（`status`：`"none" | "running" | "complete" | "incomplete" | "waived"`，`requested`、`authorized`、`completed`、`failed`、`skipped`、`revoked`、`running`、`digest`、`canWaive`）。常规批准向 `ai/approveCandidate` 发送 `{jobId, digest}`。当 `status` 为 `"incomplete"`、`running` 为 `0` 且 `canWaive` 为 `true` 时，拥有 `ManageProblem` 的所有者可附加 `waiver: {digest, reason}`（去除首尾空白后 1–500 个 Unicode 码点）。遇到 `CANDIDATE_COMPARISONS_CHANGED` 或 `CANDIDATE_DIGEST_MISMATCH` 时，清除豁免并刷新 `ai/candidate`。

```json
// POST /api/ai/approveCandidate（带豁免）
{"jobId":"<job UUID>","digest":"<candidate digest>","waiver":{"digest":"<comparison digest>","reason":"The comparison worker failed. I verified the affected grading rule independently."}}
```

- **受保护证据。** `ai/failures` 中受保护的条目返回 `protected: true`、`evidence: "unavailable"`、空附件数组和固定摘要，不含正文、差异、名称、预览或重放；`ai/failureArtifact`、`ai/downloadFailureArtifact`、`ai/repairChange`、`ai/replayFailure` 和 `ai/exportDiagnostic` 均不返回受保护内容。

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
- **HTTP 错误：** 400 表示请求格式不对或当前状态拒绝该请求（例如 Hack 发起/重测或复制 STD 时目标绑定数据已缺失返回 `HACK_TARGET_DATA_UNAVAILABLE`、已有虚拟参赛记录后在 `contest/save` 中修改整秒 `startTime` 或 `endTime` 返回 `VIRTUAL_RUNS_EXIST`、`ai/jobsSummary` 收到无效游标返回 `INVALID_JOB_CURSOR`、`INVALID_COMPARISON_WAIVER`，或 `contest/applyRejudge` 未传 `confirm: true`）；403 表示站点权限、功能开关（`CLARIFICATIONS_DISABLED`、`CLARIFICATIONS_CLOSED`、`AI_MANIFEST_DISABLED`）或工作量证明拒绝了请求；404；409 表示请求与在途工作或并发修改冲突（例如 `REJUDGE_IN_PROGRESS`、`REJUDGE_OPERATION_MISMATCH`、`CANDIDATE_MODE_DISABLED`、`CANDIDATE_INCOMPLETE`、`CANDIDATE_COMPARISONS_CHANGED`、`CANDIDATE_STALE`、`CANDIDATE_DIGEST_MISMATCH`、`OPERATION_OWNER_CHANGED`、`OPERATION_CONFLICT`，或发布大型比赛重测复制结果期间修改尚未拷完的成绩）；429 表示该地址请求过多（`security.rateLimit`：默认 10 秒 200 个，或 `contest/ask` 触发单用户 30 秒提问冷却返回 `RATE_LIMITED`）；500 表示意外服务器故障；503 表示底层存储暂时不可用：
  - 异常响应统一为 `{"statusCode": <数字>, "error": "<大写错误码>", "requestId": "<UUID>"}`（`error` 匹配 `^[A-Z][A-Z0-9_]*$`，否则按状态码映射为 `BAD_REQUEST`、`FORBIDDEN`、`NOT_FOUND`、`CONFLICT`、`PAYLOAD_TOO_LARGE`、`RATE_LIMITED`、`INTERNAL_ERROR` 或 `SERVICE_UNAVAILABLE`）。两类异常保留结构化恢复字段：`REJUDGE_IN_PROGRESS` 保留 `batchId`，`SESSION_REVOCATION_UNAVAILABLE` 保留 `outcome: "pending"`。
  - `{"error": "INTERNAL_ERROR", "requestId": "..."}`（HTTP 500）表示意外故障。
  - `{"error": "LOCK_LEASE_LOST", "requestId": "..."}`（HTTP 500）表示操作失去了保护它的 Redis 锁（Redis 无法连接、变慢、重启或淘汰了锁，或后端进程暂停超过了锁的租期）。失锁之后该操作本来要写入的内容都不会写入，但在失锁前已完成的步骤可能已经保存，因此重试前请先重新加载该资源。
  - `{"error": "SESSION_STORE_UNAVAILABLE"}`（HTTP 503）表示校验有效签名的会话凭据时 Redis 或 `session_revocation` 暂时不可达；请保留凭据并稍后重试。
  - `{"error": "DATA_VERSION_UNAVAILABLE"}`（HTTP 503）在 `submission/submit`、`contest/submit`、`submission/rejudgeSubmission` 或 `contest/rejudge` 无法捕获评测数据版本元数据时返回；系统不会写入未绑定版本的提交，也不会覆盖原结果，恢复后重试即可。
  - `{"error": "SELF_EVAL_HISTORY_UNAVAILABLE"}`（HTTP 503）表示 `selfEval/list` 读取自测历史时遇到运行故障（与空列表区分开）。
  - `{"outcome": "pending", "error": "SESSION_REVOCATION_UNAVAILABLE"}`（HTTP 503）在 `auth/logout` 期间 Redis 与 SQL 均无法确认或记录退出时返回。
- **请求编号：** 每个回答都有 `X-Request-Id` 响应头，服务器错误还会在响应体中重复它。客户端可在 `X-Request-Id` 中发送一个 36 字符的 RFC 变体 UUID（版本 1–8）；无效或重复值会被服务器重新生成，请以响应头为准。报告问题时请附上它：服务器日志中该请求的记录带有同一编号。客户端中断连接或请求耗时达到 60 秒及以上时，服务端记录一行日志，包含编号、注册路由模板（不含查询参数、请求头或请求体）、状态码或 `client gone` 以及耗时毫秒数。引导页故障返回 HTTP 500、`Cache-Control: no-store`、`text/plain; charset=utf-8`、新编号和本地化纯文本（`Accept-Language` 以 `zh` 开头时返回中文，否则英文）。在浏览器中，读取请求静默超过 60 秒超时，修改请求为 5 分钟，耗时操作（如导入导出包、比赛导出/重测、AI 检查）为 60 分钟。

## 分页

列表按页读取：`skipCount`（跳过多少条）和 `takeCount`（返回多少条），每个接口都有上限（后端配置中的 `queryLimit`；`takeCount` 超过上限会被拒绝）。有总数的接口会在回答中给出 `count`。比赛列表改用 `page`（每页 30 条）。读取期间结果可能变化：支持游标的接口请使用游标，否则请按编号范围或筛选条件读取，不要只靠页码。

### 游标与偏移分页并行

以下四个列表接口在保留原有 `skipCount` / `page` 的同时接受可选字符串 `cursor`：

| 路由 | 排序 | 响应游标与总数 |
| --- | --- | --- |
| `user/getUserList` | `rating` 或 `acceptedProblemCount` 降序，其次 `id` 降序 | `{userMetas, count, nextCursor, previousCursor}` |
| `discussion/queryDiscussion` | `sortTime`（最近活动）降序，其次 `id` 降序 | `{discussions, count, nextCursor, previousCursor, ...}` |
| `contest/list` | `startTime` 降序，其次 `id` 降序 | `{contests, total, canCreate, nextCursor, previousCursor}` |
| `user/queryAuditLogs` | `time` 降序，其次 `id` 降序 | `{results, count, nextCursor, previousCursor}` |

首页省略 `cursor`。下一页把当前响应的 `nextCursor` 原样放入 `cursor`；上一页同样原样传入 `previousCursor`（例如 `"before:rating:1500:71"`），并保持相同筛选、排序、语言和页大小。任一游标为 `null` 时停用对应方向。两个方向均按正常的降序返回，无需倒排或保存游标栈。传入 `cursor` 后会忽略 `skipCount` 或 `page`。站点页面现已使用这些游标翻页，带 `?page=N` 的地址仍可直接打开第 `N` 页。切换账户、筛选或排序时请重置。`count` / `total` 在游标筛选前统计全部匹配记录。`user/getUserList`（`userMetas[].rank`）与首页（`topUsers[].rank`）均返回全局竞争名次（数值严格更高的用户数加 1），跨页同分并列（例如 `1, 2, 2, 4`）。游标仅记录位置而不授予权限；无效或与排序不匹配的游标返回 HTTP 400 `BAD_REQUEST`（请从第一页重新开始）。

`POST /api/contest/ranklist` 仅在顶层传入 `pageSize`（整数 `1..200`，`page` 默认 `1`、上限 `100000`）时启用分页；省略 `pageSize` 仍返回完整榜单（见[比赛赛制](Contest-Rules.zh-CN.md#预置成绩表与分页排名)）。

### 团队列表、审计详情、活动日历与评测能力

- **团队列表（`team/get`、`team/members`、`team/assignment`）。** 三者均接受可选的从 1 开始的 `page`（默认 `1`，默认页大小 `30`；`team/members` 与 `team/assignment` 的 `pageSize` 可取 `1..100`，资源列表固定 `30`）和 `search`（最多 200 字符，去除首尾空白后不区分大小写按字面子串匹配，`%`、`_` 和反斜杠不作通配符）。当 `search` 是带或不带 `#` 的十进制数字（如 `"31"` 或 `"#31"`）时，还会精确匹配 `team/get` 中各资源条目的 `id` 或 `team/members`、`team/assignment` 中的 `userId`，有权查看的精确命中排在最前（`ids` 同序），同时保留字面文字匹配与全部其余筛选。`team/get` 返回五类资源的 `resourceTotals`（`problems`、`contests`、`discussions`、`assignments`、`files`），支持 `resource` 和 `archived`。`team/get` 与 `team/members` 还支持独立的 `groupPage` 和 `groupPageSize`（`1..200`），按分组编号升序返回 `groupPage`、`groupPageSize`、`groupTotal` 和 `groups`。`team/members` 支持 `status`（`all`、`active`、`pending`、`blocked`）、`group`（数字分组 ID 或 `"none"`）、`ids: true`（仅成员管理员可用，跨页最多返回 1,000 个匹配的用户 ID），以及 `userIds`（1–1,000 个不重复的正整数，例如来自作业的 `assignedUserIds`；先排除未知、非成员及无权查看者，再与其余筛选取交集），返回 `total` 和筛选前可见总数 `memberTotal`。`team/assignment` 返回 `page`、`pageSize` 与 `total`；`team/exportAssignment` 仍导出全部获准的已分配成员。
- **审计日志（`user/queryAuditLogs`）。** 接受可选的带时区偏移 ISO 时间 `from`（包含）与 `until`（不含）；起止倒置或为空返回 HTTP 400。同时传入 `userId` 和 `username` 时须指向同一账号（否则返回 `{error: "NO_SUCH_USER"}`）。摘要返回 9 个标量字段、可见对象元数据及 `canViewDetails`，不含题面正文、回复内容或详细变更载荷（除脱敏后的 AI 摘要元数据外，`details` 省略或为 `null`）。仅站点管理员可传 `detailId` 且 `takeCount: 1`（不传 `cursor` 和 `skipCount`）读取单条 `details`（题面变更含 `{oldStatement, newStatement}`）；非管理员返回 `PERMISSION_DENIED`。关联对象被删除或无权访问时，对象元数据与详情为 `null`。
- **活动日历（`user/getUserDetail`）。** 新增 `activityAvailable: boolean`。为 `true` 时，`submissionCountPerDay` 包含所选 `timezone` 下从早到晚含今天的 377 个自然日练习提交数（可全为 0）；为 `false` 时为空数组 `[]`。
- **题库提交字段（`problem/queryProblemSet`）。** 每行 `submission` 仅返回 `id`、`isPublic`、`codeLanguage`、`answerSize`、`score`、`status`、`submitTime`、`timeUsed` 和 `memoryUsed`（题目元数据保留 `isArchived`）。
- **评测能力（`capacity/hint`、`capacity/status`）。** 两者均要求站点访问权限，未授权调用返回 HTTP 403。读取每 15 秒刷新一次的进程缓存；只有已连接评测机的最新上报才计入（当前会话 60 秒内有心跳且能力信息属于该会话；缓存最长保留 30 秒且不超过已计入心跳的 60 秒有效期，离线评测机未登记撤销状态不再使整份采样变成 `unknown`）。页面不要轮询 `capacity/hint`。
  - `POST /api/capacity/hint`（登录且有站点访问权限的用户）：在耗时操作前发送 `{"role": "Submission"|"Hack"|"SelfEvalPrepare"|"SelfEval"|"AiExecution", "architecture"?: "64"|"32", "locale"?: "zh_CN"|"en_US"}`（默认 `architecture` 为 `"64"`，默认语言为英语）。返回 `{state: "available", queued: 0}`、`{state: "waiting", queued, message}`（如“目前有 3 个同类任务正在等待。”，不承诺顺序或时长）或 `{state: "unavailable"|"unknown", message}`。
  - `POST /api/capacity/status`（仅站点管理员，请求体 `{}`）：返回 `{status: "unknown"}` 或 `{status: "ok", checkedAt, onlineJudges, rows}`，包含十行角色 × 目标位数组合（`role`、`architecture`、`requiredProtocol`、`compatibleJudges`、`slots`、`protocols`、`hosts`、`queued`、`oldestEligibleAt`、`ageSeconds`）。`slots` 为共享兼容容量（勿跨角色相加）；`queued` 仅计已到可领取时间的等待任务（不含租约中和延迟重试任务）。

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

### 讨论、回复、比赛、团队与 AI 任务的幂等创建

以下五个创建接口接受可选的顶层 `operationId`（客户端 UUID，不区分大小写）和 `expectedOwnerId`（正整数），并在创建记录的同一数据库事务中写入 `site_operation`：

| POST 路由 | 与原请求同级追加 | 仍保留的原响应 |
| --- | --- | --- |
| `discussion/createDiscussion` | `{title, content, problemId?, type?}` | `{discussionId}` |
| `discussion/createDiscussionReply` | `{discussionId, content}` | `{reply}` |
| `contest/save` | 仅新建（省略 `id`），置于顶层与 `data` 同级 | `{id}` |
| `team/create` | `{name, description?, joinPolicy?}` | `{teamId}` |
| `ai/start` | 手动发起的任务（`{action, problemId?, ...}`；即使与进行中任务合并也会记录任务 UUID） | `{job}` |

- 回执保留 **30 天**（每个后端每分钟最多清理 5,000 条过期记录），按所有者、操作类型和 UUID 隔离，不设级联删除外键，因此删除已创建的记录后重放也不会重建。过期后重试可能创建新记录。
- 重放会重新校验对原记录的当前访问权限并返回原接口响应结构。`ai/start` 导入重试在 30 天内沿用原请求和 `operationId`（仍省略 `problemId`）：即使草稿题目已创建或暂存上传已过期，只要草稿仍存在且可编辑，通过权限校验后仍返回原 `job.id` 和已分配的 `job.problemId`（任务已删除返回 `NO_SUCH_JOB`，题目已删除返回 `NO_SUCH_PROBLEM`，撤权返回 `PERMISSION_DENIED`）。新写入照常执行权限、会话、验证码和工作量证明校验。
- `expectedOwnerId` 不匹配返回 HTTP 409 `OPERATION_OWNER_CHANGED`；同一 key 用于不同内容返回 HTTP 409 `OPERATION_CONFLICT`。切换账号、失去权限或记录已删除时不要自动重发；发起新修改请换用新 UUID。未传键时沿用旧行为（结果不明的写入请先核对再重发）。题面编辑仍使用 `revision` 和 `STATEMENT_CHANGED`。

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

- **导入预检与附件选择。** 新客户端使用 `POST /api/ai/v2/estimate` 与 `POST /api/ai/v2/jobs`（见[分步出题与“求解并验证”（`api/ai/v2/estimate`、`api/ai/v2/jobs`）](#分步出题与求解并验证apiaiv2estimateapiaiv2jobs)）。旧有 `POST /api/ai/importPreflight` 与 `POST /api/ai/start` 路由仍可使用（支持 `import` 的 `workflow: "draft_only"`、仅限旧版 `POST /api/ai/start` 的 `workflow: "metadata_only"`，以及 `metadataSteps`、`skipTutorial`、`stageMaterial`、`materialHandle` 和 `scopeDigest`）。使用旧路由在 `ai/prepareAttachment` 之后确认导入时，传入 `attachmentSelection: {digest, publicFileIds}`（传 `[]` 或省略均保持全部文件私有）。遇到 `ATTACHMENT_REVIEW_CHANGED` 或 `INVALID_ATTACHMENT_SELECTION` 时，清空勾选并重新预检。

- **题解状态（`POST /api/ai/tutorialStatus`）。** 传入 `{"discussionId":123}`。不可用或无权查看时返回 `{"tutorial":null}`；否则保留原有 `status`、`samplesPassed` 和 `corrected` 字段，并新增 `assurance`（`"untested"`、`"sample-tested"`、`"independently-verified"`、`"active"`、`"data-tested"`、`"superseded"`、`"rejected"`）。`"data-tested"` 用于没有第二份独立程序的已启用数据（例如交互题和通信题）。请优先展示 `assurance`；旧记录回退映射为 `no-code`/`unchecked` → `untested`、`passed-samples` → `sample-tested`、`qualified` → `active`，`rejected`/`superseded` 不变。测试仅覆盖代码。多步骤任务中若无可用参考程序，会跳过题解并记录警告 `TUTORIAL_REFERENCE_UNAVAILABLE`。修订仍使用 `POST /api/ai/correctTutorial`，保留原讨论编号、标题与可见性。

- **生成次数预估。** `ai/importPreflight.estimatedGenerations` 与 `ai/retryPreview.newGenerations` 给出单次尝试的逻辑模型生成次数：`ordinary`（`{min, max}`）、`contingent`（`{min, max}`）、`maximum`（整次尝试上限，不要将 `contingencies` 逐项相加）及 `contingencies`（`[{step, max}]`）。兼容旧字段 `min` 和 `max` 分别等于 `ordinary.min` 与 `maximum`。两个重试预览同时返回 `attemptSeconds`（可用秒数，无记录时限时为 `null`），并在确认时核对。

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

## AI 任务接口（`api/ai/v2/jobs/{id}`）

基础路径为 `/api/ai/v2/jobs/{id}`（小写 UUID）。读取返回 HTTP `200`，写入返回 HTTP `201`，响应头均带 `Cache-Control: private, no-store`。所有接口都只允许已登录的**任务所有者**调用（管理员同样受限；查看他人任务的用量仍使用 `POST /api/ai/jobDetail`），并要求具备 `ViewSite`、AI、题目编辑与证据读取权限。同源 Cookie 请求需携带 `X-Session-Mode: cookie`，外部来源使用 `Authorization: Bearer <token>`；收到 `X-Session-Ended: 1` 时视为会话已结束。旧有路由（`ai/start`、`ai/jobs`、`ai/jobsSummary`、`ai/jobDetail`、`ai/candidate`、`ai/approveCandidate`、`ai/discardCandidate`、`ai/failures`、`ai/failureArtifact`、`ai/downloadFailureArtifact`、`ai/replayFailure`、`ai/repairChange`、`ai/correctTutorial`、`ai/exportDiagnostic`）继续保留。

| 方法与路径 | 查询参数 / 请求体 | 响应 DTO | 说明 |
| --- | --- | --- | --- |
| `GET /api/ai/v2/jobs/{id}` | 可选 `?ifRevision=<正整数>` | `AiJobStatusV2Dto` 或 `AiUnchangedV2Dto` | 先鉴权再比对 `ifRevision`；命中时跳过历史扫描并返回 `{version, id, revision, unchanged: true}`。页面重新聚焦、操作后以及审核/暂停/发布期间每 30 秒应发起一次不带 `ifRevision` 的完整读取 |
| `GET /api/ai/v2/jobs/{id}/events` | `?cursor=<游标>` 或 `Last-Event-ID`（后者优先；省略或为 `0` 时从快照开始） | `text/event-stream`（`AiJobEventDto`、`AiJobStatusV2Dto`） | 返回 `Cache-Control: private, no-store, no-transform` 与 `X-Accel-Buffering: no`。约每 12 秒发送 `: heartbeat`，约每 2 秒检查 SQL 修订号，`retry: 3000` |
| `GET /api/ai/v2/jobs/{id}/artifacts` | 无 | `AiArtifactsV2Dto` | 最多返回 128 项（超出时 `truncated: true`）。顶层 `expired: true` 表示工作区已退役。仅作者可读项返回 `ref`、`bytes` 与 `expiresAt`；受保护项元数据为 `null`，状态为 `retained`、`legacy`、`expired` 或 `missing` |
| `GET /api/ai/v2/jobs/{id}/verification` | 无 | `AiVerificationV2Dto` | 含 `obligations`、`publication`、`coverage`、`agreement`（`passed`、`failed`、`unknown`）、按 `build`/`run`/`comparison`/`operation`/`storage`/`qualification`/`final` 分组的 `receipts`（跨类型勿相加；`fresh` 与结果列重叠）、`evidence`（`retained`、`expired`）与 `expired` |
| `GET /api/ai/v2/jobs/{id}/retry` | `?mode=<方式>`（仅 `mode=repair` 时必填 `&role=<程序角色>`） | `AiRetryPreviewV2Dto` | 只读预览。可选 `mode`：`continue`、`validate-samples`、`std`、`replace-scoring`、`regenerate`、`repair`。返回 `previewDigest`、`attemptSeconds`（可用秒数；无记录时限的旧任务为 `null`）、`keep`、`repeat` 与 `paid`（`minimum`、`ordinary`、`maximum`、`uncertain`、`resumable`、`heldTokens`）。仅 `mode=replace-scoring` 另返回 `proposedDigest`（64 位小写十六进制 SHA-256）：只有在相同所有者、任务与修订号的新鲜授权详情满足 `scoringReview.proposedDigest === preview.proposedDigest` 时才展示方案并允许确认 |
| `POST /api/ai/v2/jobs/{id}/retry` | `AiRetryV2Dto`：`{mode, role?, expectedRevision, previewDigest}` | `AiRetriedV2Dto`（`{version, id, revision, queued, previewDigest}`） | 确认时绑定 `expectedRevision`、`previewDigest` 与 `attemptSeconds`（不要附加额外摘要字段）。确认重试会在入队及当前站点上限内重置本次尝试计时；剩余预算不足时返回 `AI_BUDGET_EXCEEDED`，同一修订号下 `replace-scoring` 方案变更返回 `RETRY_PREVIEW_CHANGED`。保留期内重发完全相同的请求体可幂等重放原始入队回执（即使任务已开始运行） |
| `POST /api/ai/v2/jobs/{id}/cancel` | `AiCancelV2Dto`：`{expectedRevision, attempt?}` | `AiCancelledV2Dto`（`{version, id, revision, status, cancellation, publication}`） | 传入当时看到的修订号（切勿自动换成更新的修订号）。传入 `attempt` 时：尝试号不匹配返回 HTTP `409` `STALE_ATTEMPT`，已完成或已取消的任务返回 HTTP `409` `JOB_FINISHED`（响应体含当前 `publication`），`expectedRevision > job.revision` 返回 `STALE_REVISION`。省略 `attempt` 时保持旧版幂等行为：重复取消返回当前事实而不产生第二个栅栏，已完成的任务返回当前状态、`cancellation: null` 与实际 `publication` |

### `null` 的含义、游标与事件格式

- **`null` 表示未知，绝不代表 0。** 已知为零时会返回 `0`。`expiresAt: null` 表示没有固定清理时间。旧的取消记录可能返回 `state: "unknown"`、`fence: null` 与空的 `facts`。
- **游标**为十进制字符串，上限 `9223372036854775807`（请用 `BigInt` 比较）。ID 之间存在空洞属正常现象。
- **SSE 事件：**
  - `change`：携带 `AiJobEventDto`（`{id, jobId, createdAt, payload}`）。`payload.kind` 为 `phase`（`phase`、`obligation?`、`blocker?`、`resumable?`）、`progress`（`obligation`、`count`、`total: number | null`——可替换，勿在客户端累加）、`operation`（`operationId`、`operationKind`、`status`、`outcome?`）、`workspace`（`revisionNumber`）或 `cancellation`（`fact`）。同一任务尝试与职责的相邻进度事件会合并。
  - `snapshot`：建立连接及状态更新时下发的完整 `AiJobStatusV2Dto`；即使 ID 与修订号相同也应应用。
  - `reset`：游标缺失、过期、属于他人或落后超过 64 条变更时下发完整 `AiJobStatusV2Dto`，客户端须替换全部本地状态与游标（可能返回游标 `0`）。
- **流限制与重连：** 跨进程每账号最多 4 个并发连接（Redis `ai:v2:streams:<ownerId>`，30 秒租约），每后端进程最多 64 个。每次发送前都会重新核验会话与权限；权限撤销会直接关闭连接。意外断开或连续 25 秒无字节时，应遮蔽敏感面板、立即发起一次授权 `GET`，再按 3、6、12、24、30 秒退避重连（HTTP `429` 至少等待 30 秒）。

### 取消事实字段

`cancellation.state` 取值为 `requested`、`stopping`、`stopped` 或 `unknown`。`fence` 为阻止后续发布的修订号。`provider` 取值为 `pending`、`confirmed`、`unknown` 或 `none`；`remote` 取值为 `pending`、`acknowledged`、`expired`、`unknown` 或 `none`（租约过期绝不构成确认；`acknowledged` 要求原评测机连接以相同任务和栅栏确认已停止，或任务原本已完成）。`cleanup` 与 `settled` 相互独立。有序的 `facts` 取自 `requested`、`stopping`、`local-stopped`、`remote-acknowledged`、`provider-confirmed`、`provider-unknown`、`cleanup-complete`、`accounting-complete`。

### 错误码

预期错误返回 `{"error":"<错误码>","message":"<错误码>"}`（`409` 使用 `AiConflictV2Dto`）。出错后切勿回退调用旧版写入路由。

| HTTP | 错误码与处理 |
| --- | --- |
| `400` | `INVALID_AI_CONTRACT`、`INVALID_JOB_CURSOR`（清空游标一次并重新拉取快照）、`INVALID_RETRY_MODE` 或安全的 AI 拒绝码 |
| `403`、`404` | `PERMISSION_DENIED`、`NO_SUCH_JOB`、`NO_SUCH_PROBLEM`（停止重连、清空缓存数据并重新核对登录状态） |
| `409` | `STALE_REVISION`、`STALE_ATTEMPT`、`JOB_FINISHED`（带 `attempt` 取消已结束任务时附带 `publication`）、`RETRY_PREVIEW_CHANGED`、`AI_JOB_BUSY`、`PROBLEM_AI_BUSY`、`JOB_NOT_FAILED`、`AI_PAUSED`、`ARTIFACT_UNAVAILABLE`、`WORKSPACE_QUOTA`（刷新任务并重新获取预览后再确认） |
| `429` | `STREAM_LIMIT`、`TOO_MANY_ACTIVE_JOBS`（退避并保持单个轮询循环） |
| `5xx` / 网络中断 | 保留 `X-Request-Id`；读取需重新鉴权，不确定的写入在发出新请求前应先用原请求体核对或重放回执 |

## AI 模型设置、兼容性检查与费用

以下接口均为 `/api/ai/` 下的 `POST`，成功返回 HTTP `201`。预期内的业务错误也返回 HTTP `201` 且结构为 `{"error":"<错误码>","message":"<错误码>"}`（应先检查 `error`）；DTO 参数校验失败返回 HTTP `400`。均要求 `ManageAiConfiguration` 权限（或管理员身份）。仅 `previewModelCheck` 和 `checkModel` 接受可选的 `ownerId`（仅限本人或管理员，且始终使用目标账号已保存的密钥、地址与网络权限，绝不接受浏览器传入的凭据或地址）。

- **`POST /api/ai/saveConfiguration`** 新增 `resetRoles: Role[]`（缺失视为空数组）。切换服务商类型或地址时会清除不兼容的 `preferences.roles` 覆盖项，使这些角色改回默认模型；用量上限、留存策略和回退方式保持不变。
- **`POST /api/ai/modelSettings`**（请求体 `{}`）：返回 `{revision, adapterRevision, preferences, resetRoles, siteRetention, retention, fallback, runningUntil, roles, budgets}`，其中 `adapterRevision` 为 `4`。每个角色（`default`、`solver`、`verifier`、`generator`、`validator`、`checker`、`tutorial`、`extraction`、`metadata`、`difficulty`、`repair`）返回 `{role, provider, endpoint, model, reasoning, configured, prices, status, check}`，`status` 表示新鲜度（`unchecked`、`current`、`stale`、`expired`）而非通过与否。`resetRoles` 会一直保留到下次成功调用 `saveModelSettings`。`budgets` 返回 9 类任务（`solve`、`data`、`complete`、`verify`、`repair`、`extraction`、`metadata`、`difficulty`、`tutorial`）的 `{task, site, effective}`。
- **`POST /api/ai/saveModelSettings`**（`{revision, preferences}`）：替换当前账号的完整偏好并返回最新设置（同时清空 `resetRoles`）。传入 `preferences: {}` 可恢复站点默认值。`preferences` 支持 `retention`（`none`、`continuation`、`background`，不得高于 `siteRetention`）、`fallback`（`action`、`refuse`）、`currency`（设置任何 `cost` 时须与站点价格表一致的三位大写币种）、`roles`（模型 1–200 字符、推理设置 ≤50 字符）和 `budgets`（`0`–`1000000000` 整数，`cost` 可为小数或 `null`；`0` 表示禁止使用）。未知字段会被拒绝。
- **`POST /api/ai/previewModelCheck`**（`{role, ownerId?}`）：不向服务商发请求。返回 `{confirmation, expiresAt, plan}`，其中 `expiresAt` 为 5 分钟后到期的毫秒时间戳，`plan` 包含 `{provider, endpoint, model, reasoning, retention, background, budget: {generations: 14, inputTokens: 24576, outputTokens: 1792, seconds: 60}, sends, estimate, capabilities, revision: 4, validDays: 7}`。
- **`POST /api/ai/checkModel`**（`{role, ownerId?, confirmation, expiresAt}`）：禁用自动重试；认领时即消费确认令牌（90 秒 `runningUntil` 租约）。每次付费请求前重新核验权限，遇到 HTTP `429` 立即停止后续检查项，单次回复上限 128 个输出 token（数值推理预算 ≥128 时跳过推理和原生工具检查，记为 `untested`/`blocked`），返回有效期 **7 天**的 `{revision, checkedAt, expiresAt, retention, results}`。完成后请重新拉取 `modelSettings` 获取最新 `revision`。
- **`POST /api/ai/usage`**（`{"days": 30}`，整数 `1`–`366`）：新增 `accounting`（`{requests, covered, complete, truncated, input, uncached, read, write, output, visible, reasoning, searchCredits, cost, currency, priceTableVersion}`）。请使用互不重叠的分项（`uncached + read + write` 与 `visible + reasoning`），切勿与总计重复相加。`null` 表示未知；周期内传输记录超过 2,000 条时标记 `truncated: true` 并将总计置为未知。恢复与取消沿用认领时保存的模型与价格快照（`ai_response_checkpoint.pricing`）。

常见错误码：`MODEL_SETTINGS_CHANGED`、`INVALID_MODEL_SETTINGS`、`INVALID_SITE_MODEL_POLICY`、`AI_BUSY`、`AI_PAUSED`、`AI_BUDGET_EXCEEDED`、`AI_REQUEST_EXCEEDS_BUDGET`、`AI_JOB_REQUEST_LIMIT`、`AI_TOOL_LIMIT`、`AI_CAPABILITY_REQUIRED`、`PROVIDER_RETENTION_DENIED`、`AI_PRICE_UNKNOWN`、`RESPONSE_PROVIDER_BINDING_CHANGED`、`PROVIDER_MODEL_CHANGED`、`PROVIDER_OUTPUT_LIMIT_EXCEEDED`、`PROVIDER_DATA_BLOCKED`、`PROVIDER_RATE_LIMITED`、`PROVIDER_ACKNOWLEDGEMENT_UNKNOWN`、`PROVIDER_RESULT_UNRECOVERABLE`、`DATABASE_CONFLICT`（数据库繁忙，未向服务商发送请求，可重试该步骤）、`DATABASE_CONFLICT_UNCERTAIN`（请求可能已发出并计费；重试前请先核对用量，任务会像确认丢失后一样等待所有者处理）、`RESPONSE_RECOVERY_EXPIRED`、`RESPONSE_RECOVERY_INTERRUPTED`、`RESPONSES_RECOVERY_UNSUPPORTED`、`INVALID_RESPONSES_RECOVERY`、`PROVIDER_CANCEL_UNSUPPORTED`、`INVALID_TOOL_CALL`、`CONTINUATION_UNAVAILABLE`、`CONTINUATION_TOO_LARGE`、`AI_TOOL_RESULT_LIMIT`、`TURN_IDENTITY_CONFLICT`、`TOOL_RESULT_MISMATCH`。

## 分步出题与“求解并验证”（`api/ai/v2/estimate`、`api/ai/v2/jobs`）

这两个路由同时负责分步出题与“求解并验证”，由 `goal` 决定任务类型（`import`、`metadata`、`translate`、`tutorial`、`complete`、`solve`、`verify` 或 `data`）。写入返回 HTTP `201`，带 `Cache-Control: private, no-store`。读取成功响应体前先检查已有的 HTTP `201` `{error, message?}` 信封。切勿在日志中记录题面材料、句柄、提示词、搜索结果或服务商回复。

### 分步出题目标（`import`、`metadata`、`translate`、`tutorial`、`complete`）

`POST /api/ai/v2/estimate`（`AiAuthoringDto`）不调用模型、搜索或评测机；可暂存上传内容并返回不透明的 `materialHandle`。不要传入 `null`。

| `goal` | 输入 | 执行内容 |
| --- | --- | --- |
| `import` | 上传材料 | 仅创建私有草稿；不补全信息、不写题解、不生成测试数据 |
| `metadata` | 上传材料或 `problemId` | 上传时先建私有草稿，再执行所选题目信息任务 |
| `translate` | `problemId` | 翻译题面（默认补全缺失内容） |
| `tutorial` | `problemId` | 基于已启用的已验证参考程序创建中英文两篇题解 |
| `complete` | 上传材料或 `problemId` | 按需建草稿、执行所选题目信息、生成传统题测试数据及可选题解 |

- **材料输入：** 提供 `markdown`（1–500,000 字符）、`image`（PNG/JPEG/WebP/GIF data URL，最多 15,000,000 字符；客户端建议限制 10 MiB）或两者兼有；单独传 `attachmentToken` 表示本站原生 v1/v2 题目包（仅提取题面、样例、类型、具名文件与限制，不安装本地标签、标识、私有资源、评测程序或生效数据；完整迁移请使用专用题目包导入接口）；或传 `problemUrl`（最多 2,048 字符，指向已启用网站的题目直接 HTTPS 链接：`atcoder`、`codeforces`、`luogu`、`qoj`、`uoj`）。随文本/图片附带的 `.zip` 仍使用 `POST /api/ai/prepareAttachment`（22–67,108,864 字节）单次上传至 `signedUploadRequest`。通过 `GET /api/auth/getSessionInfo` 读取 `serverPreference.misc.aiUrlImportJudges`（当前账号同时拥有 `UseAi` 和 `ImportProblem` 时返回已启用网站列表，否则为 `[]`）。
- **题目链接规则：** `problemUrl` 仅在 `POST /api/ai/v2/estimate` 且 `goal` 为 `import`、`metadata` 或 `complete` 时接受，且不得与 `problemId`、`expectedRevision`、`markdown`、`image`、`attachmentToken`、`attachmentSelection`、`problemType`、`communicationMode` 或 `materialHandle` 同时传入。切勿在 `POST /api/ai/v2/jobs` 中传 `problemUrl`（会返回 `INVALID_IMPORT_MATERIAL`）；重新预估或确认启动时请复用返回的 `materialHandle`。
- **材料句柄与文件选择：** 首次上传预估返回 `materialHandle` 与 `materialExpiresAt`（**9 分钟**；重复预估保留原到期时间，且不会延长 ZIP 上传令牌的 24 小时有效期）。后续预估改传 `materialHandle` **替代** `markdown`、`image`、`attachmentToken` 和 `problemUrl`（混传原材料与句柄无效）。确认后，已审核的 ZIP 副本会随任务保存，因此长时间排队或重启无需重新上传（在安装完成或最终取消后清理）。包含压缩包时，`attachmentReview`（`{digest, entries, skippedFiles, originalPrivate: true}`）列出条目；变更公开勾选时在重新预估和启动中传入 `attachmentSelection: {digest, publicFileIds}`（传 `[]` 或省略均保持全部私有；切勿为 `private_helper`、`validation_pair`、`unknown` 或跳过文件显示勾选框）。
- **可选参数：** `problemType`（`"Traditional"`、`"Interaction"`、`"Communication"`，省略则自动识别）、`communicationMode`（`"run-twice"` 或 `"grader"`）、`metadataSteps`（`["source","translate","tags","difficulty"]` 的无重复子集，省略则四项全选）、`complete` 下的 `skipTutorial: true`、`workflow`（`"default"` 或 `"qualify_first"`）、`count`（`5`–`1000`，默认 `20`）、`corpusPolicy`（`"private"`、`"summaries"`、`"model_visible"`）、`allocationMode`（`"coverage"`、`"score_ratio"`）、`candidatePreview` / `candidateSubmissionIds`（最多 10 个不重复正整数；传入即强制审核）、`translationTarget`（`"zh_CN"`、`"en_US"`）、`translationMode`（`"fill_missing"`、`"review"`），已有题目传 `problemId` 与可选的 `expectedRevision`。
- **预估响应：** 返回 `engine`、上传时的 `materialHandle` / `materialExpiresAt`（已有题目返回 `expectedRevision`）、`scopeDigest`（64 位小写十六进制）、`scope`（`actions`、`requirements`、`unavailable`、`optionalUnavailable`、`gaps` 如 `UNSUPPORTED_AI_TASK_CONTRACT`、`TUTORIAL_CORRECTION_UNAVAILABLE`、`UNVERIFIED_AI_FILE_IO`）、`sources`（`{kind: "photo" | "markdown" | "text" | "package" | "url", attachment}`）、`extraction`（`"structured"` 或 `"model"`）、`problemUrl` 预览时可选的 `urlReview`（`{judge, problemKey, canonicalUrl, retrievedAt, resourceLabels, statementDigest, sourceTags, statement}`）、`searchPolicy`（`"off" | "optional" | "required"`）、`expectedCases`、`estimatedGenerations`、`phases`（`[{action, purpose, model?, optional}]`）及 `limits`（`paused`、`jobRequests`、`userDailyRequests`、`userDailyTokens`、`concurrentRequests`；`0` 表示不限制）。`extraction: "structured"` 要求各栏目非空、样例成对紧邻、限制带明确单位（如 `1000 ms`、`256 MiB`）且具名文件提示清晰（写在样例之后也可）；任何不明确之处（含通信题类型）都会交给模型或作者。对于 `tutorial`，预览已会对照当前评测设置检查启用参考程序的具名文件。`unavailable` 和 `gaps` 非空前应禁用开始按钮。在 `POST /api/ai/jobDetail` 中，所有者读取链接 `import` 任务时会包含 `importOrigin`（`{judge, problemKey, canonicalUrl, retrievedAt}`）。

```json
// POST /api/ai/v2/estimate（首次上传）
{"goal":"import","markdown":"# Sum\n## Description\nAdd a and b.\n## Input\nTwo integers.\n## Output\nTheir sum.\n## Sample Input\n```\n1 2\n```\n## Sample Output\n```\n3\n```"}

// POST /api/ai/v2/estimate（题目链接）
{"goal":"import","problemUrl":"https://uoj.ac/problem/1"}
// -> {"engine":"graph","extraction":"structured","sources":{"kind":"url","attachment":false},"searchPolicy":"optional","materialHandle":"<opaque>","materialExpiresAt":"...","scopeDigest":"<64 lowercase hex>","urlReview":{"judge":"uoj","problemKey":"1","canonicalUrl":"https://uoj.ac/problem/1","retrievedAt":"...","resourceLabels":{"time":"1 s","memory":"256 MiB"},"statementDigest":"<64 lowercase hex>","sourceTags":[],"statement":{...}}}

// 使用句柄重新预估并缩小题目信息范围
{"goal":"metadata","materialHandle":"<opaque>","metadataSteps":["translate","difficulty"]}

// POST /api/ai/v2/jobs（确认当前范围；切勿再发送原材料或 problemUrl）
{"goal":"import","materialHandle":"<opaque>","scopeDigest":"<64 lowercase hex>","expectedOwnerId":7,"clientOperationId":"970c37ab-f17c-41d7-9b1d-939c095b123e"}
// -> {"id":"880fd264-3d60-46b9-9ca5-9bde7c5545dc","revision":1}
```

对于 `POST /api/ai/v2/jobs` 的所有目标，都须原样回传已确认的选项、`materialHandle` 或 `expectedRevision`、最新的 `scopeDigest`、`expectedOwnerId` 以及每次确认生成的 UUID `clientOperationId`。已确认的模型、搜索和保留设置会被固定：若在运行前变更，任务会以 `AI_SCOPE_CHANGED` 停止且不发送任何请求。编辑题面会使早先的来源核查失效；被拒绝的回答仅在确认重试时重新生成，可能再次计费。响应丢失时使用完全相同的请求体（含 `clientOperationId`）重试；更改选项后必须重新预估、确认并使用新 UUID。旧版 `ai/importPreflight` 与 `ai/start` 路由继续保留可用。

| 错误码 | 客户端处理 |
| --- | --- |
| `AI_SCOPE_CHANGED`、`AI_SCOPE_CONFIRMATION_REQUIRED` | 重新预估并再次确认 |
| `OPERATION_CONFLICT`、`OPERATION_OWNER_CHANGED`（`409`） | 停止；核对当前登录账号与任务列表 |
| `PROBLEM_CHANGED_DURING_AI`、`PROBLEM_AI_BUSY` | 刷新题目或打开正在运行的任务 |
| `INVALID_IMPORT_MATERIAL`、`INVALID_ATTACHMENT_TOKEN`、`ATTACHMENT_SIZE_MISMATCH`、`ATTACHMENT_REVIEW_CHANGED` | 清除过期或已变化的句柄，重新上传并重新勾选公开文件 |
| `INVALID_ATTACHMENT_SELECTION` | 清空勾选并重新检查当前列表 |
| `INVALID_IMAGE`、`INVALID_AI_SAMPLE`、`INVALID_AI_RESOURCE_LIMITS`、`INVALID_AI_FILE_IO`、`UNVERIFIED_AI_FILE_IO`、`UNREADABLE_STATEMENT`、`INVALID_AI_STATEMENT`、`INVALID_PACKAGE`、`INVALID_ZIP` | 保留编辑内容并修正提示的输入 |
| `AI_PROBLEM_TYPE_MISMATCH`、`INVALID_AI_PROTOCOL`、`AI_IMPORT_TYPE_UNSUPPORTED`、`UNSUPPORTED_AI_TASK_CONTRACT` | 核对题目类型与文件证据；支持时提供仅创建私有草稿 |
| `PERMISSION_DENIED`、`LLM_NOT_CONFIGURED`、`SEARCH_NOT_CONFIGURED`、`AI_PAUSED`、`AI_BUDGET_EXCEEDED`、`AI_JOB_REQUEST_LIMIT` | 显示缺少的权限、设置或上限；提供更小的范围 |
| `AI_PROVENANCE_POLICY`、`TUTORIAL_CORRECTION_UNAVAILABLE` | 保留草稿；先核实来源或启用兼容的已验证参考程序 |
| `PROVIDER_DATA_BLOCKED`、`RESPONSE_PROVIDER_BINDING_CHANGED` | 停止并检查服务商设置；不要展示服务商返回内容 |
| `URL_UNSUPPORTED`、`URL_ACCESS_DENIED`、`URL_NOT_FOUND`、`URL_ID_MISMATCH`、`URL_INCOMPLETE`、`URL_FORMAT_UNSUPPORTED`（`400`） | 响应体包含 `reason`（与样例相关时附带从 1 开始的 `sample`）；修正链接，或对访问/不完整/格式拒绝改用手动录入 |
| `URL_TIMEOUT`（`504`） | 响应体包含 `reason`（`timeout` 或 `unreachable`）；稍后重试 |
| `URL_RATE_LIMITED`（`429`） | 响应体包含 `reason`（`account`、`judge`、`upstream`）和 `retryAfter`（秒）；等待后再试 |

### “求解并验证”目标（`solve`、`verify`、`data`）

从 `/api/auth/getSessionInfo` 读取只读布尔值 `serverPreference.misc.aiSolutions`（仅在 `LLMOJ_AI_AGENT_ENABLED=1` 时为 `true`）。通过 `POST /api/problem/getProblem`（带 `localizedContentsOfAllLocales: true`）获取已保存的题目，并将完整的 `statementRevision`（含 `.digest`）作为 `expectedRevision` 传入。`expectedOwnerId` 必须是当前登录账号。

- **`POST /api/ai/v2/estimate`**（`AiEstimateV2Dto` → `AiEstimateViewV2Dto`）：可重复调用，不付费、不占预留、不写对象。支持 `solve`、`verify` 和 `data` 三个目标：
  - `solve`：`{goal: "solve", problemId, expectedOwnerId, expectedRevision, independent?: boolean, reading?: string, limits?: {...}}`。`independent` 默认 `true`；设为 `false` 时至少需要 1 个公开样例。可选的 `reading`（非空 UTF-8、≤512 字符、不含 NUL）作为所有者提供的题意说明发送给两个角色。
  - `verify`：`{goal: "verify", problemId, expectedOwnerId, expectedRevision, source, limits?: {...}}`。要求非空 UTF-8 C++ 源码（不含 NUL，≤256 KiB）；`independent` 不能为 `false`。
  - `data`：`{goal: "data", problemId, expectedOwnerId, expectedRevision, fromSolution: {id, revision, digest}, count}`（`count` 为 `5`–`1000`）。在独立的 `graph` 任务中运行正式验证并强制候选审核；不接受 `source`、`independent` 或 `limits`。
  - `solve`/`verify` 的可选 `limits` 只能收紧 `turns`、`toolCalls`、`sessions`、`wallSeconds`、`tokens`、`outputTokens`、`reasoningTokens`、`costMicros`（非负整数；使用默认值时请省略而非传 `0`）。
  - 返回 `scopeDigest`、`engine`（`hybrid` 或 `graph`）、`review`（`private` 或 `candidate`）、`permissions`、`obligations`、`samples`、`cases`、`assurance`（`samples`、`independent-small`、`official-candidate`）、`models`、`context`、`retentionDays`、`execution`、`requires`、`generations`（`{minimum, ordinary, maximum}`）、`budget` 与可空的 `price`（`{currency, date, maximumMicros}`）。
- **`POST /api/ai/v2/jobs`**（`AiStartV2Dto` → `AiAdmittedV2Dto` `{version, id, revision: 1}`）：原样回传 `estimate` 的选择内容，并附加 `optIn: true`、每次确认生成的 UUID `clientOperationId` 以及返回的 `scopeDigest`。重复提交完全相同的请求体仍返回创建回执（`revision: 1`），即使任务已开始或完成；实时状态请拉取 `GET /api/ai/v2/jobs/{id}`。切勿回退调用 `ai/start`。
- **现有接口中的 `solution` 字段：**
  - `GET /api/ai/v2/jobs/{id}`（及 SSE 快照）新增可选的 `solution`（`{sessions, turns, tools, operations, maxOperations, checks, repairs, plannedCases, compiled, samples, differential, error, result}`），且 `engine` 为 `"hybrid"`。封存前 `result` 为 `null`；`error` 为安全错误码或 `null`。
  - `GET /api/ai/v2/jobs/{id}/verification` 新增 `resources`（`{assignments, wallMs, cpuMs, cases, comparisons, launches, bytes, storedBytes, artifacts, costMicros, currency}`）和 `solution`（无结果或已过期时为 `null`）：含 `verdict`（`passed`、`counterexample`、`rejected`、`review`）、`reason`（`request`、`attribution`、`repeat`、`limit`、`unstable`、`inconclusive`、`similar`、`coverage`）、`assurance`（`samples`、`independent-small`、`none`）、`digest`（仅通过时有值）、`samples`、`confirmations`、`differential`（`{checked, distinct, compared}` 或 `null`）、`decision`（`reason: "request"` 时的 `{question, alternatives}`）、`reading`、`explanation`、`complexity`、`explanationCurrent`、`checks[]`（`phase`、`kind`、`subject`、`current`、`requested`、`passed`、`cases`、`comparisons`、`outcome`、`failure`）与 `repairs[]`（`before`、`after`、`check`、`diff`、`added`、`removed`、`truncated`）。所有文本与差异须按不可信纯文本渲染。
- **`GET /api/ai/v2/jobs/{id}/solution?digest={digest}`**：仅在已完成通过、摘要匹配、封存保留且作者仍有权限时返回 `application/octet-stream`（`solution.cpp`）。登出或切换账号时中止下载，保存前再次核对会话。
- **补充错误码：** `AI_SOLUTION_DISABLED`、`AI_INDEPENDENT_REQUIRED`、`AI_SCOPE_CHANGED`、`AI_OPERATION_CONFLICT`、`SOLUTION_UNAVAILABLE`、`AI_NO_PROGRESS`、`AI_UNCHANGED_PATCH`、`AI_PROPOSAL_REQUIRED`、`AI_REVIEW_REQUIRED`、`AI_CAPABILITY_UNSUPPORTED`、`SANDBOX_UNAVAILABLE`、`INVALID_TOOL_CALL`、`AI_HELPER_SETTINGS_UNSUPPORTED`、`INVALID_AI_FILE_IO`、`AI_MANIFEST_DISABLED`。

### 经核验的数据与辅助程序目标（不带 `fromSolution` 的 `data`、`strengthen`、`validator`、`checker`、`helper`、`repair`）

在同一开关 `serverPreference.misc.aiSolutions` 下，`POST /api/ai/v2/estimate` 与 `POST /api/ai/v2/jobs` 将不带 `fromSolution` 的 `data`、`strengthen`、`validator`、`checker`、`helper` 和 `repair` 分发至 `VerificationGoals`。不要传入 `null`、额外字段、隐藏测试数据或提交正文。确认启动时同样须携带 `optIn: true`、返回的 `scopeDigest` 与新生成的 UUID `clientOperationId`。

- **预估输入：** `{goal, problemId, expectedOwnerId, expectedRevision}`，另加：
  - `data`（默认 `20`）与 `strengthen`（可选；默认为现有组数加上新反例空间，上限 `1000`）上的 `count`（`5`–`1000`）。
  - `data` 与 `strengthen` 上可选的 `candidateSubmissionIds`（最多 10 个不重复正整数）。
  - 可选的 `controls`（仅传统题；从 1 开始的任意子任务子集；`input` 与 `subtask` 必填；校验器另含 `boundary`、`invalidInput`、`whitespace: "tokens" | "strict"`；检查器另含 `answer`、`alternative`、`invalidOutput`；可选 `bounds`、`edges` 和 `1`–`99` 的 `partial` 分值；每项最大 `65,536` 字节，总计 `1 MiB`）。绝不发给模型。
  - 可选的 `protocol`（适用于**交互题**或**通信题**的 `solve`、`verify`、`helper` 和 `data`；不可传 `fromSolution`、`reading`、`controls` 或 `independent`）：`{contract?, stages?, examples?}`。可提供 `contract`（`version: 1`、`mode` 为 `"interactive_stdio"` 或 `"sequential_communication"`、`lifetime` 为 `"single_session"` 或 `"two_fresh_processes"`、`interface: {headers, functions}`、`roles`、`framing`、`scoring: {scope: "case", reduction: "binary", metric}`）、共享默认 `stages` 以及最多 `100` 项 `examples`（从 1 开始的 `sample` 或开发 `input`，每项 ≤65,536 字节，总计 1 MiB；不得传入隐藏数据或对话记录）。每个 stage 支持 `framing`（`"line"` 或 `"length"`）、`payloadBytes`（`1`–`16384`）、可选 `integer: {min, max}`、可选 `queries: {max: 0..240, command, answer, opening?}` 与有序 `incoming`（`oneOf` 1–16 个无前缀冲突字面量，或第 2 阶段的 `{forward: true, prefix, suffix}`；省略交由交互程序控制，`[]` 表示禁止任何消息）。
  - `repair` 须传入指向同一题目已保留核验任务的 `repair: {id, revision, artifact}`（`"validator"`、`"checker"`、`"generator"` 或 `"solution"`），且不能传 `controls` 或 `count`。
- **公共预估扩展字段：** `AiEstimateViewV2Dto` 新增可选的 `baseline`（摘要或 `null`）、`existingHelper`（布尔值）、`reviewedSubtasks`（`number[]`）以及协议目标下的 `unchecked`（与报告中的 `protocol.unchecked` 名称相同，含 `independence` 以及因预算跳过时按 1 编号的 `malformed.E.S`），`engine` 为 `"hybrid"`，`review` 为 `"candidate" | "private"`，模型角色为 `solution`/`oracle`/`alternative`/`validator`/`checker`（需提取协议时含 `contract`），`requires` 取自 `buildReceipts`、`compoundExecution`、`wholeProgram`、`semanticControls`、`verifiedTargets`、`protocolExecution`、`protocolDefaults`、`datasetSeeds`、`verificationReceipts`、`protectedSamples`、`sharedQualification`、`filteredQualification`、`selfEvalProbe`、`holdoutExclusion`。开启强制来源检查时，预估与任务会在 `snapshot` 之后包含 `source` 步骤；未配置搜索时，预估返回 `SEARCH_NOT_CONFIGURED`。
- **`/api/ai/v2/jobs/{id}` 下的所有者私有视图**（`private, no-store`，要求当前任务与证据访问权限）：
  - `GET /api/ai/v2/jobs/{id}/verification` 在 `solve`/`verify` 时新增可选的 `solution.protocol`；`GET /api/ai/v2/jobs/{id}/verification-report` 返回 `{version: 1, id, revision, goal, report, repairs}`。`repairs` 列出可修复角色（`validator`、`checker`、`generator`、`solution`）。非空时，`report` 包含 `state`（`"pass" | "fail" | "inconclusive"`）、`similar`、`obligations[]`（`id`、`outcome`、`evidence: ("samples"|"derived"|"independent"|"reviewed")[]`、`missing?` 如存在分歧的样例代号 `subtask-2-illegal`）、`coverage[]`（`id`、`cases`、`distinct`）、`targets[]`（`family`、`kind`、`applicable`、`tested`、`unknown`、`kills`）、可选 `uncoveredFamilies`、诊断用 `mutations`（`{family, tested, rejected, unknown}`）、`performance`（无适用慢速目标时省略）、`changes`（`added`、`removed`、`replaced`、`newlyDetected`、`surviving`、`lost`、`unknown`）、`helper`（仅草稿文本 `{role, source}`，含 `"interactor"` 与 `"manager"`）以及可选的 `protocol`。
  - **`solution.protocol` / `report.protocol`（`version: 1`）：** `{version, pin, declared, unchecked, assurance: "independent" | "author-only" | "none", agreement: "agree" | "disagree" | "unknown", roles, checks[], omitted}`。`unchecked` 列出未声明、不可用或因预算跳过的项目（`information_flow`、`illegal_query`、`excess_queries`、`non_numeric`、`out_of_range`、`simulation`、`independence`、`framing` 及 `malformed.E.S`），绝不算通过。每项检查含 `{kind: "inspect"|"link"|"simulate"|"malformed", simulator: "author"|"draft"|"independent"|"none", example, fault, stage, status, diagnosis: {cause, role, declaration?} | null, transcript[], truncated}`；每条消息记录仅含 `{stage, direction: "to_solution"|"to_helper", atMs, bytes, frame}`（最多 64 条，不含消息正文或私有状态）。
  - `GET /api/ai/v2/jobs/{id}/review`：返回与 `POST /api/ai/candidate` 相同结构的 `{candidate}`（无可审核提案时为 `null`）。
  - `POST /api/ai/v2/jobs/{id}/approve`：`{digest, waiver?: {digest, reason}}`，返回 `{candidate}`；复用现有对比与豁免规则。
  - `POST /api/ai/v2/jobs/{id}/discard`：`{}`，返回 `{candidate}`；放弃待审核候选。
- **错误码：** `STALE_REVISION`、`AI_SCOPE_CHANGED`、`PROBLEM_CHANGED_DURING_AI`、`AI_OPERATION_CONFLICT`、`AI_SOLUTION_DISABLED`、`AI_CAPABILITY_UNSUPPORTED`、`INVALID_AI_CONTRACT`、`INVALID_AI_PROTOCOL`、`SEARCH_NOT_CONFIGURED`、`AI_BUDGET_EXCEEDED`、`AI_REVIEW_REQUIRED`、`PROBLEM_AI_BUSY`、`PERMISSION_DENIED`，以及候选错误码（`CANDIDATE_INCOMPLETE`、`CANDIDATE_COMPARISONS_CHANGED`、`CANDIDATE_DIGEST_MISMATCH`、`CANDIDATE_STALE`、`CANDIDATE_EXPIRED`）。

## AI 开放范围接口（`api/site-management/*`）

仅站点管理员可调用（写入需近期身份验证，读取返回 `private, no-store`）：

- **`GET /api/site-management/getAiPolicy` / `POST /api/site-management/updateAiPolicy`：** `getAiPolicy` 新增不透明字符串 `revision`；`updateAiPolicy` 提交完整设置时须原样带回该 `revision` 并返回更新后的设置与 `revision`（版本过期或未带版本号而修改暂停状态时返回 HTTP `409` `AI_POLICY_CHANGED`；暂停值未变的旧页面仍可保存数值上限）。两个表单各自维护版本号，任一保存后请同时刷新两者。
- **`GET /api/site-management/getAiRollout`** → `AiRolloutDto`：`{revision, paused, stopAgent, stopGraph, rules, stops, signals, limits}`。信号行新增 `excluded`、`accounts`（上限 `3`）和 `minimumAccounts`（任务告警为 `3`；服务商、密钥、配额和题面错误不计入三类任务信号）。
- **`POST /api/site-management/updateAiRollout`**（`UpdateAiRolloutDto` → `AiRolloutDto`）：仅发送 `{revision, paused, stopAgent, stopGraph, rules}`，五类规则（`"import"`、`"tutorial"`、`"data"`、`"solve"`、`"protocol"`）必须各出现一次（不支持部分更新）。原样传回 `revision`；将 `stopAgent`/`stopGraph` 设为 `false` 保存即解除停止并清除对应信号计数。每条规则包含 `{work, enabled, administrators: Choice | null, accountIds: number[], listed: Choice | null, share: 0 | 5 | 25 | 50 | 100, sample: Choice, review}`，`Choice` 为 `{engine: "legacy" | "graph", agent: boolean}`，`accountIds` 接受 0～1,000 个不重复正整数。导入、题目信息、翻译、题解、完整出题与传统题数据均可切换引擎；非传统题数据仍使用旧引擎。
- **`POST /api/site-management/reportAiIncident`**（`{revision, reason: "incorrectActivation" | "publicationCheck"}` → `AiRolloutDto`）：立即停止新的 `agent` 和 `graph` 任务；切勿附加具体内容。
- **错误码：** HTTP `409` `AI_ROLLOUT_CHANGED` / `AI_POLICY_CHANGED`（保存前请同时重新加载两个表单；暂停开关与信号变化也会推进复合 `revision`）、HTTP `400` 设置无效、HTTP `403` 权限不足；任务接口在无可用替代引擎时可能返回 `AI_GRAPH_STOPPED`、`AI_AGENT_STOPPED` 或 `AI_SOLUTION_DISABLED`。

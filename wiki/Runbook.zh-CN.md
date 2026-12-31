# 运维手册

简体中文 | [English](Runbook.md) | [Wiki 首页](Home.md)

[doctor](Operations-Configuration.zh-CN.md#运行-doctor) 发出警告或失败、[指标](Operations-Configuration.zh-CN.md#指标)越过界线，或用户报告问题时该怎么办。先运行：

```bash
sudo bash /opt/LLMOJ/deploy/doctor.zh-CN.sh
```

doctor 只读取。下面每节列出 doctor 的提示、含义以及处理方法。大多数问题的详情在后端日志中（`sudo journalctl -u libreoj-backend --since "1 hour ago"`）；用户报告的错误编号可以找到对应的日志行（`grep '编号'`）。需要请别人帮忙时，可以发给对方一份[诊断包](#收集诊断包)。

## 网站无法访问或未就绪

**“后端在端口……无响应”**或**“后端未就绪”**
- `sudo systemctl status libreoj-backend` 显示它是否在运行。如果它反复重启，请查看日志。
- **日志中有 “The database lacks what this release needs”**：数据库比代码旧，例如恢复了较旧版本的备份。请运行升级器，或恢复与已安装版本相符的备份。见[启动时检查数据库](Upgrade.zh-CN.md#启动时检查数据库)。
- **日志说配置无效**：最近对 `config/backend.yaml` 的修改有误。撤销修改并重启后端。

**“后端无法连接数据库 / Redis / 对象存储”**：该服务已停止。请参阅下面对应的小节，然后再次检查；后端会自行重新连接。

**“Nginx 在端口……未把请求转发给后端”**：`sudo systemctl status libreoj-nginx`。修改 `config/nginx.conf` 后，请按 [Nginx](Operations-Configuration.zh-CN.md#nginxconfignginxconf) 中的说明先检查再重新加载。

**“证书……将在 N 天后过期”**或**“已过期”**：请续期（[HTTPS](HTTPS.zh-CN.md)）。浏览器会拒绝已过期的证书。

**停止或重启后端**（`systemctl stop`、`systemctl restart` 或升级）：后端会快速且有序地关闭，关闭已打开的 HTTP 和评测机连接，并结束其持有的锁租约。开启多个工作进程（`server.clusters`）时，每个工作进程最多有 5 秒完成清理，超时后会被强制停止；10 秒后仍未结束的进程也会被强制退出。后端恢复后，评测机会自行重新连接，尚未完成的评测任务会重新排队。

## Redis

**“Redis 无响应”**：`sudo systemctl status libreoj-redis`。在它恢复之前，用户会被登出，实时更新也会停止；排队的评测保存在数据库中，不会丢失。

**“Redis 无法把数据写入磁盘”**：通常是磁盘已满。请释放空间（见[服务器](#服务器)）；Redis 会自行重试。

**“Redis 用满后会淘汰键”**：在 `config/redis.conf` 中设置安装时的 `maxmemory-policy noeviction`（[Redis](Operations-Configuration.zh-CN.md#redisconfigredisconf)），然后重启 Redis。淘汰键可能丢失会话和排队的工作。

**“Redis 有 N 个连接”**：有程序不断打开连接。`sudo systemctl restart libreoj-backend` 会释放它们；请连同版本号报告此问题，这是缺陷。

**响应或后端日志中出现 `LOCK_LEASE_LOST`**：某项操作失去了保护它的 Redis 锁（Redis 无法连接、变慢、重启或淘汰了锁，或后端进程暂停超过了锁的 5 秒租期）。每个响应都带有请求编号，请在后端日志中搜索该编号查看原因。检查 Redis 的连通性和延迟、是否发生键淘汰、服务器的内存压力或交换空间（swap）使用情况，以及后端是否暂停或过载。Redis 无法连接时，需要锁的操作会立即失败而不会等待：锁命令的超时时间为 2.5 秒，且不会排队等待重连。

**待确认的退出登录（`auth.logout.pending` 或 `SESSION_REVOCATION_UNAVAILABLE`）**：`POST /api/auth/logout` 无法在 Redis 中确认删除会话时，后端会把该设备的吊销记录写入 `session_revocation` 表，并在审计日志中记为 `auth.logout.pending`（Redis 已确认删除时记为 `auth.logout`；若数据库审计写入失败，则退回后端本机日志且不记录任何凭据值）。此后每次校验已签名会话（包括 WebSocket 订阅）都会检查 `session_revocation`，一旦会话查询本身失败即按失败关闭返回 HTTP `503`（`SESSION_STORE_UNAVAILABLE`）。如果 Redis 和 `session_revocation` 都无法记录退出操作，接口返回 HTTP `503`（`SESSION_REVOCATION_UNAVAILABLE`），浏览器会保留本地令牌以便用户重试。后台任务每 30 秒对最多 100 条最早的 `session_revocation` 记录幂等重试 Redis 删除，并在 Redis 确认会话已不存在后删除对应记录。

## 数据库与对象存储

**“MariaDB 未在其套接字上响应”**：`sudo systemctl status libreoj-mariadb` 和 `sudo journalctl -u libreoj-mariadb`。通常是磁盘已满。

**“MariaDB 已使用 N/M 个连接”**：请求激增，或有查询没有结束。如果持续如此，请重启后端，然后在其日志中查找慢查询（`LIBREOJ_SLOW_QUERY_MS`）。

**“MinIO 无响应”**：`sudo systemctl status libreoj-minio`。在它恢复之前，上传、下载以及需要下载测试数据的评测都会停止。

**“数据库与当前版本的定义有 N 处不同”**：后端仍可运行，但某列的定义不同或缺少索引，因此有些页面可能更慢，或约束更少。后端启动时会在日志中列出最先发现的差异。如果是升级留下的，请附上该日志报告。

**“MariaDB 不支持命名时区。个人主页的提交统计使用应用内时区”**（或 **“无法检查 MariaDB 的命名时区……”**）：仅为提示信息（`INFO`）。个人主页活动日历（`user/getUserDetail`）在应用内按所选时区计算自然日边界，不依赖数据库时区表。如果用户看到 `activityAvailable: false`，请检查其请求的 IANA 时区名称。

**请求编号、慢请求与引导页故障**：浏览器可在 `X-Request-Id` 中发送自己的 36 字符 RFC 变体 UUID（无效或重复值会被替换，请以响应头为准）。客户端断开连接或请求耗时达到 60 秒及以上时，`libreoj-backend` 会记录一行警告：`[<requestId>] <路由模板> <状态码或 client gone> <耗时>ms`（不含请求头、查询参数或请求体）。引导页故障返回 HTTP 500、`Cache-Control: no-store` 与带新编号的纯文本，并在日志中记录 `[<requestId>] Bootstrap response failed (500)`。排查审计日志时，`user/queryAuditLogs` 支持带偏移量的 `from`（包含）与 `until`（不含）时间范围；站点管理员可通过 `detailId` 按需打开完整 `details`（修改前/修改后题面以纯文本显示）。自测历史返回 HTTP 503 `SELF_EVAL_HISTORY_UNAVAILABLE` 表示临时读取故障，而不是没有记录。

## 评测

**“工作进程槽位 …… 的评测机连接数未知；有响应的进程报告 X 台接收提交、Y 台正在排空”**：`config/backend.yaml` 启用了 `server.clusters`，但有一个或多个工作进程的指标端口（`metrics.basePort + 槽位`）无法读取、返回指标不完整，或 `libreoj_backend_scrape_time_seconds{slot}` 时间戳已超过 30 秒。请检查 `basePort + 1` 到 `basePort + N` 未被其他程序占用、`metrics.allowedIps` 包含 `127.0.0.1`，并查看 `sudo journalctl -u libreoj-backend` 中是否有工作进程反复重启或阻塞。

**“已连接的 N 台评测机均在排空”**：不会评测新提交。在 **评测机状态** 页面，对处理完毕的评测机点击播放图标（**恢复**）。

**“N 个提交在等待；最早的已等待……”**
- **没有已连接的评测机**（`libreoj_judge_clients` 指标，或 **评测机状态** 页面）：启动评测机（`sudo systemctl start libreoj-judge`），或查看远程评测机的日志。
- **已连接但很忙**：重测或 AI 运行可能占用了线程。[下一个任务是哪个](Distributed-Judging.zh-CN.md#下一个任务是哪个)说明了顺序。增加评测槽（[评测机配置](Judge-Configuration.zh-CN.md#修改评测槽数量)）或评测机。

**“N 个进行中比赛的提交在等待”**：比赛提交本就最先评测，说明所有线程都在处理耗时的任务。在 **站点管理** → **评测** 中，为进行中的比赛在每台评测机上保留一两个任务线程。

**“N 个评测任务失去了评测机”**：某个后端进程在其评测机工作时停止了。这些任务会在约 15 秒内重新排队；如果数量一直不变，后端可能在反复停止，请查看其日志。

**“过去一天有 N 个评测任务失败”**：在 **评测机状态** 页面的 **评测队列** 中查看每个任务的原因。任务在中断 5 次（例如导致评测机崩溃的提交）或准备失败 10 次（例如缺少测试数据）后失败，其提交显示 **System Error**。修正原因后重测。如果评测机上报的完成结果缺少必需的测试点判定，任务会立即失败，而不会写入错误分数：提交状态设为 **System Error**（`SystemError`），得分记为 0，`systemMessage`（以及任务的 `lastError`，截断为 255 字符）记录 `Invalid submission evidence: <原因>`（例如 `Incomplete subtask results`、`Incomplete testcase references` 或 `Missing or invalid verdict for ...`），待审核的比赛重测候选也不会发布。请修复或更新该评测机后，再重新评测该提交。

**“沙箱镜像与 config/judge.yaml 不一致”**、**“评测无法限制……”**或**“N 个评测工作目录未挂载”**：评测机安装后的设置发生了变化。[修改评测槽数量](Judge-Configuration.zh-CN.md#修改评测槽数量)（即使改为当前数量）会重新设置其工作目录和服务；然后运行 `sudo bash /opt/LLMOJ/deploy/sandbox/self-test.sh`。

**清查旧题目设置、数据版本绑定、自定义校验器与 Hack（`deploy/judge-inventory.sh`）**：升级较早的站点后，或看到 `DATA_VERSION_UNAVAILABLE`、自定义校验器意外出现 `JudgementFailed` 时，可运行 `sudo bash /opt/LLMOJ/deploy/judge-inventory.sh --prefix /opt/LLMOJ`（加 `--json` 输出 JSON）。它在单个以 `ROLLBACK` 结束的 `REPEATABLE READ` 只读事务中检查数据库——不改动任何成绩或队列，也不输出源代码、文件内容、会话或用户身份——并报告 `configurations`（子任务分值分配错误、空分组，或 `subtasks: null` 下存在歧义的数据文件）、`legacyNullPins` 与 `danglingPins`、`checkerFailures`（`domjudge`、`qduoj` 或 `hustoj` 校验器上的 `JudgementFailed` 记录）、`hackTargets`（缺少目标提交、数据版本或保留文件、参考提交非 Accepted，或运行中 Hack 的目标指纹已过期）、排好序的 `affectedProblemIds` 以及 `notDeterminableFromDatabase`。全部计数为 0 时退出码为 `0`，发现问题时为 `1`，无法执行时输出 `JUDGE_INVENTORY_UNAVAILABLE` 并以 `2` 退出。可根据 `affectedProblemIds` 修正评测设置并按需重测受影响的题目。

**`libreoj_problem_active_data_total{result="stale"}`、`mismatch` 或 `expired` 上升**：
- **`stale`** 表示指针行的修订号与当前触发器签名、样例上限、题目类型、版本摘要或保留行不再匹配——通常出现在回滚期间旧写入方改动数据、修改 `problemSamplesToRun`、触发器缺失或变动，或直接执行 SQL 之后。升级或新装触发器后，所有指针会先失效（`stale`）一次；各题在首次提交入队时逐题串行修复。
- **`mismatch`** 表示抽样或维护检查发现活动指针/保留快照的摘要或其记录的文件校验和与当前评测输入/文件登记表不一致（或保留 JSON 已损坏）。保留数据版本中记录的文件校验和会在交叉核对、`deploy/check-judging-data.mjs` 检查及派发前与文件登记表比对；校验和不一致的版本会被隔离（摘要改写为 `invalid-<id>`）并重建，绝不会被使用。日志仅记录数字题目 ID。
- **`expired`** 表示题目**当前**使用的测试数据有文件缺失（需重新上传）。因保留策略清理而缺失文件的旧版本不会被隔离或改动，但会被拒绝用于重测和作为 Hack 目标。
- **处理方法：** 后端每 30 秒刷新一次触发器元数据，因此手动删除或替换触发器最多需 30 秒才会被发现。请仅在站点停止时手动修改测试数据或触发器。完成后先运行 `LIBREOJ_CONFIG_FILE=/opt/LLMOJ/config/backend.yaml /opt/LLMOJ/runtime/node/bin/node /opt/LLMOJ/deploy/check-judging-data.mjs`（默认只读；JSON 中 `activeExpired` 统计当前数据缺文件的题目并使退出码为 `1`，`historicalExpired` 仅统计已被清理的旧版本；全部一致退出 `0`，存在 `activeExpired`、未修复差异或错误退出 `1`，初始化失败退出 `2`）。对 `activeExpired` 题目重新上传缺失文件，其他差异加 `--repair` 修复，再只读复查直到退出 `0`，最后再重新启动站点。

**缺少评测机指标（`libreoj_judge_execution_*`）或 `executionStatus` 上报**：工作进程每 5 秒上报一次，静默 15 秒或断开后指标消失。若在线评测机缺少指标，说明它早于 `executionScheduling: 1`（或已停止上报）：请排空、更新并重启该远程评测机以启用本地预留策略和监控指标。

**评测能力表与提示（`capacity/status`、`capacity/hint`）**：在 **评测机** → **评测能力** 中，有等待任务且没有兼容评测机的行会置顶并高亮显示。采样每 15 秒执行一次，仅计入当前会话 60 秒内有心跳且能力信息绑定到该会话的已连接评测机；缓存最长保留 30 秒且不超过已计入心跳的 60 秒有效期（离线评测机未登记撤销状态不再使整份采样变成 `unknown`；排除离线、排空和已吊销的评测机）。**共享槽位**在多类任务之间可能重叠，请勿相加；**等待任务**和**最早等待时间**仅统计已到可领取时间的等待任务（不含租约中和延迟重试任务）。未声明能力的旧版评测机仅计入提交与重测（`Submission`），32 位 C/C++ 编译需要兼容的 x64 评测机。用户在耗时操作前通过 `capacity/hint` 看到当前同类任务等待数的单行提示（不承诺顺序或时长），不会限制提交。如果文件已被清理，Hack 可能返回 HTTP 400 `HACK_TARGET_DATA_UNAVAILABLE`，自测或重测可能返回 HTTP 503 `DATA_VERSION_UNAVAILABLE`（请先刷新题目或结果并核对数据版本）。

**触发器权限不足或 MariaDB `1419` 错误**：若数据库缺少 `TRIGGER` 权限，或在开启 `log_bin=1` 且 `log_bin_trust_function_creators=0` 的情况下没有 `SUPER` 权限，初始化和升级会发出警告并跳过十个失效触发器；入队时会自动安全回退到完整重建。逻辑恢复后请检查授权并确认不存在孤儿触发器 `DEFINER`。

## 统计数据

**“题目和用户的统计数据落后提交……”**：统计变化会在一分钟内应用。如果一直落后，请查看后端日志，然后用 `deploy/rebuild-statistics.sh` 检查并修正（[提交数与通过数](Operations-Configuration.zh-CN.md#提交数与通过数)）。

**`problem_cleanup` 或 `contest_score_change` 中有等待处理的记录**：
- **`problem_cleanup`** 保存尚未确认的已退场评测任务取消（`kind='task'`）和未注册存储对象删除（`kind='file'`）。后台任务每分钟轮询一次（每批最多 250 条），认领时将 `availableAt` 顺延 60 秒以便中断后安全重试，确认完成后再删除该行。记录持续积压通常表示对象存储或评测队列暂时不可达或报错，请在后端日志中查找 `Problem cleanup deferred`。
- **`contest_score_change`** 在每次成绩变更的事务内为正式或虚拟榜单追加一条独立记录（包含可空的 `submitterId`，用于按提交者增量刷新缓存；`NULL` 使整个范围失效）。后台任务每 10 秒在 `READ COMMITTED` 事务中用 `FOR UPDATE SKIP LOCKED` 将最多 5,000 条已提交记录合并进 `contest_score_revision`（`officialRevision`、`virtualRevision`），再删除已合并的行。数据库恢复后积压会自行消化；请在后端日志中查找 `Contest score compaction deferred`。
- **`submission_subtask_score`、`submission_detail.scoreInvalidatedAt` 与 `contest_score_backfill`**：每次插入或修改 `submission_detail`（含回滚期间旧版后端的写入）时，MariaDB 会自动标记 `scoreInvalidatedAt`，只有投影事务会将其清为 `NULL`。后台工作器在启动 1 秒后开始工作，恢复未完成的 `contest_score_backfill` 进度或复查已完成范围至新的最大提交编号，每个 `READ COMMITTED` 事务锁定检查点和最多 32 份提交（批量核对标记后仅修复脏行或缺失行，每批间隔 100 毫秒，出错 10 秒重试）。请在后端日志中查找 `Contest score backfill deferred`。
- **`contest_grade_generation`、`contest_grade_delta` 与 `contest_grade_release`**：`contest_grade_generation` 让待确认比赛重测在发布锁与提交行锁之外完成核验；大型待确认比赛重测（超过 16 份结果）在 `contest_grade_release` 中维护发布指针，每轮将 16 对结果拷入普通表（跳过发布提交后已被删除的提交）。复制期间修改尚未拷完的成绩会返回 HTTP 409，启动新批次会返回 `REJUDGE_IN_PROGRESS`。请在后端日志中查找 `Contest rejudge recovery`。
- **`active_task_file`**：记录等待中的 Hack 与自测任务引用的文件 UUID（每次启动在首次清理前从活动任务行用 SQL 重建，随任务完成、失败、取消或替换而释放）。
- **`submission_operation` 与 `site_operation`**：保留 30 天内的幂等回执（`submission_operation` 涵盖练习与比赛提交、Hack 创建与重试、单次自测及带幂等键的 `problem-create` 建题请求；`site_operation` 涵盖带幂等键的讨论、回复、团队、新建比赛与手动 AI 任务），每个后端每分钟各自清理最多 5,000 条过期记录。Redis 键（`SubmissionOperation_<ownerId>_<uuid>_<resource>` 以及提交后的 `contest-score-revision` / `contest-virtual-score-revision` 通知键）仅用于协调和提示，以 SQL 为准。

## AI

**恢复受阻的导入。** 保留原有私有草稿，参阅[任务恢复说明](AI.zh-CN.md#导入已创建草稿但未完成)。先检查来源复核与状态不确定的服务商操作。按 [AI 限制](AI-Environment.zh-CN.md) 为试运行单独设置账号或任务上限，先运行一个需审核的任务。`complete` 默认上限为 32 轮、600000 个词元，`data` 为 24 轮、400000 个词元。站点和用户设置的更低上限仍然有效。核对预览、现有文件、分值及可用预算。确认候选在批准前保持暂存。启用后核对文件、样例、独立解法、差分检查、挑战见证和双语题解。同一错误重复发生或意外启用时暂停扩大范围。

**监测恢复情况。** `libreoj_ai_authoring_last_day` 按引擎、流程和阶段汇总近期有投影记录的任务，分开统计任务与尝试次数。旧记录可能缺少投影。基线和新增覆盖按候选检查次数计数，包含重复验证。分母存在时，`libreoj_ai_authoring_ratio_last_day` 提供基线比例和用量缺失比例。`libreoj_ai_installed_mean_seconds_last_day` 统计已启用数据从接收到暂存的平均秒数，不含等待批准的时间。`libreoj_ai_installed_mean_tokens_last_day` 仅统计用量完整的已启用任务，需结合 `complete_usage_datasets` 查看。`libreoj_ai_transport_errors_last_day` 按状态类别汇总轮询与搜索错误。轮询出错后恢复的任务仍可成功。

**回退恢复功能。** 为新任务设置 `LLMOJ_AI_AUTHORING_RECOVERY=0`，按正常部署流程重启后端。用兼容版本处理完现有任务。重试前核对待处理的生成请求。在任务页丢弃未批准的候选。已启用数据有误时停用并还原已验证的旧题目版本，保留任务及审核历史。

**“N 个 AI 任务在等待”**
- **AI 已在站点管理中暂停**：准备好后恢复。
- **限额已满**：`libreoj_ai_provider_requests{state="waiting"}` 持续增长。在 **站点管理** 中提高 **同时进行的 AI 请求数**，或等待。
- **服务商出错**：用户能在任务上看到原因，AI 配置页面的 **用量** 会统计失败的请求。

**“AI 运行器套接字不存在”**：本服务器上的评测机负责运行 AI 程序。请启动它（`sudo systemctl start libreoj-judge`）。

**“AI 任务调度出错 N 次”**：查看后端日志；每种错误每分钟记录一次。

**“过去一天有 N 个 AI 请求没有报告用量”**：服务商不报告 token 用量，因此每个这样的请求都按最大值计入预算，账号会更快达到上限。请选择报告用量的服务商或 API 格式，或提高限额。

**用户收到“内网或本机 API 地址需要站点管理员在‘站点管理’中批准后才能使用”**或**“本站只允许使用站点管理员批准的 API 地址”**：在 **站点管理** → **AI 地址** → **使用中的地址** 中检查该地址，如果确实需要使用就批准它（[账号可以使用哪些地址](AI.zh-CN.md#账号可以使用哪些地址)）。

**AI 任务在 `testdata.candidate-preflight` 步骤以 `INVALID_SANDBOX_RESPONSE: The runner didn't report how it made its result` 失败**（任务页面对 `INVALID_SANDBOX_RESPONSE` 显示 **“沙箱响应或数据验证结果不完整。”**）：在预检记录修复之前构建的运行器返回结果时缺少关于结果如何生成的完整记录，后端因此正确地拒绝了该结果。这类运行器仍然声明相同的执行协议、质量规则和结果凭据版本（`9` / `2` / `1`），因此仍会接收 AI 任务：仅凭版本号无法区分旧运行器和已修复的运行器，而且构建产物摘要不是源码提交。
1. 核查后端以及每一台可执行 AI 任务的本机和远程运行器：在网站服务器上（`all` 或 `web`）运行 `sudo /opt/LLMOJ/runtime/node/bin/node /opt/LLMOJ/deploy/active-revision.mjs --prefix /opt/LLMOJ --json`，确认以退出码 `0` 返回 `"status": "verified"`，并将其中 40 位的 `"commit"` 与每台远程评测机上的 `git -C /opt/LLMOJ rev-parse HEAD` 比对（不要读取只记录初始安装、且远程评测机上不存在的 `config/install-complete.json`；早于启动 `releaseBindingSha256` 的旧版运行中后端在升级并重启前会返回 `"status": "unknown"` 和 `"reason": "unverifiable_running_backend"`）。同时查看 AI 配置页面底部的 **部署版本**（后端的摘要和来源——`源码 <提交>` 或 `源码树 <treeSha256>` **（已验证）**、**与其发布清单不符** 或 **来源未知**——以及每台评测机的 **版本** 及其是否标为 **（与本站发布版本相同）** 或 **来源未知**），以及 **评测机状态** 页面 **容量** 下的 **发布版本** 一行（**与本站发布版本相同** 或 **不是本站已验证的发布版本，来源未知**；`web` 仅网站服务器没有本机评测程序摘要，界面中远程评测机始终显示后者，必须通过 `active-revision.mjs` 与 `git rev-parse HEAD` 核对）。记录各自的摘要和来源，不要仅凭代码检出目录推断实际运行的版本。
2. 更新并重启每一台提交或产物摘要与网站服务器已验证发布版本不一致的运行器（远程评测机见[更新远程评测机](Remote-Judge.zh-CN.md#更新远程评测机)），或在更新完成前先移出服务。保持严格校验开启，没有任何检查需要放宽。
3. 在任务页点击 **查看重试方案**（测试数据被隐藏或从 **我的 AI 任务** 操作时为 **从失败步骤重试**；备选重试方式列表为空并不会禁用它）。它会保留任务的源码和程序产物，清除已生成的测试数据和质量验证结果，并重新预检现有候选程序。更换运行器后可能会重新编译程序，后续步骤也可能再次调用模型服务。
4. 观察新一次尝试：它应在已核明、已更新的运行器上通过 `testdata.candidate-preflight`。
5. 分别记录两项结果：`testdata.candidate-preflight` 是否通过（确认该缺陷已在部署环境中修复），以及任务的最终结果。只有任务最终完成才代表该任务本身恢复；后续出现其他不同的失败是需要单独排查的新问题，并不意味着旧缺陷复现。请在任务页面点击 **导出诊断信息** 保留证据。

**任务似乎卡住时（尤其是 `LLMOJ_AI_ENGINE=graph`）：**
- 展开任务页的 **技术信息** 确认任务 ID、引擎（`graph` 或 `legacy`）、尝试次数、修订号与凭据计数，展开 **用量和记录** 查看未结算预留与服务商取消状态。
- **重启或工作进程丢失：** 操作租约 30 秒到期（每 10 秒续期）后会退回 `ready`，新协调器会接管恢复，且不会重新派发已完成的远程最终运行或已保存的草稿提案。派发确认不明确的模型操作会停在 `blocked`（`uncertain`）并保留预算预留，直到所有者显式重试。
- **操作池已满：** 就绪的 `graph` 操作共享 `model`（`16`/`8`）、`judge`（`8`/`4`）与 `local`（`8`/`4`）三个 SQL 队列（见 [AI 环境](AI-Environment.zh-CN.md#操作池事件流与清理回收)），同时受 **网站管理** 中 **同时进行的 AI 请求数** 和评测槽位约束。
- **本机 socket 能力：** 并发本机 `graph` 任务要求本机评测机声明 `operationWorkspace=1`；若运行器失去该能力，已绑定的隔离任务会失败关闭。
- **实时更新中断或返回 HTTP 429（`STREAM_LIMIT`）：** 检查 Redis 连通性（账号租约存于 `ai:v2:streams:<ownerId>`，跨进程每账号 4 个、每进程 64 个），并确认前置代理保留 `X-Accel-Buffering: no`、关闭缓冲且上游读取超时至少 60 秒。
- **清理或取消延迟：** 在后端日志中查找 `AI workspace collection deferred` 或 `AI cancellation cleanup deferred`（每分钟执行一次；持续出现通常说明数据库、对象存储或评测机连接异常）。已完成但仍待封存的 `graph` 结果会保留超过通常的 24 小时缓存期，不会仅因超时被清除。

**兼容性检查失败、费用显示“未知”或出现 `INVALID_SITE_MODEL_POLICY` 时：**
- **检查卡住或提示繁忙（`AI_BUSY`）：** 每个账号同时只有一个 90 秒的检查认领租约（`runningUntil`）。等待其过期并刷新 **AI API 配置** 后再发起新的预览。
- **检查失败或提前停止：** 确认已保存的地址在允许范围内（**站点管理** → **AI 地址**；`ENDPOINT_NOT_APPROVED` / `PRIVATE_ENDPOINT_BLOCKED`），排查是否触发 HTTP 429（会停止剩余检查项），检查数值推理预算是否达到 128 token（达到后会跳过推理和原生工具检查）；若服务商在同一模型名下上报了不同的模型或指纹，会返回 `PROVIDER_MODEL_CHANGED` 并撤销旧检查结果。
- **费用显示“未知”或任务因 `AI_PRICE_UNKNOWN` 停止：** 检查 `LLMOJ_AI_PRICE_TABLE` JSON（`date`、三位大写 `currency`、精确的 `<provider>/<model>` 键、`input`、`read`、`write`、`output`、可选 `reasoning` 与 `searchCredit`）。缺少单价、累计报告回落、尚未终态结算的流式计数、所选周期超过 2,000 条传输记录（`truncated`）或缺少 `pricing` 的旧句柄均保持为 `null`（**未知**）。
- **`INVALID_SITE_MODEL_POLICY`：** 核对所有后端工作进程上的 `LLMOJ_AI_PROVIDER_RETENTION`（`none`、`continuation` 或 `background`）、`LLMOJ_AI_TASK_BUDGETS` JSON，以及数值型变量 `LLMOJ_AI_AGENT_MAX_TURNS`、`LLMOJ_AI_AGENT_MAX_TOOL_CALLS` 和 `LLMOJ_AI_MAX_JOB_SECONDS`。

**“求解并验证”任务停止时：**
- `AI_SOLUTION_DISABLED`：后端未开启 `LLMOJ_AI_AGENT_ENABLED=1`。
- `AI_INDEPENDENT_REQUIRED`：`LLMOJ_AI_VERIFICATION_POLICY=independent` 拒绝了仅检查样例的求解请求。
- `AI_CAPABILITY_UNSUPPORTED`：没有单台在线评测机同时声明 `compoundExecution` 和 `buildReceipts`（启用完整程序编译时还需 `wholeProgram`）；经核验的辅助程序任务另需 `semanticControls` 版本 1，经核验的数据包另需 `datasetSeeds`、`verificationReceipts`、`protectedSamples`、`sharedQualification`、`filteredQualification`、`selfEvalProbe` 和 `holdoutExclusion`。请更新评测机或确认未在排空。
- `AI_REVIEW_REQUIRED`：正常的人工核对停止，原因包括题面歧义、两份解法分歧、输入多样性不足（少于 `max(8, ceil(用例数 / 2))` 组不同记号序列）、多次运行不稳定或达到自动修复上限（3 次）。
- `SANDBOX_UNAVAILABLE`：未改动源码的被中断构建/检查在重试 2 次后仍未完成。
- `AI_NO_PROGRESS`、`AI_UNCHANGED_PATCH`、`INVALID_TOOL_CALL`、`AI_PROPOSAL_REQUIRED`：已安全停止并避免继续计费；如需继续请重新预估并确认。
- `AI_SCOPE_CHANGED`、`STALE_REVISION`、`AI_OPERATION_CONFLICT`：题目、设置或源码已变化，或复用操作 ID 时内容不同；请刷新后重新确认。

**清查早期 AI 导入（`deploy/ai-import-audit.mjs`）**：要排查缺少 `attachmentSelection.digest` 审核记录的历史导入任务，请运行 `node deploy/ai-import-audit.mjs --config /path/to/backend.yaml`。脚本为只读检查（需要 `ai_job`、`problem` 和 `problem_file` 的 `SELECT` 权限），在以 `ROLLBACK` 结束的 `REPEATABLE READ` 只读事务中按每批 200 行扫描。它不读取文件内容、不输出文件名、不做自动修复，也无法证明历史上由谁上传或下载。输出为 JSON Lines：每个有风险标记或题目不可用的任务输出一行（包含 `jobId`、`problemId`、`reasons` 如 `ORIGINAL_ZIP`、`ARCHIVE`、`VALIDATION_DATA`、`HELPER_OR_HEADER`、`UNCLASSIFIED`、`PROBLEM_UNAVAILABLE`，以及 `visibility`、`provenance: "unconfirmed"`、`historicalAccess: "unknown"`），最后输出汇总 `{"counts":{"scanned":...,"flagged":...,"unknown":...}}`。退出码 `0` 表示无风险项，`1` 表示存在需人工复核的条目，`2`（`IMPORT_INVENTORY_UNAVAILABLE`）表示无法连接数据库或参数无效。

**AI 开放范围停止、持久化对象删除与演练命令：**
- **`AI_ROLLOUT_CHANGED`、`AI_POLICY_CHANGED`、`AI_GRAPH_STOPPED`、`AI_AGENT_STOPPED`：** 保存前请同时重新加载 **网站管理** → **AI 开放范围** 与 AI 限制表单（暂停开关与信号更新同样会推进复合版本号）。自动停止会锁定且不会自动恢复，且仅统计影响至少 3 个账号的引擎自身执行故障：请先排查信号计数，再通过近期身份验证手动解除。
- **持久化对象删除与上传保护：** 维护日志分别记录 `checked`、`requested` 与存储已确认的 `deleted`。未确认的删除会从 30 秒退避倍增至 1 小时反复重试，不会因次数上限丢弃；已完成墓碑至少保留 30 天。正在受理中的上传会由临时 `file_pin`（`ai-upload`，崩溃保护上限 24 小时）保护免受清理，直至登记时将归属移交给任务。
- **一次性演练命令（切勿在生产站点运行）：** 依次运行 `UPGRADE_TEST_BASE_COMMIT=965f1b4 node deploy/test/upgrade-audited.mjs --metadata-only`、`UPGRADE_TEST_BASE_COMMIT=965f1b4 python3 -B deploy/test/with-service-fixture.py --audited migration`、`python3 -B deploy/test/with-service-fixture.py --audited migration`、`node --test --test-isolation=none deploy/test/ai-lifecycle-schema.mariadb.test.mjs`、`node --test --test-isolation=none apps/backend/src/ai/ai-job-workspace.mariadb.test.cjs`、`node --test --test-isolation=none apps/backend/src/site-management/registration-settings.mariadb.test.cjs`，以及 `python3 -B deploy/test/verify-backup.test.py FullCheckTests`（配合 `LLMOJ_MINIO_BINARY`）。

## 服务器

**磁盘空间或文件条目（inode）不足**：通常是 `backups/upgrade` 中的旧升级备份（doctor 会说明它们占用多少）；删除不再需要的。其次是 `backups/` 中的旧备份（`backup.sh --keep` 会替你删除），然后是日志（`sudo journalctl --vacuum-time=30d`）。

**可用内存不足**：大部分内存由评测机的内存预算（[评测机配置](Judge-Configuration.zh-CN.md)）和评测槽数量决定。请减少评测槽，或增加内存。

**“系统时间未同步”**：`sudo timedatectl set-ntp true`。验证器动态码和会话时间都依赖它。

## 备份

**“没有用 deploy/backup.sh 做过备份”**或最近一次备份已经很旧：doctor 会同时检查 `backups/` 中的加密备份（`*.tar.gz.gpg`）和明文备份（`*.tar.gz`），按 `libreoj-<UTC 时间>.tar.gz[.gpg]` 文件名中的 UTC 时间排序（改名或导入的副本退回修改时间）。运行 `sudo bash /opt/LLMOJ/deploy/backup.sh`，并定期执行（[备份](Operations-Configuration.zh-CN.md#备份)中有每晚定时任务的示例）。

**`verify-backup.sh` 报告 `partial`（加 `--strict` 时退出码为 `1`）或 `failed`**
- **`--strict` 下为 `partial`**：未发现损坏，但验证覆盖不完整——例如缺少 `.sha256`、传入了 `--no-contents`、旧文件尚未计算内容哈希（`objects.hashless > 0`），或执行检查的机器缺少 MinIO / Node.js 密钥检查工具。请在具备 `mariadbd`、`runtime/minio` 和 `runtime/node/bin/node` 的主机上运行 `verify-backup.zh-CN.sh --strict --json`，并等待后台补齐旧文件哈希后再制作新备份。
- **“与其 .sha256 校验值不符”**：副本已损坏或不完整。请重新复制，或使用其他备份。
- **“无法解密”**：在进行检查的机器上导入该备份加密所用的私钥。
- **“存储中缺少文件”**或**“与记录的内容哈希不符”**：做备份时网站的存储已经损坏，或副本损坏。请用一个新备份检查网站自身的存储；从包含这些文件的较早备份中恢复缺少的文件。
- **“data/ai/master.key 无法解密”**：该密钥文件不属于这个数据库。恢复后的网站将无法读取已保存的 AI 设置。请找到匹配的密钥；否则用户需要重新填写各自的密钥。
- **“data/ai/dataset-v1.key”** 或 **“私有数据集记录不一致”**：`dataset-v1.key` 缺失或无法解密 `ai_dataset_seed.ciphertext`，或存在违反 `(ciphertext IS NULL) <> (retiredAt IS NOT NULL)` 的行。派发 AI 任务前请恢复匹配的 `dataset-v1.key`（权限 `0600`，归后端用户所有），并排查不一致的数据库行，不要盲目覆盖。严格检查还会重新计算已固定 `operation` 凭据的 SHA-256 摘要，并拒绝被修改或已过期的凭据。

## 升级

**“升级……中途停止”**：见[升级失败时](Upgrade.zh-CN.md#升级失败时)：修正原因后用相同的选项再次运行升级器，或[回滚](Upgrade.zh-CN.md#回滚)。

## 收集诊断包

升级后刷新原有标签页。浏览器仅接受第 2 版。下载失败时检查该次导出请求的状态，确认前后端版本匹配后重新加载。`libreoj_diagnostic_exports_total` 统计已审计的导出。浏览器中可用 `performance.getEntriesByType("mark")` 查看 `llmoj.diagnostics.` 开头的 `requested`、`response-rejected`、`handoff-failed` 或 `started` 标记。开始下载仅表示已交给浏览器处理。私下分享前请在下载目录核对保存的 JSON 文件。

要把排查问题所需的信息发给为你的站点提供支持的人，请下载**诊断包**：**站点管理** → **诊断包**（仅站点管理员）。它是一个 JSON 文件（格式版本 2，`bundleVersion: 2`），包含：

- 站点版本、后端构建产物摘要（`backendBuild`）、经验证的构建来源（`backendProvenance`，以及 `revision` 中的完整提交；未验证到提交时为 `null`）、Node.js 版本、平台、运行时长，以及非机密设置的概要；
- 数据库、Redis 和存储的健康检查结果；
- 评测机（状态、协议、架构、容量、声明的评测程序摘要与来源）和评测队列；
- 响应请求的那个后端进程最近的意外错误：请求编号、时间、路由和错误类别；
- AI 暂停状态、限额，以及最近失败的 AI 任务的状态；
- 如果你指定了编号，还包括这些提交和 AI 任务的元数据（AI 任务含脱敏后的分角色用量 `metrics`；若因诊断包体积上限裁剪则标记 `metricsOmitted: true`）。

`sections` 数组列出每部分的 `retentionDays`（`errors` 为 `1`，其余为 `null`）、`limited` 和 `omitted` 计数：`judging` 计入超出 100 台的评测机，`ai` 计入超出 20 个的失败任务及被省略的指标投影，`errors` 计入无保留详情的进程错误总数，`selected` 计入缺失编号及被省略的测试点或指标投影。

在每个构建产物摘要旁边，诊断信息（诊断包、**评测机状态**、AI 页面的**部署版本**以及**导出诊断信息**下载，导出版本 2 / `exportVersion: 2`）只在构建时通过 `deploy/release-manifest.json` 核验过的情况下才显示构建来源（见[升级](Upgrade.zh-CN.md#发布清单)；在网站服务器终端上，`sudo /opt/LLMOJ/runtime/node/bin/node /opt/LLMOJ/deploy/active-revision.mjs --prefix /opt/LLMOJ --json` 会同时核对发布清单、源码树、构建产物、前端已发布文件以及运行中后端启动时的 `releaseBindingSha256`）。产物摘要绝不会被当作提交显示：

- `verified`：源码提交，或在从可信本地源码升级时为源码树的 SHA-256；
- `mismatch`：磁盘上的文件与构建时记录的不一致；
- `unknown`：缺少清单、清单无效，或构建经过修改或没有来源归属。

后端会在数据库中保留最近 20 个已验证的后端构建（`deployment.buildHistory`），以便较早的 AI 任务在导出诊断信息时能说明执行早期时间线步骤的后端来源；更早的仅含摘要的记录和已超出保留范围的记录保持 `unknown`，记录过的不一致保持 `mismatch`。对于评测机，只有当其声明的评测程序摘要与本站已验证的发布版本一致时，来源才显示为**与本站发布版本相同**（`server_release`），否则为 `unknown`。

它从不包含代码、测试数据、输入或输出、编译器或校验器的消息、提示词、密码、密钥或其他机密，即使是你指定的提交和任务也一样。每次下载都会记入审计日志。用户报告的请求编号（见[使用 API](API.zh-CN.md#回答与错误)）可以与诊断包中最近的错误按编号对应起来。

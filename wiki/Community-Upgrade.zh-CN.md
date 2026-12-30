# 功能升级与数据库修改

简体中文 | [English](Community-Upgrade.md) | [Wiki 首页](Home.md)

LLMOJ 在原版 LibreOJ 之外增加的功能，例如团队、题解、Fake 处罚、Hack、自测、严格 IOI、两步验证、持久评测和测试数据版本，除了新代码之外还需要修改数据库。[升级器](Upgrade.zh-CN.md)会替你完成这些修改。本页列出它可以修改的全部内容，以及在升级器不支持的安装上如何应用这些修改。

只更新网页不会安装这些功能；为了迁移未知的数据库而打开自动结构同步（`LIBREOJ_SCHEMA_SYNC`）也不安全。

## 升级器可以进行的修改

升级器只接受以下修改，并且每一项都必须是预期的确切形式。其他任何差异（未知的列、类型变化、可空性或默认值变化、删除或重排取值，或会删除数据的 SQL）都会使它停止。

**团队**
- 八张表：`team`、`team_member`、`team_member_group`、`team_resource`、`team_assignment`、`team_file`、`team_invitation` 和 `team_file_upload`（记录上传过程中预留的空间）。
- `file.size` 和 `team_file.size` 从 `int` 扩大为 `bigint`，不丢失数据。
- 所有团队的空间以及新团队的默认空间（`team.quotaLimit`）改为 10 GiB（10,737,418,240 字节）。

**题解：** `discussion.type varchar(20) NOT NULL DEFAULT 'Discussion'` 及索引 `IDX_discussion_type`。已有的讨论仍然是讨论。只有当 AI 任务记录同时写明了帖子和题目、并且帖子作者一致时，AI 撰写的帖子才会成为题解。

**处罚：** 在 `submission.status` 现有十四个取值的末尾依次加入 `Fake` 和 `Hacked`，原有取值顺序不变。已经包含 `Fake` 的数据库同样可以升级。

**Hack 与自测**
- 两张 Hack 表：`hack` 和 `hack_problem`。第一版 Hack 的 `hack_problem` 表会加上可空的 `standardContent` 列（`longtext`），用于保存题目的标准代码。
- 三张自测表：`self_eval_set`、`self_eval` 和 `self_eval_quota`。

**比赛：** `contest.rule` 从 `varchar(8)` 扩大为 `varchar(16)`，不丢失数据；并新增可空的 `contest.ruleOptions longtext` 保存比赛选项。只接受 `noi`、`ioi`、`acm` 和 `strictioi` 四种赛制。

**权限：** 在权限列表末尾加入 `ViewTeam`、`CreateTeam`、`ManageTeams`、`FakeSubmission`、`ViewHack`、`CreateHack`、`ManageHack`、`CreateSelfEval` 和 `ManageRegistrationReviews`；原有取值、顺序和已有授权保持不变。

**注册审核：** `registration_application` 表，见[注册审核](Registration-Approval.zh-CN.md#升级)。

**两步验证：** `user_two_factor` 和 `user_passkey` 两张表。

**持久评测：** `judge_job` 和 `judge_job_attempt` 两张表，以及用于排空评测机的 `judge_client.draining`。

**测试数据版本：** `problem_data_version`、`deferred_file_deletion`、`submission_result_history` 和 `statistics_outbox` 四张表，以及可空的 `submission.problemDataVersionId`。

**AI 预算：** `ai_reservation` 表。

**AI 模型预算与响应价格快照（`deploy/ai-model-schema.mjs`、`deploy/ai-lifecycle-schema.mjs`）：**
- `ai_model_budget`：InnoDB 表（`jobId varchar(36)` 主键、`ownerId int`、`ledger longtext`），独立于 48 小时滚动 `ai_reservation` 记录任务全生命周期的模型/工具/token/费用支出。
- `ai_response_checkpoint.pricing longtext NULL`：保存可恢复后台生成认领时的模型与带日期单价（不为旧记录合成价格）。

请在启动新版后端和评测机前先应用上述增量变更。无新增 Redis 键、依赖、加密密钥或必填配置。不带前缀的旧 `ai_configuration` 记录仍保持可读；保存了高级偏好的记录在加密信封外带 `models1:` 前缀，会阻止回滚到不兼容的旧后端（见[回滚](Upgrade.zh-CN.md#回滚)）。旧版评测机不能执行组合开发测试。

**评测机上的 AI 运行：** `ai_execution` 表（另由 `deploy/ai-operation-schema.mjs` 添加可空列 `operationKey char(64)`、`operation varchar(20)` 和 `collectedAt datetime(3)`）。

**AI 操作图、产物、会话与任务准入键（`deploy/ai-operation-schema.mjs`）：** 四张增量 InnoDB 表（使用普通 ID，不对 `ai_job` 设 SQL 外键），以及 `ai_job` 上的两个可空列和一个唯一索引——
- `ai_session`（`UQ_ai_session_role`、`IDX_ai_session_owner`、`IDX_ai_session_expiry`）：模型会话绑定与续写引用。
- `ai_artifact`（`UQ_ai_artifact_revision`、`IDX_ai_artifact_digest`、`IDX_ai_artifact_object`、`IDX_ai_artifact_operation`、`IDX_ai_artifact_expiry`）：不可变服务端对象元数据（`objectUuid` 以大小和 SHA-256 登记在 `file` 表中，纳入现有文件备份校验）。
- `ai_operation`（`UQ_ai_operation_logical`、`IDX_ai_operation_ready`、`IDX_ai_operation_lease`、`IDX_ai_operation_owner`、`IDX_ai_operation_job`、`IDX_ai_operation_expiry`）：带租约与栅栏的持久化逻辑操作。
- `ai_operation_dependency`（主键 `(operationId, ordinal)`，`IDX_ai_dependency_upstream`、`IDX_ai_dependency_artifact`）：有序输入与上游依赖边。
- `ai_job.clientOperationId varchar(36) NULL`、`ai_job.requestDigest char(64) NULL` 及唯一索引 `UQ_ai_job_owner_operation (ownerId, clientOperationId)`（已有的 `NULL` 值可共存）。

启动新版后端工作进程前须先应用此表结构；在本机工作进程开启 `LLMOJ_AI_ENGINE=graph` 前须先部署支持 `operationWorkspace=1` 的评测机（并升级全部网关以获得持久化的远端停止确认）。`LLMOJ_AI_ENGINE` 默认为 `legacy`。没有 `input.engine` 的旧任务保持可读并按 `legacy` 完成。**求解并验证**（`LLMOJ_AI_AGENT_ENABLED=1`）不新增 DDL，只需配合已有表结构并同步部署新版后端与评测机。回滚到不支持 `graph` 的旧版本前，请先让活动 `graph` 任务完成或取消；见[回滚](Upgrade.zh-CN.md#回滚)。

**内容哈希与评测环境：** `judge_runtime` 表，以及可空的 `file.sha256`、`judge_job_attempt.judgeRuntimeId`、`submission.judgeRuntimeId` 和 `submission_result_history.judgeRuntimeId`。升级后，已有文件的哈希在后台计算。

**虚拟参赛：** `contest_virtual_participation` 表。

**会话吊销重试与 AI 任务操作租约：** `session_revocation` 和 `ai_job_action` 两张表。

**持久化与待确认比赛重测：** `contest_rejudge_batch`、`contest_rejudge_item`、`contest_rejudge_candidate` 和 `contest_rejudge_candidate_result` 四张表。

**断点续传归档上传与检查计划：** `problem_archive_upload` 和 `problem_archive_plan` 两张表（同时用于题目测试数据 ZIP 和作用域 `0` 的题目包）。

**AI 测试数据清单与候选预览：** `ai_testdata_manifest`、`ai_manifest_file` 和 `ai_candidate_score` 三张表。

**比赛提问与公告：** `contest_clarification`、`contest_clarification_answer` 和 `contest_clarification_read` 三张表。

**AI 耗时追踪与用量核算：** `ai_job_event` 表、可空的 `ai_usage.accounting longtext` 列，以及索引 `IDX_ai_usage_owner_job_created ON ai_usage (ownerId, jobId, createdAt, id)`（见 `deploy/ai-measurements-schema.mjs`）。旧版本会忽略这些新增结构，回滚时应保留它们及全部用量记录。

**AI 执行凭据与私有数据集种子（`deploy/ai-execution-schema.mjs`）：** 两张增量 InnoDB 表，无破坏性 DDL——
- `ai_verification_receipt`：保存不可变的构建、正确性、操作与存储凭据（`id`、`jobId`、`operationId`、`kind`、`subjectDigest`、`basisDigest`、`policyHash`、`runtimeHash`、`profileHash`、`attemptId`、`fresh`、`outcome`、可空 `evidenceArtifactId`、`summary`、`createdAt`、可空 `expiresAt`；唯一索引 `UQ_ai_receipt_attempt (operationId, attemptId, kind, subjectDigest, basisDigest)`，并建有 `jobId`、主题与过期索引）。
- `ai_dataset_seed`：保存加密的 32 字节每任务每修订版数据集根种子（`id`、`jobId`、`ownerId`、`datasetRevision`、`policyVersion`、`keyVersion`、可空 `ciphertext varbinary(128)`、`createdAt`、可空 `expiresAt`、可空 `retiredAt`；唯一索引 `UQ_ai_seed_revision (jobId, datasetRevision)`，并建有 `ownerId` 与过期索引）。被替代的修订版至少保留 90 天，只要仍被引用就继续保留，退役后留作身份墓碑（`ciphertext = NULL`，写入 `retiredAt`）。

开启新的 AI 执行策略前，请在所有提供服务的后端主机上部署同一把受保护的 `data/ai/dataset-v1.key`，并先更新或排空评测机，使兼容节点声明可选能力（`buildReceipts`、`verificationReceipts`、`protectedSamples`、`sharedQualification`、`filteredQualification`、`holdoutExclusion`、`datasetSeeds`、`generatorReplay`、`wholeProgram`、`selfEvalProbe`、`resultBundle`）。回滚后端前先让依赖新特性的任务排空，备份时保留两张新表、AI 状态目录和对象文件。

**精确计分、计分修订、题目归档清理与操作回执（`deploy/submission-integrity-schema.mjs`）：** 五项增量变更，无破坏性 DDL，也不回填历史数据——`contest_score_revision`（`contestId`、`officialRevision`、`virtualRevision`）、`contest_score_change`（`id`、`contestId`、`isVirtual`，索引 `(contestId, isVirtual)`）、`problem.isArchived tinyint NOT NULL DEFAULT 0`、`problem_cleanup`（`kind`、`uuid`、`availableAt`，索引 `availableAt`）以及 `submission_operation`（`ownerId`、`operationId`、`resource`、`digest`、`acceptedAt`、`submissionId`，索引 `acceptedAt`）。数据库备份与恢复核对时请一并包含这四张新表及仍在引用的存储对象。

**题面修订号、私有测试数据标记与生成文件记录（`deploy/problem-authoring-schema.mjs`）：** 三项增量变更——InnoDB 表 `problem_statement_revision`（`problemId int NOT NULL` 主键、`revision bigint NOT NULL`、`digest char(64) NOT NULL`、`updatedAt datetime(3) NOT NULL`，外键 `FK_problem_statement_revision_problem` 关联 `problem(id)` 且 `ON DELETE CASCADE`）、可空列 `problem.privateTestData tinyint NULL`，以及 InnoDB 表 `ai_generated_file`（`problemId int NOT NULL`、`sha256 char(64) NOT NULL`，主键 `(problemId, sha256)`，外键 `FK_ai_generated_file_problem` 关联 `problem(id)` 且 `ON DELETE CASCADE`）。`ai_generated_file` 为每道题记录 AI 任务生成的每个文件的 SHA-256，使这些测试文件即使在改名、重新上传或用作隐藏样例后仍保持私有。升级期间在所有写入进程停止后，脚本会从仍然保留的数据回填 `ai_generated_file`：保留的清单、已登记的清单文件、较早的数据版本和已保存的生成语料（在所有来源中都不再出现的文件无法重建）。`problem.privateTestData` 的回填先将当前 `problem_file` 或 `problem_data_version` 中含有托管文件名（`sample-managed-`、`ai-managed-` 或 `original-<UUID>.zip`，忽略大小写及 `__` 展平路径）的 `NULL` 或 `0` 行标记为私有，再依据已批准的 `ai_testdata_manifest` 与历史 `ai_job` 记录为其余 `NULL` 行分类（已有的私有标记不会被清除）。旧题目无需回填 `problem_statement_revision`。备份时请一并包含 `problem_statement_revision`、`problem.privateTestData`、`ai_generated_file`、`ai_job`、`ai_testdata_manifest`、`ai_observation`、审计日志及存储对象。

**普通评测活动指针、入队优先级与失效触发器（`deploy/judging-schema.mjs`）：** 均为增量变更，无破坏性 DDL——
- InnoDB 表 `problem_active_data`（`problemId int NOT NULL` 主键、`versionId int NOT NULL`、`digest char(64) NOT NULL`、`revision char(64) NOT NULL`、`generation bigint NOT NULL`，外键 `FK_problem_active_data_problem` 关联 `problem(id)` 且 `ON DELETE CASCADE`）；
- `submission` 表新增两个可空列：`judgePriority double NULL` 和 `judgePriorityTaskId varchar(36) NULL`（保存入队时的精确优先级并绑定到当前任务 ID，使队列恢复时即使比赛已结束也能保留原优先级；未标记的旧操作沿用历史中等优先级回退）；
- `judge_job` 表新增一个可空列：`requirements varchar(255) NULL`（按排序以逗号分隔保存任务所需的额外能力，如 32 位 C/C++ 编译；已有队列上使用 `ALGORITHM=INSTANT` 就地添加，不支持即时加列的引擎会拒绝而不是重建表）；
- 十个 MariaDB `AFTER` 触发器：`problem_judge_info`、`problem_sample` 和 `problem_file`（仅 `TestData` 行）上的九个 `AFTER INSERT/UPDATE/DELETE` 触发器，以及 `problem_data_version` 上的一个 `AFTER UPDATE` 触发器（`invalidate_problem_data_version_update`）。当写入方未发布新指针或外部修改了保留版本时，它们会清空受影响题目（移动时含原、新两侧题目）的 `problem_active_data.revision`。

创建触发器需要 `TRIGGER` 权限。若开启了二进制日志（`log_bin=1`）且 `log_bin_trust_function_creators=0` 同时没有 `SUPER` 权限，创建触发器可能触发 MariaDB `1419` 错误；初始化与结构规划会发出警告并跳过新触发器，不会改动全局日志策略。没有触发器（或在启动/每 30 秒刷新时发现定义、数量或创建时间缺失、被改动或已过期）时，后端会在每次提交入队时完整重建评测数据，而不是使用活动指针。

应用表结构和切换代码前，请先停止所有旧版后端写入进程和工作进程：先构建 `@libreoj/judge-protocol`，再构建后端与评测机（并依据新后端重新生成前端客户端），最后同步启动匹配版本。现有评测机仍可按保守证据策略处理普通请求；使用独立用例退役功能前需先更新评测机，并请排空、更新并重启每台远程评测机以获得本地预留策略、受限文件校验和 `executionScheduling: 1` 指标。

**任务文件引用与幂等创建回执（`deploy/site-projection-schema.mjs`）：** 两张增量 InnoDB 表，无破坏性 DDL，也不在旧表上新增索引——
- `active_task_file`（`uuid char(36)`、`taskId char(36)`，主键 `(uuid, taskId)`，索引 `IDX_active_task_file_task (taskId)`）：跟踪等待中的 Hack 与自测任务引用的文件。每次启动在首次清理前，后端会用 SQL（`JSON_TABLE`）从 `hack`、`self_eval` 和 `self_eval_set` 幂等重建引用。
- `site_operation`（`ownerId int`、`operationId char(36)`、`action varchar(16)`、`digest char(64)`、`recordId varchar(36)`、`acceptedAt datetime(3)`，主键 `(ownerId, operationId, action)`，索引 `IDX_site_operation_age (acceptedAt)`）：保存讨论、回复、团队、新建比赛与手动 AI 任务的 30 天创建回执（不设级联删除外键）。

**持久化对象删除队列与显式文件固定（`deploy/object-deletion-schema.mjs`）：** 两张用于持久对象清理的增量 InnoDB 表（**AI 开放范围** 规则与全局暂停复用现有设置表的 `ai-rollout` 与 `ai-policy` 行，无需新增表结构）——
- 持久化对象删除队列记录 `storage`、UUID 或 SHA-256 前缀、精确键名、文件哈希、重试次数、十进制围栏、可执行时间、租约、类别和完成时间。工作进程每 30 秒唤醒一次（每次最多 250 行、120 秒租约），加锁重查登记与固定引用，退避从 30 秒倍增至 1 小时且不会因达到重试上限而丢弃未确认任务，已完成墓碑至少保留 30 天。维护日志分别统计 `checked`、`requested` 与存储已确认的 `deleted`；
- 显式文件固定表（`pinFile` / `releaseFilePins`）保护活动会话、上传和产物中的文件，直到显式释放（过期仅用于审阅，不会自动释放）。

请先停止旧版后端写入进程，再应用这两张表并启动新版写入与清理进程（切勿混跑新旧清理工作器）。

**比赛子任务投影与分步重测发布（`deploy/contest-score-schema.mjs`）：** 五张增量 InnoDB 表（含四个级联外键）、`submission_detail` 上一个即时添加的可空列，以及在既有 `contest_score_change` 表上新增一个可空列（新安装建表语句已自带）——
- `submission_subtask_score`（`submissionId int` 主键，外键 `FK_subtask_score_submission` → `submission(id)` `ON DELETE CASCADE`，`versionId int NULL`、`taskId varchar(36) NULL`、`fence int NULL`、`resultDigest char(64)`、`status varchar(32)`、`grade longtext`、`updatedAt datetime(3)`）：为每份当前比赛结果保存一行窄而无损的子任务得分投影。
- `submission_detail.scoreInvalidatedAt datetime(3) NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)`（使用 `ALGORITHM=INSTANT` 添加，不支持即时加列的引擎会拒绝）：每次插入或修改详情行（包括回滚期间旧版后端的写入）时由 MariaDB 自动置为非 `NULL`，只有投影事务会将其清为 `NULL`。
- `contest_score_backfill`（`id int` 主键、`lastId int`、`throughId int`）：后台回填的单行检查点（启动 1 秒后开始，恢复未完成的进度或复查已完成范围至新的最大编号，每个 `READ COMMITTED` 事务按编号顺序锁定最多 32 份提交，批次间隔 100 毫秒，失败后 10 秒重试）。
- `contest_grade_generation`（`contestId int` 主键，外键 `FK_grade_generation_contest` → `contest(id)` `ON DELETE CASCADE`，`token char(36)`）：生成令牌，使待确认比赛重测能在发布锁与提交行锁之外完成核验；任何成绩、设置、题位、虚拟参赛或发布变更都会在比赛锁下删除它。
- `contest_grade_delta`（`batchId int`、`submissionId int`，主键 `(batchId, submissionId)`，外键 `FK_grade_delta_candidate` → `contest_rejudge_candidate(batchId)` `ON DELETE CASCADE`，`originalHash char(64)`、`judgedHash char(64)`、`prior longtext`、`judged longtext`）：大型待确认比赛重测的紧凑准备记录。
- `contest_grade_release`（`contestId int` 主键，外键 `FK_grade_release_contest` → `contest(id)` `ON DELETE CASCADE`，`batchId int`、`actorId int`、`action varchar(6)`、`activatedAt datetime(3)`、`lastId int`）：发布超过 16 份已审核结果并在后台拷回普通表期间的单一发布指针。
- `contest_score_change.submitterId int NULL`：记录受影响的提交者，供按用户增量刷新缓存（`NULL` 使整个范围失效）。

启用新表结构和工作进程前请先停止并排空旧版后端写入进程，不要让不同版本的写入进程混跑（回滚期间旧版写入进程改动的 `submission_detail` 会由 `scoreInvalidatedAt` 自动标脏，再次升级时可检测并修复这些行而不必清空投影）。旧版审核实现可能将新的紧凑发布摘要视为过期，请在当前后端上执行撤销发布。请将 `active_task_file`、`site_operation`、`submission_subtask_score`、`contest_score_backfill`、`contest_grade_generation`、`contest_grade_delta`、`contest_grade_release`、`submission_detail.scoreInvalidatedAt` 与 `contest_score_change.submitterId` 一并纳入备份，并在恢复进行中的 `contest_grade_release` 时同时恢复其私有候选映像（`contest_rejudge_candidate_result`）。

已有的编号、回复、账号、题目和提交的代码永远不会被修改。MariaDB 在已知修改前后重建索引时，升级器会先检查索引定义，并且从不删除任何内容。

### 评测机的修改

只增加内容的评测机和评测协议修改都可以升级，见[升级](Upgrade.zh-CN.md#支持范围)。从原版评测机第一次过渡到带 Hack 和自测的评测机是一个特例：允许的文件及其新旧哈希列在 `deploy/community-runtime-contract.json` 中，而该文件自身的哈希固定在升级器里。这一步只对 `all` 模式自动执行。在 `web` 安装上升级器会拒绝，因为远程评测机必须与站点同步更新；请先用相同版本更新它们。

## 升级器不支持的安装

对于自定义安装，`deploy/migrate-community-features.mjs` 会对数据库执行同样经过检查的修改。它只连接数据库：不启动后端或任何服务，不备份，也不切换代码。它要求数据库已经存在；新安装的数据库由安装器创建。

1. 获取要安装版本的完整源码并构建：

   ```bash
   pnpm install --frozen-lockfile
   pnpm build:artifacts
   pnpm --filter @libreoj/judge run check-types
   pnpm --filter @libreoj/backend run build
   pnpm --filter @libreoj/frontend run build
   ```
2. 检查数据库（不做任何修改）：

   ```bash
   node deploy/migrate-community-features.mjs \
     --root /path/to/complete-source \
     --config /path/to/instance/config/backend.yaml
   ```
3. 停止新的工作，等待所有评测、Hack、自测运行、预测试数据准备和 AI 任务完成，包括远程评测机上的工作。停止后端，备份数据库和配置。先在数据库副本上尝试下一步。
4. 执行修改：

   ```bash
   node deploy/migrate-community-features.mjs \
     --root /path/to/complete-source \
     --config /path/to/instance/config/backend.yaml --apply --drained
   ```

   `--drained` 表示你确认工作已停止。数据库账号需要有修改表的权限；密码不会被输出。
5. 以 `LIBREOJ_SCHEMA_SYNC=0` 启动新的后端，发布对应版本的前端和评测机，检查赛制、权限、团队、题解、处罚、Hack 和自测后再重新开放网站。

`deploy/teams-migration.sql`、`deploy/solutions-migration.sql` 和 `deploy/fake-migration.sql` 保留供审阅。它们只包含最初的三个功能，不包括之后的表、状态、权限和比赛字段；手动执行它们也会跳过备份和检查。

## 重复执行与回滚

再次运行升级器或辅助脚本是安全的：全部修改完成后不会再有需要执行的内容。如果数据库不匹配，请先调查原因，不要删除表、重排取值或重建账号。

只要存在依赖某项功能的数据，就会拒绝回滚到没有该功能的代码，以免泄露团队私有内容、撤销处罚或忽略已保存的拒绝设置。具体包括：
- 团队、题解、处罚、标准代码、Hack、自测、严格 IOI 或新权限的数据；
- 使用独立输入输出文件名的标准代码（旧代码会改用比赛的文件名）；
- 10 GiB 团队空间或正在进行的上传（旧的上传代码无法处理）；请先完成或取消上传；
- 大于 2 GiB 的文件（旧的文件大小列无法保存）；
- 尚未排空的 `session_revocation` 会话撤销记录、未过期的 `ai_job_action` 任务操作预留、正在运行的比赛重测批次或已派发的重测项、待处理或尚未完成的待确认比赛重测候选、进行中的测试数据 ZIP 或题目包断点续传上传、未过期且尚未应用的归档或题目包检查计划，或者暂存/待确认的 AI 测试数据清单、待完成的评测设置缓存失效及进行中的候选影子分数对比（请先完成、取消或丢弃这些工作，并等待待处理的会话撤销与租约排空）；
- 已归档题目（`problem.isArchived = 1`）、仍在等待的 `problem_cleanup` 清理记录、未满 30 天保留期的 `submission_operation` 回执（含提交、Hack、单次自测及带幂等键的 `problem-create` 建题请求）、未满 30 天保留期的 `site_operation` 回执（含带幂等键的讨论、回复、团队、新建比赛与手动 AI 任务）、尚未清空的 `contest_grade_release` 行（回滚到不支持发布指针的后端前请先等复制完成并清空该表）、带上传附件且附件尚未安装、状态为排队中/运行中/失败的 AI 导入任务（失败的任务同样阻止回滚，因为其所有者可以重试；上传令牌过期也不能解除此限制；请先在当前版本上让任务完成、重试完成或取消），或使用 v2 计分修订格式（`v2:...`）的待处理/已发布候选重测，而目标后端不支持对应功能（`contestCandidateRejudge` 低于版本 2）。不要让旧版后端写入进程与新版混跑，也不要让旧版附件工作进程处理这些导入任务（旧版写入进程可能误批准未完成对比的候选数据）。

回滚时在保持 `LIBREOJ_SCHEMA_SYNC=0` 的前提下，可保留 `problem_active_data`、`submission.judgePriority`、`submission.judgePriorityTaskId`、`judge_job.requirements` 和十个失效触发器：旧写入方会忽略新表和新列（插入 `NULL`，按列名更新时保留既有 `requirements` 值），但其写入仍会使旧指针失效。不要删除触发器或重新开启旧版自动结构同步；再次升级时请使用新版本的升级器（旧版升级器会把这些触发器视为自定义结构而拒绝）。

请修复新版本。旧的数据库备份不会被导入覆盖当前数据，阻止后端修改数据库的设置也会保留。

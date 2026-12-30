# 升级

简体中文 | [English](Upgrade.md) | [Wiki 首页](Home.md)

升级器在由安装器安装的服务器上安装新版 LLMOJ，并保留你的配置和数据：账号、题目、提交、文件、AI 设置和密钥、评测槽、CPU 设置以及你对服务的自定义修改。它不会重新运行安装器，也不会重新创建管理员。

所有数据库修改都会先在数据库副本上测试，然后才修改真实数据库；切换只在一个短暂的维护时段内进行。

## 2026 年 12 月的变化

面向现有站点管理员的变更概要，详情见下方各链接。

对访客和出题人的变化：
- 子任务和提交得分改用精确小数权重并仅在最后四舍五入一次；编辑器支持小数权重。历史分数保持不变（可用 `deploy/score-inventory.mjs` 查看差异）。
- 题目支持归档与恢复；删除前会列出关联记录，存在依赖时阻止删除。
- 提交、Hack、自测、讨论、回复、团队、新建比赛和手动 AI 任务均支持客户端幂等键，响应丢失后重试不会重复创建。
- 中英文题面共享样例和标准栏目，支持浏览器草稿、基于修订号的并发冲突检测以及翻译建议。
- 大型比赛榜单预存子任务成绩并支持每页 200 行分页；待确认比赛重测分步发布且可恢复；列表与团队支持服务端分页。
- AI 导入从私有草稿开始并提供启动前预览；本站 Markdown 格式题面无需调用模型；ZIP 上传会区分公开附件与私有文件。
- AI 任务支持实时进度、按角色配置模型和上限、重试预览以及分项停止状态；可选操作新增经核验的测试数据、辅助程序检查以及交互题/通信题协议检查。
- 私有测试数据在复制、题目包和 AI 提示词中保持受保护；评测机为正式提交保留槽位和内存。

升级时自动完成的内容：
- 升级器仅新增数据表（`ai_job_event`、`problem_statement_revision`、`ai_generated_file`、`problem_active_data`、`ai_verification_receipt`、`ai_dataset_seed`、`active_task_file`、`site_operation`、`submission_subtask_score`、`contest_score_backfill`、`contest_grade_delta`、`contest_grade_release`、`contest_grade_generation`、`ai_session`、`ai_operation`、`ai_operation_dependency`、`ai_artifact`、`ai_model_budget`、`object_deletion`、`file_pin`）及[功能升级](Community-Upgrade.zh-CN.md)中列出的新增列。
- 现有记录按当前数据回填，`problem_active_data` 在首次提交时刷新，`submission_subtask_score` 在启动后于后台补齐。耗时随数据库规模变化；升级器会先在副本上验证完整迁移。

默认关闭、需手动开启的功能：
- `LLMOJ_AI_ENGINE=graph`（默认 `legacy`）：图执行引擎（[AI 环境](AI-Environment.zh-CN.md#工作流开关)）。
- `LLMOJ_AI_AGENT_ENABLED=1`（默认 `0`）：独立求解、经核验数据、辅助程序检查与交互题/通信题任务（[AI 环境](AI-Environment.zh-CN.md#工作流开关)）。
- `LLMOJ_AI_CANDIDATE_PREVIEW=1`、`LLMOJ_AI_REQUIRE_VERIFIED_PROVENANCE=1`、`LLMOJ_AI_DEPENDENCY_RECEIPTS=1`、`LLMOJ_AI_CALIBRATION_SHORTLIST=1`（默认均为 `0`），以及**网站管理** > **AI 开放范围**中的分类规则（[AI 环境](AI-Environment.zh-CN.md#ai-开放范围)）。

升级前后需检查：
- 升级前：确认构建、备份和数据库副本有足够磁盘空间；备份需包含 `data/ai/master.key`、`two-factor.key` 和 `dataset-v1.key`（[备份](Operations-Configuration.zh-CN.md#备份)）；排空远程评测机；修正无效的 `LLMOJ_AI_*` 设置（开关只接受 `0` 或 `1`，无效数值和未知 `LLMOJ_AI_*` 变量名会阻止启动）。
- 升级后：若要启用新的 AI 能力，先更新远程评测机（[分布式评测](Distributed-Judging.zh-CN.md#ai)）；从较早站点升级时运行 `deploy/judge-inventory.sh` 或 `deploy/check-judging-data.mjs`（[运维手册](Runbook.zh-CN.md#评测)）；检查 `doctor` 与**AI 开放范围**。

兼容性：
- 旧版评测机继续承担普通评测；新的 AI 能力要求保存在 `judge_job.requirements` 中，旧评测机会自动跳过。
- 旧浏览器标签页不能解除暂停或覆盖较新的 AI 策略与开放范围设置（`AI_POLICY_CHANGED`、`AI_ROLLOUT_CHANGED`）。
- 原有 API 路由继续保留，与 `/api/ai/v2/estimate` 和 `/api/ai/v2/jobs` 并存。
- 回退时会保留增量表结构，但存在未结清义务时会被拒绝，见[回滚](#回滚)。

## 支持范围

- 由安装器安装、模式为 `all` 或 `web`、使用默认服务布局以及本机 MariaDB、Redis 和 MinIO 的站点。
- 网站代码、评测机和沙箱的修改。在 `all` 安装中，有改动的沙箱或评测机会在切换前重新构建并测试：`apps/judge/native/`（包括其中的内置校验器测试脚本）、`apps/judge/CMakeLists.txt` 或 `apps/judge/vendor/` 下的改动会重新构建评测机原生扩展和 `builtin_checker` 并运行 `test:native`，`packages/simple-sandbox/` 下的任何改动（包括演示程序和测试）会重新构建 `simple-sandbox` 并运行宿主机沙箱校验（`verify-installed.mjs`），同时执行评测机回归测试和[评测机自检](Judge-Configuration.zh-CN.md#沙箱系统调用过滤器与自检)。`deploy/test/` 下的测试工具不需要新增软件包或执行数据库迁移。
- 依赖和锁文件的修改：见[依赖变更](#依赖变更)。
- 沙箱镜像配方的修改，只要已安装镜像（本服务器架构）的配方保持不变，例如另一种架构的配方（见 [ARM64 服务器](ARM64.zh-CN.md#升级)）。安装计划在 `rootfsRecipe` 下列出。
- LLMOJ 自身功能带来的数据库修改，每一项都会与预期的确切形式核对。完整列表见[功能升级](Community-Upgrade.zh-CN.md)。

以下情况会被拒绝：
- 用 Git 管理的安装、自定义布局、自定义数据库连接、后端或评测机的 `EnvironmentFile` 覆盖，或自定义的 AI 目录；
- 无法识别的数据库差异，以及 Node.js、pnpm 版本（24.21.0 和 11.13.1，见[依赖与工具链](Dependencies.zh-CN.md)）的变化；
- 删除或修改评测协议或数据库已在使用的取值（只能在末尾追加新取值）；
- 修改已安装沙箱镜像的配方（升级沿用该镜像）；
- 在无法确认源码就是当初安装内容的站点上修改评测协议和任务文件：安装器会记录它安装的源码树，每次完成的升级也会记录它部署的源码树。在有这项记录之前（支持 arm64 之前）安装且从未升级过的站点两者都没有：请先升级一次到当前运行的版本（`--ref` 指定该提交），再升级到新版本。

这些情况需要单独计划迁移。不要通过删除数据或重新安装来绕过拒绝。

新安装位于 `/opt/LLMOJ`；位于 `/opt/LibreOJ` 的安装保持不变，请加上 `--prefix /opt/LibreOJ`。

## 查看计划

先下载升级器并查看计划。`upgrade.zh-CN.sh` 输出中文，`upgrade.sh` 输出英文，其他方面完全相同。

```bash
curl -fsSL https://raw.githubusercontent.com/houyhlouis/LLMOJ/main/upgrade.zh-CN.sh -o /tmp/llmoj-upgrade.zh-CN.sh
sudo bash /tmp/llmoj-upgrade.zh-CN.sh --prefix /opt/LLMOJ --plan
```

脚本会先把 `main` 解析为具体的提交再下载；要安装某个特定提交，请使用 `--ref 完整提交SHA`。计划会检查安装，并列出之后才会进行的检查。它不构建任何东西、不复制数据库、不停止服务，因此计划通过并不代表升级完成。

## 升级

1. 选择空闲时段。停止新的提交、导入和 AI 任务，等待所有排队中和运行中的工作完成，包括 Hack、自测运行和预测试数据准备，以及远程评测机上的工作。升级器会检查数据库中是否还有运行中的工作，但无法替你停止远程评测机。
2. 不带 `--plan` 运行升级器：

   ```bash
   sudo bash /tmp/llmoj-upgrade.zh-CN.sh --prefix /opt/LLMOJ
   ```

   它会要求你输入 `UPGRADE`，以确认所有工作都已完成。如需不提问执行，请改用 `--apply --drained`；`--drained` 表示你确认工作已停止，它本身不会停止任何东西。

之后升级器会：
1. 获取维护锁（期间不能进行备份和评测扩缩容），检查服务、可用磁盘空间与数据库预检（只允许十个具名评测失效触发器，并在导出前核对确切的表、事件、时机和语句体；写入前拒绝孤儿触发器 `DEFINER`；若 `log_bin=1`、`log_bin_trust_function_creators=0` 且无 `SUPER` 权限，则提示 MariaDB `1419` 风险并跳过新评测触发器）；
2. 使用独立的依赖副本构建新版本（依赖有变化时先安装新依赖），核对文件，并检查新后端接受你的 `config/backend.yaml`；
3. 备份配置、AI 主密钥和数据库（可移植 SQL 导出使用 `--skip-triggers`，以便目标版本应用表结构时在目标账号下重建触发器），把备份导入临时数据库，并在其中测试所有结构和数据修改；
4. 停止 Nginx、评测机和后端，重新备份数据库并再次检查；
5. 切换到新文件并执行数据库修改；
6. 等待新后端[就绪](Operations-Configuration.zh-CN.md#存活与就绪检查)（能连接数据库、Redis 和对象存储，最多等待三分钟）并检查本机评测机，然后启动之前在运行的服务，最后启动 Nginx。

升级较早的站点后，可运行 `sudo bash /opt/LLMOJ/deploy/judge-inventory.sh --prefix /opt/LLMOJ`（加 `--json` 输出 JSON；无问题时退出码为 `0`，发现问题时为 `1`，无法执行时为 `2`）。它在单次只读数据库检查中列出存在子任务分值总和异常、`subtasks: null` 下文件名有歧义、旧式空数据版本绑定或缺失绑定、`domjudge`/`qduoj`/`hustoj` 自定义校验器 `JudgementFailed` 记录或失效 Hack 目标的 `affectedProblemIds`，便于修正设置并仅重测受影响的题目（见[运维手册](Runbook.zh-CN.md#评测)）。如需核对 `problem_active_data` 指针与当前评测输入是否一致，可运行 `LIBREOJ_CONFIG_FILE=/opt/LLMOJ/config/backend.yaml /opt/LLMOJ/runtime/node/bin/node /opt/LLMOJ/deploy/check-judging-data.mjs`（默认只读；加 `--repair` 修复后再只读复查一次）。恢复每台[远程评测机](Remote-Judge.zh-CN.md#更新远程评测机)前，请先将其更新并重启至与服务器当前生效的已验证版本一致。

## 查看升级进度

输入 `UPGRADE` 后，升级器会在 17 个步骤各自开始和完成时显示出来，并给出用时；这次升级不需要的步骤显示为 **不需要**。在终端中，正在进行的步骤会实时计时。没有终端时（例如在脚本中使用 `--apply --drained`，或把输出写入文件），耗时较长的步骤每分钟提示一次仍在进行。第 9 步之前网站照常运行，升级器会提示网站何时暂停访问、何时恢复。例如：

```text
[ 6/17] 构建后端：完成（1 分 52 秒）
[ 7/17] 构建网站前端 … 1 分 10 秒
```

在另一个终端查看升级进度，或查看最近一次升级的结果：

```bash
sudo bash /tmp/llmoj-upgrade.zh-CN.sh --prefix /opt/LLMOJ --status
```

安装此版本后，`sudo bash /opt/LLMOJ/deploy/upgrade.sh --prefix /opt/LLMOJ --status` 作用相同。它只读取：正在进行的步骤和已用时间、网站是否正常访问、每个步骤的状态和用时，以及日志位置。对于中途停止的升级，它会说明是否有改动以及接下来该怎么做。[doctor](Operations-Configuration.zh-CN.md#运行-doctor) 也会显示正在进行的步骤。

每次升级都会在其备份目录中记录进度：`progress.log` 列出各步骤及其 UTC 时间，`build.log` 是构建和测试的输出。

如果连接断开，升级会继续进行：输入 `UPGRADE` 后，终端断开不会中止升级。重新连接后使用 `--status` 查看。**Ctrl+C** 仍会中止升级：网站暂停访问之前不会有任何改动，之后会恢复上一个版本。

如果之前有一次升级在网站暂停访问期间中途停止且尚未回滚，升级器不会开始，并会给出需要先运行的 `--rollback` 命令。

评测机以账户 `libreoj-judge` 运行，只有其[沙箱启动器](Judge-Configuration.zh-CN.md#评测机账户与沙箱启动器)以 root 运行。在 `all` 安装上，如果该账户还不存在，升级器会在评测机自检之前创建它。升级计划中显示为 `judgeAccount`。同名账户如果可以登录，升级器会拒绝。回滚会保留该账户；旧版评测机以 root 运行，不使用它。

备份和构建日志保存在 `<prefix>/backups/upgrade/<UTC 时间>-<随机数>/`，升级器会输出该路径。其中包含密钥，请妥善保管；不再需要时请自行删除旧备份，升级器从不删除数据或备份。升级完成后，它只删除构建用的依赖副本（`staging/node_modules`，约 1 GiB），之后没有任何操作会用到它，回滚也不会。如果这次升级更改了依赖，这份副本会成为已安装的依赖，原来的依赖则保留在 `previous/node_modules` 中，供回滚使用。此版本之前的升级备份中仍保留该副本；[doctor](Operations-Configuration.zh-CN.md#运行-doctor) 会告诉你有多少份。对于已完成的升级，可以删除它：`sudo rm -rf /opt/LLMOJ/backups/upgrade/<UTC 时间>-<随机数>/staging/node_modules`。

升级器会安装 `/etc/systemd/system/libreoj-backend.service.d/90-libreoj-schema-sync.conf`，其中设置 `LIBREOJ_SCHEMA_SYNC=0`，使后端永远不会自行修改数据库结构；这些修改由升级器明确执行。你的其他 drop-in、Nginx 配置、凭据和评测容量都保持不变。

在网站中保存的设置（例如[注册模式](Registration-Approval.zh-CN.md)和首页内容）都会保留。

## 发布清单

安装器和升级器在构建完成后都会生成 `deploy/release-manifest.json`。它是构建时生成的文件，不进入 Git 也不包含在源码包中（见[发布](Publishing.zh-CN.md#从源码包创建新仓库)）。升级时，升级器在切换前把该文件写入暂存副本，因此它会随代码一起切换；回滚（自动回滚或 `--rollback`）会恢复上一个版本的清单，若回滚到没有该清单的旧版本则会将其移除。

该清单记录构建时间、源码来源——从 GitHub 下载时记录仓库名、源码提交、归档 SHA-256 和源码树 SHA-256（干净的 Git 检出记录提交和源码树 SHA-256，从可信本地源码升级只记录源码树 SHA-256，经过修改、叠加旧文件或没有来源归属的源码树记录为 `dirty` 或 `unknown`）——以及构建产物的 SHA-256 摘要（后端、已部署前端的离线清单，以及 `all` 安装上的评测程序；`web` 仅网站安装的评测程序记为 `null`）。其中不包含任何密钥、凭据或文件路径。后端启动时读取一次该清单，用于核验已加载的文件并向[诊断信息](Runbook.zh-CN.md#收集诊断包)提供经验证的来源。

在 `all` 或 `web` 安装的服务器上，要查询当前生效的已验证版本，请运行：

```bash
sudo /opt/LLMOJ/runtime/node/bin/node /opt/LLMOJ/deploy/active-revision.mjs --prefix /opt/LLMOJ --json
```

它会核对 `deploy/release-manifest.json`、源码树 SHA-256、已构建后端摘要、`public/offline-manifest.json` 及其中列出的每个前端已发布文件的大小和 SHA-256、本机评测程序摘要（`web` 安装为 `null`），以及实时 `/api/health/identity`（含运行中后端启动时的 `releaseBindingSha256`）。它输出 `{status, reason, commit, treeSha256, backendSha256, judgeProgramSha256}`：`status` 为 `"verified"` 时退出码为 `0`；为 `"unknown"` 时退出码为 `1`（所有标识字段均为 `null`，`reason` 说明具体原因，例如 `no_manifest`、`locally_modified`、`unverifiable_source`、`unverifiable_artifacts`、`manifest_mismatch`、早于启动发布绑定的旧版运行中后端返回的 `unverifiable_running_backend`、`running_release_mismatch`、`release_changed_during_verification` 或 `unverifiable`）；参数有误时退出码为 `2`。不同于只在 `all`（记录 `rootfsId`）和 `web`（`rootfsId` 为 `null`）服务器初次安装时写入一次、升级和回滚永不更新且独立远程评测机上不存在的 `config/install-complete.json`，`active-revision.mjs` 检查的是当前实际部署并正在运行的发布版本。

## 启动时检查数据库

后端在提供任何服务之前，会把数据库与其版本使用的数据表和列进行比较，比较方式与升级器的数据库结构检查相同：

- **缺少它需要的内容**（数据表或列）：它不会启动，并在日志中列出缺少的内容。数据库是从较旧版本恢复的，或者没有通过升级器更新代码时会发生这种情况。请用升级器升级数据库，或恢复与已安装版本相符的备份。
- **列的定义不同，或缺少索引**：它照常启动，在日志中列出最先发现的差异，[doctor](Operations-Configuration.zh-CN.md#运行-doctor) 也会发出警告。网站可以工作，但可能更慢或约束更少；如果是升级留下了这样的差异，请告诉项目维护者。
- **更新版本添加的内容**（列、索引）：忽略，因此回滚后照常启动。

在后端的环境中设置 `LIBREOJ_SCHEMA_CHECK=0` 可以跳过检查，例如为了从损坏的安装中导出数据。用完请删除该设置。

## 依赖变更

新版本修改了 `package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml` 或 `.npmrc` 时，升级器把新的锁文件安装（frozen：严格使用锁定的版本，并校验哈希）到构建用的依赖副本中。新的软件包从 npm 仓库下载到 `<prefix>/runtime/pnpm-store`，因此服务器需要能访问 `registry.npmjs.org`。只有 `pnpm-workspace.yaml` 的 `allowBuilds` 允许的软件包才会运行安装脚本。

计划中以 `dependencies` 显示这项变更：新锁文件中的软件包数量、新增和删除的数量，后端、评测机、前端、评测协议和沙箱每个有变化的直接依赖，以及允许运行安装脚本的软件包（`buildScriptsChanged` 表示该列表是否有变化）。

依赖有变化时，所有原生模块都会重新构建，并运行沙箱检查和评测机自检，与沙箱有改动时相同。新依赖在维护时段内随代码一起切换。回滚（自动回滚或 `--rollback`）会从备份中恢复原来的依赖。

Node.js 和 pnpm 的版本不能以这种方式更改。如果升级的 `packageManager` 指定了其他 pnpm 版本，或其安装程序固定了其他 Node.js 版本，升级会被拒绝。受支持的版本见[依赖与工具链](Dependencies.zh-CN.md)。

## 从本地源码升级

如果要从一份你已审查过的完整源码（而不是只含修改文件的 ZIP）升级，请使用其中的升级器：

```bash
sudo bash /path/to/LLMOJ/deploy/upgrade.sh \
  --prefix /opt/LLMOJ --source /path/to/LLMOJ --plan
```

核对它输出的 `sourceSha256`，然后同时带上 `--source` 和 `--source-sha256 <64 位摘要>` 再次运行。`python3 /path/to/LLMOJ/deploy/upgrade.py --source /path/to/LLMOJ --source-digest` 只输出摘要，不做任何修改。摘要只能说明源码在你检查之后没有变化，不能让未经审查的源码变得可信。

## 升级失败时

- 如果构建或在数据库副本上的测试失败，站点继续运行旧版本。升级器会指出失败的步骤；构建的输出在备份目录的 `build.log` 中。
- 如果切换失败，升级器会尝试恢复旧文件和服务。如果恢复也失败，站点保持停止，升级器会告诉你备份的位置。出现错误信息后，不要以为站点一切正常。

解决原因后，用相同的参数再次运行升级器。已经完成的数据库修改不会重复执行。不要为了重试而删除配置、密钥或数据库。

## 回滚

再次停止新的工作并等待其完成，然后传入升级器输出的备份目录：

```bash
sudo bash /opt/LLMOJ/deploy/upgrade.sh --prefix /opt/LLMOJ \
  --rollback /opt/LLMOJ/backups/upgrade/ACTUAL_BACKUP --drained
```

回滚会恢复旧代码，但保留当前的数据库和文件，并且永远不会用旧的数据库备份覆盖较新的数据；数据库备份用于灾难恢复，需要另行计划。

如果旧版本无法处理你现在已有的数据，升级器会拒绝回滚，因为旧版本会忽略这些数据的规则。站点有团队、题解、Fake 或 Hacked 提交、Hack 参考程序或记录、自测数据、严格 IOI 比赛、已保存的比赛选项、已授予或拒绝的新权限、开启了[两步验证](Two-Factor-Sign-In.zh-CN.md)的账号、已保存的注册模式或注册申请时，都属于这种情况。此时请修复新版本。例如：

- 如果在 **网站管理** 中保存了注册模式，而旧版本没有该页面，请先点击 **恢复服务器配置**，并确认 `backend.yaml` 中的模式符合你的需要。
- 只要还有待审核或已拒绝的注册申请，旧版本就可能让这些人未经审核登录，因此会拒绝回滚。如果升级把旧的待审核或已拒绝账号转换成了申请，即使它们之后都已通过，回滚仍会被拒绝。
- 如果还有目标旧版本无法恢复或清理的在途工作——尚未完成的 `session_revocation` 会话撤销记录（旧版后端不会继续拦截待撤销会话）、未过期的 30 分钟 `ai_job_action` 任务操作预留、正在运行的比赛重测批次或已派发的重测项、待处理或尚未完成的待确认比赛重测候选、进行中的断点续传测试数据 ZIP 或题目包上传、未过期且尚未应用的归档或题目包检查计划，或者暂存/待确认的 AI 测试数据清单、待完成的评测设置缓存失效及进行中的候选分数对比评测——回滚会被拒绝，请先完成、取消或丢弃这些工作并等待排空。此外，以下情况同样拒绝回滚：
  - 仍有已归档的题目（`problem.isArchived = 1`），且目标后端不支持归档限制；
  - `problem_cleanup` 表中仍有待处理记录，且目标后端缺少清理工作进程；
  - `submission_operation` 表中仍有未满 30 天保留期的操作回执（涵盖提交、Hack、单次自测与带幂等键的 `problem-create` 建题请求），且目标后端不支持对应回执；
  - `site_operation` 表中仍有未满 30 天保留期的创建回执（涵盖带幂等键的讨论、回复、团队、新建比赛与手动 AI 任务），且目标后端不支持对应回执（`dist/common/create-operation.js`）；
  - `contest_grade_release` 表仍非空（大型待确认比赛重测尚未把结果全部拷回普通表），且目标后端不支持发布指针读取（`dist/contest/contest-publication.js`）——请先等复制完成、`contest_grade_release` 清空后再回滚；
  - 仍有带上传附件、附件尚未安装且状态为排队中、运行中或失败的 AI 导入任务（失败的任务同样阻止回滚，因为其所有者可以重试；上传令牌过期也不能解除此限制）：请先在当前版本上让任务完成、重试完成或取消后再回滚；
  - 新旧后端写入进程可能混跑而接触到新的 `evidence.comparisons` JSON（旧版可能误判并批准未完成对比的候选数据）；
  - 仍有使用 v2 格式（`v2:...`）计分修订基线或发布的待处理或已发布候选重测，且目标后端的 `contestCandidateRejudge` 低于版本 2（请先放弃待处理候选、撤销已发布候选，或保留当前版本）；
  - 仍有任意 `ai_configuration` 记录保存了高级模型偏好（加密值以 `models1:` 开头），且目标后端不支持该偏好格式（切勿手动剥离前缀或覆盖数据行；请保留当前版本，或由相关账号先点击 **使用站点默认值** 并保存后再回滚）；
  - 仍存在目标版本不支持的 `ai-rollout` 规则或停止状态、未完成设置、活动租约、凭据、私有种子、活动图引擎数据、未结清的模型预算与预留、活动或无头续接项、打包结果、显式文件固定、待确认对象删除，或进行中的比赛/发布义务（请先完成或核销指定项，或保留兼容版本——切勿删除数据行、移除密钥或用旧数据库覆盖后续用户数据）。仍可重试的失败任务（仅保留休眠的就绪节点或已过期租约）不会阻塞排空；已结清的历史记录（已完全确认的账本与终态日志历史）可在降级时继续留在增量表结构中。

  切换失败触发自动回滚时（包括仅更新锁文件的依赖升级），原本在升级前已停止或被屏蔽的服务仍保持停止状态。

保持 `LIBREOJ_SCHEMA_SYNC=0` 时，新增的 `problem_active_data`、`ai_verification_receipt`、`ai_dataset_seed`、`ai_model_budget`、`ai_session`、`ai_artifact`、`ai_operation` 与 `ai_operation_dependency` 表，`ai_response_checkpoint.pricing`、`ai_job.clientOperationId`、`ai_job.requestDigest`（`UQ_ai_job_owner_operation`）、`submission.judgePriority`、`submission.judgePriorityTaskId` 与 `judge_job.requirements` 列（已有队列使用 `ALGORITHM=INSTANT` 就地添加；请先应用表结构再启动新版后端）以及十个失效触发器会在回滚后安全保留：旧写入方会忽略这些新增结构（启动检查将新增表和列归为 `extra`，旧代码插入 `NULL` 并在按列名更新任务时保留原值），但其写入仍会使指针失效。升级或重启期间恢复的在途模型生成会沿用原检查点记录的模型、请求哈希和带日期的 `pricing` 快照，不会重复付费；缺少 `pricing` 的旧句柄保持未计价。回滚时请保留 `ai_model_budget`、`ai_response_checkpoint.pricing` 与未结算预留（无新增 Redis 键、依赖或加密密钥）。没有 `input.engine` 的旧任务仍保持可读并按 `legacy` 完成。**求解并验证**不新增数据表、列、Redis 键、依赖或评测协议版本，但请**先**部署共享协议包与新版评测机（用于 `inputIdentity=tokens` 与编译测量值），并在已有图引擎表结构与兼容评测机就绪前保持 `LLMOJ_AI_AGENT_ENABLED=0`（同一开关下的经核验传统题测试数据与辅助程序任务要求先更新支持 `semanticControls` 版本 1、`verifiedTargets` 版本 1 与 `buildReceipts` 的评测机并保持 `LLMOJ_AI_TESTDATA_MANIFEST=1`；交互题与通信题任务要求 `protocolExecution: 1`，省略消息规则时还需 `protocolDefaults: 1`；回滚前请先排空这些任务）。如果只想停止接收新的 `graph` 任务而不回滚二进制，可将 `LLMOJ_AI_ENGINE` 设为 `legacy` 并重启后端工作进程。在装有本机评测机的服务器上，须同步更新后端与评测机，因为现在由后端负责释放已完成的 AI 结果目录。回滚到不支持 `graph` 的旧版本前，请先让已按 `LLMOJ_AI_ENGINE=graph` 启动的任务完成或取消，因为旧版本无法恢复或回收 `ai_operation`/`ai_artifact`/`ai_session` 上的图执行任务。回滚后端前先让依赖新执行特性的 AI 任务排空，在所有提供服务的后端保留 `data/ai/dataset-v1.key`，并保留增量表、AI 状态目录和对象文件。不要开启旧版自动结构同步或删除触发器。再次升级时请使用新版本的升级器（旧版升级器会把这些触发器视为自定义结构而拒绝）；补装缺失触发器前会先使所有现有指针行失效，再重新启用命中。

## Redis 锁

读写锁改用新的 Redis 键（`rwlock-v2:…`）和新协议。旧版和新版后端不能同时连接同一个 Redis 运行。官方升级器在切换代码前就会停止 Nginx、评测机和后端，回滚时也是如此，因此普通升级不需要额外操作；旧版本留下的键会在一个租期（5 秒）内过期。

只有多台后端服务器共用同一个 Redis 的自定义部署需要额外注意：无论升级还是回滚，都要先停止所有旧版后端，再启动新版后端。这一“全部停旧再启新”的规则同样适用于题目归档、SQL 比赛计分修订、精确评分、题面修订号、私有测试数据标记、候选对比豁免、比赛子任务投影（`submission_subtask_score`、`submission_detail.scoreInvalidatedAt`、`contest_score_backfill`）、重测发布指针（`contest_grade_generation`、`contest_grade_delta`、`contest_grade_release`）、任务文件引用（`active_task_file`）和幂等创建回执（`site_operation`）——新旧写入进程混跑可能绕过归档规则、漏写计分修订或让子任务投影过期、无修订号覆盖题面、漏标 `problem.privateTestData`、误批准未完成对比的候选数据、在清理时漏看等待中的任务文件引用，或忽略生效中的 `contest_grade_release` 指针。升级时请先停止全部后端写入进程，应用增量表结构（含使用 `ALGORITHM=INSTANT` 添加的 `submission_detail.scoreInvalidatedAt` 及 `problem.privateTestData` 回填）并部署新代码（依次构建 `@libreoj/judge-protocol`、后端、评测机与前端），再启动新版后端（启动时会在首次清理前用 SQL 回填 `active_task_file`，并在后台通过 `contest_score_backfill` 恢复或复查 `submission_subtask_score`，借助 `scoreInvalidatedAt` 识别回滚期间被旧写入进程改动的详情）；远程评测机可另行分批更新（无论评测机新旧，后端都会依据逐点结果计算新提交的精确分数，现有评测机也会按保守证据策略处理普通请求；启用独立用例退役前请先更新评测机）。请将 `active_task_file`、`site_operation`、`submission_subtask_score`、`contest_score_backfill`、`contest_grade_generation`、`contest_grade_delta`、`contest_grade_release`、`submission_detail.scoreInvalidatedAt` 与 `contest_score_change.submitterId` 一并纳入数据库备份（恢复进行中的 `contest_grade_release` 时须同时恢复 `contest_rejudge_candidate_result` 中的私有候选映像）。旧版审核实现可能将新的紧凑发布摘要视为过期，请在当前后端上执行撤销发布。此项不需要额外修改配置。

## 注册审核数据迁移

从第一个带注册审核的版本升级时，升级器会把待审核和已拒绝的账号转换为独立的申请。它先在数据库副本上演练；如果其中有账号已有内容、权限、自定义资料，或用户名、邮箱冲突，就会停止并等待人工检查。见[注册审核](Registration-Approval.zh-CN.md#升级)。不要只替换前端来升级，也不要删除旧的审核表。

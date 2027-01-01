# 环境变量与维护脚本

简体中文 | [English](Environment.md) | [Wiki 首页](Home.md) | [配置总览](Configuration.zh-CN.md)

变量按读取它们的程序分组。旧前缀 `LIBREOJ_`、`HYHOJ_` 和 `OJ_` 仍在使用，不要改名。

在 shell 中设置变量不会影响正在运行的服务。要修改服务的环境变量，请添加 systemd drop-in，执行 `systemctl daemon-reload` 并重启服务（见[安装后运维](Operations-Configuration.zh-CN.md#systemd-服务)）。不要把密钥的值贴到问题报告或日志中。

## 服务

| 变量 | 含义 |
| --- | --- |
| `LIBREOJ_CONFIG_FILE` | 后端 YAML 文件的路径（必填）；安装后为 `<root>/config/backend.yaml` |
| `LIBREOJ_JUDGE_CONFIG_FILE` | 评测机 YAML 文件的路径（必填）；安装后为 `<root>/config/judge.yaml` |
| `LIBREOJ_JUDGE_LOG_LEVEL` | 评测机日志级别：`error`、`warn`、`info`（默认）或 `debug` |
| `LIBREOJ_SCHEMA_SYNC` | 后端启动时是否可以修改数据库结构。安装的服务只有在它恰好为 `1` 时才会这样做；`0` 在所有环境中都关闭。安装时用 `deploy/initialize-schema.mjs` 创建数据库，[升级器](Upgrade.zh-CN.md)执行经过检查的修改并把它设为 `0`。不要为了绕过升级器的检查而打开它 |
| `LIBREOJ_SCHEMA_CHECK` | 设为 `0` 时跳过后端[启动时对数据库的检查](Upgrade.zh-CN.md#启动时检查数据库)；否则，缺少其版本所需数据表或列的数据库会被拒绝。仅用于紧急情况 |
| `LIBREOJ_LOG_SQL` | 记录每条 SQL 查询。任何非空值都会开启，包括 `0` 或 `false`；删除该变量即可关闭 |
| `LIBREOJ_SLOW_QUERY_MS` | 记录耗时达到该毫秒数的 SQL 查询（不含参数）；默认 `1000`。每分钟最多记录 10 条；[指标](Operations-Configuration.zh-CN.md#指标)统计全部 |
| `NODE_ENV` | 安装的服务中为 `production`，此时后端只记录警告和错误 |
| `NODE_OPTIONS` | 安装的服务中为 `--max-old-space-size=512`，构建时为 `2300`：Node.js 堆内存大小（MiB），不是进程或其运行的程序的总内存 |
| `UV_THREADPOOL_SIZE` | 评测机线程池，至少为评测槽数的两倍加二；由评测配置设置。见[评测配置](Judge-Configuration.zh-CN.md) |
| `TMPDIR` | 后端为 `<root>/data/tmp`；`libreoj` 必须能写入 |
| `PATH` | 服务优先使用安装目录自带的 Node.js（`<root>/runtime/node/bin`），可能与 shell 中的不同 |
| `LLMOJ_CONTEST_REJUDGE_CANDIDATES` | 设为 `1` 时开启[待确认的比赛重测](Contest-Rules.zh-CN.md#待确认的比赛重测)（影子评测、成绩与名次变化预览、发布、放弃和撤回）；默认 `0` 仅保留原有的直接持久化比赛重测。多后端工作进程请保持设置一致 |
| `LLMOJ_CONTEST_CLARIFICATIONS` | 设为 `1` 时开启内置的[比赛提问与公告](Contest-Rules.zh-CN.md#提问与公告)；默认 `0` 在 `contest/detail` 中省略 `clarifications` 并以 `CLARIFICATIONS_DISABLED` 拒绝相关接口。多后端工作进程请保持设置一致 |
| `LIBREOJ_MIGRATION_CONFIG_FILE` | 让后端执行从旧版 LibreOJ 的一次性迁移，而不是提供网站服务；见[下文](#从旧版-libreoj-迁移) |

AI 目录变量（`HYHOJ_AI_STATE_DIR`、`HYHOJ_AI_GENERATED_DIR`、`HYHOJ_AI_SAMPLE_INPUTS_DIR`、`HYHOJ_AI_RUNNER_SOCKET`、`HYHOJ_ARCHIVE_WORK_DIRECTORY`、`HYHOJ_AI_PRIVATE_HOSTS`）、AI 追踪与价格变量（`LLMOJ_AI_TRACE_RETENTION`、`LLMOJ_AI_PRICE_TABLE`）、AI 引擎与工作区保留变量（`LLMOJ_AI_ENGINE`、`LLMOJ_AI_ARTIFACT_RETENTION`、`LLMOJ_AI_WORKSPACE_QUOTA`、`LLMOJ_AI_AGENT_MAX_TURNS`、`LLMOJ_AI_MAX_JOB_SECONDS`、`LLMOJ_AI_AGENT_MAX_TOOL_CALLS`、`LLMOJ_AI_PROVIDER_RETENTION`、`LLMOJ_AI_TASK_BUDGETS`、`LLMOJ_AI_AGENT_MAX_CONTEXT`、`LLMOJ_AI_AGENT_ENABLED`、`LLMOJ_AI_VERIFICATION_POLICY`、`LLMOJ_AI_URL_IMPORT_JUDGES`）、AI 测试数据发布与传输开关（`LLMOJ_AI_TESTDATA_MANIFEST`，默认 `1`；`LLMOJ_AI_CANDIDATE_PREVIEW`，默认 `0`；`LLMOJ_AI_RESULT_BUNDLE`，默认开启，设为 `0` 关闭；`LLMOJ_AI_REMOTE_PROMOTION`，默认开启，设为 `0` 关闭）以及单任务 AI 工作流开关（`LLMOJ_AI_DISPATCH_IDENTITY`、`LLMOJ_AI_PROJECT_PROMPTS`、`LLMOJ_AI_TUTORIAL_SCORING`、`LLMOJ_AI_COMPACT_CALIBRATION`、`LLMOJ_AI_CALIBRATION_SHORTLIST`、`LLMOJ_AI_BOUNDED_SOURCE_REVIEWS`、`LLMOJ_AI_SOURCE_REVIEW_BYTES`、`LLMOJ_AI_WHOLE_PROGRAM`、`LLMOJ_AI_BUILD_RECEIPTS`、`LLMOJ_AI_DEPENDENCY_RECEIPTS`、`LLMOJ_AI_VERIFICATION_RECEIPTS`、`LLMOJ_AI_SHARED_QUALIFICATION`、`LLMOJ_AI_DEVELOPMENT_CASES`、`LLMOJ_AI_DATASET_SEEDS`、`LLMOJ_AI_REQUIRE_VERIFIED_PROVENANCE`、`LLMOJ_AI_EXECUTION`）见 [AI 环境](AI-Environment.zh-CN.md)。

在 **网站管理** 中选择的注册模式保存在数据库中，而不是环境变量中；见[注册审核](Registration-Approval.zh-CN.md)。

## 安装器与配置脚本

以下变量由安装器和生成配置的脚本读取，它们不会修改已有的配置。

| 变量 | 含义 |
| --- | --- |
| `HYHOJ_ROOT` | 配置脚本和备份使用的安装目录，默认 `/opt/LLMOJ`。设置它不会移动安装 |
| `NODE_BINARY` | 脚本使用的 Node.js，默认 `<root>/runtime/node/bin/node` |
| `HYHOJ_PORT` | 站点端口，默认 `80` |
| `HYHOJ_PUBLIC_ORIGIN` | 站点的公开地址；安装器会传入你选择的地址 |
| `OJ_LISTEN_ADDRESS` | `0.0.0.0`（默认）或 `127.0.0.1` |
| `OJ_INSTALL_ROLE` | `all`（默认）或 `web`。不能用它把已有安装切换为另一种模式 |
| `OJ_SITE_NAME` | 新生成的 `backend.yaml` 和前端构建使用的站点名称，默认 `LLMOJ` |
| `OJ_JUDGE_REMOTE` | 设为 `1` 时配置远程评测机，默认 `0` |
| `OJ_JUDGE_SERVER` | 远程评测机连接的站点地址（必填） |
| `OJ_JUDGE_KEY_FILE` | 远程评测机密钥文件的绝对路径，所有者为 root、权限为 `0600`（必填） |
| `OJ_JUDGE_SLOTS` | 新生成的 `judge.yaml` 使用的评测槽数量。不设置时使用自动值（见[安装](Installation.zh-CN.md#如何选择评测槽数量)）；这里不接受 `0`。`HYHOJ_JUDGE_SLOTS` 是旧名称，仅在没有设置 `OJ_JUDGE_SLOTS` 时读取 |
| `LLMOJ_INSTALL_LANG` | 安装器提示的语言：`zh-CN` 为中文，其他值为英文。由 `install.sh` 和 `install.zh-CN.sh` 设置 |
| `LLMOJ_LANG` | 升级和扩缩容脚本提示的语言：`zh-CN` 为中文，其他值为英文。`.zh-CN.sh` 入口脚本设为 `zh-CN`，其他入口设为 `en` |
| `OJ_SOURCE_REPOSITORY`、`OJ_SOURCE_COMMIT` | 下载脚本安装的仓库和提交，仅作记录 |
| `LIBREOJ_ROOT` | 未给出 `--root` 时 `bootstrap-admin.mjs` 使用的安装目录，默认 `/opt/LLMOJ` |
| `INVOCATION_ID`、`JOURNAL_STREAM` | 由 systemd 设置。管理员脚本用它们避免把密码写进服务日志；不要自行设置 |

## 构建与沙箱镜像

| 变量 | 含义 |
| --- | --- |
| `HYHOJ_PUBLIC_DIR`、`HYHOJ_QUOTE_FILE`、`PNPM_BINARY` | 前端构建设置，见[前端配置](Frontend-Configuration.zh-CN.md) |
| `CMAKE_BUILD_PARALLEL_LEVEL` | 原生代码构建的并行数；安装器使用 `2` |
| `npm_config_nodedir` | 原生代码构建所用的 Node.js 头文件；安装器使用 `<root>/runtime/node` |
| `pnpm_config_verify_deps_before_run` | 安装器设为 `false` |
| `RUNTIME_DIRECTORY` | 沙箱镜像构建保存文件的目录，默认 `<仓库>/runtime` |
| `OUTPUT_DIRECTORY` | 沙箱镜像压缩包的输出目录，默认 `<runtime>/sandbox-archives` |
| `LIBREOJ_X32_SUPPORTED` | `1`（默认）或 `0`。安装器使用 `0` 跳过在本机对沙箱镜像进行的 x32 测试，其他测试照常运行 |
| `ARCHIVE`、`CHECKSUM`、`DESTINATION_PARENT` | 安装沙箱镜像压缩包时使用的路径，通常由 `deploy/sandbox/build.sh` 设置 |
| `BUILDX_BUILDER` | Docker Buildx 的 builder，见 [Docker 源](Docker-Sources.zh-CN.md#独立评测服务器) |
| `CLOUDFLARE_WORKER_NAME`、`CLOUDFLARE_ACCOUNT_ID` | 用于可选的 Cloudflare bootstrap 构建，安装器不使用 |
| `ALIYUN_ACCESS_KEY_ID`、`ALIYUN_ACCESS_KEY_SECRET`、`ALIYUN_OSS_BUCKET`、`ALIYUN_OSS_ENDPOINT` | 用于可选的阿里云 OSS bootstrap 构建，会上传到外部存储，安装器不使用 |

安装器会自己设置 `NODE_OPTIONS`、`CMAKE_BUILD_PARALLEL_LEVEL`、`npm_config_nodedir` 和 `pnpm_config_verify_deps_before_run`，事先设置它们没有作用。沙箱镜像 ID（`ROOTFS_ID`）由镜像配方计算得出，不能自行指定。

只在测试中使用的变量见[开发说明](../README-DEVELOPMENT.zh-CN.md#数据库测试)。

## 从旧版 LibreOJ 迁移

`LIBREOJ_MIGRATION_CONFIG_FILE` 指向一个包含旧站点设置的 YAML 文件：`database.host`（文本）、`database.port`（数字）、`database.username`、`database.password` 和 `database.database`（文本），以及 `uploads`（旧附件目录）。它们都没有默认值。设置该变量后，后端不提供网站服务，而是把旧站点复制到新站点中，完成后退出。它不是升级 LLMOJ 本身的方式：升级请使用[升级器](Upgrade.zh-CN.md)。

迁移是一次性的复制，中断后不能继续。请按以下步骤进行：

1. **备份**旧数据库及其 `uploads` 目录，并停止旧站点，或者对两者的副本进行迁移。迁移只读取它们，但会逐页读取每张表，期间发生变化的行可能被跳过或复制两次。
2. **准备一个空的目标。** 只要数据库中有任何用户，迁移就会拒绝；而新安装会创建 `admin` 账号。请使用一个单独的、有 LLMOJ 的表但没有任何账号的数据库：例如用 `node deploy/initialize-schema.mjs --root <已构建的源码目录> --config <指向该数据库的后端配置>` 创建它，并且不要创建管理员（旧站点的管理员会一起迁移过来）。
3. **给它单独的 Redis 数据库。** 迁移开始和结束时都会清空（`FLUSHDB`）后端配置中的 Redis 数据库：请使用没有任何运行中站点在用的数据库（另一个数据库编号，或单独的 Redis）。
4. 构建后在 `apps/backend` 中**运行**：`LIBREOJ_CONFIG_FILE=<后端配置> LIBREOJ_MIGRATION_CONFIG_FILE=<迁移配置> node dist/main.js`。它会复制用户、题目（测试数据和附件从 `uploads` 复制到配置的对象存储）、提交（含答案文件）和讨论，逐表记录进度，完成后退出。
5. **中途停止时**（出错、连接断开或被中断），目标已经不再为空，迁移无法继续：删除并重新创建目标数据库，换用一个空的存储桶（已复制的文件会留在原来的桶中），排除原因后从第 2 步重新开始。
6. **完成后**删除该变量，在新数据库上正常启动站点，检查无误后进行[备份](Operations-Configuration.zh-CN.md#备份)。用户用旧的用户名和密码登录；首次登录时完成账号的迁移，旧用户名不再符合要求时会要求选择新的用户名。在确认无误之前，请保留旧数据库和 `uploads`。

## 维护脚本

| 脚本 | 参数与作用 |
| --- | --- |
| `upgrade.sh`、`upgrade.zh-CN.sh` | 升级站点：`--prefix`、`--plan`、`--ref`、`--source`、`--source-sha256`、`--apply --drained`、`--rollback BACKUP --drained`。`upgrade.sh` 输出英文，`upgrade.zh-CN.sh` 输出中文。见[升级](Upgrade.zh-CN.md) |
| `deploy/resize-judge.sh`、`deploy/resize-judge.zh-CN.sh` | 修改评测槽数量：`--prefix`（默认 `/opt/LLMOJ`）、`--slots`、`--plan`、`--apply --drained`、`--rollback BACKUP --drained`、`--mode auto\|all\|remote`。`resize-judge.sh` 输出英文，`resize-judge.zh-CN.sh` 输出中文。见[评测配置](Judge-Configuration.zh-CN.md) |
| `deploy/judge_capacity.py` | 显示服务器能运行多少个评测槽，不做任何修改：`--remote`、`--json`、`--slots N` |
| `deploy/rebuild-statistics.sh` | 比较提交数和通过数与实际提交，加 `--apply` 时修正；`--prefix`。见[安装后运维](Operations-Configuration.zh-CN.md#提交数与通过数) |
| `deploy/sandbox/self-test.sh` | 用已安装的评测机评测几份固定程序以检查沙箱：`--prefix`、`--only cpp,java,…`。评测机有变化时升级器会运行它 |
| `deploy/sandbox/verify-installed.mjs` | 对安装（`--root`，默认 `/opt/LLMOJ`）运行真实的沙箱检查 |
| `deploy/backup.sh` | 备份站点（`--prefix`、`--encrypt-to KEY.asc`、`--copy-to 目标`、`--keep N`），保持原本已停止、被屏蔽或备份期间停止的服务不自动拉起；见[安装后运维](Operations-Configuration.zh-CN.md#备份) |
| `deploy/verify-backup.sh`、`deploy/verify-backup.zh-CN.sh` | 检查 `.tar.gz` 或 `.tar.gz.gpg` 备份能否恢复，不影响网站：`BACKUP`、`--prefix`、`--work-dir`（默认 `/var/tmp`）、`--keep`、`--no-contents`、`--strict`、`--json`（默认在 `complete` 或 `partial` 时退出码为 `0`，加 `--strict` 时仅 `complete` 为 `0`；`failed` 或 `--strict` 下的 `partial` 为 `1`；无法执行为 `2`；被中断为 `130`）。见[安装后运维](Operations-Configuration.zh-CN.md#检查备份) |
| `deploy/doctor.sh`、`deploy/doctor.zh-CN.sh` | 只读检查安装的健康状况：`--prefix`、`--json`。见[安装后运维](Operations-Configuration.zh-CN.md#运行-doctor) |
| `deploy/active-revision.mjs` | 核验并输出网站服务器（`all` 或 `web`）当前实际生效的已部署版本：`--prefix DIRECTORY`、`--json`（`status` 为 `"verified"` 时退出码 `0`，`"unknown"` 时 `1`，参数有误时 `2`）。见[升级](Upgrade.zh-CN.md#发布清单)和[远程评测机](Remote-Judge.zh-CN.md) |
| `deploy/judge-inventory.sh` | 只读数据库清查题目计分配置、旧式/缺失的数据版本绑定、自定义校验器 `JudgementFailed` 结果及 Hack 目标：`--prefix DIR`、`--json`（`deploy/judge-inventory.mjs` 还接受 `--root DIR` 和 `--config FILE`；无问题时退出码 `0`，发现问题时 `1`，无法执行时 `2`）。见[运维手册](Runbook.zh-CN.md#评测) |
| `deploy/check-judging-data.mjs` | 依赖已构建的后端核对 `problem_active_data` 指针与当前评测输入（需设置 `LIBREOJ_CONFIG_FILE`；按每页 128 个题目 ID 扫描，每题一个加锁事务；不启动应用、Redis 或对象存储）。默认只读；加 `--repair` 保留缺失版本并修复指针（修复后须再只读复查一次）。输出 JSON 中分别统计 `activeExpired`（当前测试数据缺失文件，需重新上传，退出码为 `1`）与 `historicalExpired`（已被保留策略清理的旧版本缺失文件，仅计数）。无问题退出 `0`，存在 `activeExpired`、未修复差异或无法读取退出 `1`，初始化失败退出 `2`。见[运维手册](Runbook.zh-CN.md#评测) |
| `deploy/ai-import-audit.mjs` | 只读清查缺少 `attachmentSelection.digest` 的 AI 导入任务及其当前 `AdditionalFile` 映射：`--config FILE`（无风险项退出码 `0`，存在待复核条目为 `1`，无法执行或参数无效时输出 `IMPORT_INVENTORY_UNAVAILABLE` 并以 `2` 退出）。见[运维手册](Runbook.zh-CN.md#ai) |
| `deploy/bootstrap-admin.mjs` | 创建第一个管理员：`--root`、`--config`、`--email`（默认 `admin@localhost.invalid`）、`--show-credentials`。它不能用来重置密码 |
| `deploy/bootstrap-services.mjs` | 由安装器使用：`--root` 和 `--phase storage\|judge\|verify-judge` 分别创建存储桶、注册本机评测机或检查其连接 |
| `deploy/initialize-mariadb.py` | 由安装器用于创建数据库（`--root`），见[安装](Installation.zh-CN.md#mariadb-初始化失败与安全重试) |
| `deploy/install-support.py` | 由安装器用于执行各个步骤；不用于升级 |
| `deploy/build-frontend-offline.mjs` | 构建并发布前端：`--build`、`--assets-only`，见[前端配置](Frontend-Configuration.zh-CN.md) |
| `deploy/docker-support.py` | 检查 Docker 下载源（`--source`、`--mirrors`），加 `--configure` 时把镜像源写入 Docker 配置，但不重启 Docker |
| `deploy/sandbox/build.sh` | 构建沙箱镜像：`plan`（默认）、`build` 或 `stage ARCHIVE` |
| `deploy/qualify.sh`、`deploy/qualify.mjs` | 在隔离的委派 systemd 单元中对 `all` 安装的真实评测机和沙箱运行 78 个原生判题语料用例（74 个跨架构通用加 4 个 x86 32 位专用），不写入正式题库或对象存储：`--prefix DIRECTORY`（默认 `/opt/LLMOJ`）、`--json`（`qualify.mjs` 还支持 `--ci`；全部通过退出码 `0`，结果不符或版本/运行环境未验证退出码 `1`，参数错误 `2`）。见[安装](Installation.zh-CN.md#安装之后) |
| `deploy/rehearse-site.mjs` | 在可丢弃的本机回环 `hyhoj_test_*` 测试栈（`HYHOJ_TEST_CONFIG`、`HYHOJ_TEST_STATE`、`HYHOJ_TEST_BASE`）上执行恢复前后的冒烟校验：`--before FILE`、`--after FILE`、`--remote`。切勿对生产站点运行 |
| `deploy/export-wiki.py` | 导出 Wiki：`--repository OWNER/REPO --output DIR`，或与本地 Wiki 检出比对（`--compare DIR`）；见[发布](Publishing.zh-CN.md) |
| `deploy/prepare-github.py` | 用 Git 跟踪的文件生成源码压缩包（`--archive PATH`）；不会覆盖已有的压缩包 |

来源：[configure-local.py](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/configure-local.py)、[configure-judge.py](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/configure-judge.py)、[install.sh](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/install.sh)、[main.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/main.ts)、[migration-config.schema.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/backend/src/migration/migration-config.schema.ts)、[评测机 config.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/config.ts)。

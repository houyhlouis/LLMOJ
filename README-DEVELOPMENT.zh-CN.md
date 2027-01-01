# 开发说明

[English](README-DEVELOPMENT.md) | 简体中文

LLMOJ 基于 [LibreOJ](https://github.com/libreoj/libreoj)，采用 MIT 许可证；请保留所有组件的声明。功能介绍和安装方法见 [README](README.md) 和 [Wiki](wiki/Home.md)。

## 工具链

- Node.js 24.21（`.node-version`；安装时严格使用 24.21.0），以及 pnpm 11.13.1（`package.json` 的 `packageManager`）。其他固定的版本、尚未升级的部分以及如何检查依赖的安全通告，见[依赖与工具链](wiki/Dependencies.zh-CN.md)。
- 评测机的原生代码需要：amd64 或 arm64 上的 Linux、CMake、C++ 编译器和 libfmt。C 与 C++ 提交按评测机的架构编译（`apps/judge/src/architecture.ts`）；arm64 没有 32 位工具链。
- 在沙箱中实际运行程序还需要：命名空间和 cgroup v2。

## 构建

```bash
pnpm install --frozen-lockfile
pnpm build:artifacts            # 共用的协议和 bootstrap 包
pnpm --filter simple-sandbox build
pnpm build:native               # 沙箱和评测机的原生扩展
pnpm build
pnpm check-types
```

源码包中已包含 testlib。只有在缺少 `apps/judge/vendor/testlib/testlib.h` 时才需要运行 `git submodule update --init --recursive`。

`pnpm check` 执行与 CI 第一步相同的内容：构建、类型检查、lint 和格式检查。

### 前端的 API 客户端

`packages/frontend/src/api-generated` 由后端的控制器和 DTO 生成，内容过时时 `packages/frontend/test/api-contract.test.cjs` 会失败。修改控制器或 DTO 后，先构建后端再重新生成客户端，不需要运行服务器：

```bash
pnpm --filter @libreoj/backend build
node packages/frontend/scripts/generate-api.js --from-backend-build
```

## 目录与配置

| 目录 | 内容 |
| --- | --- |
| `apps/backend` | NestJS 后端 |
| `apps/judge` | 评测机 |
| `packages/frontend` | React 前端 |
| `packages/judge-protocol` | 后端与评测机共用的消息定义 |
| `packages/simple-sandbox` | 原生沙箱 |
| `deploy` | 安装器、升级器和维护脚本及其测试 |
| `wiki` | 文档，发布到 GitHub Wiki（见[发布](wiki/Publishing.zh-CN.md)） |

`config/*.example` 是模板。真实配置、密码、数据、依赖、沙箱镜像和构建结果都不会进入仓库，由安装器生成。服务保留 `libreoj-*` 名称，`HYHOJ_*` 变量也为兼容而保留原名。站点显示名称来自 `--site-name`（`OJ_SITE_NAME`）。

评测沙箱镜像用 Docker 构建，提交的程序在原生 `simple-sandbox` 中运行。中英文安装器共用同一份代码，只有提示语言不同；有测试检查两个下载脚本除此之外完全相同。见 [Docker 源](wiki/Docker-Sources.zh-CN.md)。

## Redis 锁

`LockService`（`apps/backend/src/redis/lock.service.ts`）和 `LockLease`（`apps/backend/src/redis/lock-lease.ts`）把互斥锁和读写锁统一为带所有权的租约：

- **租约窗口：** 每次加锁的租期为 5 秒，每 2.5 秒续约一次；后端只在过期前 100 毫秒为止视其有效，时间从上一次成功的加锁或续约请求发出时起算。锁命令使用独立的 Redis 连接，命令超时为 2.5 秒，且不启用离线队列或重发。
- **失锁与写入防护：** 续约失败、被拒绝、锁连接断开、租约有效窗口到期或后端关闭时，即视为失锁：续约停止，租约的 `AbortSignal` 触发，操作以 `LockLeaseLostError`（HTTP 500 `LOCK_LEASE_LOST`）结束。仍在继续执行的回调无法写入：
  - `LockLeaseSubscriber`（`apps/backend/src/redis/lock-lease.subscriber.ts`）在查询前检查本地截止时间（仍允许 `ROLLBACK` 和 TypeORM 保存点回滚），并在事务提交以及自动提交的非 `SELECT` 语句前向 Redis 核验锁所有权；
  - 通过 `writeWithLockLeases`（`apps/backend/src/redis/lease-redis-command.ts`，`RedisService.cacheDelete` 也使用它）执行的 Redis 写入会在同一段 Lua 脚本中原子核验外层所有租约；
  - `FileService` 中受锁保护的对象存储写入会在发往 MinIO 前重新核验 Redis 所有权和本地截止时间。
  回调会收到租约对象（`lease.signal`、`lease.assertHeld()`）；嵌套锁会继承外层的所有租约。
- **编写新代码的规则：** 受锁保护的修改应把 SQL 和提交放在同一个事务中（否则等待行锁的自动提交语句可能在失锁后才完成）；持锁期间的 Redis 和对象存储写入应通过上述带检查的辅助函数（`writeWithLockLeases`、`RedisService.cacheDelete`、`FileService`）；失锁后重试前请重新读取状态，因为在租约仍有效时已发出的步骤可能已经完成。
- **读写锁：** `apps/backend/src/redis/scripts/read-write-lock.lua`（键名为 `rwlock-v2:<name>:write-intent`、`rwlock-v2:<name>:write-lock`、`rwlock-v2:<name>:readers`）在 Redis 有序集合中为每个读者分配独立令牌，分值为其过期时间。租约过期的读者不能释放或续约其他读者的租约，异常终止的读者在租期到期后不再计入，等待中的写者仍优先于新读者。

## 在本机运行

`deploy/dev/stack.mjs` 为后端和前端开发服务器启动一套一次性的 MariaDB、Redis 和 MinIO，可选地添加示例数据，用完后再全部删除，不需要 root：见[本地开发](wiki/Development.zh-CN.md)。如需挂载一次性评测机（需要 `sudo`、专用无登录账号和沙箱镜像），请使用 `deploy/dev/stack.mjs backend` 与 `deploy/dev/judge.mjs`。[使用 API](wiki/API.zh-CN.md) 介绍 HTTP API 的约定，[容量](wiki/Capacity.zh-CN.md#重复这项测量)介绍 `deploy/benchmark` 中的性能测试工具（含 `deploy/benchmark/ai/` 与 `deploy/benchmark/judge-load.mjs`）。

## 测试

```bash
pnpm test
```

通过 [deploy/test/run-tests.mjs](deploy/test/run-tests.mjs) 运行六个默认的可移植测试组——`ai`、`judge`、`backend`、`frontend`、`deploy` 和 `wiki`——最后输出汇总。指定分组可以只运行这些分组，例如 `pnpm test backend frontend`；传入 `native`（`node deploy/test/run-tests.mjs --ci native`）则运行[评测机与沙箱](#评测机与沙箱)中说明的七组显式原生测试计划。请先构建（`pnpm build`）：数据库结构和 API 契约测试读取构建好的后端。CI（[.github/workflows/ci.yml](.github/workflows/ci.yml)）在 **Code** 任务中用 `--ci` 运行六个可移植分组，在 **Native** 任务中于 `amd64` 和 `arm64` 上运行 `native` 计划。

在任何测试开始之前，运行器会检查仓库中的每个测试文件恰好属于一个分组，或属于一条写明原因的排除规则（[deploy/test/suite-inventory.mjs](deploy/test/suite-inventory.mjs)）：新增的测试文件没有登记或被登记两次时，运行会停止。新测试请登记在 `deploy/test/run-tests.mjs` 中（MariaDB 测试还需要在 `deploy/test/setup-community-ci.mjs` 中加入其数据库）。部署测试也在那里分类并写明原因：可移植的以普通用户运行，需要 root 的通过 `sudo` 运行（CI 中也是），需要真实安装环境或单独准备的夹具的主机验收测试不在 CI 中运行。

本地运行允许在 `NODE_OPTIONS` 中传入测试筛选参数（`--test-name-pattern`、`--test-skip-pattern`、`--test-only`），即使筛选到零个用例也可以通过。使用 `--ci` 时，运行器会：
- 在检查外部服务之前的预检阶段拒绝 `NODE_OPTIONS` 中继承的 `--test-name-pattern`、`--test-skip-pattern` 和 `--test-only`（含下划线写法），并为所请求的每个分组写出不完整的零执行报告；
- 在缺少任何 CI 承诺提供的夹具（数据库变量、`redis-server`、仅监听套接字的 MariaDB 夹具 `LLMOJ_REGISTRATION_TEST_DATABASE` 和 `LIBREOJ_ADMIN_TEST_SOCKET`、可执行的 `LLMOJ_MINIO_BINARY`，或运行 `deploy` 与 `native` 所需的 root/`sudo`）时，在测试开始前停止运行；
- 在五组承诺的服务测试（`registration-review.mariadb.test.cjs`、`registration-settings.mariadb.test.cjs`、`file-sealing.minio.test.cjs`、`bootstrap-admin.test.mjs` 和 `verify-backup.test.py`）中只要有用例或 Python 子测试（`subTest`）被跳过，或执行数为 0，就使运行失败，而不再跳过；
- 在每个分组的全部测试结束后独立要求该组至少执行了一个用例（`executed > 0`），由运行器和 CI 的收尾检查共同把关。

### 运行记录与进程监管

`deploy/test/run-tests.mjs` 和 [deploy/test/suite-report.mjs](deploy/test/suite-report.mjs) 在每个测试套件结束后，以原子替换方式在 `deploy/verification/test-runs/`（或 `LLMOJ_TEST_REPORT_DIR`）下为每个分组写出一个 JSON 文件（`<group>.json`）。文件记录 `group`、`job`（`GITHUB_JOB` 或 `local`）、`node` 版本、`platform`、`arch`、`sha`（`GITHUB_SHA`、本地 `HEAD`，无 Git 元数据时为 `unknown`）、工作目录 `cwd`、运行器的 `command`、`plannedSuites`、完整性标记 `complete`、分组级用例汇总 `counts`（`executed`、`passed`、`failed`、`skipped`）与可选的 Python 子测试汇总 `subtests`、可选的 `error`，以及每个套件的 `file`、`format`、实际测量的 `command` 参数列表、`durationMs`、进程退出状态 `exitStatus`、`outcome`（`passed`、`failed` 或 `excluded`）、用例计数、`countsComplete`、可选的 `subtests`、`error`，还有 `skips` 中每一条带名称的跳过原因（Python 子测试跳过带 `scope: "subtest"`）。

- 即使进程以退出码 `0` 结束，只要记录到的结果中有失败的用例或子测试，或者计数不完整，该套件在记录中仍为 `outcome: "failed"` 并使本次运行失败。反过来，失败用例已被完整计入的套件仍具有 `countsComplete: true`；当所有计划套件都返回完整计数且没有预检或运行器错误时，分组报告的 `complete` 为 `true`。
- 按规则排除的套件（例如 `--ci` 下的 `host-acceptance`）记录 `outcome: "excluded"`、`command: null` 及其书面原因。
- 执行前的预检或环境准备失败会生成不完整的零用例报告（`complete: false`）。在 CI 中，上传前始终运行的系统 Python 步骤（`always()`）会补齐仍缺失的分组文件——即使检出代码或安装 Node 之前就已失败——填入零计数、`complete: false`、`command: null` 以及指明受阻步骤和结果的 `blockedBy`（`{ step, outcome }`），同时原样保留此前已写出的分组报告。
- GitHub Actions 上传 `test-evidence-code`（Code 任务的六个分组 `.json` 文件）、`test-evidence-native-amd64`（其 `native.json`）和 `test-evidence-native-arm64`（其 `native.json`），上传组件固定为 `actions/upload-artifact` v4.6.2。

终端日志保留各测试套件原本配置的报告器，机器可读的用例结果通过独立通道采集：

- **Node（`node:test`）：** 在入口前预加载 [deploy/test/node-test-preload.cjs](deploy/test/node-test-preload.cjs)（`node-test-report.mjs` 和 `node-test-worker.mjs` 保留以兼容此前记录的命令），向绝对路径的私有侧车文件（`LLMOJ_NODE_TEST_EVENTS`）同步追加带类型的 JSONL 事件，采集范围限定在运行器启动的 Node 进程（或 `systemd-run` 中的 `SYSTEMD_EXEC_PID`）及其授权派生的隔离文件工作进程。`node --test` 的顶层文件占位项，以及测试内部嵌套调用的 `node:test` 或子进程，都不能充当必跑用例名称，也不会计入外层总数；被取消的用例计为失败。已完成的用例和带名称的跳过会在进程异常退出或中断时保留下来，并标记 `countsComplete: false`。该预加载脚本依赖固定的 Node.js 24.21.0 内部测试流和工作进程派生机制；更换 `.node-version` 时请重新核验 `deploy/test/suite-report.test.mjs` 中的归属与中断测试。
- **Python（`unittest`）：** [deploy/test/unittest-report.py](deploy/test/unittest-report.py) 把人工阅读的日志保留在标准错误，将外层测试方法、类级或模块级夹具的错误和跳过与 `subTest` 计数及每条子测试跳过原因分开上报，并忽略嵌套的 `TextTestRunner` 运行。
- **独立脚本：** 两个早期的后端脚本（`apps/backend/src/access/access-permissions.test.cjs` 和 `apps/backend/src/contest/contest-scoring.test.cjs`）必须同时输出 `… assertions passed.` 并以状态 `0` 退出才算通过（没有任何输出的脚本不构成有效结果，会失败）；`deploy/test/upgrade-migration.integration.mjs` 逐条上报其各个用例的结果（或 `SKIP: …`）。
- **Linux 进程监管：** [deploy/test/suite-process.mjs](deploy/test/suite-process.mjs) 和 [deploy/test/suite-process.py](deploy/test/suite-process.py) 在与被测命令相同的权限边界内使用系统 Python 标准库（设为子进程收养器 `PR_SET_CHILD_SUBREAPER`）监管进程树，在删除私有报告目录前终止整个进程组并回收脱离会话的子孙进程。单套件超时使该套件失败（`ETIMEDOUT`）。收到 `SIGINT` 或 `SIGTERM` 时，运行器在清理完当前套件后写出部分分组报告并停止调度后续套件。通过 `sudo` 或 `systemd-run` 提权启动的套件在 JSON 报告的 `command` 中一并保留实际的监管器调用命令。

### 可移植基准用例

后端与评测机的七个测试套件包含 22 个可移植的 `defect baseline` 回归用例，使用内存对象或临时目录，无需账号或外部服务（可用 `node --test --test-isolation=none --test-reporter=tap --test-name-pattern='defect baseline' …` 单独运行）。它们最初用于记录修复前的缺陷基线，现已全部改为断言修复后的正确行为，同时保留正常路径对照：

- `apps/backend/src/submission/submission-data-version.mariadb.test.cjs`（MariaDB 测试之外的 3 个可移植用例）：创建提交时查询数据版本失败会以可重试的 HTTP 503 `DATA_VERSION_UNAVAILABLE` 中止，绝不写入 `null` 版本绑定；显式绑定的版本记录缺失时以失败关闭（`System Error`）结束，而不再回退读取修改后的题目数据；有效版本对照用例仍下发提交时的原始绑定版本。
- `apps/backend/src/problem-type/judge-info-defaults.test.cjs`（3 个用例）与 `apps/judge/src/task/submission/testcaseResources.test.cjs`（4 个用例）：传统题校验拒绝显式总分 80 分的子任务或 100 分 `Sum` 子任务下显式 80 分的单测试点（`SUM_OF_POINTS_NOT_100`），计分器也会拒绝异常总分；50 分 `Sum` 子任务拿到 `0.1` 分（`0.2%`）时满足不取整的正分数子任务依赖条件（`score > 0`），正常执行依赖它的 50 分测试点（总分 `50.1`）；显式 100 分对照用例正常得到 `Accepted`/100；未产生提交的题目切换类型后会重置不兼容的旧评测设置，且 `expectedType` 不一致的过期表单保存会被 `PROBLEM_TYPE_MISMATCH` 拒绝。
- `apps/judge/src/checkers/score.test.cjs`（5 个用例及原有的 `testlib` 退出码对照）：`domjudge` 退出码 `42` 得 `100` 分（`Accepted`）、退出码 `43` 得 `0` 分（`WrongAnswer`）；`qduoj` 和 `hustoj` 退出码 `0` 得 `100` 分、退出码 `1` 得 `0` 分（`WrongAnswer`）；`testlib` 退出码 `1` 得 `0` 分并保留提示信息；非预期的校验器退出码仍判为 `JudgementFailed`。
- `apps/backend/src/hack/hack-reference.test.cjs`（3 个用例）：对练习或比赛提交发起 Hack 以及点击 **设为本题 STD** 均读取目标提交绑定的数据版本（文件读写设置与自定义校验器文件），独立的参考程序和输入校验器保持不变。
- `apps/backend/src/judge/judge-gateway-scope.test.cjs`（2 个用例）：同一台评测机上的并发 `JudgeGateway` 领取请求将容量检查、租约领取与活动任务登记串行化，不会突破进行中比赛保留线程或 AI 槽位上限。
- `apps/backend/src/archive/safe-zip.test.cjs`（2 个用例）：后端与前端编辑器的测试点自动配对均按确定性的码点顺序排序文件名，并在 `x.ans` 与 `x.out` 并存时无论文件枚举顺序如何都以 `AMBIGUOUS_ZIP_PAIR` 拒绝。

需要本机缺少的条件的测试会跳过相应用例，汇总会列出缺少什么：

- **MariaDB：** 下面的[数据库测试](#数据库测试)需要设置各自的变量，注册测试和 `bootstrap-admin.test.mjs` 的事务用例还需要一个私有的、仅监听套接字的 MariaDB（`deploy/test/with-service-fixture.py`）；
- **redis-server**，用于评测队列和 Redis 测试（包括 `apps/backend/src/redis/{read-write-lock,lock-caller-recovery,lock-pause,lock-lease.mariadb}.test.cjs`；`lock-lifecycle.test.cjs` 不需要它）；
- **root**，用于部署测试中创建账户、挂载文件系统或运行服务的用例。运行器在可以时使用免密码的 `sudo`（与 CI 相同；设置 `LLMOJ_TEST_NO_SUDO=1` 可让它完全不尝试），并用 `-B` 运行 Python，以免在源码树中出现属于 root 的缓存文件；
- **MinIO**（`LLMOJ_MINIO_BINARY`，或某个安装的 `runtime/minio`），用于上传封存测试和备份检查器的内容检查。CI 使用与安装器相同的固定、经校验和验证的 Go 1.26.8 与 MinIO 源码构建它（`deploy/minio-source.sh`、`deploy/test/build-minio.sh`），并按提交和构建配方缓存该可执行文件；
- **`TMPDIR` 中 2 GiB 空间**，用于 AI 测试的 ZIP 归档。临时目录较小时，运行器改用 `/var/tmp`；
- **Chrome 或 Chromium**（`LLMOJ_TEST_CHROME`，或 `PATH` 中的 `google-chrome` 或 `chromium`），用于检查站点移除旧 bootstrap service worker 的测试（`deploy/test/service-worker-retirement.test.mjs`）和比赛草稿浏览器测试（`packages/frontend/test/contest-drafts-browser.test.cjs`）。两者都以无界面方式、不带沙箱运行浏览器，只打开本地测试页面。

这些测试使用临时目录和模拟的服务：它们不能代替在真实 Ubuntu 服务器上试装或试升级。

### 数据库测试

名为 `*.mariadb.test.*` 的测试（以及少数其他测试）使用真实的 MariaDB。除非对应的变量指向一个包含 `services.database` 的私有 YAML 文件（注册测试为 JSON 文件），否则其中的数据库用例会被跳过（`submission/submission-data-version.mariadb.test.cjs` 在未设置该变量时仍会运行其可移植的内容寻址和基准用例）。被跳过的测试不能证明任何事情。

**只能让它们使用可以丢弃的数据库**：它们会创建和删除表，有些还要求数据库为空。绝不能使用生产数据库、数据或登录会话。共用同一个数据库的测试请依次运行。

| 变量 | 测试 |
| --- | --- |
| `HYHOJ_DISCUSSION_TEST_DB_CONFIG` | `discussion/discussion-{boundaries,visibility,solutions}.mariadb.test.cjs` |
| `HYHOJ_PROBLEM_TEST_DB_CONFIG` | `problem/problem-mutations.mariadb.test.cjs`, `study-list/study-list.mariadb.test.cjs` |
| `HYHOJ_SUBMISSION_TEST_DB_CONFIG` | `submission/submission-delete.mariadb.test.cjs` |
| `HYHOJ_COUNT_TEST_DB_CONFIG` | `group/group-discussion-counts.mariadb.test.cjs` |
| `HYHOJ_COMMUNITY_SCHEMA_TEST_DB_CONFIG` | `deploy/test/community-schema.mariadb.test.mjs` |
| `HYHOJ_AI_TEST_DB_CONFIG` | `ai/ai-*.mariadb.test.cjs`（见 [AI 测试说明](apps/backend/src/ai/README.md)） |
| `LLMOJ_TEAM_TEST_DB_CONFIG` | `team/team-workflows.mariadb.test.cjs`（空数据库） |
| `LLMOJ_TEAM_AUDIT_DB_CONFIG` | `team/team-permission-audit.mariadb.test.cjs`（空数据库） |
| `LLMOJ_FAKE_TEST_DB_CONFIG` | `submission/submission-fake.mariadb.test.cjs`、`deploy/fake-migration.test.cjs` |
| `LLMOJ_SELF_EVAL_TEST_DB_CONFIG` | `hack/hack-list.mariadb.test.cjs`、`self-eval/self-eval.mariadb.test.cjs` |
| `LLMOJ_TWO_FACTOR_TEST_DB_CONFIG` | `auth/two-factor/two-factor.mariadb.test.cjs` |
| `LLMOJ_JUDGE_QUEUE_TEST_DB_CONFIG` | `judge/judge-queue.test.cjs` |
| `LLMOJ_DATA_VERSION_TEST_DB_CONFIG` | `submission/submission-data-version.mariadb.test.cjs` |
| `LLMOJ_AI_BUDGET_TEST_DB_CONFIG` | `ai/ai-budget.mariadb.test.cjs`（空数据库；同时验证 `ai_job_event` 保留清理、128 批咨询锁上限和 `IDX_ai_usage_owner_job_created`） |
| `LLMOJ_AI_JOB_ACTION_TEST_DB_CONFIG` | `ai/ai-job-action.mariadb.test.cjs`（持久化 AI 任务操作预留；数据库 `llmoj_test_ai_job_action`，须为空） |
| `LLMOJ_AI_SCHEDULER_TEST_DB_CONFIG` | `ai/ai-scheduler.mariadb.test.cjs`、`deploy/benchmark/polled-reads.mjs --mariadb`（轻量 AI 队列扫描；数据库 `llmoj_test_ai_scheduler`，须为空） |
| `LLMOJ_AI_MANIFEST_TEST_DB_CONFIG` | `ai/ai-manifest.mariadb.test.cjs`（暂存 AI 测试数据清单与影子分数对比；数据库 `llmoj_test_ai_manifest`，须为空） |
| `LLMOJ_AI_WORKSPACE_TEST_DB_CONFIG` | `ai/ai-sql.mariadb.test.cjs`、`ai/ai-parallel.mariadb.test.cjs`（须为空数据库；两者不能在同一数据库上同时运行） |
| `LLMOJ_AI_LIFECYCLE_SCHEMA_TEST_DB_CONFIG` | `deploy/test/ai-lifecycle-schema.mariadb.test.mjs`（AI 与审核发布表结构的增量迁移；数据库 `llmoj_test_ai_lifecycle_schema`，须为空） |
| `LLMOJ_CONTEST_REJUDGE_TEST_DB_CONFIG` | `contest/contest-rejudge.mariadb.test.cjs`（持久化与待确认候选比赛重测；数据库 `llmoj_test_contest_rejudge`，须为空；还需要 `redis-server`） |
| `LLMOJ_CONTEST_CLARIFICATION_TEST_DB_CONFIG` | `contest/contest-clarification.mariadb.test.cjs`（比赛提问、双语解答与公告；数据库 `llmoj_test_contest_clarification`，须为空） |
| `LLMOJ_PROBLEM_ARCHIVE_PLAN_TEST_DB_CONFIG` | `problem/problem-archive-plan.mariadb.test.cjs`（测试数据 ZIP 检查与应用计划；数据库 `llmoj_test_problem_archive_plan`，须为空） |
| `LLMOJ_PROBLEM_ARCHIVE_UPLOAD_TEST_DB_CONFIG` | `problem/problem-archive-upload.mariadb.test.cjs`（断点续传归档上传状态机；数据库 `llmoj_test_problem_archive_upload`，须为空） |
| `LLMOJ_PROBLEM_PACKAGE_TEST_DB_CONFIG` | `problem/problem-package.mariadb.test.cjs`（可移植题目包导出、检查与草稿导入；数据库 `llmoj_test_problem_package`，须为空） |
| `LLMOJ_ACCESS_MATRIX_TEST_DB_CONFIG` | `access/permission-matrix.mariadb.test.cjs`（空数据库） |
| `LLMOJ_OPERATIONS_TEST_DB_CONFIG` | `metrics/operational-metrics.mariadb.test.cjs`、`contest/contest-score-revision.mariadb.test.cjs`、`ai/ai-execution.mariadb.test.cjs`（会删除其中所有数据表） |
| `LLMOJ_JUDGE_INFO_CACHE_TEST_DB_CONFIG` | `problem/problem-judge-info-cache.mariadb.test.cjs`（更改类型后的评测设置缓存；还需要 `redis-server`） |
| `LLMOJ_STATISTICS_CACHE_TEST_DB_CONFIG` | `submission/submission-statistics-cache.mariadb.test.cjs`（练习统计缓存与迟到的读取；还需要 `redis-server`） |
| `LLMOJ_CONTEST_VIRTUAL_TEST_DB_CONFIG` | `contest/contest-virtual-start.mariadb.test.cjs`（开始虚拟参赛与同时进行的提交和修改；数据库 `llmoj_test_contest_virtual`，须为空） |
| `LLMOJ_DIAGNOSTIC_BUNDLE_TEST_DB_CONFIG` | `site-management/diagnostic-bundle.mariadb.test.cjs`（诊断包中的已保存任务、队列和评测机状态；数据库 `llmoj_test_diagnostic_bundle`，须为空；还需要 `redis-server`） |
| `LLMOJ_LOCK_LEASE_TEST_DB_CONFIG` | `redis/lock-lease.mariadb.test.cjs`（持锁租约在行锁等待、暂停和 Redis 重启下的行为；数据库 `llmoj_test_lock_lease`，须为空，JSON 配置；还需要 `redis-server`） |
| `LLMOJ_NARROW_WRITES_TEST_DB_CONFIG` | `user/user-narrow-writes.mariadb.test.cjs`、`submission/submission-visibility.mariadb.test.cjs`（在修改资料、邮箱和公开状态的同时并发修改数据；使用各自的随机数据表） |
| `LLMOJ_SCHEMA_TEST_DB_CONFIG` | `deploy/test/initialize-schema.test.mjs` |
| `LLMOJ_REGISTRATION_TEST_DATABASE` | `auth/registration-review.mariadb.test.cjs`、`site-management/registration-settings.mariadb.test.cjs` |

`apps/backend/src/` 下的路径做了缩写。`LLMOJ_REGISTRATION_TEST_DATABASE` 指向一个包含 `socketPath`、`database`、`username` 和可选 `password` 的 JSON 文件；socket 必须符合 `/tmp/llmoj-registration-*/data/mariadb/mysql.sock` 或 `/var/tmp/llmoj-registration-*/mariadb/mysql.sock`，数据库名必须以 `llmoj_registration_test` 或 `test_registration_v2` 开头。

部分测试还可以把结果写入文件（`HYHOJ_DISCUSSION_TEST_EVIDENCE`、`HYHOJ_COUNT_TEST_RESULTS`、`HYHOJ_SUBMISSION_TEST_OUTPUT`、`HYHOJ_PROBLEM_TEST_REPORT`、`LLMOJ_TEAM_TEST_REPORT`、`HYHOJ_AI_TEST_RESULTS`，所在目录必须已存在），或与基准源文件比较（`HYHOJ_COUNT_TEST_SERVICE_BASELINE`、`HYHOJ_SUBMISSION_TEST_BASELINE`、`HYHOJ_PROBLEM_TEST_BASELINE`）。其他仅用于测试的变量：`LLMOJ_TEST_REPORT_DIR`（运行器输出各分组 `<group>.json` 报告的目录，默认 `deploy/verification/test-runs`）、`LLMOJ_REQUIRE_NATIVE`（设为 `1` 时，缺少已构建的 `builtin_checker`、可读的 Linux `/proc/self/fd`、`g++` 或 `libfmt` 会直接报错而不再跳过；运行 `native` 组时会自动设置）、`TEST_JUDGE_GATEWAY_SOURCE` 和 `TEST_JUDGE_GATEWAY_RESULTS`（评测网关测试）、`HYHOJ_TEST_CHECKER_BINARY`（原生 checker 测试：另一个已构建的 `builtin_checker` 程序）、`HYHOJ_TEST_EVIDENCE_DIR`（AI 浏览器测试截图）、`LIBREOJ_ADMIN_TEST_SOCKET` 和 `LIBREOJ_TEST_NODE`（管理员脚本测试）、`LLMOJ_MARIADB_BINARY`（Fake 迁移测试使用的 `mariadb` 客户端），以及 `ENTRY_FIXTURE`、`TEST_DOCKER_FAILURE` 和 `TEST_DOCKER_EXPORT`（安装器测试的夹具）。

在 CI 中，一个可丢弃的 MariaDB 服务运行在 3307 端口，`deploy/test/setup-community-ci.mjs` 为每组测试创建单独的数据库和受限账号，并把配置写在 `RUNNER_TEMP` 下。它拒绝在 CI 之外运行；在本地请自行创建可丢弃的数据库。

CI 的 **Code** 任务还会通过 `deploy/test/with-service-fixture.py` 运行 `backend frontend` 和 `deploy`：它为每组测试启动一个私有的、仅监听套接字的 MariaDB（`registration` 使用限定到单库的账号，`admin` 使用套接字 root），校验服务器身份和关闭网络监听的状态，并在结束后销毁它；同时配合由 `deploy/test/build-minio.sh` 构建的固定版本 MinIO 可执行文件（`run-tests.mjs` 会通过 `sudo` 把它传给 `verify-backup.test.py`）。在本地用普通测试账号、配置好可丢弃的 `*_TEST_DB_CONFIG` 变量运行相同步骤（需要 `gnupg`、`mariadb-client`、`mariadb-server`、`nginx`、`python3-cryptography`、`python3-yaml`、`redis-server`、`libreoj` 系统用户，以及运行 `deploy` 所需的免密码 `sudo`）：

```bash
pnpm --filter @libreoj/judge-protocol build
pnpm --filter @libreoj/backend build
source deploy/minio-source.sh
export LLMOJ_MINIO_BINARY="${TMPDIR:-/var/tmp}/llmoj-minio-$MINIO_COMMIT/minio"
bash deploy/test/build-minio.sh "$LLMOJ_MINIO_BINARY"

python3 -B deploy/test/with-service-fixture.py registration -- node deploy/test/run-tests.mjs --ci backend frontend
python3 -B deploy/test/with-service-fixture.py admin -- node deploy/test/run-tests.mjs --ci deploy
```

### 升级迁移与备份恢复演练

两项演练通过 `deploy/test/with-service-fixture.py` 启动的私有、仅监听套接字的 MariaDB 验证真实数据库升级：

1. **审计基线树升级演练（`--audited migration`）。** `deploy/test/upgrade-audited.mjs` 验证从审计基线提交（`efd20690c1b68b8207629aca13a087bb8b9b067f`，Git 树 `cb8d5281d72d8cbb27813f8eb1d23e42c124e440`：66 张历史表加 15 张新增表，共 27 条白名单 DDL 语句）到当前版本的升级。无需服务即可运行离线白名单核对，安装 `mariadb-server` 后可运行克隆库预演、相邻阶段迁移、未知列拒绝、自动提交 DDL 中断续跑、正式结果与版本绑定保留以及降级拒绝检查：

   ```bash
   node deploy/test/upgrade-audited.mjs --metadata-only
   python3 -B deploy/test/with-service-fixture.py --audited migration
   ```

2. **注册功能前 SQL 导出迁移演练（`--baseline DUMP migration`）。** `deploy/test/upgrade-migration.integration.mjs` 在真实数据库上测试历史注册数据迁移（仓库不跟踪注册功能前的 SQL 导出文件，因此需要手动运行）：

   ```bash
   BASELINE=/var/tmp/llmoj-registration-fixture/baseline.sql
   sha256sum "$BASELINE"
   python3 -B deploy/test/with-service-fixture.py --baseline "$BASELINE" migration
   ```

   包装脚本会创建一个符合 `llmoj-registration-*` 布局的全新私有、仅监听套接字的 MariaDB，设置 `UPGRADE_TEST_MARIADB_SOCKET`、`UPGRADE_TEST_ALLOW_DATABASE_CREATION=1` 和 `UPGRADE_TEST_BASELINE_SQL`，运行 `upgrade-migration.integration.mjs`（16 个用例，含文件大小归一化检查），并在结束后销毁该数据库实例。切换数据库或包含客户端命令的导出文件会被拒绝。它会创建并删除名为 `libreoj_upgrade_<16 位十六进制数>` 的数据库。直接运行 `upgrade-migration.integration.mjs` 而未设置这些变量时会输出 SKIP。

如需在可丢弃的本机回环 `hyhoj_test_*` 测试栈（`HYHOJ_TEST_CONFIG`、`HYHOJ_TEST_STATE`、`HYHOJ_TEST_BASE`、`HYHOJ_AI_FIXTURE_USER`）上执行**整站备份恢复冒烟演练**，先运行 `node apps/backend/src/ai/ai-integration.test.mjs`，用 `node deploy/rehearse-site.mjs [--remote] --before "$OUT/preserved.json"` 记录恢复前状态，从备份恢复该一次性数据库与对象存储后，再用 `node deploy/rehearse-site.mjs [--remote] --after "$OUT/preserved.json"` 校验登录、TOTP、团队文件 SHA-256、AI 配置可用性以及恢复后的提交评测。切勿对生产站点运行 `rehearse-site.mjs`。

### 评测机与沙箱

```bash
pnpm --filter @libreoj/judge test:native
node --test packages/simple-sandbox/test/cgroup-events.test.mjs
```

`test:native` 运行 `apps/judge/native/builtin_checkers/smoke-test.mjs`（包含 3 个内置校验器冒烟用例，以及 `tokens.test.mjs` 中的 18 个 `tokens`、`lines`、`floats` 比对用例，共 21 个 `node:test` 用例）。第二条命令先检查 `/proc/self/fd` 处的 Linux procfs 是否可读，再用 `g++` 和 `libfmt` 围绕沙箱的 cgroup 事件等待函数编译一个小的 C++ 程序，检查它在事件文件正常和格式错误时都会关闭描述符。在普通本地运行和 CI 的 **Code** 任务中，缺少编译好的 `builtin_checker` 可执行文件（对应 `apps/judge/src/checkers/builtin.test.cjs` 中两个 `required native:` 探针）、缺少可读的 `/proc/self/fd`、`g++` 或 `libfmt` 会记录写明原因的跳过；设置 `LLMOJ_REQUIRE_NATIVE=1` 后，缺少其中任何一项都会使对应的原生探针失败。`pnpm test` 的 `judge` 组会一并运行 `builtin.test.cjs`、`cgroup-events.test.mjs`，以及检查原生调用失败时沙箱清理的 `packages/simple-sandbox/test/sandbox-process.test.cjs`。

构建好 `simple-sandbox` 和原生扩展（`pnpm --filter simple-sandbox build && pnpm build:native`）后，在支持 systemd cgroup v2 委派、具备 root 或免密码 `sudo`（且未设置 `LLMOJ_TEST_NO_SUDO`）的 Linux 机器上，可以运行完整的原生测试计划、单独运行沙箱演示程序，或针对已安装站点执行评测机自检：

```bash
node deploy/test/run-tests.mjs --ci native
sudo systemd-run --wait --pipe --collect --property="Delegate=cpu memory pids" \
  --property=DelegateSubgroup=supervisor --property=OOMPolicy=continue \
  --working-directory="$PWD" "$(command -v node)" packages/simple-sandbox/demo/demo.js
sudo bash /opt/LLMOJ/deploy/sandbox/self-test.sh
sudo bash /opt/LLMOJ/deploy/qualify.sh --prefix /opt/LLMOJ
```

`deploy/qualify.sh`（`node deploy/qualify.mjs --prefix /opt/LLMOJ [--json] [--ci]`）在隔离的委派 systemd 单元（`libreoj-judge-qualification`）中运行 78 个判题语料用例（`deploy/qualification-corpus.mjs`、`apps/judge/qualify.mjs`：覆盖全部校验器协议、内置校验器、子任务计分方式、语言、题型与错误类型的 74 个通用预期，加 4 个 x86 32 位 `-m32` 用例），不向正式题库或对象存储写入数据。

`node deploy/test/run-tests.mjs --ci native` 会设置 `LLMOJ_REQUIRE_NATIVE=1`，按 [deploy/test/suite-inventory.mjs](deploy/test/suite-inventory.mjs) 中的七组显式原生计划依次运行：`packages/simple-sandbox/test/cgroup-events.test.mjs`、`packages/simple-sandbox/test/io-redirection.test.mjs`、`apps/judge/native/builtin_checkers/smoke-test.mjs`、`apps/judge/src/checkers/builtin.test.cjs`、`apps/judge/src/architecture.test.cjs`，以及以 root 在委派 cgroup 的 `systemd-run` 单元中运行的 `packages/simple-sandbox/demo/demo.js` 和 `apps/judge/test/launcher-server.root.cjs`。运行器按用例名称核对全部 43 个必跑用例均实际通过（其中包括 21 个内置校验器冒烟比对用例和 `builtin.test.cjs` 中的两个真实校验器包装探针）；在 **Native** 中只有 `builtin.test.cjs` 里的 `optional (prlimit): a check without descriptors rejects and cleans up` 允许在缺少 `prlimit` 时跳过。

在 CI 中，`native-inputs` 任务把 Git 以 NUL 分隔的 `git diff --name-status -z --find-renames` 变更列表（推送时比较前后提交，拉取请求时比较合并基点与 `HEAD`，重命名和复制会同时检查新旧两个路径）传给 [deploy/test/native-inputs.mjs](deploy/test/native-inputs.mjs)。只有全部修改都属于已识别的 Markdown 文档路径（`wiki/**.md`、根目录 `README*.md`、`THIRD_PARTY_NOTICES.md`、`deploy/*.md`、`deploy/sandbox/README.md` 和 `apps/backend/src/ai/README.md`）时，才会跳过 `Native (amd64)` 和 `Native (arm64)` 矩阵；未知路径、无法读取或为空的 diff、选择器报错以及手动触发（`workflow_dispatch`）都会同时运行两种架构。

### AI

默认的 AI 测试使用模拟的模型、数据库和沙箱，不需要凭据或沙箱镜像。夹具检查会用本机的 C++ 编译器编译几个小程序。真实的编译、资源限制和协议执行需要可丢弃的后端和评测机。见 [AI 测试说明](apps/backend/src/ai/README.md)和[测试数据验证](wiki/AI.zh-CN.md#测试数据验证与覆盖)。

### 通行密钥

[webauthn-conformance.test.cjs](apps/backend/src/auth/two-factor/webauthn-conformance.test.cjs) 用 W3C 测试向量、必须被拒绝的改动副本，以及一个软件验证器的流程（[webauthn-fixtures.cjs](apps/backend/src/auth/two-factor/webauthn-fixtures.cjs)）检查站点的 WebAuthn 验证器。如需评估其他实现（例如有人维护的库），为 [webauthn.ts](apps/backend/src/auth/two-factor/webauthn.ts) 中的 `WebAuthnVerifier` 接口编写适配器，并用同样的用例运行。只有在结果一致，或每处差异都已弄清时才替换验证器：库通常还会检查证明（attestation），而本站点不要求证明；库也可能接受嵌入其他站点框架中的流程，而本站点会拒绝。

### 在浏览器中检查

修改页面后，请在桌面和手机宽度、中英文两种语言下检查，包括空列表、长内容和宽表格的横向滚动。页面针对[受支持的浏览器](wiki/Dependencies.zh-CN.md#受支持的浏览器)构建。

每个控件还必须只用键盘就能操作（见[键盘与读屏软件](wiki/Accessibility.zh-CN.md)）：

- **可点击的元素：** Semantic UI 会把只有 `onClick` 的 `Menu.Item`、`Label` 或 `Icon` 渲染成 Tab 无法到达的元素。请在其上展开 `@/utils/keyboard` 中的 `actsAsButton`，并给图标加上 `aria-label`。
- **由 `Dropdown.Item` 子元素组成的下拉菜单**（而不是 `options`）需要 `keyboardMenu`，这样才能用方向键和 Enter 选择其中的选项。
- **给读屏软件的消息：** 用 `@/utils/announce` 中的 `announce()` 读出。通知（toast）已经会被读出。

`packages/frontend/test/keyboard-access.test.cjs` 会对既没有 `actsAsButton` 也没有 `keyboardMenu` 的可点击元素报错。`locale-parity.test.cjs` 会对只存在于一种语言的消息、或丢失了占位符的翻译报错。

## 源码包

```bash
python3 deploy/prepare-github.py --archive release/llmoj-source.tar.gz
```

它只根据 Git 跟踪的文件生成本地文件，不会提交、推送或发布。见[发布](wiki/Publishing.zh-CN.md)。

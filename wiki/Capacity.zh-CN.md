# 容量

简体中文 | [English](Capacity.md) | [Wiki 首页](Home.md) | [安装后运维](Operations-Configuration.zh-CN.md)

本页记录一个小型网站在实测负载下的表现，供估算服务器规模参考。你的结果取决于硬件、数据和访问者；要观察自己的网站，见[指标](Operations-Configuration.zh-CN.md#指标)。

## 测量内容

| | |
| --- | --- |
| 服务器 | Intel Core i7-11370H（4 核 8 线程），3.3 GiB 内存，SSD，Ubuntu 26.04。MariaDB 11.8、Redis 和 MinIO 在同一台服务器上；一个后端进程（`server.clusters: null`，与安装时相同）；一台评测机，2 个评测槽位，使用一个 CPU。 |
| 数据（合成） | 2,000 个用户；1,500 道题目（1,400 道公开），每道有两种语言的题面和两个标签；一年内的 300,000 个练习提交；30 场比赛，每场 6 道题（已结束的约 1,000 个提交，进行中的一场 2,551 个）；3,000 个讨论，每个 5 条回复；300 个 50 道题的题单和一个 1,000 道题的题单。数据共约 300 MB。 |
| 访问者 | 页面访问以固定速率到来。每次访问发送该页面在浏览器中发送的 API 请求（用 Chromium 录制），题目、提交、用户和讨论各不相同。75% 已登录。比例：进行中的比赛 20%，其排名 10%，题目 20%，提交列表 12%，单个提交 8%，题库 8%，首页 6%，其余为其他比赛、讨论、用户和题单。 |
| 评测 | 全程每 2 秒一个 C++ 提交，真实评测 |
| 速率 | 每秒 20 次页面访问，持续 2 分钟，约相当于 300 名学生参加比赛、每人每 15 秒刷新一次；然后每秒 40 次持续 90 秒，每秒 80 次持续 60 秒 |
| 版本 | 测量的版本是 `5a1d5cf`（2026-10-18）；下文的“本版本之前”是它的上一个提交 `3f1c52d`。 |
| 负载 | 这次测量所用的脚本没有保留下来。现在的[性能测试工具](https://github.com/houyhlouis/LLMOJ/tree/main/deploy/benchmark)可以重新生成相同的数据和页面比例，见[重复这项测量](#重复这项测量)。 |

请求直接发送到后端，不经过 Nginx 和 TLS。所有模拟访问者共用一个地址，因此关闭了限流。

## 结果

| 每秒页面访问 | 每秒请求 | 页面访问 p50 / p95 | 请求 p95 | 等待评测 p95 | 后端 CPU 平均 / 峰值 | MariaDB CPU |
| --- | --- | --- | --- | --- | --- | --- |
| 20 | 29 | 12 / 35 毫秒 | 20 毫秒 | 16 毫秒 | 28% / 63% | 11% |
| 40 | 59 | 11 / 30 毫秒 | 16 毫秒 | 14 毫秒 | 40% / 57% | 19% |
| 80 | 116 | 12 / 37 毫秒 | 22 毫秒 | 19 毫秒 | 71% / 95% | 34% |

没有请求失败。后端约使用 450 MB 内存，MariaDB 约 200 MB。100% CPU 即一个核。

最慢的页面是 1,000 道题的题单（约 100 毫秒）。所提出的“页面读取 p95 低于 300 毫秒”的目标在三种速率下都远远达到。在每秒约 120 个请求时，后端进程用掉一个核的大部分，这台服务器的单个进程会在这附近达到上限。运行多个后端进程（`server.clusters`）不在本次测量范围内。

### 本版本之前

同样的负载作用于上一版本：每秒 20 次页面访问时，页面中位数耗时 6.2 秒、p95 15.5 秒，提交最多等待评测 90 秒。后端进程已饱和（计入垃圾回收为 152% CPU），每秒 40 次时落后数分钟。比赛页面每次访问都从比赛的全部提交计算排名，题库对每道题分别读取标签，题单对每道题分别读取（1,000 道题 2,118 次查询）。现在：

| 页面 | 查询次数 之前 → 现在 | 耗时 之前 → 现在（逐个请求） |
| --- | --- | --- |
| 进行中的比赛、排名 | 13–14 → 12–13，排名在提交变化之前一直复用 | 75–115 毫秒 → 9–20 毫秒 |
| 题库（50 道题） | 103–109 → 5–11 | 31–49 毫秒 → 11–19 毫秒 |
| 1,000 道题的题单 | 2,118 → 120 | 1,242 毫秒 → 108 毫秒 |
| 讨论 | 24–50 → 13–18 | 10–19 毫秒 → 7–12 毫秒 |

打开的比赛页面在打开时只请求一次比赛详情（之前是两次），并在浏览器标签页隐藏期间停止刷新。

## 缓存的结果

一些结果会在请求之间保留：

| 内容 | 最长保留 | 何时重新计算 |
| --- | --- | --- |
| 题目发给评测机的评测设置（包括从数据中找到的测试点），存于 Redis | 5 分钟 | 设置、测试数据或类型改变时 |
| 题目的练习统计（分数分布，以及最快、最省内存、最短代码/最小答案、最早的练习通过提交；`rank-v3` 下同一用户并列取最小 `submissionId`，跨用户并列按最小 `userId` 取前 100 名），存于 Redis | 60 秒 | 提交的结果改变时：评测、重测、Fake、Hacked 或删除 |
| 比赛的成绩，存于每个后端进程（按比赛和授权受众分别缓存：正式榜单与合并虚拟参赛榜单；`contest/detail` 对无权查看隐藏榜单的访客完全跳过计分与计分版本读取，对仅可查看个人进度的参赛者只查询并计算其本人的提交）。正式榜单最多缓存 50 条 / 16 MiB，虚拟时间线最多缓存 8 条（每条 8 个计分前缀）/ 32 MiB | 60 秒 | 比赛的任一提交（或已发布的比赛重测修订）改变时；最多 256 条带所有者的变更（`contest_score_change.submitterId`）仅重算受影响用户后再重排 |

每次改变都会推进缓存结果的代数，因此在改变之前开始读取旧数据的请求，之后无法再把旧结果存进缓存。如果改变时无法连接 Redis，做出改变的后端会在 Redis 恢复后立即丢弃该缓存结果，其他情况下最多显示上表所列的时间。没有 Redis 时，每次都从数据库计算。自 2026 年 11 月起，这些 Redis 条目使用新名称：升级时不需要清空 Redis，旧条目不再被读取（30 天内自行过期）。

## 数据库索引

用 MariaDB 慢查询日志（阈值 0 秒）记录了这些页面的全部后端查询，并检查了它们的执行计划。没有慢查询：单个查询检查的行数最多为 4,500（统计可见的讨论）。在 330,000 个提交上，提交列表按各个筛选条件（题目、用户、状态、语言及其组合）查询都在 3 到 19 毫秒内完成，使用的是已有的组合索引。因此本版本没有增加索引。

## 严格 IOI 计分

计算严格 IOI 比赛的成绩时，需要读取每个提交的评测结果中的子任务。2026 年 11 月之前的版本会读取每个提交保存的全部详情，包括源代码；现在只读取评测结果。2026-11-20 在上述服务器上用 `deploy/benchmark/strict-ioi.mjs` 测量（MariaDB 11.8，一场已结束的严格 IOI 比赛，1,000 个提交，每个源代码 64 KiB；两种方式使用同一构建）：

| 读取方式 | 从 MariaDB 读取 | 用时 | 计分进程的内存峰值 |
| --- | --- | --- | --- |
| 整行详情（以前） | 66.2 MB | 204 ms | 372 MiB |
| 仅评测结果（现在） | 0.58 MB | 35 ms | 143 MiB |

两者得到相同的成绩：工具会比较全部排名行的摘要。内存峰值包含后端自身启动所用的约 140 MiB。

启用 `submission_subtask_score` 后，比赛计分改为连接该窄投影表（任务、栅栏、可空版本、结果摘要、状态与精确子任务得分）并按主键核对 `submission_detail.scoreInvalidatedAt`，不再扫描或哈希完整的 `submission_detail` 行。缺失或被标记为脏的投影由 `contest_score_backfill` 在后台分批修复（启动 1 秒后开始，恢复未完成进度或复查至新的最大编号，每个 `READ COMMITTED` 批次最多 32 份提交，间隔 100 毫秒，失败 10 秒重试）；修复前在同一快照内按每批最多 32 条详情回退读取。大型比赛榜单也可通过 `POST /api/contest/ranklist` 的 `pageSize` 按每页最多 200 行分页读取。见[比赛赛制](Contest-Rules.zh-CN.md#预置成绩表与分页排名)。

## 轮询读取、AI 进度写库与新旧构建对比

在可选启用的 `LLMOJ_AI_ENGINE=graph` 模式下（默认 `legacy`），任务共享三个 SQL 操作池（`model`：16 槽位 / 每用户 8；`judge`：8 / 4；`local`：8 / 4；30 秒租约、每 10 秒续期），实时事件流限制为跨进程每账号 4 个（Redis `ai:v2:streams:<ownerId>`）、每后端进程 64 个，`GET /api/ai/v2/jobs/{id}?ifRevision=N` 命中时直接返回未变更响应而不扫描历史记录，进度写入仅携带紧凑字段而不重写完整程序源码。`deploy/benchmark/ai/engines.mjs` 用于在同一构建树上对 `legacy` 与 `graph` 进行配对对比（`--offline` 仅在内存中验证调度顺序，不涉及 SQL 或原生沙箱；此处不声称五场景或原生提速）。

AI 任务队列扫描和 500 毫秒一次的运行中任务心跳只读取轻量列（`id`、`ownerId`、`problemId`、`status`、`runToken`），仅在持有咨询锁并成功抢占任务后才加载体积较大的 `input`、`state` 和 `timeline` JSON 列（例如题面图片）。AI 程序生成期间，可被替代的中间计数更新在 250 毫秒窗口内合并（最多 1 个活动写入加最多 32 个阶段的最新计数），阶段切换与最终完成或失败则立即刷写。单次运行尝试内，样例输入只准备并校验一次不可变快照供候选验证和正式生成复用；`LLMOJ_AI_REMOTE_PROMOTION` 默认开启（设为 `0` 关闭），可将符合条件的独立完整远程生成文件通过服务端条件复制直接晋升为私有清单对象。

`deploy/benchmark/compare.mjs`（`node deploy/benchmark/compare.mjs [--seed 1] [--mariadb] [--live PLAN.json]`）在确定性合成夹具上并排比较审计基线版本（`efd20690c1b68b8207629aca13a087bb8b9b067f`）与当前构建：

- **合成 SQLite 并排对比（`node deploy/benchmark/compare.mjs --seed 1`，在 120 名用户、8 道题目与 2,400 份严格 IOI 提交以及 199 个排队 AI 任务和 1 个运行租约上连续执行三个 1 秒窗口、每窗口 20 次定时轮询）：**
  - `guest-cold`：每次轮询读取字节 `780,428 B` → `0 B`，平均 p95 `40.10 ms` → `0.15 ms`，峰值 RSS `355.04 MiB` → `194.76 MiB`（`guest-warm`：平均 p95 `0.36 ms` → `0.15 ms`）；
  - `own-cold`：每次轮询读取字节 `780,428 B` → `6,504 B`，平均 p95 `49.17 ms` → `2.53 ms`，峰值 RSS `361.98 MiB` → `197.98 MiB`（`own-warm`：平均 p95 `0.27 ms` → `0.18 ms`）；
  - `ai` 调度轮询：每次轮询读取字节 `3,426,998 B` → `15,306 B`，平均 p95 `10.60 ms` → `2.10 ms`，峰值 RSS `255.21 MiB` → `193.61 MiB`。
- **合并后的 AI 进度写库（`deploy/benchmark/ai-writes.mjs`，SQLite，20 轮，64 组对拍种子 + 20 组测试点）：** 每次运行的 `ai_job` 与 `ai_execution` 进度更新均从 `104` 次降至 `4` 次（`ai_job` UPDATE 字节 `447,554` → `4,691`；`ai_execution` UPDATE 字节 `23,287` → `1,173`），终态完成零延迟。
- **样例快照复用与远程直接晋升（`deploy/benchmark/transfers.mjs`）：** 在冷/热运行和空闲/选手并发负载夹具下对比 `refetch`、`reuse` 与 `promote` 三种传输路径（在含 4 个对抗目标的冷运行中，单次尝试的样例快照复用可省去 5 次样例传输中的 4 次）。

上述合成 SQLite 与内存夹具数字仅用于核验查询次数、写库字节和传输次数的缩减，不代表真实网络、MariaDB、MinIO 或 ARM 物理硬件的延迟与吞吐。传入 `--mariadb`（配合 `LLMOJ_AI_SCHEDULER_TEST_DB_CONFIG`）可在一次性 MariaDB 实例上测量轮询读取；传入 `--live PLAN.json` 可在两套配对的一次性本机回环站点上按每秒 20、40、80 次页面访问（可选附加真实 C++ 提交 `LLMOJ qualification sum`）对比新旧构建，记录网页与 API p95、各类别队列等待直方图上界、最大 `oldestQueuedSeconds` 以及工作进程总 RSS。

## 重复这项测量

`deploy/benchmark` 中的工具在一次性的环境上进行这类测量（见[本地开发](Development.zh-CN.md)），绝不在真实站点上进行：

| 文件 | 作用 |
| --- | --- |
| `seed.mjs` | 把上述合成数据写入一个新数据库：相同的 `--seed` 和 `--as-of` 日期得到相同的数据，大小任意（`--scale 0.1` 为十分之一）。`--strict-submissions N` 和 `--source-bytes N` 会添加一场已结束的严格 IOI 比赛，供 `strict-ioi.mjs` 使用。它拒绝已有数据的数据库；名称不以 `llmoj_bench` 或 `llmoj_dev` 开头的数据库，除非给出 `--yes-this-is-disposable`，也会拒绝。 |
| `capacity.json` | 页面比例：每个页面发送的 API 请求（与站点页面的发送方式相同）及其在页面访问中所占的比例。 |
| `load.mjs` | 以固定速率打开页面，不论回答快慢（`--rate`、`--seconds`、`--signed-in`），报告每个页面和每种 API 请求的 p50、p95 和最大值、错误以及实际达到的速率，写入 `PREFIX.json` 和 `PREFIX.txt`（`--out PREFIX`）。加上 `--metrics-url` 时，还会报告每个请求的 SQL 查询数、后端的内存和评测队列的等待时间。发送任何请求之前，它会确认对方是生成了数据的那套环境；对不在本机上的地址，需要 `--yes-this-is-disposable`。 |
| `metrics.mjs` | 比较后端指标的两次读数，供 `load.mjs` 使用。 |
| `strict-ioi.mjs` | 上面的严格 IOI 对比。 |
| `polled-reads.mjs` | 测量隐藏榜单访客与仅个人可见的严格 IOI `contest/detail` 读取，以及 AI 调度扫描/心跳轮询（`--mariadb` 在一次性 MariaDB 数据库 `llmoj_test_ai_scheduler` 上运行）。 |
| `ai-writes.mjs` | 在合成的 64 组对拍种子 + 20 组测试点生成流程上对比合并前后的 `ai_job` 与 `ai_execution` 进度写库次数与字节数。 |
| `transfers.mjs` | 在冷/热运行与空闲/选手并发夹具下测量 `refetch`、`reuse`（单次尝试样例快照）和 `promote`（`LLMOJ_AI_REMOTE_PROMOTION`）的样例及生成数据对象传输。 |
| `compare.mjs` | 在 `polled-reads.mjs` 与 `ai-writes.mjs` 上并排对比审计基线与当前构建（`--seed 1`、`--mariadb`），加 `--live PLAN.json` 时在两套配对的一次性回环站点上按每秒 20、40、80 次访问（可选真实 C++ 评测）对比容量表现。 |

第一张表中的各个速率，完整规模：

```bash
BENCH=/var/tmp/llmoj-capacity-$(id -u)
node deploy/dev/stack.mjs start --dir "$BENCH" --base-port 28600
# 所有模拟访问者的地址相同：现在把 "$BENCH/backend.yaml" 中的 security.rateLimit 设为 null
node deploy/benchmark/seed.mjs --config "$BENCH/backend.yaml" --seed 42 --as-of 2025-01-01 --scale 1
```

然后在另一个终端中启动这套环境的后端：`(cd apps/backend && . "$BENCH/backend.env" && node dist/main)`，再运行：

```bash
for run in '20 120' '40 90' '80 60'; do
  read -r rate seconds <<< "$run"
  node deploy/benchmark/load.mjs --manifest "$BENCH/benchmark.json" --seed 42 --signed-in 0.75 \
    --metrics-url http://127.0.0.1:28601/metrics --rate "$rate" --seconds "$seconds" --out "load-$rate"
done
```

结束后停止后端，并用 `node deploy/dev/stack.mjs reset --dir "$BENCH"` 删除这套环境。

这套工具不重现以下内容：

- **评测。** 上面的测量全程每 2 秒评测一个 C++ 提交。工具中的题目关闭了评测，提交也都已有结果，所以只测量页面读取；要测量等待评测的时间，请另外连接评测机并提交。
- **较小页面的比例。** 最后 16% 的页面访问如何分配给其他比赛、讨论、用户和题单，当时没有记录：工具给每类 4%。每个比例都可以在 `capacity.json` 中修改。
- **浏览器。** 请求直接发送到后端：不包括静态文件、Nginx 和 TLS，也不包括实时更新、轮询和访问者打开的筛选。
- **CPU 与缓存。** 工具不记录 CPU 使用率（运行时用 `top` 或 `pidstat` 观察），后端也不导出缓存命中或未命中的计数。
- **同一台机器。** 除非在别处运行 `load.mjs`，它与被测服务共用一台机器。

发布结果时，请保留 JSON 文件，并记下版本（`git rev-parse HEAD`，以及显示未提交修改的 `git status --short`）、机器（CPU、内存、操作系统、MariaDB 和 Redis 版本）以及缓存是否已预热。只比较在同一台机器上用相同方式得到的两个版本的结果。

2026-11-20 在上述服务器上，用当天的代码以十分之一的规模（`--scale 0.1`，种子 42）、关闭限流且没有评测检查了这套工具：每秒 20 次页面访问持续 60 秒，p50 为 9.4 ms、p95 为 17.5 ms；每秒 40 次持续 30 秒，分别为 7.8 ms 和 13.7 ms；没有错误，每个请求约 11 次 SQL 查询。这说明工具可以正常工作；这些数字不能与上面的完整规模结果比较。

## AI 基准工具与容量对比

`deploy/benchmark/ai/` 下的脚本与 `deploy/benchmark/judge-load.mjs` 用于在全新的一次性测试栈上对比 AI 工作流及普通评测容量（见[本地开发](Development.zh-CN.md#评测)）。它们绝不会改动 `/opt/LLMOJ` 下已安装的站点；每次运行都需要 `/var/tmp` 下的私有目录（批次父目录可归当前用户所有，只需授予遍历权限如 `0711`）、互不重叠的端口段、专用且空闲的无登录评测账号、只读沙箱镜像目录、独立的 MinIO 可执行文件（`LLMOJ_MINIO_BINARY` 或 `runtime/minio`），以及用于启动临时 `systemd-run` 单元的有效 `sudo` 凭据。文件归属仅在所选测试栈目录内检查；`judge-output` 下保留的产物凭 root 所有的 `origin.json` 回执识别，SWC 原生缓存位于 systemd 单元 `RuntimeDirectory`（`/run`）下的私有可执行 `tmpfs` 中。

| 脚本 | 作用 |
| --- | --- |
| `deploy/benchmark/ai/build.mjs` | `js`、`native` 与 `verify` 从源码树构建私有的已核验快照（`--tree DIR --build DIR`），记录源码、依赖和产物摘要。`js` 要求使用全新的目标目录；`verify` 重新校验源码和产物 |
| `deploy/benchmark/ai/run.mjs` | 在全新测试栈上配合本机回环模拟服务商运行单道题目（也可仅在 CI 之外显式传入私有的 `--provider-config FILE`，要求 `allowPaid=true`、正数的 `budget.requests` 和 `budget.tokens`，以及 `llm.{type,baseUrl,apiKey,model,maxTokens}`）。支持 `--arm current\|B0\|B1\|B1-shared\|B1-receipts\|B1-promotion`、`--variant`、`--problem`、`--track T2\|T4\|T5\|T7\|T8\|T9`、`--count`、`--execution local\|judges`、`--adapter chat\|responses\|anthropic`、`--failure 429\|poll-429\|timeout\|truncated\|broken`、`--interrupt model\|judge\|transfer\|sealed\|publication`、`--cache cold\|warm`、`--timing realistic\|fast`、`--time-scale N` 与 `--timeout-ms N` |
| `deploy/benchmark/ai/arms.mjs` | 根据 `arms.json` 中冻结的对照臂生成带随机种子、成对打乱顺序的 JSONL 试验计划（`--base-tree`、`--base-build`、`--tree`、`--build`、`--stack-root`、`--output-dir`、`--account`、`--rootfs`、`--seed`、`--repetitions`、`--track`、`--timing`、`--time-scale`、`--base-port`） |
| `deploy/benchmark/ai/reconcile.mjs` | 交叉核对独立的服务商日志、用量账本、耗时追踪、评测操作、存储传输与检查点记录，将 `measured` 与 `unknown`（缺失或数值不一致）分开报告。仅在追踪完整时，未出现的附加事件才记为 0 |
| `deploy/benchmark/ai/compare.mjs` | 配对比较 JSON 结果（`--baseline`、`--candidate`、可选 `--capacity`），报告完成率、开销、尾延迟、配对差值，以及 2,000 次按题目聚类的自助法置信区间（少于两道题时为未知）。失败或未核验的配对会扣留延迟门禁判定。只有当每个匹配负载组至少有 5 次重复且无未匹配行时，`principalSample` 才为 `true` |
| `deploy/benchmark/ai/offline.cjs` | 不启动数据库、评测机或服务商，离线重放工作流回调与序列化状态字节数（`--physical`、`--before-batch`、`--transfers`） |
| `deploy/benchmark/ai/execution.mjs` | 在全新的一次性测试栈上按 `cold-local`、`warm-local`、`cold-remote`、`warm-remote` 和 `failover` 场景并排对比两个版本的 AI 执行（模拟 `fast` 服务商、`signal`、`T4`、10 组数据、3 槽位、2,048 MiB、2 个 AI 槽位、基础端口 `28840`） |
| `deploy/benchmark/ai/fixtures/check.mjs` | 编译并校验仓库内置的 12 道基准题夹具（`ledger`、`pairs`、`weave`、`cairns`、`signal`、`summit`、`interval`、`transit`、`ferry`、`reservoir`、`lantern`、`relay`，覆盖传统题、SPJ、子任务、交互题与通信题 grader） |
| `deploy/benchmark/judge-load.mjs` | 在同一套全新测试栈上对比**无并发 AI 任务**与**有并发 AI 任务**时的普通页面访问与真实编译提交（`--dir`、`--rootfs`、`--account`、`--base-port`、`--slots`、`--memory-mib`、`--ai-slots`、`--execution local\|judges`、`--rate`、`--seconds`、`--submissions`、`--jobs`、`--contest`、`--timing fast\|realistic`、`--time-scale N`、`--out FILE`，以及用于绑定已核验快照的 `--tree`、`--build`、`--arm`、`--variant`、`--adapter`）；也可传入 `--baseline`、`--baseline-build`、`--baseline-account` 和 `--pairs` 并排比较两个版本，并用 `--merge` 合并兼容结果。输出页面、提交、判题结果、队列、事件循环延迟、cgroup CPU/内存及调度槽位采样；单栈模式将 `submitP95Ratio` 与目标 `1.05` 比较（`withinTarget: null` 表示缺少数据或 AI 运行未完整重叠，绝不视为通过） |
| `deploy/benchmark/judge-comparison.mjs` | 供 `judge-load.mjs` 成对双版本对比使用的统计配对与判定模块：生成交替的 `AB`/`BA` 窗口计划，读取入队直方图增量（`libreoj_request_sql_*`、连接池等待与事务耗时），并计算整窗口自助法置信区间与判定结论 |

### 模拟耗时预设、宿主机采样、容量门禁与日志

- **耗时预设（`--timing fast|realistic`、`--time-scale`）。** `run.mjs` 与 `arms.mjs` 默认使用 `realistic` 和 `--time-scale 1`（`realistic` 或 `T5` 超时上限为 600 秒，其他 `fast` 运行为 120 秒，`--timeout-ms` 可覆盖）。`judge-load.mjs` 默认使用 `fast` 和 `--time-scale 1`。`--time-scale` 只按比例缩小模拟服务商的延迟（含搜索与模拟超时），不改变报告的 token 用量、限制、退避或评测用时。对比双方必须保持相同的 `--timing` 和 `--time-scale`（`compare.mjs` 会拒绝合并不同耗时设置的结果）。
- **建模假设（`deploy/benchmark/ai/arms.json`）。** 以下数值仅用于可复现对比的建模假设，不代表真实服务商。token 按每 4 个 UTF-8 字节向上取整计算，输入中 25% 为缓存（向下取整），Messages 额外报告 1/8 为缓存写入。`fast` 假设首 token 15 ms、解码 10,000 token/秒且无隐藏推理。`realistic` 假设首 token 为 1,200 ms + 每千未缓存输入 token 150 ms + 每千缓存读取 token 20 ms，按 90 token/秒解码（缩放前向上取整至毫秒），隐藏推理为 `ceil(可见输出 × 角色系数 × 难度系数)`（普通题难度系数为 `1`、难题为 `2`；角色系数：`test`/`tool-result` 为 `0`，`translate` 为 `0.1`，`import`/`source`/`tags` 为 `0.25`，`contract`/`small-make`/`validator` 为 `0.5`，`difficulty`/`tutorial`/`make`/`oracle`/`challenge`/`tool` 为 `1`，`plan`/`checker`/`interactor`/`manager`/`grader` 为 `1.5`，`quality-plan`/`std`/`alternative` 为 `2`）。推理计入输出并只计价一次。
- **宿主机负载采样。** `run.mjs` 在运行开始和结束时记录 `host.start` 与 `host.end`，包含时间戳、1/5/15 分钟负载均值和 `freeMemoryBytes`。`compare.mjs` 会随结果列出每一配对的采样。
- **容量门禁匹配。** 只有当 `compare.mjs` 核验到容量报告与候选臂的每一次重复在构建摘要和版本、`arm`、`settings`、`draftPolicy`（各臂统一使用 `private-unsubmittable-v1`）、`provider`/`adapter`/`model`/`maxTokens`、`execution`、`slots`、`memoryMiB`、`aiSlots`、`sandboxImage`、`timingPreset`、`timeScale` 与 `timing` 上全部一致时，该容量结果才用于判定 `submissionP95Regression` 门禁。未绑定构建身份的独立报告（`identity: null`）或不匹配的运行仍会单独展示，并标记 `capacity.compatible: false`、`capacity.mismatchedFields` 与 `gates.unknown.submissionP95Regression`。
- **日志与分阶段错误码。** 清理后每个测试栈目录仍保留私有的 `judge.log` 和 `backend.log`（权限 `0600`）。运行失败时，`run.mjs` 与 `judge-load.mjs` 会报告失败阶段、分阶段错误码（如 `JUDGE_RECONNECT_TIMEOUT` 或 `JUDGE_BUILD_MISMATCH`）以及对应的日志路径。两者结果均在 `ownership.proofs` 和 `ownership.retried` 中记录驱动连接套接字的归属校验次数（容量测试的普通窗口与并发窗口另分别记录 `before.ownership` 和 `during.ownership`）；归属校验失败会立即中止运行，并指明阶段与端口。

模拟服务商（`deploy/benchmark/ai/provider.mjs`）仅监听本机回环地址，只记录计数和标签而不保留请求或回复正文，并使用 `arms.json` 中虚构的耗时和价格参数。在共享机器上或配合模拟服务商得到的结果仅用于检查流程与配对差值，不构成对真实模型服务商或独占生产服务器的性能、费用或质量结论。运行冻结对照不需要任何付费调用。

## 2026 年 12 月的变化前后的 AI 任务

对比了提交 `965f1b4`（变化前）与 `558dcca`（变化后）的完整 AI 任务：每个任务都在 GitHub 运行器上的全新一次性测试栈中运行，共 `488` 个任务，使用脚本化服务商（`deploy/benchmark/ai/final.mjs`）。其中 76 个采用其他设置，未在此列出。下表列出采用 `realistic` 耗时预设的任务；表后的统计还包括采用 `fast` 预设的任务。

| 任务 | 版本 | 对数 | 耗时中位数 | 第 95 百分位 | token | 费用 | 模型请求 | 编译次数 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 正解，用五个测试点检验 | 变化前 | 2 | 78.2 s | 93.9 s | 100% | 100% | 9 | 14 |
| | 默认设置 | 2 | 85.6 s (109%) | 101.9 s (109%) | 111% | 112% | 10 | 8 |
| | 新引擎 | 2 | 31.0 s (40%) | 33.8 s (36%) | 111% | 112% | 10 | 8 |
| | 助手 | 2 | 16.7 s (21%) | 18.5 s (20%) | 24% | 27% | 2 | 4 |
| 测试数据，10 个测试点 | 变化前 | 52 | 77.3 s | 113.1 s | 100% | 100% | 10 | 16 |
| | 默认设置 | 52 | 77.8 s (101%) | 114.0 s (101%) | 102% | 102% | 10 | 10 |
| | 新引擎 | 10 | 34.8 s (44%) | 41.9 s (37%) | 101% | 102% | 10 | 10 |
| | 助手 | 52 | 32.7 s (42%) | 52.0 s (46%) | 61% | 70% | 6 | 11 |
| 测试数据，100 个测试点 | 变化前 | 2 | 104.8 s | 128.7 s | 100% | 100% | 10 | 16 |
| | 默认设置 | 2 | 109.6 s (105%) | 133.0 s (103%) | 101% | 102% | 10 | 10 |
| | 新引擎 | 2 | 54.1 s (52%) | 64.3 s (50%) | 101% | 102% | 10 | 10 |
| | 助手 | 2 | 51.8 s (49%) | 60.1 s (47%) | 64% | 74% | 6 | 11 |
| 为已有题目补充数据 | 变化前 | 2 | 89.4 s | 111.3 s | 100% | 100% | 10 | 16 |
| | 默认设置 | 2 | 90.7 s (101%) | 112.6 s (101%) | 102% | 102% | 10 | 10 |
| | 新引擎 | 2 | 39.1 s (44%) | 48.6 s (44%) | 102% | 102% | 10 | 10 |
| | 助手 | 2 | 33.9 s (38%) | 39.6 s (36%) | 64% | 74% | 6 | 11 |
| 测试数据，其中一个程序编译失败 | 变化前 | 2 | 104.8 s | 124.8 s | 100% | 100% | 12 | 17 |
| | 默认设置 | 2 | 96.0 s (92%) | 113.8 s (91%) | 86% | 89% | 11 | 11 |
| | 新引擎 | 2 | 41.8 s (40%) | 44.1 s (35%) | 86% | 89% | 11 | 11 |
| | 助手 | 2 | 38.0 s (36%) | 38.4 s (31%) | 56% | 66% | 7 | 12 |
| 从题面导入整道题目 | 变化前 | 2 | 120.3 s | 139.2 s | 100% | 100% | 16 | 16 |
| | 默认设置 | 2 | 116.7 s (97%) | 132.9 s (96%) | 103% | 101% | 17.5 | 10 |
| | 新引擎 | 2 | 59.0 s (49%) | 60.8 s (44%) | 99% | 99% | 17.5 | 10 |

百分比都是与变化前的同一批任务相比。

以验证通过的结果结束的任务：变化前 124/124，默认设置 124/124，新引擎 40/40，助手 124/124。被误判的正确解法：0 个；不合法的测试点：0 个。另备一组未提供给模型的错误解法用来检查数据：在相同的任务中，助手的数据拦下 232 个中的 211 个，变化前为 212 个。

服务商是模拟的，价格也是虚构的，因此这些数字只用于对比两个版本，不能预测真实服务商的账单或耗时。在默认设置下，升级后的站点与之前一样运行，因为新引擎和助手在管理员开放之前保持关闭。每个不同的程序仍须编译一次，这限制了编译次数继续下降的空间。

停止任务：在 8 核计算机上停止了 100 次运行中的任务（分别处于模型回答、编译、检验和生成阶段）。从点击到任务显示为已停止、它的模型请求全部关闭、评测机上不再有它的程序，本机执行最长用了 0.4 秒，经由单独的评测机最长用了 1.5 秒。

## 两个版本的评测配对对比

`deploy/benchmark/judge-load.mjs`（配合 `deploy/benchmark/judge-comparison.mjs`）也在同一台机器上直接对比两个版本，使机器自身的波动同样作用于双方。

2026 年 12 月 29 日，还用上一节所列的两个提交测量了 AI 任务运行时的普通提交（六种配置，每个版本 7,488 次提交，两个评测槽，默认设置）。同时运行两个 AI 任务时，从提交到得出结果的耗时的第 95 百分位变化了 −9.4% 至 +1.7%；没有 AI 任务时变化了 −2.4% 至 +1.1%。没有提交丢失，也没有页面失败。GitHub 的机器有时会过载：负载程序在两个版本中共跳过了 161,280 次页面请求中的 213 次。工具会标记这些时段，并以错误结束。

### 在 GitHub Actions 上启动

通过手动触发工作流并传入基线提交启动（设置 `baseline` 后，CI 运行 `judging-benchmark` 与 `ai-benchmark`，而不运行常规测试作业）：

```bash
gh workflow run ci.yml --ref BRANCH -f baseline=COMMIT
```

- **前提条件：** 工作流会从缓存恢复经过测试的 amd64 沙箱镜像（`native-rootfs-v1-amd64-<rootfs>`，`fail-on-cache-miss: true`）。须先由 `main` 分支的运行生成该缓存。
- **矩阵：** `execution`（`judges`、`local`）× `rate`（`10`、`20`、`40` 次页面访问/秒）。每格运行两次重复（`--seed 1` 和 `--seed 2`）并合并为 `combined.json`，参数为 `--slots 2 --memory-mib 1024 --ai-slots 1 --pairs 8 --seconds 6 --submissions 13 --jobs 2 --timing fast`。
- **耗时与间隔：** 单次运行在 22 分钟后不再接收新配对，24 分钟后中断（工作流外层超时为 26 分钟）。它会在上一个窗口开始至少 10.5 秒后再启动 AI 任务（每人每 10 秒最多获取 20 次工作量证明挑战），使两个版本在相同阶段被测量（`aiStart: "make-after-rest-v1"`）。含 AI 任务的窗口只在 AI 程序实际运行（`runningAi > 0`）后才启动，若 AI 程序未启动或未重叠则标记为错误。在 `execution: "judges"` 下，`ai.leases` 记录每个 AI 步骤占用槽位的时长（`operation`、`startMs`、`heldMs`、`outcome`）。在 `deploy/benchmark/ai/evaluate.mjs` 中，以系统错误结束的提交会在私有结果中保留原因（`systemMessage`）。
- **产物：** 下载 `judging-<execution>-<rate>`，内含 `1.json`、`2.json`、`combined.json` 和 `logs.txt`。

### 在自己的机器上运行

仅在装有一次性服务和构建工具链的隔离机器上运行配对对比——**切勿与线上站点并排运行**。它会同时启动两套私有测试栈（端口 `28700` 和 `28710` 及各自偏移），需要两个专用、空闲且不可登录的评测账号（例如 `llmoj-dev-judge` 与 `llmoj-dev-base`），且两者的 UID 必须不同于沙箱镜像内的沙箱用户（`999`；工作流使用 `761` 和 `762`——否则评测机会拒绝启动，并在 `judge.log` 中说明原因）、只读的独立沙箱镜像、`LLMOJ_MINIO_BINARY` 以及有效的 `sudo` 凭据。先在计时之外构建两份快照，再运行 `judge-load.mjs` 并合并重复结果：

```bash
for arm in base current; do
  tree=$PWD
  [ "$arm" = current ] || tree=/path/to/baseline
  for action in js native verify; do
    node deploy/benchmark/ai/build.mjs "$action" --tree "$tree" --build "$results/$arm"
  done
done

for seed in 1 2; do
  node deploy/benchmark/judge-load.mjs \
    --baseline /path/to/baseline --baseline-build "$results/base" --baseline-account llmoj-dev-base \
    --tree "$PWD" --build "$results/current" --account llmoj-dev-judge \
    --rootfs "$image" --dir "$batch/judges-20-$seed" --base-port 28700 \
    --slots 2 --memory-mib 1024 --ai-slots 1 --execution judges --rate 20 \
    --pairs 8 --seconds 6 --submissions 13 --jobs 2 --timing fast --seed "$seed" \
    --out "$results/judges-20-$seed.json"
done
node deploy/benchmark/judge-load.mjs \
  --merge "$results/judges-20-1.json" --merge "$results/judges-20-2.json" --out "$results/combined.json"
```

### 如何解读判定结果

每次运行以交替的 `AB`/`BA` 窗口评估 6 个分层（`live`、`contest`、`practice`，各分 `WithoutAi` 与 `WithAi`；默认每层每臂 104 份提交）。在配对运行中，队列等待使用单个后端进程的单调时钟以整数微秒测量从任务入队到首次已提交租约尝试（准备之前）的耗时（`queueClock: "backend-monotonic-us-v1"`）。这与 Prometheus 的 `libreoj_judge_task_queue_time_seconds` 直方图（包含准备阶段）以及评测机本地调度等待均不相同。使用不同 `queueClock` 配置的报告（例如旧版 SQL 时钟与 `backend-monotonic-us-v1`）不能合并。

合并后的最近秩 p95 与 4,000 次确定性整窗口配对自助法重采样会同时给出相对变化的 95% 置信区间（`interval95`，对应 `100 × (current / baseline − 1)`）和带符号绝对差值（`absoluteDifference` = `current − baseline`）及其配对 95% 置信区间（`absoluteInterval95`）。队列等待样本在排序、相减与重采样时保留整数微秒，仅在输出报告时换算为毫秒：

| 判定 | 条件 |
| --- | --- |
| `better` | 观测变化与整个 95% 置信区间均低于 `−5%`（队列等待 p95 还要求绝对差值及 `absoluteInterval95` 均不高于 `−2 ms`，否则为 `undecided`）。 |
| `worse` | 观测变化与整个 95% 置信区间均高于 `+5%`（队列等待 p95 还要求绝对差值及 `absoluteInterval95` 均不低于 `+2 ms`，否则为 `undecided`）。 |
| `within 5%` | 观测变化与整个 95% 置信区间均位于 `[−5%, +5%]` 内，且双方都满足 `stablePercentile`（截断点上方至少有 5 个秩、至少 4 个窗口出现不低于截断点的值，且相邻两个秩均在该臂 p95 的 ±5% 以内）。 |
| `within 2 ms` | 仅限队列等待 p95：满足 `stablePercentile`（相邻秩同时在 5% 和 `2 ms` 以内），且 `absoluteDifference` 与 `absoluteInterval95` **严格落在** `(−2 ms, +2 ms)` 内；恰好等于 `2 ms` 不符合。 |
| `undecided` | 其余情况——包括配对数少于 8、延迟样本少于 100、基线非正、测量不完整、存在错误或尾部不稳定。 |

当满足 `stablePercentile` 且观测变化与相对区间上限均不超过 `+5%` 时，`submitWithinTarget` 为 `true`；当 `verdict` 为 `worse` 时为 `false`；其余为 `null`。2 ms 容差**仅适用于队列等待 p95**：满足 `stablePercentile` 且相对上限不超过 `+5%` 或绝对上限严格低于 `2 ms` 时，`queueWithinTarget` 为 `true`；当 `verdict` 为 `worse` 时为 `false`；其余为 `null`。入队路由同时报告 `libreoj_request_sql_queries`、`libreoj_request_sql_seconds`（仅统计超过 1 ms 的查询）、`libreoj_submission_admission_pool_wait_seconds` 与 `libreoj_submission_admission_transaction_seconds` 的窗口均值差；缺少基线指标时相对判定为 `undecided`。解读结论前请先核查 `runs[].complete` 和 `summary.*.errors`。

## AI 执行配对对比

`deploy/benchmark/ai/execution.mjs`（以及 `.github/workflows/ci.yml` 中可选的 `ai-benchmark` 作业）在全新的一次性测试栈上按 5 个场景对比基线与当前构建。目前尚未产出实测数据。

### 在 GitHub Actions 上启动

带 `-f baseline=COMMIT` 触发 `ci.yml` 会与 `judging-benchmark` 并行启动 `ai-benchmark`：

```bash
gh workflow run ci.yml --ref BRANCH -f baseline=COMMIT
```

- **前提条件：** 已缓存的 amd64 沙箱镜像（`native-rootfs-v1-amd64-<rootfs>`）。
- **矩阵：** `scenario` 为 `cold-local`、`warm-local`、`cold-remote`、`warm-remote` 与 `failover`（双方在 `signal` 上均使用 `testlib` 校验器——其冻结摘要已变化，只应比较夹具身份一致的结果——`T4`、10 组数据、3 槽位、2,048 MiB、2 个 AI 槽位、模拟 `fast` 服务商；`remote` 设置 `LLMOJ_AI_EXECUTION=judges`，当前臂默认开启包含 `LLMOJ_AI_WHOLE_PROGRAM` 在内的执行开关）。
- **超时：** 作业上限 55 分钟、外层命令超时 22 分钟（`--kill-after=45s`）、单臂上限 9 分钟（`540,000 ms`）、工作流上限 5 分钟（`--timeout-ms 300000`）。
- **产物：** 下载 `ai-execution-<scenario>`，内含 `<scenario>.json`，仅记录构建身份、设置、计数与校验结果。

### 在自己的机器上运行

需使用干净检出、两个空闲且 UID 不同于 `999` 的无登录评测账号（工作流使用 `761` 和 `762`）、只读沙箱镜像、`LLMOJ_MINIO_BINARY` 以及有效的 `sudo` 凭据。先按上文用 `deploy/benchmark/ai/build.mjs` 构建两份快照，再逐场景运行：

```bash
stacks=$(mktemp -d /var/tmp/llmoj-ai-XXXXXXXX)
chmod 0711 "$stacks"
for scenario in cold-local warm-local cold-remote warm-remote failover; do
  mkdir -m 0711 "$stacks/$scenario"
  timeout --kill-after=45s 22m node deploy/benchmark/ai/execution.mjs \
    --baseline /path/to/baseline --baseline-build "$results/base" --baseline-account llmoj-dev-base \
    --tree "$PWD" --build "$results/current" --account llmoj-dev-judge \
    --rootfs "$image" --dir "$stacks/$scenario" --base-port 28840 \
    --scenario "$scenario" --out "$results/$scenario.json"
done
```

### 这些数字能说明什么、不能说明什么

- `warm-*` 先完成另一个任务并重置模拟服务商计数（进程和系统缓存已预热，每任务证据仍独立隔离）。
- `failover` 在第 12 次成功启动程序后终止工作进程，并验证同一操作发生第二次租约且最终仅启用一次。
- 结果核验已安装数据、去重数量、合法性、目标拦截、重复资源见证以及操作/存储/编译计数，不发起任何付费请求。
- 单次配对不能证明统计延迟、跨平台等价性、真实模型质量或比赛容量；突然崩溃可能隐去尚未上报的字节数或确认前的启动。重复运行时请使用不同的输出路径。

## 综合 AI 基准套件（`deploy/benchmark/ai/final.mjs`）

`deploy/benchmark/ai/final.mjs` 定义了一套无需真实凭据的对照基准，在 12 道试点题目（10 道传统题及协议题夹具）与 `T2`、`T4`、`T5`、`T6`、`T7` 场景（含 `T5` 的 `--count 1000` 及 `T7` 的单文件生成器修复）上对比 `B0`/`B1`（冻结提交）、`defaults`（当前默认设置）、`legacy`、`graph` 与 `agent`。结果见[2026 年 12 月的变化前后的 AI 任务](#2026-年-12-月的变化前后的-ai-任务)。

- **计划与分片运行：** 使用 `--plan` 输出稳定调度与当前最小分片数；按 `--plan` 输出的总数用 `--part K/N` 在全新的一次性目录中运行每个分片（最多 4 个隔离子运行，每个 9 分钟加 1 分钟清理），传入 `--baseline`、`--baseline-build`、`--baseline-account`、`--tree`、`--build`、`--account`、`--rootfs`、`--dir` 与 `--out part-001.jsonl`。失败或丢失的分片可单独重跑。
- **合并统计表：** 使用 `--join --out result.json part-*.jsonl` 合并分片（拒绝重复 ID、异构计划与混合提交）。汇总表给出尝试数与失败数、缺失观测、中位数/p90/p95、汇总请求比值，以及基于 2,000 次确定性按题目聚类自助法重采样的配对中位比值（单聚类无置信区间；缺失或不适用项保持未测量）。私有缺陷库仅在评估器中加载；模拟耗时与价格不代表真实模型质量或费用。

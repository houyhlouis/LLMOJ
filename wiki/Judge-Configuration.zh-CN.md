# 评测配置与扩缩容

简体中文 | [English](Judge-Configuration.md) | [Wiki 首页](Home.md)

本页介绍评测机配置文件 `/opt/LLMOJ/config/judge.yaml`（如果安装在其他目录，请换成你的目录）中的每项设置、评测槽数量的计算方法、沙箱、systemd 服务，以及如何修改已有安装的评测槽数量。

## `judge.yaml` 中的设置

评测机读取 `LIBREOJ_JUDGE_CONFIG_FILE` 指定的文件，没有该文件就无法启动。大多数设置没有内置默认值：下面的示例值来自 [config-example.yaml](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/config-example.yaml)，安装器可能写入其他值。示例中的 `key` 和 `sandbox.rootfsId` 只是占位符，不能直接使用。

### 连接与下载

| 设置 | 示例 | 含义 |
| --- | --- | --- |
| `serverUrl` | `http://api.libreoj.test/` | 站点地址，不带 `/api`。与站点在同一台服务器的评测机由安装器写入 `http://127.0.0.1:2002`，[远程评测机](Remote-Judge.zh-CN.md)写入站点的 HTTPS 地址 |
| `downloadEndpointOverride` | `null` | 替换测试数据下载地址中的协议、主机和端口，保留路径和查询参数。同一服务器上的评测机使用 `127.0.0.1` 上的 Nginx；远程评测机通常不设置，但必须能访问站点的下载地址 |
| `key` | 40 个 base64 字符 | 该评测机独有的密钥。文件所有者为 root、权限为 `0600`；不要把密钥写在命令行、截图或公开日志中 |
| `rpcTimeout` | `20000` | 等待站点响应的毫秒数。超时后评测机会重启，并取消正在进行的工作。安装器写入 `30000` |
| `downloadTimeout` | `20000` | 站点开始响应后，一次下载可用的毫秒数 |
| `downloadRetry` | `3` | 每次下载总共尝试的次数：`3` 表示首次尝试加最多两次重试 |
| `maxConcurrentDownloads` | `10` | 同时进行的下载数（超过 20 会警告）。安装器写入评测槽数量，最多 4 |

### 缓存

| 设置 | 示例 | 含义 |
| --- | --- | --- |
| `dataStore` | `/root/judge/data` | 已下载测试数据的缓存。安装器写入 `<root>/data/judge/testdata`。每次下载边流式写入临时文件边校验 SHA-256 后再原子重命名。元数据检查（`stat`）限制为每进程 16 个并发，流式 SHA-256 计算限制为 4 个并发（独立于 `maxConcurrentDownloads`），按最多 512 个一批处理。内存中的哈希缓存与纳秒精度的 `(device, inode, size, mtime, ctime)` 绑定（刚写入的文件等待跨过 1 秒时间戳刻度后再缓存哈希，未改动的命中仅检查元数据，同一 UUID 的并发检查/修复合并进行但各自核对期望哈希，全部批次完成后及每次复用摘要前都会重新检查文件身份，连续变化超过三轮则失败关闭）。它的大小没有限制，请关注磁盘空间 |
| `binaryCacheStore` | `/root/judge/cache` | 编译结果的缓存，评测机启动时清空。安装器写入 `<root>/data/judge/cache`。不要指向保存其他内容的目录 |
| `binaryCacheMaxSize` | `536870912`（512 MiB） | 编译缓存的大小（字节）。必须至少等于站点的 `limit.outputSize`，否则评测机连接后会停止 |

### 评测槽与并发

| 设置 | 示例 | 含义 |
| --- | --- | --- |
| `taskWorkingDirectories` | 三个路径 | 每个评测槽一个目录，互不相同。安装器写入 `<root>/data/judge/work/1` 到 `N`，每个都是单独的 tmpfs，评测机启动时清空。不要与缓存共用 |
| `maxConcurrentTasks` | `3` | 评测槽数量，由编译、运行测试点和本机 AI 检查共用。安装器使它等于工作目录数；实际取两者中较小的值 |
| `taskConsumingThreads` | `2` | 评测机同时从站点领取的提交数（超过 3 会警告），每份提交可以有很多测试点。安装器写入评测槽数的一半，范围 1～3。它不是 CPU 数 |
| `memoryBudget` | 未设置 | 所有正在运行的工作的沙箱合计可预留的内存（MiB）。默认为 `max(256, floor(0.85 × 宿主机 MiB) − 512)`。工作在其声明的内存限制装得下时才开始，因此多道内存限制很大的题目不会耗尽服务器内存。与其他服务共用服务器时可调低 |
| `officialMemoryReserve` | 未设置 | 可选的正整数（MiB），在多槽位评测机上为正式评测预留内存（不超过 `memoryBudget`）。多槽位评测机默认为 `min(512, ceil(memoryBudget / 2))`；单槽位评测机自动预留 `0`（单槽位请省略该项，若显式填写，YAML 校验仍要求为正整数）。正式工作可用满 `memoryBudget`；并发的 AI 与后台预留合计不能超过 `memoryBudget − officialMemoryReserve` |
| `aiExecutionSlots` | 未设置 | AI 和后台工作（来自本机 AI 任务或评测队列，含优先级 4 的影子提交）同时可用的评测槽数。默认并限制上限为 `max(1, 槽数 − 1)`：多槽位评测机上显式配置若超过 `槽数 − 1` 会被钳制，保证正式评测始终保留一个槽；单槽位评测机为 `1`（后端仍要求至少 2 个 `taskConsumingThreads` 才会下发远程 `AiExecution` 任务） |

### 本机 AI 任务

这些设置只用于与站点在同一台服务器上的评测机；远程评测机将它们留空，即关闭 AI 任务。

| 设置 | 含义 |
| --- | --- |
| `aiRunnerSocket` | 后端发送 AI 检查所用的本机 socket：`<root>/data/judge/ai-runner.sock`，所有者为 root 和 `libreoj` 组，权限 `0660`。由[沙箱启动器](#评测机账户与沙箱启动器)创建，评测机只拿到正在监听的 socket。不要通过 TCP 公开 |
| `aiGeneratedDirectory` | 与后端共用的 AI 结果私有目录：`<root>/data/ai-generated`，必须是真实目录（不能是链接）。启动器把它交给评测机账户和 `libreoj` 组，权限 `2750`：新文件继承该组，后端因此可以读取 |
| `aiRunnerGid` | `libreoj` 组的 ID。开启 AI 任务时必须为正数；远程评测机为 `0` |

### 沙箱

| 设置 | 示例 | 含义 |
| --- | --- | --- |
| `sandbox.rootfs` | `/opt/rootfs-ng` | 沙箱的文件系统（rootfs）。安装器写入 `<root>/runtime/sandbox-rootfs`。不要修改其中文件的所有者 |
| `sandbox.rootfsId` | 64 位十六进制数 | 沙箱镜像的 SHA-256 ID，必须与 ID 文件完全一致，否则评测机无法启动 |
| `sandbox.rootfsIdFile` | 未设置 | ID 文件，默认为 `<sandbox.rootfs>/etc/libreoj-rootfs-id`。不可修改的镜像可以把它放在别处 |
| `sandbox.hostname` | `null` | 沙箱内的主机名；安装器写入 `libreoj-judge` |
| `sandbox.immutable` | 未设置 | 用于不可修改的镜像：设为 `true` 时，工作路径改为 `/tmp/libreoj`，而不是镜像内的目录。它本身不会让镜像变成只读 |
| `sandbox.resourceMode` | 未设置 | `default`（安装器写入）用 cgroup 统计程序的 CPU 时间；`arbiter` 改用程序的用户态 CPU 时间，并额外限制地址空间。只影响提交的程序，会改变评测结果的计算方式 |
| `sandbox.syscallFilter` | 未设置 | 默认 `true`：拒绝评测程序用不到的系统调用，见[下文](#沙箱系统调用过滤器与自检)。只在需要确认过滤器是否影响某种语言时设为 `false` |
| `sandbox.user` | `sandbox` | 程序在沙箱中运行的用户，必须不同于评测机自身的账户 `libreoj-judge` |
| `sandbox.environments` | 见右 | 沙箱中程序的环境变量，值为文本。示例设置 `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`、`HOME=/sandbox` 和 `LC_ALL=en_US.UTF-8`。评测机自身的变量（如 `UV_THREADPOOL_SIZE`）不能写在这里 |

### CPU 亲和性

`cpuAffinity.compiler`、`cpuAffinity.userProgram`、`cpuAffinity.interactor` 和 `cpuAffinity.checker` 分别列出各类程序可以使用的逻辑 CPU（例如 `[0, 1]`）。安装器为四者都写入它为评测选择的 CPU。它们不会为每个评测槽分配独占的 CPU，并且必须在 systemd 允许该服务使用的 CPU 范围内。不设置时只受 systemd 的限制。

### 来自站点的限制

评测机连接时，站点会发送一些限制：`limit.compilerMessage`、`limit.outputSize`、`limit.dataDisplay`、`limit.dataDisplayForSubmitAnswer` 和 `limit.stderrDisplay`。它们不是 `judge.yaml` 中的设置；每道题的时间和内存限制同样来自站点。

### 子任务与测试点权重

子任务和测试点权重可以是 0～100 的小数，并按精确分数计算。留空的权重以精确分数平分剩余分值。`Sum` 子任务按测试点原始顺序累加；`GroupMin` 和 `GroupMul` 忽略测试点权重。只要前置子任务未四舍五入的得分百分比大于 0，就会解锁后续依赖（即使其子任务权重为 0，或 `GroupMul` 乘积小于二进制浮点精度）。只有最终非负总分在最后四舍五入（逢 .5 进位）一次，上限为 100，因此显示为 100 的成绩仍可能是部分通过。同一次提交中哈希相同的测试点在新版评测机上只运行一次并共用结果；如果旧版评测机执行了两次，则以记录并显示的判定结果为准，适用于所有相同引用。单个测试点缺少答案文件（`FileError`）或校验器失败（`JudgementFailed`）时，该点得 0 分，其余测试点保留各自的得分。

后端根据评测机返回的逐点结果以及实际分配的设置（含不可变的比赛覆盖项）计算每份新提交的标准分数。未声明 `exactSubmissionScoring` 的旧版远程评测机仍可正常工作：站点仅在下发副本中转换执行组以决定运行哪些测试点（`GroupMul` 按 `GroupMin` 判断是否为 0，`Sum` 前置组的正权重留空、零权重保持 0），后端仍按原始权重和乘积计算最终分数。

此前已记录的成绩保持不变。如需在不修改数据的前提下检查历史差异，请使用只读盘点脚本（默认读取 `<root>/config/backend.yaml`）：

```bash
node deploy/score-inventory.mjs --config /path/to/backend.yaml > score-inventory.ndjson
```

也支持 `--root <dir>`。脚本在单个只读 `REPEATABLE READ` 事务中按每页 16 条扫描当前成绩和历史替换成绩，并在结束时始终回滚。输出为 NDJSON：每条发现占一行（含 `submissionId`、`problemId`、`contestId`、`historyId`、`problemDataVersionId`、差异、`half`、`subtasks` 或 `unknown`），最后一行输出 `{counts: {scanned, flagged, unknown}}`。退出码 `0` 表示无差异，`1` 表示存在差异、恰好半整数或无法判定的记录，`2` 表示命令失败（`SCORE_INVENTORY_UNAVAILABLE`）。未经人工明确批准，请勿重测或修改排名。

## 评测机的环境变量

- `LIBREOJ_JUDGE_CONFIG_FILE`：配置文件，`<root>/config/judge.yaml`。
- `LIBREOJ_JUDGE_LOG_LEVEL`：默认 `info`。只在排查问题时使用 `verbose` 或 `debug`，并且不要公开这些日志，其中包含带签名的下载地址。
- `UV_THREADPOOL_SIZE`：至少为评测槽数的两倍加二（最多 1024）；安装器写入 `max(4, 2 × 槽数 + 2)`。每个槽可能同时等待两个程序（交互题），另外两个线程处理文件。修改后需要重启评测机。
- `NODE_OPTIONS=--max-old-space-size=512`：评测机自身的内存，不是提交程序的内存限制。
- `HYHOJ_AI_SAMPLE_INPUTS_DIR`：AI 样例输入的私有目录，`<root>/data/ai-sample-inputs`。必须与后端相同，并且不能公开访问。沙箱启动器替评测机打开其中的文件。
- `LIBREOJ_JUDGE_USER`：评测机运行所用的账户，未设置时为 `libreoj-judge`。仅在测试时修改。

## 工作如何调度

- 评测机同时最多从站点领取 `taskConsumingThreads` 份提交或任务。多消费线程评测机至少保留一个线程给正式工作，同时将 `AiExecution` 任务和优先级 4 的影子提交合并计数。
- 编译、运行测试点和本机 AI 检查共用评测槽。一个测试点预留同时运行的各程序的内存：传统题取程序与自定义校验器内存限制中较大者；交互题为程序加交互器（如果校验器的更大则用校验器的）；通信题为程序加管理器（它的两次运行先后进行，不会相加）。未设置的限制依次取测试点、子任务、题目的设置，与程序实际运行时相同。一次编译预留估算值 512 MiB（这只是调度估算值，不是强制上限；编译器亲和性沙箱的峰值、上限、超估算次数和内存失败次数会记录并导出到监控指标），其他工作预留 256 MiB。
- 工作按服务端指定的权威类别分为四类：**进行中比赛**（`live_contest`，优先级 0 的提交）、**普通**（`ordinary`，优先级 1 的练习提交）、**验证**（`verification`，重测/低优先级提交、Hack 和自测；AI 验证预留使用独立的 FIFO 队列，不会阻塞正式验证队列），以及**后台**（`background`，`AiExecution` 任务和优先级 4 的影子提交）。未触发防饿死时，各队列按 `live_contest`、`ordinary`、正式 `verification`、AI `verification`、`background` 的顺序启动，同类内先进先出。
- 调度器只检查这 5 条队列的队头。仅针对 AI 自身上限的等待（等待 `aiExecutionSlots` 或 `memoryBudget − officialMemoryReserve`）不计入正式准入和被插队统计：普通提交不会排在仅等待自身配额的 AI 工作后面。共享内存释放时，进行中比赛、普通与正式验证工作保持优先；较早等待的 AI 请求只在 AI 请求之间优先使用归还的 AI 配额。为避免饿死，一旦有 8 个更新的预留已启动（`MAX_BYPASSES = 8`）或最老队头已等待至少 5,000 毫秒（`AGING_MS = 5000`），就会停止后续插队，直到该队头得以运行或被取消（老化的 AI 队头只排空更新的 AI 工作，不会空置正式评测槽）。这限制的是插队次数与等待，而不是正在运行程序的实际耗时。不支持抢占或跨评测机迁移。
- 并发的 AI 与后台预留同时受 `aiExecutionSlots` 和 `memoryBudget − officialMemoryReserve` 限制；正式工作可用满 `memoryBudget`。单槽位评测机上，`officialMemoryReserve` 为 `0`，`aiExecutionSlots` 为 `1`。
- 需要超过全部 `memoryBudget` 的工作——或需要超过 `memoryBudget − officialMemoryReserve` 的 AI/后台工作——需要所有评测槽空闲（独占静默窗口），单独占用整个 `memoryBudget`，并阻塞哪怕声明 0 内存的预留。持续有新工作到达时，受保护的队头会排空评测机以形成该窗口。
- 取消会移除等待中的工作；清理失败时工作目录与内存预留都会归还。
- 下载有单独的队列，大小为 `maxConcurrentDownloads`，与每进程 16 个并发 `stat`、4 个并发流式哈希独立限制。
- AI 任务另外最多同时运行三个 AI 流程，最多接受八个请求；这些不是额外的评测槽，也不能配置。
- **旧版评测机：** 判题协议 9 保持兼容。早于 `executionScheduling: 1` 的评测机不会发送 `executionStatus` 报告（其工作进程指标缺失/未知），也无法执行新的本地预留、内存保留、防插队保护或受限文件校验。请排空、更新并重启每台远程评测机以获得这些保证。

提高 `taskConsumingThreads` 或 AI 并发不会增加评测能力：只有评测槽（以及它们背后的 CPU 和内存）才会。

## 如何确定评测槽数量

一个评测槽同一时间运行一次编译或一个测试点。一个评测服务运行它所有的评测槽。默认的评测槽数量（也是允许的最大值）为：

> 评测机可用的 CPU 数减一，与其可用内存（MiB）除以 256，两者取较小值，且不超过 511

与站点在同一台服务器上的评测机和远程评测机都使用这一规则。只有一个 CPU 或内存不足 256 MiB 的服务器不能评测。

“可用的 CPU 数”会考虑 CPU 亲和性、cgroup CPU 集合和 CPU 配额，而不仅是 `nproc`；“可用内存”取服务器内存与 cgroup `memory.max` 中的较小值。评测机使用的 CPU 从允许列表的末尾选取，列表不必从 0 开始，也不必连续。

| CPU 数 | 评测槽数（内存足够时） |
| --- | --- |
| 1 | 0 |
| 2 | 1 |
| 3 | 2 |
| 4 | 3 |
| 8 | 7 |
| 16 | 15 |
| 32 | 31 |

例如有 8 个 CPU（0–7）和 8 GiB 内存时，评测机使用 CPU 1–7、7 个评测槽、同时领取 3 份提交、4 个下载、工作目录 1–7 和 16 个线程。只有 512 MiB 内存时，它使用 CPU 6 和 7 上的 2 个评测槽和 6 个线程。由于工作会等待内存，除非大部分题目都有很大的内存限制，否则不需要减少评测槽。

每个评测槽的 512 MiB tmpfs 是它最多能容纳的大小，而不是预留的内存。编译器、程序、页缓存、AI 和数据库共用服务器内存，`TasksMax`、cgroup 和 CPU 配额也仍然有效。`lscpu -e=CPU,CORE,SOCKET,ONLINE` 可以显示哪些逻辑 CPU 共用一个物理核心；评测槽不会独占核心。

安装器和扩缩容命令使用同一计算方法：[judge_capacity.py](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/judge_capacity.py)。

## 沙箱、系统调用过滤器与自检

所有编译器、程序、校验器和交互器都在沙箱中运行：
- 以无特权的 `sandbox.user` 身份运行，无法获得特权（`no_new_privs`）；
- 使用独立的挂载、PID、网络、UTS 和 IPC 命名空间，文件系统只读，只能访问自己任务的目录；
- 受 cgroup v2 对内存、进程数和 CPU 时间的限制。

如果程序运行时沙箱本身出错（无法读取统计数据，或无法结束其 cgroup），这次运行会被停止并删除其 cgroup，测试点得到系统错误，而不是对程序的判定。评测机会继续处理其他工作。

此外，seccomp 过滤器会拒绝评测程序用不到的系统调用（`sandbox.syscallFilter`，默认开启）：
- 创建或进入命名空间、挂载和更改根目录；
- ptrace 和读取其他进程的内存；
- 密钥环、io_uring、bpf、性能事件和 userfaultfd；
- 内核模块、重启、交换区以及设置系统时间或主机名。

这些调用返回“不允许的操作”。在 amd64 上，通过 32 位系统调用表（`-m32` 程序和 `int 0x80`）调用时也一样，x32 调用同样失败；在 arm64 上，过滤器检查 AArch64 的系统调用表，32 位 ARM 程序会被终止（见 [ARM64 服务器](ARM64.zh-CN.md#arm64-上的沙箱)）。`clone3` 返回“未实现”，使 C 库改用 `clone`，过滤器可以检查后者的参数。如果过滤器无法安装，任何程序都不会运行。

**内置校验器**（integers、floats、tokens、lines 和 binary）在沙箱外以评测机账户比较输出与答案。它们在一个单独的小程序 `apps/judge/build/Release/builtin_checker` 中运行，评测机为每次检查启动一次：
- 只打开输出和答案两个文件（程序会关闭收到的其他描述符）；
- 最多运行 120 秒，最多读回 1 MiB 的消息；
- 只会结束这个程序，而且只在它仍在运行时。

超时、输出过多或崩溃的检查会让该测试点得到 **Judgement Failed**，并给出原因。如果程序根本无法启动（例如评测机的描述符已用完），提交与以前一样以 **System Error** 结束。此前，校验器在用 `fork` 复制出的评测机进程中运行，每次检查都会留下一个打开的描述符。

检查本评测机（通过评测机自身的代码编译并运行每种语言，运行每个内置校验器，并用 64 位程序测试过滤器，amd64 上还用 32 位程序）：

```bash
sudo bash /opt/LLMOJ/deploy/sandbox/self-test.sh
```

每项检查输出一行，耗时几秒到一分钟。它使用自己的临时目录，从不使用评测机密钥，因此可以在评测机工作时运行，但会与评测争用 CPU。`--only cpp,java` 只检查部分语言；加上 `checkers` 则检查内置校验器。每当评测机或沙箱有改动时，升级器都会在切换之前用新版本运行它。

**沙箱不能做到的事。** 沙箱中的程序与服务器共用内核，因此内核漏洞仍可能让程序逃逸。过滤器减少了程序能接触到的内核功能，但不能证明完全隔离。评测机本身以无特权账户运行，但其小巧的沙箱启动器必须以 root 运行。对于公开的比赛：
- 在独立的机器上运行评测机，不要放在网页服务器上；
- 及时更新内核；
- 不要在远程评测机上存放站点的凭据（数据库、MinIO、AI 密钥），它们只需要评测机密钥。

## 评测机账户与沙箱启动器

启动沙箱需要 root：命名空间、挂载、cgroup，以及切换到 `sandbox.user`。评测机只有一小部分以 root 运行，即它的**沙箱启动器**。启动器以账户 `libreoj-judge` 无特权地启动评测机本身，并替它运行所有沙箱。

| 部分 | 运行身份 | 职责 |
| --- | --- | --- |
| 沙箱启动器（`index.mjs`、`src/launcher`） | root | 读取 `judge.yaml` 并把内容交给评测机。准备评测机的目录，启动评测机，在它与网站断开后重新启动它。运行评测机请求的沙箱。为本机 AI 工作进程监听其 socket，并打开后端的样例文件 |
| 评测机（`src/index.ts`） | `libreoj-judge` | 其余全部工作：用密钥连接网站，下载并校验文件，通过启动器编译和评测，报告结果。它没有任何 capability，没有附加组，也无法获得特权（`no_new_privs`） |

**启动器检查的内容。** 每个请求都按 `judge.yaml` 检查，从不信任评测机：
- **只取自配置：** 镜像、沙箱用户、主机名、系统调用过滤器、CPU 和资源模式。请求无法选择或关闭其中任何一项。
- **挂载：** 只能来自评测机自己的目录（各任务工作目录、缓存和 AI 结果目录），并且只有任务工作目录可以可写挂载。
- **标准输入输出及其他描述符：** 只能是评测机传来的已打开描述符。启动器从不替程序按路径打开文件。
- **限制：** 时间、内存、进程数和参数大小都必须在范围内。同时运行的沙箱最多为评测槽数的两倍再加二。

**链接。** root 从不跟随评测机或程序留下的链接：
- **挂载来源：** 由启动器和沙箱内部各自逐级打开目录，遇到链接即拒绝。
- **程序运行前：** 可写目录交给 `sandbox.user`，只读目录设为可读（权限 `0755`）。只改动属于评测机账户或沙箱用户的目录和普通文件。
- **程序结束后：** 沙箱用户在可写目录中留下的内容交还给评测机账户。
- **评测机自己读取：** 读取程序输出时不跟随链接，因此提交无法让评测机把其他文件当作它的输出读取。

**目录。** 启动器启动时把评测机的目录交给其账户：`dataStore`、`binaryCacheStore`、各任务工作目录和 `aiGeneratedDirectory`。以 root 运行的旧评测机或沙箱用户留下的文件也一并交给该账户。安装目录内该账户无法进入的上级目录会为其他用户加上进入权限（`o+x`），例如 `<root>/data/judge`。安装目录以外的位置，启动器会停止并指出需要修改的目录。`config/judge.yaml` 仍只有 root 可读。

**账户。** `configure-judge.py` 会创建它（安装器和远程评测机的配置步骤都会运行该脚本），安装启动器的升级也会创建它。它是没有登录 shell 和主目录的系统账户。在运行中的评测机上查看：

```bash
ps -o user,pid,cmd --ppid "$(systemctl show -p MainPID --value libreoj-judge.service)"
```

`deploy/doctor.sh` 也会报告。自检以同样方式运行：在启动器下以评测机账户运行。

## systemd 服务

安装器和扩缩容命令为评测服务写入以下设置。请检查它们写入的文件，以及可能覆盖这些设置的 drop-in。

| 设置 | 值 |
| --- | --- |
| `After`、`Requires`、`Wants` | 与站点在同一服务器上的评测机在 `libreoj-backend.service` 之后启动，并依赖它。远程评测机等待网络就绪（`network-online.target`） |
| `PartOf`、`WantedBy` | 服务及其挂载在站点服务器上属于 `libreoj.target`，在远程评测机上属于开机启动的 `libreoj-judge.target` |
| `RequiresMountsFor` | 所有工作目录，因此服务只在它们的 tmpfs 挂载完成后启动 |
| `WorkingDirectory`、`ExecStart` | `<root>/apps/judge`，运行 `<node> -r @swc-node/register index.mjs` |
| `Environment` | `NODE_ENV=production`、`PATH`，以及[评测机的环境变量](#评测机的环境变量)中的变量 |
| `Delegate`、`DelegateSubgroup` | `cpu memory pids` 和 `supervisor`（需要 systemd 254 或更高版本）：由沙箱自己管理 cgroup。不要删除 |
| `OOMPolicy` | `continue`：某个程序内存不足不会停止整个服务 |
| `AllowedCPUs` | `cpuAffinity` 中的所有 CPU |
| `TasksMax` | 总共 `2048` 个进程和线程 |
| `Restart`、`RestartSec` | 失败 3 秒后重启 |
| `TimeoutStopSec` | `30` 秒。停止服务不会等待排队的工作：请先[排空](#2-排空评测机并应用)评测机 |
| `UMask`、`LimitCORE` | `0022`，不生成 core 文件 |
| `StandardOutput`、`StandardError` | `journal` |

没有设置 `User` 和 `Group`：服务以 root 启动，其[沙箱启动器](#评测机账户与沙箱启动器)保持 root，评测机以 `libreoj-judge` 运行。`sandbox.user` 是沙箱内的另一个用户。`CPUAccounting`、`MemoryAccounting`、`TasksAccounting`、`MemoryMax`、`CPUQuota` 等限制也没有设置，由 systemd 默认值或上级 slice 决定。查看实际生效的值：

```bash
sudo systemctl show libreoj-judge.service -p CPUAccounting -p MemoryAccounting -p TasksAccounting -p LimitCORE -p TasksMax
```

每个工作目录有自己的挂载单元（名称由 `systemd-escape --path --suffix=mount` 生成）：一个 `tmpfs`，选项为 `size=512m,mode=0755,nodev,nosuid`。

## 修改评测槽数量

增加或减少 CPU、内存后，请使用扩缩容命令修改评测槽数量。不要用不同的 `--judge-slots` 重新运行安装器，不要修改安装记录，也不要删除 `judge.yaml` 或密钥来强行修改。

该命令适用于安装器安装的评测机，要求使用标准的工作目录和服务。仅网页的服务器没有可调整的评测机；请改为添加[远程评测机](Remote-Judge.zh-CN.md)。`--mode auto`（默认）会判断这是完整站点还是远程评测机；`--mode all` 或 `--mode remote` 只用于确认是否为你预期的那一种。如果服务自己设置了 `MemoryMax` 或 `CPUQuota`、有影响它的 drop-in，或属于其他安装目录，命令会拒绝修改：请先人工检查。

`resize-judge.sh` 输出英文，`resize-judge.zh-CN.sh` 输出中文，其他方面完全相同。

### 1. 查看计划

```bash
sudo bash /opt/LLMOJ/deploy/resize-judge.zh-CN.sh --prefix /opt/LLMOJ --plan
# 指定数量（必须符合 CPU 和内存）：
sudo bash /opt/LLMOJ/deploy/resize-judge.zh-CN.sh --prefix /opt/LLMOJ --slots 6 --plan
```

`--plan` 不做任何修改，只显示新旧评测槽数、CPU、内存和线程数。

### 2. 排空评测机并应用

选择空闲时段。停止新的提交、重测、测试运行和 AI 任务，等待**所有人**排队中和运行中的工作完成。如果其他评测机可以接手队列，也可以在 **评测机状态** 页面 **排空** 本评测机，等待显示 **已排空**；但本机 AI 任务仍需完成，因为排空不包括它们。CPU 空闲或自己的 AI 任务列表为空，都不能证明没有工作在运行。`--drained` 表示你确认已完成这一步，命令本身不会排空任何东西。

不带参数运行时，命令会显示容量和排空要求，并询问评测槽数量。**输入数字（或直接回车使用默认值）即表示确认已排空，并立即执行修改，不会再次确认。** 如果仍有工作在运行，请按 Ctrl+C 退出。

```bash
sudo bash /opt/LLMOJ/deploy/resize-judge.zh-CN.sh --prefix /opt/LLMOJ
```

或者不提问直接执行：

```bash
sudo bash /opt/LLMOJ/deploy/resize-judge.zh-CN.sh --prefix /opt/LLMOJ --slots 6 --apply --drained
```

该命令会：
1. 把 `judge.yaml`、评测服务及其状态备份到 `<prefix>/backups/judge-resize/<UTC 时间>/`，并输出该目录；
2. 只停止评测机；
3. 更新评测槽、工作目录、CPU、并发、线程、挂载和服务，保留密钥、站点地址、沙箱镜像和 AI 设置；
4. 检查服务并运行真实的沙箱测试；
5. 如果评测机之前在运行，则重新启动它（并检查其 CPU 和线程）；之前已停止的评测机保持停止。

如果检查失败，它会恢复备份。如果恢复也失败，评测机保持停止，命令会告诉你备份所在的位置。请妥善保管备份：其中包含评测机密钥。

### 3. 检查或回滚

确认服务正在运行、站点上显示评测机在线，然后用常用语言提交普通题和交互题；如果使用本机 AI，再运行一个小的 AI 任务。

```bash
sudo systemctl is-active libreoj-judge.service
sudo systemctl show libreoj-judge.service -p AllowedCPUs -p EffectiveCPUs -p TasksMax
```

要撤销修改，先停止新的工作并再次排空，然后传入命令输出的备份目录：

```bash
sudo bash /opt/LLMOJ/deploy/resize-judge.zh-CN.sh --prefix /opt/LLMOJ --rollback /path/to/backup --drained
```

这会恢复评测机的配置、服务及其之前的状态。它不会改动题目或数据库，也不会撤销期间已评测的提交。之后请再次检查评测机。

另见：[远程评测机](Remote-Judge.zh-CN.md) · [分布式评测](Distributed-Judging.zh-CN.md)。来源：[config.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/config.ts)、[configure-judge.py](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/configure-judge.py)、[executionCapacity.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/executionCapacity.ts)、[taskQueue.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/taskQueue.ts)、[aiRunner.ts](https://github.com/houyhlouis/LLMOJ/blob/main/apps/judge/src/aiRunner.ts)。

# 出题指南

简体中文 | [English](Problem-Authoring.md) | [Wiki 首页](Home.md)

本页介绍手动出一道题的全过程：题面、测试数据、四种题目类型各自的评测设置、测试，以及共享或公开。想让 AI 起草题面或生成测试数据，见 [AI](AI.zh-CN.md)；AI 的结果同样按本页的方式编辑。

## 1. 创建题目

在题库中点击**添加题目**。需要**创建题目**权限（见[权限](Permissions.zh-CN.md)）；默认所有登录用户都可以创建题目（`preference.security.allowEveryoneCreateProblem`）。

新题目是**隐藏的**：只有你、管理员和你共享给的人能打开它；设置题目 ID 之前，它在题库中没有编号（见[公开](#6-共享或公开)）。创建题目时如果网络回复丢失，浏览器草稿还会一并保存创建该题目的请求（`operationId`、`type` 和 `statement`）；即使重新加载或关闭过页面，再次点击**提交**时也会附上当前登录账号的 `expectedOwnerId` 重新发送该请求，从而找回已创建的题目，而不会创建第二道（首次尝试时，服务器明确拒绝会清除待确认请求；如果之前的一次尝试没有收到回复，此后只有 `NO_SUCH_PROBLEM_TAG` 会清除保留的请求，因为只有它说明服务器已查过之前的题目且未找到；其他拒绝都会保留该请求；内容变化会返回 `OPERATION_CONFLICT`，浏览器切换了账号会返回 `OPERATION_OWNER_CHANGED`）。如果服务器持续拒绝保留下来的请求（例如内容过大），可以点击提示上的**不再确认那次提交**（确认提示再次提交可能创建第二道题目后点击**确定**），下一次提交就会用编辑器当前内容发出新请求。如果通过这种方式找回的题目在此期间被他人修改过，提交时会先询问要保留哪一边的内容。

也可以在 `/ai/import` 中从文本或图片、本站题目包（仅提取题面、样例、类型、具名文件和限制），或者在管理员启用时从 AtCoder、Codeforces、洛谷、QOJ、UOJ 的**题目链接**创建私有草稿。读取链接不调用模型，草稿保持私有，确认前会展示待写入的完整内容供核对；见[分步导入题目](AI.zh-CN.md#权限与任务)。完整迁移题目包请使用[导出与导入题目包](#7-导出与导入题目包)。

## 2. 编写题面

**编辑**打开题面编辑器。

- **语言与标准栏目。** 题面可以有多种语言（`en_US` 与 `zh_CN`），每种语言有自己的标题和栏目。每种语言都按相同顺序打开相同的标准栏目：**题目描述**、**输入格式**、**输出格式**、**样例**、**数据范围与提示**（英文为：**Description**、**Input**、**Output**、**Sample**、**Limits And Hints**）。没有样例时不添加样例栏目；有多个样例时使用从 1 开始的标题（**样例 1**、**样例 2**……），关联从 0 开始的样例编号。**标准栏目**只会添加缺少的标准栏目（**添加**），不会改动已有栏目或其顺序（无标题且无内容的空文本栏目可能被填入缺少的标题；已齐全时提示**标准栏目已齐全。**）。
- **空语言与无标题语言。** 尚未填写任何内容的语言不会保存（**尚未填写此语言的内容，因此不会保存。**）。只要另一种语言填写了标题，就可以保存没有标题的语言。
- **默认语言。** 第一个保存的语言是**默认语言**，会显示给题面没有对应语言的用户。如果默认语言没有标题而另一种语言有标题，页面会提示**默认语言没有标题**，可选择**将{titled}设为默认并提交**或**返回编辑**。
- **移除语言。** 已保存的语言只有在点击**移除此语言**（确认**移除{language}**）并在下一次提交后才会被删除。提交前会标为将移除，可点击**保留**取消。未保存的新语言会立即移除。
- **栏目**分为**文本**（Markdown，用 `$...$` 和 `$$...$$` 写公式）和**样例**。在每个栏目的菜单中移动、添加和删除栏目；空栏目不会显示。
- **样例**属于题目，不属于某种语言：每个样例有输入、输出，以及每种语言各自的解释。**样例**栏目显示其中一个样例。样例编辑器会提示某个样例在某种语言中没有显示或显示了两次。
- **标签**从站点已有的标签中选择（最多 20 个）。创建和重命名标签需要**管理题目标签**。
- **难度与原题。** 难度为 0–4000 的整数（可选）；**原题**最多 2048 个字符。

样例是题面的一部分。用于评测的数据是分开的（见下一步），不过可以先运行样例（**评测时测试样例**）。

### 浏览器草稿

未提交的修改会自动作为草稿保存在当前浏览器的 `localStorage` 中（与比赛代码草稿共用存储，每个浏览器最多保留 50 份草稿）：按账号和题目各存一份，新建题目也单独存一份。停止输入片刻后自动保存，切换或关闭标签页时立即保存，重新打开页面时会自动恢复（**已恢复你在 {time} 尚未提交的修改。**）。

- **保留与删除：** 退出登录、其他账号在此浏览器登录、**14 天**未修改、点击**放弃草稿**（**放弃我的修改**）、提交成功，或确认**放弃修改并返回**时，草稿会被删除。退出登录或其他账号登录会开启新的草稿会话，已打开的标签页会停止保存草稿并提示刷新页面。
- **大小限制：** 超过 **1 MiB** 的题面无法保存为草稿。超过 1 MiB、存储已满或浏览器停用存储时，页面会提示在离开前提交修改。

### 并发修改与回复丢失

打开已有题目时，编辑器会记录题面的修订号。如果回复丢失，再次点击**提交**是安全的：如果服务器上已保存的题面与你提交的内容完全一致，不会产生重复修改或重复审计记录。

如果在你编辑期间其他人或 AI 任务修改了题面，页面会保留你的修改并提示**题目在你编辑期间被修改**（**查看对方的修改**）：

- 仅由你修改的内容会自动保留。
- 仅对方修改的内容标为**仅对方修改过**，并默认选中**采用对方的版本**，避免丢失修改。
- 双方都修改的内容标为**双方都修改过**，需要选择**保留我的版本**或**采用对方的版本**（也提供**全部保留我的版本**和**全部采用对方的版本**）。
- 编辑器能识别自己的样例无论它们被移到哪里，即使数据已经修改过；只有对方版本中的样例可能无法确定哪个是哪个。遇到这种情况，或某个样例被删除时，该说明会保留为**文本**栏目并显示提示（**此栏目原是某个样例的说明，但该样例已删除，或无法确定是哪一个。将类型改为“样例”即可重新关联。**）；将其类型改为**样例**即可重新关联。
- 点击**应用**会把选定版本合并到编辑器中（**暂不处理**仅关闭窗口，不丢弃修改）。**提交前不会保存任何内容。**

### 翻译建议

AI 翻译任务以建议模式运行时（**仅查看建议：中文题面** / **仅查看建议：英文题面**；见 [AI](AI.zh-CN.md#权限与任务)），不会修改已有文本；任务页面会提供链接，在编辑页面中查看建议（`/p/.../edit?suggestions=<jobId>`）。无论是哪种翻译模式，如果模型遗漏了要求翻译的任一部分或留空，都不会保存任何内容，任务会以**模型未能完整生成结果，请重试。**（`MODEL_OUTPUT_INCOMPLETE`）失败。编辑器会核对题面修订号（若题面此后已有修改，会提示重新运行翻译），并打开**{language}题面的翻译建议**：

- 每条建议并列显示**当前内容**和**建议**（如果该字段你在此后改动过，会标出**你在此后修改过**）。
- 默认不选中任何建议；勾选**采用这条建议**（或**全选** / **全不选**），再点击**采用 {count} 条**。
- 所选建议只会填入编辑器，提交前不会保存任何内容。

## 3. 上传测试数据

**文件**页有两个列表：

- **测试数据**：评测使用的文件（输入、输出、校验器、交互程序、grader、附加源文件）。普通手动创建的公开题目在未拒绝时可读取；对于私有 AI 导入或 AI 生成的测试数据，仅凭查看题目不足以读取，还需要显式授予**读取题目测试数据**或**修改**权限（且无显式拒绝；见[权限](Permissions.zh-CN.md)）。无权查看时，**文件**页显示**你没有查看此题测试数据的权限。**
- **附加文件**：用户可以在题目页面下载的附件。使用 AI 导入题目时，只有在开始前明确勾选的文件才会成为**附加文件**，原始 ZIP 始终保密保存在**测试数据**中（见 [AI](AI.zh-CN.md#导入-zip-压缩包)）。以本站题目包作为 AI 导入来源时，只导入题面、样例、类型、具名文件和限制；完整迁移请使用下方的**导入题目包**。

测试点命名为 `1.in` 和 `1.out`（或 `1.ans`）、`2.in` 和 `2.out`，依此类推：没有明确设置子任务（`subtasks: null`）时，自动查找与**测试数据** ZIP 导入（`importTestDataZip`）按去掉 `.in`、`.out` 或 `.ans` 后不区分大小写的完整主文件名配对：

- **按题目类型：** **传统题**把每个 `.in` 与必需的 `.out` 或 `.ans` 配对。**交互题**和**通信题**在自动查找时忽略 `.out` 与 `.ans` 答案文件，每个 `.in` 单独成为一个测试点。**提交答案题**把每个 `.out` 或 `.ans` 与可选的 `.in` 配对。
- **排序：** 完整路径中的每段十进制数字都按整数比较；前面的数字相同时，数字段数较少的名字排在前面，仍相同时按完整 UTF-16 文件名比较。
- **托管文件名：** AI 托管文件（`ai-managed-<uuid>-<n>.in` / `.out`）和样例托管文件（`sample-managed-<uuid>-…`），包括 ZIP 子目录用 `__` 展平后的名字，在自动查找中都会跳过。显式配置 `subtasks` 时仍可指定任意特殊文件名或托管文件名。
- **重名与歧义：** 同一主文件名（不区分大小写）对应多个候选文件或多个主文件时（例如 `1.in` 同时有 `1.out` 和 `1.ans`，或同时存在 `A.in` 和 `a.in`），自动配对会报告冲突，而不会按文件顺序任选一个。

### 上传测试数据 ZIP

在**测试数据**下点击**上传 ZIP**，打开**导入测试数据 ZIP**。单文件上传和**打包下载**与之前相同，旧版本导出的 ZIP 也仍然兼容。

1. **断点续传与封存**（`problem/archiveUpload/prepare`、`part`、`status`、`complete`、`cancel`，`prepare` 使用 `add_problem_file` 工作量证明）：压缩包大小可为 22 字节至 8 GiB，最多 4,096 个文件，单个解压文件不超过 256 MiB，解压总大小不超过 8 GiB 且在题目的存储配额之内。不超过 32 MiB（`33,554,432` 字节）的压缩包通过单张签名表单上传（`partCount: 0`）；更大的压缩包按 32 MiB 分片（从分片 `1` 起编号）上传。连接中断后点击**继续并检查**会查询已到达的分片并从剩余分片续传；**停止上传**会取消本次上传会话。每张签名表单有效期 10 分钟（请求分片时会签发新签名）；上传会话空闲 24 小时或创建满 7 天后过期，封存（`complete`）后在 48 小时内可用于检查或导入（旧接口 `problem/importTestDataZip` 也同样支持）。
2. **先检查、不改题目**（`problem/inspectTestDataZip`）：**上传并检查**在服务端解压并计算文件哈希，不改动题目现有的文件或评测设置，并生成最长 1 小时有效（不超过上传会话过期时间）的检查计划与评测数据报告。如果希望用压缩包中的同名文件替换现有测试数据文件而不是报重名冲突，请在检查前勾选**替换已有同名文件**。导入 ZIP 会保留题目已保存的评测设置：如果当前是 `subtasks: null` 且导入后会产生歧义配对，报告会标出 `EXPLICIT_TESTCASES_REQUIRED`（请先在**评测设置**中保存显式测试点，或修改文件名；歧义超过 500 行时报告 `TOO_MANY_AMBIGUOUS_TESTCASES`，请拆分压缩包或先配置显式测试点）。已保存显式设置而压缩包内有多个候选输出文件时，可在报告中为对应输入选择输出文件。
3. **确认导入或放弃**（`problem/applyTestDataZip`、`problem/discardTestDataZip`）：点击**返回**或关闭对话框会先丢弃检查计划，再取消尚未应用的上传会话。点击**导入**会提交 `planId` 和已审阅的 `report.digest`（涵盖题目类型、评测设置以及排序后的 `(文件名, 大小, sha256)`），并核对 `baseRevision`（涵盖题目类型、评测设置、**允许提交**状态以及当前 `(文件名, UUID)` 列表）。如果检查之后题目的类型、设置、允许提交状态或文件发生了变化，导入会以 `PLAN_CONFLICT` 停止，提示重新检查。导入成功后会原子安装文件、刷新文件列表（包括仅大小写不同的同名替换），并保留 24 小时幂等回执，避免响应丢失后重试导致重复导入。后台每 10 分钟清理一次过期的上传会话和未应用的检查计划。

**打包下载**把一个列表下载为 ZIP。修改测试数据或评测设置会产生新的[数据版本](Submissions.zh-CN.md#测试数据版本与此前的评测结果)：提交按提交时的版本评测，**重测**使用当前版本。开启 `LLMOJ_AI_AGENT_ENABLED=1` 时，**AI 辅助** → **单步执行** 下，**传统题**提供 **生成正式数据**、**加强现有数据**、**检查或生成输入校验器** 和 **检查或生成答案检查器**，**交互题**和**通信题**提供 **求解并验证**、**验证已有解法**、**生成正式数据** 和 **检查或起草交互程序**；见[经核验的测试数据与辅助程序](AI.zh-CN.md#经核验的测试数据与辅助程序)与[交互题与通信题](AI.zh-CN.md#交互题与通信题)。

## 4. 设置评测方式

**评测设置**页设置题目类型和评测方式。所有设置也可以在**编辑源代码**中以 YAML 编辑，下面的示例就是这种形式。时间以毫秒、内存以 MiB 为单位，不能超过站点的限制（[后端配置](Backend-Configuration.zh-CN.md)中的 `resourceLimit`）。

**题目类型**只能在题目没有提交时切换，切换会把评测设置重置为新类型的默认值（见[更改题目类型](Submissions.zh-CN.md#更改题目类型)）。**允许提交**控制是否接受提交。

读取**评测设置**会返回一个不透明的版本标识（`judgeInfoRevision`），涵盖同一快照下的题目类型、规范化原始设置、**允许提交**状态以及排序后的 `(文件名, UUID)` 测试数据列表（同名替换文件也会改变版本）。保存时发送 `expectedRevision`，并在加锁后针对当前的题目类型和测试数据校验。如果打开页面后 `type`、`judgeInfo`、`submittable` 或 `files` 发生了变化，保存会返回 `JUDGE_INFO_CONFLICT` 并列出变更项，而不会覆盖同时进行的修改：请重新加载当前设置和文件，再重新应用修改。即使未传 `expectedRevision`，校验也始终针对当前锁定的题目类型进行（返回带 `currentType` 的 `INVALID_JUDGE_INFO`）。

随时可以点击**检查评测数据**（`problem/validateJudgeData`），在不保存设置、不运行用户代码的情况下，将当前未保存的草稿设置和**允许提交**状态与已锁定的测试数据文件进行核对。报告会显示：

- 精确的汇总计数（`counts`、`testcaseCount` 和 `totalPoints`；即使子任务、测试点、缺失引用、未使用文件或诊断列表在超过 500 行时截断并标记 `truncated: true`，汇总数量和总分仍然精确）；
- 每个子任务的计分方式、实际分值占比、测试点数，以及配对是自动查找（`auto`）还是显式列出（`explicit`）；
- 缺失的引用文件（`checker`、`interactor`、`manager`、`grader`、`extra`、`hiddenSample`、`selfEvalGenerator`、`selfEvalValidator`、`selfEvalStandard`）、未使用的测试数据文件，以及警告或错误（`NO_TESTCASES`、`PROBLEM_NOT_SUBMITTABLE`、`EXPLICIT_TESTCASES_REQUIRED`、`ARCHIVE_METADATA`）；
- 基于内容的 `digest`（题目类型、评测设置与 `(文件名, 大小, sha256)`）和基于快照的 `baseRevision`（题目类型、评测设置、**允许提交**与 `(文件名, UUID)`）。

### 各类型共有的设置

- **子任务。** `subtasks: null` 自动查找测试点（一个 `Sum` 子任务，配对规则见上文）。如果自动查找遇到歧义文件，请在编辑器中为每个有歧义的主文件选择配对文件（或留空忽略），保存为显式的 `subtasks`；未解决歧义就直接保存 `subtasks: null` 会因 `AMBIGUOUS_TESTCASE_FILES` 被拒绝。旧数据中如果已有含歧义文件的 `subtasks: null` 配置，评测会在运行任何测试点前直接给出 **Configuration Error** 并指出冲突文件。明确设置的子任务列出各自的测试点，每个测试点可以有自己的限制和分值。
- **子任务计分方式**（`scoringType`）：`Sum` 把测试点得分相加，`GroupMin` 取最低分，`GroupMul` 把得分相乘（都按占满分的比例计算）。
- **分值**是百分比：子任务占整题的比例，测试点占所在子任务的比例。支持 0～100 的小数，按精确分数计算，不会出现浮点误差。如果所有子任务（或某个子任务内的所有测试点）都填写了 `points`，它们的精确小数之和必须恰好等于 **100**（不足或超过 100 会返回 `POINTS_SUM_UP_TO_LESS_THAN_100_*` 或 `POINTS_SUM_UP_TO_LARGER_THAN_100_*`，子任务编号从 1 开始）。如果至少有一项未填分值，已填写的分值之和不能超过 100，未填的项以精确分数平分剩余分值（包括三分之一等情况）。保存时对 `Sum`、`GroupMin` 和 `GroupMul` 的显式测试点分值使用相同的校验；评测已保存的题目时，子任务或 `Sum` 测试点总分不合法会返回 **Configuration Error**，而 `GroupMin` 与 `GroupMul` 子任务按最低分或乘积计分，忽略测试点权重。`Sum` 按测试点原有顺序累加。
- **依赖**（`dependencies: [0, 1]`：子任务的位置，从 0 开始）：只有所依赖的某个子任务未四舍五入的原始得分为 0 时，才跳过本子任务并记 0 分；只要未四舍五入的子任务得分百分比大于 0，依赖它的子任务就会继续运行（即使子任务权重为 0，或 `GroupMul` 乘积小于浮点数精度）。子任务权重按精确分数计算，只有整份提交的最终总分才在最后四舍五入（逢 .5 进位）一次，上限为 100 分。因此显示为 100 分的成绩仍可能是部分通过。不允许循环依赖。历史已保存的成绩保持原样；运维人员可用只读脚本 `deploy/score-inventory.mjs` 检查历史差异（见[评测机配置](Judge-Configuration.zh-CN.md#子任务与测试点权重)）。
- **限制**（`timeLimit`、`memoryLimit`）作用于整道题，子任务和测试点可以覆盖它们。

### 校验器

校验器把程序的输出与答案比较（传统题和提交答案题）：

| 校验器 | 接受 |
| --- | --- |
| `integers` | 相同的整数，不论空白如何 |
| `floats` | 在给定相对或绝对误差内的数（`precision: 6` 表示 10⁻⁶） |
| `tokens` | 相同的、以空白分隔的词（可选忽略大小写） |
| `lines` | 相同的行，忽略行末空格和文件末尾的空行（可选忽略大小写） |
| `binary` | 逐字节相同的文件 |
| `custom` | 你自己的程序，随测试数据上传 |

自定义校验器需要写明 `interface`（`testlib`、`legacy`、`lemon`、`hustoj`、`qduoj` 或 `domjudge`：它遵循的约定；常用的是 `testlib`）、`language` 和编译选项、`filename`，并可选地设置自己的 `timeLimit` 和 `memoryLimit`。被信号终止、超出资源限制或启动失败计为 **Judgement Failed**，正常进程退出码和部分分则按各 `interface` 自己的约定解释；见[校验器的分数](Submissions.zh-CN.md#校验器的分数)。

### 传统题

程序读入输入并写出输出，由校验器与答案比较。对于已有传统题，是否使用文件输入输出仅由评测设置（`fileIo`；省略或为 `null` 表示标准输入输出）决定；题面中提到的文件名只在导入新题时起作用。

```yaml
timeLimit: 1000
memoryLimit: 512
runSamples: true
# fileIo: { inputFilename: game.in, outputFilename: game.out }   # 使用标准输入输出时省略
subtasks:
  - scoringType: GroupMin
    points: 30
    testcases:
      - { inputFile: 1.in, outputFile: 1.out }
      - { inputFile: 2.in, outputFile: 2.out }
  - scoringType: GroupMin
    points: 70
    dependencies: [0]     # 第一个子任务得 0 分时跳过
    testcases:
      - { inputFile: 3.in, outputFile: 3.out }
      - { inputFile: 4.in, outputFile: 4.out, timeLimit: 2000 }
checker:
  type: custom
  interface: testlib
  language: cpp
  compileAndRunOptions: { compiler: g++, std: c++17, O: "2", m: "64" }
  filename: checker.cpp
```

`extraSourceFiles` 按语言在编译时把文件放进程序的源代码目录（`extraSourceFiles: { cpp: { "graph.h": graph.h } }`，键是目标文件名，值是测试数据中的文件）。

### 交互题

程序与你编写的交互程序对话，由交互程序决定结果。没有输出文件。

```yaml
timeLimit: 1000
memoryLimit: 256
runSamples: true
subtasks: null            # 每个 X.in 都是一个测试点
interactor:
  interface: stdio        # 两个程序的输入输出用管道相连
  language: cpp
  compileAndRunOptions: { compiler: g++, std: c++17, O: "2", m: "64" }
  filename: interactor.cpp
  timeLimit: 2000         # 可选；交互程序自己的限制
  memoryLimit: 256
```

使用 `interface: shm` 时，两个程序改为共享一块 `sharedMemorySize` MiB（4 到 128）的内存。省略时，交互程序的限制与题目相同（时间限制不会短于题目的）。新建的交互题时间限制为 1000 ms、内存限制为 512 MiB；站点的限制更低时取站点的限制。

### 提交答案题

用户上传一个包含输出文件的 ZIP，每个测试点一个文件；校验器把每个文件与答案比较。

```yaml
subtasks:
  - scoringType: Sum
    testcases:
      - { inputFile: 1.in, outputFile: 1.out, userOutputFilename: answer1.txt }
      - { inputFile: 2.in, outputFile: 2.out, userOutputFilename: answer2.txt }
checker:
  type: lines
  caseSensitive: false
```

`userOutputFilename` 是该文件在用户 ZIP 中的名称（默认与 `outputFile` 相同）；输入文件是可选的，只传给自定义校验器。把输入文件放在**附加文件**中，用户才能下载它们。ZIP 中可以包含什么，见[答案压缩包](Submissions.zh-CN.md#答案压缩包)。

### 通信题

选手程序的两次独立运行只能通过可信的**管理程序**（由你编写）交换信息：每次运行都只与管理程序对话，从不直接与另一次运行对话。

```yaml
timeLimit: 1000
memoryLimit: 256
runSamples: true
subtasks: null
manager:
  interface: run-twice
  language: cpp
  compileAndRunOptions: { compiler: g++, std: c++17, O: "2", m: "64" }
  filename: manager.cpp
grader:                   # 可选：函数接口
  filename: grader.cpp
```

设置 `grader` 时，选手用 C++ 实现双方的函数，不写 `main`；grader（测试数据中以 `.cpp` 结尾、不叫 `main.cpp` 的文件）提供 `main` 并调用这些函数；比赛页面此时只提供 C++。评测机如何为两次运行准入内存，见[评测配置与扩缩容](Judge-Configuration.zh-CN.md)。

## 5. 测试题目

- 提交一份正确的解法，再提交几份错误的：太慢的、在边界情况答错的、内存超限的。逐一检查结果是否符合预期。
- **统计**展示题目的练习通过榜（最快用时、最小内存、最短代码或最小答案、最早通过；比赛提交和缺少对应指标的提交不计入，同一用户并列最优时取最小 `submissionId`，不同用户并列——包括前 100 名截断边界——按最小 `userId` 排序）和分数分布；修改数据后，（有权限时）**重测**用当前数据重新评测之前的提交。
- 比赛管理员可以把自己能编辑的题目在隐藏状态下加入比赛：选手通过比赛看到它。Hack 需要先设置可信 STD（见 [Hack](Hacks.zh-CN.md)）。

## 6. 共享或公开

- **共享**隐藏题目：在题目页面的**权限管理**中给用户或用户组读取权限（可以打开）或写入权限（可以编辑）。所有者能否自己修改这些设置取决于 `preference.security.allowOwnerManageProblemPermission`；哪条规则优先，见[权限](Permissions.zh-CN.md)。
- **公开**题目：**设置题目 ID**（它在题库中的编号），再**设为公开**。两者都需要**设置题目公开状态与编号**权限或**管理题目**特权。题目公开后，只有开启 `preference.security.allowNonPrivilegedUserEditPublicProblem` 时，所有者和有写入权限的人才能继续编辑它。
- **在比赛中**，题目可以有不同的标题、计分权重、自己的输入输出文件名，以及**每个子任务必须全部通过才得分**（见[比赛赛制](Contest-Rules.zh-CN.md)）。这些只改变比赛，不改变题目。
- **归档或删除**用于管理题目生命周期（见下节）；所有者只有在开启 `preference.security.allowOwnerDeleteProblem` 且权限允许时才能使用。

### 归档或删除题目

同时具备**查看题目**与该题 `Delete` 权限的用户（拥有**管理题目** / `DeleteAnyProblem` 的管理者，或开启 `preference.security.allowOwnerDeleteProblem` 且未被拒绝 `DeleteOwnProblem` 的所有者，公开题同时受 `allowNonPrivilegedUserEditPublicProblem` 限制）会在题目页看到**归档或删除**（已归档后显示为**恢复或删除**）。团队题目沿用团队管理流程，不能通过全局删除操作删除。

- **归档题目**会将其从题库、首页最新更新、题单（服务端仍保留隐藏条目的笔记与原位置）和团队资源列表中隐藏，禁止加入题单或团队作业，并停止接收练习和比赛（正式与虚拟参赛）的新提交及上传准备。已有直达链接、题面、历史记录、权限、评测设置、已有比赛题位、成绩、排名、下载、讨论、Hack 访问与重测均不受影响。
- **恢复题目**会按原有的可见性（`isPublic`）和提交规则重新开放。归档与恢复都是幂等的。
- **筛选已归档题目：** 题库中的**仅显示已归档题目**（**仅已归档**）筛选对可查看未公开题目的管理者开放；普通登录用户可通过指定自己为拥有者来筛选自己的已归档题目。
- **关联记录：** 打开**归档或删除**时会加载当前关联记录计数（计数之间可能重叠；**关联文件**统计去重后的关联文件 ID，包含数据快照，不代表物理删除数）：

| 类别 | 关联记录 |
| --- | --- |
| 阻止永久删除 | **关联比赛**、**保留的比赛提交**、**明确保留的数据版本**、**等待中或运行中的任务** |
| 其他关联记录 | **练习提交**、**Hack 记录**、**自测记录**、**固定自测集**、**AI 任务**、**团队**、**题单**、**讨论**、**关联文件** |

系统不提供强制删除，也不会静默改为归档。只要任一阻止项非零，**永久删除**就会禁用。如果确认前关联记录发生变化，删除会返回 `PROBLEM_IN_USE` 并刷新计数（“关联记录已变化，请重新查看。”）。

满足删除条件时，点击**永久删除**，输入对话框提示的题目编号（忽略开头的 `#` 和大小写）并确认。永久删除无法撤销，会移除此题、练习提交、讨论、多语言内容、关联权限、Hack 配置与记录以及自测记录与固定自测集；已完成的 AI 任务保留历史记录。

## 7. 导出与导入题目包

**题目包**（`version: 2`）将整道题目——题面、样例、评测设置、测试数据和附加文件——打包为单个可在 LLMOJ 站点之间迁移的 ZIP 压缩包，内含 UTF-8 `manifest.json`（不超过 16 MiB）以及二进制文件 `assets/0`、`assets/1`……。它与测试数据 ZIP 共用 8 GiB 压缩包与解压总大小上限、单文件 256 MiB 上限以及 4,096 个条目上限（最多 4,095 个题目文件加 `manifest.json`，在 `HYHOJ_ARCHIVE_WORK_DIRECTORY` 中解包检查）。

- **包含与排除的内容。** 清单保存题目类型（`Traditional`、`Interaction`、`Communication`、`SubmitAnswer`）、`submittable`、`privateTestData`（该题是否包含私有测试数据）、`protectedFileHashes`（包内由 AI 任务生成的文件 SHA-256 列表，升序去重且仅限包内文件，使它们在导入站点继续保持受保护）、多语言标题与栏目（`en_US`、`zh_CN`）、有序样例、难度、清理后的评测设置（`time` 单位为 `"ms"`，`memory` 与 `sharedMemorySize` 精确换算为 `"bytes"`，`size` 为 `"bytes"`，`points` 为 `"percent"` 并保留小数权重为 JSON 数字，并记录校验器、交互程序、管理程序、grader、`extraSourceFiles` 与 `selfEval` 文件的 SHA-256）、测试数据文件以及允许导出的附加文件。版本 1 的题目包没有 `protectedFileHashes`，因此其中所有测试数据都会按受保护处理：照常用于评测，但不会发给模型。旧版站点会以 `PACKAGE_VERSION_UNSUPPORTED` 拒绝版本 2 的题目包；升级前生成的题目包检查计划需要重新检查。旧版本导出、不含 `privateTestData` 的题目包按私有处理（非布尔值会被 `INVALID_PACKAGE` 拒绝）；导入或复制题目时只会保留或设置私有标记，永远不会将其清除（含有托管 `TestData` 文件名 `sample-managed-`、`ai-managed-` 或 `original-<UUID>.zip` 时，忽略大小写和 `__` 展平路径，同样按私有处理）。站点特有字段与历史记录——题目编号、题库展示 ID、底层对象 UUID、站点标签、来源链接、权限与公开状态、提交记录、统计、AI 任务和审计历史——不包含在内，并列于 `package.omissions`。
- **导出（**导出题目包**，`POST /api/problem/exportPackage`，传入 `{problemId}`）。** 在题目页面右侧菜单点击 **导出题目包**，或调用 `POST /api/problem/exportPackage`。导出需要 `ViewSite`、修改该题目的权限，以及**读取题目测试数据**（`ReadProblemData`）。包含附加文件还需要**下载题目附件**（`DownloadProblemAttachments`）；当题目有附加文件但导出者无此权限时，附加文件会被省略，`package.omissions` 记录通配项 `{path: "attachments/*", reason: "DownloadProblemAttachments permission required."}`，不会泄露受限附件的文件名。接口返回 `package`、语义摘要 `digest` 以及有效期 **10 分钟**的签名下载链接 `download`（`problem-<id>.zip`）。
- **谁可以上传和导入。** 在**题库**页面（`/p`）点击 **导入题目包** 打开对话框。上传与导入题目包需要 `ViewSite`、`ViewProblem`、**`ManageProblem`（管理题目）特权或 `CreateProblem`（创建题目）的显式“允许”权限规则**，再加 `EditOwnProblem` 和 `EditProblemData`。仅开启全站开放建题（`preference.security.allowEveryoneCreateProblem: true`）**不能**上传或导入题目包。
- **断点续传、检查、创建与丢弃。** 在你确认检查结果之前，不会创建任何题目记录：
  1. 选择 `.zip` 文件后点击 **上传并检查**（上传中断后可点击 **继续并检查** 从断点续传，或点击 **停止上传** 中止）。前端先调用 `problem/archiveUpload/prepare`，传入 `{purpose: "package", size, sha256?}` 且不传 `problemId`（作用域 `0`；同时传入 `purpose: "package"` 与 `problemId` 或两者都不传返回 `INVALID_UPLOAD_SCOPE`，使用 `add_problem_file` 工作量证明），不超过 32 MiB 时单表单上传，超过 32 MiB 时按 32 MiB 分片上传（`part`、`status`、`cancel`），再用 `complete` 封存（与测试数据 ZIP 同样具有 10 分钟表单签名、24 小时空闲与 7 天绝对上传时限，以及 48 小时封存认领期）。
  2. `POST /api/problem/inspectPackage`（`{uploadSessionId}`）在不创建任何题目记录的前提下校验 `manifest.json`（版本不支持或结构损坏返回 `PACKAGE_VERSION_UNSUPPORTED` 或 `INVALID_PACKAGE`）、单位、文件哈希、评测设置与存储配额（`TOO_MANY_FILES`、`TOTAL_SIZE_TOO_LARGE`、`ZIP_FILENAME_CONFLICT`），生成最长 **1 小时**有效（不超过上传会话过期时间）的检查计划。对话框一并显示 **题目包中未包含的内容**（`package.omissions`）、评测数据报告（`judgeDataDigest`、`baseRevision: "package-v1"`），以及涵盖题面、样例、难度、`submittable`、`privateTestData`、`protectedFileHashes`、评测设置、测试数据和附件的语义 `digest`——与 ZIP 压缩率或归档文件本身的 SHA-256 无关。
  3. 点击 **创建题目**（调用 `POST /api/problem/importPackage`，传入 `{planId, digest}`；不匹配或已过期返回 `PLAN_MISMATCH` 或 `PLAN_EXPIRED`），创建一道归导入者所有的**全新私有隐藏草稿题目**（`isPublic: false`、`displayId: null`、无标签）。事务提交前，服务端会读回已写入的 SQL 记录和对象哈希并与 `digest` 再次核对，写入审计日志 `problem.import_package`，并保留 **24 小时**幂等回执（`{problemId}`）以支持安全重试。点击 **取消** 关闭对话框会调用 `POST /api/problem/discardPackage`（`{planId}`）丢弃未确认的计划，随后再取消封存上传。

## 另见

- [下载题面](Statement-Downloads.zh-CN.md)：以 Markdown 下载题面；以 ZIP 下载比赛题目。
- [题解](Solutions.zh-CN.md)：题目页面上的题解。
- [自测](Self-Evaluation.zh-CN.md)：NOI / OI 比赛中的隐藏预测试。
- [题单与讨论](Study-Lists-and-Discussions.zh-CN.md)：个人题单与讨论管理。

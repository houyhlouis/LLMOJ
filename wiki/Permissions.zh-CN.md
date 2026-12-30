# 权限

简体中文 | [English](Permissions.md) | [Wiki 首页](Home.md)

本页说明 LLMOJ 站点上谁可以做什么，以及多条规则同时适用时以哪条为准。所有规则都由服务器检查；在浏览器中隐藏按钮从来不是保护手段。

## 权限的层次

| 层次 | 在哪里设置 | 管什么 |
| --- | --- | --- |
| 站点管理员 | 安装器创建的 `admin` 账号（以及[从旧版 LibreOJ 迁移](Environment.zh-CN.md#从旧版-libreoj-迁移)来的管理员）；没有网页能把人设为管理员 | 一切。只有管理员可以修改其他用户的权限和特权。 |
| 权限规则 | **权限管理**（`/permissions`，仅管理员） | 对每个用户的每项权限设置**允许**或**拒绝**，权限见[下表](#全部权限) |
| 特权 | 用户的**特权**页，由管理员修改 | 七项较早的、范围较大的特权：编辑首页、管理用户、管理用户组、管理题目、管理比赛、管理讨论、跳过人机验证 |
| 对象自身的规则 | 题目或讨论的**权限**设置、它的所有者、是否公开，以及站点的 [`preference.security`](Backend-Configuration.zh-CN.md#preferencesecurity) 设置 | 谁可以打开、编辑、删除或共享这一道题目或这一个讨论 |
| 用户组 | **用户组**（`/groups`） | 可以与之共享题目或讨论的一组用户 |
| 团队 | 团队自己的页面（见[团队](Teams.zh-CN.md)） | 团队的私有题目、比赛、讨论和文件 |

## 以哪条规则为准

每次检查时，按顺序第一条适用的规则决定结果：

1. **管理员**：允许。
2. **针对该用户、该权限的权限规则**：**允许**即允许，**拒绝**即拒绝，不论对象自身的规则、用户组或团队角色如何。
3. **授予了该权限的特权**（例如编辑任意题目时的**管理题目**）：允许。
4. **默认值**：
   - 针对某一道题目、某一个讨论、比赛或团队资源的操作，由该对象自身的规则决定：所有者、是否公开、与哪些用户和用户组共享、团队的权限，以及站点的 `preference.security` 设置；
   - 其他操作（访问站点、提交、创建比赛等），按[下表](#全部权限)中的默认值。

有些操作需要多项权限，每一项都要通过：任何题目页都先需要**查看题目**；编辑题目也需要能查看它；团队资源既需要团队授权，也需要站点权限。

**详细权限管理**只属于管理员：任何规则或特权都不能授予。在**权限管理**页所做的修改会记入审计日志（`user.set_permissions`）。

- **个人主页活动日历：** `user/getUserDetail` 在查看者请求的 IANA 时区下使用应用内时区规则计算 377 天练习提交活动，不依赖 MariaDB 命名时区表。`activityAvailable: false`（`submissionCountPerDay` 为 `[]`）表示所请求的时区或日历不可用；正常的无提交记录返回 `activityAvailable: true` 及 377 个 0。
- **审计日志（`user/queryAuditLogs`）：** 普通用户可查阅本人记录，持有 `ManageUser` 特权者可查阅其他用户或全部账号（同时传 `userId` 与 `username` 时须一致）。列表摘要不含题面正文、回复内容或详细变更载荷；仅站点管理员可在相关对象仍可见时（`canViewDetails: true`）通过 `detailId`（配合 `takeCount: 1`，不传偏移或游标）按需读取单条 `details`。非管理员看到的审计对象引用不包含比赛成绩或他人的隐藏回复。
- **评测能力接口：** `capacity/hint` 面向已登录且具 `ViewSite` 权限的用户；`capacity/status` 仅限站点管理员调用（未授权均返回 HTTP 403）。
- **Hack 列表：** `hack/list` 仅统计并展示查看者当前仍有权查看的目标提交。
- **幂等创建：** 通过 `operationId` 重放讨论、回复、团队、比赛或手动 AI 任务的创建请求时，仍会重新校验对原记录的当前访问权限。

## 示例

**与用户组共享隐藏题目。** Bob 创建了一道题目，它是隐藏的。他在题目的**权限**中给用户组 *Setters* 读取权限。*Setters* 的成员 Carol 可以打开它；不在该组的 Dave 不能。

- 管理员为 Carol 设置**拒绝** **查看未公开题目**：即使她的用户组有权限，她也不能再打开这道题。
- 管理员为 Erin 设置**允许** **查看未公开题目**：她可以打开所有隐藏题目，不论是否与她共享。

**编辑公开题目。** 设置 `preference.security.allowNonPrivilegedUserEditPublicProblem: false` 时，题目公开后 Bob 就不能再编辑它，所在用户组有写权限的用户也不能。为 Bob 设置**允许** **编辑自己的题目**后，他又可以编辑自己的题目，不论是否公开；**允许** **编辑所有题目**则让用户可以编辑任何自己能打开的题目。

**特权与规则。** Frank 有**管理题目**特权，因此可以打开、编辑、删除所有题目，并修改它们的权限和公开状态。管理员为他设置**拒绝** **删除所有题目**：其他能力都保留，但他不能删除别人的题目。

**团队权限与站点规则。** Grace 在她的团队中有**题目管理**团队权限，因此团队允许她编辑团队题目。站点对她**拒绝** **编辑所有题目**：她仍可编辑自己创建的团队题目，但不能编辑其他成员的。站点级的**拒绝**在团队内始终有效，而**默认**不会给予团队允许范围之外的任何能力。站点权限**管理全部团队及私人资源**让站点工作人员可以打开所有团队的私有资源。

**为单个用户关闭某项功能。** **拒绝** **提交题目**会让用户在任何地方（包括比赛中）都不能提交；**拒绝** **访问站点**会让用户除登录和退出外什么都不能做。

## 用户组

- **创建用户组**默认关闭：用户需要该权限的**允许**规则，或**管理用户组**特权。
- 用户组的管理员可以添加和移除成员。重命名或删除用户组、指定其管理员，需要**管理用户组**。
- 题目或讨论的**权限**对话框可以把它共享给用户和用户组，并给予读取或写入权限。只会列出、也只接受编辑者能看到的用户组。
- 团队有自己的分组，只在团队内部使用（见[团队](Teams.zh-CN.md)）。它们不会出现在站点级的权限对话框中，团队资源也不能通过它们共享到团队之外。

## 全部权限

“登录用户”是没有规则时登录用户的默认值；“访客”是未登录者可以做的事。针对某个对象的操作，默认值把决定交给该对象自身的规则（见[以哪条规则为准](#以哪条规则为准)）：例如**查看未公开题目**默认“拒绝”，但隐藏题目的所有者和被共享者仍能打开它。

| 分类 | 权限 | 键名 | 登录用户 | 访客 |
| --- | --- | --- | --- | --- |
| 站点 | 访问站点 | `ViewSite` | 允许 | 允许 |
| 用户与用户组 | 查看用户及排名 | `ViewUsers` | 允许 | 允许 |
| 用户与用户组 | 编辑自己的资料 | `EditOwnProfile` | 允许 | 拒绝 |
| 用户与用户组 | 查看用户隐私资料 | `ViewPrivateUserInfo` | 拒绝 | 拒绝 |
| 用户与用户组 | 创建用户组 | `CreateGroup` | 拒绝 | 拒绝 |
| 题目 | 查看题目 | `ViewProblem` | 允许 | 允许 |
| 题目 | 查看未公开题目 | `ViewHiddenProblem` | 拒绝 | 拒绝 |
| 题目 | 创建题目 | `CreateProblem` | 允许 | 拒绝 |
| 题目 | 编辑自己的题目 | `EditOwnProblem` | 允许 | 拒绝 |
| 题目 | 编辑所有题目 | `EditAnyProblem` | 拒绝 | 拒绝 |
| 题目 | 删除自己的题目 | `DeleteOwnProblem` | 允许 | 拒绝 |
| 题目 | 删除所有题目 | `DeleteAnyProblem` | 拒绝 | 拒绝 |
| 题目 | 管理题目访问权限 | `ManageProblemPermissions` | 拒绝 | 拒绝 |
| 题目 | 设置题目公开状态与编号 | `ManageProblemVisibility` | 拒绝 | 拒绝 |
| 题目 | 管理题目标签 | `ManageProblemTags` | 拒绝 | 拒绝 |
| 题目 | 读取题目测试数据 | `ReadProblemData` | 拒绝 | 拒绝 |
| 题目 | 编辑题目数据和评测设置 | `EditProblemData` | 允许 | 拒绝 |
| 题目 | 下载题目附件 | `DownloadProblemAttachments` | 允许 | 允许 |
| 提交与评测 | 提交题目 | `SubmitProblem` | 允许 | 拒绝 |
| 提交与评测 | 查看提交记录 | `ViewSubmission` | 允许 | 允许 |
| 提交与评测 | 读取所有提交代码 | `ReadAnySubmissionCode` | 拒绝 | 拒绝 |
| 提交与评测 | 通过后读取公开提交代码 | `ReadCodeAfterAccepted` | 拒绝 | 拒绝 |
| 提交与评测 | 重新评测提交 | `RejudgeSubmission` | 拒绝 | 拒绝 |
| 提交与评测 | 删除提交 | `DeleteSubmission` | 拒绝 | 拒绝 |
| 提交与评测 | 作废作弊提交（Fake） | `FakeSubmission` | 拒绝 | 拒绝 |
| 提交与评测 | 在已启用的 NOI / OI 比赛中使用预测试自评测 | `CreateSelfEval` | 允许 | 拒绝 |
| Hack | 查看 Hack 记录 | `ViewHack` | 允许 | 允许 |
| Hack | 发起 Hack | `CreateHack` | 允许 | 拒绝 |
| Hack | 管理全部 Hack 与参考程序、校验器 | `ManageHack` | 拒绝 | 拒绝 |
| 团队 | 查看团队 | `ViewTeam` | 允许 | 允许 |
| 团队 | 创建团队 | `CreateTeam` | 允许 | 拒绝 |
| 团队 | 管理全部团队及私人资源 | `ManageTeams` | 拒绝 | 拒绝 |
| 讨论与题解 | 查看讨论与题解 | `ViewDiscussion` | 允许 | 允许 |
| 讨论与题解 | 发布讨论与题解 | `CreateDiscussion` | 允许 | 拒绝 |
| 讨论与题解 | 编辑自己的讨论 | `EditOwnDiscussion` | 允许 | 拒绝 |
| 讨论与题解 | 编辑所有讨论 | `EditAnyDiscussion` | 拒绝 | 拒绝 |
| 讨论与题解 | 删除自己的讨论 | `DeleteOwnDiscussion` | 允许 | 拒绝 |
| 讨论与题解 | 删除所有讨论 | `DeleteAnyDiscussion` | 拒绝 | 拒绝 |
| 讨论与题解 | 回复讨论 | `ReplyDiscussion` | 允许 | 拒绝 |
| 讨论与题解 | 为讨论添加表情 | `ReactDiscussion` | 允许 | 拒绝 |
| 讨论与题解 | 编辑自己的回复 | `EditOwnReply` | 允许 | 拒绝 |
| 讨论与题解 | 管理所有讨论回复 | `ManageDiscussionReplies` | 拒绝 | 拒绝 |
| 比赛 | 查看比赛 | `ViewContest` | 允许 | 允许 |
| 比赛 | 查看未公开比赛 | `ViewHiddenContest` | 拒绝 | 拒绝 |
| 比赛 | 创建比赛 | `CreateContest` | 拒绝 | 拒绝 |
| 比赛 | 编辑自己管理的比赛 | `EditContest` | 允许 | 拒绝 |
| 比赛 | 参加比赛 | `ParticipateContest` | 允许 | 拒绝 |
| 比赛 | 查看比赛榜单 | `ViewContestScoreboard` | 允许 | 允许 |
| 比赛 | 查看隐藏或封榜数据 | `ViewHiddenContestScoreboard` | 拒绝 | 拒绝 |
| 比赛 | 导出比赛结果 | `ExportContest` | 拒绝 | 拒绝 |
| 题单与总结 | 管理自己的比赛总结 | `ManageSummaries` | 允许 | 拒绝 |
| 题单与总结 | 创建与管理自己的私人题单 | `ManageStudyLists` | 允许 | 拒绝 |
| AI | 配置自己的AI与搜索API | `ManageAiConfiguration` | 允许 | 拒绝 |
| AI | 使用AI题目辅助功能 | `UseAi` | 允许 | 拒绝 |
| AI | 使用AI生成测试数据 | `GenerateTestdata` | 允许 | 拒绝 |
| AI | 一键导入题目 | `ImportProblem` | 允许 | 拒绝 |
| 管理特权 | 管理注册审核（含拒绝后批准） | `ManageRegistrationReviews` | 拒绝 | 拒绝 |
| 管理特权 | 详细权限管理（仅管理员） | `ManagePermissions` | 拒绝 | 拒绝 |

**AI 分步出题权限。** 每项分步 AI 操作只检查所选范围实际需要的权限（见 [AI](AI.zh-CN.md#权限与任务)）：创建私有草稿（`import`）需要 `UseAi`、`ImportProblem` 和 `CreateProblem`；创建草稿后编辑或附加 ZIP 另需 `ViewSite`、`ViewProblem` 和 `EditOwnProblem`；以本站题目包作为来源导入另需题目包级别的 `CreateProblem`、`EditOwnProblem` 和 `EditProblemData`；添加标签需要 `ManageProblemTags`；编写题解需要 `CreateDiscussion`；生成测试数据（`complete`、`testdata`）需要 `GenerateTestdata` 和 `EditProblemData`。

**读取题目测试数据**（`ReadProblemData`）取决于测试数据的来源：普通手动创建的公开题目在没有规则时，能打开题目的人（包括访客）都能读取；对于私有 AI 导入或 AI 生成的测试数据（`problem.privateTestData`），仅凭查看权限不足以读取，必须有显式的 `ReadProblemData` **允许**规则或 `Modify` 权限。显式的 `ReadProblemData` **拒绝**规则始终优先，覆盖所有编辑题目的权限（`Modify` 和 `EditProblemData`），同样适用于查看 AI 任务失败记录、重放已保存的失败以及获取失败文件的下载链接（每次生成链接前都会重新检查；所有者的下载链接有效期为 120 秒）；被拒绝的编辑者仍可打开自己的 AI 任务页（查看状态、时间、计数、题解、翻译建议，执行取消和普通重试），但数据、程序、检查结果、失败详情、候选面板、用量详情与诊断导出会被省略（`testDataWithheld: true`）。无权查看测试数据的用户仍会收到展示与提交所需的公开评测设置（限制、`fileIo`、`runSamples`、子任务与测试点结构、已公开的 grader 别名，以及仅针对 `SubmitAnswer` 的 `userOutputFilename`），但不会看到私有文件路径或生成配方。查看提交的源码和原始详情同样需要站点权限**查看提交记录**（`ViewSubmission`），比赛管理者和参赛选手也不例外；比赛内受限反馈的规则保持不变。豁免未完成的 AI 候选分数对比需要任务所有者同时具备 `UseAi`、`GenerateTestdata`、题目 `Modify`、`EditProblemData` 以及 **管理题目**（`ManageProblem`）特权；豁免及其原因会随批准原子写入 `ai.candidate.approve` 审计日志（不含提交编号、代码和成绩）。**删除自己的题目**和**删除所有题目**用于授权**归档或删除** / **恢复或删除**操作（查看关联记录汇总、归档、恢复与永久删除，所有者同时受 `preference.security.allowOwnerDeleteProblem` 约束）；团队政策仍会拒绝全局删除，团队管理者也不例外。题库中的**仅显示已归档题目**筛选向可查看未公开题目的管理者开放，普通登录用户也可在限定自己为拥有者时筛选。上传或导入可迁移的[题目包](Problem-Authoring.zh-CN.md#7-导出与导入题目包)需要**管理题目**特权或**创建题目**（`CreateProblem`）的显式**允许**规则，并同时具备 `EditOwnProblem` 和 `EditProblemData`（仅开启 `preference.security.allowEveryoneCreateProblem` 不能导入题目包）。私人题单、比赛总结和 AI 密钥只属于其所有者：任何规则或特权都不能向他人开放。

## 另见

- [团队](Teams.zh-CN.md)：团队权限、团队分组和团队资源。
- [新用户注册审核](Registration-Approval.zh-CN.md)：**管理注册审核**。
- [Fake 处罚](Submission-Moderation.zh-CN.md)：**作废作弊提交（Fake）**。
- [AI](AI.zh-CN.md#权限与任务)：AI 相关权限。
- [后端配置](Backend-Configuration.zh-CN.md#preferencesecurity)：`preference.security` 默认值。

# LLMOJ

简体中文 | [English](README.en.md)

**LLMOJ 是基于 LibreOJ 的在线评测系统，适用于算法竞赛、日常训练和 AI 辅助出题。** 它集题库、比赛、评测和权限管理于一体，并提供整理题面、翻译、查找题目出处和生成测试数据等 AI 功能。

[项目仓库](https://github.com/houyhlouis/LLMOJ) · [使用文档](wiki/Home.md) · [AI 配置](wiki/AI.zh-CN.md) · [分布式评测](wiki/Distributed-Judging.zh-CN.md) · [问题反馈](https://github.com/houyhlouis/LLMOJ/issues)

## 功能

### 题库、比赛与社区

- 中英文界面，浏览器内代码编辑器（手机窄屏自动提供原生纯文本编辑器）；题库管理、测试数据 ZIP 与[题目包](wiki/Problem-Authoring.zh-CN.md#7-导出与导入题目包)断点续传、题单、讨论和提交记录。
- [比赛赛制](wiki/Contest-Rules.zh-CN.md)：NOI / OI、IOI、ICPC 和严格 IOI（每个子任务取历次提交的最高分），支持排行榜、持久化及可选开启的[待确认比赛重测](wiki/Contest-Rules.zh-CN.md#待确认的比赛重测)，以及可选开启的内置[提问与公告](wiki/Contest-Rules.zh-CN.md#提问与公告)。比赛结束后，没赶上的人可以[虚拟参赛](wiki/Contest-Rules.zh-CN.md#虚拟参赛)；比赛题目页会在浏览器中保存代码草稿。
- 用户、用户组和细粒度权限：题目与讨论可单独授权，比赛和管理功能可分别授予。
- [私人团队](wiki/Teams.zh-CN.md)：在个人主页的“我的团队”中通过团队编号加入，不公开团队列表；团队内有分组与权限、题库、比赛、题单作业、讨论和共享文件（共 10 GiB，大文件自动分块上传）。
- [题解](wiki/Solutions.zh-CN.md)：在题目页内阅读和撰写，也可由 AI 生成。
- [Hack](wiki/Hacks.zh-CN.md)：在提交详情页用反例挑战一份提交；成功后该提交成绩作废，证据保留。
- [自测（Self Eval）](wiki/Self-Evaluation.zh-CN.md)：NOI / OI 比赛可选开启，选手用隐藏的预测试数据检验程序，不计正式成绩，默认每人全场 30 次。
- [Fake 处罚](wiki/Submission-Moderation.zh-CN.md)：作弊提交的成绩归零并同步更新统计，代码和评测记录作为证据保留。
- 注册方式可在“网站管理”中切换为开放、[审核](wiki/Registration-Approval.zh-CN.md)或关闭，保存即生效；审核工作可委派给其他用户。
- [两步验证](wiki/Two-Factor-Sign-In.zh-CN.md)：支持验证器应用和通行密钥（Passkey）。

### 评测

- 支持 C/C++、Python、Java 等 12 种语言，以及传统题、交互题、通信题和提交答案题。
- 沙箱基于 LibreOJ 的 `simple-sandbox` 与原版 rootfs：独立的进程、文件系统和网络环境，cgroup 资源限制，以及拒绝危险系统调用的过滤器。
- 评测任务保存在数据库中，后端或评测机重启都不会丢失提交；修改题目不会影响已在排队的提交，重测前的结果会保留。
- 可由本机评测，也可接入多台[远程评测机](wiki/Distributed-Judging.zh-CN.md)；每台使用独立密钥，可在“评测机”页面暂停派发任务（排空）以便维护。

### AI 辅助出题

- **题面与题解：** 先创建私有草稿，按需勾选出处查找、翻译（补全缺失内容或仅查看建议）、标签、难度和双语题解；本站格式题面无需调用模型即可识别。管理员启用后，也可从 AtCoder、Codeforces、洛谷、QOJ、UOJ 的题目链接无模型读取并预览后导入。
- **出处查找：** 结合搜索结果和语义比对，帮助找到题目的原始出处（相似题目不证明出处）。
- **测试数据：** 传统题先用独立的参考算法对拍至少 64 组小数据，再用另一份正解交叉检验全部数据，并要求预先准备的错误或低效程序确实被数据卡掉；通过验证的数据先私有暂存并原子生效，也可设为[等待出题人审核](wiki/AI.zh-CN.md#审核生成的测试数据)并运行私有影子分数对比后再启用。交互题和通信题通过模拟交互协议检验。
- **任务管理：** 导入和出题前先检查预览权限、范围、公开文件与预计生成次数，再确认启动；重试前预览步骤与模型调用、按角色查看用量、查看进度、取消或重试；写入题目前会重新检查权限和题目是否已被修改。
- **自备服务：** 用户填写自己的模型与搜索服务（Tavily / MCP），API Key 加密保存。站点管理员在**站点管理** → **AI 地址**中批准账号可用的地址，也可以只允许已批准的地址；内网和本机地址需要其批准（或在服务器上用 `HYHOJ_AI_PRIVATE_HOSTS` 开放）。
- **站点限制：** 管理员可以暂停全站的 AI，并限制每个账号 24 小时内的 token 数和请求数、每个任务的请求数，以及同时进行的 AI 请求数。每个请求在发出前都会经过检查。

AI 生成的内容需要人工审核。模型和搜索请求总是由后端发出。验证标程和生成测试数据时，AI 写出的程序（标程、生成器、校验器、检查器）在沙箱中运行：完整安装（`all`）由本机评测机通过本机 AI 执行器运行；仅网站安装（`web`）则交给判题协议 9 及以上的远程评测机。详见 [AI 文档](wiki/AI.zh-CN.md)和[分布式评测](wiki/Distributed-Judging.zh-CN.md#ai)。

开启新引擎和助手（由管理员逐步开放）后，在使用模拟服务商的对比中，生成测试数据的耗时为之前版本的 42%，词元数为之前版本的 61%。详见 [2026 年 12 月的变化前后的 AI 任务](wiki/Capacity.zh-CN.md#2026-年-12-月的变化前后的-ai-任务)。

## 安装

### 环境要求

| 项目 | 要求 |
| --- | --- |
| 系统 | Ubuntu 24.04 / 26.04，amd64 或 arm64（见 [ARM64 服务器](wiki/ARM64.zh-CN.md)），虚拟机或物理机；实际测试过的组合见[已测试的平台](wiki/Installation.zh-CN.md#已测试的平台) |
| 处理器与内存 | 至少 2 个逻辑 CPU；每个评测执行槽需 256 MiB 内存；编译构建建议 8 GiB 内存 |
| 磁盘 | 完整安装至少 30 GiB 可用空间（建议 40 GiB），仅网页模式至少 10 GiB |
| 其他 | systemd 254 以上、cgroup v2；能访问软件源、GitHub 和构建依赖的下载源 |

在服务器上运行中文安装脚本：

```bash
curl -fsSL https://raw.githubusercontent.com/houyhlouis/LLMOJ/main/install.zh-CN.sh -o /tmp/llmoj-install.zh-CN.sh && \
  sudo bash /tmp/llmoj-install.zh-CN.sh --repository houyhlouis/LLMOJ
```

脚本会依次询问部署模式、端口、域名、站点名称、安装目录和 Docker 源，然后安装依赖、构建程序并配置服务。完整模式还要构建评测用的 rootfs，首次安装需要较长时间下载和编译。

默认安装在 `/opt/LLMOJ`，网站监听 `0.0.0.0:80`，用浏览器访问 `http://服务器IP` 即可。自定义端口、镜像源、无人值守安装和指定版本见[安装教程](wiki/Installation.zh-CN.md)。

完整模式会询问评测执行槽的数量（可同时运行的评测程序数），默认值为“逻辑 CPU 数减 1”与“内存 MiB ÷ 256”中较小的一个。例如 3 个 CPU、512 MiB 内存时为 2 个槽；只有 1 个 CPU 或内存不足 256 MiB 时无法本机评测，请使用仅网页模式。安装后调整槽数请用[扩缩容脚本](wiki/Judge-Configuration.zh-CN.md)。

### 安装之后

1. **登录管理员账号：** 安装完成时，终端会显示用户名 `admin` 和随机密码，它们也保存在安装目录下的 `config/admin-credentials.json`（仅 root 可读）。首次登录后请修改密码；重新运行安装脚本不会重置密码。
2. **开始使用：** 创建用户、分配权限、添加题目，提交一个简单程序确认评测正常，再按需创建题单或比赛。
3. **配置 AI：** 拥有 AI 配置权限的用户填写自己的服务地址、模型和 API Key，并测试连接。本项目不提供共享的 Key 或付费服务。

公网访问请配置 [HTTPS](wiki/HTTPS.zh-CN.md)，并在防火墙或云安全组中放行网站端口；安装脚本不会修改防火墙。

## 升级

已用一键脚本安装的实例可以这样升级：

```bash
curl -fsSL https://raw.githubusercontent.com/houyhlouis/LLMOJ/main/upgrade.zh-CN.sh -o /tmp/llmoj-upgrade.zh-CN.sh && \
  sudo bash /tmp/llmoj-upgrade.zh-CN.sh --prefix /opt/LLMOJ
```

升级脚本先检查兼容性，在临时目录中构建新版本并备份，经确认后才切换版本；账号、题库、API Key、配置和评测槽数都会保留。加上 `--plan` 可以只做检查、不做任何修改。升级前请暂停新提交，并等待本机和远程评测机以及 AI 任务完成。不兼容的依赖、运行环境或数据库变更会被拒绝，因此不保证能从任意旧版本直接升级。参数和回滚方法见[升级教程](wiki/Upgrade.zh-CN.md)；各项功能带来的数据库修改见[功能升级](wiki/Community-Upgrade.zh-CN.md)。

## 部署模式

| 模式 | 内容 |
| --- | --- |
| `--role all`（默认） | 网站、存储、本机评测和本机 AI 执行器；可再接入远程评测机分担评测 |
| `--role web` | 只有网站和存储，不构建 rootfs；提交由远程评测机评测，AI 任务的程序也在远程评测机上运行 |

两种模式都能用 AI 生成测试数据和验证标程。`web` 站点需要至少一台判题协议 9、声明质量策略 2 和回执版本 1 的远程评测机（当前版本的评测机都满足），并有两个或更多任务线程；旧版评测机仍会评测提交，但不会收到 AI 运行任务。`all` 站点可用 `LLMOJ_AI_EXECUTION` 选择在哪里运行。架构图、评测机注册和部署步骤见[分布式评测](wiki/Distributed-Judging.zh-CN.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [安装教程](wiki/Installation.zh-CN.md) · [Docker 源](wiki/Docker-Sources.zh-CN.md) | 安装参数、镜像源、服务管理与重试 |
| [分布式评测](wiki/Distributed-Judging.zh-CN.md) · [远程评测机](wiki/Remote-Judge.zh-CN.md) · [评测机配置](wiki/Judge-Configuration.zh-CN.md) | 架构、评测机接入、沙箱与容量 |
| [注册审核](wiki/Registration-Approval.zh-CN.md) · [两步验证](wiki/Two-Factor-Sign-In.zh-CN.md) · [升级](wiki/Upgrade.zh-CN.md) | 注册设置、登录安全、升级与回滚 |
| [比赛赛制](wiki/Contest-Rules.zh-CN.md) · [Hack](wiki/Hacks.zh-CN.md) · [自测](wiki/Self-Evaluation.zh-CN.md) | 计分规则、Hack、自测、代码草稿与虚拟参赛 |
| [出题指南](wiki/Problem-Authoring.zh-CN.md) · [权限](wiki/Permissions.zh-CN.md) · [题单与讨论](wiki/Study-Lists-and-Discussions.zh-CN.md) | 各类题目的出题方法、谁可以做什么、题单与讨论管理 |
| [AI 功能](wiki/AI.zh-CN.md) · [HTTPS](wiki/HTTPS.zh-CN.md) | 模型配置、执行环境、加密访问 |
| [开发说明](README-DEVELOPMENT.zh-CN.md) · [本地开发](wiki/Development.zh-CN.md) · [API](wiki/API.zh-CN.md) · [源码包](deploy/SOURCE-PACKAGE.zh-CN.md) | 构建、测试、一次性的本地环境、使用 API 与源码发布范围 |

完整文档见 [中文 Wiki](wiki/Home.md) / [English Wiki](wiki/Home.en.md)。

## 许可与致谢

本项目基于 LibreOJ，主体代码采用 [MIT](LICENSE) 许可，并保留上游的版权和许可声明。感谢 LibreOJ 及各开源组件的贡献者。第三方组件和 rootfs 配方遵循各自的许可，详见[第三方声明](THIRD_PARTY_NOTICES.md)。

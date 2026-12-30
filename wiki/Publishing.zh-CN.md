# 发布源码与 Wiki

简体中文 | [English](Publishing.md) | [Wiki 首页](Home.md)

以下步骤供仓库维护者使用。LLMOJ 的打包工具不会创建仓库、推送 Git 或发布 Release，这些需要你自己完成。

提交到仓库不会改变正在运行的站点。要在服务器上安装新版本，请在修改上传到 GitHub 之后使用[升级器](Upgrade.zh-CN.md)。

## 用 GitHub Desktop 应用更新包

只含修改文件的更新包需要覆盖到完整的仓库副本上：

1. 在 GitHub Desktop 中打开 `houyhlouis/LLMOJ` 的本地仓库，先获取最新的远程修改。
2. 把更新包解压到仓库根目录，保留其中的路径（`apps`、`packages`、`deploy`、`wiki`、`.github` 等）。更新包中没有的文件保持不变。
3. 在 **Changes** 中确认只修改了预期的文件，填写摘要、提交，然后 **Push origin**。不要提交 ZIP 文件本身，也不要提交任何服务器配置。
4. 等 GitHub Actions 检查通过后再升级服务器。

更新包不是完整的源码，不能单独安装。

## 发布 GitHub Wiki

仓库中的 `wiki/` 目录可以在 GitHub 上作为普通文档阅读。**Wiki** 标签页则是另一个仓库 `https://github.com/houyhlouis/LLMOJ.wiki.git`，向主仓库提交不会更新它。

第一次使用时，在仓库的 **Settings** 中启用 Wiki，并在 GitHub 上创建第一个页面，然后克隆：

```bash
git clone https://github.com/houyhlouis/LLMOJ.wiki.git ~/llmoj-wiki
```

（在 GitHub Desktop 中使用 **File → Clone Repository → URL**。如果 Desktop 不接受 Wiki 地址，请用上面的命令克隆，再通过 **File → Add Local Repository** 添加。）

发布时，把主仓库中的页面导出到 Wiki 仓库，检查修改后推送：

```bash
cd /path/to/LLMOJ
python3 deploy/export-wiki.py --repository houyhlouis/LLMOJ --output ~/llmoj-wiki
cd ~/llmoj-wiki
git diff
git add -- '*.md'
git commit -m "Update documentation"
git push
```

导出脚本只写入 Markdown 文件：不运行 Git，也不联网。它会把页面之间的链接转换为 Wiki 链接，并生成中文在前的双语侧栏 `_Sidebar.md`。`Home` 是中文首页，`Home.en` 是英文首页；保留 `Home.zh-CN` 是为了让旧链接仍然可用。同名页面会被替换，因此推送前请检查 `git diff`；只存在于 Wiki 中的页面会保留。

**检查 Wiki 是否一致。** `wiki/` 改变时，GitHub Wiki 不会自动更新。发布前后，请把它与本仓库的页面比较：

```bash
cd /path/to/LLMOJ
python3 deploy/export-wiki.py --compare ~/llmoj-wiki
```

它会导出到临时目录，列出 Wiki 中缺少的、多出的和内容不同的页面，并忽略导出脚本改写的链接和换行符的差异。两者一致时退出码为 0，不一致时为 1（参数错误时为 2）；它不会修改任何文件，也不联网，所以请先对 Wiki 克隆执行 `git pull`。分叉仓库请加上 `--repository OWNER/REPO`。

如果更新包中已经包含导出好的 Wiki 页面，请把其导出目录**内部**的 `.md` 文件复制到 Wiki 仓库根目录，不要放进 `wiki/` 子目录，也不要覆盖其中的 `.git`。

参见 GitHub 关于[本地编辑 Wiki](https://docs.github.com/en/communities/documenting-your-project-with-wikis/adding-or-editing-wiki-pages) 和[用 GitHub Desktop 克隆](https://docs.github.com/en/desktop/adding-and-cloning-repositories/cloning-and-forking-repositories-from-github-desktop)的说明。

## 发布改动时的检查

LLMOJ 不创建发布版本，也不使用版本标签。安装器和升级程序都使用 `main`，因此推送到 `main` 的内容就是用户安装的内容（用 `--ref 完整提交SHA` 可以选择其他提交）。

推送涉及安装器的改动之前，请在全新的 Ubuntu 服务器上测试两个安装器（`install.sh` 和 `install.zh-CN.sh`）：`all` 和 `web` 模式、自定义端口、默认和自定义 Docker 源、第一个管理员以及远程评测机。推送之后，请检查：

1. 该提交已通过 CI：**Code**（它还会对解压后的源码包进行构建、类型检查和代码检查，并检查文档中写的协议版本与代码一致）、两种架构的 **Native**，以及改动了软件包清单、锁文件或依赖审计时的 **Dependencies**。只改动 Markdown 文档的推送会跳过 **Native**；需要时请手动运行 `ci.yml`（见[测试](../README-DEVELOPMENT.zh-CN.md#测试)）。手动运行 `ci.yml` 并传入 `-f baseline=COMMIT` 时，CI 运行 `judging-benchmark` 和 `ai-benchmark` 对比矩阵而不执行常规测试作业（见[容量](Capacity.zh-CN.md#两个版本的评测配对对比)与[AI 执行配对对比](Capacity.zh-CN.md#ai-执行配对对比)）。
2. 已发布的 Wiki 一致：`python3 deploy/export-wiki.py --compare ~/llmoj-wiki` 的退出码为 0（不是 0 时请先发布页面）。

## 从源码包创建新仓库

如果要在新仓库中发布 LLMOJ，请先从目标版本的 Git 检出副本生成干净的源码包。它只包含 Git 跟踪的文件（包括来自子模块的 testlib），不包括旧的 `.git`、`runtime`、`data`、日志、真实配置或密钥；加上 `--include-untracked` 还会包含 Git 没有跟踪、也没有忽略的文件，汇总信息会说明使用了哪种选择方式。该工具不会覆盖已有的压缩包，必要时请换一个文件名。

`/opt/LLMOJ` 这样的已安装副本没有 `.git`，工具无法在那里判断哪些是源码。在那里运行它也可以：它不会写入任何文件，而是根据安装和升级记录（回滚之后同样适用）判断已安装的版本，并输出把这个提交连同子模块克隆到新目录、再生成源码包的命令。如果无法判断版本（例如文件被修改过），请向安装站点的人索取对应版本的检出副本。对于检出副本：

```bash
cd ~/llmoj-checkout
python3 deploy/prepare-github.py --archive release/llmoj-source.tar.gz
sha256sum release/llmoj-source.tar.gz
mkdir -p ~/llmoj-publish
tar -xzf release/llmoj-source.tar.gz -C ~/llmoj-publish
cd ~/llmoj-publish/LibreOJ
```

压缩包中是一个 `LibreOJ/` 目录，其中包括根目录的 `upgrade.sh`、`upgrade.zh-CN.sh` 和共享的代码检查规则 `eslint.airbnb-base.mjs`。该工具会检查源码包是否完整：Git 跟踪的每个文件要么在包中，要么属于某条已命名的排除规则（见[源码包](https://github.com/houyhlouis/LLMOJ/blob/main/deploy/SOURCE-PACKAGE.zh-CN.md)）；如果某个被跟踪的文件两者都不是（例如仓库根目录新增的文件），工具会停止，不生成源码包。testlib 及其许可证作为普通文件包含在内：请原样提交，这样 GitHub 的下载快照可以直接安装；不要把这个目录改回子模块链接。`.gitmodules` 仍然记录 testlib 的来源。

`deploy/release-manifest.json` 是构建时生成的文件，不进入 Git 也不包含在源码包中：不要提交或打包它。安装器和升级器会在目标服务器上生成该文件（升级时写入暂存副本，使其随代码一起切换，回滚时恢复上一个版本的清单或其缺失状态）。它记录源码提交（从 GitHub 下载或从干净检出构建时）、源码树和归档的 SHA-256 摘要，以及构建产物的摘要（后端、前端离线清单，以及 `all` 安装上的本机评测程序），不包含任何密钥或文件路径。

在 GitHub 上创建一个空的**公开**仓库，不要自动生成 README 或许可证（匿名一键安装需要公开仓库）。把两份 README 和 Wiki 命令中的 `houyhlouis/LLMOJ` 替换为你的仓库路径，然后推送：

```bash
git init -b main
git add .
git diff --cached --stat
git commit -m "Initial LLMOJ source release"
git remote add origin https://github.com/houyhlouis/LLMOJ.git
git push -u origin main
```

请通过 GitHub CLI、凭据管理器或个人访问令牌登录；不要把令牌写进远程地址、脚本或文档。

## 许可证

LLMOJ 自身的源码采用 MIT 许可证，原版沙箱镜像配方采用 Unlicense。MinIO、数据库、编译器、字体等组件保留各自的许可证：发布本仓库不会改变它们的许可证，请保留所有许可证和版权声明。

沙箱镜像在安装时于每台服务器上构建；源码中不包含构建好的镜像、NOI Linux 镜像或站点数据。如果要把构建好的程序或沙箱镜像附加到 Release，请先检查各组件的声明、源码提供义务和再分发条款。

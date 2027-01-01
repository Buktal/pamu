# ADR 0007 · 工作区文件边界、本机 Git CLI、CodeView 预览与轻量内联编辑

- **Status**: Revised
- **Scope**: `core/runtime/src/workspace_files/`、`core/runtime/src/git/`、`apps/desktop/ui/components/code-view/`、`apps/desktop/ui/features/workspace/`
- **Context**: 须以低维护标准件保障路径安全、只读大文件预览性能、轻量内联文本编辑与文件树管理、防抖监听可靠性与本地 Git 并发写安全，重度编辑聚焦外部 IDE。

## Decision & Invariants

- **路径边界与全文检索**：`ignore` + `grep-searcher` 统一承接 `@` 引用、文件树懒加载、路径搜索与 Grep（`.hidden(false)` 覆盖 `.mcp.json`/`.env`）。Rust 路径校验分为两层：只读访问（文件树、文件预览、文档预览、`@` 检索、Grep）允许跟随指向本机非网络路径的 symlink 与 Windows NTFS Junction（以已访问 canonical 目录集防成环，拦截穿越与 SMB/UNC 网络共享路径）；文件树与全文检索默认跳过 `.git` 噪音目录，但显式只读预览或引用 `.git/config`、`.git/hooks/*` 等文件予以放行；破坏性写入、新建、重命名与删除操作严守不跟随越界链接（含 Win NTFS 尾点/尾空格、ADS、`GIT~1` 短名检查）。
- **预览、轻量内联编辑、文件树管理与外部 IDE**：右侧面板聚焦「文件树 + 全文检索 + 预览/轻量编辑 + Git Diff」。单文件与单文件 Diff 预览上限 **8 MiB**（流式限量读取，超限截首 **256 KiB** 并提示外部 IDE 打开）；PDF / DOCX / XLSX / XLS / PPTX 只读文档预览上限 **25 MiB**（`WORKSPACE_DOCUMENT_PREVIEW_MAX_BYTES`）。对未截断且严格落在工作区内的常规文本文件提供基于 CodeMirror 6 的轻量内联编辑（SHA-256 乐观并发 CAS 原子写与 BOM 保真；截断文件、`.git/*` 与符号链接/Junction 统一标记 `editable = false` 保持只读）。文件树支持内联新建、重命名与移入系统回收站（`trash` 库）。`preferredExternalEditor` 持久化首选编辑器，重度编辑仍交由外部 IDE；`workspaces` 持久化 `default_instance_id`/`default_model_id`/`default_permission_mode`。
- **预览缓存上界**：全局 `<= 64` 标签 LRU、`<= 32 MiB` 负载 LRU（淘汰非当前内容，选中重载，且不驱逐存在未保存草稿的标签）；串行读取队列 `<= 64` 项（关/淘汰即取消）。
- **本机 `git` CLI 与监听**：全部 Git 读写经公共 `process-wrap` 执行器调本机 `git` CLI（清洗 `GIT_DIR`/`GIT_WORK_TREE`，追加 `GIT_OPTIONAL_LOCKS=0`、`LANGUAGE=C`、`safe.bareRepository=explicit`、`core.longpaths=true`、`core.quotepath=false` 与 diff 护栏，并在 C-quoting 路径解析处做标准反转义）；`tempfile` + `lru` 替代手写临时索引与 LRU。`GitService` 文件/Diff/暂存/提交路径契约恒为经校验的 `repo_relative` POSIX 路径（禁依赖磁盘 `exists()` 启发式猜测归属）。支持单文件 stage/unstage、混合暂存 `stagedOnly` 子集提交（临时 `GIT_INDEX_FILE`）、提交历史浏览（`git log`）、`--amend`、独立分支删除、`discard`/`stash`/`fetch`/`pull`。`merge`/`cherry_pick`/`revert` 在无冲突时允许普通全量提交收尾（`MERGE_HEAD` 存在时放行零差异全 ours 提交并禁部分/临时索引子集提交，读取受 16 KiB 上限与非 symlink 校验约束并剥离 `#` 注释行的 `preparedCommitMessage`），`rebase`/`bisect` 在前后端两侧统一拒绝普通提交。仅对同仓库并发 `git` 写子进程做极短进程级串行（按 `git_common_dir` → `git_dir` 固定锁序协调防 `.git/index.lock` 冲突，并对瞬时 `.lock` 争用做有界退避重试），与 Agent 轮次完全解耦、互不阻塞。目录与 `.git` 监听合并至 `notify-debouncer-full`（`FileIdCache` 缝合 Win 重命名，外包 `MAX_WAIT_MS = 2000` 防饥饿），`git_dir`/`git_common_dir` 前缀经规范化与平台大小写对齐后仅过滤其一级子目录 `worktrees/`、`objects/`、`logs/` 与 `*.lock`（严禁扫描仓库祖先路径段吞没事件）；工作树变更在 Windows/macOS 复用同一受管防抖监听器做有界递归监听（O(1) 相对前缀过滤噪音并在 Worktree 删除前先停监听释句柄），Linux 不注册耗尽 `inotify` 的递归工作树监听而改用信号与可见面板刷新。
- **冲突一键交由 Agent**：Changes 面板冲突横幅、本地提交弹窗冲突告警与受管 Worktree 合并回分支预检冲突面板共用单源提示词构造与活跃线程空闲/可写守卫，将有界冲突文件列表一键派发至当前对话线程处理，不跨特性域直引并严守永不自动推送。
- **统一 `<CodeView>`**：文件与 Diff 共用 `@pierre/diffs`（`preferredHighlighter: "highlights"` + 共享 `WorkerPoolManager` 2–6 线程、30s 空闲回收、`tokenizeMaxLineLength: 1_000`，裁剪语言/主题子集）；超高行数设 `tokenizeMaxLength: 0` 回退纯文本虚拟化视图。

## Rejected & Trade-offs

- **Rejected**: 重度 IDE 级代码编辑器（LSP/调试/多文件重构）；`libgit2`/`gix`；手写 `.gitignore`/Win32 目录句柄 FFI。
- **Trade-off**: 轻量改动可直接在右侧预览完成并原子落盘，复杂跨文件重构或截断/只读文件修改仍跳外部 IDE（监听自动刷新）。

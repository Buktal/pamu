# ADR 0007 · 工作区文件边界、本机 Git CLI 与统一 CodeView 预览

- **Status**: Revised
- **Scope**: `core/runtime/src/workspace_files/`、`core/runtime/src/git/`、`apps/desktop/ui/components/code-view/`
- **Context**: 须以低维护标准件保障路径安全、只读大文件预览性能、防抖监听可靠性与本地 Git 并发写安全，重编辑聚焦外部 IDE。

## Decision & Invariants

- **路径边界与全文检索**：`ignore` + `grep-searcher` 统一承接 `@` 引用、文件树懒加载、路径搜索与 Grep（`.hidden(false)` 覆盖 `.mcp.json`/`.env`）。Rust 路径校验分为两层：只读访问（文件树、文件预览、文档预览、`@` 检索、Grep）允许跟随指向本机非网络路径的 symlink 与 Windows NTFS Junction（以已访问 canonical 目录集防成环，拦截穿越与 SMB/UNC 网络共享路径）；文件树与全文检索默认跳过 `.git` 噪音目录，但显式只读预览或引用 `.git/config`、`.git/hooks/*` 等文件予以放行；破坏性写入与删除操作严守不跟随越界链接（含 Win NTFS 尾点/尾空格、ADS、`GIT~1` 短名检查）。
- **纯只读预览与外部 IDE**：右侧面板聚焦「文件树 + 全文检索 + 只读预览 + Git Diff」。单文件与单文件 Diff 预览上限 **8 MiB**（流式限量读取，超限截首 **256 KiB** 并提示外部 IDE 打开）；PDF / DOCX / XLSX / XLS / PPTX 只读文档预览上限 **25 MiB**（`WORKSPACE_DOCUMENT_PREVIEW_MAX_BYTES`）；`preferredExternalEditor` 持久化首选编辑器；`workspaces` 持久化 `default_instance_id`/`default_model_id`/`default_permission_mode`。
- **预览缓存上界**：全局 `<= 64` 标签 LRU、`<= 32 MiB` 负载 LRU（淘汰非当前内容，选中重载）；串行读取队列 `<= 64` 项（关/淘汰即取消）。
- **本机 `git` CLI 与监听**：全部 Git 读写经公共 `process-wrap` 执行器调本机 `git` CLI（清洗 `GIT_DIR`/`GIT_WORK_TREE`，追加 `GIT_OPTIONAL_LOCKS=0`、`LANGUAGE=C`、`safe.bareRepository=explicit`、`core.longpaths=true` 与 diff 护栏）；`tempfile` + `lru` 替代手写临时索引与 LRU。支持单文件 stage/unstage、混合暂存 `stagedOnly` 子集提交（临时 `GIT_INDEX_FILE`）、`discard`/`stash`/`fetch`/`pull`。仅对同仓库并发 `git` 写子进程做极短进程级串行（防 `.git/index.lock` 冲突），与 Agent 轮次完全解耦、互不阻塞。目录与 `.git` 监听合并至 `notify-debouncer-full`（`FileIdCache` 缝合 Win 重命名，外包 `MAX_WAIT_MS = 2000` 防饥饿），忽略 `worktrees/`、`objects/`、`logs/`、`*.lock`。
- **统一 `<CodeView>`**：文件与 Diff 共用 `@pierre/diffs`（`preferredHighlighter: "highlights"` + 共享 `WorkerPoolManager` 2–6 线程、30s 空闲回收、`tokenizeMaxLineLength: 1_000`，裁剪语言/主题子集）；超高行数设 `tokenizeMaxLength: 0` 回退纯文本虚拟化视图。

## Rejected & Trade-offs

- **Rejected**: 内置代码编辑、CodeMirror 6、后端 CAS 写与前端未保存缓冲；`libgit2`/`gix`；手写 `.gitignore`/Win32 目录句柄 FFI。
- **Trade-off**: 修改源码或全局规则须跳外部 IDE 编辑保存（监听自动刷新）。

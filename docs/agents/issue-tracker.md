# GitHub Issues

在 `Buktal/pamu` 的 GitHub Issues 维护 issue 与 spec。使用 `gh` CLI 执行操作：支持 `--repo` 的命令须显式指定此仓库，`gh api` 路径中的 `{owner}/{repo}` 须替换为对应值。

## Issue 操作

- 发布 spec 或 ticket 时，使用 `gh issue create --title "<标题>" --body-file <文件>` 创建 issue。
- 读取 issue 时，使用 `gh issue view <issue> --json number,title,body,state,labels,author,createdAt,updatedAt,comments`。
- 检索 issue 列表时，使用 `gh issue list`，并按需组合 `--state` 与 `--label`。
- 评论或调整标签时，分别使用 `gh issue comment <issue> --body-file <文件>` 与 `gh issue edit <issue>`（`--add-label` / `--remove-label`）；关闭前先评论说明结论，再执行 `gh issue close <issue>`。

## 子 issue 与依赖

- 创建子 issue 时为 `gh issue create` 传入 `--parent <父 issue>`，或使用 `gh issue edit <父 issue> --add-sub-issue <子 issue>` 关联已有 issue。
- 创建被阻塞的 issue 时为 `gh issue create` 传入 `--blocked-by <阻塞 issue>`，或使用 `gh issue edit <issue> --add-blocked-by <阻塞 issue>` 添加依赖；通过 `gh issue view <issue> --json blockedBy` 检查阻塞项，全部阻塞项关闭后方可领取该 issue。
- 当仓库原生关联能力不可用时，在子 issue 正文开头标注 `Part of #<父 issue>` 并将其加入父 issue 的任务列表；在被阻塞的 issue 正文开头标注 `Blocked by: #<阻塞 issue>`。

## PR 分诊

**默认不启用 PR 分诊（不将 PR 作为需求受理入口）。**

仅在启用 PR 分诊后适用：使用 `gh pr view <编号> --json number,title,body,state,labels,comments` 与 `gh pr diff <编号>` 读取 PR，使用 `gh pr comment`、`gh pr edit` 与 `gh pr close` 应用分诊结果。分诊队列通过 `gh api --paginate 'repos/{owner}/{repo}/pulls?state=open'` 列出开放 PR，并按 `author_association` 排除 `OWNER`、`MEMBER` 与 `COLLABORATOR`。由于 Issue 与 PR 共用编号，仅知编号时先查询 PR，再按需查询 issue。

## Wayfinder

- 使用带 `wayfinder:map` 标签的 issue 记录 map；子 issue 按类型标记为 `wayfinder:research`、`wayfinder:prototype`、`wayfinder:grilling` 或 `wayfinder:task`。若仓库缺失对应标签，先通过 `gh label create <标签>` 创建。
- 通过 `gh api --paginate 'repos/{owner}/{repo}/issues/<map>/sub_issues'` 读取子 issue，原生关系不可用时读取 map 的任务列表，并按 map 顺序查找仍开放且全部阻塞已解除的子 issue。
- 领取任务时执行 `gh issue edit <issue> --add-assignee @me`；完成后评论并关闭子 issue，再将决策结论与链接补入 map。

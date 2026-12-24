# GitHub Issues & Wayfinder 操作规约

- **目标仓库**：`Buktal/pamu`（所有 `gh` 命令显式传 `--repo Buktal/pamu`；`gh api` 路径固定为 `repos/Buktal/pamu/...`）。
- **前置约束**：禁止未确认关闭 Issue；所有变更通过 `gh` CLI 执行。

## Issue 操作

| 动作               | 命令模板                                                                                                         | 约束                          |
| ------------------ | ---------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| 创建 Spec / Ticket | `gh issue create --repo Buktal/pamu --title "<标题>" --body-file <文件>`                                         | 正文经 `--body-file` 传入     |
| 读取详情           | `gh issue view <N> --repo Buktal/pamu --json number,title,body,state,labels,author,createdAt,updatedAt,comments` | —                             |
| 检索列表           | `gh issue list --repo Buktal/pamu --state <state> --label <label>`                                               | 按需组合过滤                  |
| 评论               | `gh issue comment <N> --repo Buktal/pamu --body-file <文件>`                                                     | —                             |
| 调整标签           | `gh issue edit <N> --repo Buktal/pamu --add-label <l> --remove-label <l>`                                        | 标签值对齐 `triage-labels.md` |
| 关闭               | `gh issue close <N> --repo Buktal/pamu`                                                                          | 须先评论结项结论，再关闭      |

## 子 Issue 与阻塞依赖

- **挂载子 Issue**：新建用 `--parent <父N>`；补挂用 `gh issue edit <父N> --repo Buktal/pamu --add-sub-issue <子N>`。
- **挂载阻塞**：新建用 `--blocked-by <阻塞N>`；补挂用 `gh issue edit <N> --repo Buktal/pamu --add-blocked-by <阻塞N>`。
- **领取前必检**：`gh issue view <N> --repo Buktal/pamu --json blockedBy`；全部阻塞项关闭后方可领取。
- **降级格式**（原生关联不可用时）：子 Issue 正文首行写 `Part of #<父N>` 并加入父 Issue 任务列表；被阻塞 Issue 正文首行写 `Blocked by: #<阻塞N>`。

## Wayfinder 协议

- **标签集合**：`wayfinder:map`（地图）、`wayfinder:research`、`wayfinder:prototype`、`wayfinder:grilling`、`wayfinder:task`；缺标签时先执行 `gh label create <标签> --repo Buktal/pamu`。
- **查询子项**：`gh api --paginate 'repos/Buktal/pamu/issues/<mapN>/sub_issues'`（原生不可用时读 map 任务列表）；按 map 顺序选取首个 open 且无未关闭阻塞项的子 Issue。
- **领取与结项**：领取执行 `gh issue edit <N> --repo Buktal/pamu --add-assignee @me`；完成后先评论并关闭子 Issue，再将结论与链接补入 map。

## PR 分诊门禁

**默认禁用**：不将外部 PR 作为需求受理入口。仅在维护者显式启用后执行：

- 列出队列：`gh api --paginate 'repos/Buktal/pamu/pulls?state=open'`，按 `author_association` 排除 `OWNER`、`MEMBER`、`COLLABORATOR`。
- Issue 与 PR 共用编号；仅知编号时先查 `gh pr view <N> --repo Buktal/pamu --json number,title,body,state,labels,comments` 与 `gh pr diff <N> --repo Buktal/pamu`，再按需回退查 Issue。
- 分诊动作：`gh pr comment` / `gh pr edit` / `gh pr close`。

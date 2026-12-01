---
name: parallel-agents
description: 多个 agent 同时写入同一个本地 Git 仓库时，使用 worktree 隔离修改、检查冲突并依次合并。用户要求接续另一 agent 的任务时，仅恢复当前工作区的交接。
---

# 同仓并行开发

**接续任务。** 在原 worktree 运行 `par resume`，核对工作区差异再继续。预计需要跨会话的任务，在开始、得到关键验证结果或遇到阻塞时，用 `par handoff "目标；已验证进展；下一步"` 更新一条短记录。接手时沿用当前分支，无需初始化并行流程。

**并行开发。** 仅在至少两个 agent 将并发写入同一份本地仓库时启用。目录归属不清时，用 `git -C "<目录>" rev-parse --path-format=absolute --git-common-dir` 核对真实路径；无法确认时跳过。

**协作约定**　每个任务独立分支，名称简短表意（如 `par/fix-login`）；通过项目测试后，由协调者按仓库惯例合并。

1. **分工。** 首次使用时在主检出运行 `par init`。协调者用 `par new fix-login --as agent-a` 创建 worktree，把输出的目录交给对应 agent。
2. **开发。** 在自己的 worktree 用 `par claim <模块>` 登记范围；编辑前用 `par guard <文件>` 检查已有改动。退出码 3 时按提示同步或协调。在该 worktree 提交修改。
3. **合并。** 本地集成由协调者运行 `par land fix-login --test "<项目测试命令>"`。仓库走 PR 时，在任务分支测试并沿用已有 PR 流程。遇到冲突在任务 worktree 解决；若提示最终组合未经测试，合并后复测。

查看协作状态用 `par status`，定位冲突用 `par conflicts`。命令不在 PATH 时可用 `node ~/.agents/skills/parallel-agents/scripts/par.mjs`。安装、命令参数和实测见同一份安装中的 README.md。

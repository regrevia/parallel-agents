# Parallel Agents

让多个 agent 在同一个仓库里并行改不同模块。撞上同一模块时不报错、不返工，仍然合得回一条主干。

一句话判据：**交叠的编辑不能变成报错或返工**。路径交叠不算问题，内容合不拢才算。所以这里的默认是**共享**，拒绝是例外——`par claim` 只有在拿持有人真实改动做过一次三方合并、并合出冲突标记之后才退出码 1。

三道闸：worktree 隔离工作区，三方合并预检决定要不要拦，`rerere` + 语法级合并 + 串行落地把它收敛回主线。判据落在内容上，不落在路径上。

## 怎样衡量效果

同一个仓库、同一组模块、同一批任务，各跑一次启用与不启用的两臂。固定模型、任务、基线提交和测试命令，只改有没有装这个 skill。

| 指标 | 记录方式 |
| --- | --- |
| 返工次数 | 已提交的改动被退回重写的次数 / 总提交数。这是唯一直接对应判据的数字。 |
| 交叠拒绝率 | `claim` / `guard` 退出码 3 的次数 ÷ 内容确实合不拢的次数。理想值是 1：拒绝的每一次都真的合不动。 |
| 落地失败率 | `land` 退出码 4 的次数 ÷ 落地次数，以及每次失败后主检出是否仍然干净。 |
| 二次冲突 | 同一处冲突第二次出现时是否被 `rerere` 自动解掉（看 `.git/rr-cache` 是否命中）。 |

分别报告原始计数和样本量。自动统计是线索，返工要靠人确认。样本小时只解释所测任务。

## 安装

```bash
mkdir -p ~/.local/bin ~/.agents/skills && git clone https://github.com/regrevia/parallel-agents ~/.agents/skills/parallel-agents
ln -sfn ~/.agents/skills/parallel-agents/scripts/par.mjs ~/.local/bin/par
command -v par    # 确认 ~/.local/bin 已在 PATH 中
```

一个 skill 服务所有 agent：目录在磁盘上只有一份，认领表在 `<git-common-dir>/par/` 也只有一份，不同 harness、不同子 agent 读到的是同一份状态。用 Claude Code 或 Codex 时才需要各加一条软链（`~/.claude/skills/`、`~/.codex/skills/`）；**不要再往 `~/.dsh/skills/` 链一份**，两个都是默认搜索根，同名两份后加载的会盖掉前者。

依赖：Node 20+、git 2.38+。想开语法级合并再装 `mergiraf`（`brew install mergiraf`），没装也能跑，只是同文件同函数的编辑会退化成按行判冲突。`par doctor` 会逐条列出这些，缺哪条修哪条。

不写死任何本机路径：`par`, 认领表、worktree 都从当前仓库推出来，`scripts/smoke-test.sh` 自己找 node、临时把 `par` 挂进 PATH。同一份文件拷到别的目录、`env -i` 空环境重跑，37 段全绿；把 homebrew 也移出 PATH 那一臂只有 `doctor` 一段报 rc=1 并 WARN mergiraf（找不到那个二进制），把 homebrew 放回 PATH 就与本机逐位一致（同样 37 段全绿）——所以换机器不用改配置。

装进项目仓库后先跑 `par init`。它会开 `rerere` / `zdiff3` / `rerere.autoupdate`，注册 `merge=mergiraf` 驱动，把 `.agents/worktrees/` 写进 `.gitignore`，并把 `.gitattributes`、`.gitignore` **提交**——worktree 是从提交里 checkout 的，没提交的 `.gitattributes` 等于没配。

### 给主机上的 agent 用

在要开发的项目主检出里运行 `par init` 和 `par doctor`。旧项目重跑 `par init` 会迁移旧版的 mergiraf 属性规则。用 `git check-attr merge -- app/example.ts` 可以核实 TypeScript 文件实际匹配的驱动。

在已加载本技能的 agent 会话中，可以直接发送：

> 使用 parallel-agents，让两个 agent 分别处理 API 和 CLI。先用 par new 创建各自的 worktree，把目录和 agent 名发给对应执行者。每个执行者在自己的目录里 claim，改文件前 guard，完成后提交。回到主检出，用项目实际的测试命令逐个 par land。

`par new` 创建工作区。启动 agent 会话由宿主负责。若 `land --test` 提示最终组合未经测试，请在合并后的基线上再运行项目测试。

### 切换 agent 继续任务

需要跨会话接续时，执行者在当前 worktree 用 `par handoff "目标；已完成和验证结果；下一步"` 保存最新进展。重要结论出现时就更新，以便在额度用尽或服务中断后接手。新 agent 打开同一 worktree、同一分支，运行 `par resume`，结合当前 diff 继续。两个命令都可单独使用，无需 `par init` 或联网。交接存在本机 Git 元数据里，每个 worktree 和分支独立；未保存的对话需要由用户补充。

### 更多宿主

Gemini CLI 和 Pi 可从共享技能目录发现本项目。用 `gemini skills list --all` 查看启用状态；Pi 可在会话中输入 `/skill:parallel-agents`。OpenCode 的兼容搜索路径也包含 `~/.agents/skills`。Kiro 和 Factory Droid 可在各自用户技能目录链接同一份安装：

```bash
mkdir -p ~/.kiro/skills ~/.factory/skills
ln -s ~/.agents/skills/parallel-agents ~/.kiro/skills/parallel-agents
ln -s ~/.agents/skills/parallel-agents ~/.factory/skills/parallel-agents
```

### 多人 Git 协作

分支命名与合并统一遵循 [共享技能中的协作约定](SKILL.md)。

## 命令

全部命令在仓库内任意位置可跑，路径写相对仓库根。

| 命令 | 作用 |
| --- | --- |
| `par init` | 建状态目录 + 开 rerere / zdiff3 / mergiraf 驱动 + 提交控制文件。每个仓库跑一次 |
| `par new <name> [--copy-ignored]` | 建 worktree + 租约。`--copy-ignored` 顺手把 `.env` 这类本地忽略文件从主检出补齐 |
| `par copy-ignored <name>` | 已经建好的 worktree 补上缺的本地忽略文件（以主检出为准覆盖） |
| `par claim <path\|glob> --as A` | 认领。内容合得动就放行（打印 `OK … 共享`），合不动才退出码 1 并列持有人 |
| `par guard <path> --as A` | 写前检查，判据同上，退出码 3 表示这一处真改不动 |
| `par release <path\|glob>` \| `--all` | 释放认领。`--all --as A` 交完活一次清干净 |
| `par who <path>` | 这个路径现在归谁，含共享持有者；没人认领时按 git 历史提示历来一起改的文件 |
| `par sync <name>` | 变基到基线；冲突就地停在 worktree 里并列出归属人（退出码 4） |
| `par land <name> [--test "CMD"]` | 串行落地：排队 → 变基 → 跑测试 → 非破坏性探测 → 合并 → 清理 |
| `par conflicts` | 所有 worktree 的冲突文件 + 认领人（有冲突退出码 3） |
| `par gc [--merged]` | 清过期认领、孤儿租约；`--merged` 回收分支已进基线的 worktree |
| `par list` | 所有 worktree：领先/落后、脏文件、冲突数、归属 |
| `par status` | 一屏总览（落地中是谁、后面排几个、每个 agent 在哪个 worktree 改什么、认领了哪） |
| `par doctor` | 自检环境，WARN 会指出修法 |

退出码是契约：`0` 正常或共享，`1` 用法错误 / `claim` 被拒，`3` `guard` 或重叠拒绝、以及存在待解冲突，`4` `sync` / `land` 冲突，`5` worktree 有未提交改动。

## 撞上同一模块怎么办

先看 `claim` 的退出码，再决定要不要动：

1. **路径交叠、内容不交叠**（两人各加各的函数）：`OK … 共享`，退出码 0，不用管。
2. **同一文件、不同行**：还是 `OK … 共享`，退出码 0。mergiraf 做语法级合成，合得动就合。例外是同一函数里**相邻语句**各改一行——那种它合不动，会走成退出码 1 或 3，按第 4 条排队。
3. **对方已经落地了、租约也清了，基线里是他改的那一行**：退出码 3，报 `STOP … 基线里已经有别人的改动`。这时没有活着的认领可问，靠的是 `guard` 拿 `merge-base` / 你这边 / 基线当前做了一次真实三方合并。先 `par sync <name>` 合进来再写。
4. **同一文件、同几行，人还在写**：退出码 1 或 3。要么 `par claim <path> --as 我 --wait 300` 排队，要么用 `send_message` 和对方分一下工，别硬写。
5. **已经各写各的、都提交了**：`par sync <name>` 变基，`par conflicts` 看冲突归谁，解完 `git rebase --continue`，再 `par land`。

对话里最贵的一句话是"这块我占了，你别碰"。多数时候两个人改的是同一个文件的不同位置，硬拦只会逼出一次没必要的重写。

## 契约边界

租约管路径，不管语义。模块之间的单一入口——`index.ts` 的签名、API schema、共享类型、事件契约——要单独认领（`par claim contracts/ --as 谁`），改完立刻 `par land` 让别人 `par sync`。这是唯一需要人先设计的地方：接口不稳定，再多合并工具也只是把冲突推后。

派子 agent 时 brief 里必须写死三件事：**自己是谁、能碰哪、怎么落地**。具体模板在 [SKILL.md](SKILL.md) 的"派子 agent 时怎么交代"一节，不要凭记忆写，那段模板里的围栏和退出码检查是实测过的。

## 竞品与验证方向

这套东西的三个部件都不是新发明，各自找到更成熟的上游更划算：

- **mergiraf** 做语法级三方合并，是这里唯一真正减少冲突的东西。它的边界要诚实说：非相邻、有上下文分隔的编辑能干净合上；两处编辑直接贴在一起，即使改的内容不同也会冲突。所以"合得动"的判据不能只靠它，还要有 rerere 兜第二次。[原文](https://github.com/marcj/mergiraf)
- **worktrunk（`wt`）** 把 worktree 的全生命周期做成了命令，`wt step prune` 按分支是否已合回收 worktree、`wt step copy-ignored` 补齐本地忽略文件——这两件事 `par gc --merged` 和 `par copy-ignored` 已经原生覆盖，不必外挂 `wt`。[原文](https://github.com/max-sixty/worktrunk)
- **jj** 用变更集模型绕开了"暂存区 + 变基"整类冲突，方向上比 git worktree 更干净。代价是团队要换工具链，且现有 CI、IDE、脚本都得跟着换。这里选的是留在 git 上，用 rerere 逼近同样的收敛性。[原文](https://github.com/jj-vcs/jj)
- **GitButler** 的 virtual branches 让多个分支同时在一个工作区里活，思路和 worktree 隔离同级，但它是 GUI 应用，不自带"内容可合并性"判据。
- **`dispatching-parallel-agents`** 一类 skill 只给分派话术，不带认领与落地串行，共同改一个仓库时仍然会撞。

mergiraf 到底省了什么，有实测（`bash scripts/merge-bench.sh`，同一批样例跑「有驱动」与「仅行级」两臂）：**同行 import 各加一个、同一行对象各加一个键，行级必冲突而 mergiraf 合得上；相邻语句各加一行，两臂都冲突**。也就是说它解的是"同一行上的并列元素"，不是"同一函数里的相邻编辑"。这个边界直接决定了默认策略该有多宽松：同一行并列元素可以放心共享租约，相邻语句的编辑才值得排队。还没验证的是跨项目、跨语言（Python / Go / Rust）以及 JSX / TS 类型声明这些形态。

## 受控比较记录

**合并能力（已测，`scripts/merge-bench.sh`）**：4 个样例，`merge` 与 `rebase` 两路、每路跑「有驱动」与「仅行级」两臂，判据是退出码与冲突文件数。变基这一路必须单独量：`sync` 走的是 `git rebase`，如果驱动只在 `git merge` 里生效，预检说"能合"而落地照样冲突。

| 样例 | 有 mergiraf | 仅行级 | |
| --- | --- | --- | --- |
| 同行 import 各加一个 | 干净 | 冲突 1 文件 | 增益 |
| 同一行对象各加一个键 | 干净 | 冲突 1 文件 | 增益 |
| 相邻语句各加一行 | 冲突 1 文件 | 冲突 1 文件 | 一致 |
| 非相邻：配置与函数体 | 干净 | 干净 | 一致 |
| rebase（`land` / `sync` 走这条） | 干净 | 冲突 1 文件 | 增益 |

4 个样例里 mergiraf 解掉 2 个行级必冲突的，未能在相邻编辑上带来增益。样例量小，只说明这几类编辑的归属，不代表总体冲突率。

rebase 那一行是单独验的，因为它决定这套工具靠不靠得住：`par sync` 变基、`par land` 先变基再合并，驱动只在 `git merge` 里生效的话，预检说"能合"而落地时照样冲突。实测驱动在 rebase 里同样生效——同一组改动，`merge` 与 `rebase` 两臂结论一致。

**冲突暴露的时机（已测）**：返工从哪来——裸 git 只在最后合并时告诉你撞了，那时两边都已经写完；`par guard` 在动笔前跑一次真实三方合并（`merge-base` / 我这边 / 基线当前），合不动就返回 rc=3。实测覆盖三种时机：

| 时机 | 裸 git | `par guard` |
|---|---|---|
| 两人同时改同一行（对方还在写） | 落地时冲突 | 写前 rc=3 |
| 对方已落地、租约已清，我还停在旧 merge-base | 落地时冲突 | 写前 rc=3 |
| 改不相干的文件 / 不同行 | 无冲突 | rc=0 放行 |

上表第一行有个前提：对方得声明过。**没人认领的时候，`guard` 照样要看得见人**——否则两个都不认领、各改同一行，写前一路放行，直到变基中间才炸。v15 起 `par guard` 顺带扫每个活 worktree：谁的分支从基线岔开、或工作区里动了这个文件，就在 `OK` 后面点名（`agA 也在改这个文件、未认领`）。**只点名，不拦**——写之前还看不到自己要写的内容，判不了行级交叠，判死会误伤「同文件不同行」；判死仍留给已经改得出来的 `staleOverlap`。代价实测：8 个 worktree 时 `guard` 88 → 130 ms（各 9 次取最小）（一遍 `log --not` 问完所有人，脏的那几个再各补一次 `diff --quiet`）。

**返工落在哪一步（已测）**：`scripts/rework-bench.sh` 把同一组场景在「裸 git」与「par」两臂各跑一遍，只量机制真正承诺、且能机器判定的两件事——冲突落地之后主检出会不会被写脏，以及能不能在动笔之前就拦下。三个场景、两臂各一遍：

| 场景 | 裸 git：落地 / 主检出被污染 | `par`：落地 / 主检出被污染 / 写前拦 |
|---|---|---|
| 同一行都改 | 冲突 / 1 个文件带标记 | 冲突 / 0 / rc=3 |
| 同函数相邻语句 | 冲突 / 1 个文件带标记 | 冲突 / 0 / rc=3 |
| 同文件不同行 | 干净 | 干净 / 0 / rc=0 放行 |

合计：裸 git 2 次冲突落地、2 次把冲突标记留在主检出（要先 `git merge --abort` 才能继续）；`par` 2 次冲突落地、0 次污染主检出，另 1 次在写之前就停住。

冲突**个数**两臂完全一样——那不是这套机制改的东西，改到同一行本来就该冲突。它改的是冲突暴露的时机：写之前（rc=3，一行都还没动）还是落地之后（主检出脏了，得先 abort 再解）。所以这里不承诺"更快"或"冲突更少"，只承诺这一处位置差；它不是加速器，是把返工从"已写完"移到"还没写"。单臂功能验证另在 `scripts/smoke-test.sh`（37 段全绿，每条对比期望值，不符即 `exit 1`）覆盖：共享租约放行、同文件不同行放行、同行真冲突拦下、基线已走时的写前拦截、落地串行、冲突归属、解冲突后继续、rerere 自动复解、`land` 被拒后锁释放与主检出完好、停在变基里时 `guard` 会点明状态而不是报 OK、排队时可见且放行后登记清空、`gc --merged` 回收与自身目录保护、`copy-ignored` 覆盖、共改提示只在真共改时出现（无关文件不刷）、崩溃残留的锁会被抢回来、等不到时把原因和重试动作说全。

## 并行到底卡在哪，以及怎么让 agent 看见彼此

这套机制里**只有一步是故意串行的**：往主检出上合并。别的全并行——多少个 worktree 就多少个 agent 同时写、同时跑测试、同时提交。所以提高吞吐的办法不是把落地也并发掉（那会把主检出写成战场），而是把并行摊到前面、把最后那一小步排进队。

排队以前是静默的：第二个人只看到命令不动，等多久、在等谁、前面还有几个人，全靠猜。猜不出来的时候 agent 会做两件坏事——重试（把锁抢成残留）或者绕过去直接在主检出改。现在它读磁盘上的真状态，说一次就够：

```
$ par status
落地中 agent-holder（5s）
落地队列 1. agent-j（等 4s）
  agent-j · 落地 mod-j +1｜认领 app/j.ts
$ par list
mod-j   par/mod-j   +1/-14 脏0  agent-j 排队
```

第二个人在第一次被挡住时打一行 `落地排队：agent-holder 正在落地，你排第 1 位`，然后安静等；拿到锁时打一行 `轮到你了（排队 4s）`。**没有进度条、没有轮询、没有心跳**——报的是状态变化，不是"我还活着"。这是刻意的：心跳会让人以为在推进，实际只是定时器在响。

锁的作用域也是量出来的，不是猜的：两个各带 3 秒测试、改不同文件的 agent 并发落地，锁包住测试时墙钟 7310ms，把锁收到只包动主检出那一下之后 3463ms；不带测试时 2263ms → 454ms。

看状态也得便宜：`par list` / `par status` 每个 worktree 只问 git 常数次（基线只解析一次、`ahead/behind` 合成一条 `rev-list --left-right --count`、冲突从同一份 `status --porcelain` 里数）。N=16 时 `par list` 1003ms → 338ms（138 → 38 次 git）；输出逐字节不变。

实测（`scripts/smoke-test.sh` 第 30 段，用真锁造出排队）：提示只出现 1 行、登记文件写了 1 个、`par status` 两行、`par list` 带 `排队`、放行后 `轮到你了 1 行`、`land.lock` 已释放、排队登记剩 0 个、`log.jsonl` 里 `land-wait` 1 条、主检出 0 个改动。锁被崩溃的进程留下超过 15 分钟会被当成残留抢过来，队列不会永久堵死。

还有一类撞车，认领表看不见：**没人声明，但两个文件历来一起改**。改了 `app/pair-a.ts` 却不知道 `app/pair-b.ts` 也在别人手上——路径一个是 a 一个是 b，`par guard` 各自都报 OK，落地才撞。

不用新建任何表。git 历史里已经有这张图：`par who <path>` 顺手取最近 600 个提交，看这个文件出现时还动了谁，够频繁的列出来，标上那些文件现在的持有者。

```
$ par who app/pair-a.ts
无人认领：app/pair-a.ts

共改：近 2 个提交里有它时，也常动这些（不算冲突，只算提示）
  app/pair-b.ts  2/2  ← agent-k
  这些文件在 agent-k 手上，一并改动就各自 par guard
```

`--all` 是必须的：别人的改动还在他们自己的分支上，只看当前分支等于只看得见已经落地的部分——那是已经撞完的历史，不是还在写的现在。阈值按出现的比例算（至少同时出现 2 次），单独改过的文件不刷；只是提示，不产生租约、不进任何表、不影响 `guard` 的判定。

实测（第 31 段）：两个文件一起改过两次后，`par who` 点出伙伴文件并标出它的持有者（共改块 1 行、伙伴 1 行、持有者 2 行），单独改过的文件 0 行。

一句话：**要更多并行就多开 worktree，落地排一下就排一下；怕的是不知道在排什么。**

## 继续读

| 需要做什么 | 读哪个 |
| --- | --- |
| 按流程做事、派子 agent | [SKILL.md](SKILL.md) |
| 改 `par.mjs` 之后 | `bash scripts/smoke-test.sh`，失败会指出哪一步 |
| 看当前状态 | `par status`、`par list`、`par who <path>` |
| 环境不对 | `par doctor` |
| 量合并能力 / 确认可移植 | `bash scripts/merge-bench.sh`；移植见 [SKILL.md](SKILL.md) 的「验证」 |
| 量「返工落在哪一步」 | `bash scripts/rework-bench.sh`，裸 git 与 par 两臂对照 |
| 想改成插件 | 不必。理由在 [SKILL.md](SKILL.md) 的「安装与分发」 |

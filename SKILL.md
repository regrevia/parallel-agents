---
name: parallel-agents
description: 让多个 agent 在同一个仓库里并行开发不同模块，且误改同一模块时不报错、不返工。用 git worktree 隔离工作区、真实三方合并预检决定路径交叠要不要拦（claim/guard）、rerere + mergiraf 语法级合并 + 串行落地队列（land）把它收敛回一条主干。当用户说「多个 agent 并行」「开几个 agent 一起改这个项目」「worktree 协作」「避免并行改动互相踩」「agent 分工开发」时使用。
metadata:
  version: "15"
  verified: "2026-11-30 · smoke-test.sh exit=0（37 段全绿，每条都带期望值，实测不符即 exit 1；负控已验证：把一处期望改成 9 会让脚本 exit 1 并指名哪条——含基线已走的写前拦截、停在变基里的状态识别、老 git 两臂、落地排队可见性、共改提示、崩溃残留锁抢占与超时说明）；拷到 /tmp 下 env -i 空环境重跑三段：把 homebrew 也移出 PATH 那一臂 37 段全绿但 doctor 一段 rc=1 并 WARN mergiraf（mergiraf 不在 PATH），把 homebrew 放回 PATH 那一臂 37 段全绿、rc 序列与本机逐位一致＋ merge-bench.sh 4 样例 2 增益 + rebase 臂 ＋ rework-bench.sh 两臂实测（裸 git 2 次落地冲突全部污染主检出，par 2 次落地冲突 0 污染、另 1 次写前 rc=3 停）；mergiraf 0.20.0 / git 2.54.0 / worktrunk 0.83.0
---

# 并行 agent：租约 + worktree + 串行落地

一条主干、每个 agent 一个 worktree、每个模块一份租约、落地串行。

判据只有一条：**交叠编辑不能变成报错或返工**。所以三道闸必须同时在：

1. **隔离**（worktree）——各自独立检出，脏文件不互相污染。
2. **真合并预检**（claim/guard）——同一路径被两人同时写时，先在写之前做一次真实三方合并：合得动就共享租约放行，合不动才拦。拦的理由永远是"这块内容改不动"，不是"这个路径归别人"。
3. **可收敛**（rerere + mergiraf + land 队列）——真撞上了，冲突就地解在分支里，主干永远干净，同一处冲突第二次出现自动解。

只有隔离 = 撞了在合并时才炸，且在主检出里炸；只有独占锁 = 没有并行，而且误改同模块直接变成返工——这正是要避免的形态。三者缺一都不满足本 skill 的判据。

**判据落在"内容"上，不落在"路径"上。** 路径交叠只是提示，真实三方合并的输出才是判决：两人改同一文件的不同行、不同函数，mergiraf 合成得动，就允许并行写下去，落地时自动收敛。

## 工具

`scripts/par.mjs`（零依赖，Node 20+ / git 2.38+）。全部命令在**主检出**里跑，路径用相对仓库根。

git 要 2.38+：`land` 的非破坏性预检用 `git merge-tree --write-tree`（2.38 起才有），低于这个版本会把每次落地误报成「改到同一处内容」。`par doctor` 的第一行就是这条，缺了它直接 WARN。

```
par init                                    装配置：rerere、zdiff3、mergiraf 合并驱动、.gitignore
par new <name> [--from ref] [--as A] [--task 文本] [--copy-ignored]   建 worktree + 租约
par list                                    所有 worktree：领先/落后、脏文件、冲突数、归属、落地中/排队
par claim <path|glob> ... --as A [--ttl 900] [--wait 30] [--steal]   内容合得动 → 共享租约
par release <path|glob> ... | --all --as A
par who <path>                              这路径归谁；没人认领时给「历来共改」提示
par guard <path> --as A                     写前检查：内容无法自动合并 → 退出码 3（含基线已走、自己没 sync 的情况）
par sync <name>                             变基到基线；冲突就地停下并列归属，退出码 4
par land <name> [--test "CMD"] [--no-remove]  串行：排队→变基→测试→合并→清理
par conflicts                               所有 worktree 的冲突文件 + 认领人
par copy-ignored <name>                     补上这个 worktree 缺的本地忽略文件（.env 等）
par status / par gc [--merged]              总览（谁在落地、谁在排、每个 agent 在哪个 worktree 改什么）/ 清理
par doctor                                  自检：git 版本、mergiraf、rerere、attrs 是否已提交、PATH
```

`scripts/merge-bench.sh` 不进日常工作流：它跑「注册了 merge=mergiraf」与「仅行级」两臂，而且 `git merge` 与 `git rebase` **各跑一遍**（`land` 走合并、`sync` 走变基，两路都得过），量出这台机器上语法级合并到底解掉哪些冲突。实测边界是——同一行上的并列元素（import 列表、对象字面量的键）能合，同一函数里相邻语句的编辑不能合。据此决定要不要为了某一处交叠去排队。

`scripts/rework-bench.sh` 同样不进日常流：三个「两边改到同一处」的场景，裸 git 与 par 两臂各跑一遍，只量两件能机器判定的事——冲突落地后主检出有没有被写脏、以及能不能在动笔前就拦下。实测（macOS、git 2.54.0、mergiraf 0.20.0）：裸 git 2 次冲突落地、2 次把冲突标记留在主检出；par 2 次冲突落地、0 次污染，另 1 次在写之前 rc=3 停住。冲突个数两臂相同——这套机制不减少冲突，只把返工从"已写完"移到"还没写"。

状态在 `<git-common-dir>/par/`：主检出与所有 worktree 共享同一份认领表，不入版本库。

**谁还在干活、在干什么，只看 `par status` 一屏**：落地中是谁、后面排了几个、每个 agent 落在哪个 worktree、领先基线几个提交、认领了哪些路径。它读的是磁盘上的真状态（`land.lock/owner.json`、`land.waiting/*.json`、租约、认领），不是猜。

看状态本身也得便宜，否则累到一定程度就没人看了。`par list` / `par status` 的成本现在是每个 worktree 常数次 git：基线分支一个进程内只解析一次，`ahead/behind` 合成一条 `rev-list --left-right --count`，冲突文件从同一份 `status --porcelain` 里数，不再单独跑 `diff --diff-filter=U`。实测 N=16 时 `par list` 1003ms → 338ms（138 → 38 次 git）、`par status` 440ms → 213ms（53 → 20 次）；N=4 时 350→166ms、630→121ms。输出逐字节不变（拿 `HEAD` 的 `par.mjs` 与新版在同一 fixture 上 diff，四条命令零差异），代价是文件头多了 9 行。

落地是串行的——这是这套设计里唯一故意不并行的一步，因为它要往主检出上合并。但**锁只包住动主检出那一下**：脏检查、`sync`（在 worktree 里变基）、`--test` 都在锁外跑，所以两个改不同文件的 agent 并发落地不会互相等测试跑完。实测两个各带 3 秒测试的落地，拆锁前墙钟 7310ms，拆锁后 3463ms（≈一次测试的长度）；不带测试时 2263ms → 454ms。等待也不再 spawn `sleep` 进程（`sleepSync` + 60ms 起递增退避到 1s）。
排队被做成**可见**而不是**更快**：被挡住的人在第一次被挡时报一次「在等谁、排第几」，然后安静等，拿到锁时报「轮到你了（排队 Ns）」。没有进度条、没有轮询、没有假心跳——报的是一次状态变化。想并行提高吞吐，就多开 worktree 干活，只把最后一小步排进落地队。

## 安装与分发

这是一条 **skill**，不是插件：没有 `package.json`、不进 profile、不注册工具、不需要重启 DSH。四个文件：

```
SKILL.md                  判据 + 流程（模型读）
scripts/par.mjs           CLI（模型跑）
scripts/smoke-test.sh     全链路自检（改代码后跑）
scripts/merge-bench.sh    合并能力实测（怀疑值不值得排队时跑）
```

`README.md` 给人看，模型不需要读；上面四个是跑起来要用的全部。

**装在 `~/.agents/skills/`，其它 harness 用软链指过来。** 一个 skill 服务全部 agent，装的是文件不是配置：

```bash
mkdir -p ~/.agents/skills && git clone https://github.com/regrevia/parallel-agents ~/.agents/skills/parallel-agents
ln -sfn ../../.agents/skills/parallel-agents ~/.claude/skills/parallel-agents   # 用 Claude Code 才需要
ln -sfn ../../.agents/skills/parallel-agents ~/.codex/skills/parallel-agents    # 用 Codex 才需要
ln -sfn ~/.agents/skills/parallel-agents/scripts/par.mjs ~/.local/bin/par

par doctor        # 全 OK 才算装好（WARN 说明跑哪条修）
```

`~/.agents/skills` 已经是 DSH 的默认搜索根，**再往 `~/.dsh/skills/` 里软链一份会造成同名两份、后加载的覆盖前者**。

身份不靠配置：`--as` > `PAR_AGENT` > 从 cwd 反推（worktree 目录名 → 该 worktree 租约里登记的 agent）> `lead`。所以在自己的 worktree 里敲命令不必带 `--as`，两个 agent 同时用一个仓库也不会记成同一个人。

没挂 PATH 也能用：`node ~/.agents/skills/parallel-agents/scripts/par.mjs status`。

skill 与插件的分工（选错的代价）：

| | skill（本方案） | 插件 / bundle |
|---|---|---|
| 形态 | Markdown + 可执行脚本 | TS 包 + `cordis.patch.yml` |
| 生效 | 放进 skills 目录即被索引 | 装进 profile，重启 DSH |
| 跨工具 | Claude Code / Codex / 任意 shell 都能跑 | 只在这个 profile 里 |
| 多 agent | 一份文件、一份状态 | 每个 profile 各一份 |
| 适合 | 「一套做法 + 一个 CLI」 | 「要出现在工具列表里的能力」 |

`par` 不该做成插件：它的价值在状态目录和 git 命令，不在工具签名。做成插件反而把它锁进一个 profile，而并行开发恰恰要求每个 worktree、每个子 agent、每个外部 CLI 读同一份认领表。

## 标准流程

```bash
cd REPO_ROOT && par init
par new auth      --as agent-a --task "登录与会话"
par new billing   --as agent-b --task "计费与发票"
```

每个 agent 在自己的 worktree 里：

```bash
cd REPO_ROOT/.agents/worktrees/auth
par claim src/auth/ --as agent-a            # 进入模块先认领前缀
par guard src/auth/session.ts --as agent-a  # 每次写前跑；退出码 3 就别写
# …改代码…
git add -A && git commit -m "auth: 会话续期"
par release --all --as agent-a              # 模块交付后释放
cd REPO_ROOT && par land auth --test "pnpm test -w"
```

本地忽略文件（`.env`、`certs/`）不进版本库，新 worktree 里没有：`par new auth --as agent-a --copy-ignored` 建的时候带上，建完才发现就 `par copy-ignored auth` 补（`.git/par/config.json` 的 `copyIgnored` 决定拷什么，重跑以主检出为准覆盖）。

回收：`par gc` 清过期认领与孤儿租约，`par gc --merged` 再顺手删掉已经进基线的 worktree。**它不会删你当前所在的那个**——删掉自己的目录只会换来一个 `uv_cwd` 报错。

`land` 持全局落地锁：同一时刻只有一个分支在往主干合并，主检出永远处于可构建状态。合并失败会自动 `merge --abort`，主干原样还原，冲突留给你在 worktree 里解。

## 误改同一模块时怎么走（不报错、不返工）

检测到交叠后按代价从低到高走：

| 情形 | claim / guard 判定 | 做法 | 结果 |
|---|---|---|---|
| 路径交叠，内容不交叠（各改各的文件） | `OK … 共享`，rc=0 | 不用管，继续写 | 落地自动收敛 |
| 同一文件、不同行 / 隔着几行 | `OK … 共享`，rc=0（mergiraf 合得动） | 不用管，继续写 | 落地自动收敛 |
| 同一函数里相邻语句各加一行 | rc=1 / rc=3（并列元素之外合不动） | 排队或分工，别指望驱动 | 不需要合并，零冲突 |
| 同一文件、同几行，真改不动 | rc=1 / rc=3 | `par claim <path> --as 我 --wait 300` 排队，或 `send_message` 让持有人先交付 | 不需要合并，零冲突 |
| 对方已经 land 完、租约清了，基线里是他改的那一行，我还停在旧 merge-base | rc=3（`STOP … 基线里已经有别人的改动`） | `par sync <name>` 先把基线合进来，解完再写 | 拦在写之前，不是落地时 |
| 已经各写各的且已提交，撞上了 | 落地时才发现 | `par sync <name>` 就地停在工作区，`par conflicts` 列出归属人，解完 `git rebase --continue` 再 `par land` | 冲突解在分支里，主干不被污染 |

「对方已经 land、我还停在旧 merge-base」那一行是这套东西真正的价值所在：**冲突暴露得越早，返工越少**。裸 git 只在最后合并时告诉你撞了，那时两边都已经写完；`guard` 在动笔前就知道这条路走不通——因为它在写之前跑了一次真实三方合并（`merge-base` / 我这边 / 基线当前），而不是比对路径。

默认是**共享**，拒绝是例外。任何时候 `par who <path>` 都能看到同一路径上的全部持有者——交叠不是错误状态，是并行开发的正常状态。

认领只看得到「已经有人声明的路径」。两处补上这个洞：`par guard` 顺带看每个活 worktree——谁的分支从基线岔开、或工作区里动了这个文件，即使没认领也点名（只提示，退出码仍是 0，不拦人）；历来一并改的文件靠 `par who` 从 git 历史现算（`--all`，最近 600 个提交，不落任何状态）。两者都只是提示，不产生租约，也不进任何表。

关键的返工抑制是 **`rerere.autoupdate=true`**：同一处冲突解过一次，git 记住「这块怎么解」，第二次遇到同样的 hunk 自动套用。长期并行开发里，同一段代码被反复撞的概率很高，这条把「每次都手解」压成「第一次手解」。

## 契约边界（唯一需要人去设计的部分）

租约管的是路径，不管语义。两个 agent 改同一模块的不同文件仍可能互相破坏，所以每个并行单元要有一条**缝**：

- 模块间只通过一个明确的入口协作：`index.ts` 导出签名、API schema、类型定义、事件契约。
- 共享契约文件（`types/`、`schema/`、`api/`）单独认领，改动它的人负责通知下游。
- 契约变更走一次 `par claim contracts/ --as 谁` 独占，改完立刻 `par land`，让其他人先 `par sync` 再继续。

`guard` 拦不住“我改了 A 的函数签名、B 还在用旧签名”，这靠契约独占 + 落地后立刻同步解决。

## 派子 agent 时怎么交代（决定这套东西有没有用）

skill 本身不会替你做分工。真正决定成败的是每个子 agent 的 brief 里有没有写死三件事：**自己是谁、能碰哪、怎么落地**。少写一条，agent 就会去改别人的文件或直接在主检出里提交。

主 agent 派活：

```
subagent(prompt: `
仓库 REPO_ROOT=/path/to/repo，你是 agent-a，只碰 src/auth/ 和它的测试。
1. cd REPO_ROOT/.agents/worktrees/auth
2. 每次写文件前：par guard <相对路径> --as agent-a，退出码 3 就别写这一处，改别的或回报
3. 提交只在自己的 worktree 里：git add -A && git commit -m "auth: …"
4. 不要 cd 回主检出去提交，不要 git push，不要 par land——落地由我做
5. 干完回报：改动的文件清单 + 一句话结论
`)
```

主 agent 收活后串行落地：

```bash
cd "$R" && par land auth --test "pnpm test"
```

三条最容易出事的边界：

- **`--as` 必须和 worktree 名、子 agent 名对上**。名字对不上，认领表里就是三个人在三个身份下互相看不见。
- **不让子 agent 跑 `par land`**。落地必须是主 agent 的串行动作；子 agent 各自 land 等于回到并发合并主干。
- **子 agent 崩了要 `par gc`**。认领有 ttl（默认 900s），但崩溃遗留的会一直显示在 `par who` 里。

## 与 DSH 内置的关系

- 已装 `@deepseek-ai/dsh-experimental-worktree` 时，`create_worktree` 工具做的是同样的事（建 worktree + 把会话切进去），但它**不带认领与落地串行**。两者可以并用：用 `create_worktree` 切会话，用 `par claim/guard/land` 管交叠。
- `par new` 建的目录放在 `.agents/worktrees/`，已被 `par init` 写进 `.gitignore`。
- 子 agent 分派时把 agent 名带下去：`PAR_AGENT=agent-a` 环境变量，或者每条命令都写 `--as agent-a`。

## 失败模式

| 现象 | 原因 | 处置 |
|---|---|---|
| `par claim` 退出码 1 | 与持有人的改动做真实三方合并时产生了冲突标记 | 输出里列出了具体文件与持有人；排队、`--steal` 自己合，或改到别处 |
| `par guard` 退出码 3 | 与持有人的改动做真实三方合并时合不拢（写前检查，同 `claim`） | 别写这一处，先去改不被占的部分 |
| `OK … 共享`（rc=0） | 路径交叠但内容合得动 | 正常并行，不用处置；`par who` 可看全部持有者 |
| `par who` 没给共改提示 | 这个文件在最近 600 个提交里出现不到 2 次，或同进的伙伴没到 40% | 正常：历史太薄算不出规律，别为此造数据；按路径判断即可 |
| `land` 提示「预检跳过」 | git < 2.38，没有 `merge-tree --write-tree` | 不是冲突，会直接走真合并；升 git 才恢复写前预检。`par doctor` 第一行同步 WARN |
| `par sync` 退出码 4 | 变基冲突，已停在 worktree 里 | `par conflicts` 看归属，解完 `git rebase --continue` |
| `par guard` 说「还停在变基中」 | 这个 worktree 上次落地/同步撞了冲突没收尾，磁盘上是解冲突中的内容 | 先收尾：解完 `git rebase --continue`，或 `git rebase --abort` 退回；别在这种状态里继续写 |
| `par land` 退出码 4 | 合并冲突或 worktree 有未提交改动 | 冲突：在主检出 `par sync <name>` 解完再 land；脏文件：先提交 |
| `par land` 停着不动、只打了一行「落地排队」 | 前面有人在落地，锁被它持着 | 正常：报一次就安静等（默认 600s，`--wait` 可调）；`par status` 看排在谁后面。卡超过 15 分钟的 `land.lock` 会被当成残留抢过来 |
| 认领长期不释放 | agent 崩了 | `par gc` 清过期认领，`par status` 看孤儿租约 |
| 已落地的 worktree 一直留着 | `land --no-remove` 或落地失败 | `par gc --merged` 按"分支已进基线"回收；你正站在里面时它只跳过这一个 |
| `uv_cwd` ENOENT / `process.cwd failed` | 有人在即将被删的 worktree 里删它 | 先 `cd` 到主检出再删；`par` 会拒绝删你脚下的目录 |
| 主检出被改脏 | 有人绕过 `land` 直接改 | 不要在主检出直接提交；`par land` 是唯一入口 |

## 验证

`scripts/smoke-test.sh` 在临时仓库里跑完整链路：共享租约放行、同文件不同行放行、同行真冲突拦下、同一路径多个持有者、guard 退出码、落地串行、冲突归属、解冲突后继续、rerere 自动复解、`land` 被拒后锁释放与主检出完好、排队可见且放行后登记清空。改 `par.mjs` 后必跑：

```bash
bash ~/.agents/skills/parallel-agents/scripts/smoke-test.sh
```

期望：共享放行 rc=0、同行真冲突 `claim` rc=1 / `guard` rc=3、基线已走时的写前拦截 rc=3、`sync` 冲突 rc=4、两次 `land` rc=0、`land.lock` 已释放、末态主检出 0 个改动、落地失败停在变基里时 `guard` rc=3 并说明状态、老 git 上 `land` 只提示跳过不误报冲突、rerere 跑完 `rr-cache 条目: 1`（期望 ≥1）且解完 `冲突标记数: 0`、排队时只打一行提示且 `par status`/`par list` 都能看到在等谁、放行后登记清空且 `land.lock` 已释放。37 段全绿，`par doctor` 无 WARN；另有「共改提示」一段：两个文件一起改过两次后，`par who` 在无人认领时会点出伙伴文件并标出它的持有者，单独改过的文件不刷。还有两段讲崩溃残留：被 `kill -9` 的落地进程留下的锁超过 900s 会被下一个 `par land` 抢过来接着落地（`rc=0`，不是干等超时），而 `--wait` 短于这个阈值时必须把「已等多久、对方持锁多久、多久后会被回收、重试即可」说全并且 `rc=1`、不留下自己的排队登记；`par gc` 顺手清掉过期的排队登记，`par status` 不回显已死的排队者。`par who` 不带路径时给用法，不再打印「无人认领：undefined」。倒数第二段量落地锁的作用域：两个各带 3 秒测试、改不同文件的 agent 并发落地必须都 `rc=0`、墙钟低于串行的 6 秒、主检出 0 污染，并且锁的等待不再 spawn `sleep` 进程（改成 `sleepSync` + 递增退避）。最后一段把读路径的代价钉住：三个 worktree 下 `par list` 的 git 子进程数必须 ≤12（旧版每行 8 次会到 24），同时核对行数没被优化掉、`+1/-0` 还在——负控把 `par.mjs` 换回 `HEAD` 那版，只有这一条会 FAIL。

老 git 那一臂要两种结果都看到：shim 让 `merge-tree --write-tree` 报 `unknown option` 时 `land` rc=0（跳过预检、真合并照走），不报错；同一条 shim 下如果真实内容确实交叠，则 rc=4 且主检出已还原——这两种情况合起来才算"版本降级不误判"，只验一半会把"跳过预检"误当成"永远不冲突"。

要查判定为什么是这个结论，加 `PAR_DEBUG=1` 再跑同一条命令，它往 stderr 打字面证据、默认完全静默：
- `[par] stale <file> tool=<mergiraf|git> ok=<true|false>` —— `guard` 的基线预检用了哪个合并工具、结论是否可合；
- `[par] realMerge <file> …` / 每文件合并结论 —— 有活认领时逐文件的三方合并结果；
- 落地路径上的 `realMerge` 同名输出，用来看 `land` 与预检是否一致（预检说能合、落地却冲突，就是驱动没生效）。

脚本自己找 node（PATH 上找不到就试 `/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/opt/node-current/bin`），并把 `par` 临时挂进 PATH，所以不依赖谁的 shell 配置。换机器或换目录后要确认可移植，直接这样跑一遍，两边的段数和 rc 序列应当完全一致：

```bash
mkdir -p /tmp/relcheck && cp -R ~/.agents/skills/parallel-agents /tmp/relcheck/
(cd /tmp/relcheck/skills/parallel-agents && env -i HOME="$HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin bash scripts/smoke-test.sh)
```

合并能力单独量：`bash scripts/merge-bench.sh`（临时仓库、零依赖、合并与变基两路各一次），用来确认这台机器上语法级合并到底解掉哪些冲突。它不进每次改动的 gate，环境变了或想验证新语言支持时才跑。

返工落在哪一步单独量：`bash scripts/rework-bench.sh`（三个场景、裸 git 与 par 两臂）。它只认两个数——冲突落地后主检出的带标记文件数、以及 `guard` 的 rc——不看耗时。填 `guard` 那一列必须在 B 落地**之前**问，落地一失败 wb 就停在变基冲突里，那时再问什么都已晚，这一列会是假的。

已实测的关键事实（改动这些代码前先复核）：

- `mergiraf merge <base> <mine> <theirs> -p <路径>` 必须给路径名——它靠名字判语言；不给会报参数错、stdout 为空，而"空输出"会被误读成"合得动"。`merge3` 因此强制传 `file`，并且只在 `mergiraf` 真的以 0/1 退出时才采信结果。
- 没有活着的认领 ≠ 不交叠：`guard` 还会拿 `merge-base` / 本分支 / 基线当前做一次三方合并，对方 land 完清了租约的情况同样能拦住（smoke 里有这条，rc=3）。
- 合并驱动在 `git rebase` 里同样生效，实测：同一组同行 import 改动，装了驱动 rebase 干净、不装冲突 1 文件。这条必须成立——`par sync` 靠变基、`par land` 先变基再合并，驱动若只在 merge 里生效，预检的"能合"就是假承诺。
- mergiraf 的能力边界有两个方向，别混：**能合**同一行上的并列元素（import 列表各加一个、对象字面量各加一个键），行级合并在这里必冲突；**不能合**同一函数里相邻语句的编辑，两臂都冲突。`scripts/merge-bench.sh` 的输出就是这条的现场证据（4 样例里 2 个增益）。所以"同文件同函数可并行"只在并列元素这一层成立，相邻语句仍要排队。
- 认领表是 `claims/<slug>/<owner>.json`，一个 glob 目录下可以有多个持有者文件；`<owner>.json` 是唯一的持有单元，目录不是锁。
- `.gitattributes` / `.gitignore` 必须由 `par init` **提交**，否则 worktree 拿不到 `merge=mergiraf` 驱动。
- 任何 git 调用前要剥掉宿主注入的 `GIT_CONFIG_COUNT` + `GIT_CONFIG_VALUE_*`（没有配对的 `GIT_CONFIG_KEY_*` 会让 git rc=128）。
- 删掉调用进程脚下的 worktree 之后，Node 的 `process.cwd()` 就 ENOENT，之后每条命令都炸；`par` 因此**不删当前目录所在的 worktree**，只报一句让人先 `cd` 出去。

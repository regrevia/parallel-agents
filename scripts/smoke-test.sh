#!/usr/bin/env bash
# par 冒烟测试：隔离仓库、同模块交叠编辑、串行落地、冲突归属
set -u
# 有些 CLI 包装器会注入 GIT_CONFIG_COUNT 却不给 GIT_CONFIG_KEY_*，git 一读就 fatal
if [ "${GIT_CONFIG_COUNT:-0}" != "0" ] && [ -z "${GIT_CONFIG_KEY_0:-}" ]; then
  unset GIT_CONFIG_COUNT
  for v in $(env | grep -o '^GIT_CONFIG_VALUE_[0-9]*'); do unset "$v"; done
fi
# 断言：只 print 不算测试。期望与实测不等就记一笔，末尾统一 exit 1。
_FAILED=0
eq() { # eq <名称> <实测> <期望>
  if [ "$2" = "$3" ]; then echo "$1: $2（期望$3）"
  else echo "FAIL $1: 实测 [$2]，期望 [$3]"; _FAILED=$((_FAILED + 1)); fi
}
has() { # has <名称> <文本> <子串> <期望行数>
  _n=$(printf '%s' "$2" | grep -c -- "$3" || true); eq "$1" "${_n:-0}" "$4"
}

# 脚本自带路径：不写死本机绝对路径，装到任何目录都能跑
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PAR="${PAR:-$HERE/par.mjs}"
# node 不在 PATH 上时不要一路 rc=127 假绿：先找一遍，找不到就明确停下
NODE="${NODE:-$(command -v node || true)}"
if [ -z "$NODE" ]; then
  for c in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.local/opt/node-current/bin/node"; do
    [ -x "$c" ] && { NODE="$c"; break; }
  done
fi
if [ -z "$NODE" ]; then
  echo "smoke-test: 找不到 node（Node 20+ 必须有）。装好后重跑，或 NODE=/path/to/node bash scripts/smoke-test.sh" >&2
  exit 1
fi
[ -f "$PAR" ] || { echo "smoke-test: 找不到 $PAR" >&2; exit 1; }
# 给 `par` 一个真的在 PATH 上的入口，doctor 的 PATH 检查才有意义（缺它只是 WARN，不该让整段静默失败）
BIN="$(mktemp -d)/bin"
mkdir -p "$BIN" && ln -sf "$PAR" "$BIN/par" && export PATH="$BIN:$PATH"
R=$(mktemp -d /tmp/par-smoke.XXXXXX)
cd "$R" || exit 1
git init -q -b main; git config user.email a@b.c; git config user.name t
mkdir -p app lib
printf 'v1\nv2\nv3\n' > app/feature.ts
printf 'v1\nv2\nv3\nv4\nv5\nv6\n' > lib/shared.ts
printf 'x\n' > README.md
git add -A; git commit -qm init
INIT=$(git rev-parse HEAD)

echo "### doctor（init 前：应报缺项并 exit 1）"; "$NODE" "$PAR" doctor >/dev/null 2>&1; echo "rc=$? (期望1)"
echo "### init"; "$NODE" "$PAR" init; echo "rc=$?"
echo "### doctor（init 后：应全绿 exit 0）"; "$NODE" "$PAR" doctor | grep -E '^(WARN)' || echo "无 WARN"; echo "doctor rc=${PIPESTATUS[0]}（期望0）"
"$NODE" "$PAR" new bad..ref >/dev/null 2>&1
eq "拒绝 Git 无效分支名" "$([ "$?" -ne 0 ] && echo 拒绝)" 拒绝
echo "### new"; "$NODE" "$PAR" new mod-a --as agent-a --task auth; "$NODE" "$PAR" new mod-b --as agent-b --task pay
if command -v mergiraf >/dev/null; then
  eq "新 worktree 的 TS 文件启用语法合并" "$(git -C "$R/.agents/worktrees/mod-a" check-attr merge -- app/feature.ts)" "app/feature.ts: merge: mergiraf"
fi
(cd "$R/.agents/worktrees/mod-a" && "$NODE" "$PAR" handoff "下一步：复查 auth") || exit 1
_recovered=$(cd "$R/.agents/worktrees/mod-a/app" && "$NODE" "$PAR" resume)
has "另一个进程能恢复交接" "$_recovered" "下一步：复查 auth" 1
_other=$(cd "$R/.agents/worktrees/mod-b" && "$NODE" "$PAR" resume)
has "相邻 worktree 隔离交接" "$_other" "下一步：复查 auth" 0
echo "### claim app/ by a"; "$NODE" "$PAR" claim app/ --as agent-a; echo "rc=$?"
echo "### b claims app/feature.ts：还没有内容改动，共享租约放行 (expect 0)"; "$NODE" "$PAR" claim app/feature.ts --as agent-b; echo "rc=$?"
echo "### guard as a（自己是持有者，expect 0）"; "$NODE" "$PAR" guard app/feature.ts --as agent-a; echo "rc=$?"
echo "### guard as b（都还没动手，expect 0）"; "$NODE" "$PAR" guard app/feature.ts --as agent-b; echo "rc=$?"

echo "### 两边都改同一文件"
cd "$R/.agents/worktrees/mod-a" && printf 'export const a = 2\n' > app/feature.ts && git commit -qam "a: rewrite head"
cd "$R/.agents/worktrees/mod-b" && printf 'v1\nv2 CHANGED BY B\nv3\n' > app/feature.ts && git commit -qam "b: same file"

echo "### 现在真有内容交叠：guard as b (expect 3)"
cd "$R" && "$NODE" "$PAR" guard app/feature.ts --as agent-b; echo "rc=$?"
echo "### 共享租约：路径交叠但内容不交叠，必须放行"
"$NODE" "$PAR" new mod-s1 --as agent-s1 --task s1 >/dev/null
"$NODE" "$PAR" new mod-s2 --as agent-s2 --task s2 >/dev/null
cd "$R/.agents/worktrees/mod-s1" && mkdir -p lib && printf 'export const s1 = 1\n' > lib/a.ts && git add -A && git commit -qm "s1: new file in lib/" && cd "$R"
"$NODE" "$PAR" claim lib/ --as agent-s1 >/dev/null
cd "$R/.agents/worktrees/mod-s2" && printf 'v1\nv2 BY S2\nv3\nv4\nv5\nv6\n' > lib/shared.ts && git commit -qam "s2: edit v2" && cd "$R"
echo "   s2 claims lib/shared.ts：与 s1 的 lib/ 路径交叠、内容无交集 (expect 0)"
"$NODE" "$PAR" claim lib/shared.ts --as agent-s2; echo "rc=$?"
echo "   guard as s2 (expect 0 并说明共享)"; "$NODE" "$PAR" guard lib/shared.ts --as agent-s2; echo "rc=$?"

echo "### 同一文件不同行：内容真交叠但可三方合并，也必须放行"
"$NODE" "$PAR" new mod-s3 --as agent-s3 >/dev/null
cd "$R/.agents/worktrees/mod-s3" && printf 'v1\nv2\nv3\nv4\nv5 BY S3\nv6\n' > lib/shared.ts && git commit -qam "s3: edit v3" && cd "$R"
echo "   s3 claims lib/shared.ts：与 s2 同文件不同行 (expect 0)"
"$NODE" "$PAR" claim lib/shared.ts --as agent-s3; echo "rc=$?"
echo "   guard as s3 (expect 0 并说明共享)"; "$NODE" "$PAR" guard lib/shared.ts --as agent-s3; echo "rc=$?"

echo "### 同一文件同一行：真冲突必须拦"
"$NODE" "$PAR" new mod-s4 --as agent-s4 >/dev/null
cd "$R/.agents/worktrees/mod-s4" && printf 'v1\nv2 BY S4\nv3\nv4\nv5\nv6\n' > lib/shared.ts && git commit -qam "s4: edit v2 same line as s2" && cd "$R"
echo "   claim as s4 (expect 1)"; "$NODE" "$PAR" claim lib/shared.ts --as agent-s4; echo "rc=$?"
echo "   guard as s4 (expect 3)"; "$NODE" "$PAR" guard lib/shared.ts --as agent-s4; echo "rc=$?"
SLUG=$(ls -d "$R/.git/par/claims/"lib_shared.ts-* 2>/dev/null | head -1)
# s2/s3 共享（不同行可合），s4 与 s2 改同一行被拒；s1 的 glob 是 lib/，落在另一个 slug 目录，比 $SLUG 多不出来
echo "   $SLUG 下持有者：$(ls "$SLUG"/*.json 2>/dev/null | wc -l | tr -d ' ') 个（期望 2：s2 + s3；s4 同行已拒）"
"$NODE" "$PAR" who lib/shared.ts

echo "### land mod-b first"; cd "$R" && "$NODE" "$PAR" land mod-b --test "true"; echo "rc=$?"
echo "### sync mod-a (expect conflict 4)"; cd "$R" && "$NODE" "$PAR" sync mod-a; echo "rc=$?"
echo "### conflicts 归属（有冲突 exit 3）"; cd "$R/.agents/worktrees/mod-a" 2>/dev/null && "$NODE" "$PAR" conflicts; echo "rc=$? (期望3)"
echo "### 解冲突后继续"
cd "$R/.agents/worktrees/mod-a" && printf 'export const a = 2\nv1\nv2 CHANGED BY B\nv3\n' > app/feature.ts && git add -A && GIT_EDITOR=true git rebase --continue >/dev/null 2>&1; echo "rebase rc=$?"
echo "### rerere 记录（会话级 status 不可靠，看 rr-cache 落盘）"
echo "rr-cache 条目: $(find "$R/.git/rr-cache" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l | tr -d ' ')（期望≥1）"
echo "rerere 已启用: $(git config --get rerere.enabled), autoupdate: $(git config --get rerere.autoupdate)"
echo "### 基线已经走了、自己还没 sync：guard 必须在写之前就拦住（不能等到 land 才冲突）"
cd "$R" && printf 'export const shared = 1\n' > app/shared.ts && git add -A && git commit -qm "main: 加 shared.ts" >/dev/null 2>&1
cd "$R" && "$NODE" "$PAR" new mod-s --as agent-s >/dev/null 2>&1
cd "$R/.agents/worktrees/mod-s" && "$NODE" "$PAR" sync mod-s >/dev/null 2>&1
cd "$R" && printf 'export const shared = 2\n' > app/shared.ts && git commit -qam "main: shared 改同一行" >/dev/null 2>&1
cd "$R/.agents/worktrees/mod-s" && printf 'export const shared = 3\n' > app/shared.ts
"$NODE" "$PAR" guard app/shared.ts --as agent-s >/dev/null 2>&1; echo "rc=$?（期望 3：同一行、基线已变、无活认领）"
git checkout -q -- . 2>/dev/null
printf 'export const unrelated = 1\n' > app/unrelated.ts
"$NODE" "$PAR" guard app/unrelated.ts --as agent-s >/dev/null 2>&1; echo "rc=$?（期望 0：不相干的新文件）"
cd "$R" && "$NODE" "$PAR" gc --merged >/dev/null 2>&1

echo "### land mod-a"; cd "$R" && "$NODE" "$PAR" land mod-a --test "true"; echo "rc=$?"
echo "### status"; "$NODE" "$PAR" status
echo "### log"; cd "$R" && git log --oneline | head -6
echo "### 主检出是否完好"; git status --porcelain; echo "--- feature.ts ---"; cat app/feature.ts
echo "### RERUN: 同样冲突二次出现，rerere 应自动解"
"$NODE" "$PAR" new mod-c --from "$INIT" --as agent-c >/dev/null
cd "$R/.agents/worktrees/mod-c" && printf 'v1\nv2 CHANGED BY B\nv3\n' > app/feature.ts && git commit -qam "c: same hunks as b"
cd "$R" && "$NODE" "$PAR" land mod-c --test "true"; echo "rc=$?"
echo "--- RERUN 后 feature.ts（期望已被 rerere 自动解成 B 的版本，无冲突标记）---"
grep -c '<<<<<<<\|>>>>>>>' "$R/app/feature.ts" 2>/dev/null | sed 's/^/冲突标记数: /'
cat "$R/app/feature.ts"
echo "WORKDIR=$R"

echo "### 落地被拒：land.lock 必须释放、主检出必须干净"
cd "$R" && "$NODE" "$PAR" new mod-d --from "$INIT" --as agent-d >/dev/null
cd "$R/.agents/worktrees/mod-d" && printf 'v1 CONFLICT\nv2\nv3\n' > app/feature.ts && git commit -qam "d: clashing line"
cd "$R" && "$NODE" "$PAR" land mod-d --test "true"; echo "land rc=$? (期望4)"
echo "land.lock: $([ -e "$R/.git/par/land.lock" ] && echo 残留 || echo 已释放)"
echo "主检出: $(git status --porcelain | grep -v .gitignore | head -3 | wc -l | tr -d ' ') 个改动（期望0）"
echo "worktree 仍在: $([ -d "$R/.agents/worktrees/mod-d" ] && echo yes)"
cd "$R" && "$NODE" "$PAR" status | head -3

echo "### gc --merged：已落地的 worktree 能回收，脚下的那个不删"
cd "$R" && "$NODE" "$PAR" new mod-e --from "$INIT" --as agent-e >/dev/null
cd "$R/.agents/worktrees/mod-e" && printf 'v1\nv2\nv3\n// e\n' > app/extra.ts && git add -A && git commit -qm "e: own file"
cd "$R" && "$NODE" "$PAR" land mod-e --no-remove --test "true" >/dev/null 2>&1; echo "land rc=$?"
cd "$R/.agents/worktrees/mod-e" && "$NODE" "$PAR" gc --merged; echo "--- 站着不删: $([ -d "$R/.agents/worktrees/mod-e" ] && echo yes || echo no)"
cd "$R" && "$NODE" "$PAR" gc --merged; echo "--- 回主检出再 gc: $([ -d "$R/.agents/worktrees/mod-e" ] && echo 仍在 || echo 已回收)"
echo "主检出仍干净: $(git status --porcelain | grep -v .gitignore | wc -l | tr -d ' ') 个改动（期望0）"

echo "### copy-ignored：新 worktree 缺的本地文件能补"
cd "$R" && printf '.env\n' >> .gitignore && printf 'TOKEN=<占位>\n' > .env && git add .gitignore && git commit -qm "chore: ignore .env"
"$NODE" "$PAR" new mod-f --as agent-f --copy-ignored >/dev/null 2>&1
echo "新 worktree 有 .env: $([ -f "$R/.agents/worktrees/mod-f/.env" ] && cat "$R/.agents/worktrees/mod-f/.env" || echo 没有)"
printf 'TOKEN=<占位-改过>\n' > "$R/.env" && cd "$R" && "$NODE" "$PAR" copy-ignored mod-f >/dev/null
echo "复制是新覆盖旧的: $(cat "$R/.agents/worktrees/mod-f/.env")"
echo ".env 未进版本库: $(cd "$R/.agents/worktrees/mod-f" && git status --porcelain | wc -l | tr -d ' ') 个改动（期望0）"

echo "### 预检跳过：git 不支持 merge-tree --write-tree 时不能误报成交叠"
SHIM="$(mktemp -d)/bin"; mkdir -p "$SHIM"
cat > "$SHIM/git" <<EOF
#!/bin/bash
if [ "\$1" = "merge-tree" ]; then echo "error: unknown option \\\`write-tree'" >&2; exit 129; fi
exec "$(command -v git)" "\$@"
EOF
chmod +x "$SHIM/git"
cd "$R" && "$NODE" "$PAR" new mod-g --from "$INIT" --as agent-g >/dev/null
cd "$R/.agents/worktrees/mod-g" && printf 'v1\nv2\nv3\n// g\n' > app/skip.ts && git add -A && git commit -qm "g: old git"
cd "$R"
_out=$(PATH="$SHIM:$PATH" "$NODE" "$PAR" land mod-g --test "true" 2>&1); echo "land rc=$? (期望0)"
echo "$_out" | grep -q '预检跳过' && echo "已提示跳过: yes" || echo "已提示跳过: no"
echo "主检出: $(git status --porcelain | grep -v .gitignore | head -3 | wc -l | tr -d ' ') 个改动（期望0）"
echo "主检出: $(git status --porcelain | grep -v .gitignore | head -3 | wc -l | tr -d ' ') 个改动（期望0）"

echo "### 停在变基冲突里的 worktree：guard 必须先说清状态，不能报 OK（否则会照着假信号继续写）"
# 上一步 mod-g 已落地回收；这里造一个真交叠并且只在 land 时才撞上的场景
cd "$R" && "$NODE" "$PAR" new mod-h --from "$INIT" --as agent-h >/dev/null
cd "$R" && "$NODE" "$PAR" new mod-i --from "$INIT" --as agent-i >/dev/null
cd "$R/.agents/worktrees/mod-h" && printf 'LINE2 BY H\n' >> app/feature.ts && git add -A && git commit -qm "h: 追加同一位置"
cd "$R/.agents/worktrees/mod-i" && printf 'LINE2 BY I\n' >> app/feature.ts && git add -A && git commit -qm "i: 追加同一位置"
cd "$R" && "$NODE" "$PAR" land mod-h --test "true" >/dev/null 2>&1; echo "h 先落地 rc=$?"
cd "$R" && "$NODE" "$PAR" land mod-i --test "true" >/dev/null 2>&1; echo "i 落地 rc=$?（期望4：真交叠，停在变基里）"
echo "wb 停在变基中: $([ -d "$R/.git/worktrees/mod-i/rebase-merge" ] && echo yes || echo no)"
_g=$(cd "$R/.agents/worktrees/mod-i" && "$NODE" "$PAR" guard app/feature.ts --as agent-i 2>&1); _grc=$?
echo "$_g" | head -2; echo "mid-rebase guard rc=${_grc}（期望3，且不能是 OK）"
cd "$R/.agents/worktrees/mod-i" && git rebase --abort >/dev/null 2>&1; echo "abort 后干净: $(git status --porcelain | wc -l | tr -d ' ') 个改动（期望0）"

echo "### 落地排队可见：被挡住的人要知道在等谁、排第几（不能是无声 sleep）"
cd "$R" && "$NODE" "$PAR" new mod-j --from "$INIT" --as agent-j >/dev/null
cd "$R/.agents/worktrees/mod-j" && printf 'v1\nv2\nv3\n// j\n' > app/j.ts && git add -A && git commit -qm "j: own file"
_now=$(( $(date +%s) * 1000 ))
mkdir -p "$R/.git/par/land.lock"
printf '{"owner":"agent-holder","ts":%s,"pid":1}\n' "$_now" > "$R/.git/par/land.lock/owner.json"
cd "$R" && { "$NODE" "$PAR" land mod-j --test "true" --wait 30 --as agent-j >/tmp/par-q.log 2>&1; echo "land rc=$?" >>/tmp/par-q.log; } &
_bg=$!
sleep 4
echo "排队提示: $(grep -c '落地排队' /tmp/par-q.log) 行（期望1，只报一次）"
echo "等的人写进登记: $(grep -l 'agent-holder' "$R"/.git/par/land.waiting/*.json 2>/dev/null | wc -l | tr -d ' ') 个（期望1）"
echo "--- status 里的队列 ---"; "$NODE" "$PAR" status | grep -E '落地中|落地队列'
echo "--- list 里的排队标记 ---"; "$NODE" "$PAR" list | grep '排队'
rm -rf "$R/.git/par/land.lock"
wait "$_bg"
tail -1 /tmp/par-q.log
echo "放行后自己报轮到了: $(grep -c '轮到你了' /tmp/par-q.log) 行（期望1）"
echo "落地锁已释放: $([ -e "$R/.git/par/land.lock" ] && echo 残留 || echo 已释放)"
echo "排队登记已清空: $(ls "$R"/.git/par/land.waiting/*.json 2>/dev/null | wc -l | tr -d ' ') 个（期望0）"
echo "land-wait 已进事件流: $(grep -c 'land-wait' "$R/.git/par/log.jsonl") 条（期望1）"
echo "主检出: $(cd "$R" && git status --porcelain | grep -v .gitignore | wc -l | tr -d ' ') 个改动（期望0）"

echo "### 共改提示：没人认领的路径也要能看出"历来一起改"的另一半"
cd "$R" && "$NODE" "$PAR" new mod-k --from "$INIT" --as agent-k >/dev/null
cd "$R/.agents/worktrees/mod-k" && printf 'a1\n' > app/pair-a.ts && printf 'b1\n' > app/pair-b.ts && git add -A && git commit -qm "k: 两个文件一起动"
cd "$R/.agents/worktrees/mod-k" && printf 'a2\n' > app/pair-a.ts && printf 'b2\n' > app/pair-b.ts && git commit -qam "k: 再一起动一次"
cd "$R/.agents/worktrees/mod-k" && printf 'z\n' > app/lonely.ts && git add -A && git commit -qm "k: 单独的文件"
cd "$R/.agents/worktrees/mod-k" && "$NODE" "$PAR" claim app/pair-b.ts --as agent-k >/dev/null
_w=$(cd "$R/.agents/worktrees/mod-k" && "$NODE" "$PAR" who app/pair-a.ts 2>&1)
has "共改块" "$_w" '共改' 1
has "盯到的伙伴" "$_w" 'pair-b.ts' 1
has "标了持有者" "$_w" 'agent-k' 2
has "无关文件不刷" "$(cd "$R/.agents/worktrees/mod-k" && "$NODE" "$PAR" who app/lonely.ts 2>&1)" '共改' 0
has "缺路径直接说用法" "$(cd "$R/.agents/worktrees/mod-k" && "$NODE" "$PAR" who 2>&1)" '用法' 1

echo "### 崩溃残留不装死：留下的落地锁会被抢回来，排队登记不会永远挂着"
cd "$R" && "$NODE" "$PAR" new mod-l --from "$INIT" --as agent-l >/dev/null
cd "$R/.agents/worktrees/mod-l" && printf 'l\n' > app/l.ts && git add -A && git commit -qm "l: own file"
# 正常路径绝不会走到过期判定，只能把 ts 伪造成 20 分钟前，模拟落地进程被 kill -9
mkdir -p "$R/.git/par/land.lock"
printf '{"owner":"agent-crashed","ts":%s,"pid":1}\n' "$(( ($(date +%s) - 1200) * 1000 ))" > "$R/.git/par/land.lock/owner.json"
cd "$R" && { "$NODE" "$PAR" land mod-l --test "true" --as agent-l >/tmp/par-l.log 2>&1; echo "land rc=$?" >>/tmp/par-l.log; } &
_bg=$!
for _i in $(seq 40); do grep -q '^land rc=' /tmp/par-l.log 2>/dev/null && break; sleep 1; done
wait "$_bg"
has "残留锁被抢过来接着落地" "$(cat /tmp/par-l.log)" '已合并' 1
eq "抢过来落地而不是超时退出" "$(grep -c '^land rc=0$' /tmp/par-l.log || true)" 1
eq "抢完锁已释放" "$([ -e "$R/.git/par/land.lock" ] && echo 残留 || echo 已释放)" 已释放

echo "### 等不到就说清楚：超时提示要给占了多久、什么时候会被抢、下一步做什么"
cd "$R" && "$NODE" "$PAR" new mod-m --from "$INIT" --as agent-m >/dev/null
cd "$R/.agents/worktrees/mod-m" && printf 'm\n' > app/m.ts && git add -A && git commit -qm "m: own file"
mkdir -p "$R/.git/par/land.lock"
printf '{"owner":"agent-slow","ts":%s,"pid":1}\n' "$(( $(date +%s) * 1000 ))" > "$R/.git/par/land.lock/owner.json"
cd "$R" && _m=$("$NODE" "$PAR" land mod-m --test "true" --wait 6 --as agent-m 2>&1); _mrc=$?
has "报了等了多久" "$_m" '已等' 1
has "报了对方持锁多久" "$_m" '它持锁' 1
has "报了兜底阈值" "$_m" '900s 会被当成崩溃残留' 1
eq "超时 rc（不能假绿 0）" "${_mrc}" 1
eq "超时后没留下自己的排队登记" "$(ls "$R"/.git/par/land.waiting/*.json 2>/dev/null | wc -l | tr -d ' ')" 0
rm -rf "$R/.git/par/land.lock"

echo "### 排队的死人也算死人：gc 顺手清掉过期的排队登记"
mkdir -p "$R/.git/par/land.waiting"
printf '{"owner":"agent-phantom","ts":%s,"pid":1}\n' "$(( ($(date +%s) - 1200) * 1000 ))" > "$R/.git/par/land.waiting/phantom.json"
eq "gc 前登记数" "$(ls "$R"/.git/par/land.waiting/*.json 2>/dev/null | wc -l | tr -d ' ')" 1
eq "status 不回显过期登记（死人不上队列）" "$(cd "$R" && "$NODE" "$PAR" status | grep -c 'agent-phantom' || true)" 0
_gc=$(cd "$R" && "$NODE" "$PAR" gc 2>&1)
has "gc 报出清掉谁" "$_gc" '清理过期排队登记 agent-phantom' 1
eq "gc 后登记数" "$(ls "$R"/.git/par/land.waiting/*.json 2>/dev/null | wc -l | tr -d ' ')" 0
eq "过期阈值只有一处来源" "$(grep -c '900_000' "$PAR" || true)" 1
eq "默认等待不短于过期阈值" "$(grep -c "arg('wait', Math.ceil(STALE_LAND_MS / 1000)" "$PAR" || true)" 1

echo "### 落地锁只管动主检出那一下"
# 两个各带 3 秒测试、改不同文件的 agent 并发落地。锁若还包着测试与 sync，
# 墙钟必然 ≥6s；拆开之后应当接近一次测试的长度。这里只断言"没串起来"这个事实，
# 不写死毫秒阈值（CI 机器慢会抖），用"第二个开始排队的时间点"当判据。
_R2=$(mktemp -d /tmp/par-smoke-lk.XXXXXX)
cd "$_R2" || exit 1
git init -q . && git config user.email a@b.c && git config user.name smoke
mkdir -p app && echo base > app/base.ts && git add -A && git commit -qm init
_LK0=$(git rev-parse HEAD)
"$NODE" "$PAR" init >/dev/null 2>&1
git add -A && git commit -qm "par init" >/dev/null 2>&1
_LK0=$(git rev-parse HEAD)
"$NODE" "$PAR" new lk1 --from "$_LK0" --as lk-a >/dev/null 2>&1
"$NODE" "$PAR" new lk2 --from "$_LK0" --as lk-b >/dev/null 2>&1
(cd "$_R2/.agents/worktrees/lk1" && echo x > app/x.ts && git add -A && git commit -qm x)
(cd "$_R2/.agents/worktrees/lk2" && echo y > app/y.ts && git add -A && git commit -qm y)
cd "$_R2" || exit 1
_LK_T0=$(date +%s)
"$NODE" "$PAR" land lk1 --test "sleep 3" --as lk-a >/tmp/par-lk1.log 2>&1 &
_LKB1=$!
"$NODE" "$PAR" land lk2 --test "sleep 3" --as lk-b >/tmp/par-lk2.log 2>&1 &
_LKB2=$!
wait "$_LKB1"; _LKRC1=$?
wait "$_LKB2"; _LKRC2=$?
_LK_EL=$(( $(date +%s) - _LK_T0 ))
eq "两个并发落地都成功" "${_LKRC1}${_LKRC2}" "00"
eq "墙钟低于串行的 6s（测试在锁外）" "$([ "$_LK_EL" -lt 6 ] && echo 低于 || echo 不低于)" "低于"
eq "改不同文件时主检出 0 污染" "$(git status --porcelain | grep -v .gitignore | wc -l | tr -d ' ')" 0
eq "两个都真进了基线" "$(git log --oneline | grep -c 'app/[xy].ts\|lk[12]' || true)" 2
has "排队的那个报了在等谁" "$(cat /tmp/par-lk1.log /tmp/par-lk2.log)" '落地排队' 1
eq "锁代码里不再 spawn sleep 进程" "$(grep -c "execFileSync('sleep'" "$PAR" || true)" 0
_eq_poll=$(grep -c 'sleepSync(poll)' "$PAR" || true)
eq "改成同步退避轮询" "${_eq_poll}" 1

echo "### 读路径不随 worktree 数膨胀：每行只该问 git 两次"
# 一遍 par list 的成本必须落在「每个 worktree 常数次」上，而不是每行重复问基线、
# 重复列 worktree、ahead/behind 各跑一次 rev-list。用计数 shim 把子进程数当断言。
_R4=$(mktemp -d /tmp/par-smoke-rp.XXXXXX)
cd "$_R4" || exit 1
git init -q -b main; git config user.email a@b.c; git config user.name t
mkdir -p app && echo 'x=1' > app/rp.ts && git add -A && git commit -qm seed
"$NODE" "$PAR" init >/dev/null 2>&1; git add -A && git commit -qm "par init"
_RP_INIT=$(git rev-parse HEAD)
for _i in 1 2; do
  "$NODE" "$PAR" new "rp$_i" --from "$_RP_INIT" --as "rp-ag$_i" >/dev/null 2>&1
  ( cd "$_R4/.agents/worktrees/rp$_i" && echo "// rp$_i" >> "app/rp$_i.ts" 2>/dev/null || echo "// rp$_i" > "app/rp$_i.ts"
    git add -A && git commit -qm "rp$_i" >/dev/null 2>&1 )
done
_REAL_GIT=$(command -v git)
_GC=$(mktemp -d)/bin; mkdir -p "$_GC"
printf '#!/bin/sh\necho x >> %s/calls.log\nexec "%s" "$@"\n' "$_GC" "$_REAL_GIT" > "$_GC/git"
chmod +x "$_GC/git"
: > "$_GC/calls.log"
_RP_OUT=$(PATH="$_GC:$PATH" "$NODE" "$PAR" list 2>&1)
_RP_N=$(wc -l < "$_GC/calls.log" | tr -d ' ')
# 3 个 worktree（含主检出）：旧版每行 8 次，这里给 2N+6 的上界，留一次常识余量。
eq "每行只问 git 常数次" "$([ "$_RP_N" -le 12 ] && echo 收住 || echo 膨胀)" "收住"
eq "行数没被优化掉" "$(printf '%s' "$_RP_OUT" | grep -c 'par/rp' || true)" 2
eq "领先数还在" "$(printf '%s' "$_RP_OUT" | grep -c '+1/-0' || true)" 2
cd "$R" || exit 1

echo "### 别人改着同一处、只是没认领，写之前就得点名"
# 认领是自愿的，所以「没人认领」不等于「没人改」。两个都不认领、各改同一行，
# guard 若只看认领文件就会一路放行，直到变基中间才炸——那时已经写完。
_G1=$(mktemp -d /tmp/par-smoke-gl.XXXXXX)
cd "$_G1" || exit 1
git init -q -b main >/dev/null 2>&1
git config user.email a@b.c; git config user.name t
mkdir -p app && printf 'l1\nl2\nl3\nl4\nl5\n' > app/g.ts
git add -A && git commit -qm seed
"$NODE" "$PAR" init >/dev/null 2>&1; git add -A && git commit -qm "par init"
_G_INIT=$(git rev-parse HEAD)
"$NODE" "$PAR" new ga --from "$_G_INIT" --as agA >/dev/null 2>&1
"$NODE" "$PAR" new gb --from "$_G_INIT" --as agB >/dev/null 2>&1
_GA="$_G1/.agents/worktrees/ga"; _GB="$_G1/.agents/worktrees/gb"
( cd "$_GA" && sed -i.bak 's/^l1$/A1/' app/g.ts && rm -f app/g.ts.bak
  git add -A && git commit -qm A1 ) >/dev/null 2>&1
_G_COM=$( cd "$_GB" && "$NODE" "$PAR" guard app/g.ts --as agB 2>&1 ); _G_RC=$?
eq "已提交未认领也点名" "$(printf '%s' "$_G_COM" | grep -c 'agA' || true)" 1
eq "不拦人：rc 仍是 0" "$_G_RC" 0
( cd "$_GA" && git reset -q --hard HEAD~1 && sed -i.bak 's/^l1$/A2/' app/g.ts && rm -f app/g.ts.bak ) >/dev/null 2>&1
_G_DIRTY=$( cd "$_GB" && "$NODE" "$PAR" guard app/g.ts --as agB 2>&1 )
eq "脏工作区未认领也点名" "$(printf '%s' "$_G_DIRTY" | grep -c 'agA' || true)" 1
_G_FREE=$( cd "$_GB" && "$NODE" "$PAR" guard app/other.ts --as agB 2>&1 )
eq "没人碰的文件不点名" "$(printf '%s' "$_G_FREE" | grep -c 'agA' || true)" 0
eq "干净文件照样 OK" "$(printf '%s' "$_G_FREE" | grep -c '^OK' || true)" 1
echo "### 主检出切走或 detached 时，land 不得合入错误位置"
(cd "$_GB" && echo gb > gb.txt && git add gb.txt && git commit -qm gb)
git switch -qc review
for target in review detached; do
  if [ "$target" = detached ]; then git switch -q --detach; fi
  "$NODE" "$PAR" land gb --no-remove >/dev/null 2>&1
  eq "$target 拒绝落地" "$?" 5
  eq "$target HEAD 未变" "$(git rev-parse HEAD)" "$_G_INIT"
  eq "$target 基线未变" "$(git rev-parse main)" "$_G_INIT"
done
git switch -q main
echo upstream > app/g.ts
git add app/g.ts && git commit -qm upstream
"$NODE" "$PAR" sync ga >/dev/null 2>&1
eq "恢复本地改动冲突时 sync 报错" "$?" 4
eq "冲突文件可定位" "$(git -C "$_GA" diff --name-only --diff-filter=U)" app/g.ts
export PAR_SMOKE_BASE="$_G1"
_DRIFT=$("$NODE" "$PAR" land gb --no-remove --test 'git -C "$PAR_SMOKE_BASE" commit -qm during-test --allow-empty' 2>&1)
eq "基线前进仍按既有策略落地" "$?" 0
has "提示最终组合未经测试" "$_DRIFT" "最终组合未经测试" 1
cd "$R" || exit 1

echo
if [ "$_FAILED" -ne 0 ]; then
  echo "FAILED ${_FAILED} 项断言"
  exit 1
fi
echo "全部断言通过"

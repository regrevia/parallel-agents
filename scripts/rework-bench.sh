#!/usr/bin/env bash
# 双臂对照：同一个「两个 agent 改到同一处」的场景，返工落在哪一步。
#   裸 git 臂 —— 各自 worktree 写，落地直接 git merge
#   par 臂    —— 写前 guard 预检 + 串行落地（par land）
# 只量两件机制真正承诺、且能机器判定的事：
#   1) 冲突发生时，主检出会不会被冲突标记污染（污染了就得人工 abort 才能继续）
#   2) 对方已落地、你基线已旧时，能不能在写之前就被拦下
# 它不承诺「减少冲突个数」——改到同一行该冲突还是冲突。量这个就是量错东西。
# 用法：bash scripts/rework-bench.sh
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PAR="$HERE/par.mjs"
NODE="${NODE:-$(command -v node || true)}"
if [ -z "$NODE" ]; then
  for c in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.local/opt/node-current/bin/node"; do
    [ -x "$c" ] && { NODE="$c"; break; }
  done
fi
[ -n "$NODE" ] || { echo "rework-bench: 找不到 node" >&2; exit 1; }
[ -f "$PAR" ] || { echo "rework-bench: 找不到 $PAR" >&2; exit 1; }
unset GIT_CONFIG_COUNT
for k in $(env | grep -o '^GIT_CONFIG_[A-Z_]*_[0-9]*'); do unset "$k"; done

# 名字 \t 文件 \t 基线 \t A 的写 \t B 的写   （\n 由 printf %b 展开）
CASES=$(cat <<'CASES'
同一行都改	app/f.ts	v1\nv2\nv3\n	v1\nA改\nv3\n	v1\nB改\nv3\n
同函数相邻语句	app/f.ts	export function f() {\n  const a = 1\n  return a\n}\n	export function f() {\n  const a = 1\n  const b = 2\n  return a\n}\n	export function f() {\n  const a = 1\n  const c = 3\n  return a\n}\n
同文件不同行	app/f.ts	v1\nv2\nv3\nv4\nv5\nv6\n	v1\nA改\nv3\nv4\nv5\nv6\n	v1\nv2\nv3\nv4\nB改\nv6\n
CASES
)

# 只看主检出（$R 本身，排除 worktree），冲突标记文件数
main_marked() { ( cd "$1" && git grep -l '^<<<<<<<' -- . 2>/dev/null | grep -c . ) ; }

one() {
  arm="$1"; name="$2"; file="$3"; base="$4"; aside="$5"; bside="$6"
  R=$(mktemp -d "${TMPDIR:-/tmp}/par-rw.XXXXXX") || return 1
  cd "$R" || return 1
  git init -q -b main .
  git config user.email par-bench@users.noreply.github.com
  git config user.name bench
  git config commit.gpgsign false
  git config core.hooksPath /dev/null
  mkdir -p "$(dirname "$file")"
  printf '%b' "$base" > "$file"
  git add -A && git commit -qm base --no-verify

  if [ "$arm" = par ]; then
    "$NODE" "$PAR" init >/dev/null 2>&1
    "$NODE" "$PAR" new wa --as A >/dev/null 2>&1
    "$NODE" "$PAR" new wb --as B >/dev/null 2>&1
    WA="$R/.agents/worktrees/wa"; WB="$R/.agents/worktrees/wb"
  else
    git worktree add -q .wt/wa -b wa >/dev/null 2>&1
    git worktree add -q .wt/wb -b wb >/dev/null 2>&1
    WA="$R/.wt/wa"; WB="$R/.wt/wb"
  fi

  printf '%b' "$aside" > "$WA/$file"
  ( cd "$WA" && git add -A && git commit -qm a --no-verify )
  printf '%b' "$bside" > "$WB/$file"
  ( cd "$WB" && git add -A && git commit -qm b --no-verify )

  # ① A 先落地
  if [ "$arm" = par ]; then
    "$NODE" "$PAR" land wa --test true >/dev/null 2>&1
  else
    git merge -q --no-ff -m "land a" wa >/dev/null 2>&1
  fi

  # ② 写前拦：此刻 B 基线已旧、A 的改动已在基线里，B 打算在这处再写一笔之前先问一句。
  #    必须放在 B 落地之前问——落地一旦失败 wb 会停在变基冲突里，那时再问就没有意义了。
  guard=-
  if [ "$arm" = par ]; then
    "$NODE" "$PAR" guard "$file" --as B >/dev/null 2>&1; guard=$?
  fi

  # ③ B 落地：看主检出有没有被冲突标记污染
  if [ "$arm" = par ]; then
    "$NODE" "$PAR" land wb --test true >/dev/null 2>&1; land=$?
  else
    git merge -q --no-ff -m "land b" wb >/dev/null 2>&1; land=$?
  fi
  if [ "$land" -eq 0 ]; then
    pol=0
  else
    pol=$(main_marked "$R")          # 冲突落地后主检出里还剩几个带标记的文件
    # 裸臂必须人工善后；par 臂按设计已还原，这里做同样的善后让后续步骤可比
    ( cd "$R" && git merge --abort 2>/dev/null; git rebase --abort 2>/dev/null )
  fi
  pol=$([ "${pol:-0}" -gt 0 ] && echo 1 || echo 0)

  echo "$name|$arm|$land|$pol|$guard"
  cd /; rm -rf "$R"
}

RAW="${TMPDIR:-/tmp}/par-rw-raw.txt"; : > "$RAW"
printf '%-16s %-4s %-8s %-12s %s\n' 场景 臂 落地B 主检出污染 写前拦
while IFS=$'\t' read -r name file base aside bside; do
  [ -n "${name:-}" ] || continue
  for arm in bare par; do
    line=$(one "$arm" "$name" "$file" "$base" "$aside" "$bside") || { echo "$name/$arm 跑挂了"; continue; }
    echo "$line" >> "$RAW"
    IFS='|' read -r n a l p g <<<"$line"
    printf '%-16s %-4s %-8s %-12s %s\n' "$n" "$a" "$l" "$p" "$g"
  done
done <<< "$CASES"

echo
awk -F'|' '
  $2=="bare" { b++; if ($3!=0) b_conf++; if ($4==1) b_pol++ }
  $2=="par"  { p++; if ($3!=0) p_conf++; if ($4==1) p_pol++; if ($5==3) p_block++ }
  END {
    printf "裸 git 臂：%d 个场景，%d 个落地冲突、全都把冲突标记留在主检出（%d 个，要人工 abort 才能继续）\n", b, b_conf, b_pol
    printf "par 臂　：%d 个场景，%d 个落地冲突、把冲突标记留在主检出 %d 个；写前拦下 %d 个（还没写就停）\n", p, p_conf, p_pol, p_block
    printf "冲突个数两臂一样——那不是机制改的东西。它改的是冲突落在哪一步、以及主检出会不会脏。\n"
  }
' "$RAW"
echo "raw=$RAW"

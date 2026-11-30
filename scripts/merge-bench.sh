#!/usr/bin/env bash
# 量 mergiraf 到底减少了多少冲突：同一组样例，跑「注册了 merge=mergiraf 驱动」与
# 「只有行级合并」两臂，比较 git merge 的退出码与冲突文件数。
# 用法：bash scripts/merge-bench.sh [样例数]   零依赖，临时仓库建在 $TMPDIR。
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
unset GIT_CONFIG_COUNT
for k in $(env | grep -o '^GIT_CONFIG_[A-Z_]*_[0-9]*'); do unset "$k"; done

R="$(mktemp -d "${TMPDIR:-/tmp}/par-bench.XXXXXX")"
cd "$R" || exit 2
git init -q -b main .
git config user.email par-bench@users.noreply.github.com
git config user.name bench
git config commit.gpgsign false
git config core.hooksPath /dev/null

printf 'import { a } from "./a"\nimport { b } from "./b"\n\nexport const cfg = { x: 1, y: 2 }\n\nexport function f() {\n  return 1\n}\n' > u.ts
git add -A && git commit -qm base --no-verify

# 一个样例 = 名字 + 两边各自的 python 改写 + 期望行级会不会冲突
samples() {
  cat <<'CASES'
同行 import 各加一个	import { a }	import { a, z1 }	import { b }	import { b, z2 }
相邻语句各加一行	return 1	return 1 + 10	export function f	return 2
非相邻：配置与函数体	x: 1, y: 2	x: 10, y: 2	return 1	return 99
同一行对象各加一个键	x: 1, y: 2	x: 1, y: 2, z: 3	x: 1, y: 2	x: 1, y: 2, w: 4
CASES
}

arm() {
  attrs="$1"; pa="$2"; pb="$3"
  git checkout -q main
  git branch -qD arm-a arm-b 2>/dev/null
  if [ "$attrs" = on ]; then
    printf '*.ts merge=mergiraf\n' > .gitattributes
    git config merge.mergiraf.name mergiraf
    git config merge.mergiraf.driver 'mergiraf merge --git %O %A %B -s %S -x %X -y %Y -p %P'
  else
    printf '' > .gitattributes
    git config --unset merge.mergiraf.name 2>/dev/null
    git config --unset merge.mergiraf.driver 2>/dev/null
  fi
  git add .gitattributes && git commit -qm "attrs=$attrs" --no-verify >/dev/null 2>&1

  git checkout -q -b arm-a
  python3 -c "import sys;p,a,b=sys.argv[1:];s=open(p).read();assert a in s,a;open(p,'w').write(s.replace(a,b,1))" u.ts "$pa" "$pb" || return 9
  git commit -qam a --no-verify >/dev/null

  git checkout -q main && git checkout -q -b arm-b
  python3 -c "import sys;p,a,b=sys.argv[1:]
s=open(p).read();assert a in s,a;open(p,'w').write(s.replace(a,b,1))" u.ts "$4" "$5" || return 9
  git commit -qam b --no-verify >/dev/null

  git checkout -q arm-a && git merge arm-b -m merged >/dev/null 2>&1
  rc=$?
  n=$(git diff --name-only --diff-filter=U | wc -l | tr -d ' ')
  git merge --abort >/dev/null 2>&1
  echo "$rc $n"
}

verdict() { [ "$1" = 0 ] && echo 干净 || echo "冲突($2 文件)"; }

printf '%-26s %-18s %-18s %s\n' 样例 "有 mergiraf" "仅行级" 差异
gain=0; total=0
while IFS=$'\t' read -r name a1 a2 b1 b2; do
  [ -z "$name" ] && continue
  total=$((total + 1))
  read -r rc_on n_on <<<"$(arm on "$a1" "$a2" "$b1" "$b2")"
  read -r rc_off n_off <<<"$(arm off "$a1" "$a2" "$b1" "$b2")"
  same=$([ "$rc_on" = "$rc_off" ] && echo 一致 || echo 增益)
  [ "$same" = 增益 ] && [ "$rc_on" = 0 ] && gain=$((gain + 1))
  printf '%-26s %-18s %-18s %s\n' "$name" "$(verdict "$rc_on" "$n_on")" "$(verdict "$rc_off" "$n_off")" "$same"
done < <(samples)

# 驱动在 rebase 里也生效吗？land / sync 都走 rebase，这条必须单独验，
# 否则「merge 能合」会被误当成「落地能合」。用独立文件 rb.ts，不跟上面的样例抢 u.ts。
rebase_arm() {
  attrs="$1"
  git checkout -q main 2>/dev/null
  git branch -qD rb-a 2>/dev/null
  git checkout -q main -- . 2>/dev/null
  printf 'import { a } from "./a"\nimport { b } from "./b"\n' > rb.ts
  if [ "$attrs" = on ]; then
    printf '*.ts merge=mergiraf\n' > .gitattributes
    git config merge.mergiraf.name mergiraf
    git config merge.mergiraf.driver 'mergiraf merge --git %O %A %B -s %S -x %X -y %Y -p %P'
  else
    printf '' > .gitattributes
    git config --unset merge.mergiraf.name 2>/dev/null
    git config --unset merge.mergiraf.driver 2>/dev/null
  fi
  git add -A && git commit -qm "rb base attrs=$attrs" --no-verify >/dev/null 2>&1
  git checkout -q -b rb-a
  python3 -c "import sys;p,a,b=sys.argv[1:]
s=open(p).read();assert a in s,a;open(p,'w').write(s.replace(a,b,1))" rb.ts 'import { a }' 'import { a, z1 }' || return 9
  git commit -qam rb-a --no-verify >/dev/null
  git checkout -q main
  python3 -c "import sys;p,a,b=sys.argv[1:]
s=open(p).read();assert a in s,a;open(p,'w').write(s.replace(a,b,1))" rb.ts 'import { b }' 'import { b, z2 }' || return 9
  git commit -qam rb-main --no-verify >/dev/null
  git checkout -q rb-a
  git rebase main >/dev/null 2>&1
  r=$?
  git rebase --abort >/dev/null 2>&1
  echo "$r"
}
on_rc=$(rebase_arm on); off_rc=$(rebase_arm off)
echo
printf '%-26s %-18s %-18s %s\n' "rebase（land/sync 走这条）" "$([ "$on_rc" = 0 ] && echo 干净 || echo 冲突)" "$([ "$off_rc" = 0 ] && echo 干净 || echo 冲突)" "$([ "$on_rc" = 0 ] && [ "$off_rc" != 0 ] && echo 增益 || echo 一致)"

echo
echo "样例 $total 个，mergiraf 解掉了 $gain 个本会冲突的样例"
echo "仓库留在 ${R}（想手动看两臂就 cd 进去，分支 arm-a / arm-b）"
[ "$gain" -gt 0 ] && exit 0
echo "没有增益：mergiraf 没装（brew install mergiraf），或这些样例本来就落在它的能力之外" >&2
exit 1

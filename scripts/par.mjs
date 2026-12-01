#!/usr/bin/env node
/**
 * par — 多 agent 并行开发的租约 / 认领 / 落地工具。
 * 零依赖，只要求 git 2.38+（land 的预检用 merge-tree --write-tree）。状态放在 git common dir 下（<git-common>/par），
 * 因此主检出与所有 worktree 共享同一份认领表，且永远不会被提交或误删。
 *
 * 命令：
 *   par init                            初始化状态目录 + git 合并配置（rerere / zdiff3 / mergiraf）
 *   par new <name> [--from ref] [--as AGENT] [--task 文本] [--copy-ignored]
 *   par list                            所有 worktree + 租约 + 脏状态 + 领先/落后 + 落地中/排队
 *   par claim <path|glob> ... --as A [--ttl 秒] [--wait 秒] [--steal]
 *                                       路径交叠但内容能三方合上 → 共享租约放行
 *   par release <path|glob> ... | --all --as A
 *   par who <path>                      这个路径现在归谁；没人认领时给「历来共改」提示
 *   par guard <path> --as A             写前检查：交叠的内容无法自动合并才退出码 3
 *                                       （对方已 land、租约已清、基线已走的情况同样拦）
 *   par sync <name>                     把 worktree 变基到基线分支（冲突时就地停下并列出归属）
 *   par land <name> [--test "cmd"] [--no-remove]   串行落地：排队→变基→测试→合并→清理
 *                                       排队时只报一次「在等谁、排第几」，不刷进度
 *   par conflicts                       列出所有 worktree 的冲突文件与其认领人
 *   par status                          一屏总览（落地中/排队明细 + 每个 agent 在哪、改什么）
 *   par gc [--ttl 秒] [--merged]        清理过期认领、孤儿租约、已进基线的 worktree
 *   par copy-ignored <name>             把这个 worktree 缺的本地忽略文件从主检出补过去
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import os from 'node:os'

// 宿主（某些 CLI 包装器）会注入 GIT_CONFIG_COUNT 却不给 GIT_CONFIG_KEY_*，
// git 一读到就 fatal: missing config key。这里把不完整的注入剥掉，别让它毒死每条命令。
const childEnv = (() => {
  const env = { ...process.env }
  const count = Number(env.GIT_CONFIG_COUNT ?? 0)
  if (count > 0 && !env.GIT_CONFIG_KEY_0) {
    delete env.GIT_CONFIG_COUNT
    for (const key of Object.keys(env)) if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) delete env[key]
  }
  return env
})()

const G = (args, cwd = process.cwd(), allowFail = false) => {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: childEnv }).trim()
  } catch (error) {
    if (allowFail) return null
    const msg = (error.stderr || error.message || '').toString().trim()
    throw new Error(`git ${args.join(' ')}: ${msg}`)
  }
}

const commonDir = G(['rev-parse', '--path-format=absolute', '--git-common-dir'], process.cwd(), true)
if (!commonDir) {
  if (!G(['rev-parse', '--is-inside-work-tree'], process.cwd(), true)) {
    console.error(`par: 当前目录不在 git 仓库里（${process.cwd()}）`)
    process.exit(2)
  }
  console.error('par: 读不到 git 目录结构，检查 git 版本（需要 2.30+）')
  process.exit(2)
}
const ROOT = path.dirname(commonDir) // 主工作区路径
const STATE = path.join(commonDir, 'par')
const CLAIMS = path.join(STATE, 'claims')
const LEASES = path.join(STATE, 'leases')
const LAND_LOCK = path.join(STATE, 'land.lock')
// 排队登记单独放一层：落地结束时会 rmSync(LAND_LOCK, recursive)，放里面会被连锅端。
const LAND_WAIT = path.join(STATE, 'land.waiting')
// 锁被留下超过这个时间就当崩溃残留抢过来。默认 --wait 必须比它长，否则持锁进程刚死时
// 一次 par land 会在锁还没过期时就自己超时退出，永远等不到那次抢占。
const STALE_LAND_MS = 900_000
const now = () => Date.now()
const sleepSync = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

const sec = (ms) => `${Math.round(ms / 1000)}s`

// ------------------------------------------------------- 可合并性证明
// 共享租约：不靠"这个路径归谁"猜，而是把两边的真实内容做一次三方合并，
// 合得动就放行（双方都写同一文件也不返工），合不动才拦。
let MIRAF = null
const hasMiraraf = () => {
  if (MIRAF !== null) return MIRAF
  try { execFileSync('mergiraf', ['--version'], { stdio: 'ignore', env: childEnv }); MIRAF = true } catch { MIRAF = false }
  return MIRAF
}

// 三方合并三个文件内容（base / mine / theirs），返回 { ok, text }。
// name 必须是仓库内相对路径：mergiraf 靠它判语言，给不出名字它会直接报参数错，
// 空 stdout 会被误读成"合得动"——那正是 claim 放行、guard 拦人的来源。
const merge3 = (basePath, minePath, theirsPath, name) => {
  if (hasMiraraf()) {
    const out = run(['mergiraf', 'merge', basePath, minePath, theirsPath, '-p', name], ROOT, true)
    // 只认它真的跑成功（退出码 0/1）；报错时 stdout 是空的，不能当可合
    if (out.ok || out.code === 1) return { ok: !out.stdout.includes('<<<<<<<'), text: out.stdout, tool: 'mergiraf' }
  }
  const out = run(['git', 'merge-file', '-p', minePath, basePath, theirsPath], ROOT, true)
  return { ok: out.code === 0, text: out.stdout, tool: 'git' }
}

const run = (args, cwd, allowFail = false) => {
  try {
    const stdout = execFileSync(args[0], args.slice(1), { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: childEnv })
    return { ok: true, code: 0, stdout }
  } catch (error) {
    const stdout = (error.stdout || '').toString()
    if (allowFail) return { ok: false, code: error.status ?? 1, stdout, stderr: (error.stderr || '').toString() }
    throw error
  }
}

const mkdirp = (dir) => fs.mkdirSync(dir, { recursive: true })
const readJson = (file, fallback = null) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}
const writeJson = (file, value) => {
  mkdirp(path.dirname(file))
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`)
  fs.renameSync(tmp, file)
}
const slug = (glob) => `${glob.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 60)}-${crypto.createHash('sha1').update(glob).digest('hex').slice(0, 8)}`
const log = (event) => {
  mkdirp(STATE)
  fs.appendFileSync(path.join(STATE, 'log.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`)
}

const arg = (name, fallback = undefined) => {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? fallback : process.argv[i + 1]
}
const flag = (name) => process.argv.includes(`--${name}`)
const positional = () => process.argv.slice(3).filter((a, i, all) => !a.startsWith('--') && !(i > 0 && all[i - 1].startsWith('--')))
const rest = (from) => {
  const out = []
  for (let i = from; i < process.argv.length; i++) {
    const a = process.argv[i]
    if (a === '--as' || a === '--ttl' || a === '--wait' || a === '--task' || a === '--from') { i++; continue }
    if (a.startsWith('--')) continue
    out.push(a)
  }
  return out
}
// 身份顺序：--as > PAR_AGENT > 从 cwd 反推 worktree 名 > lead。
// cwd 反推是关键：一个 skill 服务所有 agent，靠的是"谁在哪个 worktree 里"而不是每人装一份、每人配一个 env。
function cwdAgent() {
  const rel = path.relative(ROOT, process.cwd())
  const m = /^\.agents\/worktrees\/([^/]+)/.exec(rel)
  if (!m) return ''
  // worktree 名 ≠ agent 名（par new m1 --as agent-a）：先按租约取登记的 agent，取不到才退回目录名。
  try { return JSON.parse(fs.readFileSync(path.join(LEASES, `${m[1]}.json`), 'utf8')).agent || m[1] } catch { return m[1] }
}
const whoami = () => arg('as') || process.env.PAR_AGENT || cwdAgent() || 'lead'

// ahead/behind 本来是两次 rev-list，`--left-right --count A...B` 一次给两个数：
// 左边是只在基线里的（behind），右边是只在 HEAD 里的（ahead）。
function aheadBehind(dir, base) {
  const out = (G(['rev-list', '--left-right', '--count', `${base}...HEAD`], dir, true) || '').trim()
  const [behind, ahead] = out.split(/\s+/)
  return { ahead: ahead ?? '?', behind: behind ?? '?' }
}

// 基线分支一个进程内不会改名，但 baseBranch() 每问一次要 spawn 2–4 个 git。
// par list / par status 会按 worktree 逐个问 ahead/behind，N 个 worktree 就是 6N 次白跑。
let BASE_CACHE = null
function baseBranch() {
  if (BASE_CACHE) return BASE_CACHE
  const remote = G(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], ROOT, true)
  if (remote) return (BASE_CACHE = remote.replace(/^origin\//, ''))
  for (const name of ['main', 'master', 'trunk', 'develop']) {
    if (G(['rev-parse', '--verify', '--quiet', name], ROOT, true)) return (BASE_CACHE = name)
  }
  return (BASE_CACHE = G(['rev-parse', '--abbrev-ref', 'HEAD'], ROOT))
}

function worktreeMap() {
  const out = G(['worktree', 'list', '--porcelain'], ROOT, true) || ''
  const list = []
  let cur = null
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) { cur = { path: line.slice(9) }; list.push(cur) }
    else if (line.startsWith('branch ') && cur) cur.branch = line.slice(7).replace(/^refs\/heads\//, '')
    else if (line.startsWith('HEAD ') && cur) cur.head = line.slice(5)
  }
  return list
}

function findWorktree(name) {
  const list = worktreeMap()
  const exact = list.find(w => w.branch === name || path.basename(w.path) === name)
  if (!exact) throw new Error(`par: 没有名为 ${name} 的 worktree（可用 par list 查看）`)
  return exact
}

function leases() {
  mkdirp(LEASES)
  return fs.readdirSync(LEASES).filter(f => f.endsWith('.json')).map(f => readJson(path.join(LEASES, f))).filter(Boolean)
}

function claimEntries() {
  mkdirp(CLAIMS)
  const out = []
  for (const dir of fs.readdirSync(CLAIMS)) {
    const full = path.join(CLAIMS, dir)
    if (!fs.statSync(full).isDirectory()) continue
    // 同一 glob 可以有多个持有者（共享租约），一个持有者一个文件
    for (const name of fs.readdirSync(full)) {
      if (!name.endsWith('.json')) continue
      const meta = readJson(path.join(full, name))
      if (meta) out.push({ slug: dir, dir: full, file: path.join(full, name), ...meta })
    }
  }
  return out
}

const matches = (claimed, target) => {
  if (claimed === target) return true
  if (claimed.endsWith('/**')) return target.startsWith(claimed.slice(0, -2)) || target === claimed.slice(0, -3)
  if (claimed.endsWith('*')) return target.startsWith(claimed.slice(0, -1))
  return target.startsWith(claimed.endsWith('/') ? claimed : `${claimed}/`)
}

// agent → 它的 worktree 路径（主检出恒在 ROOT），供内容级比对定位内容。
// index 可传 { leases, wts } 复用一次扫描：批量问同一批 agent 时别再各自重扫（各含一次 git）。
function rootOfAgent(agent, index) {
  const lease = (index?.leases ?? leases()).find(l => l.agent === agent)
  if (!lease) return ROOT
  const wt = (index?.wts ?? worktreeMap()).find(w => w.path === lease.dir || path.basename(w.path) === lease.name)
  return wt?.path ?? ROOT
}

function overlapConflict(glob, owner, steal) {
  if (steal) return null
  const myRoot = rootOfAgent(owner)
  for (const held of claimEntries()) {
    if (held.owner === owner) continue
    if (now() - held.ts > held.ttl * 1000) continue
    if (!overlaps(held.glob, glob)) continue
    // 路径交叠 ≠ 内容交叠：拿两边真实改动做一次三方合并，合得动就共享租约
    const verdict = realMerge({ root: myRoot }, { root: rootOfAgent(held.owner) })
    if (verdict.ok) continue
    return { ...held, files: verdict.files }
  }
  return null
}

function overlaps(a, b) {
  const norm = (glob) => glob.replace(/\/+$/, '')
  const aRoot = norm(a).replace(/\/\*+$/, '')
  const bRoot = norm(b).replace(/\/\*+$/, '')
  if (aRoot === bRoot) return true
  return matches(a, bRoot) || matches(b, aRoot) || matches(a, b) || matches(b, a)
}

// 一个 worktree 相对基线的全部改动文件（含已提交与未提交），这才是落地时会撞的东西
const changedCache = new Map()
function changedVsBase(root) {
  if (!root) return []
  const hit = changedCache.get(root)
  if (hit) return hit
  const base = baseBranch()
  const committed = (G(['diff', '--name-only', `${base}...HEAD`], root, true) || '').split('\n').filter(Boolean)
  const worktree = (G(['diff', '--name-only', 'HEAD'], root, true) || '').split('\n').filter(Boolean)
  const untracked = (G(['ls-files', '--others', '--exclude-standard'], root, true) || '').split('\n').filter(Boolean)
  const list = [...new Set([...committed, ...worktree, ...untracked])].filter(f => !f.startsWith('.agents/'))
  changedCache.set(root, list)
  return list
}

// 取某个 worktree 里该文件的当前内容：优先磁盘，其次 HEAD，都没有返回 null（新文件）
function contentOf(root, file) {
  const disk = path.join(root, file)
  if (fs.existsSync(disk) && fs.statSync(disk).isFile()) return fs.readFileSync(disk, 'utf8')
  const head = run(['git', 'show', `HEAD:${file}`], root, true)
  return head.ok ? head.stdout : null
}

// 只保留双方都改过的文件：这才是"误改同一模块"的真正交集
function realMerge(left, right) {
  if (!left?.root || !right?.root) return { ok: true, reason: 'no-content' }
  if (process.env.PAR_DEBUG) console.error(`[par] realMerge ${left.root} vs ${right.root}`)
  const base = baseBranch()
  const mine = new Set(changedVsBase(left.root))
  const theirs = new Set(changedVsBase(right.root))
  const shared = [...mine].filter(f => theirs.has(f))
  if (!shared.length) return { ok: true, reason: 'no-overlap' }
  const blocked = []
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'par-m3-'))
  try {
    for (const file of shared) {
      const baseText = run(['git', 'show', `${base}:${file}`], ROOT, true)
      const mineText = contentOf(left.root, file)
      const theirsText = contentOf(right.root, file)
      // 任一边没读过这文件（纯新增 / 纯删除）交给 git 处理，不在这里判死
      if (!baseText.ok || mineText === null || theirsText === null) continue
      const baseFile = path.join(tmp, 'base')
      const mineFile = path.join(tmp, 'mine')
      const theirsFile = path.join(tmp, 'theirs')
      fs.writeFileSync(baseFile, baseText.stdout)
      fs.writeFileSync(mineFile, mineText)
      fs.writeFileSync(theirsFile, theirsText)
      const r = merge3(baseFile, mineFile, theirsFile, file)
      if (process.env.PAR_DEBUG) console.error(`[par] ${file} left=${left.root} right=${right.root} tool=${r.tool} ok=${r.ok} base=${baseText.ok}`)
      if (!r.ok) blocked.push(file)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  return blocked.length
    ? { ok: false, reason: 'content', files: blocked }
    : { ok: true, reason: 'mergeable', files: shared }
}

function tryClaim(glob, owner, ttl, note, steal) {
  mkdirp(CLAIMS)
  const clash = overlapConflict(glob, owner, steal)
  if (clash) return { ok: false, glob, held: clash }
  const dir = path.join(CLAIMS, slug(glob))
  const file = path.join(dir, `${owner}.json`)
  const body = { glob, owner, ttl, note, ts: now(), pid: process.pid, cwd: process.cwd() }
  const mine = readJson(file)
  // 放行即共享：同 glob 的其他持有者一并回报，作者才知道自己在跟谁合同一处
  const shared = claimEntries()
    .filter(c => c.owner !== owner && (c.slug === slug(glob) || overlaps(c.glob, glob)) && now() - c.ts <= c.ttl * 1000)
    .map(c => c.owner)
  if (mine && now() - mine.ts <= mine.ttl * 1000) {
    writeJson(file, { ...body })
    return { ok: true, glob, renewed: true, shared }
  }
  if (!mine && !shared.length) {
    // 第一个持有者：用目录不存在当原子锁，避免两人同时抢空位
    try {
      fs.mkdirSync(dir, { recursive: false })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  const tookFrom = claimEntries().find(c => c.owner !== owner && c.slug === slug(glob) && steal)
  if (tookFrom) fs.rmSync(tookFrom.file, { force: true })
  writeJson(file, tookFrom ? { ...body, stoleFrom: tookFrom.owner } : body)
  return { ok: true, glob, shared, stoleFrom: tookFrom?.owner }
}

function releaseClaim(glob, owner) {
  const dir = path.join(CLAIMS, slug(glob))
  const mine = readJson(path.join(dir, `${owner}.json`))
  if (mine) {
    fs.rmSync(path.join(dir, `${owner}.json`), { force: true })
    if (fs.existsSync(dir) && !fs.readdirSync(dir).length) fs.rmSync(dir, { recursive: true, force: true })
    return 'released'
  }
  const others = claimEntries().filter(c => c.slug === slug(glob))
  if (!others.length) return 'missing'
  if (!flag('force')) return `held-by-${others.map(c => c.owner).join(',')}`
  fs.rmSync(dir, { recursive: true, force: true })
  return 'released'
}

// ---------------------------------------------------------------- commands

function cmdInit() {
  mkdirp(CLAIMS); mkdirp(LEASES)
  const configFiles = ['.gitignore', ...(hasMiraraf() ? ['.gitattributes'] : [])]
  const cleanFiles = configFiles.filter(file => !G(['status', '--porcelain', '--', file], ROOT))
  const ignores = ['.agents/worktrees/', '.agents/par/']
  const gi = path.join(ROOT, '.gitignore')
  const current = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : ''
  const missing = ignores.filter(line => !current.split('\n').includes(line))
  if (missing.length) fs.writeFileSync(gi, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`)
  const gitops = [
    ['rerere.enabled', 'true'],
    ['rerere.autoupdate', 'true'],
    ['merge.conflictStyle', 'zdiff3'],
    ['merge.renames', 'true'],
    ['fetch.prune', 'true'],
  ]
  for (const [key, value] of gitops) G(['config', key, value], ROOT)
  if (hasMiraraf()) {
    G(['config', 'merge.mergiraf.name', 'mergiraf'], ROOT)
    G(['config', 'merge.mergiraf.driver', 'mergiraf merge --git %O %A %B -s %S -x %X -y %Y -p %P'], ROOT)
    const attrs = path.join(ROOT, '.gitattributes')
    const text = fs.existsSync(attrs) ? fs.readFileSync(attrs, 'utf8') : ''
    const extensions = 'ts,tsx,js,jsx,json,css,scss,html,py,go,rs,java,kt,md,yaml,yml,toml,c,cpp,h'
    const legacy = `*.{${extensions}} merge=mergiraf`
    const rules = extensions.split(',').map(ext => `*.${ext} merge=mergiraf`).join('\n')
    if (text.split('\n').includes(legacy)) {
      fs.writeFileSync(attrs, text.split('\n').map(line => line === legacy ? rules : line).join('\n'))
    } else if (!text.includes('merge=mergiraf')) {
      fs.writeFileSync(attrs, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${rules}\n`)
    }
  }
  const changed = configFiles.filter(file => G(['status', '--porcelain', '--', file], ROOT))
  const generated = changed.filter(file => cleanFiles.includes(file))
  if (generated.length) {
    G(['add', '--', ...generated], ROOT)
    G(['commit', '--only', '-q', '-m', 'chore(par): 登记合并驱动与 worktree 忽略规则', '--', ...generated], ROOT)
    console.log(`已提交 ${generated.join(' ')}`)
  }
  const pending = changed.filter(file => !cleanFiles.includes(file))
  if (pending.length) console.log(`已有本地改动，请检查后自行提交 ${pending.join(' ')}`)
  const prevConfig = readConfig()
  writeJson(path.join(STATE, 'config.json'), {
    base: baseBranch(),
    createdAt: prevConfig.createdAt || new Date().toISOString(),
    // 新 worktree 缺的就是这些：改这里就能让 par new --copy-ignored 带上自己的本地文件
    copyIgnored: prevConfig.copyIgnored || ['.env', '.env.local'],
  })
  console.log(`par 已初始化：状态目录 ${STATE}`)
  console.log(`基线分支 ${baseBranch()}｜rerere 已开启｜${hasMiraraf() ? 'mergiraf 语法级合并已启用' : '未装 mergiraf（brew install mergiraf 后再跑一次 par init）'}`)
}

function readConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(STATE, 'config.json'), 'utf8')) } catch { return {} }
}

// worktree 是新检出，.env / 本地证书 / 缓存这类 gitignore 掉的东西一个都没有，
// 新 worktree 里的测试于是跑不起来。按配置里的名字从主检出复制过去（对应 wt step copy-ignored）。
function copyIgnored(dir) {
  const names = readConfig().copyIgnored || []
  if (!names.length) {
    console.log('没有配置可复制的忽略文件：在 .git/par/config.json 里加 "copyIgnored": [".env", "certs/"]')
    return 0
  }
  let n = 0
  for (const rel of names) {
    const from = path.join(ROOT, rel)
    if (!fs.existsSync(from)) continue
    const to = path.join(dir, rel)
    mkdirp(path.dirname(to))
    fs.cpSync(from, to, { recursive: true, force: true, errorOnExist: false })
    n++
  }
  return n
}

function cmdNew(name) {
  if (!name) throw new Error('用法：par new <name> [--from ref] [--as AGENT] [--task 文本]')
  const from = arg('from', baseBranch())
  const branch = `par/${name}`
  if (G(['check-ref-format', `refs/heads/${branch}`], ROOT, true) === null) {
    throw new Error(`par: 无效的 Git 分支名：${branch}`)
  }
  const dir = path.join(ROOT, '.agents', 'worktrees', name)
  mkdirp(path.dirname(dir))
  G(['worktree', 'add', '-b', branch, dir, from], ROOT)
  const lease = { name, branch, dir, agent: whoami(), task: arg('task', ''), base: from, baseCommit: G(['rev-parse', from], dir), createdAt: new Date().toISOString() }
  writeJson(path.join(LEASES, `${name}.json`), lease)
  log({ event: 'new', ...lease })
  if (flag('copy-ignored')) {
    const n = copyIgnored(dir)
    if (n) console.log(`已复制 ${n} 项本地忽略文件进新 worktree`)
  }
  console.log(`${dir}\n分支 ${branch}（基线 ${from} @ ${lease.baseCommit.slice(0, 8)}）｜agent ${lease.agent}`)
  console.log(`进入：cd ${dir}；落地：par land ${name}`)
}

function cmdList() {
  const leaseMap = new Map(leases().map(l => [l.name, l]))
  const claimList = claimEntries()
  const holding = readJson(path.join(LAND_LOCK, 'owner.json'), null)
  const queueOwners = new Set(waiters().map(w => w.owner))
  const base = baseBranch()
  for (const wt of worktreeMap()) {
    const name = path.basename(wt.path) === path.basename(ROOT) ? '(main)' : path.basename(wt.path)
    const lease = leaseMap.get(name)
    // status 的 XY 里有 U/A/D 组合就是未合并：那些文件本来就躺在同一份输出里，
    // 原来为了数冲突还要再跑一次 diff。
    const lines = (G(['status', '--porcelain'], wt.path, true) || '').split('\n').filter(Boolean)
    const dirty = lines.length
    const { ahead, behind } = aheadBehind(wt.path, base)
    const claims = claimList.filter(c => c.owner === (lease?.agent ?? 'lead')).map(c => c.glob)
    const conflicted = lines.filter(l => /^(DD|AU|UD|UA|DU|AA|UU)/.test(l))
    const agentName = lease?.agent ?? 'lead'
    const flight = holding?.owner === agentName ? ' 落地中' : queueOwners.has(agentName) ? ' 排队' : ''
    console.log(`${name.padEnd(18)} ${(wt.branch || '?').padEnd(26)} +${ahead}/-${behind} 脏${dirty}${conflicted.length ? ` 冲突${conflicted.length}` : ''}${lease ? `  ${lease.agent}${lease.task ? ` · ${lease.task}` : ''}` : ''}${flight}`)
    if (claims.length) console.log(`${''.padEnd(18)} 认领: ${claims.join(', ')}`)
  }
}

function cmdClaim(globs) {
  if (!globs.length) throw new Error('用法：par claim <path|glob> ... --as A [--ttl 900] [--wait 30] [--steal]')
  const owner = whoami()
  const ttl = Number(arg('ttl', 900))
  const waitSec = Number(arg('wait', 0))
  const deadline = now() + waitSec * 1000
  let failed = 0
  for (const glob of globs) {
    let result
    for (;;) {
      result = tryClaim(glob, owner, ttl, arg('task', ''), flag('steal'))
      if (result.ok || now() > deadline) break
      sleepSync(1000)
    }
    if (result.ok) {
      log({ event: 'claim', glob, owner, ...(result.stoleFrom ? { stoleFrom: result.stoleFrom } : {}) })
      const tag = [
        result.renewed ? '续租' : '',
        result.stoleFrom ? `接管自 ${result.stoleFrom}` : '',
        result.shared?.length ? `与 ${result.shared.join(', ')} 共享：内容可合，落地自动收敛` : '',
      ].filter(Boolean).join('；')
      console.log(`OK  ${glob}${tag ? `（${tag}）` : ''}`)
    } else {
      failed++
      console.error(`冲突 ${glob} ← ${result.held.owner} 已改到同一处内容（ttl ${result.held.ttl}s）${result.held.note ? ` · ${result.held.note}` : ''}`)
      for (const file of result.held.files ?? []) console.error(`  ${file}`)
      console.error(`三条出路：par claim ${glob} --as ${owner} --steal 后自己合；让 ${result.held.owner} 先 land；或改到不被占的路径（par who <path> 查）`)
    }
  }
  process.exit(failed ? 1 : 0)
}

function cmdRelease(globs) {
  const owner = whoami()
  const targets = flag('all') ? claimEntries().filter(c => c.owner === owner).map(c => c.glob) : globs
  if (!targets.length) throw new Error('用法：par release <path|glob> ... | --all --as A')
  for (const glob of targets) {
    const result = releaseClaim(glob, owner)
    console.log(`${result === 'released' ? 'OK  ' : result === 'missing' ? 'SKIP' : 'DENY'}  ${glob}${result.startsWith('held-by') ? `（${result}）` : ''}`)
  }
}

// 没有一个认领可问的时候，还有一类撞车是路径看不出来的：这两个文件历来一起改。
// 只用 git 自己的历史算，不落任何新状态；超出最近 600 个提交就不再往后翻。
// --all 是必须的：别人的改动还在自己的分支上，只看当前分支等于只看得见已经落地的部分。
function coChange(target) {
  const out = G(['log', '--all', '-n', '600', '--name-only', '--pretty=format:%x01'], ROOT, true) || ''
  const counts = new Map()
  let together = 0
  for (const block of out.split('\x01')) {
    const files = block.split('\n').map((l) => l.trim()).filter(Boolean)
    if (!files.includes(target)) continue
    together++
    for (const f of files) if (f !== target) counts.set(f, (counts.get(f) || 0) + 1)
  }
  const partners = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  return { together, partners }
}

function cmdWho(target) {
  if (!target) throw new Error('用法：par who <path> --as A')
  const hits = claimEntries().filter(c => matches(c.glob, target))
  const expired = hit => now() - hit.ts > hit.ttl * 1000
  if (!hits.length) console.log(`无人认领：${target}`)
  for (const hit of hits) {
    const age = sec(now() - hit.ts)
    const stale = expired(hit) ? `，已过期（par gc 可清）` : ''
    console.log(`${target} ← ${hit.owner}（glob ${hit.glob}，${age} 前，ttl ${hit.ttl}s${stale}）`)
  }
  const live = hits.filter(h => !expired(h)).length
  if (live > 1) console.log(`\n${live} 个持有者共享此路径：默认状态，落地时由三方合并收敛`)
  // 认领只覆盖「有人声明的路径」。历史共改能补上另一半：没人认领、但历来一起动的文件。
  const { together, partners } = coChange(target)
  const floor = Math.max(2, Math.ceil(together * 0.4))
  const top = together >= 2 ? partners.filter(([, n]) => n >= floor).slice(0, 3) : []
  if (top.length) {
    console.log(`\n共改：近 ${together} 个提交里有它时，也常动这些（不算冲突，只算提示）`)
    for (const [file, n] of top) {
      const owners = claimEntries().filter((c) => matches(c.glob, file) && c.owner && now() - c.ts <= c.ttl * 1000).map((c) => c.owner)
      console.log(`  ${file}  ${n}/${together}${owners.length ? `  ← ${owners.join(', ')}` : ''}`)
    }
    const held = top.flatMap(([file]) => claimEntries().filter((c) => matches(c.glob, file) && now() - c.ts <= c.ttl * 1000).map((c) => c.owner))
    if (held.length) console.log(`  这些文件在 ${[...new Set(held)].join(', ')} 手上，一并改动就各自 par guard`)
  }
}

// 别人的改动可能已经合进基线，而自己这条分支还停在旧的 merge-base 上——
// 这时没有任何认领可问（对方 land 完就清理了），guard 会一路放行，直到 sync 才炸。
// 这里直接拿「merge-base / 我这边 / 基线当前」做一次真实三方合并，把这种情况也挡在写之前。
function staleOverlap(root, file) {
  if (!root || root === ROOT) return null
  const base = baseBranch()
  const mergeBase = (G(['merge-base', 'HEAD', base], root, true) || '').trim()
  if (!mergeBase) return null
  const upstream = (G(['diff', '--name-only', `${mergeBase}..${base}`, '--', file], root, true) || '').trim()
  if (!upstream) return null
  const mine = (G(['diff', '--name-only', mergeBase, '--', file], root, true) || '').trim()
  if (!mine) return null
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'par-st-'))
  try {
    const baseText = G(['show', `${mergeBase}:${file}`], root, true)
    const theirsText = G(['show', `${base}:${file}`], root, true)
    const mineText = contentOf(root, file)
    if (baseText === null || theirsText === null || mineText === null) return null
    const baseFile = path.join(tmp, 'base')
    const mineFile = path.join(tmp, 'mine')
    const theirsFile = path.join(tmp, 'theirs')
    fs.writeFileSync(baseFile, baseText + '\n')
    fs.writeFileSync(mineFile, mineText)
    fs.writeFileSync(theirsFile, theirsText + '\n')
    const r = merge3(baseFile, mineFile, theirsFile, file)
    if (process.env.PAR_DEBUG) console.error(`[par] stale ${file} tool=${r.tool} ok=${r.ok}`)
    return r.ok ? null : { file, since: mergeBase.slice(0, 8) }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

// 变基停在半路时，工作区里的冲突文件是"已经写过、还没收尾"，这时候再往里写只会更乱。
// 先把这个状态认出来，别让 guard 因为"没活认领 + 磁盘上是解冲突中的内容"而误报 OK。
const rebaseInProgress = (root) => {
  for (const state of ['rebase-merge', 'rebase-apply']) {
    const rel = G(['rev-parse', '--git-path', state], root, true)
    if (rel && fs.existsSync(path.resolve(root, rel))) return state
  }
  return null
}

// 认领只覆盖「有人声明过」的路径。两个人都不认领、各自改同一处，guard 会一路放行，
// 直到落地时才在变基中间炸——那时已经写完，返工代价最大。
// 但「写之前」还看不到自己要写的内容，判不了行级交叠，所以这里只报事实不判死：
// 谁的分支从基线岔开、且动过这个文件（脏工作区也算），就点名。判死留给 staleOverlap。
function inFlightEditors(root, file) {
  if (!root) return []
  const base = baseBranch()
  const branches = new Set((G(['for-each-ref', '--format=%(refname:short)', 'refs/heads/par/'], ROOT, true) || '').split('\n'))
  const dirs = leases()
    .filter(l => l.dir && fs.existsSync(l.dir) && path.resolve(l.dir) !== path.resolve(root))
    .map(l => ({ agent: l.agent, dir: l.dir, branch: `par/${l.name}` }))
    .filter(w => branches.has(w.branch))
  if (!dirs.length) return []
  // 一次 git 问完所有人：「谁动过这个文件」。提交部分按分支，脏工作区按目录补两问。
  const touched = new Map()
  const committed = (G(['log', '--name-only', '--pretty=format:@@%S', ...dirs.map(w => w.branch), '--not', base], ROOT, true) || '').split('\n')
  let cur = ''
  for (const line of committed) {
    if (line.startsWith('@@')) { cur = line.slice(2).trim(); continue }
    if (!line.trim() || line.trim() !== file) continue
    const owner = dirs.find(w => w.branch === cur)
    if (owner) touched.set(owner.agent, true)
  }
  for (const w of dirs) {
    if (touched.has(w.agent)) continue
    if (G(['diff', '--quiet', 'HEAD', '--', file], w.dir, true) === null) touched.set(w.agent, true)
  }
  return [...touched.keys()]
}

function cmdGuard(target) {
  if (!target) throw new Error('用法：par guard <path> --as A')
  const owner = whoami()
  const root = rootOfAgent(owner)
  const mid = rebaseInProgress(root)
  if (mid) {
    const unmerged = (G(['diff', '--name-only', '--diff-filter=U'], root, true) || '').split('\n').filter(Boolean)
    console.error(`STOP ${target} → 这个 worktree 还停在变基中（${mid}），先把这次变基收尾再写`)
    for (const file of unmerged) console.error(`  ${file}`)
    console.error(`解冲突后：git rebase --continue；放弃：git rebase --abort`)
    process.exit(3)
  }
  const live = claimEntries().filter(c => matches(c.glob, target) && c.owner !== owner && now() - c.ts <= c.ttl * 1000)
  // 共享租约下同一 glob 有多个持有者，每个都要定位到对方的 worktree；有活认领才扫一遍复用，
  // 没有认领的常见路径不该为这个多付两次 git。
  const index = live.length ? { leases: leases(), wts: worktreeMap() } : null
  const hits = live.map(c => ({ ...c, verdict: realMerge({ root }, { root: rootOfAgent(c.owner, index) }) }))
  const blocking = hits.filter(c => !c.verdict.ok)
  if (!blocking.length) {
    // 没有活着的认领也可能是真交叠：对方已经 land 完、租约清了，基线里却有他改的这一行
    const stale = staleOverlap(root, target)
    if (stale) {
      const wt = path.basename(root || '')
      console.error(`STOP ${target} → 基线（${baseBranch()}）里已经有别人的改动，你这边还停在 ${stale.since}`)
      console.error(`  两边改到同一处，落地时必然冲突`)
      console.error(`改为：${wt ? `par sync ${wt} 先合进来` : '先 par sync 把基线合进来'}，解完再写；或先写别的文件`)
      process.exit(3)
    }
    const shared = hits.filter(c => c.verdict.reason === 'mergeable')
    const flying = inFlightEditors(root, target).filter(a => !hits.some(c => c.owner === a))
    const notes = []
    if (shared.length) notes.push(`与 ${shared.map(c => c.owner).join(', ')} 共享：内容可合，landing 自动收敛`)
    if (flying.length) notes.push(`${flying.join(', ')} 也在改这个文件、未认领；谁先落地决定谁解冲突`)
    console.log(`OK  ${target}${notes.length ? `（${notes.join('；')}）` : ''}`)
    return
  }
  const first = blocking[0]
  console.error(`STOP ${target} → ${first.owner}（${first.glob}）已改到同一处内容`)
  for (const file of first.verdict.files ?? []) console.error(`  ${file}`)
  console.error(`改为：par claim ${target} --as ${owner} --steal 后自己合；或先写别的文件，等 ${first.owner} land 完再 par sync`)
  process.exit(3)
}

function cmdSync(name) {
  const wt = findWorktree(name)
  const base = baseBranch()
  const stashed = (G(['status', '--porcelain'], wt.path) || '').length > 0
  if (stashed) G(['stash', 'push', '-u', '-m', `par sync ${new Date().toISOString()}`], wt.path)
  const rebase = G(['rebase', base], wt.path, true)
  if (rebase === null) {
    const conflicted = (G(['diff', '--name-only', '--diff-filter=U'], wt.path, true) || '').split('\n').filter(Boolean)
    console.error(`冲突未解，已停在变基中：${wt.path}`)
    for (const file of conflicted) {
      const owners = claimEntries().filter(c => matches(c.glob, file)).map(c => c.owner)
      console.error(`  ${file}${owners.length ? ` ← ${owners.join(', ')}` : ' ← 无认领（同文件交叠）'}`)
    }
    console.error(`解冲突后：cd ${wt.path} && git rebase --continue，再 par land ${name}；放弃：git rebase --abort`)
    const error = new Error('sync-conflict')
    error.exitCode = 4
    throw error
  }
  if (stashed && G(['stash', 'pop'], wt.path, true) === null) {
    const error = new Error(`par: ${name} 已变基，但恢复本地改动失败；请在 ${wt.path} 检查 git status 和 git stash list`)
    error.exitCode = 4
    throw error
  }
  if (G(['rerere', 'status'], wt.path, true)) console.log(`rerere 已复用历史解冲突记录`)
  console.log(`${name} 已变基到 ${base}（${G(['rev-parse', '--short', 'HEAD'], wt.path)}）`)
}

// 排队的人是谁、排第几。只靠 land.lock/owner.json 只能看到「占用中」，看不到后面排了几个人。
function waiters() {
  if (!fs.existsSync(LAND_WAIT)) return []
  return fs.readdirSync(LAND_WAIT)
    .filter(f => f.endsWith('.json'))
    .map(f => readJson(path.join(LAND_WAIT, f)))
    .filter(w => w && now() - w.ts < STALE_LAND_MS)
    .sort((a, b) => a.ts - b.ts)
}

function acquireLandLock(owner, timeoutSec) {
  const start = now()
  const deadline = start + timeoutSec * 1000
  const mine = path.join(LAND_WAIT, `${slug(owner)}.json`)
  mkdirp(STATE)
  let queued = null
  let poll = 60
  try {
    for (;;) {
      try {
        fs.mkdirSync(LAND_LOCK, { recursive: false })
        writeJson(path.join(LAND_LOCK, 'owner.json'), { owner, ts: now(), pid: process.pid })
        if (queued !== null) {
          const waited = sec(now() - queued)
          log({ event: 'land-go', owner, waited })
          console.log(`轮到你了（排队 ${waited}）`)
        }
        return
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        const held = readJson(path.join(LAND_LOCK, 'owner.json'), { owner: '?', ts: now() })
        if (now() - held.ts > STALE_LAND_MS) { fs.rmSync(LAND_LOCK, { recursive: true, force: true }); continue }
        if (now() > deadline) throw new Error(`par: 落地队列被 ${held.owner} 占用（已等 ${sec(now() - start)}，它持锁 ${sec(now() - held.ts)}）；锁超过 ${sec(STALE_LAND_MS)} 会被当成崩溃残留抢过来，重试一次就能排上`)
        if (queued === null) {
          // 只在第一次被挡时报一次，然后安静等：报的是「在等谁、排第几」，不是进度条
          queued = now()
          mkdirp(LAND_WAIT)
          writeJson(mine, { owner, ts: queued, pid: process.pid, heldBy: held.owner })
          log({ event: 'land-wait', owner, heldBy: held.owner })
          const ahead = waiters().filter(w => w.owner !== owner && w.ts <= queued).length
          console.log(`落地排队：${held.owner} 正在落地，你排第 ${ahead + 1} 位`)
        }
        // 定长 2s 轮询意味着平均多等 1s，且每轮 spawn 一个 sleep 进程。
        // 改成同步阻塞 + 递增退避：刚被挡时反应快，长队列也不会把 CPU 烧掉。
        sleepSync(poll)
        poll = Math.min(poll * 2, 1000)
      }
    }
  } finally {
    if (queued !== null) fs.rmSync(mine, { force: true })
  }
}

function cmdLand(name) {
  const wt = findWorktree(name)
  const owner = whoami()
  const base = baseBranch()
  const checkTarget = () => {
    const ref = G(['symbolic-ref', '--quiet', 'HEAD'], ROOT, true)
    if (ref !== `refs/heads/${base}` || wt.path === ROOT) {
      const error = new Error(`par: 落地需要主检出位于 ${base}，且源 worktree 与主检出不同`)
      error.exitCode = 5
      throw error
    }
  }
  checkTarget()
  // 锁只该包住"动主检出"那一下。sync 和测试都在自己的 worktree 里跑，不碰 index，
  // 把它们放进锁内等于让改不同文件的 agent 也排在一起等测试跑完。
  const dirty = (G(['status', '--porcelain'], wt.path) || '').trim()
  if (dirty) {
    const error = new Error(`par: ${name} 有未提交改动，先提交再落地`)
    error.exitCode = 5
    throw error
  }
  cmdSync(name)
  const test = arg('test')
  const testedHead = test ? G(['rev-parse', 'HEAD'], wt.path) : null
  if (test) {
    console.log(`跑测试：${test}`)
    execFileSync('bash', ['-lc', test], { cwd: wt.path, stdio: 'inherit', env: childEnv })
  }
  acquireLandLock(owner, Number(arg('wait', Math.ceil(STALE_LAND_MS / 1000) + 120)))
  try {
    checkTarget()
    if (testedHead && G(['merge-base', '--is-ancestor', 'HEAD', testedHead], ROOT, true) === null) {
      console.error(`基线已前进，测试通过的提交 ${testedHead.slice(0, 12)} 未包含当前基线；最终组合未经测试，继续执行合并预检`)
    }
    // 非破坏性预检：merge-tree 干跑一次（会经过 mergiraf driver），不动主检出也不碰 index
    const probe = run(['git', 'merge-tree', '--write-tree', '--name-only', base, wt.branch], ROOT, true)
    // git < 2.38 没有 --write-tree：那不是冲突，是不支持。此时跳过预检直接走真合并
    // （真合并失败会 abort 还原主检出，安全性由后面的分支兜住），不要把它误报成交叠。
    const probeUnsupported = !probe.ok && /unknown option|unknown switch|usage:/i.test(probe.stderr || '')
    if (probeUnsupported) console.error('预检跳过：这台机器的 git 不支持 merge-tree --write-tree（要 2.38+），改为直接合并，冲突照样 abort 还原')
    if (!probe.ok && !probeUnsupported) {
      const files = probe.stdout.split('\n').map(l => l.trim()).filter(l => l && !/^[0-9a-f]{40}$/.test(l) && !l.includes(' '))
      console.error(`落地被拒：${wt.branch} 与 ${base} 改到同一处内容，主检出未被动过`)
      for (const file of files) {
        const owners = claimEntries().filter(c => matches(c.glob, file)).map(c => c.owner)
        const who = owners.length ? owners.join(', ') : owner
        console.error(`  ${file} ← ${who}`)
      }
      console.error(`在该 worktree 里解、不要解在主检出：cd ${wt.path} && git merge ${base}，解完提交，再 par land ${name}`)
      console.error(`解过一次就记住：rerere 会自动复用同款解冲突（已由 par init 打开）`)
      const error = new Error('land-conflict')
      error.exitCode = 4
      throw error
    }
    const merged = G(['merge', '--no-ff', '-m', `merge par/${name}`, wt.branch], ROOT, true)
    if (merged === null) {
      const conflictsOut = G(['diff', '--name-only', '--diff-filter=U'], ROOT, true) || ''
      G(['merge', '--abort'], ROOT, true)
      console.error(`落地被拒：${wt.branch} 与 ${base} 有真正的交叠，主检出已还原`)
      for (const file of conflictsOut.split('\n').filter(Boolean)) {
        const owners = claimEntries().filter(c => matches(c.glob, file)).map(c => c.owner)
        console.error(`  ${file}${owners.length ? ` ← ${owners.join(', ')}` : ''}`)
      }
      console.error(`在 worktree 里解、不要解在主检出：cd ${wt.path} && git merge ${base}，解完提交，再 par land ${name}`)
      const error = new Error('land-conflict')
      error.exitCode = 4
      throw error
    }
    log({ event: 'land', name, owner, base, head: G(['rev-parse', 'HEAD'], ROOT) })
    console.log(`已合并 ${wt.branch} → ${base}（${G(['rev-parse', '--short', 'HEAD'], ROOT)}）`)
    if (!flag('no-remove')) {
      const state = removeWorktree(wt.path)
      if (state !== 'gone') {
        // 已合并、只是没删掉：这不是失败，分支已经在基线里了
        console.log(`保留 ${wt.path}：${state === 'self' ? '你正站在这个 worktree 里，先 cd 出去再 par gc --merged' : '有未提交改动，先提交或用 --no-remove'}`)
        return
      }
      G(['branch', '-d', wt.branch], ROOT, true)
      fs.rmSync(path.join(LEASES, `${name}.json`), { force: true })
      console.log(`已移除 ${wt.path} 与 ${wt.branch}`)
    }
  } finally {
    fs.rmSync(LAND_LOCK, { recursive: true, force: true })
  }
}

function cmdConflicts() {
  const claimList = claimEntries()
  let total = 0
  for (const wt of worktreeMap()) {
    const conflicted = (G(['diff', '--name-only', '--diff-filter=U'], wt.path, true) || '').split('\n').filter(Boolean)
    for (const file of conflicted) {
      total++
      const owners = claimList.filter(c => matches(c.glob, file)).map(c => c.owner)
      console.log(`${path.basename(wt.path)}  ${file}${owners.length ? ` ← ${owners.join(', ')}` : ''}`)
    }
  }
  if (!total) { console.log('没有冲突'); return 0 }
  return 3
}

// Every linked worktree has its own git dir. Keep handoffs local to that checkout and branch.
function cmdHandoff(save) {
  const dir = G(['rev-parse', '--absolute-git-dir'])
  const branch = G(['symbolic-ref', '--quiet', 'HEAD'], process.cwd(), true)
  const head = G(['rev-parse', '--verify', 'HEAD'], process.cwd(), true)
  const file = path.join(dir, 'par-handoff', slug(branch || head || 'unborn') + '.json')
  if (save) {
    const note = process.argv.slice(3).join(' ').trim()
    if (!note) throw new Error('用法：par handoff "目标；进展与验证；下一步"')
    writeJson(file, { note, head, at: new Date().toISOString() })
    console.log('已保存当前工作区交接')
    return
  }
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null
  if (saved) {
    console.log(`上次交接（${saved.at}）\n${saved.note}`)
    if (head !== saved.head) console.log('交接后 HEAD 已变动，请核对后续提交')
  } else console.log('当前工作区与分支没有交接记录')
  console.log(G(['status', '--short', '--branch']))
  if (head) console.log(G(['log', '-1', '--oneline']))
}

function cmdStatus() {
  const wtList = worktreeMap()
  console.log(`仓库 ${ROOT}｜基线 ${baseBranch()}｜状态目录 ${path.relative(ROOT, STATE)}`)
  console.log(`worktree ${wtList.length}｜租约 ${leases().length}｜认领 ${claimEntries().length}｜落地锁 ${fs.existsSync(LAND_LOCK) ? '占用中' : '空闲'}`)
  const holding = readJson(path.join(LAND_LOCK, 'owner.json'), null)
  // 持锁的人卡住了不用猜：把「还要多久会被当成崩溃残留」直接写在同一行，
  // 这比加进度条有用——它决定你是继续等还是重试。
  if (holding) console.log(`落地中 ${holding.owner}（${sec(now() - holding.ts)}，${sec(Math.max(0, STALE_LAND_MS - (now() - holding.ts)))} 后按崩溃回收）`)
  const queue = waiters()
  if (queue.length) console.log(`落地队列 ${queue.map((w, i) => `${i + 1}. ${w.owner}（等 ${sec(now() - w.ts)}）`).join('｜')}`)
  const stale = claimEntries().filter(c => now() - c.ts > c.ttl * 1000)
  for (const c of stale) console.log(`过期认领 ${c.glob} ← ${c.owner}（${sec(now() - c.ts)} 前，ttl ${c.ttl}s）`)
  const all = leases()
  for (const lease of all) {
    if (!fs.existsSync(lease.dir)) console.log(`孤儿租约 ${lease.name}（目录已删，par gc 清理）`)
  }
  // 并行时最缺的一条：谁在哪、改什么、领先几个提交。撞不撞同一处交给 par who <path>。
  const wts = new Map(wtList.map(w => [path.basename(w.path), w]))
  for (const lease of all) {
    if (!lease.dir || !fs.existsSync(lease.dir)) continue
    const globs = claimEntries().filter(c => c.owner === lease.agent).map(c => c.glob)
    const wt = wts.get(lease.name)
    const ahead = wt ? aheadBehind(wt.path, baseBranch()).ahead : '?'
    console.log(`  ${lease.agent}${lease.task ? ` · ${lease.task}` : ''} → ${lease.name} +${ahead}｜${globs.length ? `认领 ${globs.join(', ')}` : '未认领路径（改到别人认领的路径时 guard 会核内容）'}`)
  }
  if (all.length > 1) console.log('写之前想知道会不会撞：par who <path>')
}

function cmdDoctor() {
  const rows = []
  const add = (ok, name, detail, info = false) => rows.push({ ok, name, detail, info })
  const [major, minor] = (G(['--version'], ROOT, true) || 'git 0.0').replace(/^git version /, '').split('.').map(Number)
  // land 的非破坏性预检用 `git merge-tree --write-tree`，那是 2.38 才有的；
  // 门槛写成 2.30 会让 2.30–2.37 上每次落地都被误报成"改到同一处内容"。
  add(major > 2 || (major === 2 && minor >= 38), 'git 2.38+', `当前 ${major}.${minor}`)
  add(hasMiraraf(), 'mergiraf', hasMiraraf() ? '已装，语法级合并生效' : '未装：brew install mergiraf 后重跑 par init')
  const want = {
    'rerere.enabled': 'true',
    'rerere.autoupdate': 'true',
    'merge.conflictStyle': 'zdiff3',
  }
  for (const [key, value] of Object.entries(want)) {
    const got = G(['config', '--get', key], ROOT, true)
    add(got === value, key, got === value ? value : `当前 ${got ?? '未设置'}（par init 修正）`)
  }
  if (hasMiraraf()) {
    const driver = G(['config', '--get', 'merge.mergiraf.driver'], ROOT, true)
    add(!!driver, 'merge.mergiraf.driver', driver ? '已注册' : '未注册（par init 修正）')
    const attrs = (() => {
      try { return fs.readFileSync(path.join(ROOT, '.gitattributes'), 'utf8') } catch { return '' }
    })()
    add(attrs.includes('merge=mergiraf'), '.gitattributes', attrs.includes('merge=mergiraf') ? '有 merge=mergiraf 规则' : '缺规则（par init 写入）')
    const tracked = (G(['ls-files', '--error-unmatch', '.gitattributes'], ROOT, true) ?? null) !== null
    add(tracked, '.gitattributes 已提交', tracked ? 'worktree 能拿到驱动' : '未提交：worktree 会静默退回行级合并')
  }
  add(fs.existsSync(STATE), '状态目录', fs.existsSync(STATE) ? path.relative(ROOT, STATE) : '缺失（par init 创建）')
  const protectedEnv = Number(process.env.GIT_CONFIG_COUNT ?? 0) > 0 && !process.env.GIT_CONFIG_KEY_0
  add(true, '宿主 env', protectedEnv ? '注入不完整 GIT_CONFIG_*（par 已剥离；裸 git 会 rc=128）' : '正常', protectedEnv)
  // 不能只认 ~/.local/bin/par：装到别处、或换一个安装目录时那条链指的是另一份文件，
  // 于是正确的安装被报成"未挂"。按 PATH 逐项比对，谁指到本文件就认谁。
  const self = (() => { try { return fs.realpathSync(process.argv[1]) } catch { return process.argv[1] } })()
  const linkedAt = (() => {
    for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      const candidate = path.join(dir, 'par')
      try { if (fs.realpathSync(candidate) === self) return candidate } catch { /* 这一项没有 par */ }
    }
    return ''
  })()
  add(Boolean(linkedAt), 'PATH 上的 par', linkedAt ? `${linkedAt} → 本文件` : '未挂（子 agent 需用 node <路径> 调用）')

  for (const row of rows) console.log(`${row.ok ? (row.info ? 'INFO' : 'OK  ') : 'WARN'} ${row.name}：${row.detail}`)
  const bad = rows.filter(r => !r.ok).length
  console.log(bad ? `\n${bad} 项待修：跑 par init 后复查` : '\n全部就绪')
  return bad
}

// 站在要删的 worktree 里删它，删完调用方的 shell 就停在一个不存在的目录上，
// 之后每条命令都 uv_cwd ENOENT。所以不删自己：报一句让人先 cd 出去。
function insideCwd(dir) {
  let cur = ''
  try { cur = process.cwd() } catch { return false }
  return cur === dir || cur.startsWith(dir + path.sep)
}

function removeWorktree(dir) {
  if (insideCwd(dir)) return 'self'
  G(['worktree', 'remove', dir], ROOT, true)
  return fs.existsSync(dir) ? 'dirty' : 'gone'
}

function cmdCopyIgnored(name) {
  const wt = findWorktree(name)
  if (!wt) throw new Error(`par: 找不到 worktree ${name}`)
  const n = copyIgnored(wt.path)
  console.log(n ? `已复制 ${n} 项本地忽略文件到 ${wt.path}` : '没有可复制的文件')
}

function cmdGc() {
  const ttl = Number(arg('ttl', 0))
  let removed = 0
  for (const claim of claimEntries()) {
    if (ttl > 0 ? now() - claim.ts > ttl * 1000 : now() - claim.ts > claim.ttl * 1000) {
      fs.rmSync(claim.file, { force: true }); removed++
      if (fs.existsSync(claim.dir) && !fs.readdirSync(claim.dir).length) fs.rmSync(claim.dir, { recursive: true, force: true })
      console.log(`清理过期认领 ${claim.glob} ← ${claim.owner}`)
    }
  }
  for (const lease of leases()) {
    if (!fs.existsSync(lease.dir)) {
      fs.rmSync(path.join(LEASES, `${lease.name}.json`), { force: true }); removed++
      console.log(`清理孤儿租约 ${lease.name}`)
    }
  }
  // 已落地的 worktree 不会自己消失：land --no-remove 或 merge 失败都会留下，
  // 攒到十几个之后 par list 就没法看了。--merged 按分支是否已在基线里回收（对应 wt step prune）。
  if (flag('merged')) {
    const base = baseBranch()
    const mergedBranches = new Set((G(['branch', '--format=%(refname:short)', '--merged', base], ROOT, true) || '').split('\n').map(l => l.trim()).filter(Boolean))
    for (const lease of leases()) {
      if (!mergedBranches.has(lease.branch)) continue
      if (fs.existsSync(lease.dir)) {
        const state = removeWorktree(lease.dir)
        if (state !== 'gone') {
          console.log(`跳过 ${lease.name}：${state === 'self' ? '你正站在这个 worktree 里，先 cd 出去' : 'worktree 里有未提交改动'}`)
          continue
        }
      }
      G(['branch', '-d', lease.branch], ROOT, true)
      fs.rmSync(path.join(LEASES, `${lease.name}.json`), { force: true }); removed++
      console.log(`清理已落地 worktree ${lease.name}（${lease.branch} 已在 ${base} 里）`)
    }
  }
  // 排队登记是进程写的，进程被杀就会留下：不清掉的话 par status 会一直报一个不存在的排队者。
  if (fs.existsSync(LAND_WAIT)) {
    for (const f of fs.readdirSync(LAND_WAIT).filter(f => f.endsWith('.json'))) {
      const w = readJson(path.join(LAND_WAIT, f))
      if (!w || now() - w.ts > STALE_LAND_MS) {
        fs.rmSync(path.join(LAND_WAIT, f), { force: true }); removed++
        console.log(`清理过期排队登记 ${w ? w.owner : f}`)
      }
    }
  }
  G(['worktree', 'prune'], ROOT, true)
  console.log(`清理完成 ${removed} 项`)
}

// ---------------------------------------------------------------- dispatch

const command = process.argv[2]
const usage = `par init | new <name> [--copy-ignored] | list | claim <glob...> --as A | release <glob...>|--all --as A | who <path> | guard <path> --as A（含基线已走、自己没 sync 的写前拦截） | sync <name> | land <name> [--test CMD]（排队可见） | conflicts | status | handoff "进展与下一步" | resume | gc [--merged] | copy-ignored <name> | doctor`
try {
  switch (command) {
    case 'init': cmdInit(); break
    case 'new': cmdNew(positional()[0]); break
    case 'list': cmdList(); break
    case 'claim': cmdClaim(rest(3)); break
    case 'release': cmdRelease(rest(3)); break
    case 'who': cmdWho(positional()[0]); break
    case 'guard': cmdGuard(positional()[0]); break
    case 'sync': cmdSync(positional()[0]); break
    case 'land': cmdLand(positional()[0]); break
    case 'conflicts': process.exit(cmdConflicts())
    case 'handoff': cmdHandoff(true); break
    case 'resume': cmdHandoff(false); break
    case 'status': cmdStatus(); break
    case 'gc': cmdGc(); break
    case 'copy-ignored': cmdCopyIgnored(positional()[0]); break
    case 'doctor': process.exit(cmdDoctor() ? 1 : 0)
    default: console.log(usage); process.exit(command ? 1 : 0)
  }
} catch (error) {
  const code = error.exitCode ?? 1
  if (code === 1) console.error(error.message || String(error))
  process.exit(code)
}

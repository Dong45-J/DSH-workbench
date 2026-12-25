#!/usr/bin/env node
/**
 * 体检.mjs —— 工作台一键体检（P0-3）
 *
 * 用法（2026-12-14 起：默认是「快照」，深度体检退到 --full）：
 *   node 工具\体检.mjs            # 快照：全台 7 项健康，≤25 行、≤60 秒，有 ✗ 就 exit 1
 *   node 工具\体检.mjs --json     # 同一份判据，机器可读（items[] / summary / exit）
 *   node 工具\体检.mjs --full     # 深度体检 10 类，出报告（工作区\体检报告.md）
 *   node 工具\体检.mjs --fix      # 深度体检 + 顺手修（硬链接、缺目录、过期 stamp、记忆超限自动归档）
 *   node 工具\体检.mjs --quiet    # （仅深度模式）只打印结论
 *
 * 快照查 7 项（宿主 2026-12-14 卡 T-20261214-258 定的口径）：
 *   磁盘 F: 可用 · 五处体积（工具/工作区/数据/备份/引擎数据，数据\ 只数不 stat）
 *   七场景记忆 check（认 场景记忆.mjs 退出码与末行，报最大 §〇）· 硬链接 7/7 双链
 *   看板计数 · 8080/3083 判活（401 算活；8080 DOWN 只算提示）· 最近备份快照
 *   判据只写一遍（判据()），文本与 JSON 都从它渲染。
 *
 * 深度查 10 类（--full / --fix）：
 *   1 七场景 场景记忆.mjs check
 *   2 硬链接 inode：<场景名>场景私有记忆.md ↔ 场景私有记忆.md
 *   3 身份卡 / 场景画像 存在 + 指纹行 + stamp 是否过期
 *   4 共享层索引（索引.json / 记忆地图.json / areas\*.md / memory 目录）
 *   5 各场景 _文件索引.md 里引用的路径是否存在
 *   6 技能归属表 skills\_索引.md 的归属 id 是否有效
 *   7 提交链目录、任务看板、宪法/方法地图 是否在位
 *   8 看板 JSON 真源与 md 视图是否一致
 *   9 顶栏「工具 (Tools)」清单 data\工具清单.json：能解析、路径真实、没漏收脚本
 *  10 记忆体量：各场景主文件 ≤25 KB 红线（与 场景记忆.mjs check 同口径）；--fix 自动把旧段整段搬 归档\ 留指针
 *
 * 输出：快照 → stdout；深度 → 工作区\体检报告.md
 */
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { scenes } from './场景别名.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const MEM = path.join(ROOT, '引擎数据', '.dsh', '场景记忆')
const SHARED = path.join(MEM, '_共享记忆')
const SKILLS = path.join(ROOT, '引擎数据', '.dsh', 'skills')
const OUT = path.join(ROOT, '工作区', '体检报告.md')

const argv = process.argv.slice(2)
// 2026-12-10：看板时间写的是 ISO（2026-12-10T21:35:18+08:00），旧正则只认「YYYY-MM-DD HH:MM」，
// 解析失败还被当成「超期」⇒ 刚建的卡天天报 24h 没动。这里统一用 Date 解析，失败返回 null。
const tsOf = (s) => {
  const str = String(s || '').trim()
  if (!str) return null
  const v = Date.parse(str)
  return Number.isFinite(v) ? v : null
}
const FIX = argv.includes('--fix')
const QUIET = argv.includes('--quiet')

// ===== 快照模式（默认，2026-12-14 卡 T-20261214-258）=====
//   node 工具\体检.mjs           → 全台健康 7 项，≤25 行、≤60 秒，异常 exit 1
//   node 工具\体检.mjs --json    → 同一份判据，机器可读
//   node 工具\体检.mjs --full    → 原来的深度体检 10 类（写 工作区\体检报告.md）
//   node 工具\体检.mjs --fix     → 深度体检 + 顺手修
// 判据只写一遍（判据()），文本与 json 都从它渲染——两处判断迟早会走偏。
const FULL = argv.includes('--full')
const JSON_OUT = argv.includes('--json')
const GB = (b) => (b / 1024 ** 3).toFixed(2) + ' GB'
// 中文按两格宽对齐；不做颜色，纯文本（宿主令：别花）
const W = (s) => [...String(s)].reduce((n, c) => n + (/[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(c) ? 2 : 1), 0)
const pad = (s, w) => String(s) + ' '.repeat(Math.max(0, w - W(s)))

// 走一遍目录：bytes/files/dirs；countOnly=true 只数不 stat（数据\ 10 万个文件，别为体积去 stat 它）
function walk(dir, countOnly = false) {
  let bytes = 0, files = 0, dirs = 0
  const stack = [dir]
  while (stack.length) {
    const d = stack.pop()
    let ents
    try { ents = fs.readdirSync(d, { withFileTypes: true }) } catch { continue }
    for (const e of ents) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) { dirs++; stack.push(p) } else if (e.isFile()) {
        files++
        if (!countOnly) { try { bytes += fs.statSync(p).size } catch (e) { console.error("[降级] 工具/体检.mjs:83：" + ((e && e.message) || e)) } }
      }
    }
  }
  return { bytes, files, dirs }
}

const probePort = (port) => new Promise((resolve) => {
  const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 2000 }, (res) => {
    res.resume(); resolve({ up: true, code: res.statusCode || 0 })
  })
  req.on('timeout', () => { req.destroy(); resolve({ up: false, code: 0 }) })
  req.on('error', () => resolve({ up: false, code: 0 }))
})

// —— 判据：一处算完，文本/JSON 共用 ——
// ---------- T-280 P3：dod 机验判据（2026-12-19，派单 自我复盘→命令） ----------
// doing/done 卡的 dod 既无命令特征又无产物路径、验收也未带 --evidence → 「dod 不可验」。
// 黄牌不阻塞；存量卡不回填；--无dod（dod 为空）通道保留，不计。
const DOD_CMD_RE = /(\bnode\b|\bnpx\b|\bpython\b|exit\s*[=＝]|→|--[A-Za-z\u4e00-\u9fa5][\w\u4e00-\u9fa5-]*|[A-Za-z]:[\\/]|[\w.-]+\.(mjs|cjs|js|ts|py|ps1|bat|cmd|json|ya?ml|md|txt|csv|log)\b|工具[\\/]|引擎[\\/]|工作区[\\/]|外壳[\\/]|引擎数据[\\/])/
function dodUnverifiable(t) {
  const dod = String((t && t.dod) || '').trim()
  if (!dod) return false
  if (DOD_CMD_RE.test(dod)) return false
  if ((t.artifacts || []).length) return false
  if (/验收证据[：:]/.test(String(t.note || ''))) return false
  return true
}

async function 判据() {
  const R = []
  const push = (key, label, value, level, note = '') => R.push({ key, label, value, level, note, ok: level !== 'fail' })

  // 1 磁盘可用
  try {
    const st = fs.statfsSync('F:\\')
    const free = st.bavail * st.bsize
    push('disk', '磁盘', 'F: 可用 ' + GB(free), free > 10 * 1024 ** 3 ? 'ok' : 'fail')
  } catch (e) { push('disk', '磁盘', 'F: 读不到（' + e.message + '）', 'fail') }

  // 2 五处体积（数据\ 只数不 stat）
  const vols = [['工具', false], ['工作区', false], ['引擎数据', false], ['备份', false], ['数据', true]]
  const parts = []
  let volFail = false
  for (const [name, countOnly] of vols) {
    const p = path.join(ROOT, name)
    if (!fs.existsSync(p)) { parts.push(name + ' 缺'); volFail = true; continue }
    const r = walk(p, countOnly)
    parts.push(countOnly ? `${name} ${r.files} 文件/${r.dirs} 目录` : `${name} ${GB(r.bytes)}`)
  }
  push('size', '体积', parts.join(' · '), volFail ? 'fail' : 'ok', '数据\\ 10 万文件只数不 stat')

  // 3 七场景记忆 check（只认 场景记忆.mjs 的退出码与末行，不自己解析文件）
  //    场景目录名以 索引.json 的 areas[].memory 为准——显示名和目录名可能不同
  let areas = []
  try {
    const j = JSON.parse(fs.readFileSync(path.join(SHARED, '索引.json'), 'utf8').replace(/^\uFEFF/, ''))
    areas = (Array.isArray(j.areas) ? j.areas : []).map((a) => ({ name: a.name, dir: path.join(MEM, String(a.memory || a.name).replace(/^场景记忆[\\/]/, '')) }))
  } catch (e) { console.error("[降级] 工具/体检.mjs:128：" + ((e && e.message) || e)) }
  if (!areas.length) areas = scenes().map((s) => ({ name: s.name, dir: path.join(MEM, s.name) }))
  let pass = 0, maxSec = 0, failNames = []
  for (const a of areas) {
    const r = spawnSync(process.execPath, [path.join(ROOT, '工具', '场景记忆.mjs'), 'check', '--场景', a.name], { encoding: 'utf8' })
    const tail = ((r.stdout || '').trim().split('\n').pop() || '')
    if (r.status === 0) pass++; else failNames.push(a.name)
    const m = tail.match(/§〇\s*(\d+)\s*B/)
    if (m) maxSec = Math.max(maxSec, Number(m[1]))
  }
  push('memory', '记忆', areas.length ? `${pass}/${areas.length} 通过 · 最大 §〇 ${maxSec} B` : '一个场景都没查到',
    !areas.length || failNames.length ? 'fail' : (maxSec > 4096 ? 'warn' : 'ok'),
    failNames.length ? '未过：' + failNames.join('、') : (!areas.length ? '索引.json 与 场景别名 都读不到' : (maxSec > 4096 ? '§〇 超 4 KB 建议线' : '')))

  // 4 硬链接：主文件 + <名>场景私有记忆.md 双链
  let linkOk = 0
  const linkBad = []
  for (const a of areas) {
    const f = path.join(a.dir, '场景私有记忆.md')
    if (!fs.existsSync(f)) { linkBad.push(a.name + '(缺主文件)'); continue }
    const r = spawnSync('fsutil', ['hardlink', 'list', f], { encoding: 'utf8' })
    const n = (r.stdout || '').split('\n').filter((x) => x.trim()).length
    if (n >= 2) linkOk++; else linkBad.push(a.name + '(' + n + ' 条)')
  }
  push('link', '硬链接', areas.length ? `${linkOk}/${areas.length} 双链` : '一个场景都没查到',
    !areas.length || linkBad.length ? 'fail' : 'ok', linkBad.join('、'))

  // 5 看板计数（读真源 JSON）
  try {
    const db = JSON.parse(fs.readFileSync(path.join(SHARED, '看板.json'), 'utf8').replace(/^\uFEFF/, ''))
    const c = { todo: 0, doing: 0, wait: 0, block: 0, done: 0, cancel: 0 }
    for (const t of db.tasks || []) if (c[t.state] !== undefined) c[t.state]++
    push('board', '看板', `todo ${c.todo} / doing ${c.doing} / wait ${c.wait} / block ${c.block} / done ${c.done} / cancel ${c.cancel}`,
      c.block > 0 ? 'warn' : 'ok', c.block > 0 ? '有阻塞卡' : '')
    // 5b dod 不可验计数（T-280 P3，2026-12-19）：只读黄牌，不阻塞，存量不回填
    const dodBad = (db.tasks || []).filter((t) => (t.state === 'doing' || t.state === 'done') && dodUnverifiable(t))
    push('dod', 'dod机验', dodBad.length ? `${dodBad.length} 张不可验：${dodBad.slice(0, 3).map((t) => t.id).join('、')}${dodBad.length > 3 ? '…' : ''}` : 'doing/done 卡 dod 都可机验',
      dodBad.length ? 'warn' : 'ok', dodBad.length ? '补 dod 命令/产物特征，或验收带 --evidence "命令 → exit=N"；黄牌不阻塞' : '')
  } catch (e) { push('board', '看板', '读不了看板.json（' + e.message + '）', 'fail') }

  // 6 端口判活：8080 本地模型推理、3083 DSH GUI；401 也算活
  const [p8080, p3083] = await Promise.all([probePort(8080), probePort(3083)])
  const fmt = (x) => x.up ? 'UP' + (x.code && x.code !== 200 ? '(' + x.code + ')' : '') : 'DOWN'
  push('port', '端口', `8080 ${fmt(p8080)} · 3083 ${fmt(p3083)}`,
    p3083.up ? (p8080.up ? 'ok' : 'warn') : 'fail',
    p3083.up ? (p8080.up ? '' : '本地模型没开，属正常') : 'GUI 没起，这是真挂')

  // 7 最近备份
  const bk = path.join(ROOT, '备份')
  let newest = null
  if (fs.existsSync(bk)) {
    for (const e of fs.readdirSync(bk, { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      const p = path.join(bk, e.name)
      let m = 0
      try { m = fs.statSync(p).mtimeMs } catch { continue }
      if (!newest || m > newest.m) newest = { name: e.name, m }
    }
  }
  if (!newest) push('backup', '备份', '没有备份目录', 'warn')
  else {
    const days = (Date.now() - newest.m) / 86400000
    push('backup', '备份', `最近 ${newest.name}（${days.toFixed(1)} 天前）`, days > 14 ? 'warn' : 'ok', days > 14 ? '超两周没备份' : '')
  }
  // 8 冒烟测试集（T-281 P6，2026-12-20 派单）：读 工具\tests\run-all.mjs 最近一次结果（last-run.json）；红=fail、无记录/超7天=warn
  try {
    const lr = JSON.parse(fs.readFileSync(path.join(ROOT, '工具', 'tests', 'last-run.json'), 'utf8'))
    const results = Array.isArray(lr.results) ? lr.results : []
    const fails = results.filter((r) => !r.ok)
    const ageDays = (Date.now() - Date.parse(lr.at || 0)) / 86400000
    if (!Number.isFinite(ageDays) || ageDays > 7) push('smoke', '冒烟测试集', `最近一次太远（${String(lr.at || '?').slice(0, 16)}）`, 'warn', '跑 node 工具\\tests\\run-all.mjs 刷新')
    else if (fails.length) push('smoke', '冒烟测试集', `${fails.length}/${results.length} 红：${fails.map((r) => r.script).join('、')}`, 'fail', '跑 node 工具\\tests\\run-all.mjs 看明细')
    else push('smoke', '冒烟测试集', `${results.length}/${results.length} 全绿（${String(lr.at || '').slice(0, 16).replace('T', ' ')}）`, 'ok', '')
  } catch (e) { push('smoke', '冒烟测试集', '没有最近运行记录', 'warn', '跑 node 工具\\tests\\run-all.mjs（会写 tests\\last-run.json）') }
  return R
}

if (!FULL && !FIX) {
  const t0 = Date.now()
  const R = await 判据()
  const ms = Date.now() - t0
  const bad = R.filter((x) => x.level === 'fail')
  const warn = R.filter((x) => x.level === 'warn')
  if (JSON_OUT) {
    console.log(JSON.stringify({
      time: new Date().toISOString(), elapsed_ms: ms,
      items: R.map(({ key, label, value, level, ok, note }) => ({ key, label, value, level, ok, note })),
      summary: { total: R.length, fail: bad.length, warn: warn.length, ok: R.length - bad.length - warn.length },
      exit: bad.length ? 1 : 0
    }, null, 2))
  } else {
    const lines = []
    lines.push('工作台体检 · ' + new Date().toLocaleString('zh-CN', { hour12: false }))
    const clip = (s, n = 46) => (String(s).length > n ? String(s).slice(0, n) + '…' : String(s))
    const lw = Math.max(...R.map((x) => W(x.label))) + 2
    const vw = Math.min(46, Math.max(...R.map((x) => W(x.value))) + 2)
    for (const x of R) lines.push(pad(x.label, lw) + pad(clip(x.value, 96), vw) + '  ' + (x.level === 'fail' ? '✗' : (x.level === 'warn' ? '!' : '✓')))
    const why = [...bad.map((x) => x.label + '：' + x.value), ...warn.map((x) => x.label + '：' + (x.note || x.value))].map((s) => clip(s))
    lines.push(bad.length ? `结论 ✗ ${bad.length} 项异常${warn.length ? ' · ' + warn.length + ' 项提示' : ''}（${R.length} 项，${(ms / 1000).toFixed(1)} s）`
      : `结论 ✓ 全绿${warn.length ? `（${warn.length} 项提示：${warn.map((x) => x.note || x.label).join('；')}）` : ''}（${R.length} 项，${(ms / 1000).toFixed(1)} s）`)
    if (bad.length) lines.push('要看的：' + why.join(' | '))
    console.log(lines.join('\n'))
  }
  process.exit(bad.length ? 1 : 0)
}

const items = []
const add = (level, scope, msg, hint) => items.push({ level, scope, msg, hint })
const red = (s, m, h) => add('red', s, m, h)
const yellow = (s, m, h) => add('yellow', s, m, h)
const green = (s, m) => add('green', s, m)

const exists = (p) => { try { return fs.existsSync(p) } catch { return false } }
const read = (p) => { try { return fs.readFileSync(p, 'utf8') } catch { return '' } }
// 场景记忆目录：优先按 areas[].memory（形如 "场景记忆/<目录>"）——显示名和目录名可能不同，
// 只有 memory 字段是事实源；没有 memory 的旧数据才退回 a.name。
const areaDir = (a) => {
  const rel = a.memory ? String(a.memory).replace(/\//g, path.sep).replace(/^场景记忆[\\/]/, '') : a.name
  return path.join(MEM, rel)
}

// ---------- 0. 场景清单 ----------
let areas = []
try {
  const j = JSON.parse(read(path.join(SHARED, '索引.json')) || '{}')
  areas = Array.isArray(j.areas) ? j.areas : []
  if (!areas.length) red('索引', '索引.json 里没有 areas', '跑一次场景 init 或手补')
} catch (e) { red('索引', '索引.json 解析失败：' + e.message, '检查 JSON 语法') }

// ---------- 0b. 记忆体量：主文件超 25 KB 红线 → --fix 自动归档旧段 ----------
// 2026-12-12（T-20261212-218，宿主批「干活」）：红线口径与 场景记忆.mjs check 一致（>25600 B 告警）。
// 规则：§〇交接/核心职责/入口/决策与坑/通知/已归档桩 一律保留；其余 ## 段按「最旧优先」整段搬出，
//       写进 归档\旧段….md（原文完整保留、只搬不改），原处留指针桩，_文件索引.md 登记一行；
//       重写完核 inode，硬链接不许断。不带 --fix 只报黄不动文件。
const MEM_LIMIT = 25600
const MEM_KEEP = /§〇|当前交接|核心职责|我管什么|不管什么|入口|决策与坑|只追加|已归档|通知|当前|下一步/
const secLabel = (h) => {
  const m = String(h).replace(/^##\s*/, '').split(/[（(]/)[0].trim()
  return (m || '未命名段').replace(/[\\/:*?"<>|]/g, '').slice(0, 24)
}
for (const a of areas) {
  if (!a.name) continue
  const dir = areaDir(a)
  const main = path.join(dir, '场景私有记忆.md')
  if (!exists(main)) continue // 缺文件已在第 2 节报红，这里不重复
  const size = fs.statSync(main).size
  if (size <= MEM_LIMIT) { green(a.name, `主文件 ${(size / 1024).toFixed(1)} KB 红线内`); continue }
  if (!FIX) { yellow(a.name, `主文件 ${(size / 1024).toFixed(1)} KB 超 25 KB 红线`, '--fix 自动把旧段整段搬 归档\\ 留指针'); continue }
  try {
    const lines = read(main).split('\n')
    const heads = []
    lines.forEach((l, i) => { if (/^## /.test(l)) heads.push(i) })
    if (heads.length < 2) { yellow(a.name, '主文件超限但没有可搬的 ## 段，自动归档做不了', '手动：把旧内容搬 归档\\ 并留指针'); continue }
    const secs = heads.map((h, k) => ({ h, start: h, end: k + 1 < heads.length ? heads[k + 1] : lines.length }))
    const movable = secs.filter((s) => !MEM_KEEP.test(lines[s.h]))
    const sizeOfSec = (s) => Buffer.byteLength(lines.slice(s.start, s.end).join('\n') + '\n', 'utf8')
    const picked = []
    let size2 = size
    for (const s of movable) {
      if (size2 <= MEM_LIMIT - 2048) break // 留 2 KB 余量，别贴线触发
      picked.push(s); size2 -= sizeOfSec(s)
    }
    if (!picked.length) { yellow(a.name, `主文件 ${(size / 1024).toFixed(1)} KB 超限，但可搬段全在保留名单里`, '手动拆分：结构段之外的旧内容进 归档\\'); continue }
    fs.mkdirSync(path.join(dir, '归档'), { recursive: true })
    const today = new Date().toISOString().slice(0, 10)
    const label1 = secLabel(lines[picked[0].h])
    const labelN = secLabel(lines[picked[picked.length - 1].h])
    const joiner = /^§/.test(label1) && /^§/.test(labelN) ? '~' : '、'
    const labels = label1 === labelN ? label1 : label1 + joiner + labelN
    let archName = `旧段${labels}-${today.replace(/-/g, '')}.md`
    let archPath = path.join(dir, '归档', archName)
    if (exists(archPath)) { archName = `旧段${labels}-${today.replace(/-/g, '')}-${String(Date.now() % 100000).padStart(5, '0')}.md`; archPath = path.join(dir, '归档', archName) }
    const moved = picked.map((s) => lines.slice(s.start, s.end).join('\n')).join('\n\n')
    const movedBytes = Buffer.byteLength(moved, 'utf8')
    const archHead = `# ${a.name} · 主文件旧段归档（${labels}）\n\n> ${new Date().toISOString()} 由 工具\\体检.mjs --fix 自动搬出：主文件 ${size} B 超 25 KB 红线。\n> 原文完整保留，只搬不改。要找回就整段搬回 场景私有记忆.md。\n\n`
    fs.writeFileSync(archPath, archHead + moved + '\n', 'utf8')
    const inoBefore = fs.statSync(main).ino
    const pickedSet = new Set(picked.map((s) => s.h))
    const out = [...lines.slice(0, heads[0])]
    let stubInserted = false
    for (const s of secs) {
      if (pickedSet.has(s.h)) {
        if (!stubInserted) {
          out.push(`## ${labels}（已归档 ${today}）`, '')
          out.push(`→ 见 \`归档\\${archName}\`（体检 --fix 自动搬：主文件超 25 KB 红线；原文完整保留，${picked.length} 段共 ${movedBytes} B）`, '')
          stubInserted = true
        }
        continue
      }
      out.push(...lines.slice(s.start, s.end))
    }
    fs.writeFileSync(main, out.join('\n'), 'utf8')
    const stAfter = fs.statSync(main)
    if (stAfter.ino !== inoBefore) { // writeFileSync 理论上不换 inode；防一手，换了就重拴硬链接
      const legacy = path.join(dir, path.basename(dir) + '场景私有记忆.md')
      try { fs.rmSync(legacy, { force: true }); fs.linkSync(main, legacy) } catch (e) { console.error("[降级] 工具/体检.mjs:309：" + ((e && e.message) || e)) }
    }
    const fidx = path.join(dir, '_文件索引.md')
    if (exists(fidx)) {
      try { fs.appendFileSync(fidx, `| \`归档\\${archName}\` | ${a.name} 主文件超红线自动归档旧段（${labels}） | 留档 | ${today} |\n`, 'utf8') } catch (e) { console.error("[降级] 工具/体检.mjs:313：" + ((e && e.message) || e)) }
    }
    if (stAfter.size <= MEM_LIMIT) green(a.name, `主文件超红线：已自动归档 ${picked.length} 段（${movedBytes} B）→ 归档\\${archName}，回到 ${(stAfter.size / 1024).toFixed(1)} KB`)
    else yellow(a.name, `已自动归档 ${picked.length} 段，但主文件仍 ${(stAfter.size / 1024).toFixed(1)} KB 超限`, '手动拆分剩余内容进 归档\\')
  } catch (e) {
    red(a.name, '记忆自动归档失败：' + e.message, '手动把旧段搬 归档\\ 并留指针')
  }
}

// ---------- 1. 五场景 check ----------
for (const a of areas) {
  if (!a.name) continue
  const r = spawnSync('node', [path.join(ROOT, '工具', '场景记忆.mjs'), 'check', '--场景', a.name], { encoding: 'utf8', timeout: 20000 })
  const out = ((r.stdout || '') + (r.stderr || '')).trim()
  if (r.status !== 0) red(a.name, 'check 退出码 ' + r.status + '：' + out.split('\n')[0], 'node 工具\\场景记忆.mjs check --场景 ' + a.name)
  else if (/⚠|✗/.test(out)) yellow(a.name, 'check 有告警：' + out.replace(/\n/g, ' ').slice(0, 160), '看上面输出')
  else green(a.name, 'check 通过' + (out.match(/§〇\s*\d+\s*B/) ? '（' + out.match(/§〇\s*\d+\s*B/)[0] + '）' : ''))
}

// ---------- 2. 硬链接 ----------
for (const a of areas) {
  if (!a.name) continue
  const dir = areaDir(a)
  const main = path.join(dir, '场景私有记忆.md')
  const legacy = path.join(dir, path.basename(dir) + '场景私有记忆.md')   // 旧前缀名 = 目录名（场景改名后 a.name 和目录名不再一样）
  if (!exists(main)) { red(a.name, '缺 场景私有记忆.md', 'node 工具\\场景记忆.mjs init --场景 ' + a.name); continue }
  if (!exists(legacy)) {
    if (FIX) { try { fs.linkSync(main, legacy); green(a.name, '硬链接缺失，已补建 ' + a.name + '场景私有记忆.md') } catch (e) { red(a.name, '硬链接补建失败：' + e.message, '') } }
    else yellow(a.name, '缺旧前缀名硬链接 ' + a.name + '场景私有记忆.md', '--fix 可补，或 node 工具\\场景记忆.mjs stamp --场景 ' + a.name)
    continue
  }
  const im = fs.statSync(main).ino
  const il = fs.statSync(legacy).ino
  if (im === il) green(a.name, '硬链接 inode 一致')
  else {
    if (FIX) {
      try {
        const sm = fs.statSync(main), sl = fs.statSync(legacy)
        const mainNewer = sm.mtimeMs >= sl.mtimeMs
        const good = mainNewer ? main : legacy
        const bad = mainNewer ? legacy : main
        fs.copyFileSync(bad, bad + '.bak-20261210-分叉') // 先留一份，别把分叉内容直接抹掉
        fs.rmSync(bad, { force: true }); fs.linkSync(good, bad)
        green(a.name, '硬链接已重建（以较新的「' + path.basename(good) + '」为准，旧内容存 .bak-20261210-分叉）')
      } catch (e) { red(a.name, '硬链接重建失败：' + e.message, '') }
    } else red(a.name, '硬链接断了（inode 不同，两份内容会分叉）', '--fix 重建')
  }
}

// ---------- 3. 身份卡 / 画像 / stamp 时效 ----------
for (const a of areas) {
  if (!a.name) continue
  const dir = areaDir(a)
  const card = path.join(dir, '身份卡.md')
  const pic = path.join(dir, '场景画像.md')
  const main = path.join(dir, '场景私有记忆.md')
  if (!exists(card)) { red(a.name, '缺 身份卡.md', 'node 工具\\场景记忆.mjs stamp --场景 ' + a.name); continue }
  if (!exists(pic)) { red(a.name, '缺 场景画像.md', 'node 工具\\场景记忆.mjs stamp --场景 ' + a.name); continue }
  const ct = read(card)
  if (!/指纹|sha|校验/.test(ct)) yellow(a.name, '身份卡里没有指纹/校验行', '重新 stamp')
  if (exists(main)) {
    const dm = fs.statSync(main).mtimeMs
    const dc = fs.statSync(card).mtimeMs
    if (dm - dc > 60 * 1000) {
      // --fix 时自动重打 stamp：别的场景每写一次记忆就会让身份卡过期，手工补容易漏
      const stampCmd = 'node 工具\\场景记忆.mjs stamp --场景 ' + a.name
      if (!FIX) yellow(a.name, '身份卡比私有记忆旧（stamp 可能过期）', stampCmd)
      else {
        const r = spawnSync(process.execPath, [path.join(HERE, '场景记忆.mjs'), 'stamp', '--场景', a.name], { encoding: 'utf8', cwd: ROOT })
        const dc2 = fs.statSync(card).mtimeMs
        if (r.status === 0 && dc2 >= dm - 60 * 1000) green(a.name, '身份卡过期，已自动 stamp（' + (r.stdout || '').trim().split(/\r?\n/).pop() + '）')
        else red(a.name, '自动 stamp 失败：' + ((r.stderr || r.stdout || '').trim().split(/\r?\n/).pop() || 'exit ' + r.status), stampCmd)
      }
    }
  }
}

// ---------- 4. 共享层索引 ----------
for (const f of ['索引.json', '记忆地图.json']) {
  if (!exists(path.join(SHARED, f))) red('共享层', '缺 ' + f, '按桌面模板第 7 步补建')
  else { try { JSON.parse(read(path.join(SHARED, f))); green('共享层', f + ' 可解析') } catch (e) { red('共享层', f + ' 不是合法 JSON：' + e.message, '') } }
}
if (!exists(path.join(SHARED, '项目.json'))) yellow('共享层', '缺 项目.json（没有项目节点时面板会空着）', '可留空但建议建一份 {"projects":[]}')
for (const a of areas) {
  if (a.file && !exists(path.join(SHARED, a.file))) red('区域', '缺 ' + a.file + '（' + (a.name || a.id) + '）', '补一句话定位即可')
  if (a.memory) {
    // a.memory 形如 "场景记忆/命令"，是相对 DSH_HOME（= MEM 的上级）的
    const rel = a.memory.replace(/\//g, path.sep).replace(/^场景记忆[\\/]/, '')
    const p = path.join(MEM, rel)
    if (!exists(p)) red('区域', (a.name || a.id) + ' 的 memory 目录不存在：' + a.memory, '')
  }
}

// ---------- 5. 文件索引里的路径 ----------
for (const a of areas) {
  if (!a.name) continue
  const dir = areaDir(a)
  const idx = path.join(dir, '_文件索引.md')
  if (!exists(idx)) { yellow(a.name, '缺 _文件索引.md', 'node 工具\\场景记忆.mjs init --场景 ' + a.name); continue }
  const txt = read(idx)
  const missing = []
  for (const m of txt.matchAll(/`([^`\n]+)`/g)) {
    const p = m[1].trim()
    if (!/\.(md|json|mjs|js|cjs|yml|yaml|txt|png|jsonl)$|\\$|\/$/.test(p)) continue
    if (p.includes('<') || p.includes('…') || p.includes('*') || /^\w+:\/\//.test(p)) continue
    const cands = [path.join(dir, p), path.join(ROOT, p), path.join(MEM, p)]
    if (!cands.some(exists)) missing.push(p)
  }
  if (missing.length) yellow(a.name, '_文件索引.md 里 ' + missing.length + ' 条路径不存在：' + missing.slice(0, 4).join('、'), '删掉过期行或补文件')
  else green(a.name, '_文件索引.md 引用路径全部存在')
}

// ---------- 6. 技能归属 ----------
const skillIdx = path.join(SKILLS, '_索引.md')
if (!exists(skillIdx)) yellow('技能', '缺 skills\\_索引.md（技能会全挂内核）', '补一张归属表')
else {
  const valid = new Set(areas.map((a) => a.owner).filter(Boolean))
  const bad = []
  for (const line of read(skillIdx).split(/\r?\n/)) {
    if (!/^\|\s*`/.test(line)) continue
    const cells = line.split('|')
    const name = String(cells[1] || '').replace(/`/g, '').trim()
    const toks = String(cells[2] || '').match(/`[a-z0-9][a-z0-9-]{1,20}`/g) || []
    const hit = toks.map((t) => t.replace(/`/g, '')).find((t) => valid.has(t))
    if (!hit) bad.push(name || '(空)')
    else if (!exists(path.join(SKILLS, name, 'SKILL.md'))) bad.push(name + '(无 SKILL.md)')
  }
  if (bad.length) yellow('技能', '归属无效/文件缺失：' + bad.join('、'), '改 skills\\_索引.md')
  else green('技能', '归属表全部有效')
}

// ---------- 7. 关键文件在位 ----------
for (const [label, rel] of [
  ['宪法', path.join(SHARED, '00-宪法.md')],
  ['通用方法地图', path.join(SHARED, '00-方法地图.md')],
  ['任务看板', path.join(SHARED, '任务看板.md')],
  ['跨场景通知', path.join(SHARED, '_跨场景通知.md')],
  ['待办', path.join(SHARED, '_待办.md')],
  ['提交链目录', path.join(SHARED, '提交链')],
  ['身份索引', path.join(ROOT, '外壳', 'scenarios', '_场景身份索引.md')]
]) {
  if (exists(rel)) green('关键文件', label + ' 在位')
  else yellow('关键文件', '缺 ' + label + '：' + rel.replace(ROOT + path.sep, ''), '按说明补建')
}

// ---------- 8. 看板（JSON 真源 + md 视图一致） ----------
const boardJson = path.join(SHARED, '看板.json')
const boardMd = path.join(SHARED, '任务看板.md')
if (!exists(boardJson)) {
  yellow('看板', '缺 看板.json（看板已改 JSON 真源）', '跑 node 工具\\看板.mjs 迁移')
} else {
  let bd = null
  try { bd = JSON.parse(read(boardJson)) } catch (e) { red('看板', '看板.json 不是合法 JSON：' + e.message, '修 JSON 或用 看板.mjs 重建') }
  if (bd) {
    if (!Array.isArray(bd.tasks)) red('看板', '看板.json 没有 tasks 数组', '按 看板.mjs 的格式补')
    else {
      const tasks = bd.tasks
      const bad = tasks.filter((t) => !t.id || !t.state || !t.from || !t.to || !t.title)
      if (bad.length) red('看板', `看板有 ${bad.length} 张卡缺字段（id/state/from/to/title）`, '跑 看板.mjs 渲染 会暴露，逐张补')
      else green('看板', `看板.json 合法（${tasks.length} 张）`)
      const live = tasks.filter((t) => t.state === 'todo' || t.state === 'doing' || t.state === 'wait' || t.state === 'block')
      // 与 看板.mjs autoArchive 同口径：只有「已验收的 done」和 cancel 才算可归档，否则永远清不完
      // 只报「该归档却没归档」的：结单超过 24h 仍留在活卡里（当天结的卡不算问题）
      const _now = Date.now()
      const fin = tasks.filter((t) => {
        if (!(t.state === 'cancel' || t.state === 'done')) return false
        const u = Date.parse(t.updated || t.created || '')
        return Number.isFinite(u) && (_now - u) > 24 * 3600e3
      })
      if (fin.length > 8) yellow('看板', `有 ${fin.length} 张已结单超 24h 未归档`, '跑 node 工具\\看板.mjs 归档')
      else if (fin.length) green('看板', `待归档 ${fin.length} 张`)
      const overWip = {}
      live.filter((t) => t.state === 'doing').forEach((t) => { overWip[t.to] = (overWip[t.to] || 0) + 1 })
      const hot = Object.keys(overWip).filter((k) => overWip[k] > 2)
      if (hot.length) yellow('看板', 'WIP 超 2：' + hot.map((k) => k + '×' + overWip[k]).join('、'), '先完成再认领')
      // T-280 P3（2026-12-19）：dod 机验——doing/done 卡 dod 无命令特征又无产物路径（黄牌不阻塞，存量不回填）
      const dodBad8 = tasks.filter((t) => (t.state === 'doing' || t.state === 'done') && dodUnverifiable(t))
      if (dodBad8.length) yellow('看板', `dod 不可验 ${dodBad8.length} 张：${dodBad8.slice(0, 5).map((t) => t.id).join('、')}`, '补 dod 命令/产物特征（node/--/路径），或验收时带 --evidence "命令 → exit=N"')
      // 2026-12-10 宿主：「进行中形同摆设」——doing 必须带人带钟点；停滞/绕过要能被体检抓到
      const parseTs = (s) => {
        const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(s || ''))
        return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null
      }
      const minsOf = (s) => { const d = parseTs(s); return d ? Math.max(0, Math.round((Date.now() - d.getTime()) / 60000)) : -1 }
      const spanT = (m) => (m < 60 ? m + ' 分' : m < 1440 ? (m / 60).toFixed(1) + ' 小时' : (m / 1440).toFixed(1) + ' 天')
      const doings = live.filter((t) => t.state === 'doing')
      const noWho = doings.filter((t) => !t.by || !t.claimed_at)
      if (noWho.length) yellow('看板', `${noWho.length} 张 doing 卡没记认领人/起始时间（进行中列等于摆设）`, '认领用 --by；已挂着的老卡重认领一次')
      const staleD = doings.filter((t) => minsOf(t.claimed_at) >= 240)
      if (staleD.length) yellow('看板', `${staleD.length} 张 doing 卡已挂 ${staleD.map((t) => t.id + ' ' + spanT(minsOf(t.claimed_at))).join('、')}`, '回报进展：node 工具\\看板.mjs 进度 --id T-… --note "做到哪"；卡死就 等待/阻塞')
      const waiting = doings.filter((t) => t.autoClaim && minsOf(t.claimed_at) >= 120)
      if (waiting.length) yellow('看板', `${waiting.length} 张派出去没人接单：${waiting.map((t) => t.id + ' 派给' + t.to + ' 已等' + spanT(minsOf(t.claimed_at))).join('、')}`, '催收件人 node 工具\\看板.mjs 认领 --id T-… --by <自己>；或改 等待/阻塞 说清等谁')
      const loose = live.filter((t) => t.state === 'todo' && minsOf(t.created) >= 1440)
      if (loose.length) yellow('看板', `${loose.length} 张 todo 超 24 小时没人认领：${loose.map((t) => t.id).join('、')}`, '催认领或改 等待/阻塞 说清等谁')
      const recentDone = fin.filter((t) => t.state === 'done').slice(-10)
      const skipped = recentDone.filter((t) => t.skippedClaim).length
      if (recentDone.length >= 4 && skipped / recentDone.length >= 0.5) {
        yellow('看板', `最近 ${recentDone.length} 张完成里 ${skipped} 张跳过认领（进行中形同摆设）`, '从下一张起：认领 → 进度 → 完成')
      } else if (recentDone.length) green('看板', `最近完成 ${recentDone.length} 张，跳过认领 ${skipped} 张`)
      if (!exists(boardMd)) yellow('看板', '缺 任务看板.md（视图）', '跑 node 工具\\看板.mjs 渲染')
      else {
        const md = read(boardMd)
        const missLive = live.filter((t) => !md.includes(t.id)).map((t) => t.id)
        // 只认每行行首的任务 ID（表格行 `| T-… |`、回执行 `- **T-…**`）；正文里引用的别的卡号（如「复查 T-…」）不算
        const stale = [...md.matchAll(/^(?:\|\s*|-\s*\*\*)(T-\d{8}-\d{3})(?=\s*(?:\||\*\*))/gm)].map((m) => m[1]).filter((id) => !tasks.some((t) => t.id === id))
        if (missLive.length || stale.length) {
          yellow('看板', '任务看板.md 与 JSON 不一致' + (missLive.length ? '（md 缺 ' + missLive.slice(0, 3).join(',') + '）' : '') + (stale.length ? '（md 多出 ' + [...new Set(stale)].slice(0, 3).join(',') + '）' : ''), '跑 node 工具\\看板.mjs 渲染')
        } else green('看板', '任务看板.md 与 JSON 一致（活卡 ' + live.length + ' 张）')
      }
    }
  }
}

// ---------- 8b. 看板-健康（T-20261209-018）----------
if (exists(boardJson)) {
  let bd2 = null
  try { bd2 = JSON.parse(read(boardJson)) } catch { bd2 = null }
  if (bd2 && Array.isArray(bd2.tasks)) {
    const tasks2 = bd2.tasks
    const OK = ['todo', 'doing', 'wait', 'block', 'done', 'cancel']
    const badState = tasks2.filter((t) => !OK.includes(t.state))
    if (badState.length) red('看板-健康', '状态非法 ' + badState.length + ' 张：' + badState.slice(0, 3).map((t) => t.id + '=' + t.state).join('、'), '只允许 todo/doing/wait/block/done/cancel')
    const doneNoNote = tasks2.filter((t) => t.state === 'done' && !String(t.note || '').trim())
    if (doneNoNote.length) yellow('看板-健康', 'done 缺结论 ' + doneNoNote.length + ' 张：' + doneNoNote.slice(0, 3).map((t) => t.id).join('、'), '完成时补 --note 一句结论')
    const live2 = tasks2.filter((t) => t.state === 'todo' || t.state === 'doing' || t.state === 'wait' || t.state === 'block')
    const nowMs = Date.now()
    const stale = live2.filter((t) => {
      const v = tsOf(t.updated)
      if (v === null) return true
      return nowMs - v > 24 * 3600 * 1000
    })
    if (stale.length) yellow('看板-健康', '活卡 24h 没动 ' + stale.length + ' 张：' + stale.slice(0, 3).map((t) => t.id).join('、'), '催一下或关掉')
    const uiFile = path.join(ROOT, '外壳', 'renderer', 'renderers.js')
    const uiOk = exists(uiFile) && read(uiFile).includes('任务看板')
    if (!uiOk) red('看板-健康', 'UI 取数路径不在（renderers.js 里找不到 任务看板）', '胶囊渲染器丢了？')
    // T-20261210-095：加「视图一致 / 超期未归档 / WIP」三项，收成一行给宿主看
    const mdTxt = exists(boardMd) ? read(boardMd) : ''
    const mdMiss = live2.filter((t) => !mdTxt.includes(t.id))
    // 只把「done/cancel 且 updated 已超 24h」算超期（刚完成的卡不该算）
    const minsOf2 = (s) => {
      const v = tsOf(s)
      return v === null ? -1 : Math.round((Date.now() - v) / 60000)
    }
    const overdue = tasks2.filter((t) => (t.state === 'done' || t.state === 'cancel') && minsOf2(t.updated || t.created) >= 1440)
    const wipOver = {}
    live2.filter((t) => t.state === 'doing').forEach((t) => { wipOver[t.to] = (wipOver[t.to] || 0) + 1 })
    const hot2 = Object.keys(wipOver).filter((k) => wipOver[k] > 2)
    const problems = []
    if (badState.length) problems.push('状态非法 ' + badState.length)
    if (doneNoNote.length) problems.push('done 缺结论 ' + doneNoNote.length)
    if (stale.length) problems.push('活卡 24h 没动 ' + stale.length)
    if (!uiOk) problems.push('UI 取数路径不在')
    if (mdMiss.length) problems.push('视图缺 ' + mdMiss.length + ' 张')
    if (overdue.length) problems.push('超期未归档 ' + overdue.length)
    if (hot2.length) problems.push('WIP 超 2：' + hot2.join('、'))
    if (!problems.length) green('看板健康', `✓ json 可解析 · ${tasks2.length} 张 · 视图一致 · 无超期未归档 · WIP 未超`)
    else yellow('看板健康', problems.join('；'), '看板.mjs 归档 / 渲染；或 完成 补 --note')
  }
}

// ---------- 9. 工具清单（顶栏 Tools 面板的数据） ----------
{
  const file = path.join(ROOT, '外壳', 'data', '工具清单.json')
  const TOOL_DIRS = [
    { dir: path.join(ROOT, '工具'), must: true },
    { dir: path.join(ROOT, '外壳', 'scripts'), must: false }
  ]
  if (!exists(file)) {
    red('工具清单', '缺 data\\工具清单.json（顶栏「工具 (Tools)」会显示 0 个）', '照 工作区\\建-工具清单.mjs 重新生成')
  } else {
    let j = null
    try { j = JSON.parse(read(file)) } catch (e) { red('工具清单', '工具清单.json 不是合法 JSON：' + e.message, '修 JSON 语法') }
    if (j) {
      const groups = Array.isArray(j.groups) ? j.groups : []
      if (!groups.length) red('工具清单', '工具清单.json 没有 groups 数组', '按 { groups:[{title, sections:[{items:[…]}]}] } 写')
      // 摊平
      const items = []
      groups.forEach((g) => {
        const secs = Array.isArray(g.sections) && g.sections.length ? g.sections : [{ items: g.items || [] }]
        secs.forEach((s) => (s.items || []).forEach((it) => { if (it) items.push({ g: g.title || '', it }) }))
      })
      if (!items.length) red('工具清单', '清单里一个工具都没写', '至少写一个 items')
      const noName = items.filter((x) => !x.it.name)
      if (noName.length) red('工具清单', noName.length + ' 个条目缺 name', '每条至少要有 name')
      // where 里的本地路径是否真实存在（只认项目内相对路径；外部绝对路径不查）
      const looksLocal = (s) => /^(工具|外壳|引擎数据|引擎|工作区|文档|备份)\\+/.test(String(s || '').trim())
      const missPaths = []
      const seen = new Set()
      items.forEach(({ it }) => {
        String(it.where || '').split(/[／/、＋+,;；]/).map((s) => s.trim()).forEach((s) => {
          if (!looksLocal(s)) return
          const clean = s.replace(/[:：]\d+(-\d+)?$/, '').replace(/[（(][^）)]*[）)]\s*$/, '').trim()
          if (!looksLocal(clean)) return
          const p = path.join(ROOT, clean.replace(/[\\/]+$/, ''))
          if (seen.has(p)) return
          seen.add(p)
          if (!exists(p) && !/[*＊…]/.test(clean)) missPaths.push(clean)
        })
      })
      if (missPaths.length) yellow('工具清单', '清单里有 ' + missPaths.length + ' 个路径不存在：' + missPaths.slice(0, 4).join('、') + (missPaths.length > 4 ? ' 等' : ''), '改 data\\工具清单.json 里对应的 where')
      // 占位符残留
      const ph = items.filter(({ it }) => {
        const blob = String((it.where || '') + (it.plain || '') + (it.how || ''))
        if (!/<盘根>|<工作台>|<机主>/.test(blob)) return false
        return !/未装|要装才生效|占了位/.test(String(it.tag || '') + (it.how || '') + (it.plain || ''))
      })
      if (ph.length) yellow('工具清单', ph.length + ' 条还带模板占位符（<盘根>/<工作台>/<机主>）：' + ph.slice(0, 3).map((x) => x.it.name).join('、'), '替换成真实路径，或标明「未装」')
      // 反向：目录里有脚本但清单没写
      const listedNames = items.map(({ it }) => String(it.name || ''))
      const coverName = (n) => listedNames.some((ln) => ln.includes(n) || ln.includes(n.replace(/\.[a-z]+$/i, '')))
      const missing = []
      TOOL_DIRS.forEach(({ dir }) => {
        try {
          fs.readdirSync(dir).filter((n) => /\.(mjs|ps1|js)$/.test(n)).forEach((n) => {
            if (!n.startsWith('_') && !coverName(n)) missing.push(n)
          })
        } catch (e) { console.error("[降级] 工具/体检.mjs:625：" + ((e && e.message) || e)) }
      })
      if (missing.length) yellow('工具清单', '有 ' + missing.length + ' 个脚本没写进清单：' + missing.slice(0, 5).join('、') + (missing.length > 5 ? ' 等' : ''), '补进 data\\工具清单.json 的 items')
      const bad = (noName.length ? 1 : 0) + (missPaths.length ? 1 : 0) + (ph.length ? 1 : 0) + (missing.length ? 1 : 0)
      if (bad === 0) green('工具清单', '清单 ' + items.length + ' 项 / ' + groups.length + ' 组，路径与收录都对得上')
    }
  }
}

// ---------- 出报告 ----------
const nRed = items.filter((i) => i.level === 'red').length
const nYel = items.filter((i) => i.level === 'yellow').length
const nGrn = items.filter((i) => i.level === 'green').length
const verdict = nRed ? '🔴 有硬伤，先修红' : nYel ? '🟡 能跑，但有黄项' : '🟢 全绿'
// toISOString 是 UTC（本机差 8 小时），报告头用本地时间
const ts = (() => { const d = new Date(), p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}` })()
const icon = { red: '🔴', yellow: '🟡', green: '🟢' }

const md = [
  '# 工作台体检报告',
  '',
  `> 生成：${ts}　工具：\`工具\\体检.mjs\`${FIX ? '（--fix 已尝试修复）' : ''}`,
  `> 结论：**${verdict}**　🔴 ${nRed} / 🟡 ${nYel} / 🟢 ${nGrn}`,
  '',
  ...['red', 'yellow', 'green'].flatMap((lv) => {
    const g = items.filter((i) => i.level === lv)
    if (!g.length) return []
    return [`## ${icon[lv]} ${lv === 'red' ? '必须修' : lv === 'yellow' ? '建议修' : '通过'}（${g.length}）`, '',
      ...g.map((i) => `- **${i.scope}**｜${i.msg}${i.hint ? `　→ \`${i.hint}\`` : ''}`), '']
  })
].join('\n')

fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, md, 'utf8')

if (!QUIET) {
  for (const lv of ['red', 'yellow']) {
    const g = items.filter((i) => i.level === lv)
    if (g.length) console.log(`\n${icon[lv]} ${lv === 'red' ? '必须修' : '建议修'} ${g.length} 项`)
    for (const i of g) console.log(`  - ${i.scope}｜${i.msg}${i.hint ? '  → ' + i.hint : ''}`)
  }
}
console.log(`\n${verdict}　🔴 ${nRed} / 🟡 ${nYel} / 🟢 ${nGrn}　报告：${OUT.replace(ROOT + path.sep, '')}`)
process.exit(nRed ? 1 : 0)

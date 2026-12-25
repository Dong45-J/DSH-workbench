#!/usr/bin/env node
/**
 * 哨兵.mjs —— 盯着「派了单没人接」的活（纯本地脚本，不花 token、不调接口）
 *
 * 扫三处：
 *   1. _共享记忆\任务看板.md 的「待办」栏（- [ ] 行）
 *   2. 各场景 场景私有记忆.md 的 «## 〇-通知» 栏里 [需回执] 的行
 *   3. 两边都老的 → 判定超时，写一条 ⏰ 提醒进 跨场景通知 + 目标场景通知栏
 *
 * 用法：
 *   node 工具\哨兵.mjs                  # 干一次，超时（默认 30 分钟）才提醒
 *   node 工具\哨兵.mjs --dry            # 只看会提醒谁，不写文件
 *   node 工具\哨兵.mjs --分钟 60        # 阈值改成 60 分钟
 *   node 工具\哨兵.mjs --json           # 机器可读
 *   node 工具\哨兵.mjs --重置           # 清掉「已提醒」记录（会重新提醒一遍）
 *
 * 防重复：提醒过就记进 _共享记忆\.哨兵状态.json，同一条只提醒一次。
 * 已回执的不提醒：看板里同一件事已有 - [x] 行的跳过。
 *
 * 为什么不挂在引擎里：宿主要的是「不花 token 的临时哨兵」，定时跑
 *   `node 工具\哨兵.mjs`（计划任务 / 手动）即可，脚本本身无状态依赖。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const MEM = process.env.DSH_SCENE_MEMORY || path.join(ROOT, '引擎数据', '.dsh', '场景记忆')
const SHARED = path.join(MEM, '_共享记忆')
const BOARD = path.join(SHARED, '_跨场景通知.md')
const KANBAN = path.join(SHARED, '任务看板.md')
const STATE = path.join(SHARED, '.哨兵状态.json')

const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)
const val = (k, d) => { const i = argv.indexOf(k); const v = i >= 0 ? argv[i + 1] : ''; const n = Number(v); return Number.isFinite(n) && v !== '' ? n : d }

if (has('--重置')) {
  fs.rmSync(STATE, { force: true })
  console.log('✓ 已清掉哨兵状态（下次会重新提醒）')
  process.exit(0)
}

const MIN = Math.max(1, val('--分钟', 30))
const dry = has('--dry')
const asJson = has('--json')

const p2 = (n) => String(n).padStart(2, '0')
const ts = (d = new Date()) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
const parseTs = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(s.trim())
  if (!m) return null
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0, 0)
  return Number.isNaN(d.getTime()) ? null : d
}
const ageMin = (d) => Math.floor((Date.now() - d.getTime()) / 60000)
const ensure = (f, head) => { if (!fs.existsSync(f)) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, head, 'utf8') } }

// —— 读状态 ——
let state = { alerted: {} }
if (fs.existsSync(STATE)) {
  try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')) } catch { state = { alerted: {} } }
  if (!state.alerted || typeof state.alerted !== 'object') state.alerted = {}
}

// —— 「对方到底跑没跑」：查场景会话文件的最后活动时间 ——
// 必要性：跨场景派单只写进对方记忆，对方 AI 不跑就永远不回执；光提醒「超时」没用，
// 要能分辨「对方在忙但没回」还是「对方会话根本停着，需要宿主点开面板唤醒」。
const SESSIONS_ROOT = path.join(ROOT, '引擎数据', '.dsh', 'sessions')
const IDX = path.join(ROOT, '外壳', 'scenarios', '_场景身份索引.md')

function loadSceneSessions() {
  const map = {}   // 会话名（= 场景目录名）→ session id
  try {
    for (const line of fs.readFileSync(IDX, 'utf8').split('\n')) {
      if (!line.trim().startsWith('|')) continue
      const cells = line.split('|').map((s) => s.trim().replace(/^`|`$/g, ''))
      const sid = cells.find((c) => /^session-[0-9a-f-]{8,}$/i.test(c))
      const name = cells[4] || ''          // 第 5 列「会话名」
      if (sid && name && cells[1]) map[name] = sid
    }
  } catch (e) { console.error("[降级] 工具/哨兵.mjs:83：" + ((e && e.message) || e)) }
  return map
}

function sessionLastRun(sid) {
  if (!sid || !fs.existsSync(SESSIONS_ROOT)) return null
  try {
    for (const ws of fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true })) {
      if (!ws.isDirectory()) continue
      const dir = path.join(SESSIONS_ROOT, ws.name, sid)
      if (!fs.existsSync(dir)) continue
      let newest = 0
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!f.isFile()) continue
        const m = fs.statSync(path.join(dir, f.name)).mtimeMs
        if (m > newest) newest = m
      }
      if (newest) return new Date(newest)
    }
  } catch (e) { console.error("[降级] 工具/哨兵.mjs:102：" + ((e && e.message) || e)) }
  return null
}

// 只在用真工作台时给这条提示（--dry 演练 / 临时目录测试不必读 sessions）
const SCENE_SESS = loadSceneSessions()

const items = []   // { key, scene, text, at, age, source }

// —— 1. 看板（真源是 看板.json；md 只是渲染视图，读不到再兜底 md） ——
const KANBAN_JSON = path.join(SHARED, '看板.json')
let boardFromJson = false
if (fs.existsSync(KANBAN_JSON)) {
  try {
    const bd = JSON.parse(fs.readFileSync(KANBAN_JSON, 'utf8'))
    const tasks = (bd.tasks || [])
    // ① 没人认领的 todo：超阈值就催
    for (const t of tasks.filter((x) => x.state === 'todo')) {
      const at = parseTs(String(t.created || '').slice(0, 16))
      if (!at) continue
      items.push({ key: `board|${t.id}`, scene: t.to, text: String(t.title || ''), at, age: ageMin(at), source: '任务看板#' + t.id })
    }
    // ② 等回执/被卡住：到了 note/due 里写的回看时间就提醒
    for (const t of tasks.filter((x) => x.state === 'wait' || x.state === 'block')) {
      const hm = /(\d{1,2}):(\d{2})/.exec(String(t.due || '') + ' ' + String(t.note || ''))
      if (!hm) continue
      const now = new Date()
      const due = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(hm[1]), Number(hm[2]), 0, 0)
      if (now < due) continue
      items.push({ key: `board|${t.id}|due`, scene: t.to, text: String(t.title || '') + '（' + (t.state === 'block' ? '被卡住' : '等回执') + '，到回看时间了）', at: due, age: ageMin(due), source: '任务看板#' + t.id })
    }
    boardFromJson = true
  } catch (e) { console.error("[降级] 工具/哨兵.mjs:134：" + ((e && e.message) || e)) }
}
if (!boardFromJson && fs.existsSync(KANBAN)) {
  const kb = fs.readFileSync(KANBAN, 'utf8')
  const doneTexts = kb.split('\n').filter((l) => /^\s*-\s*\[x\]/i.test(l))
  const inTodo = (() => {
    const i = kb.indexOf('## 待办')
    if (i < 0) return kb
    const j = kb.indexOf('\n## ', i + 3)
    return j < 0 ? kb.slice(i) : kb.slice(i, j)
  })()
  for (const line of inTodo.split('\n')) {
    const m = /^\s*-\s*\[ \]\s*\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\]\s*→\s*([^：:]+)[：:](.+)$/.exec(line)
    if (!m) continue
    const at = parseTs(m[1])
    if (!at) continue
    const scene = m[2].trim()
    const text = m[3].trim()
    // 已回执（看板里有同关键词的 [x] 行）就跳过
    const done = doneTexts.some((d) => d.includes(text.slice(0, 18)))
    if (done) continue
    items.push({ key: `kanban|${m[1]}|${scene}|${text.slice(0, 30)}`, scene, text, at, age: ageMin(at), source: '任务看板' })
  }
}

// —— 2. 各场景通知栏里 [需回执] 的行 ——
// 已在看板里「认领/进行中/已完成」的那些不再重复催（看板是唯一派单真源）
const handled = []
if (boardFromJson) {
  try {
    const bd = JSON.parse(fs.readFileSync(KANBAN_JSON, 'utf8'))
    for (const t of bd.tasks || []) {
      if (t.state === 'doing' || t.state === 'done' || t.state === 'cancel') handled.push({ scene: t.to, text: String(t.title || '') })
    }
  } catch (e) { console.error("[降级] 工具/哨兵.mjs:168：" + ((e && e.message) || e)) }
}
// 已归档的（看板-*.md）也算处理过，别再翻旧账
const ARC_DIR = path.join(SHARED, '归档')
try {
  for (const f of fs.readdirSync(ARC_DIR).filter((n) => /^看板-.*\.md$/.test(n))) {
    const txt = fs.readFileSync(path.join(ARC_DIR, f), 'utf8')
    for (const m of txt.matchAll(/「([^」]{4,})」/g)) handled.push({ scene: null, text: m[1] })
  }
} catch (e) { console.error("[降级] 工具/哨兵.mjs:177：" + ((e && e.message) || e)) }

let sceneDirs = []
try { sceneDirs = fs.readdirSync(MEM, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('_') && !d.name.startsWith('.')) } catch (e) { console.error("[降级] 工具/哨兵.mjs:180：" + ((e && e.message) || e)) }
for (const dir of sceneDirs) {
  const f = path.join(MEM, dir.name, '场景私有记忆.md')
  if (!fs.existsSync(f)) continue
  const t = fs.readFileSync(f, 'utf8')
  const i = t.indexOf('## 〇-通知')
  if (i < 0) continue
  const j = t.indexOf('\n## ', i + 3)
  const sect = j < 0 ? t.slice(i) : t.slice(i, j)
  for (const line of sect.split('\n')) {
    if (!line.includes('[需回执]')) continue
    const m = /^\s*-\s*\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\]\s*→\s*([^：:]+)[：:](.+)$/.exec(line)
    if (!m) continue
    const at = parseTs(m[1])
    if (!at) continue
    const text = m[3].replace(/\s*\[需回执\]\s*$/, '').trim()
    // 看板已有同一件事就交给上一步判定，别重复报
    if (items.some((it) => it.scene === dir.name && text.startsWith(it.text.slice(0, 18)))) continue
    // 已经在看板里认领/做完的、或已归档的，不再催
    if (handled.some((h) => (h.scene === null || h.scene === dir.name) && (h.text.startsWith(text.slice(0, 24)) || text.startsWith(h.text.slice(0, 24))))) continue
    items.push({ key: `note|${dir.name}|${m[1]}|${text.slice(0, 30)}`, scene: dir.name, text, at, age: ageMin(at), source: '场景通知' })
  }
}

const overdue = items.filter((it) => it.age >= MIN)

// —— 输出 / 落盘 ——
if (asJson) {
  console.log(JSON.stringify({ thresholdMin: MIN, total: items.length, overdue: overdue.length, items: items.map((it) => ({ ...it, at: ts(it.at) })), willAlert: overdue.filter((o) => !state.alerted[o.key]).map((o) => o.key) }, null, 2))
} else if (!overdue.length) {
  console.log(`✓ 哨兵：无超时派单（在盯 ${items.length} 条待办，阈值 ${MIN} 分钟）`)
}

// 对方跑没跑 —— 决定这条提醒是「催对方」还是「催宿主去点一下那个面板」
function idleHint(scene, at) {
  const last = sessionLastRun(SCENE_SESS[scene])
  if (!last) return ''
  if (last.getTime() >= at.getTime()) return `（对方会话 ${ts(last)} 跑过，应在处理中）`
  return `（对方会话最后活动 ${ts(last)}，派单后没再跑 ⇒ 需宿主点开该场景面板唤醒它）`
}

const fresh = overdue.filter((o) => !state.alerted[o.key])
if (fresh.length && !dry) {
  ensure(BOARD, '# 跨场景通知\n\n')
  for (const o of fresh) {
    const line = `- [${ts()}] ⏰ 超时提醒：→ ${o.scene}「${o.text.slice(0, 40)}${o.text.length > 40 ? '…' : ''}」已挂 ${o.age} 分钟（${o.source}，阈值 ${MIN} 分钟），请回执或说明卡在哪。${idleHint(o.scene, o.at)}`
    fs.appendFileSync(BOARD, line + '\n', 'utf8')
    const memFile = path.join(MEM, o.scene, '场景私有记忆.md')
    if (fs.existsSync(memFile)) {
      let t = fs.readFileSync(memFile, 'utf8')
      if (!t.includes('## 〇-通知')) t += '\n## 〇-通知\n'
      fs.appendFileSync(memFile, '\n' + line + '\n', 'utf8')
    }
    state.alerted[o.key] = ts()
  }
  fs.mkdirSync(path.dirname(STATE), { recursive: true })
  fs.writeFileSync(STATE, JSON.stringify(state, null, 2), 'utf8')
}

if (!asJson) {
  for (const o of fresh) {
    console.log(`${dry ? '（演练）会提醒' : '⏰ 已提醒'}：${o.scene} · ${o.age} 分钟 · ${o.text.slice(0, 50)}（${o.source}）${idleHint(o.scene, o.at)}`)
  }
  const already = overdue.length - fresh.length
  if (already > 0) console.log(`   （另有 ${already} 条超时但已提醒过，不重复打扰）`)
}
process.exit(0)
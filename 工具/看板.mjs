#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
// 看板（任务板的唯一真源）
// 数据：引擎数据\.dsh\场景记忆\_共享记忆\看板.json
// 视图：同目录 任务看板.md（由本工具渲染，勿手改）
//
// 用法：
//   node 工具\看板.mjs 建   --to 命令 --title "…" --dod "…" [--due 时间] [--ack 需要|不需要] [--from 命令] [--note "…"] [--wake-id wk_…]
//   node 工具\看板.mjs 认领 --id T-… [--by 谁] [--note "醒来第一步…"]
//   node 工具\看板.mjs 进度 --id T-… --note "做到哪一步了"   # doing 卡回报进展（重置停滞计时）
//   node 工具\看板.mjs 改期 --id T-… --due "2026-12-12 18:00"  # 改截止时间并清催办计数
//   node 工具\看板.mjs 到期扫描 [--json]  # A 档到期催办：due 已过 → 叫醒 owner（30 分一次、最多 2 次）；催满仍不动 → 转阻塞叫派单人。壳每 60s 跑一次
//   node 工具\看板.mjs 完成 --id T-… [--artifact 路径]… [--note "结果一句"] [--no-叫醒] [--no-广播]   # 默认叫醒派单人 + 静默广播全体
//   node 工具\看板.mjs 等待 --id T-… --note "等谁/等什么"
//   node 工具\看板.mjs 阻塞 --id T-… --note "等谁/等什么/何时回看"
//   node 工具\看板.mjs 取消 --id T-… --reason "…"
//   node 工具\看板.mjs 拍板 --id T-… --准|--驳 [--note "理由"] [--by 谁]   # 决策台第一列按钮接它
//   node 工具\看板.mjs 归档            # done/cancel → 归档\看板-YYYY-MM.md
//   node 工具\看板.mjs 渲染            # JSON → 任务看板.md
//   node 工具\看板.mjs 看 [--to 命令] [--state doing] [--json]
//   node 工具\看板.mjs stage-report [--json]   # T-280 P1：分段时间账（派单/执行/验收三段 p50/p90＋瓶颈段＋最慢3卡），只读
//   node 工具\看板.mjs 迁移            # 把旧的手写 任务看板.md 解析进 JSON（一次性）
//   node 工具\看板.mjs 演示            # 真库注入 待办/进行中/阻塞 各一张（测 UI 用）
//   node 工具\看板.mjs 演示 清          # 清掉演示卡
//
// 路径：默认 源码根\引擎数据\.dsh\场景记忆（按脚本位置推，不看 cwd）；可用 DSH_WORKBENCH_ROOT / DSH_SCENE_MEMORY 覆盖
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveScene, resolvePanel, scenes, nextCardId } from './场景别名.mjs'
import { lifecycle } from './看板-生命周期.mjs'
import { appendEvent } from './事件.mjs'
import { goalGet, goalCreate, goalComplete, goalResume } from './goal绑定.mjs'

// 2026-12-09：路径锚到脚本自身（__dirname 的上一级=源码根），不再依赖 cwd
//   以前写相对路径，cwd 一漂到 工作区 就把卡写进 工作区\引擎数据\…（UI 读真库，永远看不见）
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const MEM = process.env.DSH_SCENE_MEMORY || path.join(ROOT, '引擎数据', '.dsh', '场景记忆')
const SHARED = path.join(MEM, '_共享记忆')
const JSONF = path.join(SHARED, '看板.json')
const MDF = path.join(SHARED, '任务看板.md')
const MSG_TOOL = path.join(HERE, '发消息.mjs')
const ARC = path.join(SHARED, '归档')
const STATES = ['todo', 'doing', 'wait', 'block', 'done', 'cancel']
// 2026-12-10 宿主：「顺序不应该是等待-进行-堵塞嘛」⇒ 显示顺序单独排，STATES 仍按原序做合法性校验
const DISP = ['wait', 'doing', 'block', 'todo', 'done', 'cancel']
const DOT = { todo: '🔵todo', doing: '🟡doing', wait: '🟠wait', block: '🔴block', done: '✅done', cancel: '⚪cancel' }

const argv = process.argv.slice(2)
const cmd = argv[0] || '看'

// —— 并发写保护（2026-12-10，宿主「看板丢了刚建的卡」）：
// 看板.json 是「读-改-写」，多场景同时建卡/认领会互相覆盖（实测：内核建自测卡时，
// 命令刚建的卡从 json 消失）。这里用目录锁（mkdir 原子）把「读」到「写」包起来。
const READONLY_CMDS = new Set(['看', '自检', '决策台', '健康', '今日', '战报', 'stage-report'])
const boardLock = (() => {
  const dir = JSONF + '.lock'
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  let held = false
  const acquire = (timeoutMs = 8000) => {
    const t0 = Date.now()
    for (;;) {
      try { fs.mkdirSync(dir); held = true; return true } catch (e) {
        if (e.code !== 'EEXIST') throw e
        try { const st = fs.statSync(dir); if (Date.now() - st.mtimeMs > 10000) { fs.rmSync(dir, { recursive: true, force: true }); continue } } catch (e) { console.error("[降级] 工具/看板.mjs:65：" + ((e && e.message) || e)) }
        if (Date.now() - t0 > timeoutMs) return false
        sleep(40)
      }
    }
  }
  const release = () => { if (!held) return; held = false; try { fs.rmSync(dir, { recursive: true, force: true }) } catch (e) { console.error("[降级] 工具/看板.mjs:71：" + ((e && e.message) || e)) } }
  process.on('exit', release)
  return { acquire, release }
})()
if (!READONLY_CMDS.has(cmd)) {
  if (!boardLock.acquire()) { console.error('✗ 看板被占用超过 8 秒（可能有别的场景正在写），稍后重试'); process.exit(3) }
}
function arg(name, def = '') {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def
}
function args(name) {
  const out = []
  argv.forEach((a, i) => { if (a === '--' + name && argv[i + 1] && !argv[i + 1].startsWith('--')) out.push(argv[i + 1]) })
  return out
}
const has = (name) => argv.includes('--' + name)
// T-20261210-127：时间戳升级为 ISO8601 秒级 + 时区偏移（原来只到分钟，算不出秒级时延）
const ts = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0')
  const off = -d.getTimezoneOffset()
  const sg = off >= 0 ? '+' : '-'
  const tz = sg + p(Math.floor(Math.abs(off) / 60)) + ':' + p(Math.abs(off) % 60)
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${tz}`
}
const day = () => ts().slice(0, 10).replace(/-/g, '')
const month = () => ts().slice(0, 7)
// T-20261216-273：叫醒正文统一追加 (HH:mm:ss)（本地时区 24 小时制），已有则不重复
const WAKE_TS_SUFFIX_LEN = ' (HH:mm:ss)'.length
const wakeClock = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0')
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
}
const withWakeTs = (text) => {
  const s = String(text == null ? '' : text)
  return /\(\d{2}:\d{2}:\d{2}\)\s*$/.test(s) ? s : s.replace(/\s+$/, '') + ' (' + wakeClock() + ')'
}
// 2026-12-10 宿主：「进行中形同摆设」——doing 必须带人、带钟点，否则这一列没有信息量
const parseTs = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(s || ''))
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) : null
}
function mins(since) {
  const d = parseTs(since)
  return d ? Math.max(0, Math.round((Date.now() - d.getTime()) / 60000)) : -1
}
function span(m) {
  if (m < 0) return '?'
  if (m < 60) return m + ' 分'
  if (m < 60 * 24) return (m / 60).toFixed(m < 600 ? 1 : 0) + ' 小时'
  return (m / 1440).toFixed(1) + ' 天'
}
// —— T-20261210-127 时间戳精度 / 可算时延 / 事件 ——
const TS_FIELDS = ['created', 'dispatched_at', 'claimed_at', 'accepted_at', 'verified_at']
const MINUTE_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/          // 旧卡：只到分钟
const hasSec = (s) => /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(String(s || ''))
const hhmm = (s) => { const m = /(\d{2}:\d{2})(?::\d{2})?/.exec(String(s || '')); return m ? m[1] : (s || '—') }
/** 旧分钟精度卡打标记（放卡字段，不新增事件类型） */
function markPrecision(db) {
  let n = 0
  for (const x of db.tasks) {
    const old = TS_FIELDS.some((f) => MINUTE_RE.test(String(x[f] || '')))
    if (old) { x.precision = 'minute'; n++ } else if (x.precision === 'minute') { delete x.precision }
  }
  return n
}
/** 可算时延：建卡与认领都带秒 */
const computable = (x) => hasSec(x.created) && hasSec(x.claimed_at)
function computableCount(db) {
  const all = db.tasks.filter((x) => x.state !== 'cancel')
  const ok = all.filter(computable).length
  return { ok, total: all.length, old: all.filter((x) => x.precision === 'minute').length }
}
/** 事件写失败不挡主流程（事件流是账，看板是命） */
function fire(type, id, opts) {
  try { return appendEvent(type, id, opts) } catch (e) {
    console.error('! 事件没写成（不挡主流程）：' + ((e && e.message) || e))
    return null
  }
}
const STALE_MIN = 240        // doing 卡 4 小时没动静 ⇒ 该回报进展了
const UNCLAIMED_MIN = 1440   // todo 卡 24 小时没人认领 ⇒ 该催了
// —— 安全边界阶段1（T-20261214-264）：身份以会话为准，--by/--from 只做兼容并校验 ——
function sceneOfSession(sid) {
  const s = String(sid || '').trim()
  if (!s) return ''
  try {
    for (const sc of scenes()) for (const p of sc.panels) if (p.sessionId === s) return sc.name
  } catch (e) { console.error("[降级] 工具/看板.mjs:159：" + ((e && e.message) || e)) }
  return ''
}
function sameScene(a, b) {
  if (!a || !b) return false
  if (a === b) return true
  try {
    const x = resolveScene(a), y = resolveScene(b)
    if (x && y) return x.id === y.id
  } catch (e) { console.error("[降级] 工具/看板.mjs:168：" + ((e && e.message) || e)) }
  return false
}
const SESSION = (() => {
  const env = String(process.env.DSH_SCENE_NAME || process.env.DSH_SCENE || '').trim()
  if (env) return { name: env, how: '环境变量' }
  const sid = String(process.env.DSH_SESSION_ID || '').trim()
  const hit = sceneOfSession(sid)
  if (hit) return { name: hit, how: '会话 ' + sid.slice(0, 17) + '…' }
  return { name: '', how: '' }
})()
function verifyName(name) {
  if (!name) return { verified: false, how: '无署名', untrusted: false }
  if (SESSION.name) {
    if (sameScene(SESSION.name, name)) return { verified: true, how: SESSION.how, untrusted: false }
    return { verified: false, how: '与会话不符（会话=' + SESSION.name + '）', untrusted: true }
  }
  return { verified: false, how: '无会话身份', untrusted: false }
}
const whoami = () => String(arg('by') || SESSION.name || process.env.DSH_SCENE_NAME || process.env.DSH_SCENE || '').trim()
if (arg('by')) {
  const chk = verifyName(arg('by'))
  if (chk.untrusted) console.error('! 操作人未验证（untrusted-by）：--by ' + arg('by') + ' 与当前会话（' + SESSION.name + '）不符，已标记')
}
// T-20261211-151：以前这里兜底成「命令」，于是别的场景在本会话里验收/认领都被记到命令头上。
// 现在认不出就返回空串——谁要写署名谁自己用 needWho() 报错，不许猜。
const needWho = (what) => {
  const w = whoami()
  if (!w) { console.error('✗ 不知道该记谁：' + what + ' 必须带 --by <场景>（或设环境变量 DSH_SCENE_NAME），工具不再默认成「命令」'); process.exit(1) }
  return w
}
// 署名兜底（2026-12-10 踩过）：目标场景的会话里往往没有 DSH_SCENE_NAME ⇒ whoami() 会兜成「命令」，
// 于是「本地电脑」认领的卡被记在命令名下。派给别人的卡，认领人默认就是收件人。
const claimWho = (task) => {
  const w = whoami()
  const to = String((task && task.to) || '')
  if (!w && to) return to
  if (w === '命令' && to && to !== '命令' && !to.includes('命令')) return to
  return w
}
function load() {
  let db
  try {
    const j = JSON.parse(fs.readFileSync(JSONF, 'utf8'))
    if (!Array.isArray(j.tasks)) throw new Error('无 tasks 数组')
    db = j
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error('看板.json 不合法：' + e.message)
    db = { version: 2, seq: 0, tasks: [] }
  }
  // 2026-12-19 派单台修复：load 是纯读。以前这里每次 刷新/催办/查看/渲染 都顺手跑 lifecycle 并写盘，
  // 会把验收超时的交付擅自改回 todo，连一条查看命令都能改卡的状态。状态推进只允许由显式写入/巡检命令触发。
  return db
}
// 2026-12-10 T-064：done/cancel 超 24h 自动归档（宿主批：看板越攒越慢、计数不准）
const ARCHIVE_AFTER_H = 24
// 收口留痕起点（宿主 2026-12-11「完成必须跑 看板 完成」）：这个时刻之后收口的卡，
// 若没有 closed_by 章，健康检查报「疑似绕过」。老卡不追溯。
const CLOSED_GATE = process.env.DSH_CLOSED_GATE || '2026-12-11T16:30:00'
// —— 触发链常量（T-20261211-157 设计稿 + 宿主 2026-12-11 三条拍板）——
// ①下游卡直接 doing（自动开工）②停滞检测走独立脚本+任务计划（不进壳）③完成时按规则表推断下游
const MAX_TRIGGERS = 3
const TRIG_RULES = path.join(ROOT, '外壳', 'data', '触发规则.json')
const TRIG_LOG = path.join(SHARED, '触发审计.jsonl')
const STALL_MIN = 45
const STALL_GAP_MIN = 60
const STALL_MAX = 2
const LIVE = ['todo', 'doing', 'wait', 'block']
function appendArchive(items, title) {
  fs.mkdirSync(ARC, { recursive: true })
  const file = path.join(ARC, '看板-' + month() + '.md')
  const L = fs.existsSync(file) ? [fs.readFileSync(file, 'utf8').trimEnd(), ''] : ['# 看板归档 · ' + month(), '']
  L.push('## ' + title + ' ' + ts())
  L.push('')
  items.forEach((x) => {
    L.push(`- ${DOT[x.state] || x.state} **${x.id}** ${x.from}→${x.to}「${one(x.title, 60)}」`)
    L.push(`  - 建 ${x.created || '—'}　完 ${x.updated || '—'}${x.claimed_at ? '　认领 ' + x.claimed_at : ''}${x.spent != null ? '　用时 ' + span(x.spent) : ''}${x.by ? '　认领人 ' + x.by : ''}`)
    if (x.dod) L.push(`  - DoD：${one(x.dod, 200)}`)
    if (x.replies && x.replies.length) L.push(`  - 回执：${x.replies.length} 条（最近 ${one(x.replies[x.replies.length - 1].by, 12)} ${String(x.replies[x.replies.length - 1].at || '').slice(11, 16)}）`)
    if (x.note) L.push(`  - 结论：${one(x.note, 400)}`)
    if (x.artifacts && x.artifacts.length) L.push(`  - 产物：${x.artifacts.join('、')}`)
  })
  L.push('')
  fs.writeFileSync(file, L.join('\n'), 'utf8')
  return file
}
function autoArchive(db) {
  const cutoff = Date.now() - ARCHIVE_AFTER_H * 3600e3
  const old = db.tasks.filter((x) => {
    if (!parseTs(x.updated) || parseTs(x.updated).getTime() >= cutoff) return false
    if (x.state === 'cancel') return true
    return x.state === 'done' && !!x.verified_at // 未验收的 done 不归档（T-20261210-096）
  })
  if (!old.length) return 0
  appendArchive(old, `自动归档于（>${ARCHIVE_AFTER_H}h）`)
  const ids = old.map((x) => x.id)
  db.tasks = db.tasks.filter((x) => !ids.includes(x.id))
  return ids.length
}
// 派单即叫醒（2026-12-10 宿主：「派单出去要叫醒对方」）
// 派单叫醒文案（宿主 2026-12-11 19:12：压成 2 行、总长 ≤60 字）：第 1 行标题，第 2 行 来自→去向 + 简要
function briefPush(task) {
  // 60 字含叫醒时间戳后缀（T-20261216-273），正文预算先扣掉 11 字
  const total = 60 - WAKE_TS_SUFFIX_LEN
  const id = String(task.id || '')
  const base = '【派单 ' + id + '】'
  const who = (task.from || '?') + '→' + (task.to || '?') + ' · '
  const raw = String(task.note || task.dod || task.title || '').split(/\r?\n/)[0].replace(/^\s*DoD[：:]\s*/i, '').trim()
  const body0 = one(raw.replace(/\s+/g, ' '), 40)
  const room = Math.max(12, total - 1 - base.length - who.length)   // 两行正文预算
  let title = one(String(task.title || ''), Math.max(4, Math.min(16, Math.floor(room * 0.5))))
  let body = one(body0, Math.max(4, room - title.length))
  while (title.length + body.length > room && body.length > 4) body = one(body, body.length - 1)
  while (title.length + body.length > room && title.length > 4) title = one(title, title.length - 1)
  const out = base + title + '\n' + who + body
  return out.length <= total ? out : (base + one(title, 6) + '\n' + one(who + body, total - 1 - base.length - 6))
}

// —— 安全边界阶段1（T-20261214-264）：叫醒限速 + 幂等（与 发消息.mjs 同一套审计口径） ——
const WAKE_PER_HOUR = Number(process.env.DSH_WAKE_LIMIT) || 10
function wakeAudit(o) { try { fs.appendFileSync(path.join(SHARED, '叫醒审计.jsonl'), JSON.stringify(o) + '\n', 'utf8') } catch (e) { console.error("[降级] 工具/看板.mjs:296：" + ((e && e.message) || e)) } }
function wakeGuard(key, scene) {
  const enq = []
  try {
    const lines = fs.readFileSync(path.join(SHARED, '叫醒审计.jsonl'), 'utf8').trim().split('\n').slice(-5000)
    for (const l of lines) { try { const o = JSON.parse(l); if (o.event === 'enqueue') enq.push(o) } catch (e) { console.error("[降级] 工具/看板.mjs:301：" + ((e && e.message) || e)) } }
  } catch (e) { console.error("[降级] 工具/看板.mjs:302：" + ((e && e.message) || e)) }
  if (key && enq.some((o) => o.wake_key === key)) return { ok: false, reason: 'duplicate', detail: '同一动作已叫醒过（key=' + key + '）' }
  const hourAgo = Date.now() - 3600 * 1000
  const seen = new Set()
  for (const o of enq) {
    if (!(o.to === scene || o.scene === scene)) continue
    if (!(Date.parse(o.at) > hourAgo)) continue
    seen.add(o.corr || o.wake_id || o.file || o.at)
  }
  if (seen.size >= WAKE_PER_HOUR) return { ok: false, reason: 'rate-limit', detail: '场景 ' + scene + ' 近 1 小时已叫醒 ' + seen.size + ' 次（上限 ' + WAKE_PER_HOUR + '，可用 DSH_WAKE_LIMIT 调）' }
  return { ok: true }
}

// 直接建卡也必须入叫醒队列，否则对方会话停着就一直没人动。
// 队列格式与 发消息.mjs 一致，由 外壳/main.js 的 pumpWakeQueue 每 1.5s 消费投递。
function wakePush(task) {
  try {
    const qDir = path.join(SHARED, '_叫醒队列')
    fs.mkdirSync(qDir, { recursive: true })
    const lines = briefPush(task).split('\n')   // 2 行 ≤60 字（宿主 2026-12-11）    // 多面板场景全叫（宿主 2026-12-10：派单只叫到内核，外核收不到）
    const targets = (() => {
      if (task.toPanel) return [task.toPanel]
      try {
        const sc = scenes().find((x) => x.id === task.to || x.name === task.to) || resolveScene(task.to)
        const list = ((sc && sc.panels) || []).filter((p) => p.ai).map((p) => p.id)
        return list.length ? list : ['']
      } catch (e) { return [] }
    })()
    const wkey = task.id + '|' + task.to + '|看板.建'
    const g = wakeGuard(wkey, task.to)
    if (!g.ok) {
      const s = verifyName(task.from)
      wakeAudit({ at: new Date().toISOString(), event: 'throttled', from: task.from, to: task.to, panel: '', corr: '', wake_id: task.wake_id || '', card_id: task.id, by: '看板.建', wake_key: wkey, reason: g.reason, detail: g.detail, sender_verified: s.verified, sender_how: s.how, confirm: null })
      console.error('! 叫醒被拦（' + g.reason + '）：' + g.detail + ' · 卡 ' + task.id)
      return
    }
    const s = verifyName(task.from)
    for (const panelId of targets) {
      const rec = {
        at: new Date().toISOString(), from: task.from, to: task.to, scene: task.to,
        panel: panelId, corr: '', needAck: true, text: withWakeTs(lines.join('\n')),
      }
      const nm = task.to + (panelId ? '-' + panelId : '') + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '.json'
      fs.writeFileSync(path.join(qDir, nm), JSON.stringify(rec), 'utf8')
      try {
        fs.appendFileSync(path.join(SHARED, '叫醒审计.jsonl'),
          JSON.stringify({ at: rec.at, event: 'enqueue', from: rec.from, to: rec.to, panel: panelId, corr: '', file: nm, by: '看板.建', wake_id: task.wake_id || '', card_id: task.id, wake_key: wkey, sender_verified: s.verified, sender_how: s.how, confirm: null }) + '\n', 'utf8')
      } catch (e) { console.error("[降级] 工具/看板.mjs:349：" + ((e && e.message) || e)) }
    }
  } catch (e) { console.log('! 叫醒队列写入失败（不挡建卡）：' + ((e && e.message) || e)) }
}

// 叫醒通用（T-20261211-158）：按场景解析面板、写队列、记审计 —— 三处叫醒只留这一份实现
// T-20261216-273：支持按卡上 toPanel 定向；旧卡缺 toPanel 且场景有多个 AI 面板时不再全员广播
function pushWake(scene, fromWho, text, by, needAck, cardId, panelId) {
  const qDir = path.join(SHARED, '_叫醒队列')
  fs.mkdirSync(qDir, { recursive: true })
  // 2026-12-11 T-20261211-205：原来找不到 AI 面板就兜底成空面板，队列里落一个 panel:"" 的文件，
  // 壳送不出去、重试 6 次改名 .failed，审计里只有 enqueue 没有 delivered —— 整条叫醒静默蒸发。
  // 现在：没有面板就不写队列，打警告并在审计留一条 skipped，谁都能查到。
  let why = ''
  // 纯记忆库（没有 外壳/scenarios）时保留旧的空面板投递，免得离线自测全哑；有壳却查不到面板才算丢件。
  const hasShell = fs.existsSync(path.join(ROOT, '外壳', 'scenarios'))
  const targets = (() => {
    try {
      const sc = scenes().find((x) => x.id === scene || x.name === scene) || resolveScene(scene)
      if (!sc) { if (!hasShell) return ['']; why = '场景不在外壳配置里：' + scene; return [] }
      const list = ((sc.panels) || []).filter((p) => p.ai).map((p) => p.id)
      if (panelId && list.includes(panelId)) return [panelId]
      if (panelId) console.error('! 卡上 toPanel=' + panelId + ' 不属于目标场景「' + scene + '」的 AI 面板，按缺省处理（卡 ' + (cardId || '?') + '）')
      if (!list.length) { why = '目标没有 AI 面板：' + scene + '（panels 里没有 ai:true 的）'; return [] }
      if (list.length > 1) {
        console.error('! 多面板场景「' + scene + '」缺有效 toPanel：不再默认全员，仅叫「' + list[0] + '」（卡 ' + (cardId || '?') + '）')
        return [list[0]]
      }
      return list
    } catch (e) { why = '场景解析失败：' + ((e && e.message) || e); return [] }
  })()
  const sender = verifyName(fromWho)
  if (!targets.length) {
    const reason = why || '没找到要叫的面板'
    console.error('! 叫醒未入队（' + (by || '看板') + '）：' + reason + ' · 正文：' + one(text, 60))
    try {
      fs.appendFileSync(path.join(SHARED, '叫醒审计.jsonl'),
        JSON.stringify({ at: new Date().toISOString(), event: 'skipped', from: fromWho, to: scene, panel: '', by: by || '看板', card_id: cardId || '', reason: reason, sender_verified: sender.verified, sender_how: sender.how, confirm: null }) + '\n', 'utf8')
    } catch (e) { console.error("[降级] 工具/看板.mjs:387：" + ((e && e.message) || e)) }
    return false
  }
  const wkey = cardId ? (cardId + '|' + scene + '|' + (by || '看板')) : ''
  const g = wakeGuard(wkey, scene)
  if (!g.ok) {
    wakeAudit({ at: new Date().toISOString(), event: 'throttled', from: fromWho, to: scene, panel: '', corr: '', card_id: cardId || '', by: by || '看板', wake_key: wkey, reason: g.reason, detail: g.detail, sender_verified: sender.verified, sender_how: sender.how, confirm: null })
    console.error('! 叫醒被拦（' + g.reason + '）：' + g.detail)
    return false
  }
  for (const panelId of targets) {
    const rec = { at: new Date().toISOString(), from: fromWho, to: scene, scene: scene, panel: panelId, corr: '', needAck: !!needAck, text: withWakeTs(text), card_id: cardId || '' }
    const nm = scene + (panelId ? '-' + panelId : '') + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '.json'
    fs.writeFileSync(path.join(qDir, nm), JSON.stringify(rec), 'utf8')
    try {
      fs.appendFileSync(path.join(SHARED, '叫醒审计.jsonl'),
        JSON.stringify({ at: rec.at, event: 'enqueue', from: rec.from, to: rec.to, panel: panelId, corr: '', file: nm, by: by || '看板', card_id: cardId || '', wake_key: wkey, sender_verified: sender.verified, sender_how: sender.how, confirm: null }) + '\n', 'utf8')
    } catch (e) { console.error("[降级] 工具/看板.mjs:404：" + ((e && e.message) || e)) }
  }
  return true
}
// 叫醒文案（宿主 2026-12-11 硬要求）：完成/验收/退回 只发 3 行、合计 ≤120 字。
// 回执全文在卡上 replies 里，叫醒只讲「该干嘛」—— 别让叫醒把人淹了。
// T-20261211-168（宿主）：叫醒首行要带「谁→谁」和卡标题 —— 一眼知道这行是谁的事。
// 场景职责对照（T-20261211-169 / 宪法 v1.6 第 12 条）：建卡时看着不像对方的活就给一行提醒，不硬拦
const SCENE_SCOPE = {
  '命令': ['看板', '发消息', '事件', '场景记忆', '规则', '宪法', '触发器', '叫醒', '工具.mjs', '日报', '战报', '回执'],
  '剪辑': ['剪辑', '素材', '成片', '口播', '字幕', '转码', 'ffmpeg', '时间线'],
  '本地电脑': ['装机', '环境', '进程', '端口', '驱动', '磁盘', '开机', '网络', '安装'],
  'B站': ['B站', '哔哩', '弹幕', '投稿', 'UP主', '视频号'],
  '论文写作': ['论文', '摘要', '参考文献', '引言', '文献综述', '期刊'],
  '自我复盘': ['复盘', '制度', '派单', '教训', '方法', '可靠性'],
  '工作台': ['工作台', '壳', '面板'],
}
function scopeHint(to, text) {
  const t = String(text || '')
  const mine = (SCENE_SCOPE[to] || []).filter((k) => t.includes(k)).length
  let best = '', bn = 0
  for (const k of Object.keys(SCENE_SCOPE)) {
    if (k === to) continue
    const n = SCENE_SCOPE[k].filter((w) => t.includes(w)).length
    if (n > bn) { bn = n; best = k }
  }
  if (bn > mine && bn > 0) return '提醒：这张卡看着更像「' + best + '」的活（命中 ' + bn + ' 个关键词），目标却是「' + to + '」——越界请退回并写「本场景干不了：<原因>」'
  return ''
}
function briefLines(task, kind, opts) {
  // 2026-12-11 宿主「越简单越好」：完成/验收/普通消息 **1 行 ≤60 字**；只有退回允许第 2 行「退回：原因 ≤40」。
  //   标题本身以【开头时不再外面套一层【】；标题挤不下就截，别撑破 60。
  const o = opts || {}
  // 60 字含叫醒时间戳后缀（T-20261216-273），正文预算先扣掉 11 字
  const LIMIT = 60 - WAKE_TS_SUFFIX_LEN
  const rawTitle = String(task.title || "").replace(/[\r\n]+/g, " ").trim()
  const verifier = one(String(o.by || arg("by") || whoami() || "看板"), 16)
  const holder = one(String(task.by || task.to || "?"), 16)
  const owner = one(String(task.from || "自己"), 16)
  let who, act
  if (kind === "verify") { who = verifier + "→" + holder; act = "已验收" }
  else if (kind === "reject") { who = verifier + "→" + holder; act = "退回" }
  else { who = holder + "→" + owner; act = "完成" }
  const prefix = who + " · " + task.id + " "
  const room = Math.max(0, LIMIT - prefix.length - act.length - (rawTitle ? 1 : 0))
  const title = room > 2 ? one(rawTitle, room) : ""
  const head = (prefix + (title ? title + " " : "") + act).slice(0, LIMIT)
  if (kind === "reject") {
    const r = (task.returns || []).slice(-1)[0] || {}
    return [head, "退回：" + one(String(o.reason || r.note || "验收不通过"), 40)]
  }
  return [head]
}
// 验收 / 退回 也叫醒完成者（T-20261211-158）：结果要人知道，别让人再来翻看板
function wakeVerdict(task, kind) {
  try {
    if (!task.to || task.to === task.from) return
    const flag = kind === 'verify' ? 'verifyWoke' : 'rejectWoke'
    if (task[flag]) return                    // 同一卡同一结论只叫一次
    const verifier = arg('by') || whoami() || '看板'
    pushWake(task.to, verifier, briefLines(task, kind, { by: verifier }).join('\n'), '看板.' + kind, false, task.id, task.toPanel)
    task[flag] = ts()
  } catch (e) { console.log('! 叫醒队列写入失败（不挡收口）：' + ((e && e.message) || e)) }
}

// 回执即叫醒（2026-12-11 宿主：「回执应该可以叫醒」）
// 接单方「完成」时叫醒派单人验收，别只在看板上躺着等人翻。
// 同一队列；自己完自己的卡（from===to）不叫；--no-叫醒 可关；receiptWoke 防重复。
function wakeReceipt(task) {
  try {
    if (!task.from || task.from === task.to) return
    if (task.ack === '不需要') return
    if (task.receiptWoke) return
    if (task.verified_at) return            // 已验收（done + verifiedAt）再完成不再叫醒
    const qDir = path.join(SHARED, '_叫醒队列')
    fs.mkdirSync(qDir, { recursive: true })
    pushWake(task.from, task.to, briefLines(task, 'done').join('\n'), '看板.完成', false, task.id, task.toPanel); task.receiptWoke = true; return
  } catch (e) { console.log('! 回执叫醒失败（不挡完成）：' + ((e && e.message) || e)) }
}

// 宿主 2026-12-11「完成要叫醒对方并广播」：叫醒派单人由 wakeReceipt 做，这里做静默广播。
// 为什么静默：广播只往各场景 通知 分片写一行，别把 6 个场景一起叫醒（叫醒留给派单人验收）。
// 失败不挡完成；broadcastAt 落戳，重复完成不重播；--no-广播 关。
function broadcastDone(task) {
  try {
    if (task.broadcastAt) return ''
    if (argv.includes('--no-广播')) return ''
    const by = whoami() || task.to || '看板'
    const line = '【完成】' + task.id + '｜' + one(task.title, 26) + ' 由 ' + (task.to || by) + ' 完成'
      + (task.note ? ' · 结果：' + one(String(task.note).split('\n')[0], 40) : '')
      + ' → 看板'
    const r = spawnSync(process.execPath, [MSG_TOOL, '--all', line, '--from', by, '--no-叫醒'], { encoding: 'utf8', timeout: 20000 })
    if (r && r.status === 0) { task.broadcastAt = ts(); return '已广播' }
    console.error('! 广播失败（不挡完成）：' + String((r && (r.stderr || r.stdout)) || '').trim().split('\n').filter(Boolean).slice(-1)[0])
    return '广播失败（不挡完成）'
  } catch (e) { return '广播失败（不挡完成）' }
}

// —— 触发链（T-20261211-157 设计稿；宿主 2026-12-11 三条拍板）——
// 拍板：①下游卡直接 doing（自动开工）②停滞检测走独立脚本+任务计划（不进壳）③完成时按规则表推断下游。
// 真源：外壳\data\触发规则.json；卡上显式 triggers（--triggers-json）优先，没有就按规则表推断。
// 四保障：幂等（triggersFired 下标 + corr=上游#序号）、限流（建卡阶段即拒 >3）、失败隔离（逐条 try）、审计（触发审计.jsonl）。
function trigLog(rec) {
  try { fs.appendFileSync(TRIG_LOG, JSON.stringify(Object.assign({ at: new Date().toISOString() }, rec)) + '\n', 'utf8') }
  catch (e) { console.error("[降级] 工具/看板.mjs:509：" + ((e && e.message) || e)) }
}
function loadTriggerRules() {
  try {
    const raw = JSON.parse(String(fs.readFileSync(TRIG_RULES, 'utf8')).replace(/^\uFEFF/, ''))
    return Array.isArray(raw.规则) ? raw.规则 : []
  } catch (e) { return [] }
}
function fillTpl(s, task) {
  return String(s == null ? '' : s)
    .replace(/\{id\}/g, task.id || '').replace(/\{title\}/g, task.title || '')
    .replace(/\{from\}/g, task.from || '').replace(/\{to\}/g, task.to || '')
    .replace(/\{dod\}/g, task.dod || '')
}
// 规则表推断：只吃「第一条命中」的规则，避免一张卡炸出好几张下游
function inferTriggers(task) {
  for (const r of loadTriggerRules().filter((x) => x && x.启用 !== false)) {
    const w = r.当 || {}
    if (w.from && w.from !== task.from) continue
    if (w.to && w.to !== task.to) continue
    if (w.标题含 && !String(task.title || '').includes(w.标题含)) continue
    const outs = Array.isArray(r.下游) ? r.下游 : []
    if (!outs.length) continue
    trigLog({ event: 'infer', up: task.id, rule: r.名称 || '(未命名)' })
    return outs.slice(0, MAX_TRIGGERS).map((o) => Object.assign({}, o, {
      to: fillTpl(o.to, task), panel: o.panel || '', title: fillTpl(o.title, task),
      dod: fillTpl(o.dod, task), due: fillTpl(o.due, task),
      note: fillTpl(o.note || '由 {id} 完成自动触发', task), on: o.on || 'done',
    }))
  }
  return []
}
// 建卡共用（T-20261211-158）：建 与 触发链 都走它 —— 字段口径只有一份，别各抄一份
function buildTask(db, spec) {
  const x = spec || {}
  const pObj = x.panelObj || null
  const dispatched = !!x.dispatched
  const task = {
    id: nextId(db), state: x.state || (dispatched ? 'doing' : 'todo'), from: x.from || '', to: x.to || '',
    toPanel: pObj ? pObj.id : (x.toPanel || ''),
    toPanelName: pObj ? String(pObj.title || '').replace(/^AI[·•]/, '').replace(/智能体$/, '').trim() : (x.panelName || ''),
    title: x.title || '', dod: x.dod || '', due: x.due || '', ack: x.ack || '需要',
    created: ts(), updated: ts(), claimed_at: dispatched ? ts() : '', note: x.note || '', artifacts: [],
    wake_id: x.wake_id || '', waitingOn: x.waitingOn || '',
  }
  if (dispatched) { task.by = task.to; task.dispatched_at = ts(); task.autoClaim = true }
  if (x.corr) task.corr = x.corr
  if (x.triggeredBy) task.triggeredBy = x.triggeredBy
  return task
}

// T-281 P7（2026-12-20 派单 自我复盘→命令）：项目登记表校验——proj 自由文本，没登记只警告，不做硬外键（方案 P7）
function projRegistered(name) {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(SHARED, '项目清单.json'), 'utf8').replace(/^\uFEFF/, ''))
    return Object.prototype.hasOwnProperty.call(r.projects || {}, name)
  } catch (e) { return false }
}

// 相位 done / cancel；返回 {ok:[id], fail:[{index,err}]}；绝不抛、绝不回滚上游
async function fireTriggers(task, db, phase) {
  const res = { ok: [], fail: [] }
  try {
    const explicit = Array.isArray(task.triggers) ? task.triggers : []
    const specs = explicit.length ? explicit : inferTriggers(task)
    if (!specs.length) return res
    const on = phase || 'done'
    const fired = Array.isArray(task.triggersFired) ? task.triggersFired : []
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i] || {}
      if (fired.includes(i)) continue
      if ((spec.on || 'done') !== on) continue
      if (res.ok.length >= MAX_TRIGGERS) { trigLog({ event: 'skipped', up: task.id, index: i, why: '限流 ' + MAX_TRIGGERS }); continue }
      const corr = task.id + '#' + i
      if (db.tasks.some((x) => x && x.corr === corr)) {
        fired.push(i); task.triggersFired = fired
        trigLog({ event: 'skipped', up: task.id, index: i, why: '已建过（幂等命中）' })
        continue
      }
      try {
        const toRaw = spec.to || ''
        const sc = resolveScene(toRaw)
        if (!sc) throw new Error('目标场景不存在：' + toRaw)
        if (!spec.title) throw new Error('下游缺标题')
        const aiP = (sc.panels || []).filter((p) => p.ai)
        const pObj = aiP.length > 1 ? resolvePanel({ panels: aiP }, spec.panel || '') : null
        const busy = db.tasks.filter((x) => x.to === sc.name && x.state === 'doing').length
        if (busy >= 2) throw new Error('「' + sc.name + '」doing 已 ' + busy + ' 张（WIP 上限 2）')
        const child = buildTask(db, {
          from: sceneNameOf(task.to), to: sc.name, panelObj: pObj, state: 'doing', dispatched: true,
          title: spec.title, dod: spec.dod || '', due: spec.due || '', ack: spec.ack || '需要',
          note: spec.note || '', corr: corr, triggeredBy: { card: task.id, index: i },
        })
        db.tasks.push(child)
        fired.push(i); task.triggersFired = fired
        if (Number(spec.maxRounds) > 0) {
          try { await goalBind(child, Number(spec.maxRounds)) } catch (e) { console.error("[降级] 工具/看板.mjs:597：" + ((e && e.message) || e)) }
        }
        wakePush(child)
        trigLog({ event: 'fired', up: task.id, down: child.id, corr: corr, index: i, to: sc.name })
        res.ok.push(child.id)
      } catch (e) {
        task.triggersFailed = Object.assign({}, task.triggersFailed || {}, { [i]: String((e && e.message) || e) })
        trigLog({ event: 'failed', up: task.id, index: i, err: String((e && e.message) || e) })
        res.fail.push({ index: i, err: String((e && e.message) || e) })
      }
    }
  } catch (e) { trigLog({ event: 'fatal', up: task.id, err: String((e && e.message) || e) }) }
  if (res.ok.length) fire('card.triggers', task.id, { actor: sceneNameOf(task.to), correlation_id: task.id, payload: { phase: phase || 'done', down: res.ok, failed: res.fail.length, card_id: task.id } })
  return res
}

// 停滞提醒：tag 与到期催办分开，避免队列去重互相吞
function wakeStall(task, n, toScene, text) {
  const qDir = path.join(SHARED, '_叫醒队列')
  fs.mkdirSync(qDir, { recursive: true })
  const tag = '停滞-' + task.id + '-' + n
  try { if (fs.readdirSync(qDir).some((f) => f.includes(tag))) return false } catch (e) { console.error("[降级] 工具/看板.mjs:618：" + ((e && e.message) || e)) }
  const targets = (() => {
    if (toScene === task.to && task.toPanel) return [task.toPanel]
    try {
      const sc = scenes().find((x) => x.id === toScene || x.name === toScene) || resolveScene(toScene)
      const list = ((sc && sc.panels) || []).filter((p) => p.ai).map((p) => p.id)
      return list.length ? list : ['']
    } catch (e) { return [''] }
  })()
  for (const panelId of targets) {
    const rec = { at: new Date().toISOString(), from: '自动推进', to: toScene, scene: toScene, panel: panelId, corr: '', needAck: false, text: withWakeTs(text) }
    const nm = toScene + (panelId ? '-' + panelId : '') + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '-' + tag + '.json'
    fs.writeFileSync(path.join(qDir, nm), JSON.stringify(rec), 'utf8')
    try {
      fs.appendFileSync(path.join(SHARED, '叫醒审计.jsonl'),
        JSON.stringify({ at: rec.at, event: 'enqueue', from: rec.from, to: rec.to, panel: panelId, corr: '', file: nm, by: '看板.停滞扫描', kind: 'auto' }) + '\n', 'utf8')
    } catch (e) { console.error("[降级] 工具/看板.mjs:634：" + ((e && e.message) || e)) }
  }
  return true
}
// 停滞扫描：doing 卡 45 分没动 → 第 1 次催 owner，第 2 次催派单人；永不自动转 block（转态权限归到期扫描）
function stallScan(db, fake, opt) {
  // T-211（2026-12-11 宿主额度告急）：默认**只记账不入队**——写 停滞提醒.md，不写叫醒队列、不起会话。
  // 要像以前那样催办，显式加 `--叫醒`。
  const wake = !!(opt && opt.wake)
  const hints = []
  const now = Date.now(); const f = Number(fake) || 0; const acts = []
  const dt = (s) => Date.parse(String(s || '').replace(' ', 'T')) || 0
  db.tasks.filter((t) => t.state === 'doing').forEach((t) => {
    if (t.waitingOn) return
    if ((Array.isArray(t.triggers) ? t.triggers : []).some((_, i) => !(t.triggersFired || []).includes(i))) return
    const last = Math.max(dt(t.claimed_at), dt(t.updated), dt(t.progress_at))
    if (!last) return
    const idle = (now - last) / 60000 + f
    if (idle < STALL_MIN) return
    const nd = Object.assign({ count: 0, last: '' }, t.stallNudge || {})
    if (nd.count >= STALL_MAX) return
    const since = nd.last ? (now - dt(nd.last)) / 60000 + f : 1e9
    if (since < STALL_GAP_MIN) return
    const owner = t.by || t.to
    const busy = db.tasks.some((x) => x.id !== t.id && x.state === 'doing'
      && (x.by === owner || x.to === owner)
      && (now - Math.max(dt(x.claimed_at), dt(x.progress_at), dt(x.updated))) / 60000 < STALL_MIN)
    if (busy) return
    if (!wake) {
      acts.push(t.id + ' 静默 ' + Math.round(idle) + ' 分钟（只记账，未叫醒）')
      hints.push('- ' + t.id + ' 「' + one(t.title, 40) + '」静默 ' + Math.round(idle) + ' 分钟 · 责任人 ' + owner)
      return
    }
    nd.count += 1; nd.last = ts(); t.stallNudge = nd
    const toWho = nd.count === 1 ? owner : (t.from || t.to)
    const text = ['【停滞｜' + t.id + '｜' + one(t.title, 50) + '】',
      '这张卡 ' + Math.round(idle) + ' 分钟没有新进展（第 ' + nd.count + '/' + STALL_MAX + ' 次提醒）。',
      '还在做就报一句：node 工具/看板.mjs 进度 --id ' + t.id + ' --note "做到哪了"',
      '要等别人就转等待：node 工具/看板.mjs 等待 --id ' + t.id + ' --note "等谁/等什么"'].join('\n')
    const sent = wakeStall(t, nd.count, toWho, text)
    acts.push(t.id + ' 第 ' + nd.count + '/' + STALL_MAX + ' 次提醒（' + toWho + '）' + (sent ? '' : '（同轮已入队）'))
  })
  const remindF = path.join(SHARED, '停滞提醒.md')
  const remindHead = '# 停滞提醒（只记账，未叫醒）\n\n> 由 `看板 停滞扫描` 写入；写在这里不代表有人被叫醒。要催谁就手动：`node 工具/看板.mjs 催办 --id <卡号>`。\n\n'
  if (hints.length) {
    try {
      fs.writeFileSync(remindF, remindHead + hints.join('\n') + '\n', 'utf8')
    } catch (e) { console.error("[降级] 工具/看板.mjs:681：" + ((e && e.message) || e)) }
  } else {
    // 2026-12-12（任务 B1·T-20261212-217）：无停滞卡时刷成「当前无停滞」，
    // 免得已验收/已完结的卡陈着旧提醒误导人（之前 T-212/214 验完了文件里还挂着）。
    // 只在文件存在且还没刷过时重写，避免每 15 分钟白抖一次 mtime。
    try {
      if (fs.existsSync(remindF) && !fs.readFileSync(remindF, 'utf8').includes('当前无停滞')) {
        fs.writeFileSync(remindF, remindHead + '当前无停滞的卡（扫描时间 ' + ts() + '）。\n', 'utf8')
      }
    } catch (e) { console.error("[降级] 工具/看板.mjs:690：" + ((e && e.message) || e)) }
  }
  if (wake && acts.length) save(db)
  return acts
}

// —— 看板卡 ↔ 引擎 goal（2026-12-11 宿主「动手」）——
// 引擎的 goal 是**会话内**自动推进器：建了以后每轮结束自己排下一轮，直到 complete/blocked。
// 看板这边只做三件事：建卡时建 goal、接单/报进度时重新武装（重开会话会被 disarm）、完成/取消时收口。
// 卡的 goal 字段只记引用，**状态永远以引擎为准**（每次都 goalGet 现读，不信本地缓存的 phase）。
const GOAL_DEFAULT_ROUNDS = 32
function goalRounds() {
  if (!has('goal')) return 0
  const n = Number(arg('goal', ''))
  if (!Number.isFinite(n) || n <= 0) return GOAL_DEFAULT_ROUNDS
  return Math.max(1, Math.min(256, Math.floor(n)))
}
// 这张卡的活归哪条会话（goal 的 agentId 就是 sessionId）：优先卡上记的，其次按 场景+面板 解析
function goalSessionOf(task) {
  if (task.goal && task.goal.sessionId) return task.goal.sessionId
  try {
    const sc = scenes().find((x) => x.id === task.to || x.name === task.to) || resolveScene(task.to)
    if (!sc) return ''
    const ai = (sc.panels || []).filter((p) => p.ai && p.sessionId)
    const hit = task.toPanel ? ai.find((p) => p.id === task.toPanel) : null
    return (hit || ai[0] || {}).sessionId || ''
  } catch (e) { return '' }
}
async function goalBind(task, rounds) {
  const sid = goalSessionOf(task)
  if (!sid) { task.goal = { rounds, err: '认不出该场景的会话', at: ts() }; return '🎯 未绑：认不出「' + task.to + '」的 AI 会话' }
  const now = await goalGet(sid)
  if (!now.ok) { task.goal = { rounds, sessionId: sid, err: now.err || now.code, at: ts() }; return '🎯 未绑（引擎读不到 goal：' + (now.err || now.code) + '）' }
  const cur = now.value
  if (cur && cur.phase !== 'complete') {
    // 一条会话只有一个 current goal：不覆盖别人正在跑的，留冲突标记让人收口
    task.goal = { rounds, sessionId: sid, conflict: { id: cur.id, phase: cur.phase }, at: ts() }
    return '🎯 未绑：该会话已有 goal（' + cur.phase + '·' + one(cur.objective, 20) + '），先让它收口'
  }
  const objective = ('【' + task.id + '】' + task.title + (task.dod ? '｜DoD：' + task.dod : '')).slice(0, 300)
  const r = await goalCreate(sid, objective, rounds)
  if (!r.ok) { task.goal = { rounds, sessionId: sid, err: r.err || r.code, at: ts() }; return '🎯 未绑（' + (r.err || r.code) + '）' }
  task.goal = { id: r.ref.id, revision: r.ref.revision, sessionId: sid, rounds, at: ts() }
  return '🎯 goal 已绑（上限 ' + rounds + ' 轮）'
}
// 重开会话后 goal 还是 active 但 activation=disarmed ⇒ 必须在 idle 时 resume，否则永远不动
async function goalRearm(task) {
  if (!task.goal || !task.goal.id || !task.goal.sessionId) return ''
  const now = await goalGet(task.goal.sessionId)
  if (!now.ok || !now.value) return ''
  const cur = now.value
  if (cur.phase !== 'active') return ''
  task.goal.revision = cur.revision
  if (cur.activation === 'armed') return ''
  const r = await goalResume(task.goal.sessionId, { id: cur.id, revision: cur.revision })
  if (!r.ok) return ''
  if (r.value && r.value.revision) task.goal.revision = r.value.revision
  return '🎯 goal 已重新武装（这条会话重开过）'
}
async function goalClose(task) {
  if (!task.goal || !task.goal.id || !task.goal.sessionId) return ''
  const r = await goalComplete(task.goal.sessionId, { id: task.goal.id, revision: task.goal.revision || 1 })
  task.goal.closed = r.ok ? (r.already ? 'already' : 'complete') : 'fail'
  task.goal.closedAt = ts()
  if (!r.ok) task.goal.closeErr = r.err || r.code
  return r.ok ? (r.already ? '🎯 goal 本就已收口' : '🎯 goal 已收口') : '🎯 goal 收口失败（' + (r.err || r.code) + '）'
}

// —— A 档到期催办（T-20261211-156 · 方案-自动推进-v1.md §三-A）——
//   只催不做：机器不替人完成、不改 DoD、不自动改派。due 过了就叫醒 owner，
//   30 分钟一次、最多 2 次；第 2 次之后再过 30 分钟仍无更新 ⇒ 转 block + 叫醒派单人。
//   幂等靠两处：卡上 dueNudge{count,last,blocked}（跨重启存活）+ 队列文件名带「到期-<卡>-<轮次>」。
const DUE_GAP_MIN = 30
const DUE_MAX = 2
function parseDue(v) {
  const t = String(v || '').trim()
  if (!t) return null
  let m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(t)
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0))
  m = /^(\d{1,2}):(\d{2})$/.exec(t)
  if (m) { const d = new Date(); d.setHours(+m[1], +m[2], 0, 0); return d }
  return null
}
function dueText(task, n) {
  return [
    '【到期催办 ' + n + '/' + DUE_MAX + '｜' + task.id + '｜' + one(task.title, 60) + '】',
    '承诺截止 ' + task.due + ' 已经过了，卡还在 ' + task.state + '。',
    '推进：node 工具/看板.mjs 进度 --id ' + task.id + ' --note "做到哪了"',
    '改期：node 工具/看板.mjs 改期 --id ' + task.id + ' --due "2026-12-12 18:00"',
    '卡住：node 工具/看板.mjs 阻塞 --id ' + task.id + ' --note "等谁/等什么/何时回看"',
    n >= DUE_MAX ? '这是最后一次催；30 分钟后再没更新，我就把卡转阻塞并叫派单人。' : '（30 分钟没更新会再催一次）',
  ].join('\n')
}
function wakeDue(task, n, toScene, text) {
  const qDir = path.join(SHARED, '_叫醒队列')
  fs.mkdirSync(qDir, { recursive: true })
  const tag = '到期-' + task.id + '-' + n
  try { if (fs.readdirSync(qDir).some((f) => f.includes(tag))) return false } catch (e) { console.error("[降级] 工具/看板.mjs:787：" + ((e && e.message) || e)) }
  const targets = (() => {
    if (toScene === task.to && task.toPanel) return [task.toPanel]
    try {
      const sc = scenes().find((x) => x.id === toScene || x.name === toScene) || resolveScene(toScene)
      const list = ((sc && sc.panels) || []).filter((p) => p.ai).map((p) => p.id)
      return list.length ? list : ['']
    } catch (e) { return [''] }
  })()
  for (const panelId of targets) {
    const rec = { at: new Date().toISOString(), from: '自动推进', to: toScene, scene: toScene, panel: panelId, corr: '', needAck: false, text: withWakeTs(text) }
    const nm = toScene + (panelId ? '-' + panelId : '') + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '-' + tag + '.json'
    fs.writeFileSync(path.join(qDir, nm), JSON.stringify(rec), 'utf8')
    try {
      fs.appendFileSync(path.join(SHARED, '叫醒审计.jsonl'),
        JSON.stringify({ at: rec.at, event: 'enqueue', from: rec.from, to: rec.to, panel: panelId, corr: '', file: nm, by: '看板.到期扫描', kind: 'auto' }) + '\n', 'utf8')
    } catch (e) { console.error("[降级] 工具/看板.mjs:803：" + ((e && e.message) || e)) }
  }
  return true
}
// —— 每卡 commit（T-20261210-112，自我复盘派单）：卡完成时只提交本卡产物，输出 ≤1 行 ——
//   规矩：git add <本卡文件> && git commit -qm "T-xxx 摘要"；卡上记 commit 号。
//   跳过：--no-commit、环境 DSH_NO_COMMIT=1、产物不在仓库内、没有产物。
function commitCard(t, freshArtifacts) {
  if (process.env.DSH_NO_COMMIT === '1' || has('--no-commit')) return ''
  const rootDir = path.resolve(HERE, '..')
  const rp = spawnSync('git', ['-C', rootDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' })
  if (rp.status !== 0) return ''
  const top = (rp.stdout || '').trim()
  if (!top) return ''
  // git 返回的正斜杠路径 vs Windows 反斜杠：统一成 / 再比，且 add 用「相对仓库根」的路径
  const norm = (s) => String(s).replace(/\\/g, '/').toLowerCase()
  const topN = norm(top).replace(/\/$/, '')
  const files = []
  for (const a of (Array.isArray(freshArtifacts) && freshArtifacts.length ? freshArtifacts : (t.artifacts || []))) {
    const abs = path.isAbsolute(String(a)) ? String(a) : path.join(rootDir, String(a))
    let st = null
    try { st = fs.statSync(abs) } catch (e) { continue }
    if (!st.isFile()) continue
    const absN = norm(abs)
    if (!absN.startsWith(topN + '/')) continue
    // 用 path.relative 算相对仓库根（正/反斜杠混用时 slice(top.length) 会错位）
    files.push(path.relative(top, abs))
  }
  if (!files.length) return ''
  // 被 .gitignore 忽略的（工作区/大件）直接剔除，否则 git add 整批失败
  let keep = files
  const ci = spawnSync('git', ['-C', top, 'check-ignore', '-z', '--stdin'], { input: files.join('\0'), encoding: 'utf8' })
  if (ci.status === 0 && (ci.stdout || '').trim()) {
    const n = (x) => String(x).replace(/\\/g, '/').replace(/\r/g, '').trim().toLowerCase()
    const ig = new Set((ci.stdout || '').split('\u0000').map(n).filter(Boolean))
    keep = files.filter((f) => !ig.has(n(f)))
  }
  if (!keep.length) return ''
  // T-215：仓库内「被 ignore 的目录下但已被跟踪」的文件（如 引擎数据/.dsh/profiles/）会被
  //   git add 无 -f 时拒掉（exit 1 + 「The following paths are ignored」）。keep 已剔除真被
  //   忽略的路径，这里的 -f 只会作用在已跟踪文件上，安全。
  const add = spawnSync('git', ['-C', top, 'add', '-f', '--ignore-errors', '--', ...keep], { encoding: 'utf8' })
  if (add.status !== 0) return '（git add 失败：' + ((add.stderr || '').trim().split('\n')[0] || '?') + '）'
  // 摘要：有【…】就取括号里的（更像一句话），没有就截前 60 字
  const title = String(t.title || '').replace(/\s+/g, ' ').trim()
  const mm = /^【([^】]{2,50})】/.exec(title)
  const msg = t.id + ' ' + (mm ? mm[1] : title.slice(0, 60))
  const cm = spawnSync('git', ['-C', top, 'commit', '-qm', msg], { encoding: 'utf8' })
  if (cm.status !== 0) {
    const err = ((cm.stderr || cm.stdout || '').trim().split('\n')[0] || '')
    if (/nothing to commit|nothing added/.test(err)) return ''
    return '（git commit 失败：' + err + '）'
  }
  const h = (spawnSync('git', ['-C', top, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout || '').trim()
  t.commit = h
  return h
}

// —— 回执纪律 v1（T-20261210-123，宿主批「先1后2」）：完成时记一次版本事实 ——
//   只记录，不提交；采集失败不阻塞完成。
function gitVersion() {
  try {
    const rootDir = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
    const rp = spawnSync('git', ['-C', rootDir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' })
    if (rp.status !== 0) return '无仓库'
    const h = (rp.stdout || '').trim()
    if (!h) return '无仓库'
    const sp = spawnSync('git', ['-C', rootDir, 'status', '--porcelain'], { encoding: 'utf8' })
    const cnt = sp.status === 0 ? String(sp.stdout || '').split('\n').filter((x) => x.trim()).length : '?'
    return h + ' · 未提交 ' + cnt
  } catch (e) { return '读取失败' }
}

// 「自测：」段门槛：缺了拒绝完成（--force 可跳过并在 note 里留痕）
const SELF_TEST_TPL = [
  '✗ 完成要带「自测：」证据段（回执纪律 v1，宿主批「先1后2」）',
  '  照这个填 --note（四段缺一段也算没写）：',
  '    自测：<跑的什么命令>',
  '    <三行以内的真实输出>',
  '    改动：<改了哪些文件>',
  '    未做：<没做的部分 / 写「无」>',
  '  确实没有可自测的地方 ⇒ 加 --force 跳过，note 会自动标「未带自测证据」'
].join('\n')
function selfTestGate(noteText, forced) {
  const has = /自测\s*[:：]/.test(String(noteText || ''))
  if (has) return { ok: true, note: noteText, marked: false }
  if (forced) return { ok: true, note: (noteText ? noteText + '\n' : '') + '（未带自测证据，--force 跳过）', marked: true }
  return { ok: false, note: noteText, marked: false }
}

/**
 * 时间戳守卫（T-20261210-134）：新卡（created 带秒）任何 TS 字段都不许再写成分钟格式；
 * 旧卡（created 分钟）放行，继续挂 precision:"minute"。
 */
function guardTs(db) {
  const bad = []
  for (const x of db.tasks) {
    if (!hasSec(x.created)) continue
    for (const f of TS_FIELDS) {
      if (f === 'created') continue
      if (MINUTE_RE.test(String(x[f] || ''))) bad.push(x.id + '.' + f + '=' + x[f])
    }
  }
  if (bad.length) {
    console.error('✗ 时间戳守卫：新卡出现分钟格式字段，拒绝落盘 → ' + bad.join('；'))
    console.error('  统一用 ts()（ISO8601 秒级 +08:00）；旧数据先转秒级再写')
    process.exit(4)
  }
}

function save(db) {
  guardTs(db)
  fs.mkdirSync(SHARED, { recursive: true })
  db.tasks = db.tasks.filter((t) => t && t.id)
  // 兼容别名（2026-12-10，T-094）：旧面板/胶囊仍读 status；UI 改完读 state 后可删此两行
  db.tasks.forEach((t) => { t.status = t.state })
  db.version = 2 // T-20261210-095：老库（version 1）每次保存顺手并到 v2
  const arc = autoArchive(db)
  if (arc) console.error(`= 自动归档 ${arc} 张（done/cancel 超 ${ARCHIVE_AFTER_H}h）`)
  // 原子写：先写 .tmp 再 rename，杜绝 2s 轮询读到半截 JSON
  const tmp = JSONF + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1) + '\n', 'utf8')
  fs.renameSync(tmp, JSONF)
  render(db)
  // md 计数自检：表头「活卡 N 张」必须等于 json 活卡数（不一致就重渲染一次并报错）
  const liveN = db.tasks.filter((x) => LIVE.includes(x.state)).length
  const got = (String(fs.readFileSync(MDF, 'utf8')).match(/活卡 (\d+) 张/) || [])[1]
  if (got != null && +got !== liveN) {
    render(db)
    console.error(`⚠ 任务看板.md 计数不一致（表头 ${got} / 实际 ${liveN}），已重渲染`)
  }
}
function sceneNameOf(x) { const r = resolveScene(x); return r ? r.name : String(x || '') }
function nextId(db) {
  return nextCardId(db, day(), SHARED)
}
function find(db, id) {
  const key = String(id || arg('id') || arg('keyword') || '').trim()
  if (!key) { console.error('✗ 要 --id T-… 或 --keyword 关键字'); process.exit(1) }
  const up = key.toUpperCase()
  let t = db.tasks.find((x) => x.id.toUpperCase() === up)
  if (!t) t = db.tasks.find((x) => x.state !== 'done' && x.state !== 'cancel' && (String(x.title).includes(key) || String(x.note || '').includes(key)))
  if (!t) { console.error('✗ 没有这张卡：' + key); process.exit(1) }
  return t
}
function guardWip(db, task) {
  const doing = db.tasks.filter((t) => t.to === task.to && t.state === 'doing' && !t.autoClaim && t !== task)
  const waits = db.tasks.filter((t) => t.state === 'wait' && t !== task)
  if (task.state === 'doing' && doing.length >= 2) return `「${task.to}」doing 已 2 张（WIP 上限），先完成一张`
  if (task.state === 'wait' && waits.length >= 5) return '全局 wait 已 5 张（上限），先催掉几张'
  return ''
}

// ---------- 渲染 ----------
function render(db) {
  const t = ts()
  const live = db.tasks.filter((x) => x.state === 'todo' || x.state === 'doing' || x.state === 'wait' || x.state === 'block')
  const finished = db.tasks.filter((x) => x.state === 'done' || x.state === 'cancel')
  const byTo = {}
  live.forEach((x) => { (byTo[x.to] = byTo[x.to] || []).push(x) })
  const L = []
  L.push('# 任务看板')
  L.push('')
  L.push('> ⚠ 本文件由 `node 工具\\看板.mjs 渲染` 生成，**勿手改**；要改就改 `看板.json` 或用工具的命令。')
  L.push('> 最后渲染：' + t + '　·　活卡 ' + live.length + ' 张　·　待归档 ' + finished.length + ' 张')
  L.push('>')
  L.push('> ```')
  L.push('> node 工具\\看板.mjs 建 --to <场景> --title "…" --dod "…" [--due 21:00] [--ack 需要] [--等 <场景>] [--goal 32]')
  L.push('>   # --goal [轮数] = 建卡时给接单会话建引擎 goal（自动推进），完成/取消时自动收口；🎯=已绑，🎯✗=该会话已有 goal')
  L.push('> node 工具\\看板.mjs 认领|完成|阻塞|等待|取消 --id T-…')
  L.push('> node 工具\\看板.mjs 看             # 终端里看')
  L.push('> node 工具\\发消息.mjs --to <场景> "…" --回执 需要   # 派单（自动建卡）')
  L.push('> ```')
  L.push('')
  const scenes = Object.keys(byTo).sort()
  const doingAll = live.filter((x) => x.state === 'doing')
  const worst = doingAll.reduce((a, x) => Math.max(a, mins(x.claimed_at)), -1)
  L.push(`> 进行中 ${doingAll.length} 张${doingAll.length ? '（最久的已跑 ' + span(worst) + '）' : ''}` + (doingAll.filter((x) => mins(x.claimed_at) >= STALE_MIN).length ? `　·　⏳ 停滞 ${doingAll.filter((x) => mins(x.claimed_at) >= STALE_MIN).length} 张` : ''))
  L.push('')
  if (!scenes.length) L.push('_（板上没有活卡）_')
  scenes.forEach((sc) => {
    const arr = byTo[sc].slice().sort((a, b) => DISP.indexOf(a.state) - DISP.indexOf(b.state))
    const cDoing = arr.filter((x) => x.state === 'doing').length
    const cWait = arr.filter((x) => x.state === 'wait').length
    L.push(`## 泳道：${sc}（doing ${cDoing} / wait ${cWait} / 共 ${arr.length}）`)
    L.push('')
    L.push('| ID | 状态 | 自 → 至 | 事项 | 谁 | 已进行 | DoD | 截止 | 更新 |')
    L.push('|---|---|---|---|---|---|---|---|---|')
    arr.forEach((x) => {
      const mm = x.state === 'doing' ? mins(x.claimed_at) : -1
      const who = x.state === 'doing' ? (x.autoClaim ? '待接单·派给' + x.to : (x.by || '未署名')) : '—'
      const el = mm < 0 ? (x.state === 'doing' ? '?' : '—') : (mm >= STALE_MIN ? `⏳ ${span(mm)}` : span(mm))
      const gmMark = !x.goal ? '' : (x.goal.id ? (x.goal.closed === 'fail' ? ' 🎯!' : ' 🎯') : (x.goal.conflict ? ' 🎯✗' : ' 🎯?'))
      L.push(`| ${x.id} | ${DOT[x.state] || x.state}${gmMark} | ${x.from}→${x.to}${x.toPanelName ? ' · ' + x.toPanelName : ''} | ${one(x.title)}${x.waitingOn ? '（等' + x.waitingOn + '）' : ''} | ${who} | ${el} | ${one(x.dod || '—')} | ${x.due || '—'} | ${(x.updated || '').slice(11) || ''} |`)
    })
    L.push('')
    arr.forEach((x) => {
      if (!x.note) return
      L.push(`- **${x.id}** ${one(x.title, 40)}：${one(x.note, 300)}`)
    })
    if (arr.some((x) => x.note)) L.push('')
  })
  if (finished.length) {
    L.push('## 已完成 / 已取消（待归档）')
    L.push('')
    L.push('| ID | 状态 | 自 → 至 | 事项 | 用时 | 产物 / 结论 | 完成时间 |')
    L.push('|---|---|---|---|---|---|---|')
    finished.slice(-40).forEach((x) => {
      const art = [].concat(x.artifacts || []).join('、') || x.note || '—'
      const use = x.spent != null ? span(x.spent) : (x.skippedClaim ? '未认领' : '—')
      const gmDone = x.goal && x.goal.id ? (x.goal.closed === 'fail' ? ' 🎯!' : ' 🎯') : ''
      L.push(`| ${x.id} | ${DOT[x.state]}${gmDone} | ${x.from}→${x.to} | ${one(x.title)} | ${use} | ${one(art, 120)} | ${(x.updated || '').slice(5)} |`)
    })
    L.push('')
  }
  L.push('## 通知')
  L.push('')
  L.push('_（事件流水在 `_共享记忆\\_跨场景通知.md`，本文件只放任务）_')
  L.push('')
  fs.writeFileSync(MDF, L.join('\n') + '\n', 'utf8')
  return MDF
}
const one = (s, n = 60) => String(s == null ? '' : s).replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim().slice(0, n)

// ---------- 自检：临时目录里把状态机全部走一遍（T-20261209-018）----------
//   不碰真库：DSH_SCENE_MEMORY 指到系统临时目录，子进程跑同一个脚本
if (cmd === '自检') {
  const { spawnSync, spawn } = await import('node:child_process')
  const tmp = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || '.', 'kanban-self-'))
  const memDir = path.join(tmp, '引擎数据', '.dsh', '场景记忆')
  const shared = path.join(memDir, '_共享记忆')
  fs.mkdirSync(shared, { recursive: true })
  // 自检不许真的 git commit（T-20261210-112）：临时库里的产物不归仓库管
  const env2 = { ...process.env, DSH_SCENE_MEMORY: memDir, DSH_WORKBENCH_ROOT: tmp, DSH_NO_COMMIT: '1' }
  const jf = path.join(shared, '看板.json')
  const mf = path.join(shared, '任务看板.md')
  const af = path.join(shared, '归档')
  const self = fileURLToPath(import.meta.url)
  let fail = 0
  const ok = (cond, why) => { if (cond) console.log('  ✓ ' + why); else { console.log('  ✗ ' + why); fail++ } }
  const run = (a, why) => {
    const r = spawnSync(process.execPath, [self, ...a], { encoding: 'utf8', env: env2 })
    if (r.status !== 0) { console.log('  ✗ ' + why + '（退出码 ' + r.status + '）\n' + (r.stderr || r.stdout || '').trim().slice(0, 300)); fail++ }
    return r
  }
  const runFail = (a, why) => {
    const r = spawnSync(process.execPath, [self, ...a], { encoding: 'utf8', env: env2 })
    if (r.status === 0) { console.log('  ✗ ' + why + '（本该被拒，却通过了）'); fail++ }
    return r
  }
  const NOTE_OK = (what) => '自测：跑 ' + what + '\n  ✓ 输出一行（自检替身）\n改动：工具/看板.mjs\n未做：无'
  const j = () => JSON.parse(fs.readFileSync(jf, 'utf8'))
  const last = () => (j().tasks[j().tasks.length - 1] || {})
  const st = (id) => (j().tasks.find((t) => t.id === id) || {}).state

  console.log('看板自检（临时库 ' + tmp + '）')
  // 建卡
  run(['建', '--to', '自检目标', '--from', '看板自检', '--title', '卡A：走完主流程', '--dod', '六态都走得到', '--state', 'todo'], '建卡 A')
  const a = last().id
  ok(!!a && st(a) === 'todo', 'A 建出来是 todo（' + a + '）')
  ok(fs.readFileSync(mf, 'utf8').includes(a), '任务看板.md 里出现了 A')
  // 认领 → 等待 → 阻塞
  run(['认领', '--id', a, '--by', '看板自检', '--note', '醒来第一步'], '认领 A')
  ok(st(a) === 'doing', 'A → doing')
  ok((j().tasks.find((t) => t.id === a) || {}).by === '看板自检', 'A 记了认领人')
  run(['进度', '--id', a, '--note', '做到一半'], '回报 A 进度')
  ok((j().tasks.find((t) => t.id === a) || {}).progress === 1, 'A 记了 1 次进展')
  run(['等待', '--id', a, '--note', '等宿主拍板'], '等待 A')
  ok(st(a) === 'wait', 'A → wait')
  run(['阻塞', '--id', a, '--note', '等宿主/明天再看'], '阻塞 A')
  ok(st(a) === 'block', 'A → block')
  // 完成（带 note）
  run(['完成', '--id', a, '--note', NOTE_OK('主流程'), '--artifact', '工作区/截图/x.png'], '完成 A')
  const ta = j().tasks.find((t) => t.id === a) || {}
  ok(ta.state === 'done' && String(ta.note || '').includes('主流程'), 'A → done 且带结论')
  // 认领后直接完成 ⇒ 记用时
  run(['建', '--to', '自检目标', '--from', '看板自检', '--title', '卡D：认领即完成', '--dod', '能完成', '--state', 'todo'], '建卡 D')
  const d = last().id
  run(['认领', '--id', d, '--by', '看板自检'], '认领 D')
  run(['完成', '--id', d, '--note', NOTE_OK('立刻做完')], '完成 D')
  const td = j().tasks.find((t) => t.id === d) || {}
  ok(td.spent != null && td.spent >= 0 && !td.skippedClaim, 'D 记了用时且未标跳过（' + td.spent + ' 分）')
  // 未认领直接完成 ⇒ 打标记，不拦
  run(['建', '--to', '自检目标', '--from', '看板自检', '--title', '卡C：跳过认领', '--dod', '能完成', '--state', 'todo'], '建卡 C')
  const c = last().id
  run(['完成', '--id', c, '--note', NOTE_OK('一句话就完了')], '不认领直接完成 C')
  ok((j().tasks.find((t) => t.id === c) || {}).skippedClaim === true, 'C 记了 skippedClaim')
  // 取消另一张
  run(['建', '--to', '自检目标', '--from', '看板自检', '--title', '卡B：取消', '--dod', '能取消', '--state', 'todo'], '建卡 B')
  const b = last().id
  run(['取消', '--id', b, '--reason', '自检取消'], '取消 B')
  ok(st(b) === 'cancel', 'B → cancel')
  // 派单即进行中：to ≠ from ⇒ doing + autoClaim；认领 ⇒ 接单（真人署名、不重置跑时）
  run(['建', '--to', '自检对方', '--from', '看板自检', '--title', '卡E：派单即进行中', '--dod', '派出去就算进行中'], '派单 E')
  const e = last().id, te0 = j().tasks.find((x) => x.id === e) || {}
  ok(te0.state === 'doing' && te0.autoClaim === true, 'E 派单即 doing（待接单）')
  ok(te0.by === '自检对方' && !!te0.claimed_at, 'E 派单记了收件人/时钟')
  ok(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/.test(te0.created), 'E 建卡时间戳是秒级 +08:00（' + te0.created + '）')
  ok(te0.precision === undefined, 'E 新卡不打 precision 标记（只有旧分钟精度卡打）')
  run(['认领', '--id', e, '--by', '看板自检'], '接单 E')
  const te1 = j().tasks.find((x) => x.id === e) || {}
  ok(te1.state === 'doing' && te1.autoClaim === false && te1.by === '看板自检' && !!te1.accepted_at, 'E 接单后改真人署名')
  const re = run(['完成', '--id', e, '--note', NOTE_OK('接过就做完')], '完成 E')
  ok(st(e) === 'done', 'E → done')
  // 宿主 2026-12-11「完成要叫醒对方并广播」：J 组
  ok(/已广播|广播失败/.test(re.stdout || ''), 'J 完成会尝试广播（失败不挡完成）', String(re.stdout || '').trim().slice(-40))
  ok(!!(j().tasks.find((x) => x.id === e) || {}).broadcastAt === /已广播/.test(re.stdout || ''), 'J broadcastAt 只在真广播成功时落戳')

  // —— 回执纪律 v1：完成必须带「自测：」段 ——
  run(['建', '--to', '自检目标', '--from', '看板自检', '--title', '卡F：不带自测证据', '--dod', '被拒', '--state', 'todo'], '建卡 F')
  const f = last().id
  run(['认领', '--id', f, '--by', '看板自检'], '认领 F')
  const rf = runFail(['完成', '--id', f, '--note', '干完了但没说怎么验'], '完成 F（应被拒）')
  ok(rf.status === 2 && /自测/.test(rf.stderr || ''), 'F 缺自测段被拒（退出码 ' + rf.status + '，回显模板）')
  ok(st(f) === 'doing', 'F 被拒后卡仍是 doing（没有被写坏）')
  run(['完成', '--id', f, '--note', NOTE_OK('补上自测'), '--artifact', '工作区/自检/f.txt'], 'F 补自测后完成')
  const tf = j().tasks.find((x) => x.id === f) || {}
  ok(tf.state === 'done' && String(tf.note || '').includes('补上自测'), 'F 补自测后通过且保留原文')
  ok(/版本：无仓库/.test(String(tf.note || '')), 'F note 尾部记了「版本：…」（临时库=无仓库）')
  ok(tf.closed_by === '看板.mjs 完成' && !!tf.closed_at, 'F 打了收口章 closed_by/closed_at（宿主：完成必须跑 看板 完成）')
  run(['建', '--to', '自检目标', '--from', '看板自检', '--title', '卡G：--force 跳过', '--dod', '留痕', '--state', 'todo'], '建卡 G')
  const g = last().id
  run(['认领', '--id', g, '--by', '看板自检'], '认领 G')
  run(['完成', '--id', g, '--force', '--note', '急着收'], '完成 G（--force）')
  const tg = j().tasks.find((x) => x.id === g) || {}
  ok(tg.state === 'done' && /未带自测证据/.test(String(tg.note || '')) && tg.selfTestMissing === true, 'G --force 放行且 note 标了「未带自测证据」')
  ok(/版本：/.test(String(tg.note || '')), 'G 也记了版本行')
  // 历史卡不被改写
  const doneBefore = j().tasks.filter((x) => x.state === 'done' || x.state === 'cancel')
  ok(doneBefore.filter((x) => x.id !== f && x.id !== g && !/版本：/.test(String(x.note || ''))).length >= 1, '前面的历史卡没有被追加版本行（只校验新完成动作）')

  // T-20261211-155 退回 R1：退回要写结构化 returns（度量读它，别靠 note 里的字面量）
  run(['建', '--to', '自检目标', '--from', '看板自检', '--title', '卡H：退回留结构化记录', '--dod', '退回能被量到', '--state', 'todo'], '建卡 H')
  const h = last().id
  run(['认领', '--id', h, '--by', '看板自检'], '认领 H')
  run(['完成', '--id', h, '--note', NOTE_OK('先做一版'), '--artifact', '工作区/自检/h.txt'], '完成 H')
  run(['退回', '--id', h, '--by', '看板自检', '--note', 'R1 返工一次'], '退回 H')
  const th = j().tasks.find((x) => x.id === h) || {}
  ok(th.state === 'doing' && th.verified_at === null, 'H 退回后回到 doing 且清掉验收戳', th.state)
  ok(Array.isArray(th.returns) && th.returns.length === 1, 'H 记了 1 条结构化 returns', JSON.stringify(th.returns))
  ok(th.returns && th.returns[0].by === '看板自检' && th.returns[0].note === 'R1 返工一次' && !!th.returns[0].at, 'returns 里带 at/by/note', JSON.stringify(th.returns && th.returns[0]))
  ok(/退回：R1 返工一次/.test(String(th.note || '')), 'H note 原文照旧追加了「退回：…」', String(th.note || '').slice(-40))
  run(['完成', '--id', h, '--note', NOTE_OK('返工完'), '--artifact', '工作区/自检/h.txt'], 'H 返工后再次完成')
  const th2 = j().tasks.find((x) => x.id === h) || {}
  ok(Array.isArray(th2.returns) && th2.returns.length === 1, 'H 再完成不清历史 returns（仍 1 条）', JSON.stringify(th2.returns))

  // T-20261211-156：回执挂卡（全文进 replies，note 只留一行摘要，不动 state）
  const hStateBefore = (j().tasks.find((x) => x.id === h) || {}).state
  run(['回执', '--id', h, '--by', '看板自检', '--note', '回执正文：这一段比较长，用来验证全文进 replies 而 note 只留摘要，不覆盖原来的进度 note。'], '挂回执 H')
  const th3 = j().tasks.find((x) => x.id === h) || {}
  ok(Array.isArray(th3.replies) && th3.replies.length === 1, 'I 回执挂上 1 条', JSON.stringify(th3.replies && th3.replies.length))
  ok(th3.replies && th3.replies[0].by === '看板自检' && String(th3.replies[0].text || '').length > 40, 'I replies 存了全文和署名', String((th3.replies && th3.replies[0] || {}).text || '').length)
  ok(/回执（看板自检）：/.test(String(th3.note || '')), 'I note 里有「回执（by）：」摘要行', String(th3.note || '').slice(-60))
  ok(/返工完/.test(String(th3.note || '')), 'I 原来的进度 note 没被覆盖', String(th3.note || '').slice(-120))
  ok(th3.state === hStateBefore, 'I 挂回执不改卡状态', th3.state)
  const bad = runFail(['回执', '--id', h, '--note', '   '], '空回执应被拒')
  ok(bad.status !== 0, 'I 空回执被拒', bad.status)

  // 触发链（T-20261211-157）：正常触发 / 幂等 / 限流 / 失败隔离 / 停滞只催不转态
  {
    const scenDir = path.join(tmp, '外壳', 'scenarios')
    fs.mkdirSync(scenDir, { recursive: true })
    for (const nm of ['自检上游', '自检下游']) {
      fs.writeFileSync(path.join(scenDir, nm + '.json'),
        JSON.stringify({ id: nm, name: nm, title: nm, panels: [{ id: nm + '-ai', title: 'AI·' + nm, ai: true }] }), 'utf8')
    }
    const TR = (arr) => ['--triggers-json', JSON.stringify(arr)]
    run(['建', '--to', '自检下游', '--from', '自检上游', '--title', '上游G：会触发下游', '--dod', '下游自己出现'].concat(TR([{ to: '自检上游', title: '下游G1', dod: '被自动派出来' }])), '建 G（带触发器）')
    const g = last().id
    ok(!!g && Array.isArray(last().triggers) && last().triggers.length === 1, 'G 建出来且挂了 1 个触发器（' + g + '）')
    run(['完成', '--id', g, '--note', NOTE_OK('触发链'), '--artifact', '工作区/自检/g.txt'], '完成 G')
    const gDown = j().tasks.filter((x) => x.corr === g + '#0')
    ok(gDown.length === 1, 'G 触发 1 张下游（' + gDown.length + '）')
    ok(gDown[0] && gDown[0].state === 'doing' && gDown[0].triggeredBy && gDown[0].triggeredBy.card === g, '下游卡直接 doing 且记了 triggeredBy（下游开工）')
    ok(((j().tasks.find((x) => x.id === g) || {}).triggersFired || []).length === 1, 'G 记了 triggersFired=[0]')
    run(['完成', '--id', g, '--note', NOTE_OK('重复完成'), '--force'], 'G 重复完成（幂等）')
    ok(j().tasks.filter((x) => x.corr === g + '#0').length === 1, '重复完成不再建第二张下游（幂等）')
    runFail(['建', '--to', '自检下游', '--from', '自检上游', '--title', '超限', '--dod', 'x'].concat(TR([1, 2, 3, 4].map((n) => ({ to: '自检上游', title: 'T' + n, dod: 'x' })))), '触发器超 3 个应被拒')
    run(['建', '--to', '自检下游', '--from', '自检上游', '--title', '上游H：一半会失败', '--dod', '不挡收口'].concat(TR([{ to: '自检上游', title: '下游H1', dod: 'ok' }, { to: '根本不存在的场景', title: '下游H2', dod: 'x' }])), '建 H（触发器一半坏）')
    const h2 = last().id
    run(['完成', '--id', h2, '--note', NOTE_OK('失败隔离'), '--artifact', '工作区/自检/h2.txt'], '完成 H（有坏触发器）')
    const hUp = j().tasks.find((x) => x.id === h2) || {}
    ok(hUp.state === 'done', 'H 上游仍然 done（失败隔离）', hUp.state)
    ok(j().tasks.filter((x) => x.corr === h2 + '#0').length === 1, 'H 好的那条照建（1 张）')
    ok(!!(hUp.triggersFailed && hUp.triggersFailed[1]), 'H 坏的那条记了 triggersFailed[1]', JSON.stringify(hUp.triggersFailed))
    const s1 = run(['停滞扫描', '--模拟静默', '50', '--json'], '停滞扫描（模拟 50 分钟）')
    ok(/"acts"/.test(String(s1.stdout || '')), '停滞扫描输出 JSON（含 acts）')
    ok(j().tasks.every((x) => x.state !== 'block' || x.id === a || x.id === c), '停滞扫描不自动转 block', 'block 只有原来那几张')
    ok(loadTriggerRules().length > 0, '触发规则.json 可读且有规则', String(loadTriggerRules().length))
    const bl = briefLines({ id: 'T-000000-001', from: '命令', to: '工作台', note: '结论一句话' }, 'done')
    ok(bl.length === 1 && bl.join('\n').length <= 60, '叫醒文案 1 行且 ≤60 字（' + bl.join('\n').length + ' 字）')
    const bl2 = briefLines({ id: 'T-000000-001', from: '命令', to: '工作台', title: '【短】', note: '' }, 'done')
    ok(!/【【/.test(bl2[0]) && !/】【/.test(bl2[0]) && !/】】/.test(bl2[0]), '标题以【开头时不套双层括号', bl2[0])
    const bl3 = briefLines({ id: 'T-000000-001', from: '命令', to: '工作台', by: '工作台', title: '退回用例', returns: [{ note: '第二段断言少了一句证据' }] }, 'reject', { by: '工作台' })
    ok(bl3.length === 2 && /^退回：/.test(bl3[1]) && bl3[1].length <= 42, '退回 2 行、第 2 行「退回：原因 ≤40」', bl3.join(' / '))
    const bp = briefPush({ id: 'T-000000-001', from: '命令', to: '工作台', title: '【派单】把今日战报横条加到决策台顶部', dod: 'DoD：数据取自 看板 战报 --json', note: '备注' }); const bpl = bp.split(/\r?\n/)
    ok(bpl.length === 2 && bp.length <= 60, '派单叫醒 2 行且 ≤60 字（' + bp.length + ' 字）', bp.replace(/\r?\n/g, ' / '))
    ok(bpl[0].includes('T-000000-001') && /^命令→工作台 · /.test(bpl[1]), '派单第 1 行卡号、第 2 行来自→去向', bpl[0])
    ok(!/DoD：|开工先|干完：/.test(bp), '派单不再塞 DoD / 开工 / 干完 长行')
    // T-20261216-273：叫醒时间戳 + 多面板定向（不再默认全员）
    const wt = withWakeTs('abc')
    ok(/^abc \(\d{2}:\d{2}:\d{2}\)$/.test(wt) && withWakeTs(wt) === wt, '叫醒正文追加 (HH:mm:ss) 且不重复', wt)
    ok(withWakeTs(bl.join('\n')).length <= 60 && withWakeTs(bp).length <= 60, '完成/派单叫醒含时间戳仍 ≤60 字', withWakeTs(bp).length + ' / ' + withWakeTs(bl.join('\n')).length)
    const qDir = path.join(shared, '_叫醒队列')
    const clearQ = () => { try { for (const f of fs.readdirSync(qDir)) fs.unlinkSync(path.join(qDir, f)) } catch (e) { console.error("[降级] 工具/看板.mjs:1210：" + ((e && e.message) || e)) } }
    fs.mkdirSync(path.join(tmp, '外壳', 'scenarios'), { recursive: true })
    fs.writeFileSync(path.join(tmp, '外壳', 'scenarios', '自检多面板.json'), JSON.stringify({ id: '自检多面板', name: '自检多面板', panels: [{ id: 'p内核', title: '内核', type: 'harness' }, { id: 'p外核', title: '外核', type: 'harness' }] }), 'utf8')
    run(['建', '--to', '自检多面板', '--from', '看板自检', '--title', '面板定向用例', '--dod', '只叫内核', '--panel', '内核', '--no-叫醒'], '建面板定向卡')
    const pd = last()
    run(['完成', '--id', pd.id, '--note', NOTE_OK('面板定向'), '--no-叫醒'], '完成面板定向卡')
    clearQ()
    run(['验收', '--id', pd.id, '--by', '看板自检'], '验收面板定向卡')
    const q1 = fs.existsSync(qDir) ? fs.readdirSync(qDir).filter((f) => f.startsWith('自检多面板')) : []
    const r1 = q1.length === 1 ? JSON.parse(fs.readFileSync(path.join(qDir, q1[0]), 'utf8')) : {}
    ok(q1.length === 1 && r1.panel === 'p内核' && /\(\d{2}:\d{2}:\d{2}\)$/.test(r1.text || ''), '验收叫醒只发给 toPanel 且带 (HH:mm:ss)', q1.length + ' 个 / ' + (r1.panel || '') + ' / ' + (r1.text || ''))
    run(['建', '--to', '自检多面板', '--from', '看板自检', '--title', '旧卡缺 toPanel', '--dod', '不默认全员', '--no-叫醒'], '建缺 toPanel 旧卡')
    const oldCard = last()
    run(['完成', '--id', oldCard.id, '--note', NOTE_OK('旧卡缺面板'), '--no-叫醒'], '完成缺 toPanel 卡')
    clearQ()
    run(['验收', '--id', oldCard.id, '--by', '看板自检'], '验收缺 toPanel 卡')
    const q2 = fs.existsSync(qDir) ? fs.readdirSync(qDir).filter((f) => f.startsWith('自检多面板')) : []
    const r2 = q2.length === 1 ? JSON.parse(fs.readFileSync(path.join(qDir, q2[0]), 'utf8')) : {}
    ok(q2.length === 1 && r2.panel === 'p内核', '旧卡缺 toPanel 多面板只叫第一个（不全员）', q2.length + ' 个 / ' + (r2.panel || ''))
  }
  // 战报（T-20261211-166）：空库全 0 / 有数据计数与排名
  {
    const e0 = battleReport({ tasks: [] }, "2026-01-01")
    ok(e0.created === 0 && e0.done === 0 && e0.cancel === 0 && e0.rank.length === 0 && e0.rework.length === 0 && e0.fired === 0, "战报·空库全 0")
    const d0 = "2026-01-01T"
    const e1 = battleReport({ tasks: [
      { id: "X1", state: "done", to: "命令", created: d0 + "09:00:00+08:00", updated: d0 + "10:00:00+08:00" },
      { id: "X2", state: "cancel", to: "命令", created: d0 + "09:00:00+08:00", updated: d0 + "11:00:00+08:00" },
      { id: "X3", state: "doing", to: "工作台", created: d0 + "09:00:00+08:00", returns: [{ at: d0 + "12:00:00+08:00", by: "x", note: "返工" }] },
    ] }, "2026-01-01")
    ok(e1.created === 3 && e1.done === 1 && e1.cancel === 1 && e1.live.doing === 1 && e1.rank[0].scene === "命令" && e1.rank[0].done === 1 && e1.rework.length === 1, "战报·有数据计数/排名/返工对", JSON.stringify(e1))
  }

  // 接卡先查重（宿主 2026-12-11 17:27 新规矩）
  {
    const t2 = run(['建', '--to', '自检目标', '--from', '看板自检', '--title', '卡A：走完主流程', '--dod', '同题第二张', '--state', 'todo'], '建卡 A2（同题）')
    ok(/疑似重复/.test(t2.stdout || ''), '同题建卡会提示「疑似重复」（' + (t2.stdout || '').split('\n').filter((x) => x.includes('疑似重复')).join('') + '）')
    const r1 = runFail(['认领', '--id', a], '认领已完成卡该被拒')
    ok(/这张卡已有成果/.test(r1.stderr || ''), '认领已完成卡会摆出 evidence（commit/产出/完成时间）')
  }

  // —— T-20261219-280 P1/P2/P3 回归：并发认领只成一个 / doing 重复认领被拒 / 本人重认领放行 / stage-report 核算 / 验收 --evidence ——
  {
    const runClaim = (id, who) => new Promise((resolve) => {
      const c = spawn(process.execPath, [self, '认领', '--id', id, '--by', who], { env: env2 })
      let so = '', se = ''
      c.stdout.on('data', (d) => { so += d })
      c.stderr.on('data', (d) => { se += d })
      c.on('close', (code) => resolve({ code, so, se }))
    })
    // P2① 两进程并发认领同一张 todo 卡：恰好一个成功，另一个收「已被X认领」
    run(['建', '--to', '并发目标', '--from', '看板自检', '--title', '卡P：并发认领只能成一个', '--dod', '两进程同抢只许一个成功', '--state', 'todo'], '建卡 P（并发用）')
    const pid = last().id
    const [pr1, pr2] = await Promise.all([runClaim(pid, '自检甲'), runClaim(pid, '自检乙')])
    const wins = [pr1, pr2].filter((x) => x.code === 0).length
    ok(wins === 1, '并发认领恰好一个成功（实际 ' + wins + '）')
    const loser = [pr1, pr2].find((x) => x.code !== 0)
    const lmsg = (((loser && (loser.se || loser.so)) || '').trim().split('\n')[0] || '').slice(0, 60)
    ok(!!loser && /已被/.test((loser.se || '') + (loser.so || '')), '另一个收「已被X认领」（' + lmsg + '）')
    ok(st(pid) === 'doing', '并发后 P 卡 = doing')
    // P2② doing 卡重复认领被拒（换个人也一样）
    const rp = runFail(['认领', '--id', pid, '--by', '自检丙'], 'doing 卡重复认领该被拒')
    ok(/已被/.test(rp.stderr || ''), 'doing 重复认领回「已被X认领」（' + ((rp.stderr || '').trim().split('\n')[0] || '').slice(0, 60) + ')')
    // P2③ 持有人重认领退回卡（todo + by=持有人）放行 —— T-275 收口模式
    run(['建', '--to', '重认领目标', '--from', '看板自检', '--title', '卡Q：退回后本人重认领', '--dod', 'todo+本人可再认领', '--state', 'todo'], '建卡 Q')
    const qid = last().id
    {
      const raw2 = j()
      const tq = raw2.tasks.find((x) => x.id === qid)
      tq.state = 'todo'; tq.by = '自检丁'; tq.claimed_at = ''; tq.updated = tq.created
      fs.writeFileSync(jf, JSON.stringify(raw2, null, 1) + '\n', 'utf8')
    }
    run(['认领', '--id', qid, '--by', '自检丁'], '本人重认领退回卡')
    ok(st(qid) === 'doing', 'todo+本人重认领放行（退回卡收口模式）')
    const rq = runFail(['认领', '--id', qid, '--by', '自检戊'], '他人抢 doing 卡该被拒')
    ok(/已被/.test(rq.stderr || ''), '他人抢 doing 卡被拒')
    // P1 stage-report 核算：4 张已知时间戳的卡，手算分段时长与输出逐项一致
    {
      const raw3 = j()
      const mk = (sfx, title, created, claimed, closed, verified) => {
        raw3.tasks.push({ id: 'T-STAGE-' + sfx, state: 'done', from: '看板自检', to: '核算目标', title, created, claimed_at: claimed, closed_at: closed, updated: closed, verified_at: verified || '', dod: '核算样例', note: '自测：核算样例卡', artifacts: [] })
      }
      mk('R1', '核算R1：三段全', '2026-12-01T08:00:00+08:00', '2026-12-01T08:30:00+08:00', '2026-12-01T10:30:00+08:00', '2026-12-01T11:00:00+08:00')
      mk('R2', '核算R2：三段全', '2026-12-01T09:00:00+08:00', '2026-12-01T09:10:00+08:00', '2026-12-01T10:10:00+08:00', '2026-12-01T10:25:00+08:00')
      mk('R3', '核算R3：认领即派单+验收缺', '2026-12-01T09:00:00+08:00', '2026-12-01T09:00:00+08:00', '2026-12-01T09:45:00+08:00', '')
      mk('R4', '核算R4：未认领完成（派单执行缺）', '2026-12-01T09:00:00+08:00', '', '2026-12-01T09:20:00+08:00', '2026-12-01T09:30:00+08:00')
      fs.writeFileSync(jf, JSON.stringify(raw3, null, 1) + '\n', 'utf8')
      const rs = run(['stage-report', '--json'], 'stage-report --json')
      let sr = null
      try { sr = JSON.parse(rs.stdout) } catch (e) { console.log('  ✗ stage-report 输出不是 JSON：' + (((rs.stdout || '') + (rs.stderr || '')) || '').slice(0, 200)); fail++ }
      if (sr) {
        const row = (id) => (sr.cards || []).find((x) => x.id === id) || {}
        const cr1 = row('T-STAGE-R1'), cr2 = row('T-STAGE-R2'), cr3 = row('T-STAGE-R3'), cr4 = row('T-STAGE-R4')
        ok(cr1.s1 === 30 && cr1.s2 === 120 && cr1.s3 === 30, 'R1 三段=30/120/30（手算一致）')
        ok(cr2.s1 === 10 && cr2.s2 === 60 && cr2.s3 === 15, 'R2 三段=10/60/15（手算一致）')
        ok(cr3.s1 === 0 && cr3.s2 === 45 && cr3.s3 === null, 'R3 派单=0（认领即派单）/执行=45/验收=缺')
        ok(cr4.s1 === null && cr4.s2 === null && cr4.s3 === 10, 'R4 派单/执行=缺，验收=10')
        ok(!!(sr.segments && sr.segments.dispatch && sr.segments.execute && sr.segments.accept), 'JSON 有三段统计（n/缺/p50/p90）')
        ok((sr.slowest || [])[0] && sr.slowest[0].id === 'T-STAGE-R1', '最慢卡第一=R1（总 180 分）')
      }
    }
    // P3 验收 --evidence：机验证据落 note
    run(['建', '--to', '证据目标', '--from', '看板自检', '--title', '卡S：验收带证据', '--dod', 'node 工具\\看板.mjs 自检 → exit=0', '--state', 'todo'], '建卡 S')
    const sid = last().id
    run(['认领', '--id', sid, '--by', '自检己'], '认领 S')
    run(['完成', '--id', sid, '--by', '自检己', '--note', '自测：跑 node 工具\\看板.mjs 自检\n  ✓ 全通（自检替身）\n改动：无\n未做：无'], '完成 S')
    run(['验收', '--id', sid, '--by', '自我复盘', '--evidence', 'node 工具\\看板.mjs 自检 → exit=0'], '验收 S 带 --evidence')
    const cs = j().tasks.find((x) => x.id === sid) || {}
    ok(/验收证据：/.test(String(cs.note || '')) && /exit=0/.test(String(cs.note || '')), '验收证据落进 note（' + String(cs.note || '').split('\n')[0].slice(0, 70) + ')')
  }

  // 渲染 & 归档
  run(['渲染'], '重渲染')
  ok(fs.existsSync(mf) && fs.readFileSync(mf, 'utf8').includes('看板自检'), '渲染后 md 里有这批卡')
  // 2026-12-10（T-097）：归档现在只收「超 24h」的 cancel、和「超 24h 且已验收」的 done。
  // 自检把待归档卡的时钟倒拨 25h 并补验收戳，验的是真实语义，而不是「全都立刻扫走」。
  {
    const raw = j()
    const t25 = new Date(Date.now() - 25 * 3600e3).toISOString()
    raw.tasks.forEach((t) => {
      if (t.state === 'done' || t.state === 'cancel') t.updated = t25
      if (t.state === 'done') { t.verified_at = t25; t.verified_by = '看板自检' }
    })
    fs.writeFileSync(jf, JSON.stringify(raw, null, 1) + '\n', 'utf8')
  }
  run(['归档'], '归档 done/cancel')
  const arcFiles = fs.existsSync(af) ? fs.readdirSync(af) : []
  ok(arcFiles.length > 0, '归档写了文件（' + arcFiles.join(',') + '）')
  const after = j().tasks.filter((t) => t.state === 'done' || t.state === 'cancel').length
  ok(after === 0, '归档后 JSON 里没有 done/cancel（剩 ' + after + '）')

  fs.rmSync(tmp, { recursive: true, force: true })
  
console.log(fail ? '✗ 自检失败 ' + fail + ' 项' : '✓ 看板自检全通（建/认领/等待/阻塞/完成/取消/渲染/归档）')
  process.exit(fail ? 1 : 0)
}

// ---------- T-20261219-280 P1：stage-report 分段时间账（派单/执行/验收三段 p50/p90＋瓶颈段＋最慢3卡） ----------
// 纯只读（READONLY_CMDS 已含 stage-report，不拿锁）：读 看板.json 算分段时长。
// 口径：派单段 = created → 接单（accepted_at 优先；无 accepted 用 claimed_at；claimed 等于 created 记 0）；
//       执行段 = claimed_at → done 时刻（closed_at 优先，否则 updated），只算 done 卡；
//       验收段 = done 时刻 → verified_at，只算 done 且已验收的卡。
// 缺时间戳标「缺」（null），不猜、不计入分位；doing 卡的执行段在办、不计分位。
if (cmd === 'stage-report') {
  const sdb = load()
  const segMin = (a, b) => {
    const da = parseTs(a), dbb = parseTs(b)
    if (!da || !dbb) return null
    const m = Math.round((dbb.getTime() - da.getTime()) / 60000)
    return m < 0 ? null : m
  }
  const rows = (sdb.tasks || []).filter((x) => x && x.state !== 'cancel').map((x) => {
    let s1 = null
    if (x.accepted_at) s1 = segMin(x.created, x.accepted_at)
    else if (x.claimed_at) s1 = segMin(x.created, x.claimed_at)
    const closed = x.state === 'done' ? (parseTs(x.closed_at) ? x.closed_at : x.updated) : ''
    const s2 = x.state === 'done' ? segMin(x.claimed_at, closed) : null
    const s3 = x.state === 'done' ? segMin(closed, x.verified_at) : null
    return { id: x.id, title: x.title, state: x.state, s1, s2, s3 }
  })
  const doneRows = rows.filter((r) => r.state === 'done')
  const inProgress = rows.filter((r) => r.state === 'doing').length
  const stat = (key, pool) => {
    const vals = pool.map((r) => r[key]).filter((v) => v != null).sort((a, b) => a - b)
    const miss = pool.length - vals.length
    let p50 = null
    if (vals.length) p50 = vals.length % 2 ? vals[(vals.length - 1) / 2] : Math.round(((vals[vals.length / 2 - 1] + vals[vals.length / 2]) / 2) * 10) / 10
    const p90 = vals.length ? vals[Math.max(0, Math.ceil(0.9 * vals.length) - 1)] : null
    return { n: vals.length, miss, p50, p90 }
  }
  const segments = {
    dispatch: stat('s1', rows),
    execute: stat('s2', doneRows),
    accept: stat('s3', doneRows),
  }
  // 瓶颈段：有数据（n>0）的三段里 p50 最大者；都没有就「数据不足」
  const label = { dispatch: '派单段', execute: '执行段', accept: '验收段' }
  let bottleneck = '数据不足'
  let bnP50 = -1
  for (const k of Object.keys(segments)) {
    const s = segments[k]
    if (s.n > 0 && s.p50 != null && s.p50 > bnP50) { bottleneck = label[k]; bnP50 = s.p50 }
  }
  // 最慢 3 卡：done 卡按三段合计排序（缺按 0 计，仅用于排序）
  const slowest = doneRows
    .map((r) => Object.assign({}, r, { total: (r.s1 || 0) + (r.s2 || 0) + (r.s3 || 0) }))
    .sort((a, b) => b.total - a.total)
    .slice(0, 3)
  if (has('json')) {
    console.log(JSON.stringify({ generatedAt: ts(), method: 'stage-report v1（T-20261219-280 P1）：派单=created→接单；执行=认领→done；验收=done→verified；单位分钟，缺=null', total: rows.length, done: doneRows.length, inProgress, segments, bottleneck, slowest, cards: rows }, null, 1))
    process.exit(0)
  }
  const fmt = (v) => (v == null ? '缺' : v + ' 分')
  console.log('分段时间账（T-280 P1 · 非取消 ' + rows.length + ' 张 · done ' + doneRows.length + ' 张 · doing 在办 ' + inProgress + ' 张执行段进行中不计分位）')
  for (const k of Object.keys(segments)) {
    const s = segments[k]
    console.log('  ' + label[k] + '　n=' + s.n + '　缺' + s.miss + '　p50=' + fmt(s.p50) + '　p90=' + fmt(s.p90))
  }
  console.log('  瓶颈段：' + bottleneck)
  if (slowest.length) {
    console.log('  最慢 3 卡（done 三段合计）：')
    slowest.forEach((r, i) => console.log('    ' + (i + 1) + '. ' + r.id + ' ' + one(r.title, 40) + '（共 ' + r.total + ' 分：派单 ' + fmt(r.s1) + ' + 执行 ' + fmt(r.s2) + ' + 验收 ' + fmt(r.s3) + '）'))
  } else {
    console.log('  最慢 3 卡：暂无 done 卡')
  }
  process.exit(0)
}

// T-20261211-166 战报：今日 建/完成/取消/排名/在办/触发/返工，一屏看完；纯只读，不碰触发/叫醒/广播。
// function 声明会提升：自检（1032 行起）在模块后段求值前就会调用 battleReport，const 会 TDZ
function localDayOf(s) {
  const d = new Date(s); if (isNaN(d.getTime())) return String(s || "").slice(0, 10)
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0")
}
function todayStr() { return localDayOf(new Date()) }
function battleReport(db, day) {
  const d = day || todayStr()
  const all = db.tasks || []
  const on = (s) => String(s || "").slice(0, 10) === d
  const doneToday = all.filter((x) => x.state === "done" && on(x.updated))
  const by = {}
  doneToday.forEach((x) => { const k = x.to || "(未填)"; by[k] = (by[k] || 0) + 1 })
  const rank = Object.keys(by).map((k) => ({ scene: k, done: by[k] })).sort((a, b) => b.done - a.done || a.scene.localeCompare(b.scene))
  let fired = 0, failed = 0
  try {
    const txt = fs.existsSync(TRIG_LOG) ? fs.readFileSync(TRIG_LOG, "utf8") : ""
    for (const ln of txt.split(/\r?\n/)) {
      if (!ln.trim()) continue
      let r; try { r = JSON.parse(ln) } catch (e) { continue }
      if (localDayOf(r.at) !== d) continue
      if (r.event === "fired") fired++
      else if (r.event === "failed" || r.event === "fatal") failed++
    }
  } catch (e) { console.error("[降级] 工具/看板.mjs:1302：" + ((e && e.message) || e)) }
  const cnt = (st) => all.filter((x) => x.state === st).length
  return {
    day: d,
    created: all.filter((x) => on(x.created)).length,
    done: doneToday.length,
    cancel: all.filter((x) => x.state === "cancel" && on(x.updated)).length,
    rank,
    live: { doing: cnt("doing"), wait: cnt("wait"), block: cnt("block") },
    fired, failed,
    rework: all.filter((x) => (x.returns || []).some((r) => on(r.at))).map((x) => x.id),
  }
}
function battleText(r) {
  const rank = r.rank.length ? r.rank.map((x) => x.scene + " " + x.done).join(" · ") : "无"
  return [
    "战报 " + r.day,
    "建 " + r.created + " · 完成 " + r.done + " · 取消 " + r.cancel,
    "完成排名：" + rank,
    "在办：doing " + r.live.doing + " · wait " + r.live.wait + " · block " + r.live.block,
    "今日触发 " + r.fired + " 次" + (r.failed ? "（失败 " + r.failed + "）" : ""),
    "返工 " + r.rework.length + " 张" + (r.rework.length ? "：" + r.rework.join("、") : ""),
  ].join("\n")
}

// ---------- 各命令 ----------
const db = load()
let out = ''

// 接卡先查重（宿主 2026-12-11 17:27 新规矩：先 git log 看同号提交、再看卡上 note/commit/artifacts，
//   已有成果先问「验收还是重做」）。这里只**提示**不拦截——拦截会把正常的「同题第二张卡」也挡掉。
const normTitle = (x) => String(x || '').replace(/[【】\[\]（）()·:：\-—_、，,。\s]/g, '').slice(0, 80)
function dupCards(db, title, selfId) {
  const n = normTitle(title)
  if (n.length < 6) return []
  const cut = Date.now() - 30 * 864e5
  return db.tasks.filter((x) => x.id !== selfId && normTitle(x.title) === n && Date.parse(x.created || x.updated || 0) > cut)
}
function dupLine(list) {
  if (!list.length) return ''
  const x = list[list.length - 1]
  return '! 疑似重复：' + list.map((y) => y.id + '/' + y.state).join('、') + ' 已有同题卡' +
    (x.commit ? '（' + x.id + ' commit ' + String(x.commit).slice(0, 7) + '）' : '') +
    ' —— 先 `看 --id ' + x.id + '`：已有成果就验收，别重复实现'
}
function evidenceOf(t) {
  const bits = []
  if (t.commit) bits.push('commit ' + String(t.commit).slice(0, 7))
  const arts = [].concat(t.artifacts || [])
  if (arts.length) bits.push(arts.length + ' 个产出（' + arts.slice(0, 3).join('、') + '）')
  if (t.state === 'done') bits.push('已完成 ' + String(t.updated || '').slice(5, 16))
  if (/自测[:：]/.test(String(t.note || ''))) bits.push('结论里有自测证据')
  return bits.join(' · ')
}
if (cmd === '建') {
  const toRaw = arg('to'); const title = arg('title')
  if (!toRaw || !title) { console.error('✗ 建卡要 --to 和 --title'); process.exit(1) }
  // 2026-12-10：场景按 id 认人（改名/旧名/面板名都认），多面板场景必须指明给哪个面板
  const sc = resolveScene(toRaw)
  const to = sc ? sc.name : toRaw
  let pn = arg('panel')
  const aiP = sc ? sc.panels.filter((x) => x.ai) : []
  if (aiP.length > 1) {
    const p = resolvePanel({ panels: aiP }, pn)
    // 2026-12-10 17:34 宿主：一个场景只叫到内核，外核收不到 ⇒ 不指明就默认「全员」（两个面板都叫，谁先认领归谁）
    if (!p) pn = '全员'
    const p2 = resolvePanel({ panels: aiP }, pn)
    pn = p2 && p2.all ? '' : (p2 ? p2.id : '')
  }
  // 2026-12-10：只有**多个 AI 面板**的场景才记面板归属；单面板场景记了会显示成「自我复盘 · 自我复盘」
  const pObj = aiP.length > 1 ? resolvePanel({ panels: aiP }, pn) : null
  const dod = arg('dod')
  const ack = arg('ack', '需要')
  if (!dod && !has('无dod')) {
    console.error('✗ DoD 必填（验收标准），缺了接单方可以拒接。确实没法定 DoD 就加 --无dod'); process.exit(1)
  }
  // 2026-12-10 宿主「派单都已在进行了还显示待办」⇒ 派给**别人**的卡建出来就是 doing（待接单），
  //   收件人「认领」= 接单（改真人署名，派单时刻不重置，跑时从派单算起）；自己给自己的仍是 todo。
  // 安全边界阶段1：from 作者以会话为准；--from 显式给出时若与会话不符则标 untrusted-sender
  const fromArg = arg('from', '')
  const fromRaw = fromArg || SESSION.name || '命令'
  const fromName = sceneNameOf(fromRaw)
  const fromChk = fromArg ? verifyName(fromArg) : (SESSION.name ? { verified: true, how: SESSION.how, untrusted: false } : { verified: false, how: '无会话身份（默认命令）', untrusted: false })
  if (fromChk.untrusted) console.error('! 发件人未验证（untrusted-sender）：--from ' + fromArg + ' 与当前会话（' + SESSION.name + '）不符，建卡已标记')
  const stateArg = arg('state')
  // 2026-12-10 21:37（宿主「你派单要叫醒啊」）：同场景跨面板（内核→外核）也算派单，否则不叫醒、卡落 todo
const dispatched = !stateArg && !!to && (to !== fromName || !!(pObj && pObj.id))
  const state0 = stateArg || (dispatched ? 'doing' : 'todo')
  // 2026-12-10 T-20261210-095：建卡即守 WIP（场景 doing ≥2 拒建；确需并行加 --强建）
  if (state0 === 'doing' && !has('强建')) {
    const busy = db.tasks.filter((x) => x.to === to && x.state === 'doing').length
    if (busy >= 2) { console.error(`✗ 「${to}」doing 已 ${busy} 张（WIP 上限 2/场景），先收口再派；确需并行加 --强建`); process.exit(1) }
  }
  const task = buildTask(db, {
    from: fromName, to: to, panelObj: pObj, state: state0, dispatched: !!dispatched,
    title: title, dod: dod, due: arg('due', ''), ack: ack, note: arg('note', ''),
    wake_id: arg('wake-id', ''),
    waitingOn: arg('等') ? sceneNameOf(arg('等')) : '',
  })
  task.sender_verified = fromChk.verified
  task.sender_how = fromChk.how
  if (fromChk.untrusted) task.untrusted_sender = true
  // T-281 P5/P7：--budget 预计分钟（P5 预算停）/ --proj 项目名（P7 挂链），都是可选字段，老卡不用补
  const projWarns = []
  if (has('budget')) {
    const bRaw = arg('budget', '')
    const b = Number(bRaw)
    if (!Number.isInteger(b) || b <= 0) { console.error('✗ --budget 必须是正整数（分钟），当前：' + (bRaw || '（空）')); process.exit(1) }
    task.budget = b
  }
  if (arg('proj')) {
    task.proj = String(arg('proj'))
    if (!projRegistered(task.proj)) projWarns.push(`! proj「${task.proj}」不在登记表（node 工具\\项目清单.mjs 登记 --项目 ${task.proj} --目录 <dir> --场景 <名>）；没拦建卡`)
  }
  // 触发链（T-20261211-157）：--triggers-json '[{...}]' 显式挂下游；>3 个或指向自己/本场景直接拒建
  // 简写（方案 v1 用例）：--triggers "自检目标|下游B|做完B|done,场景2|标题2|dod2|done"
  if (has('triggers') && !has('triggers-json')) {
    const seg = String(arg('triggers')).split(',').filter((x) => x.trim()).map((x) => {
      const p = x.split('|').map((y) => y.trim())
      return { to: p[0] || '', title: p[1] || '', dod: p[2] || '', on: p[3] || 'done' }
    })
    argv.push('--triggers-json', JSON.stringify(seg))
  }  if (has('triggers-json')) {
    let list
    try { list = JSON.parse(arg('triggers-json', '[]')) } catch (e) { console.error('✗ --triggers-json 不是合法 JSON'); process.exit(1) }
    if (!Array.isArray(list)) list = []
    if (list.length > MAX_TRIGGERS) { console.error(`✗ 一张卡最多挂 ${MAX_TRIGGERS} 个触发器（现在 ${list.length}），多的拆成链`); process.exit(1) }
    for (let i = 0; i < list.length; i++) {
      const sp = list[i] || {}
      if (!sp.to || !sp.title) { console.error(`✗ 第 ${i + 1} 个触发器缺 to/title`); process.exit(1) }
      // 同场景回派是合法用法（工作台做完一项再派一项），环由「幂等 + ≤3 + 健康查链深>6」兜，不在这里拦
    }
    task.triggers = list
  }
  // T-20261210-095：WIP 收口——该场景进行中（含派单待接）已 2 张就不许再派，--force 越过
  if (!argv.includes('--force')) {
    const busy = db.tasks.filter((x) => x.to === task.to && x.state === 'doing').length
    if (busy >= 2) {
      console.error(`✗ 「${task.to}」doing 已 ${busy} 张（WIP 上限 2），先收口再派；确实要派加 --force`)
      process.exit(2)
    }
  }
  db.tasks.push(task); save(db)
  fire('card.created', task.id, { actor: task.from, correlation_id: task.wake_id || '', payload: { state: task.state, title: one(title, 40), from: task.from, to: task.to, wake_id: task.wake_id || '', card_id: task.id } })
  // goal 先绑、再叫醒：对方一开工就有推进器（--goal [轮数]，默认 32 轮上限）
  const rounds = goalRounds()
  let goalMsg = ''
  if (rounds) { goalMsg = await goalBind(task, rounds); save(db) }
  if (dispatched && !argv.includes('--no-叫醒')) wakePush(task)
  out = `✓ 建卡 ${task.id}：${task.from}→${task.to}${task.toPanelName ? ' · ' + task.toPanelName : ''}「${one(title, 30)}」` + (goalMsg ? ' · ' + goalMsg : '')
  { const h = scopeHint(task.to, title + ' ' + String(dod || '')); if (h) out += '\n! ' + h }
  { const dl = dupLine(dupCards(db, title, task.id)); if (dl) out += '\n' + dl }
  if (fromChk.untrusted) out += '\n! 发件人未验证（untrusted-sender）：--from ' + fromArg + ' 与当前会话（' + SESSION.name + '）不符'
  for (const w of projWarns) out += '\n' + w
} else if (cmd === '认领') {
  // T-20261219-280 P2：认领乐观锁——锁内对磁盘现值复读再判（读-判-写原子）：
  // todo 且无人认领（或认领人=本人/同场景）才可认领；已派单 doing+autoClaim 可接单；
  // doing 且已有认领人一律拒绝「已被 X 于 Y 认领」；done/cancel 保持旧「已有成果」引导。
  const fdb = load()
  const t = find(fdb, arg('id'))
  const upgrade = t.state === 'doing' && t.autoClaim
  const holder = String(t.by || '').trim()
  const me = claimWho(t)
  const sameHolder = !!holder && (me === holder || sameScene(me, holder))
  const todoFree = t.state === 'todo' && (!holder || sameHolder)
  if (!todoFree && !upgrade) {
    const ev = evidenceOf(t)
    if (holder && t.state !== 'done' && t.state !== 'cancel') {
      const when = String(t.claimed_at || t.accepted_at || t.updated || '').replace('T', ' ').slice(0, 16)
      console.error('✗ ' + t.id + ' 已被 ' + holder + ' 于 ' + (when || '未知时刻') + ' 认领（当前 ' + t.state + '），这次认领不生效' +
        (ev ? '\n  这张卡已有成果：' + ev : ''))
    } else {
      console.error('✗ 只有 todo（或已派单待接）能认领，现在是 ' + t.state + (ev ? '\n  这张卡已有成果：' + ev : '') +
        '\n  先确认是「验收」还是「重做」：验收 → 直接 `看 --id ' + t.id + '` 收口；重做 → 先 `取消 --id ' + t.id + '` 再建新卡')
    }
    process.exit(1)
  }
  // 先查 WIP 再改状态（原来先改了状态、报错时靠 exit 兜，等于「报错但内存已脏」）
  const why0 = guardWip(fdb, Object.assign({}, t, { state: 'doing' }))
  if (why0) { console.error('✗ ' + why0); process.exit(1) }
  if (upgrade) {
    t.by = claimWho(t); t.autoClaim = false; t.accepted_at = ts(); t.updated = ts()
    if (arg('note')) t.note = arg('note')
    const gm = await goalRearm(t)
    save(fdb); fire('card.accepted', t.id, { actor: t.by || whoami(), correlation_id: t.wake_id || '', payload: { by: t.by || '', auto: false, card_id: t.id, wake_id: t.wake_id || '' } })
    out = `✓ 已接单 ${t.id}（${t.by} 接下，派单 ${hhmm(t.claimed_at)}，已过 ${span(mins(t.claimed_at))}）` + (gm ? ' · ' + gm : '')
  } else {
    t.state = 'doing'; t.claimed_at = ts(); t.updated = ts(); t.by = claimWho(t)
    if (arg('note')) t.note = arg('note')
    const gm = await goalRearm(t)
    save(fdb); out = `✓ 已认领 ${t.id} → doing（${t.by} 从此卡起跑，${ts().slice(11)}）` + (gm ? ' · ' + gm : '')
  }
} else if (cmd === '进度') {
  const t = find(db, arg('id'))
  if (t.state !== 'doing') { console.error('✗ 只有 doing 的卡能报进度，现在是 ' + t.state); process.exit(1) }
  // 2026-12-10 宿主：「它接了还是没接」——只报进展不认领会把卡永远挂成「待接单」⇒ 报进展即接单
  var autoAccepted = false
  if (t.autoClaim) { t.autoClaim = false; t.by = claimWho(t); t.accepted_at = ts(); autoAccepted = true }
  const note = arg('note')
  if (!note) { console.error('✗ 进度要 --note（做到哪一步 / 卡在哪）'); process.exit(1) }
  t.note = note; t.updated = ts()
  t.progress = (t.progress || 0) + 1
  const gm = await goalRearm(t)
  save(db); out = `✓ ${t.id} 进展已记（第 ${t.progress} 次回报，已跑 ${span(mins(t.claimed_at))}）` + (autoAccepted ? `（顺带接单：${t.by}）` : '') + (gm ? ' · ' + gm : '')
} else if (cmd === '改期') {
  const t = find(db, arg('id'))
  const due = arg('due')
  if (!due) { console.error('✗ 改期要 --due "2026-12-12 18:00" 或 --due 18:00'); process.exit(1) }
  if (!parseDue(due)) { console.error('✗ 看不懂 --due：' + due); process.exit(1) }
  t.due = due; t.updated = ts(); t.dueNudge = { count: 0, last: '', blocked: false }
  save(db); out = `✓ ${t.id} 截止改为 ${due}（催办计数清零）`
} else if (cmd === '完成') {
  const t = find(db, arg('id'))
  // 回执纪律 v1：先过「自测：」门槛（不过就退出，卡原样不动）
  const gate = selfTestGate(arg('note') || t.note, has('force'))   // has() 自己会补 --，别写成 '--force'
  if (!gate.ok) { console.error(SELF_TEST_TPL); process.exit(2) }
  // T-213: --自检 <文件> 可选参数：文件不存在或大小为0直接拒收
  const selfCheckFile = arg('自检')
  if (selfCheckFile) {
    const absSelf = path.resolve(selfCheckFile)
    if (!fs.existsSync(absSelf)) { console.error('✗ --自检 文件不存在：' + selfCheckFile); process.exit(1) }
    const stSelf = fs.statSync(absSelf)
    if (stSelf.size === 0) { console.error('✗ --自检 文件大小为 0：' + selfCheckFile); process.exit(1) }
  }
  const wasDoing = t.state === 'doing'
  const autoAccepted = !!t.autoClaim
  if (t.autoClaim) { t.autoClaim = false; t.by = t.by || claimWho(t); t.accepted_at = t.accepted_at || ts() }
  if (!wasDoing) {
    // 直接从 todo 完结：允许（有些卡一句话就干完），但要记账，月底能看出「进行中」被绕过了多少
    t.skippedClaim = true
    console.error('⚠ 这张卡没走「认领」就直接完成，已记 skippedClaim（想规范就 todo→认领→完成）')
  } else {
    t.spent = mins(t.claimed_at)
  }
  t.state = 'done'; t.updated = ts()
  // 收口留痕（宿主 2026-12-11「完成必须跑 看板 完成」）：只有走这个命令才会打这枚章，
  // 直接改 json 收的卡没有它 —— 健康检查按时间窗抓「疑似绕过」。
  t.closed_by = '看板.mjs 完成'
  t.closed_at = t.updated
  t.note = gate.note
  const freshArts = args('artifact')
  freshArts.forEach((a) => { t.artifacts = t.artifacts || []; t.artifacts.push(a) })
  if (!t.artifacts.length && !t.note) { console.error('✗ 完成要留 --artifact 或 --note（结果一句）'); process.exit(1) }
  // 2026-12-14 提示（只提示不拦）：T-249/250/251/254 四张连续「完成没带 --artifact」，产物留在工作树没人提交
  if (!freshArts.length) {
    console.error('! 提醒：这次完成没带 --artifact，产物不会被记进卡的 commit；有文件改动就补 `看板 补提交 --id ' + t.id + '` 或下次带相对仓库根的路径')
  }
  // 版本事实：完成时记 git 短 hash + 未提交数（回执纪律 v1 第 2 条）
  t.note = (t.note ? t.note + '\n' : '') + '版本：' + gitVersion()
  if (gate.marked) t.selfTestMissing = true
  const committed = commitCard(t, freshArts)
  // 卡收口 ⇒ goal 也收口（不然对方会话会被 goal 一直推下去，白烧 token）
  const gmClose = await goalClose(t)
  // 触发链（T-20261211-157）：**先建下游卡、再叫醒派单人**，否则对方醒来只管「已完成」，看不到已经派出去的下游
  let trigMsg = ''
  if (!argv.includes('--no-触发')) {
    const trig = await fireTriggers(t, db, 'done')
    if (trig.ok.length) trigMsg = ' · 触发 ' + trig.ok.length + ' 张下游（' + trig.ok.join('、') + '）'
    if (trig.fail.length) trigMsg += ' · 触发失败 ' + trig.fail.length + '（' + trig.fail.map((x) => '#' + x.index + ' ' + x.err).join('；') + '）'
  }
  // 先落盘（triggersFired / 下游卡 / goal 收口），再叫醒 —— 对方醒来要能看到已经派出去的下游
  save(db)
  // 回执即叫醒：完成时叫醒派单人验收（from===to 不叫；--no-叫醒 关）
  let bcast = ''
  if (!argv.includes('--no-叫醒')) wakeReceipt(t)
  bcast = broadcastDone(t)
  save(db)
  if (autoAccepted) fire('card.accepted', t.id, { actor: t.by || '', correlation_id: t.wake_id || '', payload: { by: t.by || '', auto: true, card_id: t.id, wake_id: t.wake_id || '' } })
  out = `✓ ${t.id} → done${wasDoing ? '（' + (t.by || '认领人') + ' 用了 ' + span(t.spent) + '）' : ''}` + (committed ? (committed.startsWith('（') ? ' ' + committed : ' · commit ' + committed) : '') + (gmClose ? ' · ' + gmClose : '') + trigMsg + (bcast ? ' · ' + bcast : '')
} else if (cmd === '补提交' || cmd === 'commit') {
  // 卡完成时提交失败（产物被 ignore / git 报错）的后路：按卡上记的产物再提交一次
  const t = find(db, arg('id'))
  if (!t) { console.error('✗ 没这张卡：' + arg('id')); process.exit(2) }
  if (!(t.artifacts || []).length) { console.error('✗ 这张卡没记产物（--artifact），没法补提交'); process.exit(1) }
  const h = commitCard(t, [])
  save(db)
  out = h ? (h.startsWith('（') ? '✗ ' + t.id + ' 补提交失败 ' + h : '✓ ' + t.id + ' 已补提交 · commit ' + h) : '· ' + t.id + ' 没有可提交的改动（产物都在 ignore 里或已提交）'
} else if (cmd === '等待' || cmd === '阻塞') {
  const t = find(db, arg('id'))
  const note = arg('note')
  if (cmd === '阻塞' && note.split(/[\/／]/).filter((s) => s.trim()).length < 2) {
    console.error('✗ 阻塞必须写清「等谁 / 等什么 / 何时回看」，用 / 分隔至少两段'); process.exit(1)
  }
  t.state = cmd === '等待' ? 'wait' : 'block'; t.updated = ts()
  if (note) t.note = note
  const why = guardWip(db, t)
  if (why) { console.error('✗ ' + why); process.exit(1) }
  save(db); out = `✓ ${t.id} → ${t.state}`
} else if (cmd === '取消') {
  const t = find(db, arg('id'))
  t.state = 'cancel'; t.updated = ts(); t.note = arg('reason', t.note || '取消')
  const gmCancel = await goalClose(t)
  // 触发链 on:'cancel'：取消也能触发（例如「这条路不走了 → 换一条路」）
  let trigMsgC = ''
  if (!argv.includes('--no-触发')) {
    const trigC = await fireTriggers(t, db, 'cancel')
    if (trigC.ok.length) trigMsgC = ' · 触发 ' + trigC.ok.length + ' 张（' + trigC.ok.join('、') + '）'
  }
  save(db); fire('card.cancelled', t.id, { actor: arg('by', whoami()), correlation_id: t.wake_id || '', payload: { by: arg('by', whoami()), why: arg('reason', ''), card_id: t.id } })
  out = `✓ ${t.id} → cancel` + (gmCancel ? ' · ' + gmCancel : '') + trigMsgC
} else if (cmd === '验收') {
  // T-20261210-096：决策台第二列「要我验收」→ 通过才算 verified，之后 24h 才归档
  const v = find(db, arg('id'))
  if (v.state !== 'done') { console.error('✗ ' + v.id + ' 不是 done（现在是 ' + v.state + '），只验收完成的卡'); process.exit(1) }
  const verifier = needWho('验收 ' + v.id)
  v.verified_at = ts(); v.verified_by = verifier
  // T-20261219-280 P3：--evidence "<命令> → exit=N" 机验证据落 note（周报「带证据验收占比」认这个标记）
  const evd = arg('evidence')
  if (evd) v.note = (v.note ? v.note + '；' : '') + '验收证据：' + one(evd, 200)
  if (arg('note')) v.note = (v.note ? v.note + '；' : '') + arg('note')
  if (!argv.includes('--no-叫醒')) wakeVerdict(v, 'verify'); save(db); out = `✓ ${v.id} 已验收（${v.verified_by}）· 超 24h 后自动归档`
} else if (cmd === '退回') {
  // 决策台第二列「要我验收」→ 退回：done 回 doing，清验收戳，等返工（2026-12-10 内核补，决策台面板按钮接它）
  const r = find(db, arg('id'))
  if (!r) { console.error('✗ 没这张卡：' + arg('id')); process.exit(2) }
  const why = String(arg('note', '') || arg('reason', '') || '').trim()
  if (r.state === 'done') {
    r.state = 'doing'; r.verified_at = null; r.verified_by = null; r.updated = ts(); r.by = r.by || whoami()
    // T-20261211-155 退回 R1：退回要留结构化记录，别只靠 note 里的「退回：」四个字（度量会认错，
    //   note 里引述「退回：」的工具说明也会被当成真退回）。note 原文照旧追加，老读法不受影响。
    const rNote = arg('note', '验收不通过，请返工')
    r.returns = Array.isArray(r.returns) ? r.returns : []
    r.returns.push({ at: ts(), by: whoami() || '未署名', note: rNote })
    r.note = (r.note ? r.note + '；' : '') + '退回：' + rNote
    if (!argv.includes('--no-叫醒')) wakeVerdict(r, 'reject'); save(db); out = `↩ ${r.id} → doing（已退回）`
  } else if (r.state === 'todo' || r.state === 'doing') {
    // T-20261211-169 宪法 v1.6 第 12 条：不属本场景职责的卡当场退回，写「本场景干不了：<原因>」，不得硬接
    if (!why) { console.error('✗ 拒接要写 --note "本场景干不了：<一句原因>"'); process.exit(1) }
    const by = whoami() || String(arg('by') || '').trim() || '未署名'
    const full = /^本场景干不了/.test(why) ? why : '本场景干不了：' + why
    r.state = 'todo'; r.by = ''; r.claimed_at = ''; r.verified_at = null; r.verified_by = null; r.updated = ts()
    r.returns = Array.isArray(r.returns) ? r.returns : []
    r.returns.push({ at: ts(), by, note: full, kind: 'reject' })
    r.note = (r.note ? r.note + '；' : '') + full
    if (!argv.includes('--no-叫醒') && r.from && r.from !== by) {
      try { pushWake(r.from, by, briefLines(r, 'reject', { by, reason: full }).join('\n'), '看板.拒接', false, r.id) } catch (e) { console.error('! 叫醒失败：' + e.message) }
    }
    save(db)
    out = `↩ ${r.id} → todo（拒接：${one(full, 40)}）`
  } else {
    console.error('✗ ' + r.id + ' 现在是 ' + r.state + '，只能退回 done 或拒接 todo/doing'); process.exit(1)
  }
} else if (cmd === '回执') {
  // T-20261211-156：回执正文要能落到卡上（--task 发长文时由 发消息.mjs 调）。
  // 结构化 replies 存全文；note 只追加一行摘要，别把进度 note 撑爆。不动 state、不动 verified。
  const r = find(db, arg('id'))
  const by = arg('by') || whoami() || '未署名'
  const txt = String(arg('note', '') || arg('text', '') || '')
  if (!txt.trim()) { console.error('✗ 回执要带 --note "正文"（空回执不挂）'); process.exit(1) }
  const at = ts()
  r.replies = Array.isArray(r.replies) ? r.replies : []
  r.replies.push({ at, by, text: txt })
  const head = txt.replace(/\s+/g, ' ').slice(0, 120)
  r.note = (r.note ? r.note + '；' : '') + '回执（' + by + '）：' + head + (txt.length > 120 ? '…（共 ' + txt.length + ' 字，全文见 replies）' : '')
  r.updated = at
  save(db); out = `✎ ${r.id} 已挂回执（${by}，${txt.length} 字）`
} else if (cmd === '拍板') {
  // 2026-12-10（内核）：决策台第一列「要我拍板」按钮接它。准 → ack 清掉（变正常待办）；驳 → 取消
  const p = find(db, arg('id'))
  const yes = has('准') || has('批准') || has('yes')
  const no = has('驳') || has('驳回') || has('no')
  if (!yes && !no) { console.error('✗ 拍板要带 --准 或 --驳'); process.exit(1) }
  if (p.state !== 'todo' || String(p.ack || '需要') !== '需要') { console.error('✗ ' + p.id + ' 不是待拍板的卡（state=' + p.state + ' ack=' + (p.ack || '不需要') + '）'); process.exit(1) }
  const by = needWho('拍板 ' + p.id)
  if (yes) { p.ack = '不需要'; p.updated = ts(); p.note = (p.note ? p.note + '；' : '') + '拍板：批准（' + by + '）' }
  else { p.state = 'cancel'; p.ack = '不需要'; p.updated = ts(); p.note = (p.note ? p.note + '；' : '') + '拍板：驳回（' + by + '）' + (arg('note') ? '：' + arg('note') : '') }
  save(db); out = (yes ? '✓ ' : '✗ ') + p.id + ' ' + (yes ? '已批准 → 照常开工' : '已驳回 → cancel')
} else if (cmd === '归档') {
  // T-20261210-096：只收「超 24h」的 cancel、以及「超 24h 且已验收」的 done（未验收的不许扫掉）
  const finish = db.tasks.filter((x) => {
    if (mins(x.updated) < ARCHIVE_AFTER_H * 60) return false
    if (x.state === 'cancel') return true
    return x.state === 'done' && !!x.verified_at
  })
  if (!finish.length) { console.log('= 没有要归档的（done 需已验收 + 超 ' + ARCHIVE_AFTER_H + 'h）'); process.exit(0) }
  // T-097：--dry-run 只列出，不写文件
  if (has('dry-run') || has('dryrun')) {
    console.log('= 将归档 ' + finish.length + ' 张（dry-run，未写盘）：')
    finish.forEach((x) => console.log('  ' + x.id + ' ' + x.state + ' ' + x.from + '→' + x.to + ' ' + one(x.title, 40)))
    process.exit(0)
  }
  fs.mkdirSync(ARC, { recursive: true })
  const file = path.join(ARC, '看板-' + month() + '.md')
  const L = fs.existsSync(file) ? [fs.readFileSync(file, 'utf8').trimEnd(), ''] : ['# 看板归档 · ' + month(), '']
  L.push('## 归档于 ' + ts())
  L.push('')
  finish.forEach((x) => {
    L.push(`- ${DOT[x.state]} **${x.id}** ${x.from}→${x.to}「${one(x.title, 60)}」`)
    L.push(`  - 建 ${x.created}　完成 ${x.updated}${x.claimed_at ? '　认领 ' + x.claimed_at : '　（未认领直接完成）'}${x.spent != null ? '　用时 ' + span(x.spent) : ''}${x.by ? '　认领人 ' + x.by : ''}`)
    if (x.dod) L.push(`  - DoD：${one(x.dod, 200)}`)
    if (x.note) L.push(`  - 结论：${one(x.note, 400)}`)
    if (x.artifacts && x.artifacts.length) L.push(`  - 产物：${x.artifacts.join('、')}`)
  })
  L.push('')
  fs.writeFileSync(file, L.join('\n'), 'utf8')
  const ids = finish.map((x) => x.id)
  db.tasks = db.tasks.filter((x) => !ids.includes(x.id))
  save(db)
  out = `✓ 归档 ${ids.length} 张 → ${path.relative('.', file)}`
} else if (cmd === '决策台') {
  // T-097：三层视图数据（只读；面板/胶囊直接吃）
  const nowMs = Date.now()
  const toMs = (x) => { const t = Date.parse(String(x || '').replace(' ', 'T')); return Number.isFinite(t) ? t : nowMs }
  const compact = (x) => ({
    id: x.id, state: x.state, title: x.title, from: x.from, to: x.to, toPanelName: x.toPanelName || '',
    by: x.by || '', due: x.due || '', created: x.created, claimed_at: x.claimed_at || '', updated: x.updated,
    note: one(x.note || '', 300), dod: one(x.dod || '', 200), artifacts: x.artifacts || [],
    waitingOn: x.waitingOn || '',
    elapsedMin: x.state === 'doing' ? mins(x.claimed_at) : null,
    waitMin: Math.max(0, Math.round((nowMs - toMs(x.created)) / 60000)),
    reason: '',
  })
  const tasks = db.tasks
  const decide = tasks.filter((x) => x.state === 'todo' && String(x.ack || '需要') === '需要').map(compact)
  // 已验收的 done 不再进「要我验收」（合同 §三.2：验收后只剩「24h 后归档」），免得已点过的卡一直挂
  const review = tasks.filter((x) => x.state === 'done' && !x.verified_at).map(compact)
  const broken = tasks.filter((x) => x.state === 'block' || (x.state === 'doing' && mins(x.claimed_at) >= 72 * 60)).map((x) => {
    const c = compact(x)
    c.reason = x.state === 'doing' ? 'doing 超 72h 未更新（疑似僵尸）' : String(x.note || '阻塞').slice(0, 120)
    return c
  })
  const queues = {}
  tasks.filter((x) => LIVE.includes(x.state)).forEach((x) => {
    const q = (queues[x.to] = queues[x.to] || { doing: [], todo: [], block: [], wait: [] })
    const c = compact(x)
    if (x.state === 'doing') q.doing.push(c)
    else if (x.state === 'block') q.block.push(c)
    else if (x.state === 'wait') q.wait.push(c)
    else q.todo.push(c)
  })
  const cnt = {}
  STATES.forEach((k) => { cnt[k] = tasks.filter((x) => x.state === k).length })
  // 等待链（2026-12-11 宿主「123搞起来」②）：谁在等谁——显式 --等 优先，其次 doing 卡「派单方等接单方」的隐式关系
  const chains = tasks
    .filter((x) => LIVE.includes(x.state) && (x.waitingOn || (x.state === 'doing' && x.from && x.from !== x.to)))
    .map((x) => ({ id: x.id, from: x.from, to: x.to, by: x.by || '', waiting: x.waitingOn || x.by || x.to, title: x.title, state: x.state }))
  const arcFile = path.join(ARC, '看板-' + month() + '.md')
  const p2 = (n) => String(n).padStart(2, '0')
  const fmtM = (d) => d ? `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}` : ''
  const lastArchived = fs.existsSync(arcFile) ? fmtM(fs.statSync(arcFile).mtime) : ''
  const data = { version: db.version || 2, updated: ts(), counts: cnt, waiting: { decide, review, broken }, queues, chains, archive: { done: cnt.done, cancel: cnt.cancel, lastArchived } }
  if (has('json')) { console.log(JSON.stringify(data, null, 1)); process.exit(0) }
  const line = (c) => '  ' + c.id + '  ' + one(c.title, 44) + '  ' + (c.elapsedMin != null ? '已跑 ' + span(c.elapsedMin) : '等 ' + span(c.waitMin)) + (c.by ? ' · ' + c.by : '')
  console.log('【等我】拍板 ' + decide.length + ' · 验收 ' + review.length + ' · 出事 ' + broken.length)
  if (decide.length) { console.log('\n- 要我拍板：'); decide.slice(0, 5).forEach((c) => console.log(line(c))) }
  if (review.length) { console.log('\n- 要我验收：'); review.slice(0, 5).forEach((c) => console.log(line(c))) }
  if (broken.length) { console.log('\n- 出事了：'); broken.slice(0, 5).forEach((c) => console.log(line(c) + '  ' + c.reason)) }
  if (!decide.length && !review.length && !broken.length) console.log('\n  今天没有需要你的')
  console.log('\n【场景队列】')
  Object.keys(queues).sort().forEach((sc) => {
    const q = queues[sc]
    console.log('  ' + sc + '  doing ' + q.doing.length + ' / todo ' + (q.todo.length + q.wait.length) + ' / block ' + q.block.length + (q.doing.length >= 2 ? '  ⚠先收口' : ''))
  })
  console.log('\n【等待链】' + (chains.length ? '' : ' 无——没人卡着谁'))
  chains.slice(0, 12).forEach((c) => console.log('  ' + c.from + ' 等 ' + c.waiting + '（' + c.id + ' ' + one(c.title, 30) + '）'))
  console.log('\n【档案】done ' + cnt.done + ' · cancel ' + cnt.cancel + (lastArchived ? ' · 上次归档 ' + lastArchived : ''))
  process.exit(0)
} else if (cmd === '健康') {
  // T-097：供体检/面板调用；--json 输出五项
  const checks = []
  const mf = MDF
  let parsed = true
  try { JSON.parse(fs.readFileSync(JSONF, 'utf8').replace(/^\uFEFF/, '')) } catch (e) { parsed = false; checks.push({ ok: false, key: 'json', fix: '看板.json 不是合法 JSON：' + e.message }) }
  if (parsed) {
    const liveN = db.tasks.filter((x) => LIVE.includes(x.state)).length
    const got = (String(fs.readFileSync(mf, 'utf8')).match(/活卡 (\d+) 张/) || [])[1]
    checks.push({ ok: got != null && +got === liveN, key: 'counts', fix: '表头活卡 ' + got + ' ≠ json ' + liveN })
    const cutoff = Date.now() - 24 * 3600e3
    const stale = db.tasks.filter((x) => (x.state === 'done' || x.state === 'cancel') && (Date.parse(String(x.updated || '').replace(' ', 'T')) || 0) < cutoff).length
    checks.push({ ok: stale === 0, key: 'archive', fix: stale + ' 张超 24h 未归档' })
    const byTo = {}
    db.tasks.forEach((x) => { if (x.state === 'doing') byTo[x.to] = (byTo[x.to] || 0) + 1 })
    const over = Object.keys(byTo).filter((k) => byTo[k] > 2)
    checks.push({ ok: over.length === 0, key: 'wip', fix: '超 WIP：' + over.map((k) => k + ' ' + byTo[k]).join('、') })
    // 收口留痕（宿主 2026-12-11「完成必须跑 看板 完成」）：只查 CLOSED_GATE 之后收口的卡，
    // 老卡不追溯；缺 closed_by ⇒ 疑似直接改 json 收的，报出来。
    const bypass = db.tasks.filter((x) => x.state === 'done' && !x.closed_by &&
      (Date.parse(String(x.updated || '').replace(' ', 'T')) || 0) >= Date.parse(CLOSED_GATE))
    checks.push({ ok: bypass.length === 0, key: 'closed', fix: bypass.length + ' 张 ' + CLOSED_GATE + ' 后收口但没走「看板 完成」：' + bypass.slice(0, 6).map((x) => x.id).join(' ') })
    // 触发链（T-20261211-157）：①超限 ②链深 >6（真环检测）③该触发却静默（done 卡有触发器却既没 fired 也没 failed）
    const tBad = db.tasks.filter((x) => Array.isArray(x.triggers) && x.triggers.length > MAX_TRIGGERS).map((x) => x.id + '(' + x.triggers.length + ')')
    const depthOf = (x) => {
      let d = 0; let cur = x; const seen = new Set()
      while (cur && cur.triggeredBy && cur.triggeredBy.card && d < 50) {
        if (seen.has(cur.id)) return 99
        seen.add(cur.id)
        cur = db.tasks.find((y) => y.id === cur.triggeredBy.card)
        d++
      }
      return d
    }
    const tDeep = db.tasks.filter((x) => x.triggeredBy && depthOf(x) > 6).map((x) => x.id + '(' + depthOf(x) + ')')
    const tSilent = db.tasks.filter((x) => x.state === 'done' && Array.isArray(x.triggers) && x.triggers.length
      && !(x.triggersFired || []).length && !Object.keys(x.triggersFailed || {}).length).map((x) => x.id)
    checks.push({
      ok: !tBad.length && !tDeep.length && !tSilent.length, key: 'triggers',
      fix: [tBad.length ? '超限 ' + tBad.join(' ') : '', tDeep.length ? '链深>6 ' + tDeep.join(' ') : '', tSilent.length ? '该触发没触发 ' + tSilent.join(' ') : ''].filter(Boolean).join('；'),
    })
  }
  const ok = checks.every((c) => c.ok)
  if (has('json')) { console.log(JSON.stringify({ ok, checks }, null, 1)); process.exit(ok ? 0 : 1) }
  checks.forEach((c) => console.log((c.ok ? '✓' : '⛔') + ' 看板健康·' + c.key + (c.ok ? '' : ' —— ' + c.fix)))
  process.exit(ok ? 0 : 1)
} else if (cmd === '今日') {
  // T-097：今日三问，落 _共享记忆\看板-日报.md（同一天只追加一次）
  const today = new Date()
  const dstr = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0')
  const tasks = db.tasks
  const done = tasks.filter((x) => x.state === 'done' && String(x.updated || '').startsWith(dstr)).map((x) => x.id)
  const stuck = tasks.filter((x) => x.state === 'block' || (x.state === 'doing' && mins(x.claimed_at) >= 72 * 60)).map((x) => x.id + '（' + (x.state === 'block' ? '阻塞' : '僵尸') + '）')
  const doing = tasks.filter((x) => x.state === 'doing')
  const next = doing.slice(0, 3).map((x) => x.title ? one(x.title, 24) : x.id)
  const cc = computableCount(db)
  const line = '【今日 ' + dstr + '】可算时延 ' + cc.ok + '/' + cc.total + ' 张（旧分钟精度 ' + cc.old + ' 张，标 precision:minute）' + '｜推进 ' + done.length + ' 张' + (done.length ? '（' + done.join('、') + '）' : '') + '｜卡住 ' + stuck.length + ' 张' + (stuck.length ? '（' + stuck.join('、') + '）' : '') + '｜明天该做 ' + (next.length ? next.join('；') : '收口后再说')
  const df = path.join(SHARED, '看板-日报.md')
  const old = fs.existsSync(df) ? fs.readFileSync(df, 'utf8') : '# 看板日报\n'
  const exists = old.includes('【今日 ' + dstr + '】')
  if (!exists) fs.writeFileSync(df, old.trimEnd() + '\n\n' + line + '\n', 'utf8')
  console.log(line + (exists ? '（今天已记过，未重复追加）' : '　→ 已写入 看板-日报.md'))
  process.exit(0)
} else if (cmd === '战报') {
  const r = battleReport(db, arg('日'))
  console.log(has('json') ? JSON.stringify(r, null, 1) : battleText(r))
  process.exit(0)
} else if (cmd === '渲染') {
  const f = render(db); out = '✓ 已渲染 ' + path.relative('.', f) + '（' + db.tasks.length + ' 张卡）'
} else if (cmd === '迁移') {
  if (fs.existsSync(JSONF) && !has('force')) { console.error('✗ 看板.json 已存在；要重迁加 --force（会覆盖）'); process.exit(1) }
  if (!fs.existsSync(MDF)) { console.error('✗ 没有 任务看板.md 可迁移'); process.exit(1) }
  const src = fs.readFileSync(MDF, 'utf8').split(/\r?\n/)
  const tasks = []
  let cur = null
  const flush = () => {
    if (!cur) return
    const raw = cur.lines.join('\n').trim()
    const head = cur.lines[0]
    const m = /^-\s*\[([ xX])\]\s*\[([^\]]*)\]\s*→\s*([^：:]+)[：:]\s*(.*)$/.exec(head)
    if (!m) { cur = null; return }
    const done = m[1].toLowerCase() === 'x'
    const doneAt = (/⟵\s*完成\s*([0-9]{4}-[0-9]{2}-[0-9]{2}\s+[0-9]{2}:[0-9]{2})/.exec(raw) || [])[1] || ''
    tasks.push({
      id: '', state: done ? 'done' : 'todo', from: '（迁移）', to: m[3].trim(),
      title: one(m[4], 120), dod: '', due: '', ack: '需要',
      created: m[2].trim(), updated: doneAt || m[2].trim(), claimed_at: '',
      note: one(raw.split('\n').slice(1).join(' '), 400), artifacts: [], migrated: true,
    })
    cur = null
  }
  src.forEach((line) => {
    if (/^-\s*\[[ xX]\]\s*\[/.test(line)) { flush(); cur = { lines: [line] } }
    else if (cur) {
      if (/^##\s/.test(line)) { flush() }
      else cur.lines.push(line)
    }
  })
  flush()
  const nd = { version: 2, seq: 0, tasks: [] }
  tasks.forEach((x) => { x.id = nextId(nd); nd.tasks.push(x) })
  save(nd)
  out = `✓ 迁移 ${tasks.length} 张（活 ${nd.tasks.filter((x) => x.state === 'todo').length} / 已完成 ${nd.tasks.filter((x) => x.state === 'done').length}）`
} else if (cmd === '演示') {
  // 演示 3：真库注入 待办/进行中/阻塞 各一张（id 固定 T-DEMO-0x，随时 演示 清 掉）
  const DEMO = ['T-DEMO-01', 'T-DEMO-02', 'T-DEMO-03']
  const sub = argv[1] || '3'
  db.tasks = db.tasks.filter((t) => !DEMO.includes(t.id))
  if (sub === '清') {
    save(db)
    console.log('✓ 演示卡已清掉；' + MDF + ' 已重渲染')
  } else {
    const now = ts()
    const base = { from: '命令', to: '命令', ack: '不需要', due: '', created: now, updated: now, artifacts: [] }
    db.tasks.push(
      Object.assign({}, base, { id: DEMO[0], state: 'todo', title: '【演示】待办的显示效果', dod: '看见即算', claimed_at: '', note: '这是 演示 建的假卡，不影响真单' }),
      Object.assign({}, base, { id: DEMO[1], state: 'doing', title: '【演示】进行中的显示效果', dod: '看见即算', claimed_at: now, note: '' }),
      Object.assign({}, base, { id: DEMO[2], state: 'block', title: '【演示】阻塞的显示效果', dod: '看见即算', claimed_at: '', note: '等宿主 / 看完这张截图' })
    )
    save(db)
    console.log('✓ 已注入 3 张演示卡（待办/进行中/阻塞）→ ' + JSONF)
    console.log('  左下角胶囊 5 秒内自己刷新；看完清掉：node 工具\\看板.mjs 演示 清')
  }
} else if (cmd === '生命周期') {
  // 显式巡检才可推进时间规则；纯读/渲染不再暗改。交付超时只转待验收，绝不改回 todo 重做。
  markPrecision(db)
  const acts = lifecycle(db, { dry: has('干跑') })
  if (acts.length && !has('干跑')) save(db)
  console.log(JSON.stringify({ at: ts(), dry: has('干跑'), acts: acts }, null, 1))
  process.exit(0)
} else if (cmd === '到期扫描') {
  // A 档：只看 due，不推轮次。--模拟静默 N 用于验收（假装距上次催办已过 N 分钟）
  const fake = Number(arg('模拟静默', '')) || 0
  const nowMs = Date.now()
  const acts = []
  db.tasks.filter((t) => ['todo', 'doing', 'wait'].includes(t.state)).forEach((t) => {
    const dd = parseDue(t.due)
    if (!dd || dd.getTime() > nowMs) return
    const nd = Object.assign({ count: 0, last: '', blocked: false }, t.dueNudge || {})
    if (nd.blocked) return
    const sinceMin = nd.last ? (mins(nd.last) + fake) : 1e9
    if (nd.count >= DUE_MAX) {
      if (sinceMin < DUE_GAP_MIN) return
      t.state = 'block'; t.updated = ts()
      t.note = (t.note ? String(t.note) + '；' : '') + '到期未动：已催 ' + DUE_MAX + ' 次仍无更新，转阻塞'
      t.dueNudge = Object.assign({}, nd, { blocked: true })
      wakeDue(t, 'block', t.from || t.to, ['【到期未动｜' + t.id + '｜' + one(t.title, 60) + '】',
        '已催 ' + DUE_MAX + ' 次仍无更新，已转阻塞。',
        '看：node 工具/看板.mjs 看 --to ' + (t.from || t.to) + ' --state block'].join('\n'))
      acts.push(t.id + ' → block（到期未动，催满 ' + DUE_MAX + ' 次）')
      return
    }
    if (sinceMin < DUE_GAP_MIN) return
    nd.count += 1; nd.last = ts()
    t.dueNudge = nd
    const sent = wakeDue(t, nd.count, t.to, dueText(t, nd.count))
    acts.push(t.id + ' 第 ' + nd.count + '/' + DUE_MAX + ' 次催办' + (sent ? '' : '（同轮已入队，跳过）'))
  })
  if (acts.length) save(db)
  out = acts.length ? '⏰ 到期扫描：' + acts.join('；') : '⏰ 到期扫描：没有到期的活卡'
  if (has('json')) out = JSON.stringify({ at: ts(), acts: acts }, null, 1)
} else if (cmd === '停滞扫描') {
  // 宿主 2026-12-11 拍板：停滞检测走独立脚本 + 系统任务计划（不进壳 60s 定时器）。
  // --模拟静默 N 用于验收（假装距最后活动已过 N 分钟），不靠等。
  const wantWake = has('叫醒')
  const acts = stallScan(db, arg('模拟静默', ''), { wake: wantWake })
  if (has('json')) { console.log(JSON.stringify({ at: ts(), acts: acts }, null, 1)); process.exit(0) }
  out = acts.length
    ? (wantWake ? '⏳ 停滞扫描：' : '⏳ 停滞扫描（只记账，未叫醒）：') + acts.join('；')
    : '⏳ 停滞扫描：没有停滞的卡'
  if (!wantWake) out += '\n（清单已写 _共享记忆/停滞提醒.md；真要约人加 --叫醒）'
} else if (cmd === '挂proj') {
  // T-281 P7：给存量卡挂项目（方案 P7）——proj 自由文本；登记表校验只警告，不做硬外键；--proj 无 = 摘下
  const fdb = load()
  const t = find(fdb, arg('id'))
  const pv = String(arg('proj', '') || '')
  if (!pv || pv === '无') {
    if (!t.proj) { console.error('✗ ' + t.id + ' 本来就没挂 proj，不用摘'); process.exit(1) }
    delete t.proj
    t.updated = ts()
    save(fdb)
    out = `✓ ${t.id} 已摘下 proj`
  } else {
    t.proj = pv
    t.updated = ts()
    save(fdb)
    out = `✓ ${t.id} 挂上 proj → ${pv}`
    if (!projRegistered(pv)) out += `\n! proj「${pv}」不在登记表（node 工具\\项目清单.mjs 登记 --项目 ${pv} --目录 <dir> --场景 <名>）；没拦`
  }
} else if (cmd === '看') {
  const to = arg('to'); const st = arg('state')
  let list = db.tasks
  if (to) list = list.filter((x) => x.to === to || x.from === to)
  if (st) list = list.filter((x) => x.state === st)
  if (has('json')) {
    // T-064：--json 标准化（供派单台/胶囊/外部脚本读，不再让 UI 解析 md）
    const cnt = {}
    STATES.forEach((s) => { cnt[s] = db.tasks.filter((x) => x.state === s).length })
    const tasks = list.map((x) => Object.assign({}, x, {
      stateLabel: { todo: '待办', doing: '进行中', wait: '等待', block: '阻塞', done: '已完成', cancel: '已取消' }[x.state] || x.state,
      elapsedMin: x.state === 'doing' ? mins(x.claimed_at) : (x.spent != null ? x.spent : null),
    }))
    console.log(JSON.stringify({ updatedAt: ts(), counts: cnt, live: LIVE.reduce((n, s) => n + cnt[s], 0), tasks }, null, 1))
    process.exit(0)
  }
  const cnt = {}
  STATES.forEach((s) => { cnt[s] = db.tasks.filter((x) => x.state === s).length })
  console.log(`看板：todo ${cnt.todo} · doing ${cnt.doing} · wait ${cnt.wait} · block ${cnt.block} · done ${cnt.done} · cancel ${cnt.cancel}`)
  // 2026-12-10 T-20261210-095：WIP 超限显式警告（别等人发现 doing 攒了一堆）
  const byScene = {}
  db.tasks.forEach((x) => { if (x.state === 'doing') byScene[x.to] = (byScene[x.to] || 0) + 1 })
  const over = Object.keys(byScene).filter((k) => byScene[k] > 2)
  if (over.length) console.log('⚠ WIP 超限：' + over.map((k) => k + ' ' + byScene[k] + ' 张（上限 2）').join('；') + ' —— 先收口再派')
  const dAll = db.tasks.filter((x) => x.state === 'doing')
  if (dAll.length) {
    console.log('进行中（' + dAll.length + ' 张，WIP 上限 2/场景）：')
    dAll.forEach((x) => {
      const mm = mins(x.claimed_at)
      const stale = mm >= STALE_MIN ? '  ⏳ 停滞' : ''
      console.log(`  🟡 ${x.id} ${x.by || '未署名'} · 已跑 ${span(mm)}${stale} · ${one(x.title, 40)}${x.waitingOn ? '　等' + x.waitingOn : ''}${x.note ? '　' + one(x.note, 40) : ''}`)
    })
  }
  const staleTodo = db.tasks.filter((x) => x.state === 'todo' && mins(x.created) >= UNCLAIMED_MIN)
  if (staleTodo.length) console.log('待认领超 24 小时（' + staleTodo.length + ' 张）：' + staleTodo.map((x) => x.id).join('、'))
  list.forEach((x) => {
    if (x.state === 'doing') return
    console.log(`  ${DOT[x.state]} ${x.id} ${x.from}→${x.to} ${one(x.title, 50)}${x.waitingOn ? '　等' + x.waitingOn : ''}${x.due ? '  截止 ' + x.due : ''}`)
  })
  process.exit(0)
} else {
  console.error(`✗ 不认识的命令：${cmd}\n  可用：建 认领 进度 完成 等待 阻塞 取消 归档 渲染 挂proj 看 迁移 演示`)
  process.exit(1)
}

console.log(out)
console.log('  看板.md 已同步　' + JSONF.replace(/\\/g, '/'))

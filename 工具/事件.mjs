#!/usr/bin/env node
/**
 * 事件.mjs —— 统一事件流（T-20261210-127 / 事件规范 v1）
 *
 * 为什么：看板卡有个别丢失/口径不一，靠「谁记得」对不上；改成 append-only 事件流，
 *        每件事一行 JSON，日切一文件，关账后带 sha256 校验，白天只认行数。
 *
 * 落盘：引擎数据\.dsh\场景记忆\_共享记忆\事件\事件-YYYY-MM-DD.jsonl
 *      引擎数据\.dsh\场景记忆\_共享记忆\事件\_index.json（只在关账后出现，白天不得依赖）
 *
 * 行格式（字段顺序固定，方便人眼看）：
 *   {event_id, ts, event_type, entity_id, correlation_id, actor, payload, schema_version}
 *   ts 一律 ISO8601 秒级 + 时区偏移（本机 +08:00）
 *
 * 11 类事件（不在表里的类型直接拒写，防手滑造垃圾行）：
 *   card.created  card.dispatched  card.claimed  card.accepted  card.cancelled  card.triggers
 *   wake.enqueue  wake.delivered   wake.failed
 *   ui.sample     guard.false_positive
 *
 * 并发：事件\.lock 内容 {pid, at}（at 毫秒）。取锁前先读锁：
 *   - 锁不存在 → 抢；
 *   - at 超过 10 秒 且 pid 不存活 → 删掉重抢（死锁自愈）；
 *   - pid 还活着 → 不许删，等着（最多 8 秒，超时退出码 3）。
 *   写完立刻删锁；进程退出/异常也删。
 *
 * 计数：进程内 base（启动时数当日行数）+ added（本进程追加条数）
 *       = 实际行数。白天用这个对账，不读 _index.json。
 *
 * 用法：
 *   node 工具\事件.mjs 记 --类型 card.claimed --实体 T-20261210-127 [--关联 corr] [--actor 命令] [--payload '{"a":1}']
 *   node 工具\事件.mjs 计数 [--日 2026-12-10]
 *   node 工具\事件.mjs 校验 [--日 2026-12-10]      # 行数对账 + 有关账则比 sha256
 *   node 工具\事件.mjs 关账 [--日 2026-12-10]      # 写 _index.json（行数 + sha256）
 *   node 工具\事件.mjs 自检
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const SHARED = process.env.DSH_SCENE_MEMORY
  ? path.join(process.env.DSH_SCENE_MEMORY, '_共享记忆')
  : path.join(ROOT, '引擎数据', '.dsh', '场景记忆', '_共享记忆')
export let EVENTS_DIR = process.env.DSH_EVENT_DIR || path.join(SHARED, '事件')
/** 自检/测试用：切目录（会重置进程内计数） */
export function useDir(d) { EVENTS_DIR = d; counter = null }
export const SCHEMA_VERSION = 1

export const EVENT_TYPES = [
  'card.created', 'card.dispatched', 'card.claimed', 'card.accepted', 'card.cancelled', 'card.triggers',
  'wake.enqueue', 'wake.delivered', 'wake.failed',
  'ui.sample', 'guard.false_positive',
]
const TYPE_SET = new Set(EVENT_TYPES)
const FIELDS = ['event_id', 'ts', 'event_type', 'entity_id', 'correlation_id', 'actor', 'payload', 'schema_version']

const p2 = (n) => String(n).padStart(2, '0')

/** ISO8601 秒级 + 本机时区偏移（本机是 +08:00） */
export function ts(d = new Date()) {
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const oh = p2(Math.floor(Math.abs(off) / 60))
  const om = p2(Math.abs(off) % 60)
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}` +
    `T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}${sign}${oh}:${om}`
}
/** 2026-12-10 */
export function dayOf(d = new Date()) {
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
}
export function eventId(d = new Date(), rand = Math.random) {
  const s = p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds())
  return `ev_${dayOf(d).replace(/-/g, '')}${s}_${rand().toString(36).slice(2, 8)}`
}
export function fileOf(day = dayOf()) {
  return path.join(EVENTS_DIR, `事件-${day}.jsonl`)
}
export function indexPath() {
  return path.join(EVENTS_DIR, '_index.json')
}

function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }
function pidAlive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}
function countLines(file) {
  if (!fs.existsSync(file)) return 0
  const t = fs.readFileSync(file, 'utf8')
  if (!t) return 0
  return t.split('\n').filter((x) => x.trim()).length
}

// —— 锁 ——
const LOCK_FILE = () => path.join(EVENTS_DIR, '.lock')
const STALE_MS = 10 * 1000

export function acquireLock(timeoutMs = 8000) {
  fs.mkdirSync(EVENTS_DIR, { recursive: true })
  const lf = LOCK_FILE()
  const t0 = Date.now()
  for (;;) {
    try {
      fs.writeFileSync(lf, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx', encoding: 'utf8' })
      return lf
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
    let info = null
    try { info = JSON.parse(fs.readFileSync(lf, 'utf8')) } catch (e) { info = null }
    const at = info && Number(info.at) || 0
    const stale = !info || !info.pid || (Date.now() - at > STALE_MS && info.pid !== process.pid && !pidAlive(info.pid))
    if (stale) {
      try { fs.unlinkSync(lf) } catch (e) {
        // 正常竞争：别的进程已先删掉过期锁（ENOENT）；其余 IO 错必须可见
        if (e.code !== 'ENOENT') console.error('[降级] 工具/事件.mjs:119：' + ((e && e.message) || e))
      }
      continue
    }
    if (Date.now() - t0 > timeoutMs) {
      const err = new Error('事件锁超时：持有者 pid ' + (info && info.pid) + '（at=' + (info && info.at) + '）')
      err.code = 'ELOCK'
      throw err
    }
    sleep(40)
  }
}
export function releaseLock() {
  try { fs.unlinkSync(LOCK_FILE()) } catch (e) {
    // 未持锁/已被释放时 ENOENT 属正常；其余 IO 错必须可见
    if (e.code !== 'ENOENT') console.error('[降级] 工具/事件.mjs:134：' + ((e && e.message) || e))
  }
}
process.on('exit', releaseLock)

// —— 计数 ——
let counter = null   // { day, base, added }
function ensureCounter(day) {
  if (counter && counter.day === day) return counter
  counter = { day, base: countLines(fileOf(day)), added: 0 }
  return counter
}
export function counterState(day = dayOf()) {
  const c = ensureCounter(day)
  return { day: c.day, base: c.base, added: c.added, actual: countLines(fileOf(day)) }
}

// —— 写 ——
export function appendEvent(eventType, entityId, opts = {}) {
  if (!TYPE_SET.has(eventType)) throw new Error('未知事件类型：' + eventType + '（只允许 ' + EVENT_TYPES.join(' / ') + '）')
  if (!entityId) throw new Error('缺 entity_id')
  const now = opts.at instanceof Date ? opts.at : new Date()
  const day = dayOf(now)
  const c = ensureCounter(day)
  const rec = {
    event_id: eventId(now),
    ts: ts(now),
    event_type: eventType,
    entity_id: String(entityId),
    correlation_id: opts.correlation_id || '',
    actor: opts.actor || process.env.DSH_SCENE_NAME || '',
    payload: opts.payload || {},
    schema_version: SCHEMA_VERSION,
  }
  const line = JSON.stringify(rec)
  acquireLock()
  try {
    fs.appendFileSync(fileOf(day), line + '\n', 'utf8')
    c.added += 1
  } finally { releaseLock() }
  return rec
}

// —— 读 ——
export function readDay(day = dayOf()) {
  const f = fileOf(day)
  if (!fs.existsSync(f)) return []
  return fs.readFileSync(f, 'utf8').split('\n').filter((x) => x.trim()).map((line) => {
    try { return JSON.parse(line) } catch (e) { return { __bad: line } }
  })
}
export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}
function readIndex() {
  try { return JSON.parse(fs.readFileSync(indexPath(), 'utf8')) } catch (e) { return null }
}

/** 行数对账 + 关账后校验 sha256 */
export function verify(day = dayOf()) {
  const f = fileOf(day)
  const exists = fs.existsSync(f)
  const rows = exists ? countLines(f) : 0
  const c = counter && counter.day === day ? counter : null
  const expect = c ? c.base + c.added : rows
  const out = { day, file: f, exists, rows, expect, memoryOk: rows === expect, sha256: exists ? sha256File(f) : '', index: null }
  const idx = readIndex()
  if (idx && idx.days && idx.days[day]) {
    const d = idx.days[day]
    out.index = {
      rows: d.rows, sha256: d.sha256,
      rowsOk: d.rows === rows,
      shaOk: d.sha256 === out.sha256,
    }
  }
  return out
}

/** 自测行判定：payload.test === true 的行不算业务数据 */
export function isTest(rec) {
  return !!(rec && rec.payload && rec.payload.test === true)
}

/** 统计：默认跳过 payload.test === true 的自测行（行数照数，只是不计入业务口径） */
export function stats(day = dayOf()) {
  const rows = readDay(day)
  const out = { day, rows: rows.length, test: 0, bad: 0, counted: 0, byType: {}, byActor: {} }
  for (const r of rows) {
    if (r.__bad) { out.bad += 1; continue }
    if (isTest(r)) { out.test += 1; continue }
    out.counted += 1
    out.byType[r.event_type] = (out.byType[r.event_type] || 0) + 1
    out.byActor[r.actor || '(空)'] = (out.byActor[r.actor || '(空)'] || 0) + 1
  }
  return out
}

/** 关账：写当日行数 + sha256（合并历史，不覆盖别日） */
export function closeDay(day = dayOf()) {
  const f = fileOf(day)
  if (!fs.existsSync(f)) throw new Error('当日没有事件文件：' + f)
  const rows = countLines(f)
  const sha = sha256File(f)
  const idx = readIndex() || { schema_version: SCHEMA_VERSION, days: {} }
  idx.schema_version = SCHEMA_VERSION
  idx.closed_at = ts()
  idx.days = idx.days || {}
  idx.days[day] = { rows, sha256: sha, closed_at: ts() }
  fs.writeFileSync(indexPath(), JSON.stringify(idx, null, 2) + '\n', 'utf8')
  return { day, rows, sha256: sha, file: indexPath() }
}

// —— CLI ——
function arg(argv, name, dflt = '') {
  const i = argv.indexOf('--' + name)
  if (i >= 0 && i + 1 < argv.length && !argv[i + 1].startsWith('--')) return argv[i + 1]
  return dflt
}
async function cmdSelfTest() {
  const os = await import('node:os')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-'))
  const DIRX = tmp
  useDir(tmp)
  const L = []
  const ok = (c, m) => { L.push((c ? '✓ ' : '✗ ') + m); if (!c) process.exitCode = 1 }
  const F = (d = dayOf()) => path.join(DIRX, `事件-${d}.jsonl`)

  ok(EVENT_TYPES.length === 11, 'A 11 类事件齐全')
  ok(EVENT_TYPES.every((t) => typeof t === 'string' && t.includes('.')), 'A 类型命名 <域>.<动作>')
  ok(FIELDS.length === 8, 'A 行格式 8 字段')

  const r1 = appendEvent('card.created', 'T-TEST-001', { actor: '自检', payload: { title: 'x' } })
  ok(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(r1.ts), 'B ts 是秒级 ISO8601 + 偏移（' + r1.ts + '）')
  ok(Object.keys(r1).join(',') === FIELDS.join(','), 'B 字段顺序与规范一致')
  ok(r1.schema_version === SCHEMA_VERSION, 'B schema_version=' + SCHEMA_VERSION)
  ok(!fs.existsSync(path.join(DIRX, '.lock')), 'B 写完立刻删锁')

  // 行数对账
  appendEvent('card.claimed', 'T-TEST-001', { actor: '自检' })
  const cs = counterState()
  ok(cs.added === 2 && cs.base === 0 && cs.actual === 2 && cs.memoryOk !== false, 'C 计数 base+added=实际（' + cs.base + '+' + cs.added + '=' + cs.actual + '）')
  fs.appendFileSync(F(), '{"手工":"插一行"}\n', 'utf8')
  const v1 = verify()
  ok(v1.rows === 3 && v1.memoryOk === false, 'C 外部插行能被对账发现（记忆 2 ≠ 实际 3）')

  // 关账 + 校验
  const cl = closeDay()
  ok(cl.rows === 3 && /^[a-f0-9]{64}$/.test(cl.sha256), 'D 关账写行数 + sha256（' + cl.rows + ' 行）')
  const v2 = verify()
  ok(v2.index && v2.index.rowsOk && v2.index.shaOk, 'D 关账后 sha256 校验通过')
  fs.appendFileSync(F(), '{"手工":"又插一行"}\n', 'utf8')
  const v3 = verify()
  ok(v3.index && v3.index.rowsOk === false && v3.index.shaOk === false, 'D 关账后又改能被抓到')

  // 未知类型拒写
  let threw = ''
  try { appendEvent('card.nope', 'X') } catch (e) { threw = e.message } 
  ok(/未知事件类型/.test(threw), 'E 未知类型拒写（' + threw.slice(0, 24) + '…）')

  // 锁：活着的 pid 不许删
  const lf = path.join(DIRX, '.lock')
  fs.writeFileSync(lf, JSON.stringify({ pid: process.pid, at: Date.now() - 30 * 1000 }), 'utf8')
  let lockErr = ''
  try { acquireLock(300) } catch (e) { lockErr = e.code || e.message }
  ok(lockErr === 'ELOCK' && fs.existsSync(lf), 'F at>10s 但 pid 存活 ⇒ 不删、超时 ELOCK')
  // 锁：死 pid 自愈
  fs.writeFileSync(lf, JSON.stringify({ pid: 999999, at: Date.now() - 30 * 1000 }), 'utf8')
  let healed = false
  try { acquireLock(2000); healed = true; releaseLock() } catch (e) { healed = false }
  ok(healed && !fs.existsSync(lf), 'F 死 pid + at>10s ⇒ 删锁重抢成功')

  // G 统计口径：自测行照数但不计入业务
  appendEvent('wake.failed', 'wk_selftest', { actor: '自检', payload: { test: true, wake_id: 'wk_selftest', card_id: 'T-SELF', err: '样例', tries: 6 } })
  const st = stats()
  ok(st.test >= 1, 'G 统计能识别自测行（test=' + st.test + '）')
  ok(st.counted + st.test + st.bad === st.rows, 'G 行数对得上：计入 ' + st.counted + ' + 自测 ' + st.test + ' + 坏 ' + st.bad + ' = ' + st.rows)
  ok(!(st.byType['wake.failed'] >= 1), 'G 自测行没进 byType（wake.failed=' + (st.byType['wake.failed'] || 0) + '）')
  ok(isTest({ payload: { test: true } }) && !isTest({ payload: {} }) && !isTest({}), 'G isTest 只认 payload.test === true')

  console.log(L.join('\n'))
  console.log(process.exitCode ? '\n✗ 事件自检有失败' : '\n✓ 事件自检全通')
  process.exit(process.exitCode || 0)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  const cmd = argv[0]
  try {
    if (cmd === '记') {
      const type = arg(argv, '类型')
      const ent = arg(argv, '实体')
      let payload = {}
      const pj = arg(argv, 'payload')
      if (pj) { try { payload = JSON.parse(pj) } catch (e) { console.error('✗ --payload 不是合法 JSON：' + pj); process.exit(2) } }
      const rec = appendEvent(type, ent, { correlation_id: arg(argv, '关联'), actor: arg(argv, 'actor'), payload })
      console.log('✓ ' + rec.event_type + ' · ' + rec.entity_id + ' · ' + rec.ts)
    } else if (cmd === '计数') {
      const c = counterState(arg(argv, '日', dayOf()))
      console.log(`当日 ${c.day}：内存 ${c.base}+${c.added}=${c.base + c.added} · 实际 ${c.actual}` + (c.base + c.added === c.actual ? ' ✓' : ' ✗ 不一致'))
      process.exit(c.base + c.added === c.actual ? 0 : 1)
    } else if (cmd === '校验') {
      const day = arg(argv, '日', dayOf())
      const v = verify(day)
      if (!v.exists) { console.log('· ' + day + ' 没有事件文件（白天可以不写）'); process.exit(0) }
      console.log(`· ${day}：${v.rows} 行 · sha256 ${v.sha256.slice(0, 16)}…`)
      if (!v.memoryOk) { console.log(`✗ 行数对不上：内存 ${v.expect} ≠ 实际 ${v.rows}`); process.exit(1) }
      if (v.index) {
        if (!v.index.rowsOk || !v.index.shaOk) { console.log(`✗ 与关账不符：行 ${v.index.rows}/${v.rows} · sha ${v.index.shaOk ? 'ok' : '变了'}`); process.exit(1) }
        console.log('✓ 行数与 sha256 都与关账一致')
      } else {
        console.log('✓ 行数一致（未关账，白天不依赖 _index.json）')
      }
    } else if (cmd === '统计') {
      const day = arg(argv, '日', dayOf())
      const s = stats(day)
      console.log(`· ${s.day}：共 ${s.rows} 行（自测 ${s.test} 行已跳过，坏行 ${s.bad}）· 计入 ${s.counted} 行`)
      const keys = Object.keys(s.byType).sort()
      if (keys.length) console.log('  ' + keys.map((k) => k + '=' + s.byType[k]).join(' · '))
      else console.log('  （没有业务事件）')
    } else if (cmd === '关账') {
      const r = closeDay(arg(argv, '日', dayOf()))
      console.log(`✓ 关账 ${r.day}：${r.rows} 行 · sha256 ${r.sha256.slice(0, 16)}… → ${path.basename(r.file)}`)
    } else if (cmd === '自检') {
      await cmdSelfTest()
    } else {
      console.error('用法：node 工具\\事件.mjs 记|计数|校验|关账|自检 …（字段与 10 类事件见 事件规范.md）')
      process.exit(2)
    }
  } catch (e) {
    console.error('✗ ' + ((e && e.message) || e))
    process.exit(e && e.code === 'ELOCK' ? 3 : 1)
  }
}

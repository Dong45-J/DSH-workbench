#!/usr/bin/env node
// 指标日报：node 工具\指标日报.mjs [--日 2026-12-10] [--json]
// 只读：不写看板、不改事件。口径见 文档\方案-可靠性指标-v1.md 第七节。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readDay, isTest, dayOf } from './事件.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const SHARED = process.env.DSH_SCENE_MEMORY
  ? path.join(process.env.DSH_SCENE_MEMORY, '_共享记忆')
  : path.join(ROOT, '引擎数据', '.dsh', '场景记忆', '_共享记忆')
const BOARD = path.join(SHARED, '看板.json')
const DOCS = path.join(ROOT, '文档')
const FP_CLASSES = ['无卡叫醒', '假回执', '坏格式', '重复叫醒', '误关闭']
const ACK_WINDOW_MS = 30 * 60 * 1000
const DELIVER_TARGET = 0.94

function argv(name, dflt = '') {
  const i = process.argv.indexOf('--' + name)
  if (i >= 0 && i + 1 < process.argv.length && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1]
  return dflt
}
const wantJson = process.argv.includes('--json')
const DAY = argv('日', dayOf())

const pad = (n) => String(n).padStart(2, '0')
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null)
const pctStr = (a, b) => { const v = pct(a, b); return v === null ? 'n/a' : v + '%' }
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null)

function parseTs(s) {
  if (!s || typeof s !== 'string') return null
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/)
  if (!m) return null
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0))
  return isNaN(d.getTime()) ? null : { date: d, hasSec: !!m[6] }
}
function readBoard() {
  try { return JSON.parse(fs.readFileSync(BOARD, 'utf8')) } catch (e) { return null }
}
// 测试卡：显式 test:true、标题带【自测 或 note 写自测卡
function isTestCard(t) {
  if (!t) return false
  if (t.test === true) return true
  if (/【自测|自测卡/.test(String(t.title || '') + String(t.note || ''))) return true
  return false
}
// 回填行：补记脚本补写的（payload.backfill===true），ts 是补记时刻而不是真实发生时刻
// ⇒ 送达/失败事件本身照收（确实发生过），但一切时间类口径（时延）都要排除
function isBackfill(r) { return !!(r && r.payload && r.payload.backfill === true) }
// 需回执 = 有 wake_id 或 ack === '需要'
function needsAck(t) { return !!t.wake_id || t.ack === '需要' }
const CLOSED = new Set(['cancel', 'cancelled', 'blocked', 'block'])

function blockM1() {
  // 采样表：文档\ 下文件名带「采样」的 json（方案文档同目录）
  let file = ''
  try {
    const cands = fs.readdirSync(DOCS).filter((f) => /采样/.test(f) && /\.json$/i.test(f))
    if (cands.length) file = path.join(DOCS, cands.sort()[0])
  } catch (e) { console.error("[降级] 工具/指标日报.mjs:69：" + ((e && e.message) || e)) }
  if (!file) {
    return { state: 'n/a', reason: '没有采样表（文档\\下无 *采样*.json）', rows: [] }
  }
  let raw = null
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) {
    return { state: 'n/a', reason: '采样表解析失败：' + ((e && e.message) || e), rows: [], file }
  }
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw.samples) ? raw.samples : null)
  if (!list) return { state: 'n/a', reason: '采样表里没有 samples 数组', rows: [], file }
  const byPath = new Map()
  for (const s of list) {
    const k = s.path || s.name || '(未命名)'
    const e = byPath.get(k) || { path: k, before: [], after: [] }
    const phase = String(s.phase || '').toLowerCase().indexOf('after') >= 0 || s.phase === '改后' ? 'after' : 'before'
    e[phase].push(s)
    byPath.set(k, e)
  }
  const rows = []
  for (const e of byPath.values()) {
    const pick = (arr) => {
      const clicks = arr.map((x) => num(x.clicks)).filter((x) => x !== null)
      const failed = arr.filter((x) => x.failed === true).length
      const secApprox = arr.filter((x) => num(x.seconds) !== null && x.precision === 'approx').map((x) => num(x.seconds))
      const secInstr = arr.filter((x) => num(x.seconds) !== null && x.precision === 'instrumented').map((x) => num(x.seconds))
      return {
        n: arr.length,
        clicksAvg: clicks.length ? Math.round((clicks.reduce((a, b) => a + b, 0) / clicks.length) * 10) / 10 : null,
        failed,
        failedRate: pct(failed, arr.length),
        secApproxAvg: secApprox.length ? Math.round(secApprox.reduce((a, b) => a + b, 0) / secApprox.length) : null,
        secInstrAvg: secInstr.length ? Math.round(secInstr.reduce((a, b) => a + b, 0) / secInstr.length) : null,
      }
    }
    const b = pick(e.before), a = pick(e.after)
    let verdict = 'n/a'
    if (b.n && a.n) {
      const clickBetter = a.clicksAvg !== null && b.clicksAvg !== null && a.clicksAvg <= b.clicksAvg - 1
      const failBetter = a.failedRate !== null && b.failedRate !== null && a.failedRate < b.failedRate
      const worse = (a.clicksAvg !== null && b.clicksAvg !== null && a.clicksAvg > b.clicksAvg) || (a.failedRate !== null && b.failedRate !== null && a.failedRate > b.failedRate)
      verdict = !worse && (clickBetter || failBetter) ? '达标' : '未达标'
    }
    rows.push({ path: e.path, before: b, after: a, verdict })
  }
  return { state: rows.length ? 'ok' : 'n/a', reason: rows.length ? '' : '采样表为空', rows, file: path.relative(ROOT, file) }
}

function blockM2() {
  const rows = readDay(DAY).filter((r) => !r.__bad)
  const real = rows.filter((r) => !isTest(r))
  const skipped = rows.length - real.length
  // backfill 行：不进时延（ts 是补记时刻）；送达/失败仍计入
  const backfillRows = real.filter(isBackfill)
  const backfillN = backfillRows.length
  const by = (t) => real.filter((r) => r.event_type === t)
  const enq = by('wake.enqueue'), del = by('wake.delivered'), fail = by('wake.failed')
  // 三级配对：wake_id 精确 → 同 file 启发式（标 inferred）→ 未配对
  const enqById = new Map(), enqByFile = new Map()
  for (const e of enq) {
    const id = (e.payload && e.payload.wake_id) || e.correlation_id || e.entity_id
    if (id) enqById.set(id, e)
    const f = e.payload && e.payload.file
    if (f) enqByFile.set(path.basename(String(f)), e)
  }
  let exact = 0, inferred = 0, unpaired = 0
  const pairs = []
  for (const d of del) {
    const id = (d.payload && d.payload.wake_id) || d.correlation_id || ''
    if (id && enqById.has(id)) { exact += 1; pairs.push({ how: 'wake_id', wake_id: id }); continue }
    const f = d.payload && d.payload.file
    const hit = f ? enqByFile.get(path.basename(String(f))) : null
    if (hit) { inferred += 1; pairs.push({ how: 'inferred', wake_id: (hit.payload && hit.payload.wake_id) || '' }); continue }
    unpaired += 1
    pairs.push({ how: 'unpaired', wake_id: id })
  }
  const denom = enq.length
  const ok = exact + inferred
  const deliver = { enqueue: denom, delivered: del.length, pairedExact: exact, pairedInferred: inferred, unpaired, failed: fail.length, rate: pct(ok, denom), target: DELIVER_TARGET, verdict: pct(ok, denom) === null ? 'n/a' : (pct(ok, denom) / 100 >= DELIVER_TARGET ? '达标' : (pct(ok, denom) / 100 < 0.9 ? '低于 90%，连续 2 天要排查' : '低于目标但仍 ≥90%')) }

  // 认领率：当日需回执、未 cancel/block、非测试卡
  const db = readBoard()
  if (!db) return { deliver, claim: { state: 'n/a', reason: '读不到 看板.json' }, latency: { state: 'n/a', reason: '读不到 看板.json', backfillExcluded: backfillN }, skipped, backfill: backfillN }
  const cards = (db.tasks || []).filter((t) => String(t.created || '').startsWith(DAY))
  const pool = cards.filter((t) => needsAck(t) && !CLOSED.has(String(t.state)) && !isTestCard(t))
  let claimedIn = 0
  let secCards = 0
  for (const t of pool) {
    const c = parseTs(t.created), cl = parseTs(t.claimed_at)
    if (c && cl) {
      const dt = cl.date.getTime() - c.date.getTime()
      if (dt >= 0 && dt <= ACK_WINDOW_MS) claimedIn += 1
    }
  }
  for (const t of cards) {
    if (isTestCard(t)) continue
    const d = parseTs(t.dispatched_at || t.created), cl = parseTs(t.claimed_at)
    if (d && cl && d.hasSec && cl.hasSec) secCards += 1
  }
  const claimRate = pct(claimedIn, pool.length)
  return {
    deliver,
    claim: { denominator: pool.length, claimed: claimedIn, rate: claimRate, window: '30 分钟', note: pool.length < 10 ? '单日样本 <10，按方案只看周累计' : '', verdict: claimRate === null ? 'n/a' : (claimRate >= 90 ? '达标' : '未达标') },
    latency: { computable: secCards, total: cards.filter((t) => !isTestCard(t)).length, p50: null, p90: null, unit: '分钟', backfillExcluded: backfillN, note: 'P50/P90 需人工抽测，本脚本不硬算；分钟精度卡不计入可算数' },
    skipped,
    backfill: backfillN,
  }
}

function blockM3() {
  const rows = readDay(DAY).filter((r) => !r.__bad && !isTest(r))
  const counts = { 无卡叫醒: 0, 假回执: 0, 坏格式: 0, 重复叫醒: 0, 误关闭: 0 }
  for (const r of rows) {
    if (r.event_type !== 'guard.false_positive') continue
    const cls = String((r.payload && (r.payload.class || r.payload.fp_class)) || '')
    if (counts[cls] !== undefined) counts[cls] += 1
    else if (cls) counts[cls] = 1
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0)
  return { classes: counts, total, wrongClose: counts['误关闭'] || 0, note: total === 0 ? '当日无登记（0）' : '', source: '事件 guard.false_positive 的 payload.class' }
}

const m1 = blockM1()
const m2 = blockM2()
const m3 = blockM3()
const out = { tool: '指标日报', day: DAY, timezone: '+08:00', m1, m2, m3, notes: [] }
if (m2.deliver && m2.deliver.enqueue === 0) out.notes.push('当日没有 wake.enqueue，M2 送达率 n/a')

if (wantJson) { console.log(JSON.stringify(out, null, 2)); process.exit(0) }

const L = []
L.push(`指标日报 · ${DAY}（+08:00）`)
L.push('· 已跳过自测 ' + (m2.skipped || 0) + ' 行（payload.test===true 不算业务口径）')
L.push('· backfill ' + (m2.backfill || 0) + ' 行已排除时延（payload.backfill===true，ts 是补记时刻）')
if (out.notes.length) L.push('· ' + out.notes.join('；'))
L.push('')
L.push('M1 面板修改效果（PCE）')
if (m1.state === 'n/a') L.push('  n/a — ' + m1.reason)
else {
  L.push('  采样表：' + m1.file)
  for (const r of m1.rows) {
    const f = (x) => x || '-'
    L.push(`  ${r.path}`)
    L.push(`    改前 n=${r.before.n} clicks=${f(r.before.clicksAvg)} failed=${r.before.failed}/${r.before.n} seconds≈${f(r.before.secApproxAvg)}(approx)`)
    L.push(`    改后 n=${r.after.n} clicks=${f(r.after.clicksAvg)} failed=${r.after.failed}/${r.after.n} seconds≈${f(r.after.secInstrAvg || r.after.secApproxAvg)}(${r.after.secInstrAvg ? 'instrumented' : 'approx'}) → ${r.verdict}`)
  }
}
L.push('')
L.push('M2 叫醒效果（WE）')
const d = m2.deliver
L.push(`  送达率：${d.pairedExact + d.pairedInferred}/${d.enqueue} = ${pctStr(d.pairedExact + d.pairedInferred, d.enqueue)}（精确 ${d.pairedExact} · 启发式 ${d.pairedInferred} · 未配对 ${d.unpaired} · 失败 ${d.failed}）→ ${d.verdict}`)
if (m2.claim.state === 'n/a') L.push('  认领率：n/a — ' + m2.claim.reason)
else L.push(`  认领率：${m2.claim.claimed}/${m2.claim.denominator} = ${m2.claim.rate === null ? 'n/a' : m2.claim.rate + '%'}（${m2.claim.window}内${m2.claim.note ? '，' + m2.claim.note : ''}）→ ${m2.claim.verdict}`)
if (m2.latency.state === 'n/a') L.push('  时延：n/a — ' + m2.latency.reason)
else L.push(`  时延：可算 ${m2.latency.computable}/${m2.latency.total} 张 · P50 n/a · P90 n/a（${m2.latency.note}）`)
L.push('')
L.push('M3 误判（FPG）')
L.push('  ' + FP_CLASSES.map((k) => k + '=' + (m3.classes[k] || 0)).join(' · ') + ` · 合计 ${m3.total} · 误关 ${m3.wrongClose}`)
if (m3.note) L.push('  ' + m3.note)
console.log(L.join('\n'))

#!/usr/bin/env node
/**
 * 进化度量 —— 只读 看板.json + 事件 jsonl，算「我们有没有变好」的三个率。
 *
 * 用法：
 *   node 工具\进化度量.mjs                    # 最近 7 天
 *   node 工具\进化度量.mjs --since 2026-12-01 # 从某天起
 *   node 工具\进化度量.mjs --json             # 机器可读
 *   node 工具\进化度量.mjs --md               # markdown 表
 *   node 工具\进化度量.mjs 自检               # 自测（临时目录，不碰真库）
 *
 * 口径（都在输出里写明，不硬凑）：
 *   返工率      = 带「退回：」痕迹的卡 / 窗口内完成的卡
 *                  （事件流目前没有 card.returned 这类事件，退回只会往 note 追加「退回：…」，
 *                    所以只能从 note 认；以后有事件了改一行就好）
 *   假完成率    = done 且 无 artifacts 且 note 无「自测/证据」字样 的卡 / done 卡
 *   一次验收通过率 = 已验收(verified_at)且 note 无「退回」的卡 / 已验收卡
 *
 * 只读：除临时自检目录外不写任何文件。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { readDay, dayOf } from './事件.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const MEM = process.env.DSH_SCENE_MEMORY
  ? path.resolve(ROOT, process.env.DSH_SCENE_MEMORY)
  : path.join(ROOT, '引擎数据', '.dsh', '场景记忆')
const SHARED = path.join(MEM, '_共享记忆')
const BOARD = path.join(SHARED, '看板.json')

const argv = process.argv.slice(2)
const has = (k) => argv.includes('--' + k) || argv.includes(k)
function arg(k, dflt) {
  const i = argv.findIndex((a) => a === '--' + k || a === k)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt
}
const D2 = (n) => String(n).padStart(2, '0')

// 老卡（没有 returns 字段）只能看 note：必须「段首」才算真退回——note 里引述「…note『退回：』认」这种
// 解释性文字不算（T-20261211-155 退回 R1）。
const SEG_REWORK_RE = /(?:^|[；;])\s*退回[:：]/
const EVIDENCE_RE = /自测[:：]|证据[:：]|自测\s*\/|三行输出/

/** 这张卡被退回过的记录：结构化 returns 优先，没有该字段的老卡退回按段首「退回：」认 */
function returnsOf(t) {
  if (Array.isArray(t.returns)) return t.returns
  return SEG_REWORK_RE.test(String(t.note || '')) ? [{ legacy: true }] : []
}
function hasReturn(t) { return returnsOf(t).length > 0 }

function loadTasks() {
  try {
    const db = JSON.parse(fs.readFileSync(BOARD, 'utf8'))
    return Array.isArray(db.tasks) ? db.tasks : []
  } catch (e) {
    return []
  }
}

/** 窗口：默认最近 7 天（含今天） */
function windowRange() {
  const since = arg('since', '')
  const until = arg('until', dayOf())
  if (since) return { since, until }
  const d = new Date()
  d.setDate(d.getDate() - 6)
  return { since: dayOf(d), until }
}

function dayOfTask(t) {
  const s = String(t.verified_at || t.updated || t.created || '')
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s)
  return m ? m[1] : ''
}

/** 事件流里按窗口内的日历天数读（读不到就当 0，不报错） */
function eventStats(range) {
  const byType = {}
  let rows = 0, bad = 0, test = 0
  let d = new Date(range.since + 'T00:00:00')
  const end = new Date(range.until + 'T00:00:00')
  for (let guard = 0; guard < 400 && d <= end; guard++) {
    let recs = []
    try { recs = readDay(dayOf(d)) } catch (e) { recs = [] }
    for (const r of recs) {
      if (r.__bad) { bad++; continue }
      if (r.payload && r.payload.test === true) { test++; continue }
      rows++
      byType[r.event_type] = (byType[r.event_type] || 0) + 1
    }
    d.setDate(d.getDate() + 1)
  }
  return { rows, bad, test, byType }
}

function compute(range) {
  const all = loadTasks()
  const inWin = all.filter((t) => {
    const day = dayOfTask(t)
    return day && day >= range.since && day <= range.until
  })
  const done = inWin.filter((t) => t.state === 'done')
  const reworkCards = done.filter(hasReturn)
  const fake = done.filter((t) => {
    const arts = Array.isArray(t.artifacts) ? t.artifacts : []
    return arts.length === 0 && !EVIDENCE_RE.test(String(t.note || ''))
  })
  const verified = inWin.filter((t) => !!t.verified_at)
  const firstPass = verified.filter((t) => !hasReturn(t))

  const rate = (a, b) => (b ? Number(((a / b) * 100).toFixed(1)) : null)
  return {
    window: range,
    totals: { tasks: all.length, inWindow: inWin.length, done: done.length, verified: verified.length },
    rework: {
      rate: rate(reworkCards.length, done.length),
      count: reworkCards.length,
      denom: done.length,
      basis: '有退回记录的完成卡 / 窗口内完成卡（结构化 returns 优先；老卡退回按段首「退回：」认，引述不算）',
      ids: reworkCards.map((t) => t.id),
    },
    fakeDone: {
      rate: rate(fake.length, done.length),
      count: fake.length,
      denom: done.length,
      basis: 'done 且无 artifacts 且 note 无「自测/证据」/ 窗口内完成卡',
      ids: fake.map((t) => t.id),
    },
    firstPass: {
      rate: rate(firstPass.length, verified.length),
      count: firstPass.length,
      denom: verified.length,
      basis: '已验收且没有退回记录 / 窗口内已验收卡（同上口径）',
      ids: firstPass.map((t) => t.id),
    },
    events: eventStats(range),
    generated_by: '进化度量 v1',
  }
}

function md(r) {
  const L = []
  const pct = (v) => (v === null ? 'n/a' : v + '%')
  L.push('# 进化度量 · ' + r.window.since + ' ~ ' + r.window.until)
  L.push('')
  L.push('| 指标 | 数值 | 分子/分母 | 口径 |')
  L.push('|---|---|---|---|')
  L.push('| 返工率 | ' + pct(r.rework.rate) + ' | ' + r.rework.count + '/' + r.rework.denom + ' | ' + r.rework.basis + ' |')
  L.push('| 假完成率 | ' + pct(r.fakeDone.rate) + ' | ' + r.fakeDone.count + '/' + r.fakeDone.denom + ' | ' + r.fakeDone.basis + ' |')
  L.push('| 一次验收通过率 | ' + pct(r.firstPass.rate) + ' | ' + r.firstPass.count + '/' + r.firstPass.denom + ' | ' + r.firstPass.basis + ' |')
  L.push('')
  L.push('窗口内：任务 ' + r.totals.inWindow + ' 张（全库 ' + r.totals.tasks + '）、done ' + r.totals.done + '、已验收 ' + r.totals.verified + '；事件 ' + r.events.rows + ' 行（自测 ' + r.events.test + '、坏行 ' + r.events.bad + '）。')
  const types = Object.keys(r.events.byType).sort()
  if (types.length) L.push('', '事件分布：' + types.map((k) => k + '=' + r.events.byType[k]).join(' · '))
  return L.join('\n')
}

function human(r) {
  const pct = (v) => (v === null ? 'n/a' : v + '%')
  const L = []
  L.push('进化度量 · ' + r.window.since + ' ~ ' + r.window.until + '（只读 看板.json + 事件流）')
  L.push('  返工率        ' + pct(r.rework.rate) + '  (' + r.rework.count + '/' + r.rework.denom + ')  ' + r.rework.basis)
  L.push('  假完成率      ' + pct(r.fakeDone.rate) + '  (' + r.fakeDone.count + '/' + r.fakeDone.denom + ')  ' + r.fakeDone.basis)
  L.push('  一次验收通过率 ' + pct(r.firstPass.rate) + '  (' + r.firstPass.count + '/' + r.firstPass.denom + ')  ' + r.firstPass.basis)
  L.push('  窗口内 done ' + r.totals.done + ' / 已验收 ' + r.totals.verified + ' / 任务 ' + r.totals.inWindow + '（全库 ' + r.totals.tasks + '）')
  L.push('  事件 ' + r.events.rows + ' 行（自测 ' + r.events.test + ' 已跳过，坏行 ' + r.events.bad + '）')
  if (r.rework.ids.length) L.push('  退回过的卡：' + r.rework.ids.join(' '))
  if (r.fakeDone.ids.length) L.push('  疑似假完成：' + r.fakeDone.ids.join(' '))
  return L.join('\n')
}

// ---------- 自检 ----------
function selfTest() {
  let pass = 0, fail = 0
  const ok = (cond, name, extra) => {
    if (cond) { pass++; console.log('  ✓ ' + name) } else { fail++; console.log('  ✗ ' + name + (extra ? ' :: ' + extra : '')) }
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-'))
  const mem = path.join(tmp, '场景记忆')
  fs.mkdirSync(path.join(mem, '_共享记忆', '事件'), { recursive: true })
  const tasks = [
    { id: 'T-A', state: 'done', note: '自测：跑了', artifacts: ['a.png'], verified_at: '2026-12-11T10:00:00+08:00', updated: '2026-12-11T10:00:00+08:00', returns: [] },
    { id: 'T-B', state: 'done', note: '随便写写', artifacts: [], verified_at: '2026-12-11T11:00:00+08:00', updated: '2026-12-11T11:00:00+08:00' },
    { id: 'T-C', state: 'done', note: '退回：口径不对；自测：补跑了', artifacts: ['c.png'], verified_at: '2026-12-11T12:00:00+08:00', updated: '2026-12-11T12:00:00+08:00', returns: [{ at: '2026-12-11T12:00:00+08:00', by: '自我复盘', note: '口径不对' }] },
    // note 里「引述」退回：四个字（前面不是段首/分号），不是真退回 —— 不许计数
    { id: 'T-F', state: 'done', note: '自测：跑了；口径说明：只能从 note『退回：』这几个字认', artifacts: ['f.png'], verified_at: '2026-12-11T13:00:00+08:00', updated: '2026-12-11T13:00:00+08:00' },
    { id: 'T-D', state: 'doing', note: '在干', updated: '2026-12-11T09:00:00+08:00' },
    { id: 'T-E', state: 'done', note: '证据：截图在附件', artifacts: [], verified_at: '', updated: '2026-11-01T09:00:00+08:00' },
  ]
  fs.writeFileSync(path.join(mem, '_共享记忆', '看板.json'), JSON.stringify({ tasks }, null, 1), 'utf8')
  fs.writeFileSync(path.join(mem, '_共享记忆', '事件', '事件-2026-12-11.jsonl'), [
    JSON.stringify({ event_type: 'card.created', payload: {} }),
    JSON.stringify({ event_type: 'card.created', payload: { test: true } }),
    'not json',
  ].join('\n') + '\n', 'utf8')

  const boardMtime = fs.statSync(path.join(mem, '_共享记忆', '看板.json')).mtimeMs
  const r = computeWith(mem, { since: '2026-12-01', until: '2026-12-11' })
  ok(r.rework.count === 1 && r.rework.denom === 4, '返工：1/4（只认 T-C 的 returns；T-F 引述「退回：」不算）', JSON.stringify(r.rework))
  ok(r.rework.ids.join() === 'T-C' && r.rework.ids.indexOf('T-F') < 0, '引述「退回：」的卡没被算成返工', JSON.stringify(r.rework.ids))
  ok(r.rework.rate === 25, '返工率 25%（1/4）', String(r.rework.rate))
  ok(r.fakeDone.count === 1 && r.fakeDone.ids[0] === 'T-B', '假完成只抓 T-B（无产物且无自测/证据）', JSON.stringify(r.fakeDone.ids))
  ok(r.firstPass.count === 3 && r.firstPass.denom === 4, '一次验收通过 3/4（只有 T-C 退回修正过）', JSON.stringify(r.firstPass))
  ok(r.fakeDone.ids.indexOf('T-E') < 0, '窗口外（11-01）的卡不进统计')
  ok(r.events.rows === 1 && r.events.test === 1 && r.events.bad === 1, '事件统计：业务 1 / 自测 1 / 坏行 1', JSON.stringify(r.events))
  ok(fs.statSync(path.join(mem, '_共享记忆', '看板.json')).mtimeMs === boardMtime, '只读：看板.json mtime 没变')
  const j = JSON.parse(JSON.stringify(r))
  ok(j.rework && j.fakeDone && j.firstPass, '--json 结构有三个率')
  const m = md(r)
  ok(/进化度量 · 2026-12-01 ~ 2026-12-11/.test(m) && /\| 返工率 \| 25% \|/.test(m), '--md 输出表头与数值', m.split('\n').slice(0, 4).join(' / '))
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch (e) { console.error("[降级] 工具/进化度量.mjs:216：" + ((e && e.message) || e)) }
  console.log('\n' + (fail ? '✗ ' : '✓ ') + '进化度量自检 ' + (pass + fail) + ' 项：通过 ' + pass + '，失败 ' + fail)
  process.exit(fail ? 1 : 0)
}

/** 自检用：指定记忆目录算一遍（不依赖进程里的 MEM 常量） */
function computeWith(mem, range) {
  const board = path.join(mem, '_共享记忆', '看板.json')
  const all = JSON.parse(fs.readFileSync(board, 'utf8')).tasks
  const inWin = all.filter((t) => {
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(t.verified_at || t.updated || t.created || ''))
    const day = m ? m[1] : ''
    return day && day >= range.since && day <= range.until
  })
  const done = inWin.filter((t) => t.state === 'done')
  const reworkCards = done.filter(hasReturn)
  const fake = done.filter((t) => (Array.isArray(t.artifacts) ? t.artifacts : []).length === 0 && !EVIDENCE_RE.test(String(t.note || '')))
  const verified = inWin.filter((t) => !!t.verified_at)
  const firstPass = verified.filter((t) => !hasReturn(t))
  const rate = (a, b) => (b ? Number(((a / b) * 100).toFixed(1)) : null)
  return {
    window: range,
    totals: { tasks: all.length, inWindow: inWin.length, done: done.length, verified: verified.length },
    rework: { rate: rate(reworkCards.length, done.length), count: reworkCards.length, denom: done.length, basis: '有退回记录 / 完成卡（returns 优先，老卡按段首「退回：」认）', ids: reworkCards.map((t) => t.id) },
    fakeDone: { rate: rate(fake.length, done.length), count: fake.length, denom: done.length, basis: '无 artifacts 且 note 无自测/证据 / 完成卡', ids: fake.map((t) => t.id) },
    firstPass: { rate: rate(firstPass.length, verified.length), count: firstPass.length, denom: verified.length, basis: '已验收且无退回记录 / 已验收卡', ids: firstPass.map((t) => t.id) },
    events: (() => {
      const byType = {}; let rows = 0, bad = 0, test = 0
      const dir = path.join(mem, '_共享记忆', '事件')
      let files = []
      try { files = fs.readdirSync(dir).filter((f) => /^事件-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)) } catch (e) { files = [] }
      for (const f of files) {
        const day = f.slice(3, 13)
        if (day < range.since || day > range.until) continue
        for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
          if (!line.trim()) continue
          let r
          try { r = JSON.parse(line) } catch (e) { bad++; continue }
          if (!r.event_type) { bad++; continue }
          if (r.payload && r.payload.test === true) { test++; continue }
          rows++; byType[r.event_type] = (byType[r.event_type] || 0) + 1
        }
      }
      return { rows, bad, test, byType }
    })(),
    generated_by: '进化度量 v1',
  }
}

if (has('自检') || has('selftest')) selfTest()

const range = windowRange()
if (range.since > range.until) { console.error('✗ --since 比 --until 晚'); process.exit(1) }
const r = compute(range)
if (has('json')) console.log(JSON.stringify(r, null, 1))
else if (has('md')) console.log(md(r))
else console.log(human(r))
#!/usr/bin/env node
/**
 * 每周复盘.mjs —— 自我进化的「固定节拍」：一条命令产出一份周报。
 *
 * 用法：
 *   node 工具\每周复盘.mjs                # 最近 7 天，写周报到 自我复盘\周报\
 *   node 工具\每周复盘.mjs --days 14
 *   node 工具\每周复盘.mjs --叫醒         # 写周报并经叫醒队列提醒 自我复盘（固定节拍计划任务用）
 *   node 工具\每周复盘.mjs --json          # 机器可读（不写文件）
 *   node 工具\每周复盘.mjs --no-冒烟        # 跳过冒烟测试集（T-281 P6）
 *
 * 做的事（只读采集，只写 自我复盘\周报\ 下的一份 md）：
 *   1. 调 进化度量.mjs --json → 返工率 / 假完成率 / 一次验收通过率
 *   2. 调 学习笔记-目录.mjs --digest --days N → 近 N 天新增/修改篇数与条目
 *   3. 读 看板.json → 窗口内带 returns 的卡 → 最多 1 条「候选规矩」（等宿主点头，不自动写宪法）
 *   4. 检查 自我复盘 记忆主文件是否超 25 KB 红线
 *   5. 分段时间账（T-280 P1）：窗口内 done 卡三段分布 + 瓶颈段（与 看板.mjs stage-report 同口径）
 *   6. 带证据验收占比（T-280 P3）：窗口内已验收卡 note 含「验收证据：」的比例
 *   7. 绑定过期提醒（T-280 P4）：场景记忆.mjs check --all 里 ✗ 的场景列出来
 *   8. 冒烟测试集（T-281 P6）：周报前跑 工具\tests\run-all.mjs（--no-冒烟 跳过），结果进第七节
 *   9. 按项目（T-281 P7）：卡按 proj 聚合 + 登记表校验，结果进第六节
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { scenes } from './场景别名.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const MEM = process.env.DSH_SCENE_MEMORY || path.join(ROOT, '引擎数据', '.dsh', '场景记忆')
const SHARED = path.join(MEM, '_共享记忆')
const BOARD = path.join(SHARED, '看板.json')

const argv = process.argv.slice(2)
const has = (k) => argv.includes('--' + k) || argv.includes(k)
function arg(k, dflt) {
  const i = argv.findIndex((a) => a === '--' + k || a === k)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt
}
const DAYS = Math.max(1, Number(arg('days', 7)) || 7)
const asJson = has('json')
const wantWake = has('叫醒')
const p2 = (n) => String(n).padStart(2, '0')
const d2s = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
const now = new Date()
const until = d2s(now)
const sinceDate = new Date(now.getTime() - (DAYS - 1) * 86400000)
const since = d2s(sinceDate)

function runNode(script, args) {
  const r = spawnSync(process.execPath, [path.join(HERE, script), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000, env: process.env,
  })
  if (r.error) return { ok: false, error: r.error.message, stdout: '', stderr: '' }
  return { ok: r.status === 0, error: r.status === 0 ? '' : `exit ${r.status}`, stdout: r.stdout || '', stderr: r.stderr || '' }
}

// T-281 P6：run-all 要跑多套冒烟（每套起多个进程，套数由 tests 目录动态发现，见 run-all.mjs），60s 不够，单独给 300s
function runNodeLong(script, args, timeoutMs) {
  const r = spawnSync(process.execPath, [path.join(HERE, script), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: timeoutMs || 300000, env: process.env,
  })
  if (r.error) return { ok: false, error: r.error.message, stdout: '', stderr: '', status: null }
  return { ok: r.status === 0, error: r.status === 0 ? '' : `exit ${r.status}`, stdout: r.stdout || '', stderr: r.stderr || '', status: r.status }
}

// 1) 进化度量
const met = runNode('进化度量.mjs', ['--json', '--since', since])
let metrics = null
try { metrics = JSON.parse(met.stdout) } catch (e) { metrics = null }

// 2) 学习 digest
const dig = runNode('学习笔记-目录.mjs', ['--digest', '--days', String(DAYS)])
const digText = dig.stdout || dig.stderr || ''
const added = (digText.match(/（(\d+) 篇）/) || [])[1] || null

// 3) 返工卡与候选规矩
let returns = []
try {
  const db = JSON.parse(fs.readFileSync(BOARD, 'utf8'))
  const sinceMs = new Date(since + 'T00:00:00').getTime()
  for (const t of db.tasks || []) {
    if (!Array.isArray(t.returns)) continue
    for (const r of t.returns) {
      const at = new Date(r.at || 0).getTime()
      if (at >= sinceMs) returns.push({ id: t.id, at: r.at, by: r.by, note: r.note, kind: r.kind })
    }
  }
  returns.sort((a, b) => String(b.at).localeCompare(String(a.at)))
} catch (e) { console.error("[降级] 工具/每周复盘.mjs:76：" + ((e && e.message) || e)) }
const latest = returns[0]
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 80)
// 2026-12-16 T-20261216-275：候选规矩必须可追溯——没有来源证据就不生成候选
const candidate = latest && latest.id && String(latest.note || '').trim()
  ? {
      from: latest.id,
      source: {
        card: latest.id,
        at: latest.at || '',
        by: latest.by || '未署名',
        kind: latest.kind || '',
        quote: oneLine(latest.note),
      },
      rule: `把「${oneLine(latest.note)}」这类返工记成检查项，写进对应 SKILL/宪法才生效。`,
      status: '候选·待宿主验证（不自动生效）',
    }
  : null

// 4) 记忆红线
const memFile = path.join(MEM, '自我复盘', '场景私有记忆.md')
let memBytes = null
try { memBytes = fs.statSync(memFile).size } catch (e) { console.error("[降级] 工具/每周复盘.mjs:98：" + ((e && e.message) || e)) }
const REDLINE = 25 * 1024
const memOver = memBytes != null && memBytes > REDLINE

// 5) 分段时间账（T-280 P1，2026-12-19 派单 自我复盘→命令）：与 看板.mjs stage-report v1 同口径；窗口 = closed_at 在本期的 done 卡
const winStart = new Date(since + 'T00:00:00').getTime()
const winEnd = now.getTime()
const segMin = (a, b) => {
  if (!a || !b) return null
  const ta = Date.parse(a), tb = Date.parse(b)
  return Number.isFinite(ta) && Number.isFinite(tb) ? Math.max(0, Math.round((tb - ta) / 60000)) : null
}
const statOf = (arr) => {
  const v = arr.filter((x) => x != null).sort((x, y) => x - y)
  if (!v.length) return { n: 0, miss: arr.length, p50: null, p90: null }
  const p50 = v.length % 2 ? v[(v.length - 1) / 2] : Math.round((v[v.length / 2 - 1] + v[v.length / 2]) / 2)
  const p90 = v[Math.max(0, Math.ceil(0.9 * v.length) - 1)]
  return { n: v.length, miss: arr.length - v.length, p50, p90 }
}
let allTasks = []
try { allTasks = JSON.parse(fs.readFileSync(BOARD, 'utf8')).tasks || [] } catch (e) { console.error("[降级] 工具/每周复盘.mjs:113：" + ((e && e.message) || e)) }
const winDone = allTasks.filter((t) => t.state === 'done' && t.closed_at && Date.parse(t.closed_at) >= winStart && Date.parse(t.closed_at) <= winEnd)
const stageRows = winDone.map((t) => ({
  id: t.id, title: String(t.title || '').replace(/\s+/g, ' ').slice(0, 24),
  s1: segMin(t.created, t.accepted_at || t.claimed_at),
  s2: segMin(t.claimed_at, t.closed_at),
  s3: segMin(t.closed_at, t.verified_at),
}))
const segments = {
  dispatch: statOf(stageRows.map((r) => r.s1)),
  execute: statOf(stageRows.map((r) => r.s2)),
  accept: statOf(stageRows.map((r) => r.s3)),
}
let bottleneck = '数据不足'
{
  let best = null
  for (const k of ['dispatch', 'execute', 'accept']) {
    const s = segments[k]
    if (s.n > 0 && (best == null || s.p50 > segments[best].p50)) best = k
  }
  if (best) bottleneck = { dispatch: '派单段', execute: '执行段', accept: '验收段' }[best]
}
const slowest3 = stageRows
  .map((r) => ({ ...r, total: (r.s1 || 0) + (r.s2 || 0) + (r.s3 || 0) }))
  .sort((a, b) => b.total - a.total)
  .slice(0, 3)

// 6) 带证据验收占比（T-280 P3）：窗口内已验收卡里 note 含「验收证据：」的比例
const winVer = allTasks.filter((t) => t.verified_at && Date.parse(t.verified_at) >= winStart && Date.parse(t.verified_at) <= winEnd)
const winVerEv = winVer.filter((t) => /验收证据[：:]/.test(String(t.note || '')))
const evRate = winVer.length ? Math.round((winVerEv.length / winVer.length) * 100) : null

// 7) 绑定过期提醒（T-280 P4）：场景记忆.mjs check --all 里 ✗ 的场景（绑定过期/停滞等）列出来
let bindFailed = []
{
  const r = runNode('场景记忆.mjs', ['check', '--all'])
  for (const line of ((r.stdout || '') + '\n' + (r.stderr || '')).split(/\r?\n/)) {
    const m = /^([^\s：]+)：✗/.exec(line.trim())
    if (m && !bindFailed.includes(m[1])) bindFailed.push(m[1])
  }
}

// 8) 冒烟测试集（T-281 P6）：周报前跑 tools\tests\run-all.mjs（--no-冒烟 跳过）；明细读 tests\last-run.json
let smoke = { ran: false }
if (!has('no-冒烟')) {
  const r = runNodeLong('tests/run-all.mjs', [], 300000)
  let lr = null
  try { lr = JSON.parse(fs.readFileSync(path.join(HERE, 'tests', 'last-run.json'), 'utf8')) } catch (e) { lr = null }
  const results = lr && Array.isArray(lr.results) ? lr.results : []
  smoke = {
    ran: true, ok: r.ok, exitCode: r.status, error: r.error || '',
    at: (lr && lr.at) || '', total: results.length,
    failed: results.filter((x) => !x.ok).map((x) => x.script),
  }
}

// 9) 按项目（T-281 P7）：卡按 proj 聚合（卡数/活卡/状态分布/spent 合计）+ 登记表校验（只警告不做硬外键）
let byProject = null
{
  try {
    // 2026-12-20 命令（T-281 DoD④）：登记表缺失/读坏不再整段跳过——按空登记表聚合，
    // 「按项目」照样报未挂 proj 活卡数，JSON 的 byProject 不再是 null。
    let reg = null
    try { reg = JSON.parse(fs.readFileSync(path.join(SHARED, '项目清单.json'), 'utf8').replace(/^\uFEFF/, '')) } catch (e) { /* 按空登记表算 */ }
    if (!reg || typeof reg !== 'object' || Array.isArray(reg)) reg = { projects: {} }
    const LIVE = ['todo', 'doing', 'wait', 'block']
    const rows = Object.keys(reg.projects || {}).map((nm) => {
      const cards = allTasks.filter((t) => String(t.proj || '') === nm)
      const byState = {}
      let spentSum = 0
      for (const t of cards) { byState[t.state] = (byState[t.state] || 0) + 1; spentSum += Number(t.spent) || 0 }
      return { name: nm, cards: cards.length, live: cards.filter((t) => LIVE.includes(t.state)).length, byState, spentSum, ids: cards.filter((t) => LIVE.includes(t.state)).map((t) => t.id).slice(0, 5) }
    }).filter((r) => r.cards > 0)
    const unregistered = [...new Set(allTasks.map((t) => String(t.proj || '')).filter((p) => p && !(reg.projects || {})[p]))]
    const noProj = allTasks.filter((t) => !t.proj && LIVE.includes(t.state)).length
    byProject = { rows, unregistered, noProj }
  } catch (e) { byProject = null }
}
const smokeLine = () => (!smoke.ran ? '--no-冒烟 跳过'
  : smoke.ok ? `✓ run-all 全绿（${smoke.total}/${smoke.total}${smoke.at ? ' · ' + smoke.at : ''}）`
  : `⚠️ run-all 报红${smoke.failed.length ? '：' + smoke.failed.join('、') : '（明细见 工具\\tests\\last-run.json）'}`)

const result = {
  window: { since, until, days: DAYS },
  generatedAt: new Date().toISOString(),
  metrics: metrics ? {
    rework: metrics.rework, fakeDone: metrics.fakeDone, firstPass: metrics.firstPass, totals: metrics.totals,
  } : null,
  metricsError: metrics ? '' : (met.error || 'parse failed'),
  digest: { ok: dig.ok, added, text: digText },
  returns,
  candidate,
  memory: { bytes: memBytes, redline: REDLINE, over: memOver },
  stages: { windowDone: winDone.length, segments, bottleneck, slowest: slowest3 },
  evidence: { verified: winVer.length, withEvidence: winVerEv.length, rate: evRate },
  binding: { failed: bindFailed },
  smoke,
  byProject,
}

if (asJson) {
  console.log(JSON.stringify(result, null, 1))
  process.exit(0)
}

const L = []
L.push(`# 自我复盘 · 周报 ${until}`)
L.push(`窗口：${since} ~ ${until}（近 ${DAYS} 天） · 生成：${new Date().toLocaleString('zh-CN', { hour12: false })}`)
L.push(`> 只读采集（进化度量 / 学习 digest / 看板.json）；本文件只作记录，规矩要宿主点头才生效。`)
L.push('')
L.push('## 一、进化度量')
if (metrics) {
  L.push(`- 返工率 ${metrics.rework.rate ?? 'n/a'}% (${metrics.rework.count}/${metrics.rework.denom})${metrics.rework.ids?.length ? ' · ' + metrics.rework.ids.join('、') : ''}`)
  L.push(`- 假完成率 ${metrics.fakeDone.rate ?? 'n/a'}% (${metrics.fakeDone.count}/${metrics.fakeDone.denom})`)
  L.push(`- 一次验收通过率 ${metrics.firstPass.rate ?? 'n/a'}% (${metrics.firstPass.count}/${metrics.firstPass.denom})`)
  L.push(`- 窗口内 done ${metrics.totals.done} / 已验收 ${metrics.totals.verified} / 任务 ${metrics.totals.tasks}`)
} else {
  L.push(`- （采集失败：${result.metricsError}）`)
}
L.push(`- 带证据验收（T-280 P3）：${evRate == null ? '窗口内无已验收卡' : `${evRate}%（${winVerEv.length}/${winVer.length}）· 口径：已验收卡 note 含「验收证据：」的占比`}`)
L.push('')
L.push('## 二、学习 digest')
if (dig.ok || added) {
  L.push(`- 近 ${DAYS} 天新增/修改：${added ?? '?'} 篇`)
  const lines = digText.split(/\r?\n/).filter((l) => /^\s+- \d{4}-\d{2}-\d{2} /.test(l)).slice(0, 8)
  for (const l of lines) L.push('  ' + l.trim())
} else {
  L.push(`- （digest 采集失败：${dig.error || 'no output'}）`)
}
L.push('')
L.push('## 三、返工与候选规矩（等宿主点头）')
if (returns.length) {
  for (const r of returns.slice(0, 5)) L.push(`- 退回 ${r.id}（${r.at} · ${r.by || '未署名'}）：${oneLine(r.note)}`)
  if (candidate) {
    L.push(`- 候选规矩：${candidate.rule}`)
    L.push(`  - 来源：${candidate.source.card} · ${candidate.source.at} · ${candidate.source.by} · ${candidate.source.kind || '退回'} · 回执片段「${candidate.source.quote}」`)
    L.push(`  - 状态：${candidate.status}`)
  } else {
    L.push('- 窗口内有退回记录，但缺少卡号/回执片段等来源证据，不生成候选规矩。')
  }
} else {
  L.push('- 窗口内无退回记录，无候选规矩。')
}
L.push('')
L.push('## 四、红线检查')
L.push(`- 自我复盘记忆主文件：${memBytes ?? '?'} B（红线 ${REDLINE} B）${memOver ? ' → ⚠️ 超线，需要把旧段搬进归档留指针' : ' → ✓ 未超线'}`)
L.push(`- 场景绑定检查（check --all）：${bindFailed.length ? `⚠️ ${bindFailed.length} 个场景 ✗（可能绑定过期/停滞）：${bindFailed.join('、')} → 跑 node 工具\\场景记忆.mjs bind --场景 <名> --session <会话id> 对齐并重盖（多面板加 --panel）` : '✓ 全部场景通过'}`)
L.push('')
L.push('## 五、分段时间账（T-280 P1 · 与 看板.mjs stage-report 同口径）')
if (winDone.length) {
  const fmt = (s) => (s.n ? `n=${s.n} 缺${s.miss} p50=${s.p50 == null ? '缺' : s.p50 + ' 分'} p90=${s.p90 == null ? '缺' : s.p90 + ' 分'}` : `无数据（${s.miss} 张全缺）`)
  L.push(`- 窗口内完成卡（closed_at 在本期）：${winDone.length} 张`)
  L.push(`- 派单段 created→接单：${fmt(segments.dispatch)}`)
  L.push(`- 执行段 认领→done：${fmt(segments.execute)}`)
  L.push(`- 验收段 done→verified：${fmt(segments.accept)}`)
  L.push(`- 瓶颈段：${bottleneck}`)
  if (slowest3.length) L.push('- 最慢 3 卡：' + slowest3.map((r) => `${r.id}（${r.title}）共 ${r.total} 分`).join('；'))
} else {
  L.push('- 窗口内无完成卡。')
}
L.push('')
L.push('## 六、按项目（T-281 P7）')
if (!byProject) {
  L.push('- （没有 _共享记忆\\项目清单.json 登记表，本节跳过）')
} else if (!byProject.rows.length && !byProject.unregistered.length && !byProject.noProj) {
  L.push('- （当前没有卡挂 proj）')
} else {
  for (const r of byProject.rows) {
    const st = Object.keys(r.byState).map((k) => `${k} ${r.byState[k]}`).join(' / ')
    L.push(`- 【${r.name}】卡 ${r.cards}（活 ${r.live}：${st}）· spent 合计 ${r.spentSum} 分${r.ids.length ? ' · ' + r.ids.join('、') : ''}`)
  }
  if (byProject.unregistered.length) L.push(`- ⚠️ 卡上 proj 未登记：${byProject.unregistered.join('、')}（项目清单.mjs 登记 --项目 <名> 补登记）`)
  L.push(`- 未挂 proj 的活卡：${byProject.noProj} 张（挂法：看板.mjs 建 --proj <名> 或 挂proj --id <卡号> --proj <名>）`)
}
L.push('')
L.push('## 七、冒烟测试集（T-281 P6）')
L.push(`- ${smokeLine()}`)
L.push('')
L.push('## 八、下一步')
if (memOver) L.push('- [ ] 记忆超线：搬旧段进归档留指针')
if (candidate) L.push('- [ ] 候选规矩：宿主点头后，按宪法第九条交「命令」走流程')
if (bindFailed.length) L.push(`- [ ] 绑定过期：跑 bind 对齐并重盖 ${bindFailed.join('、')}`)
if (smoke.ran && !smoke.ok) L.push('- [ ] 冒烟报红：跑 node 工具\\tests\\run-all.mjs 看明细')
L.push('- [ ] 宿主过目本期周报（有要改的规矩直接说）')
L.push('')

const outDir = path.join(ROOT, '自我复盘', '周报')
fs.mkdirSync(outDir, { recursive: true })
const outFile = path.join(outDir, `周报-${until}.md`)
fs.writeFileSync(outFile, L.join('\n'), 'utf8')
console.log(`✓ 周报已写：${path.relative(ROOT, outFile)}`)
console.log(`  返工率 ${metrics ? metrics.rework.rate : 'n/a'}% · 假完成率 ${metrics ? metrics.fakeDone.rate : 'n/a'}% · 一次验收通过率 ${metrics ? metrics.firstPass.rate : 'n/a'}%`)
if (candidate) console.log(`  候选规矩：${candidate.rule}（${candidate.status}；来源 ${candidate.source.card}）`)
console.log(`  记忆：${memBytes} B${memOver ? '（⚠️ 超 25 KB 红线）' : '（✓ 未超线）'}`)
console.log(`  分段时间账：窗口 done ${winDone.length} 张 · 瓶颈段 ${bottleneck} · 带证据验收 ${evRate == null ? 'n/a' : evRate + '%'}${bindFailed.length ? ` · ⚠️ 绑定过期 ${bindFailed.length} 个场景：${bindFailed.join('、')}` : ''}`)
if (smoke.ran) console.log(`  冒烟测试集：${smoke.ok ? '✓ 全绿 ' + smoke.total + '/' + smoke.total : '✗ 报红' + (smoke.failed.length ? '（' + smoke.failed.join('、') + '）' : '')}`)
if (byProject && byProject.rows.length) console.log(`  按项目：${byProject.rows.map((r) => r.name + ' ' + r.cards + ' 张').join(' · ')}`)

// 可选叫醒：写队列给 自我复盘 面板（壳每 1.5s 消费；无面板表时不写）
if (wantWake) {
  try {
    const scene = scenes().find((s) => s.id === '自我复盘' || s.name === '自我复盘' || s.id === 'self-review')
    const panels = scene ? (scene.panels || []).filter((p) => p.ai) : []
    if (!panels.length) { console.log('! 叫醒：没找到自我复盘的 AI 面板（外壳/scenarios）'); }
    else {
      const qDir = path.join(SHARED, '_叫醒队列')
      fs.mkdirSync(qDir, { recursive: true })
      const text = `自我复盘周报已出（${until}）：返工率 ${metrics ? metrics.rework.rate : 'n/a'}%${candidate ? ' · 有候选规矩待宿主点头' : ''}`
      for (const p of panels) {
        const rec = {
          at: new Date().toISOString(), from: '自我复盘', to: '自我复盘', scene: '自我复盘',
          panel: p.id, corr: '', needAck: false, text,
          wake_id: `weekly-${until}`, card_id: '',
        }
        const nm = `自我复盘-${p.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`
        fs.writeFileSync(path.join(qDir, nm), JSON.stringify(rec), 'utf8')
      }
      console.log(`  叫醒：已入队（${panels.length} 个面板）`)
    }
  } catch (e) { console.error('! 叫醒失败：' + ((e && e.message) || e)) }
}

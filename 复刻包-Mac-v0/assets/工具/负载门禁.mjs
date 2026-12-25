#!/usr/bin/env node
/**
 * 负载门禁.mjs —— 派单前先看机器还扛不扛得住（纯本地，不调任何接口）
 *
 * 用法：
 *   node 工具\负载门禁.mjs                    # 打印当前 CPU / 内存
 *   node 工具\负载门禁.mjs --quiet            # 只在不合格时说话（发消息.mjs 内部调它）
 *   node 工具\负载门禁.mjs --阈值 85          # CPU 或内存超过 85% 就拒绝（默认 90）
 *   node 工具\负载门禁.mjs --采样 800         # CPU 采样窗口毫秒（默认 600，越大越准）
 *   node 工具\负载门禁.mjs --json             # 机器可读
 *
 * 退出码：0 = 可以派单；1 = 负载过高（拒绝派单）；2 = 参数错
 *
 * 为什么不用 wmic / PowerShell：os.cpus() 两次采样算差值就够准，还少一次进程开销。
 */
import os from 'node:os'

const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)
const val = (k, d) => { const i = argv.indexOf(k); const v = i >= 0 ? argv[i + 1] : ''; const n = Number(v); return Number.isFinite(n) && v !== '' ? n : d }

const THRESHOLD = val('--阈值', Number(process.env.DSH_LOAD_GATE_THRESHOLD) || 90)
const SAMPLE = Math.max(200, Math.min(3000, val('--采样', 600)))
const quiet = has('--quiet')
const asJson = has('--json')

if (THRESHOLD <= 0 || THRESHOLD > 100) {
  console.error('! --阈值 要在 1..100 之间')
  process.exit(2)
}

const snap = () => {
  let idle = 0, total = 0
  for (const c of os.cpus()) {
    for (const k of Object.keys(c.times)) total += c.times[k]
    idle += c.times.idle
  }
  return { idle, total }
}

const a = snap()
await new Promise((r) => setTimeout(r, SAMPLE))
const b = snap()

const dTotal = b.total - a.total
const dIdle = b.idle - a.idle
const cpu = dTotal > 0 ? Math.max(0, Math.min(100, Math.round((1 - dIdle / dTotal) * 100))) : 0

const totalMem = os.totalmem()
const freeMem = os.freemem()
const mem = Math.round(((totalMem - freeMem) / totalMem) * 100)
const memUsedGB = ((totalMem - freeMem) / 1024 ** 3).toFixed(1)
const memTotalGB = (totalMem / 1024 ** 3).toFixed(1)

const hotCpu = cpu >= THRESHOLD
const hotMem = mem >= THRESHOLD
const blocked = hotCpu || hotMem

const reasons = []
if (hotCpu) reasons.push(`CPU ${cpu}% ≥ ${THRESHOLD}%`)
if (hotMem) reasons.push(`内存 ${mem}% ≥ ${THRESHOLD}%`)

if (asJson) {
  console.log(JSON.stringify({ ok: !blocked, cpu, mem, threshold: THRESHOLD, sampleMs: SAMPLE, memUsedGB: Number(memUsedGB), memTotalGB: Number(memTotalGB), reasons }, null, 2))
} else if (blocked) {
  console.log(`⛔ 负载门禁：${reasons.join('、')}（阈值 ${THRESHOLD}%）——现在派单会卡，等降下来再派。`)
  console.log(`   退出码 1；确实要派可加 --force 越过。`)
} else if (!quiet) {
  console.log(`✓ 负载门禁通过：CPU ${cpu}% · 内存 ${mem}%（${memUsedGB}/${memTotalGB} GB），阈值 ${THRESHOLD}%`)
}

process.exit(blocked ? 1 : 0)
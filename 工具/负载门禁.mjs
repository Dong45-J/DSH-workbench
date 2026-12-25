#!/usr/bin/env node
/**
 * 负载门禁.mjs —— 派单/自己动手前先看机器还扛不扛得住（纯本地，不调任何接口）
 *
 * 用法：
 *   node 工具\负载门禁.mjs                    # 打印 CPU / 内存 / 显存
 *   node 工具\负载门禁.mjs --quiet            # 只在不合格时说话（发消息.mjs 内部调它）
 *   node 工具\负载门禁.mjs --阈值 85          # CPU 或内存超过 85% 就拒绝（默认 90）
 *   node 工具\负载门禁.mjs --显存阈值 92      # 显存超过 92% 就拒绝（默认同 --阈值）
 *   node 工具\负载门禁.mjs --force            # 越过门禁（会先喊一声再放行）
 *   node 工具\负载门禁.mjs --采样 800         # CPU 采样窗口毫秒（默认 600，越大越准）
 *   node 工具\负载门禁.mjs --json             # 机器可读
 *
 * 退出码：0 = 可以派单；1 = 负载过高（拒绝派单）；2 = 参数错
 *
 * 为什么不用 wmic / PowerShell：os.cpus() 两次采样算差值就够准，还少一次进程开销。
 *
 * 2026-12-13 补显存：原来只看 CPU/内存，本地模型跑着时显存 95.8% 它照样放行，
 *   结果我在满显存下开全树 grep 把机器拖慢（上游 00-五-GPU优先「负载闸」：≥95% 连体检都别跑）。
 *   取不到 nvidia-smi 就当没有 GPU（跳过，不阻断）——降级不是失败。
 */
import os from 'node:os'
import { execFileSync } from 'node:child_process'

const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)
const val = (k, d) => { const i = argv.indexOf(k); const v = i >= 0 ? argv[i + 1] : ''; const n = Number(v); return Number.isFinite(n) && v !== '' ? n : d }

const THRESHOLD = val('--阈值', Number(process.env.DSH_LOAD_GATE_THRESHOLD) || 90)
const GPU_THRESHOLD = val('--显存阈值', Number(process.env.DSH_LOAD_GATE_GPU_THRESHOLD) || THRESHOLD)
const SAMPLE = Math.max(200, Math.min(3000, val('--采样', 600)))
const quiet = has('--quiet')
const asJson = has('--json')
const force = has('--force')

for (const [name, n] of [['--阈值', THRESHOLD], ['--显存阈值', GPU_THRESHOLD]]) {
  if (!(n > 0 && n <= 100)) {
    console.error(`! ${name} 要在 1..100 之间`)
    process.exit(2)
  }
}

const snap = () => {
  let idle = 0, total = 0
  for (const c of os.cpus()) {
    for (const k of Object.keys(c.times)) total += c.times[k]
    idle += c.times.idle
  }
  return { idle, total }
}

// 显存：拿不到就 null（无卡 / 驱动没装 / 超时），不阻断
const gpuInfo = () => {
  try {
    const out = execFileSync('nvidia-smi', ['--query-gpu=memory.used,memory.total,utilization.gpu', '--format=csv,noheader,nounits'], {
      encoding: 'utf8', timeout: 2000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().split(/\r?\n/)[0]
    const [used, total, util] = out.split(',').map((s) => Number(s.trim()))
    if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return null
    return { usedMiB: used, totalMiB: total, util: Number.isFinite(util) ? util : null, pct: Math.round((used / total) * 100) }
  } catch { return null }
}

const a = snap()
const gpu = gpuInfo()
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
const hotGpu = gpu !== null && gpu.pct >= GPU_THRESHOLD
const over = hotCpu || hotMem || hotGpu
// --force 是"我确认要越过"，不是"没超标"
const blocked = over && !force

const reasons = []
if (hotCpu) reasons.push(`CPU ${cpu}% ≥ ${THRESHOLD}%`)
if (hotMem) reasons.push(`内存 ${mem}% ≥ ${THRESHOLD}%`)
if (hotGpu) reasons.push(`显存 ${gpu.pct}%（${gpu.usedMiB}/${gpu.totalMiB} MiB）≥ ${GPU_THRESHOLD}%`)

const okLine = `✓ 负载门禁通过：CPU ${cpu}% · 内存 ${mem}%（${memUsedGB}/${memTotalGB} GB）` +
  (gpu ? ` · 显存 ${gpu.pct}%（${gpu.usedMiB}/${gpu.totalMiB} MiB）` : ' · 显存 未检测到 NVIDIA 卡') +
  `，阈值 ${THRESHOLD}%` + (gpu && GPU_THRESHOLD !== THRESHOLD ? ` / 显存 ${GPU_THRESHOLD}%` : '')

if (asJson) {
  console.log(JSON.stringify({
    ok: !blocked, over, forced: over && force, cpu, mem, threshold: THRESHOLD, gpuThreshold: GPU_THRESHOLD,
    gpu, sampleMs: SAMPLE, memUsedGB: Number(memUsedGB), memTotalGB: Number(memTotalGB), reasons,
  }, null, 2))
} else if (over) {
  const head = force ? '⚠ 负载门禁：已越过（--force）' : '⛔ 负载门禁'
  console.log(`${head}：${reasons.join('、')}——现在派重活 / 全树扫描 / 体检 / 构建会互相拖慢，等降下来再干。`)
  if (!force) console.log('   退出码 1；确实要干先说明理由，再加 --force 越过。')
  else console.log('   退出码 0（你已显式越过）。')
} else if (!quiet) {
  console.log(okLine)
}

process.exit(blocked ? 1 : 0)

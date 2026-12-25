#!/usr/bin/env node
// 停滞扫描入口（宿主 2026-12-11 拍板：独立脚本 + 系统定时，不改壳）
// 逻辑在看板.mjs 的「停滞扫描」分支里（可单测、可 --模拟静默 验收），这里只负责：
//   1) 调一次扫描；2) 追加一行日志（超 200KB 滚动清空）；3) 透传退出码，让失败可见。
// 两种跑法：
//   node 工具\停滞扫描.mjs                     # 跑一次（手动/调试）
//   node 工具\停滞扫描.mjs --每 15             # 常驻：立刻跑一次，之后每 15 分钟跑一次（开机自启通过启动目录里的 vbs 拉起）
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const MEM = process.env.DSH_SCENE_MEMORY || path.join(ROOT, '引擎数据', '.dsh', '场景记忆')
const SHARED = path.join(MEM, '_共享记忆')
const BOARD = path.join(HERE, '看板.mjs')
const LOG = path.join(SHARED, '停滞扫描.log')

const argv = process.argv.slice(2)
const everyIdx = argv.indexOf('--每')
const everyMin = everyIdx >= 0 ? Number(argv[everyIdx + 1]) || 0 : 0
const pass = argv.filter((a, i) => a !== '--每' && (everyIdx < 0 || i !== everyIdx + 1))

function once() {
  const r = spawnSync(process.execPath, [BOARD, '停滞扫描', ...pass], { encoding: 'utf8' })
  const raw = String(r.stdout || '') + String(r.stderr || '')
  const flat = raw.split('\n').map((s) => s.trim()).filter(Boolean).join(' | ')
  const line = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' [exit ' + r.status + '] ' + flat
  try {
    fs.mkdirSync(SHARED, { recursive: true })
    try { if (fs.statSync(LOG).size > 200 * 1024) fs.writeFileSync(LOG, '', 'utf8') } catch (e) { console.error("[降级] 工具/停滞扫描.mjs:32：" + ((e && e.message) || e)) }
    fs.appendFileSync(LOG, line.slice(0, 4000) + '\n', 'utf8')
  } catch (e) { console.error("[降级] 工具/停滞扫描.mjs:34：" + ((e && e.message) || e)) }
  if (!everyMin) {
    if (argv.includes('--json')) process.stdout.write(raw)
    else if (flat) console.log(flat)
    process.exit(r.status == null ? 1 : r.status)
  }
  return r.status
}

once()
if (everyMin > 0) {
  console.log('停滞扫描常驻：每 ' + everyMin + ' 分钟一次（日志 ' + LOG + '；Ctrl+C 停）')
  setInterval(() => { try { once() } catch (e) { console.error('！本轮失败（继续）：' + ((e && e.message) || e)) } }, Math.max(3000, everyMin * 60e3))
}
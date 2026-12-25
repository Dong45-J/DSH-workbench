#!/usr/bin/env node
/**
 * 每周复盘-定钟.mjs —— 自我复盘「固定节拍」的定时器（常驻，低开销，无窗口）。
 *
 * 行为：等到下一个周日 20:00（本机时区）→ 跑 `工具\每周复盘.mjs --叫醒` → 睡 7 天 → 再跑。
 * 日志：自我复盘\周报\定钟.log
 *
 * 用法：
 *   node 工具\每周复盘-定钟.mjs             # 常驻（开机由 Startup 的 VBS 拉起）
 *   node 工具\每周复盘-定钟.mjs --明天看    # 只打印下一次运行时间，不睡
 *   node 工具\每周复盘-定钟.mjs --秒 5     # 测试：5 秒后跑一次（不进常驻循环）
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const LOG_DIR = path.join(ROOT, '自我复盘', '周报')
const LOG = path.join(LOG_DIR, '定钟.log')

const argv = process.argv.slice(2)
const has = (k) => argv.includes('--' + k) || argv.includes(k)
function arg(k, dflt) {
  const i = argv.findIndex((a) => a === '--' + k || a === k)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt
}
const p2 = (n) => String(n).padStart(2, '0')
const ts = (d = new Date()) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`
function log(line) {
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); fs.appendFileSync(LOG, `[${ts()}] ${line}\n`, 'utf8') } catch (e) { console.error("[降级] 工具/每周复盘-定钟.mjs:32：" + ((e && e.message) || e)) }
}
function nextSunday20() {
  const now = new Date()
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 20, 0, 0, 0)
  const diff = (7 - d.getDay()) % 7
  d.setDate(d.getDate() + diff)
  if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 7)
  return d
}
function runOnce() {
  log('开始跑 每周复盘.mjs --叫醒')
  const r = spawnSync(process.execPath, [path.join(HERE, '每周复盘.mjs'), '--叫醒'], { cwd: ROOT, encoding: 'utf8', timeout: 120000, env: process.env })
  const out = ((r.stdout || '') + (r.stderr || '')).trim().replace(/\s+/g, ' ').slice(0, 300)
  log(`完成 exit=${r.status} ${out}`)
  return r.status === 0
}

if (has('明天看')) {
  console.log('下一次周报：' + ts(nextSunday20()))
  process.exit(0)
}
const quick = Number(arg('秒', 0))
if (quick > 0) {
  log(`测试模式：${quick} 秒后跑一次`)
  setTimeout(() => { runOnce(); process.exit(0) }, quick * 1000)
} else {
  // 单实例锁：已有一个定钟在跑就退出，避免开机自启与手动启动叠成两个
  const LOCK = path.join(LOG_DIR, '.定钟.lock')
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true })
    const prev = Number(String(fs.readFileSync(LOCK, 'utf8')).trim())
    if (prev && prev !== process.pid) {
      try { process.kill(prev, 0); console.log('已有定钟在跑 pid=' + prev + '，本实例退出'); process.exit(0) } catch (e) { console.error("[降级] 工具/每周复盘-定钟.mjs:65：" + ((e && e.message) || e)) }
    }
  } catch (e) { console.error("[降级] 工具/每周复盘-定钟.mjs:67：" + ((e && e.message) || e)) }
  fs.writeFileSync(LOCK, String(process.pid), 'utf8')
  process.on('exit', () => { try { if (Number(fs.readFileSync(LOCK, 'utf8')) === process.pid) fs.rmSync(LOCK, { force: true }) } catch (e) { console.error("[降级] 工具/每周复盘-定钟.mjs:69：" + ((e && e.message) || e)) } })
  log('定钟启动 pid=' + process.pid + '：下一次 ' + ts(nextSunday20()))
  const loop = () => {
    const next = nextSunday20()
    const ms = Math.max(1000, next.getTime() - Date.now())
    setTimeout(() => {
      runOnce()
      setTimeout(loop, 7 * 24 * 3600 * 1000) // 7 天后继续（不重算周日，保持节拍）
    }, ms)
  }
  loop()
  // 常驻进程：unref 不适用（setTimeout 挂着就行）
}

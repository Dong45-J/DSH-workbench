#!/usr/bin/env node
/**
 * 还原.mjs —— 从快照里把某个文件/某个目录恢复回来（P0-4）
 *
 * 用法：
 *   node 工具\还原.mjs --list                                  # 看有哪些快照
 *   node 工具\还原.mjs --快照 20261209-192400 --目标 "外壳\renderer\renderers.js" --dry
 *   node 工具\还原.mjs --快照 20261209-192400 --目标 "外壳\renderer\renderers.js"
 *   node 工具\还原.mjs --快照 20261209-192400 --目标 all        # 三块目录整体回退
 *
 * 安全规则：
 *   1. 不给 --目标 只打印用法，不动任何文件
 *   2. 还原前先把「当前的」目标另存为 <目标>.还原前-<时间戳>，绝不无声覆盖
 *   3. 目标必须在工作台根目录内，防手滑还原到 C 盘
 *   --dry 只打印计划，不落盘
 * 退出码：0 成功；1 参数错；2 快照/目标不存在；3 拒绝（越界）
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const BACKUP = path.join(ROOT, '备份')

const argv = process.argv.slice(2)
const val = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? (argv[i + 1] || d) : d }
const dry = argv.includes('--dry')

const pad = (n) => String(n).padStart(2, '0')
const now = () => {
  const d = new Date()
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}
const rel = (p) => path.relative(ROOT, p) || '.'

const shots = () => fs.existsSync(BACKUP)
  ? fs.readdirSync(BACKUP, { withFileTypes: true }).filter((d) => d.isDirectory() && /^\d{8}-\d{6}$/.test(d.name)).map((d) => d.name).sort()
  : []

if (argv.includes('--list')) {
  const s = shots()
  if (!s.length) console.log('（还没有快照，先跑 node 工具\\快照.mjs）')
  for (const x of s) {
    let info = ''
    try {
      const o = JSON.parse(fs.readFileSync(path.join(BACKUP, x, '快照说明.json'), 'utf8'))
      info = `  ${o.files} 个文件 ${(o.bytes / 1048576).toFixed(1)} MB`
    } catch (e) { console.error("[降级] 工具/还原.mjs:49：" + ((e && e.message) || e)) }
    console.log('  ' + x + info)
  }
  process.exit(0)
}

const snap = val('--快照', '')
const targetArg = val('--目标', '')

if (!snap || !targetArg) {
  console.log(`用法：node 工具\\还原.mjs --快照 <目录名> --目标 <相对路径|all> [--dry]
       node 工具\\还原.mjs --list
先跑 node 工具\\快照.mjs --list 看可用快照。`)
  process.exit(1)
}
if (!shots().includes(snap)) {
  console.error('✗ 快照不存在：' + snap)
  process.exit(2)
}

const snapDir = path.join(BACKUP, snap)
const stamp = now()
const jobs = []

// all = 三块目录整体回退
if (targetArg === 'all') {
  for (const d of fs.readdirSync(snapDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue
    const src = path.join(snapDir, d.name)
    const dst = path.join(ROOT, d.name)
    jobs.push({ src, dst })
  }
} else {
  const dst = path.resolve(ROOT, targetArg)
  if (!dst.startsWith(ROOT + path.sep)) {
    console.error('✗ 目标越界（不在工作台内）：' + dst)
    process.exit(3)
  }
  // 快照里的相对结构：备份\<snap>\<相对工作台的路径>
  const src = path.join(snapDir, path.relative(ROOT, dst))
  if (!fs.existsSync(src)) {
    console.error('✗ 快照里没有这个目标：' + path.relative(ROOT, src) + '\n  该快照内容：')
    for (const d of fs.readdirSync(snapDir, { withFileTypes: true })) console.error('    ' + d.name + (d.isDirectory() ? '\\' : ''))
    process.exit(2)
  }
  jobs.push({ src, dst })
}

const describe = (p) => {
  try {
    const st = fs.statSync(p)
    return st.isDirectory() ? '目录' : `${st.size} B`
  } catch { return '不存在' }
}

console.log(dry ? '（演练模式，只看不写）' : '开始还原：')
for (const j of jobs) {
  console.log(`  ${rel(j.dst)}`)
  console.log(`    快照里：${describe(j.src)}`)
  console.log(`    现在：  ${describe(j.dst)}`)
  if (dry) continue

  // 先把当前的另存一份
  if (fs.existsSync(j.dst)) {
    const keep = j.dst + '.还原前-' + stamp
    if (fs.statSync(j.dst).isDirectory()) fs.renameSync(j.dst, keep)
    else fs.copyFileSync(j.dst, keep)
    console.log(`    已另存：${rel(keep)}`)
  }
  fs.mkdirSync(path.dirname(j.dst), { recursive: true })
  // 单文件要用 copyFileSync；cpSync 带 recursive 处理文件会在 Windows 上炸（unlink 报 errno 0）
  if (fs.statSync(j.src).isDirectory()) fs.cpSync(j.src, j.dst, { recursive: true })
  else fs.copyFileSync(j.src, j.dst)
  console.log('    ✓ 已还原')
}

if (dry) { console.log('\n演练结束，没有改动任何文件。去掉 --dry 才真还原。'); process.exit(0) }
console.log(`\n✓ 还原完成（${jobs.length} 项）。如果动的是 外壳\\ 下的文件，执行 node 外壳\\scripts\\刷新面板.mjs all 才能看到界面变化。`)
console.log('  想再退回去：把带 .还原前-' + stamp + ' 的那份改回原名即可。')
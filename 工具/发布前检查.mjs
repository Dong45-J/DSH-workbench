#!/usr/bin/env node
/**
 * 发布前检查.mjs —— 出包/推仓库前扫一遍红线
 *
 * 用法：
 *   node 工具\发布前检查.mjs              # 只查，命中即退出码 1
 *   node 工具\发布前检查.mjs --全部       # 每处命中都打出来（默认只打前 20 条）
 *   node 工具\发布前检查.mjs --清会话 --演练  # 演练：只打印会清哪些，不改文件
 *   node 工具\发布前检查.mjs --清会话     # 真清：把 外壳\scenarios 里的本机会话 id 抹掉（先备份）
 *   node 工具\发布前检查.mjs --json       # 机器可读：{hits, sessionOnly, sec}（封装.mjs 的门禁靠它）
 *
 * 2026-12-11（T-20261211-199）：
 *   ①原来扫全树把 备份/归档/文档/记忆/引擎/Electron 缓存都算进去，命中 358 处、耗时 127s，
 *     永远"不出包" ⇒ 门禁等于没有。现在只扫 外壳/工具，跳过历史目录与二进制，7 秒出结果。
 *   ②剩下的命中是本机会话绑定（每个场景面板钉的 sessionId），出包前必须清 —— 提供 --清会话。
 *   ③--清会话 会先把原文件备份到 备份\清会话-<时间>\，绝不直接覆盖。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const ARGS = process.argv.slice(2)
const VERBOSE = ARGS.includes('--全部')
const DO_CLEAR = ARGS.includes('--清会话')
const DRY = ARGS.includes('--演练')
const JSON_OUT = ARGS.includes('--json')

const RULES = [
  ['本机绝对路径 <工作台>', /<盘根>:\\\\DSH/i],
  ['本机用户目录 <用户目录>', /<盘根>:\\\\Users/i],
  ['会话 id', /session-[0-9a-f]{8}/i],
  ['密钥', /sk-[A-Za-z0-9]{16,}/],
  ['服务器 IP', /47\.108\.201\.6/],
]

// 只扫会出厂的东西；历史/备份/归档/引擎上游/Electron 运行时档案一律不进（它们本来就含旧记录）
const ONLY_DIRS = ['外壳', '工具']
const SKIP_DIR = new Set([
  'node_modules', '.git', '发布', 'dist', '备份', '归档', '引擎数据', '引擎', '工作区', '文档',
  '_共享记忆', '_改动前', 'assets_旧', '.dsh',
  'electron-profile', 'Partitions', 'Local Storage', 'Session Storage', 'Cache', 'Cache_Data',
  'GPUCache', 'Code Cache', 'DawnCache', 'GrShaderCache', 'logs', 'Crashpad',
])
// 只读文本类文件：二进制/缓存读成 utf8 既慢又必然误报
const TEXT_EXT = /\.(mjs|cjs|js|jsx|ts|tsx|json|jsonc|md|css|html|htm|yml|yaml|txt|vbs|cmd|bat|ps1|gitignore)$/i
const SKIP_NAME = /(\.bak|\.old|\.orig|\.tmp|\.log$)/i

const hits = []
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIR.has(e.name)) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) { walk(p); continue }
    if (SKIP_NAME.test(e.name) || !TEXT_EXT.test(e.name)) continue
    let t
    try { t = fs.readFileSync(p, 'utf8') } catch { continue }
    for (const [name, re] of RULES) {
      const m = t.match(re)
      if (m) hits.push({ file: p, rel: path.relative(ROOT, p), rule: name, sample: m[0].slice(0, 30) })
    }
  }
}

const t0 = Date.now()
for (const d of ONLY_DIRS) {
  const abs = path.join(ROOT, d)
  if (fs.existsSync(abs)) walk(abs)
}

// ---------- --清会话：抹掉 外壳\scenarios 里的本机会话 id（先备份） ----------
if (DO_CLEAR) {
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12)
  const bak = path.join(ROOT, '备份', '清会话-' + ts)
  const scDir = path.join(ROOT, '外壳', 'scenarios')
  const SESSION_RE = /"sessionId"\s*:\s*"session-[0-9a-f-]{8,}"/gi
  const SESSION_TEXT_RE = /session-[0-9a-f]{8}-[0-9a-f-]{4,}/gi
  let n = 0
  if (fs.existsSync(scDir)) {
    for (const f of fs.readdirSync(scDir)) {
      if (!/\.(json|md)$/i.test(f)) continue
      const p = path.join(scDir, f)
      const src = fs.readFileSync(p, 'utf8')
      const out = src.replace(SESSION_RE, '"sessionId": ""').replace(SESSION_TEXT_RE, '（出包已清）')
      if (out === src) continue
      if (!DRY) {
        fs.mkdirSync(bak, { recursive: true })
        fs.writeFileSync(path.join(bak, f), src, 'utf8')
        fs.writeFileSync(p, out, 'utf8')
      }
      console.log((DRY ? '[演练] ' : '✓ ') + '清会话 ' + f)
      n++
    }
  }
  console.log((DRY ? '演练结束：会清 ' : '已清 ') + n + ' 个文件' + (n && !DRY ? '，源文件备份在 ' + path.relative(ROOT, bak) : ''))
  if (n && !DRY) console.log('! 注意：面板的会话绑定已清空，下次开会话会新建；要在打包副本上做，别在本机活体上做。')
}

for (const h of (VERBOSE ? hits : hits.slice(0, 20))) console.log('✗ ' + h.rel + ' ← ' + h.rule + '：' + h.sample)
if (!VERBOSE && hits.length > 20) console.log('… 还有 ' + (hits.length - 20) + ' 处（--全部 看全）')
console.log('')
const sec = ((Date.now() - t0) / 1000).toFixed(1)
const sessionOnly = hits.length > 0 && hits.every(h => h.rule === '会话 id')
if (JSON_OUT) {
  console.log(JSON.stringify({ hits: hits.length, sessionOnly, rules: [...new Set(hits.map(h => h.rule))], files: hits.slice(0, 20).map(h => h.rel), sec: Number(sec) }))
}
if (hits.length) {
  console.log('命中 ' + hits.length + ' 处红线 ⇒ 不出包（耗时 ' + sec + 's）')
  if (hits.every(h => h.rule === '会话 id')) console.log('提示：这些是本机面板绑定的会话 id，出包前跑 `node 工具\\发布前检查.mjs --清会话`（先备份，再抹）。')
  process.exit(1)
}
console.log('✓ 红线检查通过（0 命中，扫 ' + ONLY_DIRS.join('/') + '，耗时 ' + sec + 's）')
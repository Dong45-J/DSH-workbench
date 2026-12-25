#!/usr/bin/env node
// 敏感扫描.mjs —— 只读敏感信息扫描器（安全边界阶段2b，T-20261214-267）
// 用途：只读扫文本里的 手机号 / 邮箱 / 身份证 / sk- 密钥 模式，只报 file:line，不打印明文。
// 用法：
//   node 工具\敏感扫描.mjs [--root <目录>] [--json] [--max-bytes <字节>]
//   node 工具\敏感扫描.mjs --self-test
// 退出码：0 = 0 命中/自测通过；1 = 有命中/自测失败；2 = 参数错误。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const MEM = process.env.DSH_SCENE_MEMORY || path.join(ROOT, '引擎数据', '.dsh', '场景记忆')
const argv = process.argv.slice(2)
const jval = (name, def = '') => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def }
const asJson = argv.includes('--json')
const selfTest = argv.includes('--self-test')
const MAX_BYTES = Math.max(1024, Number(jval('max-bytes', '2000000')) || 2000000)
const ROOTS = jval('root', '') ? [path.resolve(jval('root', ''))] : [MEM]

const PATTERNS = [
  ['手机号', /(?<!\d)1[3-9]\d{9}(?!\d)/g],
  ['邮箱', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
  ['身份证', /(?<!\d)(?:[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]|1[1-5]\d{4}\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3})(?!\d)/g],
  ['sk-密钥', /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/g],
]

const SKIP_DIRS = new Set(['node_modules', '.git', '归档', '备份', '.pnpm'])
const BIN_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.pdf', '.mp3', '.mp4', '.wav', '.zip', '.gz', '.7z', '.rar', '.exe', '.dll', '.gguf', '.safetensors', '.bin', '.woff', '.woff2', '.ttf', '.dmp', '.db', '.sqlite', '.sqlite3', '.lock'])

function isSkippableName(name) {
  if (name.startsWith('.cred')) return true // 凭据文件：永不打开
  return false
}

function walk(dir, out, stats) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { return }
  for (const d of entries) {
    const full = path.join(dir, d.name)
    if (d.isDirectory()) {
      if (SKIP_DIRS.has(d.name)) continue
      walk(full, out, stats)
    } else if (d.isFile()) {
      if (isSkippableName(d.name)) { stats.skippedCred++; continue }
      const ext = path.extname(d.name).toLowerCase()
      if (BIN_EXT.has(ext)) { stats.skippedBinary++; continue }
      let size = 0
      try { size = fs.statSync(full).size } catch (e) { continue }
      if (size > MAX_BYTES) { stats.skippedLarge++; continue }
      out.push({ full, size })
    }
  }
}

function scanText(text, relPath) {
  const hits = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    for (const [label, re] of PATTERNS) {
      re.lastIndex = 0
      if (re.test(lines[i])) hits.push({ file: relPath, line: i + 1, kind: label })
    }
  }
  return hits
}

function scanFiles(roots) {
  const stats = { files: 0, skippedCred: 0, skippedBinary: 0, skippedLarge: 0 }
  const list = []
  for (const r of roots) walk(r, list, stats)
  const hits = []
  for (const f of list) {
    let buf
    try { buf = fs.readFileSync(f.full) } catch (e) { continue }
    if (buf.includes(0)) { stats.skippedBinary++; continue }
    const text = buf.toString('utf8')
    stats.files++
    const rel = path.relative(ROOT, f.full).replace(/\\/g, '/')
    hits.push(...scanText(text, rel))
  }
  return { stats, hits }
}

function runSelfTest() {
  const pos = {
    phone: '联系 138' + '00138000 即可',
    email: '邮箱 test@' + 'example.com 可收',
    id: '证件 1101011990' + '0101001X 已登记',
    sk: 'key sk-' + 'abcDEF0123456789xyz_-' + ' 占位',
  }
  const neg = {
    version: '版本 1c346717 · 未提交 308 · 端口 3083',
    time: '时间 2026-12-14 20:56:01，40 行，123456 字节',
    tokenCount: 'max_tokens 12345，seq 9876543210，hash 64 位',
  }
  const cases = []
  for (const [k, line] of Object.entries(pos)) {
    const got = PATTERNS.filter(([, re]) => { re.lastIndex = 0; return re.test(line) }).map(([label]) => label)
    cases.push({ name: '正样本 ' + k, ok: got.length > 0, kinds: got })
  }
  for (const [k, line] of Object.entries(neg)) {
    const got = PATTERNS.filter(([, re]) => { re.lastIndex = 0; return re.test(line) }).map(([label]) => label)
    cases.push({ name: '反样本 ' + k, ok: got.length === 0, kinds: got })
  }
  for (const c of cases) console.log((c.ok ? '✓' : '✗') + ' ' + c.name + (c.kinds.length ? ' [' + c.kinds.join(',') + ']' : ''))
  const bad = cases.filter((c) => !c.ok)
  console.log('自测：' + (cases.length - bad.length) + '/' + cases.length + ' 通过' + (bad.length ? ' → 失败' : ''))
  return bad.length ? 1 : 0
}

if (selfTest) process.exit(runSelfTest())

for (const r of ROOTS) {
  if (!fs.existsSync(r)) { console.error('✗ --root 不存在：' + r); process.exit(2) }
}
const { stats, hits } = scanFiles(ROOTS)
if (asJson) {
  console.log(JSON.stringify({ at: new Date().toISOString(), readOnly: true, roots: ROOTS.map((r) => path.relative(ROOT, r).replace(/\\/g, '/')), scannedFiles: stats.files, skippedCred: stats.skippedCred, skippedBinary: stats.skippedBinary, skippedLarge: stats.skippedLarge, hits: hits.length, items: hits }, null, 2))
} else {
  console.log('敏感扫描（只读）· ' + new Date().toISOString() + ' · 扫了 ' + stats.files + ' 个文本文件（跳过二进制 ' + stats.skippedBinary + '、超大 ' + stats.skippedLarge + '、凭据文件 ' + stats.skippedCred + '）')
  for (const h of hits) console.log(' ' + h.file + ':' + h.line + ' [' + h.kind + ']')
  console.log('合计：命中 ' + hits.length + ' 处' + (hits.length ? ' → 退出码 1' : ' → 干净'))
}
process.exit(hits.length ? 1 : 0)

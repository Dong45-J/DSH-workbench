#!/usr/bin/env node
/**
 * 快照.mjs —— 改东西之前先把要紧的三处目录复制一份（P0-4）
 *
 * 用法：
 *   node 工具\快照.mjs                 # 快照一次
 *   node 工具\快照.mjs --list          # 看已有快照
 *   node 工具\快照.mjs --force         # 体积超阈值也照做
 *   node 工具\快照.mjs --保留 20       # 改保留份数（默认 10）
 *
 * 备份什么：
 *   外壳\（排除 node_modules、captures、electron-profile）  ← 界面/主进程/场景 json/脚本
 *   引擎数据\.dsh\场景记忆\                    ← 全部场景记忆 + 共享层
 *   引擎数据\.dsh\skills\                      ← 全部技能
 *
 * 落在：备份\<yyyyMMdd-HHmmss>\
 * 退出码：0 成功；1 参数/环境错；3 体积超阈值未做
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const BACKUP = path.join(ROOT, '备份')
const THRESHOLD_MB = 300

const argv = process.argv.slice(2)
const val = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? (argv[i + 1] || d) : d }
const force = argv.includes('--force')
const keep = Math.max(1, Number(val('--保留', 10)) || 10)

const TARGETS = [
  // node_modules=依赖(432MB)、captures=截图、electron-profile=浏览器缓存(496MB)，都不是"要改的东西"，不备
  { src: path.join(ROOT, '外壳'), exclude: ['node_modules', 'captures', 'electron-profile'] },
  { src: path.join(ROOT, '引擎数据', '.dsh', '场景记忆'), exclude: [] },
  { src: path.join(ROOT, '引擎数据', '.dsh', 'skills'), exclude: [] },
  // live 配置（cordis.patch.yml 多场景共写，最容易改坏）也一起备上；profiles\web\node_modules 有几千个文件，必须排除
  { src: path.join(ROOT, '引擎数据', '.dsh', 'profiles'), exclude: ['node_modules'] }
]

const pad = (n) => String(n).padStart(2, '0')
const stamp = () => {
  const d = new Date()
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

const listSnapshots = () => {
  if (!fs.existsSync(BACKUP)) return []
  return fs.readdirSync(BACKUP, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d{8}-\d{6}$/.test(d.name))
    .map((d) => d.name)
    .sort()
}

if (argv.includes('--list')) {
  const snaps = listSnapshots()
  if (!snaps.length) { console.log('（还没有快照）'); process.exit(0) }
  for (const s of snaps) {
    const j = path.join(BACKUP, s, '快照说明.json')
    let info = '?'
    try { const o = JSON.parse(fs.readFileSync(j, 'utf8')); info = `${o.files} 个文件 ${(o.bytes / 1048576).toFixed(1)} MB` } catch (e) { console.error("[降级] 工具/快照.mjs:62：" + ((e && e.message) || e)) }
    console.log(`  ${s}   ${info}`)
  }
  process.exit(0)
}

// ---- 先量体积 ----
const walk = (dir, exclude, acc) => {
  let ents
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return acc }
  for (const e of ents) {
    if (exclude.includes(e.name)) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, exclude, acc)
    else if (e.isFile()) {
      try { const st = fs.statSync(p); acc.files++; acc.bytes += st.size } catch (e) { console.error("[降级] 工具/快照.mjs:77：" + ((e && e.message) || e)) }
    }
  }
  return acc
}
let files = 0
let bytes = 0
const acc = {
  get files() { return files }, set files(v) { files = v },
  get bytes() { return bytes }, set bytes(v) { bytes = v }
}
for (const t of TARGETS) {
  if (!fs.existsSync(t.src)) { console.log('! 跳过不存在的目录：' + t.src.replace(ROOT + path.sep, '')); continue }
  walk(t.src, t.exclude, acc)
}
const mb = bytes / 1048576
console.log(`准备快照：${files} 个文件，${mb.toFixed(1)} MB`)
if (mb > THRESHOLD_MB && !force) {
  console.error(`✗ 超过阈值 ${THRESHOLD_MB} MB，已中止（确实要备份就加 --force）`)
  process.exit(3)
}

// ---- 复制 ----
const name = stamp()
const dest = path.join(BACKUP, name)
fs.mkdirSync(dest, { recursive: true })
const copied = []
for (const t of TARGETS) {
  if (!fs.existsSync(t.src)) continue
  const rel = path.relative(ROOT, t.src)
  const to = path.join(dest, rel)
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.cpSync(t.src, to, {
    recursive: true,
    filter: (s) => !t.exclude.includes(path.basename(s))
  })
  copied.push(rel)
  console.log('  ✓ ' + rel)
}

const info = { 时间: new Date().toISOString(), 文件数: files, 字节: bytes, MB: +mb.toFixed(1), 目标: copied }
fs.writeFileSync(path.join(dest, '快照说明.json'), JSON.stringify({ files, bytes, MB: info.MB, targets: copied, createdAt: info.时间 }, null, 2), 'utf8')

// ---- 只留最近 N 份 ----
const snaps = listSnapshots()
const drop = snaps.slice(0, Math.max(0, snaps.length - keep))
for (const d of drop) {
  fs.rmSync(path.join(BACKUP, d), { recursive: true, force: true })
  console.log('  - 清掉旧快照 ' + d)
}

console.log(`\n✓ 快照完成：备份\\${name}（${files} 个文件，${mb.toFixed(1)} MB，只留最近 ${keep} 份）`)
console.log('  回滚用法：node 工具\\还原.mjs --快照 ' + name + ' --目标 "外壳\\renderer\\renderers.js"')
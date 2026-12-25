// 通知分片（T-20261210-112，自我复盘派单：通知 190KB 每场景全量读，token 大头）
//
// 结构：
//   通知\命令.md / 通知\B站.md …          每场景一份，只存发给它的，按时间升序
//   通知\_索引.md                          每场景最近 20 条摘要 + 指针（开工读这个就够）
//   通知\归档\<场景>-更早.md               分片超 9.5KB 时把最旧的挤到这里
//   _共享记忆\_跨场景通知.md               **滚动窗**：只留最近 20 条（兼容老读者：哨兵/体检/状态栏）
//
// 约定：显示名 → 场景目录名 走 场景别名.mjs；认不出就按显示名建分片（宁可多一个分片，也不丢通知）。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
export const MEM = process.env.DSH_SCENE_MEMORY || path.join(ROOT, '引擎数据', '.dsh', '场景记忆')
export const SHARED = path.join(MEM, '_共享记忆')
export const BOARD = path.join(SHARED, '_跨场景通知.md')
export const NOTI_DIR = path.join(SHARED, '通知')
export const NOTI_INDEX = path.join(NOTI_DIR, '_索引.md')
export const NOTI_ARCH = path.join(NOTI_DIR, '归档')
const SHARD_CAP = 9.5 * 1024   // 验收线 10KB，留 0.5KB 余量给标题
const ROLL_KEEP = 20           // _跨场景通知.md 只留最近 20 条

const ENSURE = (p) => { fs.mkdirSync(path.dirname(p), { recursive: true }) }

// 显示名 → 场景目录名
const DIR_ALIAS = {
  'B站': 'B站', '剪辑': '剪辑',
}
export function sceneDirOf(label) {
  let s = String(label || '').trim()
  s = s.split(/[「『(（·]/)[0].trim()   // "自我复盘「P2…" / "场景名 · 面板名"
  if (!s) return '未分类'
  if (DIR_ALIAS[s]) return DIR_ALIAS[s]
  const noSpace = s.replace(/\s+/g, '')
  if (DIR_ALIAS[noSpace]) return DIR_ALIAS[noSpace]
  // 目录真实存在就认它（新场景建目录后自动可用）
  for (const cand of [s, noSpace]) {
    try { if (fs.statSync(path.join(MEM, cand)).isDirectory()) return cand } catch (e) { /* 没这个目录 */ }
  }
  return noSpace
}

const lines = (t) => t.split(/\r?\n/)
const isNotice = (l) => /^- \[/.test(l.trim())
const one = (s, n) => { const x = String(s || '').replace(/\s+/g, ' ').trim(); return x.length > n ? x.slice(0, n) + '…' : x }

function shardFile(dir) { return path.join(NOTI_DIR, dir + '.md') }

function writeShardHeader(dir) {
  return ['# 通知 · ' + dir, '', '> 只追加发给「' + dir + '」的通知，时间升序；最近 20 条摘要见 `_索引.md`。超 9.5KB 的最旧内容自动进 `归档\\`。', ''].join('\n')
}

// 分片超限：把最旧的挪进归档（保留 9.5KB 内最新的）
export function trimShard(dir) {
  const file = shardFile(dir)
  if (!fs.existsSync(file)) return 0
  let t = fs.readFileSync(file, 'utf8')
  if (Buffer.byteLength(t) <= SHARD_CAP) return 0
  const L = lines(t)
  const body = L.filter(isNotice)
  const head = L.filter((l) => !isNotice(l)).join('\n').trimEnd()
  let keep = [], size = 0, moved = []
  for (let i = body.length - 1; i >= 0; i--) {
    const b = Buffer.byteLength(body[i]) + 1
    if (size + b > SHARD_CAP || moved.length && keep.length === 0) { moved.unshift(body[i]); continue }
    if (size + b > SHARD_CAP) { moved.unshift(body[i]); continue }
    keep.unshift(body[i]); size += b
  }
  if (!moved.length) return 0
  ENSURE(path.join(NOTI_ARCH, '_'))
  const af = path.join(NOTI_ARCH, dir + '-更早.md')
  const prev = fs.existsSync(af) ? fs.readFileSync(af, 'utf8').trimEnd() : '# 通知归档 · ' + dir + '\n'
  fs.writeFileSync(af, prev + '\n' + moved.join('\n') + '\n', 'utf8')
  fs.writeFileSync(file, head + '\n\n' + keep.join('\n') + '\n', 'utf8')
  return moved.length
}

export function rebuildIndex() {
  ENSURE(NOTI_INDEX)
  const scenes = []
  try {
    for (const f of fs.readdirSync(NOTI_DIR)) {
      if (!f.endsWith('.md') || f === '_索引.md') continue
      const dir = f.replace(/\.md$/, '')
      const file = path.join(NOTI_DIR, f)
      const body = lines(fs.readFileSync(file, 'utf8')).filter(isNotice)
      const arch = path.join(NOTI_ARCH, dir + '-更早.md')
      const archN = fs.existsSync(arch) ? lines(fs.readFileSync(arch, 'utf8')).filter(isNotice).length : 0
      scenes.push({ dir, n: body.length, archN, recent: body.slice(-20), size: Buffer.byteLength(fs.readFileSync(file, 'utf8')) })
    }
  } catch (e) { /* 目录还没建 */ }
  scenes.sort((a, b) => b.n - a.n)
  const L = [
    '# 通知索引',
    '',
    '> **开工先读这一份就够**（≤10KB/场景只读自己那份）。每条摘要 60 字，原文在 `通知\\<场景>.md`。',
    '> 发消息用 `node 工具\\发消息.mjs --to <场景> …`，会自动写分片 + 更新本索引。',
    '',
  ]
  for (const s of scenes) {
    L.push('## ' + s.dir + `（${s.n} 条${s.archN ? '，更早 ' + s.archN + ' 条在 归档\\' : ''}）`)
    L.push('')
    L.push('- 原文：`通知\\' + s.dir + '.md`（' + (s.size / 1024).toFixed(1) + ' KB）' + (s.archN ? '　更早：`通知\\归档\\' + s.dir + '-更早.md`' : ''))
    if (!s.recent.length) L.push('- （暂无）')
    else for (const r of s.recent) L.push('- ' + one(r.replace(/^- /, ''), 60))
    L.push('')
  }
  fs.writeFileSync(NOTI_INDEX, L.join('\n'), 'utf8')
  return scenes
}

// 发一条通知：分片（全量）+ 索引 + 全局滚动窗
export function postNotice(line, toLabel) {
  ENSURE(BOARD)
  const dir = sceneDirOf(toLabel)
  const file = shardFile(dir)
  fs.mkdirSync(path.dirname(file), { recursive: true })   // 目录不在就建（新库/临时库第一次发通知）
  if (!fs.existsSync(file)) fs.writeFileSync(file, writeShardHeader(dir), 'utf8')
  fs.appendFileSync(file, line + '\n', 'utf8')
  trimShard(dir)

  // 全局滚动窗：老读者（哨兵/体检/状态栏）继续能看最近发生什么
  let head = '# 跨场景通知（滚动窗）\n\n> **已分片**：每个场景只读自己的 `通知\\<场景>.md`（≤10KB），索引见 `通知\\_索引.md`。\n> 本文件只留最近 ' + ROLL_KEEP + ' 条，供状态栏/巡检快速扫一眼；全量在各分片里。\n'
  if (!fs.existsSync(BOARD)) fs.writeFileSync(BOARD, head + '\n', 'utf8')
  let t = fs.readFileSync(BOARD, 'utf8')
  if (!t.includes('已分片')) t = head + '\n' + t.split(/\r?\n/).filter(isNotice).slice(-ROLL_KEEP).join('\n') + '\n'
  const old = lines(t).filter(isNotice)
  old.push(line)
  const keep = old.slice(-ROLL_KEEP)
  fs.writeFileSync(BOARD, head + '\n' + keep.join('\n') + '\n', 'utf8')

  rebuildIndex()
  return { dir, file, size: Buffer.byteLength(fs.readFileSync(file, 'utf8')) }
}

// 迁移：把老的大文件拆进分片（幂等；已有分片就跳过）
export function splitLegacy(legacyText) {
  const body = lines(legacyText).filter(isNotice)
  const byDir = new Map()
  for (const l of body) {
    const m = /→\s*([^：]+)：/.exec(l)
    const dir = sceneDirOf(m ? m[1] : '未分类')
    if (!byDir.has(dir)) byDir.set(dir, [])
    byDir.get(dir).push(l)
  }
  let n = 0
  for (const [dir, arr] of byDir) {
    const file = shardFile(dir)
    if (fs.existsSync(file)) {
      const have = lines(fs.readFileSync(file, 'utf8')).filter(isNotice).length
      if (have > 0) continue   // 已经有分片内容 ⇒ 幂等跳过
    }
    ENSURE(file)
    fs.writeFileSync(file, writeShardHeader(dir) + '\n' + arr.join('\n') + '\n', 'utf8')
    n += arr.length
    trimShard(dir)
  }
  rebuildIndex()
  return { n, scenes: byDir.size }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  // 命令行：先把每个分片压到 9.5KB 内，再重建索引
  let moved = 0
  try {
    for (const f of fs.readdirSync(NOTI_DIR)) {
      if (!f.endsWith('.md') || f === '_索引.md') continue
      moved += trimShard(f.replace(/\.md$/, ''))
    }
  } catch (e) { /* 目录还没建 */ }
  if (moved) console.log('· 最旧的 ' + moved + ' 条已挪进 通知\\归档\\')
  const scenes = rebuildIndex()
  console.log('✓ 通知索引已重建：' + scenes.map((s) => s.dir + ' ' + s.n).join(' · '))
  for (const s of scenes) if (s.size > 10 * 1024) console.log('⚠ ' + s.dir + ' 分片 ' + (s.size / 1024).toFixed(1) + 'KB 超 10KB')
}
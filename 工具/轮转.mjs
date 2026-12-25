#!/usr/bin/env node
/**
 * 轮转.mjs —— 审计/日志轮转（2026-12-14 卡 T-20261214-259）
 *
 * 治的病：叫醒审计.jsonl、通信审计.jsonl、停滞扫描.log 只增不减，越大越慢。
 *
 * 用法：
 *   node 工具\轮转.mjs --dry        # 只看：文件 / 现字节 / 阈值 / 将迁多少行、去哪
 *   node 工具\轮转.mjs              # 实跑：超阈值的那部分追加进 归档\<原名>-<YYYYMMDD>.<ext>
 *   node 工具\轮转.mjs --json       # 机器可读（同样先看后动，不落盘）
 *   node 工具\轮转.mjs --阈值 100 --天 90 --行 5000
 *   node 工具\轮转.mjs --dir <目录>  # 指定 _共享记忆 根（默认按脚本位置推算）
 *
 * 三条红线（写死在代码里，不是文档里）：
 *   1 硬白名单：只碰「_共享记忆 顶层」的 `*_审计.jsonl`、`*.log`，以及「通知\」下的 `*.md` 分片。
 *      路径不在白名单里一律跳过——场景私有记忆.md、00-宪法.md 这类正文永远不会被当日志切。
 *   2 只追加不覆盖：被切走的部分 append 进 归档\，热文件用 tmp+rename 原子替换。
 *   3 行级安全：逐行 split，日期解析不出来的「坏行」一律留在热文件里，不丢。
 *
 * 保留口径：最近 90 天 或 最近 5000 行，取先到者（两个条件谁先卡住就按谁）。
 * 幂等：没有超阈值的文件 ⇒ 打印「无需轮转」、exit 0、一个字节都不动。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')

const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)
const val = (k, d) => { const i = argv.indexOf(k); const n = Number(argv[i + 1]); return Number.isFinite(n) && n > 0 ? n : d }

const DRY = has('--dry') || has('--json')   // --json 一律只读：机器读的也先看后动
const JSON_OUT = has('--json')
const LIMIT_KB = val('--阈值', 100)
const KEEP_DAYS = val('--天', 90)
const KEEP_LINES = val('--行', 5000)
const iFile = argv.indexOf('--文件')
const ONLY = iFile >= 0 ? new RegExp(argv[iFile + 1], 'i') : null   // 临时只处理某几个文件（白名单仍然生效）
const MEM = val('--dir', 0) ? path.resolve(argv[argv.indexOf('--dir') + 1]) : path.join(ROOT, '引擎数据', '.dsh', '场景记忆', '_共享记忆')
const ARCHIVE = path.join(MEM, '归档')

// —— 硬白名单：路径 + 名字两条都过才处理 ——
// 允许的目录（只这两处，绝不递归）：_共享记忆 顶层 / _共享记忆\通知
const ALLOWED_DIRS = [MEM, path.join(MEM, '通知')]
// 允许的名字：审计 jsonl / 任何 log / 通知分片 md（md 只在 通知\ 下认）
const NAME_OK = (dir, name) => {
  if (/审计\.jsonl$/i.test(name)) return true
  if (/\.log$/i.test(name)) return true
  if (path.resolve(dir) === path.resolve(path.join(MEM, '通知')) && /\.md$/i.test(name)) return true
  return false
}
// 明令禁止（双保险：万一名单写宽了，这几个名字也直接跳）
const NEVER = /^(场景私有记忆\.md|00-宪法\.md|看板\.json|看板\.md|提示词\.md|00-宿主偏好\.md)$/i

const tsOf = (line) => {
  const m = String(line).match(/(20\d{2})[-/](\d{1,2})[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{2}))?/)
  if (!m) return null
  const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0)).getTime()
  return Number.isFinite(t) ? t : null
}

// —— 判据：一处算完，文本/JSON 共用 ——
const 判据 = () => {
  const rows = []
  const cutoff = Date.now() - KEEP_DAYS * 86400000
  for (const dir of ALLOWED_DIRS) {
    if (!fs.existsSync(dir)) continue
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isFile()) continue
      if (NEVER.test(e.name)) continue
      if (!NAME_OK(dir, e.name)) continue
      if (ONLY && !ONLY.test(e.name)) continue
      const p = path.join(dir, e.name)
      const size = fs.statSync(p).size
      const overThreshold = size > LIMIT_KB * 1024
      const row = { file: path.relative(MEM, p), dir, name: e.name, size, over: overThreshold, lines: 0, keep: 0, move: 0, movedBytes: 0, archive: '', note: '' }
      if (!overThreshold) { row.note = '未超阈值'; rows.push(row); continue }
      let text = ''
      try { text = fs.readFileSync(p, 'utf8') } catch (err) { row.note = '读不了：' + err.message; rows.push(row); continue }
      const lines = text.split('\n')
      const trailingNL = text.endsWith('\n')
      // 从尾往前数：保 5000 行 / 保 90 天 / 热文件不超过阈值字节 —— 谁先卡住就停
      // （只按行数不行：叫醒审计 939 行就有 190 KB，5000 行够不着，永远轮不到）
      let keepFrom = lines.length
      let kept = 0
      let keptBytes = 0
      const cap = LIMIT_KB * 1024
      for (let i = lines.length - 1; i >= 0; i--) {
        if (kept >= KEEP_LINES) break
        const t = tsOf(lines[i])
        if (t !== null && t < cutoff) break
        const b = Buffer.byteLength(lines[i] + '\n', 'utf8')
        if (kept > 0 && keptBytes + b > cap) break
        keptBytes += b
        keepFrom = i
        kept++
      }
      if (keepFrom === lines.length) { keepFrom = lines.length - 1; kept = 1 }   // 至少留最后一行
      const keepLines = lines.slice(keepFrom)
      const moveLines = lines.slice(0, keepFrom)
      if (!moveLines.length || moveLines.every((l) => l === '')) { row.note = '阈值内可迁 0 行'; rows.push(row); continue }
      row.lines = lines.length
      row.keep = kept
      row.move = moveLines.length
      row.movedBytes = Buffer.byteLength(moveLines.join('\n') + (trailingNL ? '\n' : ''), 'utf8')
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
      const ext = e.name.endsWith('.jsonl') ? '.jsonl' : (e.name.endsWith('.log') ? '.log' : '.md')
      row.archive = path.join('归档', e.name.replace(/\.[^.]+$/, '') + '-' + stamp + ext)
      row._payload = moveLines.join('\n') + (trailingNL ? '\n' : '')
      row._keepText = keepLines.join('\n')
      rows.push(row)
    }
  }
  rows.sort((a, b) => b.size - a.size)
  return { rows, cutoff }
}

const { rows, cutoff } = 判据()
const todo = rows.filter((r) => r.move > 0)

if (JSON_OUT) {
  console.log(JSON.stringify({
    time: new Date().toISOString(), dry: true, dir: MEM,
    limit_kb: LIMIT_KB, keep_days: KEEP_DAYS, keep_lines: KEEP_LINES,
    rows: rows.map(({ _payload, _keepText, dir, ...r }) => r),
    summary: { files: rows.length, need: todo.length, move_lines: todo.reduce((n, r) => n + r.move, 0), move_bytes: todo.reduce((n, r) => n + r.movedBytes, 0) }
  }, null, 2))
  process.exit(0)
}

const KB = (b) => (b / 1024).toFixed(1) + ' KB'
const W = (s) => [...String(s)].reduce((n, c) => n + (/[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(c) ? 2 : 1), 0)
const pad = (s, w) => String(s) + ' '.repeat(Math.max(0, w - W(s)))

if (!rows.length) {
  console.log('白名单里没有可轮转的文件（' + MEM + '）')
  process.exit(0)
}

// —— dry：只打印 ——
if (DRY) {
  console.log('轮转预览（--dry，未动任何文件）· 阈值 ' + LIMIT_KB + ' KB · 保留 最近 ' + KEEP_DAYS + ' 天 / ' + KEEP_LINES + ' 行 · ' + MEM)
  const fw = Math.max(...rows.map((r) => W(r.file))) + 2
  for (const r of rows) {
    console.log(pad(r.file, fw) + pad(KB(r.size), 10) + (r.over ? '超阈值 ' : '　　　 ') + (r.move ? `迁 ${r.move} 行 / ${KB(r.movedBytes)} → ${r.archive}` : r.note))
  }
  console.log(todo.length ? `共 ${todo.length} 份要轮转，迁 ${todo.reduce((n, r) => n + r.move, 0)} 行 / ${KB(todo.reduce((n, r) => n + r.movedBytes, 0))}；确认后去掉 --dry 实跑` : '无需轮转（全部在阈值内）')
  process.exit(0)
}

// —— 实跑：先追加归档，再原子换热文件 ——
if (!todo.length) {
  console.log('无需轮转（全部在 ' + LIMIT_KB + ' KB 阈值内）· exit 0')
  process.exit(0)
}
fs.mkdirSync(ARCHIVE, { recursive: true })
let done = 0
for (const r of todo) {
  const src = path.join(MEM, r.file)
  const dst = path.join(MEM, r.archive)
  try {
    // 1 旧行追加进归档（追加不是覆盖：同一天跑两次都往同一份里续）
    fs.appendFileSync(dst, r._payload, 'utf8')
    // 2 热文件 tmp + rename，原子替换；先落盘再改名
    const tmp = src + '.tmp-轮转-' + process.pid
    fs.writeFileSync(tmp, r._keepText, 'utf8')
    fs.renameSync(tmp, src)
    done++
    console.log('✓ ' + r.file + '：迁 ' + r.move + ' 行 / ' + KB(r.movedBytes) + ' → ' + r.archive + '（留 ' + r.keep + ' 行 / ' + KB(fs.statSync(src).size) + '）')
  } catch (err) {
    console.error('✗ ' + r.file + '：' + err.message)
    process.exitCode = 1
  }
}
console.log('完成：' + done + '/' + todo.length + ' 份已轮转 · 归档目录 ' + ARCHIVE)

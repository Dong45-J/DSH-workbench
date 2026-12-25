#!/usr/bin/env node
/**
 * 项目清单.mjs —— 跨场景共享对象登记（2026-12-11 宿主「123搞起来」③）
 *
 * 问题：项目的东西散在各自场景目录，跨场景协作只能靠消息粘贴路径。
 * 约定：一个项目 = 一个登记项（目录 + 归属场景 + 文件表），登记在
 *       _共享记忆\项目清单.json；别的场景按名字读清单，按清单里的相对路径去取文件。
 *       谁写哪个文件是声明的，不是猜的。
 *
 * 用法：
 *   node 工具\项目清单.mjs 登记 --项目 广告片A --目录 剪辑\剪辑库\项目\广告片A --场景 剪辑 [--说明 "…"]
 *   node 工具\项目清单.mjs 加文件 --项目 广告片A --文件 分镜表.json --用途 "镜头表" [--场景 剪辑]
 *   node 工具\项目清单.mjs 看 [--项目 名] [--json]
 *   node 工具\项目清单.mjs 清 --项目 名        # 只删登记，不动任何文件
 *
 * 规矩：清单是登记簿，不是文件库；删项目、搬目录之前先跑 `看` 确认没人挂着。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const MEM = process.env.DSH_SCENE_MEMORY || path.join(ROOT, '引擎数据', '.dsh', '场景记忆')
const SHARED = path.join(MEM, '_共享记忆')
const FILE = path.join(SHARED, '项目清单.json')

const argv = process.argv.slice(2)
const cmd = argv[0] || ''
const val = (k) => { const i = argv.indexOf(k); return i >= 0 ? (argv[i + 1] || '') : '' }
const has = (k) => argv.includes(k)
const ts = () => {
  const d = new Date(), p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
const rel = (p) => path.relative(ROOT, path.resolve(ROOT, p)).replace(/\\/g, '/')

const load = () => {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8').replace(/^\uFEFF/, '')) } catch (e) { return { version: 1, updated: '', projects: {} } }
}
const save = (db) => {
  db.updated = ts()
  fs.mkdirSync(SHARED, { recursive: true })
  fs.writeFileSync(FILE, JSON.stringify(db, null, 1), 'utf8')
}
const die = (m) => { console.error('✗ ' + m); process.exit(1) }

const db = load()
db.projects = db.projects || {}

if (cmd === '登记') {
  const name = val('--项目') || die('登记要 --项目 <名>')
  const dir = val('--目录') || die('登记要 --目录 <项目目录，相对工作台根>')
  const scene = val('--场景') || process.env.DSH_SCENE_NAME || process.env.DSH_SCENE || ''
  if (!scene) die('登记要 --场景 <归属场景>（或设 DSH_SCENE_NAME）')
  if (!fs.existsSync(path.resolve(ROOT, dir))) die('目录不存在：' + dir + '（相对工作台根 ' + ROOT + '）')
  const old = db.projects[name] || {}
  db.projects[name] = {
    name, dir: rel(dir), owner: scene,
    note: val('--说明') || old.note || '',
    files: old.files || [],
    created: old.created || ts(), updated: ts(),
  }
  save(db)
  console.log(`✓ 已登记项目「${name}」：${rel(dir)}（归属 ${scene}）`)
  // T-281 P7：登记时提醒给存量卡挂 proj（方案 P7 验收项）
  console.log(`  提醒：别忘了给存量卡挂 proj——node 工具\\看板.mjs 建 --proj ${name} … 或 挂proj --id <卡号> --proj ${name}`)
} else if (cmd === '加文件') {
  const name = val('--项目') || die('加文件要 --项目 <名>')
  const p = db.projects[name] || die('没有项目「' + name + '」，先 登记')
  const f = val('--文件') || die('加文件要 --文件 <相对项目目录的路径>')
  const what = val('--用途') || die('加文件要 --用途 <一句话说这是什么>')
  const scene = val('--场景') || process.env.DSH_SCENE_NAME || process.env.DSH_SCENE || p.owner
  const abs = path.resolve(ROOT, p.dir, f)
  if (!fs.existsSync(abs)) console.warn('! 文件此刻不存在（先登记也可以）：' + rel(abs))
  p.files = (p.files || []).filter((x) => x.path !== f)
  p.files.push({ path: f, what, by: scene, at: ts() })
  p.updated = ts()
  save(db)
  console.log(`✓ 「${name}」+ 文件 ${f}（${what} · ${scene}）`)
} else if (cmd === '清') {
  const name = val('--项目') || die('清要 --项目 <名>')
  if (!db.projects[name]) die('没有项目「' + name + '」')
  delete db.projects[name]
  save(db)
  console.log('✓ 已删登记「' + name + '」（文件没动）')
} else if (cmd === '看' || cmd === '' || cmd === '--json') {
  const one = val('--项目')
  const list = one ? (db.projects[one] ? [db.projects[one]] : []) : Object.values(db.projects)
  if (has('--json') || cmd === '--json') { console.log(JSON.stringify({ updated: db.updated, projects: list }, null, 1)); process.exit(0) }
  if (!list.length) {
    console.log(one ? '✗ 没有项目「' + one + '」' : '（还没有登记任何项目）')
    process.exit(1)
  }
  list.forEach((p) => {
    console.log(`【${p.name}】${p.owner} · ${p.dir}${p.note ? ' · ' + p.note : ''}`)
    ;(p.files || []).forEach((f) => console.log(`  - ${f.path}（${f.what} · ${f.by} ${f.at.slice(5, 16)}）`))
    if (!(p.files || []).length) console.log('  （还没登记文件）')
    console.log('  更新 ' + p.updated)
  })
} else if (cmd === '--cards') {
  // T-281 P7（2026-12-20 派单）：按 proj 反查看板聚合（卡数/状态分布/spent 合计/卡号）；看板.json 只读不写
  const one = val('--项目')
  let board = { tasks: [] }
  try { board = JSON.parse(fs.readFileSync(path.join(SHARED, '看板.json'), 'utf8').replace(/^\uFEFF/, '')) } catch (e) { board = { tasks: [] } }
  const tasks = Array.isArray(board.tasks) ? board.tasks : []
  const LIVE = ['todo', 'doing', 'wait', 'block']
  const names = one ? [one] : Object.keys(db.projects)
  const rows = names.map((nm) => {
    const cards = tasks.filter((t) => String(t.proj || '') === nm)
    const byState = {}
    let spentSum = 0
    for (const t of cards) { byState[t.state] = (byState[t.state] || 0) + 1; spentSum += Number(t.spent) || 0 }
    return { name: nm, registered: !!db.projects[nm], cards: cards.length, live: cards.filter((t) => LIVE.includes(t.state)).length, byState, spentSum, ids: cards.map((t) => t.id) }
  })
  const unregistered = [...new Set(tasks.map((t) => String(t.proj || '')).filter((p) => p && !db.projects[p]))]
  const noProjLive = tasks.filter((t) => !t.proj && LIVE.includes(t.state)).length
  if (has('--json')) { console.log(JSON.stringify({ at: ts(), projects: rows, unregistered, noProjLive }, null, 1)); process.exit(0) }
  if (!rows.length) {
    console.log(one ? `✗ 没有项目「${one}」（也没有卡挂它）` : '（还没有登记项目，看板里也没有挂 proj 的卡）')
    process.exit(one ? 1 : 0)
  }
  for (const r of rows) {
    const st = Object.keys(r.byState).map((k) => `${k} ${r.byState[k]}`).join(' / ') || '无卡'
    console.log(`【${r.name}】${r.registered ? '' : '（未登记！）'}卡 ${r.cards}（活 ${r.live}）· ${st} · spent 合计 ${r.spentSum} 分`)
    if (r.ids.length) console.log(`  - ${r.ids.join('、')}`)
  }
  if (unregistered.length) console.log(`! 卡上有未登记的 proj：${unregistered.join('、')}（登记：node 工具\\项目清单.mjs 登记 --项目 <名> --目录 <dir> --场景 <名>）`)
  console.log(`  （未挂 proj 的活卡：${noProjLive} 张）`)
} else {
  console.error('✗ 不认识的命令：' + cmd + '\n  可用：登记 加文件 看 清 --cards')
  process.exit(1)
}

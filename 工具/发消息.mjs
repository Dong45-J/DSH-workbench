#!/usr/bin/env node
/**
 * 发消息.mjs —— 跨场景派单 / 留言 / 回执（纯文件，不调用任何接口）
 *
 * 用法：
 *   node 工具\发消息.mjs --to 命令 "内容"                     # 普通留言（不需要回执）
 *   node 工具\发消息.mjs --to 命令 "内容" --回执 需要          # 派单，进任务看板「待办」
 *   node 工具\发消息.mjs --to 命令 "内容" --回执 需要 --force   # 负载过高也硬派（慎用）
 *   node 工具\发消息.mjs --to 命令 "内容" --回执 需要 --goal 32  # 派单并给接单会话建引擎 goal（自动推进，完成自动收口）
 *   node 工具\发消息.mjs --to 命令,B站,剪辑 "内容" --回执 需要   # 广播：一次投多个场景（各建一张卡）
 *   node 工具\发消息.mjs --all "内容"                          # 广播：除自己外全部场景
 *   node 工具\发消息.mjs --完成 "关键字"                       # 接单方划掉看板对应行 + 发回执
 *   node 工具\发消息.mjs --看板                               # 打印任务看板
 *   node 工具\发消息.mjs --list                               # 看最近 15 条跨场景通知
 *
 * 落盘位置：
 *   1. _共享记忆\_跨场景通知.md          —— 全部消息按时间追加
 *   2. _共享记忆\任务看板.md            —— 只放 --回执 需要 的（待办栏），--完成 划掉
 *   3. 目标场景\场景私有记忆.md 的 ## 〇-通知 —— 目标场景 AI 才知道有人找它
 *
 * 规矩见 _共享记忆\00-宪法.md 第五条（派单必须写清：来自谁/做什么/要不要回执/截止/收口人）。
 */
import fs from 'node:fs'
import { clipTitle } from './标题裁剪.mjs'
import { postNotice } from './通知分片.mjs'
import { appendEvent } from './事件.mjs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
// 2026-12-10：场景别名/面板解析（改名后按 id 认人，别只认显示名）
import { resolveScene as aliasScene, resolvePanel as aliasPanel, memoryDir, scenes } from './场景别名.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const MEM = process.env.DSH_SCENE_MEMORY || path.join(ROOT, '引擎数据', '.dsh', '场景记忆')
const SHARED = path.join(MEM, '_共享记忆')
const BOARD = path.join(SHARED, '_跨场景通知.md')
const KANBAN = path.join(SHARED, '任务看板.md')
const GATE = path.join(HERE, '负载门禁.mjs')
// —— 看板真源是 JSON，md 只是渲染视图（§3.1）；本工具不再手改 md ——
const KANBAN_TOOL = path.join(HERE, '看板.mjs')
const KANBAN_JSON = path.join(SHARED, '看板.json')

const argv = process.argv.slice(2)
const FLAGS = ['--to', '--回执', '--完成', '--from', '--capability', '--task', '--corr', '--hop', '--ttl', '--面板', '--goal', '--triggers-json', '--叫醒', '--brief', '--full']
// 2026-12-10 宿主指出（T-20261210-135）：拼错的旗标以前被静默吃掉（只写留言、不建卡、不报错），人踩了不自知。
//   现在任何未知 --旗标 在写任何文件之前就 exit 2，并给出「可用旗标」与最接近的正确写法。
const FLAG_SPEC = [
  ['--to', '--to <场景[,场景…]>'],
  ['--all', '--all（广播：除自己外所有场景）'],
  ['--回执', '--回执 需要|不需要'],
  ['--完成', '--完成 <关键字>'],
  ['--from', '--from <场景>'],
  ['--capability', '--capability <能力>'],
  ['--task', '--task <卡id>'],
  ['--corr', '--corr <关联id>'],
  ['--hop', '--hop <0-2>'],
  ['--ttl', '--ttl <小时>'],
  ['--面板', '--面板 <面板id>'],
  ['--goal', '--goal [轮数]（建卡顺带给接单会话建引擎 goal，自动推进；完成时自动收口）'],
  ['--triggers-json', '--triggers-json \'[{"to":"场景","title":"下游","dod":"验收"}]\'（这张卡完成时自动派出的下游，≤3 个）'],
  ['--叫醒', '--叫醒'],
  ['--no-叫醒', '--no-叫醒'],
  ['--brief', '--brief'],
  ['--full', '--full'],
  ['--force', '--force'],
  ['--看板', '--看板'],
  ['--list', '--list'],
  ['--help', '--help'],
]
const KNOWN_FLAGS = new Set(FLAG_SPEC.map((x) => x[0]))
// 常见拼错/近义写法 → 正确写法（宿主与场景最常踩的几个）
const FLAG_ALIAS = new Map([
  ['--需要回执', '--回执 需要'],
  ['--要回执', '--回执 需要'],
  ['--回执需要', '--回执 需要'],
  ['--强制', '--force'],
  ['--强建', '--force'],
  ['--no叫醒', '--no-叫醒'],
  ['--不叫醒', '--no-叫醒'],
  ['--免叫醒', '--no-叫醒'],
  ['--全部', '--full'],
  ['--所有', '--full'],
  ['--简要', '--brief'],
  ['--详情', '--full'],
  ['--完成卡', '--完成 <关键字>'],
  ['--to场景', '--to <场景>'],
])
const flagTypos = argv.filter((a) => a.startsWith('--') && !KNOWN_FLAGS.has(a))
if (flagTypos.length) {
  const bad = flagTypos[0]
  const hint = FLAG_ALIAS.get(bad) || ''
  console.error('⛔ 未知旗标：' + bad)
  console.error('   可用旗标：' + FLAG_SPEC.map((x) => x[1]).join(' · '))
  if (hint) console.error('   你可能想写：' + hint)
  else {
    const near = [...KNOWN_FLAGS].map((k) => [k, k.replace(/^--/, '')]).filter(([, n]) => n && (bad.includes(n) || n.includes(bad.replace(/^--/, ''))))
    if (near.length) console.error('   最接近的：' + near.map((x) => x[0]).join(' / '))
  }
  console.error('   （什么都没写：通知、看板、记忆都未改动）')
  process.exit(2)
}
const val = (k) => { const i = argv.indexOf(k); return i >= 0 ? (argv[i + 1] || '') : '' }
const toRaw = val('--to')
// 2026-12-10：目标场景必须真实存在，否则直接报错 —— 以前 --to bilibili 这种技能 id 会静默写进通知留垃圾行。
//   兼容写法：可以传技能 id（bilibili）或面板 id（bv-ai），按 skills\_索引.md 换成中文场景名。
const SKILL_IDX = path.join(ROOT, '引擎数据', '.dsh', 'skills', '_索引.md')
const SCENE_ALIAS = (() => {
  const m = new Map()
  try {
    for (const line of fs.readFileSync(SKILL_IDX, 'utf8').split(/\r?\n/)) {
      if (!/^\|\s*`/.test(line)) continue
      const cells = line.split('|').map((s) => s.trim())
      const skill = (cells[1] || '').replace(/`/g, '').trim()
      const second = cells[2] || ''
      const cname = second.split('（')[0].trim()
      if (!cname) continue
      if (skill) m.set(skill, cname)
      const pid = (second.match(/面板\s*`([^`]+)`/) || [])[1]
      if (pid) m.set(pid, cname)
    }
  } catch (e) { console.error("[降级] 工具/发消息.mjs:122：" + ((e && e.message) || e)) }
  return m
})()
const resolveScene = (raw) => {
  if (!raw) return raw
  if (fs.existsSync(path.join(MEM, raw))) return raw
  const hit = SCENE_ALIAS.get(raw)
  if (hit && fs.existsSync(path.join(MEM, hit))) return hit
  // --to 可能传显示名而记忆目录名不同 ⇒ 走别名反查
  const al = (() => { try { return aliasScene(raw) } catch { return null } })()
  if (al) {
    for (const k of [al.id, al.name]) {
      if (!k) continue
      if (fs.existsSync(path.join(MEM, k))) return k
      const back = SCENE_ALIAS.get(k)
      if (back && fs.existsSync(path.join(MEM, back))) return back
    }
  }
  // 显示名 ≠ 记忆目录名 ⇒ 交给别名模块的 memoryDir 兜底
  const md = (() => { try { return memoryDir(raw) } catch { return '' } })()
  if (md) return md
  const list = (() => { try { return fs.readdirSync(MEM).filter((n) => !n.startsWith('_')).join('、') } catch { return '（读不到场景目录）' } })()
  console.error(`⛔ 目标场景不存在："${raw}"\n   现有场景：${list}\n   也可传技能 id / 面板 id：${[...new Set(SCENE_ALIAS.keys())].join('、')}`)
  process.exit(2)
}
const capability = val('--capability')
const CAP_FILE = path.join(SHARED, '能力表.json')
// 2026-12-09：--from 不再硬编码默认「命令」，优先取调用场景
//   顺序：--from 显式 → 环境变量 DSH_SCENE_NAME / DSH_SCENE → 报错（不知道以谁的名义发就别发）
// 署名兜底（2026-12-11）：引擎给每个会话注入 DSH_SESSION_ID，而场景→面板→sessionId 写在 外壳/scenarios/*.json。
// 所以在别人的场景里跑工具（常常没设 DSH_SCENE_NAME）也能自动认出「我是谁」，不用手配环境变量。
function sceneOfSession(sid) {
  if (!sid) return ''
  let files = []
  try { files = fs.readdirSync(path.join(ROOT, '外壳', 'scenarios')).filter((f) => f.endsWith('.json')) } catch (e) { return '' }
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(ROOT, '外壳', 'scenarios', f), 'utf8'))
      for (const p of (j.panels || [])) {
        if (p && String(p.sessionId || p.session || '') === sid) return String(j.name || f.replace(/\.json$/, ''))
      }
    } catch (e) { console.error("[降级] 工具/发消息.mjs:163：" + ((e && e.message) || e)) }
  }
  return ''
}
// —— 安全边界阶段1（T-20261214-264）：发件人身份以会话为准，--from 显式只做兼容并校验 ——
function sameScene(a, b) {
  if (!a || !b) return false
  if (a === b) return true
  try {
    const x = aliasScene(a), y = aliasScene(b)
    if (x && y && x.id && y.id) return x.id === y.id
    if (x && y && x.name && y.name) return x.name === y.name
  } catch (e) { console.error("[降级] 工具/发消息.mjs:175：" + ((e && e.message) || e)) }
  return false
}
function sessionIdentity() {
  const env = process.env.DSH_SCENE_NAME || process.env.DSH_SCENE
  if (env) return { name: env, how: '环境变量' }
  const hit = sceneOfSession(String(process.env.DSH_SESSION_ID || '').trim())
  if (hit) return { name: hit, how: '会话 ' + String(process.env.DSH_SESSION_ID).slice(0, 17) + '…' }
  return { name: '', how: '' }
}
const SESSION = sessionIdentity()
const FROM = (() => {
  const explicit = val('--from')
  if (explicit) return { name: explicit, how: '--from' }
  if (SESSION.name) return { name: SESSION.name, how: SESSION.how }
  return { name: '', how: '' }
})()
const from = FROM.name
const SENDER = (() => {
  const explicit = val('--from')
  if (!from) return { verified: false, how: '无署名', untrusted: false }
  if (SESSION.name) {
    if (sameScene(SESSION.name, from)) return { verified: true, how: explicit ? '--from(与会话一致)' : SESSION.how, untrusted: false }
    return { verified: false, how: '--from(与会话不符：会话=' + SESSION.name + ')', untrusted: true }
  }
  return { verified: false, how: (explicit ? '--from' : (FROM.how || '未知')) + '(无会话身份)', untrusted: false }
})()
if (from && FROM.how !== '--from' && FROM.how !== '环境变量') console.log('（署名兜底：按 ' + FROM.how + ' 认作「' + from + '」，要改就加 --from）')
if (SENDER.untrusted) console.error('! 发件人未验证（untrusted-sender）：--from ' + from + ' 与当前会话（' + SESSION.name + '）不符，已标记；审计记 sender_verified=false')

// —— 广播原语（2026-12-11 宿主「123搞起来」）：--to a,b,c / --all 一次投给多个场景 ——
//   实现：自己不重写一遍投递流程，按目标拆成 N 个单目标子进程跑（语义与单发完全一致），
//   任一目标失败不挡其余目标，最后汇总退出码。广播不接 --task / --完成（那是单卡操作）。
const SPLIT_TO = (s) => String(s || '').split(/[,，、]/).map((x) => x.trim()).filter(Boolean)
const isBroadcast = argv.includes('--all') || SPLIT_TO(toRaw).length > 1
if (isBroadcast) {
  if (argv.includes('--task') || val('--完成')) { console.error('⛔ 广播不能带 --task / --完成（单卡操作请逐张发）'); process.exit(2) }
  if (capability) { console.error('⛔ 广播与 --capability 二选一'); process.exit(2) }
  if (!from) { console.error('✗ 不知道该以谁的名义发：加 --from <场景>，或设环境变量 DSH_SCENE_NAME=<场景>'); process.exit(1) }
  let raws = []
  if (argv.includes('--all')) {
    raws = (() => { try { return fs.readdirSync(MEM).filter((n) => !n.startsWith('_') && fs.statSync(path.join(MEM, n)).isDirectory()) } catch (e) { return [] } })()
  } else raws = SPLIT_TO(toRaw)
  const selfNames = new Set([from])
  try { const al = aliasScene(from); if (al) { if (al.id) selfNames.add(al.id); if (al.name) selfNames.add(al.name) } } catch (e) { console.error("[降级] 工具/发消息.mjs:219：" + ((e && e.message) || e)) }
  try { const md = memoryDir(from); if (md) selfNames.add(md) } catch (e) { console.error("[降级] 工具/发消息.mjs:220：" + ((e && e.message) || e)) }
  const targets = [...new Set(raws)].filter((t) => !selfNames.has(t))
  if (!targets.length) { console.error('⛔ 广播没有目标（排除自己后为空）'); process.exit(2) }
  console.log('广播 → ' + targets.join('、') + '（' + targets.length + ' 个场景）')
  const failed = []
  for (const t of targets) {
    const childArgv = argv.filter((a) => a !== '--all')
    const ni = childArgv.indexOf('--to')
    if (ni >= 0) childArgv.splice(ni, 2, '--to', t)
    else childArgv.push('--to', t)
    const r = spawnSync(process.execPath, [process.argv[1], ...childArgv], { stdio: 'inherit', env: process.env })
    if (r.status !== 0) {
      failed.push(t)
      console.error('! → ' + t + ' 失败（exit ' + r.status + '），继续下一个')
    }
  }
  console.log(failed.length ? `✗ 广播完成但有失败：${failed.join('、')}` : `✓ 广播完成：${targets.length} 个场景全部送达`)
  process.exit(failed.length ? 1 : 0)
}
const to = (() => {
  if (toRaw) return resolveScene(toRaw)
  if (!capability) return ''
  let cap = null
  try { cap = JSON.parse(fs.readFileSync(CAP_FILE, 'utf8')) } catch (e) { cap = null }
  const list = cap ? (cap['能力'] || cap.capabilities || []) : []
  const hit = list.find((c) => (c['能力'] || c.name || '') === capability)
  if (!hit) {
    const d = new Date(), p = (n) => String(n).padStart(2, '0')
    const at = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    try { fs.appendFileSync(path.join(SHARED, '_能力缺口.md'), `- [${at}] 需要「${capability}」（来自 ${process.env.DSH_SCENE_NAME || '?'}）\n`, 'utf8') } catch (e) { console.error("[降级] 工具/发消息.mjs:248：" + ((e && e.message) || e)) }
    console.error(`⛔ 能力缺口：能力表里没有「${capability}」——已记 _能力缺口.md，可发给「命令」补表`)
    process.exit(4)
  }
  return resolveScene(hit['场景'] || hit.scene)
})()
const needAck = val('--回执') === '需要'
// --goal [轮数]：派单建卡时顺带给接单会话建引擎 goal（2026-12-11）。裸 --goal 交给看板用默认轮数。
const goalFlag = argv.includes('--goal')
const goalRounds = /^\d+$/.test(val('--goal')) ? val('--goal') : ''
// 触发链（T-20261211-157）：--triggers-json '[{...}]' 原样转给 看板 建（不在这里校验，看板自己会拒 >3）
const trigJson = val('--triggers-json') || ''
// —— 面板归属（内核/外核）：多面板场景派单必须指明给谁，否则两个智能体互相以为不是自己的活 ——
const scMeta = to ? aliasScene(to) : null
// 2026-12-10：只有 type=harness 的才算「接单的 AI 面板」——命令有神经元面板、自我复盘有文稿/素材树、
//   剪辑有预览/时间线，这些都不接单，拿它们的数量去逼问「--面板 内核|外核」纯属捣乱。
const aiPanels = scMeta ? (scMeta.panels || []).filter((x) => x.ai) : []
const panel = aiPanels.length ? aliasPanel({ panels: aiPanels }, val('--面板')) : null
// 2026-12-16 T-20261216-273：多面板场景不再默认全员——没写 --面板 直接报错，显式 --面板 全员 才广播
const noWake = argv.includes('--no-叫醒')
const multiPanel = aiPanels.length > 1
if (multiPanel && !panel && !noWake) {
  console.error('⛔ 多面板场景「' + scMeta.name + '」必须指明面板：加 --面板 内核|外核（显式 --面板 全员 才广播全员）')
  console.error('   可用面板：' + aiPanels.map((p) => p.title || p.id).join(' / ') + '；不想叫醒可加 --no-叫醒')
  process.exit(2)
}
const panelTitle = panel ? panel.title.replace(/^AI[·•]/, '').replace(/智能体$/, '').trim() : ''
const toLabel = scMeta ? scMeta.name + (panelTitle ? ' · ' + panelTitle : '') : to
const doneKey = val('--完成')

// —— 受控通信层 P0（2026-12-10）：信封 corr/task/hop/ttl + 幂等 + 审计 ——
const AUDIT = path.join(SHARED, '通信审计.jsonl')
const taskId = val('--task')
const hop = Number(val('--hop') || 0)
const ttl = Number(val('--ttl') || 24)
const corr = val('--corr') || (() => {
  const d = new Date(), p = (n) => String(n).padStart(2, '0')
  return 'C-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + '-' + Math.random().toString(16).slice(2, 6)
})()
if (!Number.isFinite(hop) || hop < 0) { console.error('⛔ --hop 必须是非负整数'); process.exit(5) }
if (hop > 2) { console.error('⛔ hop=' + hop + '：跨场景链路最多 2 跳（防循环），请升级人工或退回派单方'); process.exit(5) }
if (!Number.isFinite(ttl) || ttl <= 0) { console.error('⛔ --ttl 必须是正数（小时）'); process.exit(5) }
const audit = (o) => { try { fs.appendFileSync(AUDIT, JSON.stringify(o) + '\n', 'utf8') } catch (e) { console.error("[降级] 工具/发消息.mjs:290：" + ((e && e.message) || e)) } }
// —— 安全边界阶段1（T-20261214-264）：叫醒限速 + 幂等（防死循环烧 token） ——
const WAKE_AUDIT = path.join(SHARED, '叫醒审计.jsonl')
const WAKE_PER_HOUR = Number(process.env.DSH_WAKE_LIMIT) || 10
function wakeAudit(o) { try { fs.appendFileSync(WAKE_AUDIT, JSON.stringify(o) + '\n', 'utf8') } catch (e) { console.error("[降级] 工具/发消息.mjs:294：" + ((e && e.message) || e)) } }
function wakeGuard(key, scene) {
  const enq = []
  try {
    const lines = fs.readFileSync(WAKE_AUDIT, 'utf8').trim().split('\n').slice(-5000)
    for (const l of lines) { try { const o = JSON.parse(l); if (o.event === 'enqueue') enq.push(o) } catch (e) { console.error("[降级] 工具/发消息.mjs:299：" + ((e && e.message) || e)) } }
  } catch (e) { console.error("[降级] 工具/发消息.mjs:300：" + ((e && e.message) || e)) }
  if (key && enq.some((o) => o.wake_key === key)) {
    return { ok: false, reason: 'duplicate', detail: '同一动作已叫醒过（key=' + key + '）' }
  }
  const hourAgo = Date.now() - 3600 * 1000
  const seen = new Set()
  for (const o of enq) {
    if (!(o.to === scene || o.scene === scene)) continue
    if (!(Date.parse(o.at) > hourAgo)) continue
    seen.add(o.corr || o.wake_id || o.file || o.at)
  }
  if (seen.size >= WAKE_PER_HOUR) {
    return { ok: false, reason: 'rate-limit', detail: '场景 ' + scene + ' 近 1 小时已叫醒 ' + seen.size + ' 次（上限 ' + WAKE_PER_HOUR + '，可用 DSH_WAKE_LIMIT 调）' }
  }
  return { ok: true }
}
const recentDup = () => {
  try {
    const lines = fs.readFileSync(AUDIT, 'utf8').trim().split('\n').slice(-500)
    const cut = Date.now() - 24 * 3600 * 1000
    return lines.some((l) => {
      try {
        const o = JSON.parse(l)
        return o.corr === corr && o.from === from && o.to === to && (o.capability || '') === (capability || '') && Date.parse(o.at) > cut
      } catch (e) { return false }
    })
  } catch (e) { return false }
}
// 正文 = 不是 flag、也不是任何 flag 的取值
const valSet = new Set(FLAGS.map((f) => val(f)).filter(Boolean))
const text = argv
  .filter((a) => !a.startsWith('--') && !valSet.has(a))
  .join(' ')
  .trim()

// toISOString 是 UTC，本机差 8 小时，回执时间会看错 → 用本地时间
const ts = () => {
  const d = new Date(), p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
const ensure = (f, head) => {
  if (!fs.existsSync(f)) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, head, 'utf8') }
}

const KANBAN_HEAD = `# 任务看板

> 派单方写一行，接单方做完划掉；**只留没做完的**。规矩见 \`_共享记忆\\00-宪法.md\` 第五条。
>
> \`\`\`
> node 工具\\发消息.mjs --to <场景> "要做什么（来自谁/截止/收口人）" --回执 需要   # 派单
> node 工具\\发消息.mjs --完成 "<关键字>"                                      # 接单方划掉 + 回执
> （完成走 看板.mjs 完成，回执要带「自测：」四段，否则被拒；详见 文档/方案-回执纪律-v1.md）
> node 工具\\发消息.mjs --看板                                                 # 看板
> \`\`\`

## 待办

## 通知

## 冲突
`

if (argv.includes('--看板')) {
  if (fs.existsSync(KANBAN_JSON)) {
    spawnSync(process.execPath, [KANBAN_TOOL, '看'], { stdio: 'inherit' })
    process.exit(0)
  }
  ensure(KANBAN, KANBAN_HEAD)
  console.log(fs.readFileSync(KANBAN, 'utf8'))
  process.exit(0)
}

if (argv.includes('--list')) {
  const t = fs.existsSync(BOARD)
    ? fs.readFileSync(BOARD, 'utf8').split('\n').filter((l) => l.trim().startsWith('-'))
    : []
  console.log(t.slice(-15).join('\n') || '（还没有消息）')
  process.exit(0)
}

// —— 回执：接单方做完，把看板那张卡标成 done ——
if (doneKey) {
  if (fs.existsSync(KANBAN_JSON)) {
    const r = spawnSync(process.execPath, [KANBAN_TOOL, '完成', '--keyword', doneKey, '--note', '回执：已完成「' + doneKey + '」'], { encoding: 'utf8' })
    if (r.status !== 0) {
      console.log((r.stderr || r.stdout || '').trim() || '! 看板里没找到未完成的：' + doneKey)
      process.exit(2)
    }
    ensure(BOARD, '# 跨场景通知\n\n')
    fs.appendFileSync(BOARD, `- [${ts()}] ✓ 回执：已完成「${doneKey}」\n`, 'utf8')
    console.log((r.stdout || '').trim())
    process.exit(0)
  }
  ensure(KANBAN, KANBAN_HEAD)
  const lines = fs.readFileSync(KANBAN, 'utf8').split('\n')
  const i = lines.findIndex((l) => l.includes('- [ ]') && l.includes(doneKey))
  if (i < 0) {
    console.log('! 看板「待办」里没找到未完成的：' + doneKey)
    process.exit(2)
  }
  lines[i] = lines[i].replace('- [ ]', '- [x]').replace(/\s*$/, '') + `   ⟵ 完成 ${ts()}`
  fs.writeFileSync(KANBAN, lines.join('\n'), 'utf8')
  ensure(BOARD, '# 跨场景通知\n\n')
  fs.appendFileSync(BOARD, `- [${ts()}] ✓ 回执：已完成「${doneKey}」\n`, 'utf8')
  console.log('✓ 已划掉：' + lines[i].trim())
  process.exit(0)
}

if (!to || !text) {
  console.log('用法：node 工具\\发消息.mjs --to <场景目录> "内容" [--回执 需要] [--force]')
  console.log('      node 工具\\发消息.mjs --to <场景1>,<场景2> … "内容"   # 广播到多个场景')
  console.log('      node 工具\\发消息.mjs --all "内容"                     # 广播到除自己外全部场景')
  console.log('      node 工具\\发消息.mjs --完成 "<关键字>"    # 划掉待办')
  console.log('      node 工具\\发消息.mjs --看板 | --list')
  console.log('      --task <T-号>  复用看板上已有的卡（不再新建；卡号不存在会拒发）')
  console.log('                    正文会挂进这张卡的回执区（replies + note 摘要行），叫醒只报「回执已进卡」')
  console.log('      --叫醒 普通留言也进叫醒队列（默认只有 --回执 需要 才叫醒）；--no-叫醒 不叫')
  console.log('      --面板 内核|外核  多面板场景必填；显式 --面板 全员 才广播全员（--no-叫醒 时可不填）')
  console.log('      --brief "自定引子" 自定义叫醒那一行（给了就真的入队；配 --no-叫醒 只留摘要不叫）')
  console.log('      （--回执 需要 会先过负载门禁：CPU/内存 ≥90% 直接拒单，--force 可越过）')
  console.log('      （不写 --from 时的署名顺序：--from → DSH_SCENE_NAME → 按 DSH_SESSION_ID 反查场景）')
  process.exit(1)
}

if (!from) {
  console.log('✗ 不知道该以谁的名义发：加 --from <场景>（引擎没给 DSH_SESSION_ID 时没法自动认场景）')
  console.log('  （署名顺序：--from → 环境变量 DSH_SCENE_NAME/DSH_SCENE → 按 DSH_SESSION_ID 反查场景；都没有就拒发，不乱署名）')
  process.exit(1)
}
if (recentDup()) {
  console.error('⛔ 重复请求：corr=' + corr + ' 24 小时内已发过同一件事（' + from + '→' + to + (capability ? ' · ' + capability : '') + '）')
  process.exit(6)
}
const tag = needAck ? '  [需回执]' : ''
const who = from ? `（来自 ${from}）` : ''
const meta = `  [${corr}${capability ? ' · ' + capability : ''}${hop ? ' · hop' + hop : ''} · TTL ${ttl}h · sender_verified=${SENDER.verified}${SENDER.verified ? '' : '(' + SENDER.how + ')'}]`
const line = `- [${ts()}] → ${toLabel}：${text}${who}${tag}${meta}`

// —— 负载门禁：派单前先看机器扛不扛得住（负载门禁.mjs，CPU/内存 ≥90% 就拒） ——
if (needAck && !argv.includes('--force') && fs.existsSync(GATE)) {
  const r = spawnSync(process.execPath, [GATE, '--quiet'], { encoding: 'utf8' })
  if (r.status !== 0) {
    console.log((r.stdout || '').trim() || '⛔ 负载过高，拒绝派单')
    console.log('   （机器正忙，等负载降下来再派；确实要派：加 --force）')
    process.exit(3)
  }
}

// T-20261210-112：写分片（通知\<场景>.md）+ 索引 + 全局滚动窗（各场景只读自己那份，≤10KB）

// 需要回执的才进看板（JSON 为真源，md 由 看板.mjs 渲染）
// 叫醒瘦身（T-076）：卡号要回填进叫醒那一行
let taskNo = String(val('--task') || '')
// 复用已有卡时要先确认它真的在看板上（否则回执会指向一张空卡，等于刷了个假进度）
function cardOf(id) {
  try {
    const db = JSON.parse(fs.readFileSync(KANBAN_JSON, 'utf8'))
    return (db.tasks || []).find((t) => t.id === id) || null
  } catch (e) { return null }
}
const reusedCard = taskNo ? cardOf(taskNo) : null
// T-20261211-151：卡已经 done/cancel/block 时再挂回执就是刷假进度 ⇒ 直接拒发
if (reusedCard && !['todo', 'doing'].includes(reusedCard.state)) {
  console.error('✗ --task ' + taskNo + ' 现在是 ' + reusedCard.state + '，只在 todo/doing 的卡上挂回执（done 的卡直接找派单人，别再挂回它）')
  process.exit(2)
}
if (taskNo && !reusedCard) {
  console.error('✗ --task ' + taskNo + ' 在看板上不存在（回执会指向空卡）。先 node 工具/看板.mjs 看 确认卡号，或去掉 --task 让它自动建卡')
  process.exit(2)
}
// T-20261210-127：一次派单一个 wake_id，看板卡与叫醒链路共用（事件流靠它串链）
// 复用卡就沿用卡自己的 wake_id，事件流才对得上同一条链
const wakeId = needAck
  ? ((reusedCard && reusedCard.wake_id) ? String(reusedCard.wake_id)
    : ('wk_' + new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14) + '_' + Math.random().toString(36).slice(2, 8)))
  : ''
function fire(type, id, payload) {
  try { appendEvent(type, id, { actor: from, correlation_id: corr || wakeId || '', payload }) } catch (e) {
    console.error('! 事件没写成（不挡发送）：' + ((e && e.message) || e))
  }
}
let freshCard = false
let replyFiled = false
if (taskNo && reusedCard) {
  // T-20261211-156（宿主：派单人只收到摘要指针）：带 --task 的正文直接进卡，别指望摘要传递内容。
  console.log('  ↺ 复用已有卡 ' + taskNo + '（不再建卡，也不改它的标题）')
  if (fs.existsSync(KANBAN_TOOL)) {
    const rr = spawnSync(process.execPath, [KANBAN_TOOL, '回执', '--id', taskNo, '--by', from, '--note', text], { encoding: 'utf8' })
    if (rr.status === 0) {
      replyFiled = true
      console.log('  ' + String(rr.stdout || '').trim().split('\n')[0])
    } else {
      console.log('  ! 回执没挂进卡（不挡发送）：' + ((rr.stderr || rr.stdout || '').trim() || '未知错误'))
    }
  }
}
if (needAck && !taskNo) {
  if (fs.existsSync(KANBAN_TOOL)) {
    const r = spawnSync(process.execPath, [KANBAN_TOOL, '建', '--to', to, '--from', from, '--title', text, '--ack', '需要', '--无dod', '--no-叫醒', ...(panel ? ['--panel', panel.all ? '全员' : panel.id] : []), ...(wakeId ? ['--wake-id', wakeId] : []), ...(goalFlag ? (goalRounds ? ['--goal', goalRounds] : ['--goal']) : []), ...(trigJson ? ['--triggers-json', trigJson] : [])], { encoding: 'utf8' })
    if (r.status === 0) {
      const first = (r.stdout || '').trim().split('\n')[0]
      console.log('  ' + first)
      // 契约测试（2026-12-09）：建卡说成功，2 秒内 看板.json 必须含这张卡的 id —— 否则 UI 就是看不见
      const m = /T-\d{8}-\d{3}/.exec(first)
      if (m) {
        taskNo = m[0]
        freshCard = true
        fire('card.dispatched', taskNo, { from, to, wake_id: wakeId, card_id: taskNo, panel: panel ? (panel.all ? '全员' : panel.id) : '' })
        const jf = path.join(SHARED, '看板.json')
        let ok = false
        const t0 = Date.now()
        while (Date.now() - t0 < 2000) {
          try { if (fs.readFileSync(jf, 'utf8').includes(m[0])) { ok = true; break } } catch (e) { console.error("[降级] 工具/发消息.mjs:513：" + ((e && e.message) || e)) }
        }
        if (!ok) {
          console.log('✗ 契约失败：建卡返回 ' + m[0] + '，但 2 秒后 看板.json 里没有它（UI 看不见 ⇒ 等于没派）')
          process.exit(3)
        }
      }
    }
    else console.log('! 建卡失败：' + ((r.stderr || r.stdout || '').trim() || '未知错误'))
  } else {
    ensure(KANBAN, KANBAN_HEAD)
    const k = fs.readFileSync(KANBAN, 'utf8')
    const item = `- [ ] [${ts()}] → ${to}：${text}${who}`
    const patched = k.includes('## 待办')
      ? k.replace('## 待办\n', '## 待办\n\n' + item)
      : k + '\n## 待办\n\n' + item + '\n'
    fs.writeFileSync(KANBAN, patched.replace(/\n{3,}/g, '\n\n'), 'utf8')
  }
}

// 目标场景的记忆里只挂一次指针（T-20261210-112：通知已分片，逐条抄进场景记忆会把主文件撑爆）
const memFile = path.join(MEM, to, '场景私有记忆.md')
if (fs.existsSync(memFile)) {
  let t = fs.readFileSync(memFile, 'utf8')
  if (!t.includes('## 〇-通知')) {
    t += '\n## 〇-通知\n\n> 发给本场景的通知在 `_共享记忆\\通知\\' + path.basename(to) + '.md`（最近 20 条摘要见 `通知\\_索引.md`）。\n'
    fs.writeFileSync(memFile, t, 'utf8')
  }
} else {
  console.log('! 目标场景没有记忆文件：' + memFile + '（只写进了通知/看板）')
}

audit({ at: new Date().toISOString(), from, to, capability, task: taskId, corr, hop, ttl, ack: needAck, ok: true, sender_verified: SENDER.verified, sender_how: SENDER.how, confirm: null })
console.log('✓ 已发：' + toLabel + (needAck ? (freshCard ? '（需回执，已进任务看板「待办」）' : '（需回执，复用卡 ' + taskNo + '）') : '（不需要回执）'))
// 叫醒队列（T-062/T-064）：派单落盘 ⇒ 目标工作台窗口 1.5s 内自己把这条消息送进会话，
// 宿主不用手动切场景。--no-叫醒 可跳过（自检 / 脚本化场景用）。
// 2026-12-10 契约（方案-叫醒链路-v1）：只有「需回执」的派单才叫醒（普通留言不打扰）；
//   panel 只写面板 id 字符串（壳按 x.id === panelId 匹配）；队列文件无 BOM 的 UTF-8。
// 叫醒瘦身（T-20261210-076，宿主：「叫醒需要发那么多文字吗」）：队列里只放一行，正文留在卡/消息记录。
//   --brief "自定引子" 覆盖；--full 保留长文（调试用）；--叫醒 让普通留言也入队。
const briefCustom = val('--brief')
const wantFull = argv.includes('--full')
// 2026-12-11 宿主：「brief 静默不入队」＝bug。给 --brief 就是想要这一行进队列；
// 以前只有 --回执/--叫醒 才真入队，--brief 单独用会把「叫醒：…」打出来却压根没写队列（骗人）。
const wantWake = needAck || argv.includes('--叫醒') || !!briefCustom
// 无 T 号不许叫醒（自我复盘提：拿不到卡号就别叫，先建卡）——除非 --brief 自定义了整行
// 正文已经进卡的，摘要就只报「回执已进卡」，别拿 18 字截断当内容（T-20261211-156）
const wakeTs = new Date().toLocaleString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
let wakeBody
if (wantFull) {
  wakeBody = text
} else if (briefCustom) {
  wakeBody = briefCustom
} else {
  const h = from + '→' + (to || '?') + ' · '
  wakeBody = h + clipTitle(text, Math.max(8, 60 - h.length))
}
const wakeText = wantFull ? wakeBody : wakeBody + ' (' + wakeTs + ')'
if (!wantFull && !briefCustom && !taskNo && wantWake) {
  console.error('✗ 叫醒必须有 T 号：加 --回执 需要（自动建卡）或 --task <T-号>；纯告知别叫醒，或给 --brief 自定义整行')
  process.exit(2)
}
let wakeQueued = false
let wakeWhy = ''
if (wantWake && !noWake) {
  try {
    const qDir = path.join(SHARED, '_叫醒队列')
    fs.mkdirSync(qDir, { recursive: true })    // 多面板场景要全叫（宿主 2026-12-10 17:34：只叫到内核，外核一直收不到）
    // 2026-12-11 T-20261211-205：以前没面板时兜底成 [""] ⇒ 队列里落一个 panel:"" 的文件，
    // 壳送不出去、重试 6 次改名 .failed，而这里照样打印「叫醒：…」——看着像成功，实际静默丢件。
    // 现在：找不到 AI 面板就不写队列，并把原因打出来。
    // 纯记忆库（没装外壳/离线测试）时没有面板表可查：保留旧的空面板投递，壳不在自然不会有人消费；
    // 有外壳却解析不到面板，才算真丢件（下面的 wakeWhy 分支）。
    const hasShell = fs.existsSync(path.join(ROOT, '外壳', 'scenarios'))
    const targets = (() => {
      if (panel && panel.id) return [panel.id]
      try {
        const sc = scenes().find((x) => x.id === to || x.name === to) || aliasScene(to) // to 是记忆目录名（如「工作台」），得先用别名换成场景
        if (!sc) { if (!hasShell) return ['']; wakeWhy = '场景不在外壳配置里：' + to; return [] }
        const list = ((sc.panels) || []).filter((p) => p.ai).map((p) => p.id)
        if (!list.length) wakeWhy = '目标没有 AI 面板：' + to + '（panels 里没有 ai:true 的）'
        return list
      } catch (e) { wakeWhy = '场景解析失败：' + ((e && e.message) || e); return [] }
    })()
    // 叫醒限速 + 幂等：同一动作不重复叫，场景近 1 小时最多 DSH_WAKE_LIMIT 次
    const wkey = (taskNo || wakeId || corr) + '|' + to + '|发消息'
    if (targets.length) {
      const g = wakeGuard(wkey, to)
      if (!g.ok) {
        wakeAudit({ at: new Date().toISOString(), event: 'throttled', from, to, panel: '', corr, wake_id: wakeId, card_id: taskNo, by: '发消息', wake_key: wkey, reason: g.reason, detail: g.detail, sender_verified: SENDER.verified, sender_how: SENDER.how, confirm: null })
        wakeWhy = '叫醒被拦：' + g.reason + '（' + g.detail + '）'
        targets.length = 0
      }
    }
    for (const panelId of targets) {
      const rec = {
        at: new Date().toISOString(), from, to, scene: to,
        panel: panelId, corr, needAck, text: wakeText,
        wake_id: wakeId, card_id: taskNo,     // T-20261210-127：叫醒必须能追到卡
      }
      const nm = to + (panelId ? '-' + panelId : '') + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '.json'
      fs.writeFileSync(path.join(qDir, nm), JSON.stringify(rec), 'utf8')
      try {
        fs.appendFileSync(path.join(SHARED, '叫醒审计.jsonl'),
          JSON.stringify({ at: rec.at, event: 'enqueue', from, to, panel: panelId, corr, file: nm, wake_id: wakeId, card_id: taskNo, by: '发消息', wake_key: wkey, sender_verified: SENDER.verified, sender_how: SENDER.how, confirm: null }) + '\n', 'utf8')
        fire('wake.enqueue', wakeId || nm, { wake_id: wakeId, card_id: taskNo, to, panel: panelId, file: nm })
      } catch (e) { console.error("[降级] 工具/发消息.mjs:619：" + ((e && e.message) || e)) }
      wakeQueued = true
    }
  } catch (e) {
    console.log('! 叫醒队列写入失败（不挡发送）：' + ((e && e.message) || e))
  }
}
if (wantWake && wakeText) {
  if (wakeQueued) console.log('　叫醒：' + wakeText)
  else {
    const why = noWake ? '--no-叫醒' : (typeof wakeWhy === 'string' && wakeWhy ? wakeWhy : '没找到要叫的面板')
    console.log('　叫醒：未入队（' + why + '）· 引子：' + wakeText)
  }
}

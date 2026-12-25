#!/usr/bin/env node
/**
 * 白名单执行器（安全边界补项 · opt-in，不改任何现有工具的默认行为）
 *
 * 默认拒绝：只放行「当前 node + 白名单里的脚本 + 无危险字符的参数」。
 * 白名单可配置：工具\白名单.json ｜ --白名单 <文件> ｜ 环境变量 DSH_WHITELIST。
 * 本执行器是可选入口；现有脚本照旧直接跑，不经过这里。
 *
 * 用法：
 *   node 工具\白名单执行器.mjs --list [--json] [--白名单 <文件>]
 *   node 工具\白名单执行器.mjs --check -- node 工具\看板.mjs 看 --id T-...
 *   node 工具\白名单执行器.mjs --exec  -- node 工具\看板.mjs 看 --id T-...
 *   可选：--by <署名>（写审计用；默认取 DSH_SCENE_NAME / DSH_SESSION_ID 映射）
 *
 * 退出码：0 放行/子命令成功；2 拒绝或用法错；其他 = 子命令自己的退出码。
 * 审计：引擎数据\.dsh\场景记忆\_共享记忆\白名单执行审计.jsonl（谁 / 命令 / 结果）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const MEM = process.env.DSH_SCENE_MEMORY || path.join(ROOT, '引擎数据', '.dsh', '场景记忆')
const SHARED = path.join(MEM, '_共享记忆')
const AUDIT = path.join(SHARED, '白名单执行审计.jsonl')
const DEFAULT_CONFIG = path.join(HERE, '白名单.json')
const DEFAULT_ALLOW = ['工具/看板.mjs', '工具/发消息.mjs', '工具/场景记忆.mjs', '工具/安全自检.mjs']

const argv = process.argv.slice(2)
let mode = ''
let asJson = false
let configArg = ''
let byArg = ''
let cmd = []

for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--') { cmd = argv.slice(i + 1); break }
  if (cmd.length) { cmd.push(a); continue }
  if (a === '--list') mode = 'list'
  else if (a === '--check') mode = 'check'
  else if (a === '--exec') mode = 'exec'
  else if (a === '--json') asJson = true
  else if (a === '--白名单') { configArg = String(argv[++i] || ''); if (!configArg) mode = 'bad' }
  else if (a === '--by') { byArg = String(argv[++i] || ''); if (!byArg) mode = 'bad' }
  else if (a === '--help' || a === '-h') mode = 'help'
  else if ((mode === 'check' || mode === 'exec') && !cmd.length) { cmd = argv.slice(i); break }
  else { mode = 'bad' }
}

function usage(msg) {
  if (msg) console.error('⛔ ' + msg)
  console.error('用法：')
  console.error('  node 工具\\白名单执行器.mjs --list [--json] [--白名单 <文件>]')
  console.error('  node 工具\\白名单执行器.mjs --check -- node 工具\\看板.mjs 看 --id T-...')
  console.error('  node 工具\\白名单执行器.mjs --exec  -- node 工具\\看板.mjs 看 --id T-...')
  process.exit(2)
}

function samePath(a, b) {
  return path.resolve(a).replace(/\\/g, '/').toLowerCase() === path.resolve(b).replace(/\\/g, '/').toLowerCase()
}

function loadAllow() {
  let file = configArg || process.env.DSH_WHITELIST || ''
  if (!file && fs.existsSync(DEFAULT_CONFIG)) file = DEFAULT_CONFIG
  if (!file) return { source: '内置默认', allow: DEFAULT_ALLOW.map((raw) => ({ raw, abs: path.resolve(ROOT, raw) })) }
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    usage('白名单文件读不了或不是合法 JSON：' + file + '（' + e.message + '）')
  }
  const arr = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.allow) ? raw.allow : null)
  if (!arr) usage('白名单格式应为 {"allow":["工具/xxx.mjs"]} 或字符串数组：' + file)
  const allow = arr
    .filter((x) => typeof x === 'string' && x.trim())
    .map((rawName) => ({ raw: rawName.replace(/\\/g, '/'), abs: path.resolve(ROOT, rawName.replace(/\\/g, '/')) }))
  return { source: file, allow }
}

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
    } catch (e) { console.error("[降级] 工具/白名单执行器.mjs:97：" + ((e && e.message) || e)) }
  }
  return ''
}
function whoami() {
  if (byArg) return { name: byArg, how: '--by' }
  const env = process.env.DSH_SCENE_NAME || process.env.DSH_SCENE
  if (env) return { name: env, how: '环境变量' }
  const hit = sceneOfSession(String(process.env.DSH_SESSION_ID || '').trim())
  if (hit) return { name: hit, how: '会话 ' + String(process.env.DSH_SESSION_ID).slice(0, 17) + '…' }
  return { name: '未署名', how: '' }
}
const WHO = whoami()

function audit(o) {
  try {
    fs.mkdirSync(SHARED, { recursive: true })
    fs.appendFileSync(AUDIT, JSON.stringify(o) + '\n', 'utf8')
  } catch (e) { /* 审计失败不阻断主流程，但打一行到 stderr */ console.error('! 审计写入失败：' + e.message) }
}

// 防参数注入：不经过 shell（spawn shell:false），并保守拒绝含 shell 元字符的参数
const META = /[;&|`$<>\r\n\0]/

function validate(list) {
  if (!cmd.length) return { ok: false, reason: '缺少命令（--check/--exec 后写：-- node 工具\\看板.mjs …）' }
  const exeRaw = cmd[0]
  const isNode = exeRaw === 'node' || exeRaw === 'node.exe' || samePath(exeRaw, process.execPath)
  if (!isNode) return { ok: false, reason: '可执行文件不在白名单（只允许 node）：' + exeRaw }
  if (cmd.length < 2) return { ok: false, reason: '缺少脚本路径' }
  const scriptRaw = String(cmd[1]).replace(/\\/g, '/')
  if (scriptRaw.startsWith('-')) return { ok: false, reason: '脚本位置不允许 node 选项（-e/--eval 等）：' + scriptRaw }
  if (scriptRaw.split('/').some((s) => s === '..')) return { ok: false, reason: '脚本路径不允许 .. 穿越：' + scriptRaw }
  if (path.isAbsolute(scriptRaw) || /^[a-zA-Z]:\//.test(scriptRaw)) return { ok: false, reason: '脚本必须写相对项目根目录的路径：' + scriptRaw }
  const abs = path.resolve(ROOT, scriptRaw)
  const hit = list.allow.find((e) => samePath(e.abs, abs))
  if (!hit) return { ok: false, reason: '脚本不在白名单：' + scriptRaw }
  const args = cmd.slice(2)
  for (const a of args) {
    if (META.test(a)) return { ok: false, reason: '参数含危险字符（防注入，拒绝）：' + String(a).slice(0, 60) }
  }
  return { ok: true, exe: process.execPath, script: abs, scriptRaw, args, allowRaw: hit.raw }
}

const { source, allow } = loadAllow()

if (!mode || mode === 'help' || mode === 'bad') usage(mode === 'bad' ? '参数不认识或缺少值' : '')

if (mode === 'list') {
  if (asJson) {
    console.log(JSON.stringify({ source, count: allow.length, allow: allow.map((e) => e.raw) }, null, 2))
  } else {
    console.log('白名单执行器 · 来源：' + source + ' · 放行脚本 ' + allow.length + ' 个')
    for (const e of allow) console.log('  - node ' + e.raw)
  }
  process.exit(0)
}

const v = validate({ allow })
const baseAudit = {
  ts: new Date().toISOString(),
  who: WHO.name,
  who_how: WHO.how,
  mode,
  cmd: cmd.slice(),
  allowed: v.ok,
  reason: v.ok ? '' : v.reason,
}

if (mode === 'check') {
  audit({ ...baseAudit, exit: null })
  if (asJson) console.log(JSON.stringify({ allowed: v.ok, reason: v.reason || '', who: WHO.name, cmd }, null, 2))
  else if (v.ok) console.log('✓ 放行：node ' + v.scriptRaw + (v.args.length ? ' ' + v.args.join(' ') : ''))
  else console.error('✗ 拒绝：' + v.reason)
  process.exit(v.ok ? 0 : 2)
}

// mode === 'exec'
if (!v.ok) {
  audit({ ...baseAudit, exit: null })
  if (asJson) console.log(JSON.stringify({ allowed: false, reason: v.reason, who: WHO.name, cmd }, null, 2))
  else console.error('✗ 拒绝：' + v.reason)
  process.exit(2)
}

if (asJson) console.log(JSON.stringify({ allowed: true, who: WHO.name, cmd, script: v.scriptRaw }, null, 2))
else console.log('▶ 放行执行：node ' + v.scriptRaw + (v.args.length ? ' ' + v.args.join(' ') : '') + '（' + WHO.name + '）')

const t0 = Date.now()
const r = spawnSync(v.exe, [v.script, ...v.args], {
  cwd: ROOT,
  stdio: 'inherit',
  shell: false, // 绝不经过 shell
  env: { ...process.env, NODE_OPTIONS: '' }, // 清掉 NODE_OPTIONS，防环境注入
})
const exit = r.error ? 1 : (typeof r.status === 'number' ? r.status : 1)
audit({
  ...baseAudit,
  exit,
  duration_ms: Date.now() - t0,
  ...(r.error ? { error: r.error.message } : {}),
})
if (r.error) console.error('✗ 启动失败：' + r.error.message)
process.exit(exit)

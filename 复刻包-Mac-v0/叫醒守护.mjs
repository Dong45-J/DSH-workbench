#!/usr/bin/env node
/**
 * 叫醒守护.mjs —— Mac 版工作台的「常驻监督员」。
 *
 * 干三件事：
 *   1. 网页版没开就替你开（dsh web --no-open），顺手把 token 抓住
 *   2. 每 1.5 秒看一次 `引擎数据/.dsh/场景记忆/_共享记忆/_叫醒队列/`，
 *      有派单就通过 /api/session/prompt 说给对应场景（等价于壳里那套叫醒）
 *   3. 场景没配会话 / 网页版起不来 → 落一个兜底文件 + 终端响铃（不吞消息）
 *
 * 用法：
 *   node 叫醒守护.mjs                  # 常驻：负责开网页版 + 叫醒
 *   node 叫醒守护.mjs --会话列表        # 列出网页版里的会话 id 和标题（用来填映射）
 *   node 叫醒守护.mjs --一次            # 只扫一遍队列就退出（测试用）
 *   node 叫醒守护.mjs --到 ~/wb         # 工作台目录不在默认位置时指定
 *
 * 依赖：零第三方包（Node 18+ 原生 fetch）；网页版本身要装 @deepseek-ai/dsh。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const flagVal = (k) => { const i = args.indexOf(k); return i >= 0 ? (args[i + 1] || '') : '' }
const PORT = String(flagVal('--port') || process.env.DSH_PORT || '3083')
const BASE_URL = 'http://127.0.0.1:' + PORT
const ONCE = args.includes('--一次')
const LIST = args.includes('--会话列表')

function findRoot() {
  const explicit = flagVal('--到') || process.env.DSH_WORKBENCH_ROOT
  if (explicit) return path.resolve(explicit)
  for (const cand of [process.cwd(), HERE]) {
    let d = path.resolve(cand)
    for (let i = 0; i < 6; i++) {
      if (fs.existsSync(path.join(d, '引擎数据', '.dsh'))) return d
      const up = path.dirname(d)
      if (up === d) break
      d = up
    }
  }
  return path.resolve(HERE)
}
const ROOT = findRoot()
const MEM = path.join(ROOT, '引擎数据', '.dsh', '场景记忆')
const SHARED = path.join(MEM, '_共享记忆')
const QUEUE = path.join(SHARED, '_叫醒队列')
const MAP_FILE = path.join(SHARED, '叫醒映射.json')
const AUDIT = path.join(SHARED, '叫醒审计.jsonl')
const FALLBACK = path.join(QUEUE, '兜底-叫醒.md')

const log = (...a) => console.log(new Date().toLocaleTimeString('zh-CN', { hour12: false }), ...a)
const bell = () => { try { process.stdout.write('\u0007') } catch { /* 管道里响不了，忽略 */ } }
function audit(rec) {
  try { fs.appendFileSync(AUDIT, JSON.stringify(rec) + '\n', 'utf8') } catch { /* 审计写不进去不挡事 */ }
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

// ---------- 1) 网页版：探测 / 拉起 / 抓 token ----------
let cookieHeader = ''
async function probe() {
  try {
    const r = await fetch(BASE_URL + '/', { signal: AbortSignal.timeout(3000) })
    return r.status // 401=活着但没登录；200=活着
  } catch { return 0 }
}
async function startServer() {
  const envPath = [process.env.PATH || '', '/usr/local/bin', '/opt/homebrew/bin', path.join(os.homedir(), '.npm-global', 'bin')].join(':')
  const env = { ...process.env, PATH: envPath, DSH_HOME: path.join(ROOT, '引擎数据', '.dsh'), DSH_PROFILE: 'web' }
  const candidates = [
    ['dsh', ['web', '--no-open', '--port', PORT]],
    ['npx', ['--yes', '@deepseek-ai/dsh', 'web', '--no-open', '--port', PORT]],
  ]
  for (const [cmd, argv] of candidates) {
    try {
      const child = spawn(cmd, argv, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: false })
      let token = ''
      let buf = ''
      const onData = (chunk) => {
        buf += chunk.toString()
        const m = buf.match(/http:\/\/127\.0\.0\.1:[0-9]+\/\?token=([A-Za-z0-9_-]+)/)
        if (m) token = m[1]
      }
      child.stdout.on('data', onData)
      child.stderr.on('data', onData)
      log('· 已拉起网页版（' + cmd + '），等它就绪…')
      for (let i = 0; i < 60; i++) {
        await sleep(1000)
        if (token && (await probe()) > 0) { log('· 网页版就绪：' + BASE_URL + '/?token=' + token); return token }
        if (child.exitCode !== null) { log('! ' + cmd + ' 退出（code ' + child.exitCode + '），换下一种启动方式'); break }
      }
      try { child.kill() } catch { /* ignore */ }
    } catch (e) { log('! 启动 ' + cmd + ' 失败：' + (e && e.message || e)) }
  }
  return ''
}
async function login(token) {
  const r = await fetch(BASE_URL + '/?token=' + encodeURIComponent(token), { redirect: 'manual' })
  const raw = r.headers.getSetCookie ? r.headers.getSetCookie() : (r.headers.get('set-cookie') ? [r.headers.get('set-cookie')] : [])
  const pairs = raw.map((c) => c.split(';')[0].trim()).filter(Boolean)
  cookieHeader = pairs.join('; ')
  return cookieHeader.length > 0
}
async function ensureServer() {
  const up = await probe()
  if (up > 0) {
    log('· 网页版已经在跑（' + BASE_URL + '），直接接管')
    // 已在跑时拿不到 token：让用户把浏览器里那次打开的 token 贴进来（可选）
    const t = flagVal('--token')
    if (t) await login(t)
    return true
  }
  const token = await startServer()
  if (!token) { log('! 网页版起不来。先手动跑：dsh web，再回来执行本脚本'); return false }
  if (!(await login(token))) { log('! token 换 cookie 失败'); return false }
  return true
}

// ---------- 2) 会话 RPC ----------
async function rpc(method, argsObj) {
  const body = { type: 'client-request', rpcId: 'wake-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7), method, payload: { args: argsObj } }
  const r = await fetch(BASE_URL + '/api/session/' + method.split('/')[1], {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookieHeader ? { cookie: cookieHeader } : {}) },
    body: JSON.stringify(body),
  })
  let j = null
  try { j = await r.json() } catch { /* 保留下面的报错 */ }
  return { status: r.status, result: (j && j.result) || null }
}
async function listSessions() {
  const r = await rpc('session/list', { _request: {} })
  if (!r.result || !r.result.ok) return { ok: false, err: JSON.stringify(r.result || r.status).slice(0, 200) }
  const items = (r.result.value && r.result.value.items) || []
  return { ok: true, items: items.map((x) => ({
    sessionId: x.sessionId,
    title: (x.projections && x.projections.values && x.projections.values.title) || '',
    running: !!x.running,
  })) }
}

// ---------- 3) 场景名 → sessionId ----------
function readMapping() {
  try { return JSON.parse(fs.readFileSync(MAP_FILE, 'utf8')) } catch { return {} }
}
function scenarioSession(scene) {
  const dir = path.join(ROOT, '外壳', 'scenarios')
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json') || f.startsWith('_')) continue
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
      if (j && (j.name === scene || j.id === scene)) {
        const p = (j.panels || []).find((x) => x && x.sessionId)
        if (p) return p.sessionId
      }
    }
  } catch { /* 没有外壳目录就跳过 */ }
  return ''
}
async function resolveSession(scene) {
  const m = readMapping()
  if (m[scene]) return { sid: m[scene], how: '映射表' }
  const s = scenarioSession(scene)
  if (s) return { sid: s, how: 'scenarios' }
  const list = await listSessions()
  if (list.ok) {
    const hit = list.items.find((x) => x.title && (x.title.includes(scene) || scene.includes(x.title)))
    if (hit) return { sid: hit.sessionId, how: '标题匹配(' + hit.title + ')' }
  }
  return { sid: '', how: '' }
}

// ---------- 4) 叫醒 ----------
function readWake(file) {
  try {
    const raw = fs.readFileSync(path.join(QUEUE, file), 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(raw)
  } catch { return null }
}
function bumpTries(file, rec) {
  const n = (rec._tries || 0) + 1
  try {
    fs.writeFileSync(path.join(QUEUE, file), JSON.stringify({ ...rec, _tries: n }), 'utf8')
  } catch { /* ignore */ }
  return n
}
function fail(file, rec, why) {
  try { fs.renameSync(path.join(QUEUE, file), path.join(QUEUE, file + '.failed')) } catch { /* ignore */ }
  audit({ at: new Date().toISOString(), event: 'failed', from: rec.from, to: rec.to, scene: rec.scene, why, file })
  log('✗ 送不出去（' + why + '）：' + file)
}
async function wakeOne(file) {
  const rec = readWake(file)
  if (!rec) {
    // 解析不了别当没看见：留 .bad 现场，人还能打开看是谁发的
    try { fs.renameSync(path.join(QUEUE, file), path.join(QUEUE, file + '.bad')) } catch { /* ignore */ }
    log('! 叫醒文件读不了，已改名 .bad：' + file)
    return
  }
  const scene = rec.scene || rec.to || ''
  const text = rec.text || ''
  if (!text) { fail(file, rec, '没有正文'); return }
  const { sid, how } = await resolveSession(scene)
  if (!sid) {
    const n = bumpTries(file, rec)
    if (n >= 6) { fail(file, rec, '场景没配会话（在 叫醒映射.json 里加 "' + scene + '": "session-…"）'); return }
    bell()
    try {
      fs.appendFileSync(FALLBACK, '- ' + new Date().toISOString() + ' 来自「' + (rec.from || '?') + '」→「' + scene + '」：' + text + '\n', 'utf8')
    } catch { /* ignore */ }
    log('· 没找到「' + scene + '」的会话，已记兜底文件并响铃（第 ' + n + '/6 次）')
    return
  }
  const r = await rpc('session/prompt', {
    request: {
      requestId: rec.wake_id || ('wake-' + Date.now()),
      sessionId: sid,
      mode: 'queue',
      content: [{ type: 'text', text }],
      clientTimeZone: 'Asia/Shanghai',
    },
  })
  const ok = !!(r.result && r.result.ok && r.result.value && r.result.value.accepted)
  if (ok) {
    try { fs.unlinkSync(path.join(QUEUE, file)) } catch { /* ignore */ }
    audit({ at: new Date().toISOString(), event: 'delivered', from: rec.from, to: rec.to, scene, sessionId: sid, how, file })
    log('✓ 叫醒「' + scene + '」（' + how + '）· ' + text.slice(0, 40))
  } else {
    const n = bumpTries(file, rec)
    const err = (r.result && r.result.error && (r.result.error.code + ' / ' + r.result.error.message)) || ('HTTP ' + r.status)
    if (n >= 6) fail(file, rec, err)
    else log('· 没送达（' + err + '），留着重试（第 ' + n + '/6 次）')
  }
}
async function scan() {
  if (!fs.existsSync(QUEUE)) return
  let files = []
  try { files = fs.readdirSync(QUEUE).filter((f) => f.endsWith('.json')) } catch { return }
  for (const f of files) await wakeOne(f)
}

// ---------- 5) main ----------
async function main() {
  log('工作台目录：' + ROOT)
  if (!fs.existsSync(path.join(ROOT, '引擎数据', '.dsh'))) {
    log('! 这个目录不像工作台（没有 引擎数据/.dsh）。先跑 node 播种.mjs，或用 --到 指定目录')
    process.exit(1)
  }
  const ok = await ensureServer()
  if (!ok) process.exit(1)

  if (LIST) {
    const r = await listSessions()
    if (!r.ok) { log('! 取会话列表失败：' + r.err); process.exit(1) }
    console.log('\n网页版里的会话（把 sessionId 填进 叫醒映射.json）：')
    for (const x of r.items) console.log('  ' + x.sessionId + '  ' + (x.running ? '● 在跑' : '○ 空闲') + '  ' + (x.title || '（无标题）'))
    console.log('')
    return
  }

  if (ONCE) { await scan(); return }
  log('· 开始盯叫醒队列（每 1.5 秒）：' + QUEUE)
  await scan()
  setInterval(() => { scan().catch((e) => log('! 扫描出错：' + (e && e.message || e))) }, 1500)
}
main().catch((e) => { log('! 出错退出：' + (e && e.stack || e)); process.exit(1) })
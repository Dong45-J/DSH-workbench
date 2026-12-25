// goal绑定.mjs —— 看板卡 ↔ 引擎 goal 的桥（唯一实现）
//
// 背景（2026-12-11 宿主「动手」）：引擎的 goal 是**会话内**的自动推进器
//   （create_goal → 每轮结束自动排下一轮，直到 complete/blocked）。看板的卡是**跨场景**的，
//   两者之前完全脱节 ⇒ 长活派出去以后只能靠人催。
//   这里把桥搭在「引擎网关」上：Node 侧用 外壳\data\engine-token.json 的 token（回退 server.log）换 cookie，
//   直接 POST /api/goals/*（和 外壳\scripts\归档会话.mjs 同一个套路，已验证可行）。
//
// 铁律：
//   - 所有失败都 fail-soft，返回 {ok:false, err}，**绝不**抛到调用方把看板卡搞脏；
//   - 写一行审计到 _共享记忆\goal绑定.jsonl（谁、哪张卡、哪条会话、哪个 goal、结果）；
//   - 不碰看板.json（看板自己持有锁，这个模块只被看板调用、由看板落字段）。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const BASE = process.env.DSH_GUI_BASE || 'http://127.0.0.1:3083'
const TIMEOUT_MS = 3000

const MEM = process.env.DSH_SCENE_MEMORY || path.join(ROOT, '引擎数据', '.dsh', '场景记忆')
const SHARED = path.join(MEM, '_共享记忆')
const LOG = path.join(SHARED, 'goal绑定.jsonl')

/**
 * 取引擎网关 token：
 *   1) 优先读 外壳\data\engine-token.json 的 token 字段（T-20261220-284；server.log 已打码，不再含 ?token=）；
 *   2) 读不到再回退 外壳\server.log / server.log 里最新一条 ?token= 地址（老版本 GUI 仍可用）。
 */
function findToken() {
  for (const rel of [['外壳', 'data', 'engine-token.json'], ['data', 'engine-token.json']]) {
    const p = path.join(ROOT, ...rel)
    if (!fs.existsSync(p)) continue
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'))
      const t = typeof j.token === 'string' ? j.token.trim() : ''
      if (t) return t
    } catch (e) { console.error("[降级] 工具/goal绑定.mjs:token：" + ((e && e.message) || e)) }
  }
  for (const rel of [['外壳', 'server.log'], ['server.log']]) {
    const p = path.join(ROOT, ...rel)
    if (!fs.existsSync(p)) continue
    const m = [...fs.readFileSync(p, 'utf8').matchAll(/\?token=([A-Za-z0-9._-]{8,})/g)]
    if (m.length) return m[m.length - 1][1]
  }
  return ''
}

/** token → cookie，返回一个 (method, args) => Promise<{ok, value, code, err}>。 */
async function connect() {
  const token = findToken()
  if (!token) throw new Error('拿不到 token（引擎没开？server.log 里没有 ?token=）')
  const res = await fetch(BASE + '/?token=' + token, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) })
  const cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')])
    .filter(Boolean).map((c) => c.split(';')[0]).join('; ')
  if (!cookie) throw new Error('拿不到 cookie（token 过期？）')
  return async (method, args) => {
    const r = await fetch(BASE + '/api/' + method, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId: 'goal-' + Date.now(), method, payload: { args } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const text = await r.text()
    let j = null
    try { j = JSON.parse(text) } catch (e) { console.error("[降级] 工具/goal绑定.mjs:54：" + ((e && e.message) || e)) }
    const result = j && j.result
    if (!result) return { ok: false, code: 'http_' + r.status, err: text.slice(0, 200) }
    if (result.ok) return { ok: true, value: result.value }
    return { ok: false, code: (result.error && result.error.code) || 'rpc_error', err: (result.error && result.error.message) || '' }
  }
}

/** 记一行审计；写不进去不影响调用方。 */
function audit(rec) {
  try {
    fs.mkdirSync(SHARED, { recursive: true })
    fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), ...rec }) + '\n', 'utf8')
  } catch (e) { console.error("[降级] 工具/goal绑定.mjs:67：" + ((e && e.message) || e)) }
}

/** 统一包一层：网络异常/超时也翻成 {ok:false}。 */
async function guard(kind, rec, fn) {
  try {
    const out = await fn()
    audit({ kind, ...rec, ok: out.ok, code: out.code || '', err: out.err || '', ref: out.value && out.value.ref })
    return out
  } catch (e) {
    const err = (e && e.message) || String(e)
    audit({ kind, ...rec, ok: false, code: 'exception', err })
    return { ok: false, code: 'exception', err }
  }
}

/**
 * 读会话当前 goal。
 * @returns {{ok:true, goal?:object}|{ok:false, code:string, err:string}}
 *   value 缺席 = 这条会话没有 goal（引擎对 undefined 不回传 value）。
 */
export async function goalGet(sessionId) {
  return guard('get', { sessionId }, async () => {
    const rpc = await connect()
    return rpc('goals/get', { agentId: sessionId })
  })
}

/** 建 goal（会立刻 armed；调用方要保证这一步是「接单方会话」）。 */
export async function goalCreate(sessionId, objective, maxGoalRounds) {
  return guard('create', { sessionId, maxGoalRounds }, async () => {
    const rpc = await connect()
    const r = await rpc('goals/create', { agentId: sessionId, request: { objective, maxGoalRounds } })
    // 网关回的是 {ref:{id,revision}}；统一成 ref 方便调用方
    if (r.ok && r.value && r.value.ref) return { ok: true, ref: r.value.ref }
    return r
  })
}

/** 完成 goal（卡 done/cancel 时调；已完成/已清除视为成功，幂等）。 */
export async function goalComplete(sessionId, ref) {
  return guard('complete', { sessionId, ref }, async () => {
    const rpc = await connect()
    const r = await rpc('goals/complete', { agentId: sessionId, ref })
    if (!r.ok && (r.code === 'GOAL_INVALID_TRANSITION' || r.code === 'GOAL_NOT_FOUND' || r.code === 'GOAL_STALE_REVISION')) {
      return { ok: true, already: true, code: r.code }
    }
    return r
  })
}

/** 重新武装（重开会话后 goal 仍 active 但 disarmed ⇒ 必须在 idle 时 resume）。 */
export async function goalResume(sessionId, ref) {
  return guard('resume', { sessionId, ref }, async () => {
    const rpc = await connect()
    const r = await rpc('goals/resume', { agentId: sessionId, ref })
    if (!r.ok && r.code === 'GOAL_INVALID_TRANSITION') return { ok: true, already: true, code: r.code }
    return r
  })
}

/** 清掉 goal（留墓碑；卡被删/演练时用）。 */

/** 绑定流水的位置（体检/排查用）。 */


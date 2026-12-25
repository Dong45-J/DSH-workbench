// 会话清单.mjs —— 读引擎 RPC 的会话列表 / 工作区列表，用来核对"面板钉的 id 到底存不存在"
// 用法：node 外壳\scripts\会话清单.mjs            （默认 DSH_HOME=引擎数据\.dsh，base=http://127.0.0.1:3083）
//        node 外壳\scripts\会话清单.mjs --json     （原样输出 JSON）
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const asJson = args.includes('--json')
const root = path.resolve(import.meta.dirname, '..', '..')
const logFile = path.join(root, '外壳', 'server.log')
const BASE = process.env.DSH_GUI_BASE || 'http://127.0.0.1:3083'

const tokenFromLog = () => {
  const txt = fs.readFileSync(logFile, 'utf8')
  const m = [...txt.matchAll(/dsh web:\s*http:\/\/127\.0\.0\.1:\d+\/\?token=([A-Za-z0-9_\-]{16,})/g)].pop()
  if (!m) throw new Error('server.log 里没找到 dsh web token')
  return m[1]
}

const handshake = async () => {
  const token = process.env.DSH_TOKEN || tokenFromLog()
  const r = await fetch(`${BASE}/?token=${token}`, { redirect: 'manual' })
  const cookies = (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')].filter(Boolean))
    .map(c => String(c).split(';')[0]).join('; ')
  if (!cookies) throw new Error('握手没拿到 cookie（token 过期？）')
  return cookies
}

const makeRpc = (cookies) => async (method, payloadArgs = {}) => {
  const r = await fetch(`${BASE}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookies },
    body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method, payload: { args: payloadArgs } }),
  })
  const j = await r.json()
  const res = j.result || {}
  if (res.ok === false) throw new Error(`${method} 失败: ${JSON.stringify(res.error)}`)
  return res.value !== undefined ? res.value : res
}

const main = async () => {
  const rpc = makeRpc(await handshake())
  const out = {}
  for (const m of ['session/list']) {
    try { out[m] = await rpc(m, { _request: {} }) } catch (e) { out[m] = { error: String(e.message || e) } }
  }
  if (asJson) { console.log(JSON.stringify(out, null, 2)); return }
  const sessions = out['session/list']?.sessions || out['session/list'] || []
  const list = Array.isArray(sessions) ? sessions : (sessions.byId ? Object.values(sessions.byId) : [])
  console.log(`会话 ${list.length} 条：`)
  for (const s of list) console.log(`  ${s.id}  ${s.title ?? s.name ?? ''}  cwd=${s.cwd ?? '-'}  blank=${s.blank}`)
  const ws = out['workspace/list']?.items || out['workspace/list'] || []
  console.log(`工作区：${Array.isArray(ws) ? ws.length : '?'} 个`)
  for (const w of (Array.isArray(ws) ? ws : [])) console.log(`  ${w.workspaceId}  ${w.path}  会话=${(w.sessionIds || []).length}`)
}
main().catch(e => { console.error('✗ ' + (e.message || e)); process.exit(1) })
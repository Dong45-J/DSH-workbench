// 遥控器 MCP 服务（stdio）· 把 5 个短名暴露成 MCP 工具
// 模型只看得见这 5 个工具；配合关掉 exec，就没有任意 shell。
import readline from 'node:readline'
import { run, listTools, TOOLS, audit, resolveTool, ALIAS } from './核心.mjs'

const SERVER = { name: 'local-remote', version: '1.0.0' }
const PROTO = '2024-11-05'

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

const tools = listTools()

function handle(msg) {
  const { id, method, params } = msg || {}

  // 通知类（无 id）不回
  if (method === 'notifications/initialized' || method === 'initialized') return
  if (method === 'notifications/cancelled') return

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: (params && params.protocolVersion) || PROTO,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER
      }
    })
    return
  }
  if (method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return }

  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools } })
    return
  }

  if (method === 'tools/call') {
    const name = params && params.name
    const args = (params && params.arguments && params.arguments.args) || []
    const key = resolveTool(name)
    if (!key) {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `不支持：${name}。只认 kanban / dispatch / meeting / memcheck / graph` }], isError: true } })
      return
    }
    pending++
    run(key, Array.isArray(args) ? args : [String(args)], { from: 'mcp' }).then((r) => {
      const head = r.refused ? '' : (r.ok ? '' : '（执行失败）')
      send({
        jsonrpc: '2.0', id,
        result: { content: [{ type: 'text', text: head + r.text }], isError: !r.ok }
      })
    }).catch((e) => {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: '执行器异常：' + (e && e.message) }], isError: true } })
    }).finally(() => {
      pending--
      maybeExit()
    })
    return
  }

  if (method === 'resources/list') { send({ jsonrpc: '2.0', id, result: { resources: [] } }); return }
  if (method === 'prompts/list') { send({ jsonrpc: '2.0', id, result: { prompts: [] } }); return }

  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } })
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
let pending = 0
let closed = false
function maybeExit() {
  if (closed && pending === 0) process.exit(0)
}

rl.on('line', (line) => {
  const t = line.trim()
  if (!t) return
  let msg
  try { msg = JSON.parse(t) } catch { return }
  if (Array.isArray(msg)) { msg.forEach(handle); return }
  handle(msg)
})
rl.on('close', () => {
  closed = true
  if (pending === 0) process.exit(0)
  // 有在飞的调用：最多等 10s 把结果写完再退
  setTimeout(() => process.exit(0), 10000).unref()
})

process.on('uncaughtException', (e) => {
  try { audit({ event: 'mcp-error', reason: String(e && e.message) }) } catch (e) { console.error("[降级] 工具/遥控/mcp-server.mjs:95：" + ((e && e.message) || e)) }
  process.exit(1)
})
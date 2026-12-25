// 遥控器白名单执行器 · 核心
// 依据 文档\方法-Agent权限与沙箱.md §6：
//   1) 只认 5 个短名，其余拒绝并回执「不支持」
//   2) 不走 shell，spawn 固定 exe + 参数数组
//   3) 参数正则校验，拒 .. | & ; < > $ ( ) ` 换行
//   4) 密钥只在执行器环境里（本项目无密钥；仍做环境最小化）
//   5) 写操作要卡号（T-…），无卡号不执行；回显
//   另加：30s 超时、输出 4KB 截断、一次一个子进程、落审计

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

// 2026-12-14 宿主「路径变更核对」：仓库根不再写死。先认环境变量，再锚到脚本自身
//   （工具\遥控\核心.mjs → 上两级 = 源码根），搬目录/换盘符都不用改文件
const HERE = path.dirname(fileURLToPath(import.meta.url))
export const REPO = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..', '..')
export const TOOLS_DIR = path.join(REPO, '工具')
export const AUDIT_FILE = path.join(REPO, '引擎数据', '.dsh', '场景记忆', '_共享记忆', '遥控器审计.jsonl')

const NODE = process.execPath
const TIMEOUT_MS = 30000
const MAX_OUTPUT = 4096

// —— 短名映射表：只有这 4 个 ——
//   2026-12-14 路径核对：原第 3 个「会议」指向 工具\会议\会议.mjs，该能力 2026-12-10 已撤、
//   脚本与目录都已删除（备份\删除-会议-20261210\），留着只会让遥控器调一个不存在的文件。摘掉。
export const TOOLS = {
  看板: {
    script: path.join(TOOLS_DIR, '看板.mjs'),
    subs: ['看', '决策台', '健康', '今日', '认领', '进度', '完成', '等待', '阻塞', '取消', '归档', '建卡'],
    writeSubs: ['认领', '进度', '完成', '等待', '阻塞', '取消', '归档', '建卡'],
    needCard: ['认领', '进度', '完成', '等待', '阻塞', '取消', '归档'],
    flags: ['--id', '--by', '--note', '--reason', '--artifact', '--dry-run', '--json', '--keyword', '--to', '--title', '--ack'],
    desc: '看板读写。子命令：看/决策台/健康/今日（只读）、认领/完成/阻塞/等待/取消/归档（写，必须带 --id T-…）、建卡（必须带 --to 和 --title）'
  },
  发消息: {
    script: path.join(TOOLS_DIR, '发消息.mjs'),
    positionals: 'text',
    flags: ['--to', '--from', '--task', '--corr', '--hop', '--ttl', '--面板', '--叫醒', '--brief', '--回执', '--no-叫醒'],
    requireFlag: '--to',
    desc: '给某个场景发消息/派单（必须带 --to <场景>；派单请加 --叫醒 --task 或 --回执 需要）'
  },
  记忆检查: {
    script: path.join(TOOLS_DIR, '场景记忆.mjs'),
    fixed: ['check'],
    flags: ['--场景', '--json'],
    valueRules: { '--场景': /^[\u4e00-\u9fa5A-Za-z0-9_-]{1,30}$/ },
    desc: '场景记忆体检（只读）：check --场景 <场景名>'
  },
  神经图: {
    script: path.join(TOOLS_DIR, '神经图.mjs'),
    flags: ['--json', '--out', '--scene', '--场景'],
    desc: '神经图/协作图（只读，只允许生成到固定目录）'
  }
}

const BAD = /\.\.|[|&;<>$`()"'\\]|[\r\n]/

function nowIso() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  const off = -d.getTimezoneOffset()
  const sg = off >= 0 ? '+' : '-'
  const oh = p(Math.floor(Math.abs(off) / 60))
  const om = p(Math.abs(off) % 60)
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}${sg}${oh}:${om}`
}

export function audit(rec) {
  try {
    fs.mkdirSync(path.dirname(AUDIT_FILE), { recursive: true })
    fs.appendFileSync(AUDIT_FILE, JSON.stringify({ at: nowIso(), ...rec }) + '\n', 'utf8')
  } catch (e) { console.error("[降级] 工具/遥控/核心.mjs:76：" + ((e && e.message) || e)) }
}

function deny(tool, reason, args) {
  audit({ event: 'deny', tool, reason, args })
  return { ok: false, refused: true, reason, text: `不支持：${reason}` }
}

export function isSafeArg(s) {
  if (typeof s !== 'string') return false
  if (!s.length) return false
  // 黑名单制：不走 shell，所以只需挡住注入/穿越类字符；中文标点、= 、空格都放行
  if (BAD.test(s)) return false
  if (/[\u0000-\u001f\u007f]/.test(s)) return false // 控制字符含换行
  return true
}

// —— 参数校验 ——
export function validate(tool, args) {
  const spec = TOOLS[tool]
  if (!spec) return { ok: false, reason: `不在白名单（只认 ${Object.keys(TOOLS).join('/')}）` }
  if (!Array.isArray(args)) return { ok: false, reason: '参数必须是数组' }
  if (args.length > 12) return { ok: false, reason: '参数过多（>12）' }

  for (const a of args) {
    if (typeof a !== 'string') return { ok: false, reason: '参数必须是字符串' }
    if (a.length > 200) return { ok: false, reason: '单个参数过长（>200）' }
    if (BAD.test(a)) return { ok: false, reason: `参数含非法字符：${a.slice(0, 40)}` }
  }

  let body = []
  let sub = null

  if (spec.subs) {
    sub = args[0]
    if (!sub) return { ok: false, reason: '缺少子命令' }
    if (!spec.subs.includes(sub)) return { ok: false, reason: `未知子命令 ${sub}` }
    body = args.slice(1)
  } else if (spec.fixed) {
    if (args[0] && args[0] !== spec.fixed[0]) return { ok: false, reason: `第一个参数必须是 ${spec.fixed[0]}` }
    body = spec.fixed.slice()
    if (args[0] === spec.fixed[0]) body = body.concat(args.slice(1))
  } else {
    body = args.slice()
  }

  // 位置参数 / flag 取值校验
  const needValue = new Set(spec.flags || [])
  const vals = []
  const seen = new Set() // 开关名本身（不是取值）
  for (let i = 0; i < body.length; i++) {
    const a = body[i]
    if (a.startsWith('--')) {
      if (!needValue.has(a)) return { ok: false, reason: `不允许的开关 ${a}` }
      const v = body[i + 1]
      if (v === undefined) return { ok: false, reason: `${a} 缺少取值` }
      if (!isSafeArg(v)) return { ok: false, reason: `${a} 取值非法：${String(v).slice(0, 40)}` }
      if (spec.valueRules && spec.valueRules[a] && !spec.valueRules[a].test(v)) {
        return { ok: false, reason: `${a} 取值不合规：${String(v).slice(0, 40)}` }
      }
      seen.add(a)
      vals.push(v)
      i++
      continue
    }
    if (!isSafeArg(a)) return { ok: false, reason: `参数非法：${a.slice(0, 40)}` }
    vals.push(a)
  }

  // 写操作必须带卡号（新建卡除外：它还没有号，靠 --to/--title 兜底）
  const cardOk = vals.some((v) => /^T-\d{8}-\d{3,}$/.test(v))
  const isWrite = spec.writeSubs && spec.writeSubs.includes(sub)
  const needCard = spec.needCard && spec.needCard.includes(sub)
  if (isWrite && needCard && !cardOk) {
    return { ok: false, reason: '写操作必须带卡号 T-YYYYMMDD-NNN（无卡号不执行）', needCard: true }
  }
  if (sub === '建卡') {
    if (!seen.has('--to')) return { ok: false, reason: '建卡必须带 --to <场景>' }
    if (!seen.has('--title')) return { ok: false, reason: '建卡必须带 --title <标题>' }
  }
  if (spec.requireFlag && !seen.has(spec.requireFlag)) {
    return { ok: false, reason: `必须带 ${spec.requireFlag} <场景>` }
  }
  if (spec.requireFor && spec.requireFor[sub] && !seen.has(spec.requireFor[sub])) {
    return { ok: false, reason: `${sub} 必须带 ${spec.requireFor[sub]} <取值>` }
  }

  // 子命令必须原样传给底层脚本（之前漏了，导致看板写全报「不认识的命令」）
  const argv = spec.subs ? [sub, ...body] : body
  return { ok: true, sub, argv }
}

function minimalEnv() {
  // 环境最小化：不给调用方环境，只留 PATH / 用户目录 / 必要的 DSH_*
  const env = {
    PATH: 'C:\\Program Files\\nodejs;C:\\Windows\\system32;C:\\Windows',
    SystemRoot: 'C:\\Windows',
    USERPROFILE: process.env.USERPROFILE || '<机主>',
    TEMP: process.env.TEMP || 'C:\\Windows\\Temp',
    TMP: process.env.TMP || 'C:\\Windows\\Temp',
    LANG: 'zh_CN.UTF-8'
  }
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('DSH_')) env[k] = process.env[k]
  }
  return env
}

export function run(tool, args, meta = {}) {
  const spec = TOOLS[tool]
  if (!spec) return Promise.resolve(deny(tool, `不在白名单（只认 ${Object.keys(TOOLS).join('/')}）`, args))

  const v = validate(tool, args)
  if (!v.ok) return Promise.resolve(deny(tool, v.reason, args))

  if (!fs.existsSync(spec.script)) {
    audit({ event: 'missing', tool, script: spec.script, args })
    return Promise.resolve({ ok: false, refused: false, reason: `脚本不存在：${spec.script}`, text: `执行器错误：脚本不存在` })
  }

  const argv = [spec.script, ...v.argv]
  const started = Date.now()

  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let killed = false
    let proc
    try {
      proc = spawn(NODE, argv, {
        cwd: REPO,
        shell: false, // 关键：不走 shell
        windowsHide: true,
        env: minimalEnv(),
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (e) {
      audit({ event: 'spawn-error', tool, reason: String(e && e.message), args })
      resolve({ ok: false, refused: false, reason: 'spawn 失败', text: '执行器错误：spawn 失败' })
      return
    }

    const timer = setTimeout(() => {
      killed = true
      try { proc.kill('SIGKILL') } catch (e) { console.error("[降级] 工具/遥控/核心.mjs:220：" + ((e && e.message) || e)) }
    }, TIMEOUT_MS)

    proc.stdout.on('data', (b) => {
      if (out.length < MAX_OUTPUT * 2) out += b.toString('utf8')
    })
    proc.stderr.on('data', (b) => {
      if (err.length < MAX_OUTPUT * 2) err += b.toString('utf8')
    })

    proc.on('close', (code) => {
      clearTimeout(timer)
      let text = (out || err || '').trim()
      let truncated = false
      if (text.length > MAX_OUTPUT) {
        text = text.slice(0, MAX_OUTPUT) + '\n…（输出超过 4KB，已截断）'
        truncated = true
      }
      const ok = !killed && code === 0
      audit({
        event: 'run',
        tool,
        sub: v.sub || null,
        args: v.argv,
        code: killed ? 'timeout' : code,
        ms: Date.now() - started,
        truncated,
        ok,
        from: meta.from || null,
        msgId: meta.msgId || null
      })
      resolve({
        ok,
        refused: false,
        code: killed ? 'timeout' : code,
        text: killed ? `超时（>${TIMEOUT_MS / 1000}s），已终止` : (text || '（无输出）'),
        truncated
      })
    })
  })
}

// MCP 工具名必须 provider-safe（ASCII）——模型看到的 5 个名字
export const ALIAS = {
  看板: 'kanban',
  发消息: 'dispatch',
  会议: 'meeting',
  记忆检查: 'memcheck',
  神经图: 'graph'
}
export const ALIAS_REV = Object.fromEntries(Object.entries(ALIAS).map(([k, v]) => [v, k]))

export function resolveTool(name) {
  if (TOOLS[name]) return name
  if (ALIAS_REV[name]) return ALIAS_REV[name]
  return null
}

export function listTools() {
  return Object.entries(TOOLS).map(([name, spec]) => ({
    name: ALIAS[name] || name,
    description: `${name}：${spec.desc}`,
    inputSchema: {
      type: 'object',
      properties: {
        args: {
          type: 'array',
          items: { type: 'string' },
          description: '参数数组，例如 ["看"] 或 ["完成","--id","T-20261210-116","--note","已处理"]'
        }
      },
      required: ['args']
    }
  }))
}
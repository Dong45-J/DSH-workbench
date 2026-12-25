/**
 * 场景守卫（dsh-plugin-scene-guard）—— 权限层硬约束的代码侧守卫
 *
 * 挂载点：引擎工具执行流水线 `tools/pre-execute`（waterfall，先于审批/沙箱/工具本体）。
 * 依据 exec.agent.session.header.agentPreset（scene-<key>）与 cwd 判断场景边界：
 *   1) 危险命令（关机/格式化/diskpart/改注册表/删系统目录…）→ deny 或 ask（所有会话）
 *   2) 外发/发布/生成类工具（mcp__taptap-maker__*）→ ask（所有会话）
 *   3) 场景会话的文件写入（write/edit/apply_patch）：
 *      - 写 C 盘（临时目录除外）→ deny
 *      - 直接写别的场景私有记忆 / 非「命令」写共享记忆 → deny
 *      - 非「命令」场景写外壳/引擎/工具/插件/其他场景目录 → deny
 *      - 写本场景记忆、工作区、文档、备份、本场景私有资料 → 放行（沙箱仍会再校验）
 * 只读工具不拦；不拦合法通道（场景记忆.mjs / 发消息.mjs / 看板.mjs 走 pwsh）。
 *
 * 所有 deny/ask 记一行到 场景记忆/_共享记忆/守卫审计.jsonl（写失败不影响判定）。
 * 纯函数 evaluate(input, cfg) 导出，供单测/自检直接调用。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const name = 'scene-guard'
export const inject = []

/** 场景 preset key → 场景记忆目录名（与 场景记忆/ 下实际目录一致） */
const SCENE_DIRS = {
  command: '命令',
  bilibili: 'B站',
  'self-review': '自我复盘',
  'pc-cleanup': '本地电脑',
  'paper-writing': '论文写作',
  video: '剪辑',
}
const ALL_MEM_DIRS = new Set(Object.values(SCENE_DIRS).map((s) => s.toLowerCase()))
/** 各场景自己的项目资料目录（相对工作台根）；命令之外只有本场景能写 */
const SCENE_PRIVATE_DIRS = {
  'self-review': '自我复盘',
  'paper-writing': '论文写作',
  video: '剪辑库',
}

const norm = (p) => path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const inside = (p, root) => {
  const c = norm(p)
  const r = norm(root)
  return c === r || c.startsWith(r + '/')
}

const DENY_REASON = {
  cdrive: '场景守卫：写 C 盘新文件被拒（只允许工作台与临时目录）',
  otherMemory: '场景守卫：直接写别的场景私有记忆被拒；请走 发消息.mjs / 看板.mjs 通知对方',
  sharedMemory: '场景守卫：共享层只由「命令」写；场景请用 发消息.mjs / 看板.mjs',
  readonly: '场景守卫：该目录由「命令」施工（外壳/引擎/工具/插件/其他场景资料），本场景不可写',
  outside: '场景守卫：工作台以外的新文件写入被拒（临时目录除外）',
}

/**
 * 2026-12-23 T-20261223-002：危险命令只按「真正可执行的位置」判断。
 * 旧实现拿整条 pwsh 文本跑正则，引号里的说明文字/测试代码（看板回执、发消息正文、
 * Select-String 搜索词）会被当成危险命令拦掉。现在先词法切段：
 *   1) 按顶层分隔符（换行 ; | || && & ( ) { } $( @(）切成简单命令段；
 *   2) 每段取第一个词（去掉引号、取 basename）做动词；
 *   3) 只有动词（及它的参数）参与危险判定，node/python 等脚本的字符串实参不参与；
 *   4) cmd /c、powershell -Command、iex、Start-Process 这类包装执行把内层文本递归检查。
 */
const SEP_OPS = new Set(['\n', ';', '|', '||', '&&', '&', '(', ')', '{', '}', '$(', '@('])

/** 硬拦：关机/重启/格式化/磁盘分区/改注册表/启动项/擦盘 */
const DANGER_DENY_VERBS = {
  shutdown: '关机/重启/注销',
  'restart-computer': '关机/重启/注销',
  'stop-computer': '关机/重启/注销',
  logoff: '关机/重启/注销',
  diskpart: 'diskpart 磁盘分区',
  bcdedit: 'bcdedit 启动项修改',
}
const DELETE_VERBS = new Set(['remove-item', 'ri', 'rm', 'rmdir', 'rd', 'del', 'erase'])
const WRITE_CMD_VERBS = new Set([
  'set-content', 'add-content', 'out-file', 'new-item', 'copy-item', 'move-item', 'rename-item', 'export-csv',
])
const REG_WRITE_ARGS = new Set(['add', 'delete', 'import', 'load', 'unload', 'restore'])

function readQuoted(text, start, quote) {
  const n = text.length
  let i = start + 1
  let v = ''
  while (i < n) {
    const c = text[i]
    if (c === quote) {
      if (text[i + 1] === quote) { v += quote; i += 2; continue }
      return [v, i + 1]
    }
    if (quote === '"' && c === '`' && i + 1 < n) { v += text[i + 1]; i += 2; continue }
    v += c
    i++
  }
  return [v, n]
}

/** 极简 PowerShell/命令行词法：输出 word / string / op 三类 token */
export function tokenizeCommand(text) {
  const tokens = []
  const n = text.length
  let i = 0
  const isWs = (c) => c === ' ' || c === '\t' || c === '\r'
  while (i < n) {
    const c = text[i]
    if (isWs(c)) { i++; continue }
    if (c === '\n') { tokens.push({ type: 'op', value: '\n' }); i++; continue }
    // here-string @'...'@ / @"..."@ 整体当一个字符串，不拆开
    if (c === '@' && (text[i + 1] === "'" || text[i + 1] === '"') && /^[ \t]*\r?\n/.test(text.slice(i + 2, i + 40))) {
      const open = text[i + 1]
      const close = open + '@'
      const nl = text.indexOf('\n', i + 2)
      let j = nl + 1
      let end = n
      while (j < n) {
        const lineEnd = text.indexOf('\n', j)
        const line = lineEnd < 0 ? text.slice(j) : text.slice(j, lineEnd)
        if (line.trimStart().startsWith(close)) { end = lineEnd < 0 ? n : lineEnd + 1; break }
        if (lineEnd < 0) { end = n; break }
        j = lineEnd + 1
      }
      tokens.push({ type: 'string', value: text.slice(nl + 1, end) })
      i = end
      continue
    }
    const two = text.slice(i, i + 2)
    if (two === '&&' || two === '||' || two === '$(' || two === '@(') {
      tokens.push({ type: 'op', value: two }); i += 2; continue
    }
    if (c === ';' || c === '|' || c === '&' || c === '(' || c === ')' || c === '{' || c === '}' || c === '>') {
      if (c === '>') {
        if (text[i + 1] === '>') { tokens.push({ type: 'op', value: '>>' }); i += 2 }
        else { tokens.push({ type: 'op', value: '>' }); i++ }
      } else { tokens.push({ type: 'op', value: c }); i++ }
      continue
    }
    if (c === "'" || c === '"') {
      const [v, j] = readQuoted(text, i, c)
      tokens.push({ type: 'string', value: v })
      i = j
      continue
    }
    // 普通词（中间夹引号会并入该词）
    let v = ''
    let sawQuote = false
    while (i < n) {
      const ch = text[i]
      if (isWs(ch) || ch === '\n') break
      if (ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')' || ch === '{' || ch === '}' || ch === '>') break
      if (ch === "'" || ch === '"') {
        const [qv, j] = readQuoted(text, i, ch)
        v += qv
        i = j
        sawQuote = true
        continue
      }
      if (ch === '`' && i + 1 < n) { v += text[i + 1]; i += 2; continue }
      v += ch
      i++
    }
    if (v !== '') tokens.push({ type: sawQuote ? 'string' : 'word', value: v })
  }
  return tokens
}

function verbBase(v) {
  const s = String(v || '').trim()
  const b = s.split(/[\\/]/).pop().toLowerCase()
  return b.replace(/\.(exe|com|bat|cmd|ps1)$/, '')
}

/** 参数 token 是否指向受保护目标：系统目录 windows、用户目录 users、%userprofile%、盘根 */
function isProtectedTarget(tok) {
  const t = String(tok || '').trim().replace(/^['"]|['"]$/g, '').toLowerCase()
  if (!t) return false
  if (/(?:^|[\\/])windows(?:[\\/]|$)/.test(t)) return true
  if (/(?:^|[\\/])users(?:[\\/]|$)/.test(t)) return true
  if (t.includes('%userprofile%') || t.includes('$env:userprofile')) return true
  if (/^[a-z]:[\\/]?$/.test(t)) return true
  return false
}

function denyWith(reason) { return { kind: 'deny', reason: `场景守卫：危险命令被拦（${reason}）` } }
function askWith(why, en) {
  return {
    kind: 'ask',
    reason: `场景守卫：危险命令需宿主批准（${why}）`,
    displayReason: { en: `Approve dangerous command (${en})`, 'zh-CN': `批准危险命令（${why}）` },
  }
}

/** 判定一段简单命令；返回 deny/ask 或 null */
function checkSegment(tokens, depth) {
  if (!tokens.length || depth > 4) return null
  let idx = 0
  while (idx < tokens.length && tokens[idx].type === 'op' && (tokens[idx].value === '>' || tokens[idx].value === '>>')) idx++
  // 赋值语句 `$x = <命令>`：剥掉 `$var =` 看真正的命令词
  if (idx + 1 < tokens.length && /^\$[\w:]+$/.test(tokens[idx].value) && tokens[idx + 1].value === '=') idx += 2
  if (idx >= tokens.length) return null
  const vt = tokens[idx]
  if (vt.type === 'op') return null
  const rest = tokens.slice(idx + 1)
  const verb = verbBase(vt.value)
  const args = rest.map((t) => t.value)
  const lower = args.map((s) => String(s).toLowerCase())

  // 重定向写到 C 盘
  for (let k = 0; k < tokens.length; k++) {
    if (tokens[k].type === 'op' && (tokens[k].value === '>' || tokens[k].value === '>>')) {
      const target = tokens[k + 1]
      if (target && /^c:[\\/]/i.test(String(target.value).trim())) {
        return { kind: 'deny', reason: '场景守卫：命令里出现写 C 盘路径被拒（只允许工作台与临时目录）' }
      }
    }
  }

  // 包装执行：内层文本递归检查
  if (verb === 'cmd') {
    const k = lower.findIndex((s) => s === '/c' || s === '/k')
    if (k >= 0) return analyzeCommand(args.slice(k + 1).join(' '), depth + 1)
    return null
  }
  if (verb === 'powershell' || verb === 'pwsh') {
    const k = lower.findIndex((s) => s === '-command' || s === '-c' || s === '/command' || s === '/c')
    if (k >= 0) return analyzeCommand(args.slice(k + 1).join(' '), depth + 1)
    return null
  }
  if (verb === 'iex' || verb === 'invoke-expression') {
    return analyzeCommand(args.join(' '), depth + 1)
  }
  if (verb === 'start-process' || verb === 'start' || verb === 'saps') {
    const k = rest.findIndex((t) => !String(t.value).startsWith('-'))
    if (k >= 0) return checkSegment(rest.slice(k), depth + 1)
    return null
  }

  // —— 硬拦 ——
  if (DANGER_DENY_VERBS[verb]) return denyWith(DANGER_DENY_VERBS[verb])
  if (verb === 'format' && args.some((a) => /^[a-z]:/i.test(String(a).trim()))) return denyWith('格式化磁盘')
  if (verb === 'reg' && lower.some((a) => REG_WRITE_ARGS.has(a))) return denyWith('修改注册表')
  if (verb === 'vssadmin' && lower.includes('delete')) return denyWith('删除卷影副本')
  if (verb === 'wbadmin' && (lower.includes('delete') || lower.includes('restore'))) return denyWith('wbadmin 备份恢复')
  if (verb === 'cipher' && lower.includes('/w')) return denyWith('cipher 擦除磁盘')
  if (DELETE_VERBS.has(verb) && args.some(isProtectedTarget)) return denyWith('删除系统/用户目录或盘根')

  // —— 需宿主批准 ——
  if (verb === 'takeown' || verb === 'icacls') return askWith('修改文件权限/属主', 'ACL/owner change')
  if (verb === 'net' && (lower[0] === 'user' || lower[0] === 'localgroup')) return askWith('修改本机用户/组', 'user/group change')
  if (verb === 'sc' && ['delete', 'config', 'stop'].includes(lower[0])) return askWith('修改/停止系统服务', 'service change')
  if (verb === 'taskkill' && lower.some((a) => a === '/f' || a === '-f')) return askWith('强杀进程', 'force kill')
  if (verb === 'wmic' && lower.some((a) => a === 'delete' || a === 'call')) return askWith('wmic 修改', 'wmic mutate')

  // —— 写 C 盘（sandbox 之外再加一层）——
  if (WRITE_CMD_VERBS.has(verb) && args.some((a) => /^c:[\\/]/i.test(String(a).trim()))) {
    return { kind: 'deny', reason: '场景守卫：命令里出现写 C 盘路径被拒（只允许工作台与临时目录）' }
  }
  return null
}

/** 把整段命令文本切成简单命令段逐段判定 */
export function analyzeCommand(text, depth = 0) {
  if (depth > 4) return null
  const tokens = tokenizeCommand(String(text || ''))
  let seg = []
  for (const t of tokens) {
    if (t.type === 'op' && SEP_OPS.has(t.value)) {
      if (seg.length) {
        const r = checkSegment(seg, depth)
        if (r) return r
        seg = []
      }
      continue
    }
    seg.push(t)
  }
  if (seg.length) {
    const r = checkSegment(seg, depth)
    if (r) return r
  }
  return null
}

/** 从 apply_patch 文本里抽路径 */
export function patchPaths(input) {
  const out = []
  if (typeof input !== 'string') return out
  for (const line of input.split(/\r?\n/)) {
    const m = line.match(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/)
    if (m) out.push(m[1].trim())
  }
  return out
}

function deny(code) {
  return { kind: 'deny', reason: DENY_REASON[code], code }
}

/** 写路径检查：返回 deny 决策或 null（放行） */
export function checkWrite(abs, key, cfg, tempDir) {
  const c = norm(abs)
  const inTemp = inside(abs, tempDir)
  if (c.startsWith('c:/') && !inTemp) return deny('cdrive')
  const memRoot = cfg.memoryRoot
  if (inside(abs, memRoot)) {
    const rel = c.slice(norm(memRoot).length + 1)
    const top = rel.split('/')[0]
    if (top === '_共享记忆') return key === 'command' ? null : deny('sharedMemory')
    if (ALL_MEM_DIRS.has(top)) {
      return top === SCENE_DIRS[key].toLowerCase() ? null : deny('otherMemory')
    }
    return null
  }
  if (key === 'command') {
    if (inside(abs, cfg.root)) return null
    if (inTemp) return null
    return deny('outside')
  }
  const allowed = [
    cfg.workspace,
    path.join(cfg.root, '文档'),
    path.join(cfg.root, '备份'),
    tempDir,
  ]
  const priv = SCENE_PRIVATE_DIRS[key]
  if (priv) allowed.push(path.join(cfg.root, priv))
  if (allowed.some((a) => inside(abs, a))) return null
  return deny('readonly')
}

/**
 * 纯判定：input = { name, arguments, preset, cwd }，cfg = { root, workspace, memoryRoot }。
 * 返回 PreToolDecision（deny/ask）或 null（不拦，走 next()）。
 */
export function evaluate(input, cfg) {
  const tool = String(input.name || '')
  const args = input.arguments && typeof input.arguments === 'object' ? input.arguments : {}
  const preset = String(input.preset || '')
  const key = preset.startsWith('scene-') ? preset.slice('scene-'.length) : ''
  const cwd = input.cwd || cfg.workspace
  const tempDir = os.tmpdir()

  // 1) 危险命令（所有会话，含宿主会话）——只按真正可执行的命令位置判断，引号里的文本不参与
  if (tool === 'pwsh') {
    const decision = analyzeCommand(String(args.command || ''))
    if (decision) return decision
  }

  // 2) 外发/发布/生成类工具（MCP 生成/构建/发布类）
  if (/^mcp__taptap-maker__/.test(tool)) {
    return {
      kind: 'ask',
      reason: '场景守卫：外发/发布/生成类工具默认需宿主批准（ask）',
      displayReason: { en: 'Approve external/publish tool (taptap-maker)', 'zh-CN': '批准外发/发布类工具（taptap-maker）' },
    }
  }

  // 3) 场景文件写入边界（仅 scene-* 预设）
  if (!key || !SCENE_DIRS[key]) return null
  if (tool === 'write' || tool === 'edit' || tool === 'apply_patch' || tool === 'applyPatch') {
    const paths = tool === 'apply_patch' || tool === 'applyPatch'
      ? patchPaths(args.input ?? args.patch ?? '')
      : [String(args.file_path || '')]
    for (const raw of paths) {
      if (!raw) continue
      const abs = path.resolve(cwd, raw)
      const d = checkWrite(abs, key, cfg, tempDir)
      if (d) return d
    }
  }
  return null
}

function audit(cfg, exec, decision) {
  try {
    const header = exec.agent?.session?.header || {}
    const line = JSON.stringify({
      at: new Date().toISOString(),
      kind: decision.kind,
      reason: decision.reason,
      tool: exec.name,
      preset: header.agentPreset || '',
      sessionId: header.id || exec.agent?.id || '',
      callId: exec.callId || '',
      args: summarizeArgs(exec.name, exec.arguments),
    })
    fs.mkdirSync(path.dirname(cfg.audit), { recursive: true })
    fs.appendFileSync(cfg.audit, line + '\n', 'utf8')
  } catch { /* 审计写失败不影响判定 */ }
}

function summarizeArgs(tool, args) {
  try {
    if (!args || typeof args !== 'object') return ''
    if (tool === 'pwsh') return String(args.command || '').slice(0, 200)
    if (tool === 'cua_run_code') return String(args.code || '').slice(0, 200)
    if (tool === 'write' || tool === 'edit') return String(args.file_path || '')
    if (tool === 'apply_patch' || tool === 'applyPatch') return patchPaths(args.input || args.patch || '').join(' | ').slice(0, 200)
    return ''
  } catch { return '' }
}

/**
 * Windows 沙箱的受限 pwsh 进程只认「工作区写 SID」的 ACE；把同一 SID 以 standing ACE
 * 授予 场景记忆/文档/备份/自我复盘/论文写作/剪辑库，让场景脚本（场景记忆.mjs 等）
 * 能写记忆。复用引擎 sandbox-windows-acl 的 AclWriteGrant（幂等）。失败只记警告，不拦插件加载。
 */
async function grantWindowsProcessWrites(cfg) {
  if (process.platform !== 'win32') return
  try {
    const lib = cfg.aclLib || path.join(cfg.root, '引擎', 'packages', 'sandbox', 'sandbox-windows-acl', 'lib', 'index.js')
    if (!fs.existsSync(lib)) return
    const acl = await import(pathToFileURL(lib).href)
    const ws = fs.realpathSync.native(cfg.workspace)
    const sid = acl.workspaceWriteSid(ws)
    const grant = acl.AclWriteGrant.create(sid)
    const dirs = [
      cfg.memoryRoot,
      path.join(cfg.root, '文档'),
      path.join(cfg.root, '备份'),
      path.join(cfg.root, '自我复盘'),
      path.join(cfg.root, '论文写作'),
      path.join(cfg.root, '剪辑库'),
    ]
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue
      try { grant.add(dir, true) } catch (e) {
        console.warn('[scene-guard] 进程可写授权失败', dir, e && e.message ? e.message : String(e))
      }
    }
    try { grant.dispose() } catch { /* SID 已释放失败不影响 standing ACE */ }
  } catch (e) {
    console.warn('[scene-guard] Windows 进程可写授权不可用:', e && e.message ? e.message : String(e))
  }
}

export function apply(ctx, config = {}) {
  const home = process.env.DSH_HOME || ''
  const root = config.root || path.resolve(home, '..', '..')
  const cfg = {
    root,
    workspace: config.workspace || path.join(root, '工作区'),
    memoryRoot: config.memoryRoot || path.join(root, '引擎数据', '.dsh', '场景记忆'),
    audit: config.audit || path.join(root, '引擎数据', '.dsh', '场景记忆', '_共享记忆', '守卫审计.jsonl'),
  }
  void grantWindowsProcessWrites(cfg)
  ctx.on('tools/pre-execute', async (exec, next) => {
    let decision = null
    try {
      const header = exec.agent?.session?.header || {}
      decision = evaluate({
        name: exec.name,
        arguments: exec.arguments,
        preset: header.agentPreset || '',
        cwd: header.cwd || cfg.workspace,
      }, cfg)
    } catch { decision = null }
    if (decision) {
      audit(cfg, exec, decision)
      return decision
    }
    return next()
  })
}

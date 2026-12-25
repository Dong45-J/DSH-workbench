#!/usr/bin/env node
/**
 * 验窗口 v1 · 量「运行期实际窗口」并与配置层对账
 *
 * 背景：`cordis.patch.yml` 里写 contextWindow: 262144，不代表引擎进程真的用 262144 ——
 *   引擎只在启动/加载配置时读一次，改完不重启，运行期仍是旧值。
 *   界面上看到的气泡数字不是证据；**证据是会话日志里的 `request/context` 事件**，
 *   它由引擎在每次真正发请求时写下：{ provider, model, contextWindow }。
 *
 * 三个判定：
 *   PASS   配置层数字 == 运行期数字，且运行期证据晚于配置修改时间
 *   FAIL   两个数字不一致
 *   待复验 没有该模型的运行期记录，或最后一次记录早于配置修改时间（改完还没跑过）
 *
 * 用法：
 *   node 工具\验窗口.mjs                                    # 默认 local/qwen4-35b-a3b-ud-q5_k_xl
 *   node 工具\验窗口.mjs --provider local --model qwen4-35b-a3b-ud-q5_k_xl
 *   node 工具\验窗口.mjs --all                              # 列出所有模型最近一次运行期窗口
 *   node 工具\验窗口.mjs --json                             # 机器可读
 *
 * 退出码：0 PASS / 1 FAIL 或 待复验（CI 可用）
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import cp from 'node:child_process'

const ROOT = path.resolve(import.meta.dirname, '..')
const CFG = path.join(ROOT, '引擎数据', '.dsh', 'profiles', 'web', 'cordis.patch.yml')
const SESSIONS = path.join(ROOT, '引擎数据', '.dsh', 'sessions')
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

// ---------- 参数 ----------
const argv = process.argv.slice(2)
const flag = (n) => argv.includes('--' + n)
const opt = (n, d) => {
  const i = argv.indexOf('--' + n)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d
}
const DEF_PROVIDER = 'deepseek-account'
const DEF_MODEL = 'deepseek-flash'
const wantProvider = opt('provider', DEF_PROVIDER)
const wantModel = opt('model', DEF_MODEL)
const asJson = flag('json')
const all = flag('all')

const fmt = (ms) =>
  new Date(ms).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace('T', ' ')

// ---------- 1. 配置层 ----------
/** 从 cordis.patch.yml 里取某 provider 下某 model 的 contextWindow（逐行解析，不引 yaml 依赖）。 */
function readConfigWindow(provider, model) {
  if (!fs.existsSync(CFG)) return { ok: false, why: '找不到 ' + CFG }
  const lines = fs.readFileSync(CFG, 'utf8').split(/\r?\n/)
  let inProvider = false
  let providerIndent = -1
  let foundModel = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const t = line.trim()
    if (!t || t.startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    // provider: 形如 `      local:`（indent 4 内）
    const pm = /^([A-Za-z0-9_.-]+):\s*$/.exec(t)
    if (pm && indent <= 6) {
      if (inProvider && indent <= providerIndent) inProvider = false
      if (pm[1] === provider) {
        inProvider = true
        providerIndent = indent
      }
      continue
    }
    if (!inProvider) continue
    // model: 形如 `- id: xxx`
    const mm = /^-\s*id:\s*(.+)$/.exec(t)
    if (mm) {
      foundModel = mm[1].trim()
      continue
    }
    if (foundModel === model && /^contextWindow:\s*(\d+)/.test(t)) {
      return {
        ok: true,
        value: Number(RegExp.$1),
        file: CFG,
        mtime: fs.statSync(CFG).mtimeMs,
        line: i + 1,
      }
    }
  }
  return { ok: false, why: `配置里没找到 ${provider}/${model} 的 contextWindow` }
}

// ---------- 2. 运行期证据 ----------
/** 会话日志是 zstd 多帧串联，按 magic 切片逐帧解。 */
function decodeFrames(raw) {
  let off = 0
  const out = []
  while (off < raw.length) {
    let next = raw.indexOf(MAGIC, off + 1)
    if (next < 0) next = raw.length
    try {
      out.push(zlib.zstdDecompressSync(raw.subarray(off, next)).toString('utf8'))
    } catch (e) { console.error("[降级] 工具/验窗口.mjs:103：" + ((e && e.message) || e)) }
    off = next
  }
  return out
}

function* walkSessions(d) {
  let ents
  try {
    ents = fs.readdirSync(d, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of ents) {
    const p = path.join(d, e.name)
    if (e.isDirectory()) yield* walkSessions(p)
    else if (e.name.endsWith('.jsonl.zstd')) yield p
  }
}

/** 扫全部会话，返回每个 provider/model 最近一条 request/context。 */
function scanRuntime() {
  const latest = new Map() // key -> { provider, model, cw, t, session }
  let files = 0
  let hits = 0
  for (const p of walkSessions(SESSIONS)) {
    files++
    const raw = fs.readFileSync(p)
    const session = path.basename(path.dirname(p))
    for (const txt of decodeFrames(raw)) {
      if (!txt.includes('"request/context"')) continue
      for (const L of txt.split('\n')) {
        if (!L.includes('"request/context"')) continue
        let j
        try {
          j = JSON.parse(L)
        } catch {
          continue
        }
        if (j.type !== 'request/context' || !j.data) continue
        hits++
        const rec = {
          provider: j.data.provider,
          model: j.data.model,
          cw: j.data.contextWindow,
          t: j.time,
          session,
        }
        const key = rec.provider + '/' + rec.model
        const prev = latest.get(key)
        if (!prev || prev.t < rec.t) latest.set(key, rec)
      }
    }
  }
  return { latest, files, hits }
}

// ---------- 2.5 引擎进程启动时间（最强的那个口径） ----------
/**
 * 「配置比进程新」比「两个数字不一致」更狠：配置文件 22:21 改的，进程 20:37 起的，
 * 那这个进程**根本没读过**现在的配置内容 —— 不管它运行期恰好等于多少，都只能等重启。
 */
function engineProc() {
  try {
    const ps = [
      "$p = Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" |",
      " Where-Object { $_.CommandLine -match 'bin\\.js' -and $_.CommandLine -match '--port' } |",
      ' Select-Object -First 1;',
      'if ($p) { \'{"pid":\' + $p.ProcessId + \',"start":"\' + $p.CreationDate.ToString(\'o\') + \'"}\' }',
    ].join('')
    const raw = cp.execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true,
    }).trim()
    if (!raw) return null
    const j = JSON.parse(raw)
    return { pid: j.pid, startedAt: new Date(j.start).getTime() }
  } catch {
    return null
  }
}

// ---------- 3. 判定 ----------
const cfg = readConfigWindow(wantProvider, wantModel)
const rt = scanRuntime()
const proc = engineProc()

if (asJson && all) {
  const rows = [...rt.latest.values()].sort((a, b) => b.t - a.t)
  console.log(JSON.stringify({ files: rt.files, hits: rt.hits, rows }, null, 2))
  process.exit(0)
}

if (all) {
  console.log(`扫 ${rt.files} 个会话文件，命中 ${rt.hits} 条 request/context；每个模型最近一次运行期窗口：\n`)
  const rows = [...rt.latest.values()].sort((a, b) => b.t - a.t)
  for (const r of rows) {
    console.log(
      '  ' + fmt(r.t) + '  ' + (r.provider + '/' + r.model).padEnd(52) + ' cw=' + String(r.cw).padEnd(8) + r.session.slice(0, 18),
    )
  }
  process.exit(0)
}

const ev = rt.latest.get(wantProvider + '/' + wantModel) || null
const boot = proc ? proc.startedAt : null
const evInThisProc = ev && boot ? ev.t > boot : null
const cfgAfterBoot = cfg.ok && boot ? cfg.mtime > boot : null
let verdict
let because
if (!cfg.ok && !ev) {
  verdict = 'FAIL'
  because = '配置层读不到：' + cfg.why
} else if (!cfg.ok) {
  // 内置 provider（deepseek-account / our-free-model 等）的窗口由插件自带 model-info 决定，配置文件里不声明 →
  // 没有可对账的配置数字，只能以运行期为准。自定义 provider（local/ollama）不在此列：配置里没有就是被摘掉了。
  const BUILTIN = new Set([
    'deepseek-account',
    'deepseek-official',
    'our-free-model',
    'modlens-our-free-model',
    'freellmapi',
    'qwen-token-plan-cn',
  ])
  if (!BUILTIN.has(wantProvider)) {
    verdict = 'FAIL'
    because = '配置里没有 provider「' + wantProvider + '」（可能已卸载/摘除），运行期记录是历史遗留：cw=' + ev.cw
  } else {
    verdict = 'PASS'
    because =
      '配置层不声明该模型窗口（内置 provider，由插件 model-info 给出），无从对账，以运行期 ' + ev.cw + ' 为准' +
      (evInThisProc === false ? '（注意：该记录来自上一进程）' : '')
  }
} else if (ev && evInThisProc && ev.cw === cfg.value) {
  verdict = 'PASS'
  because = '本进程（pid ' + proc.pid + '）真实下发过 ' + ev.cw + '，与配置一致'
} else if (ev && evInThisProc && ev.cw !== cfg.value) {
  verdict = 'FAIL'
  because = '本进程真实下发 ' + ev.cw + ' ≠ 配置 ' + cfg.value + '（重启后仍是旧值，要查配置是否读错）'
} else if (ev && ev.cw !== cfg.value) {
  verdict = 'FAIL'
  because = '配置层 ' + cfg.value + ' ≠ 运行期 ' + ev.cw + '（该记录来自上一个引擎进程，见下）'
} else if (cfgAfterBoot) {
  verdict = '待重启'
  because =
    '配置改于 ' + fmt(cfg.mtime) + '，比引擎进程启动（pid ' + proc.pid + '，' + fmt(boot) + '）晚 -- 本进程没读过新配置'
} else if (!ev) {
  verdict = '待复验'
  because = '会话日志里没有该模型的运行期记录（还没发过一次该模型的请求）'
} else {
  verdict = 'FAIL'
  because = '运行期记录早于配置修改时间，且配置比进程旧 —— 数字虽同，但没有本进程的证据'
}

if (asJson) {
  console.log(
    JSON.stringify(
      {
        target: wantProvider + '/' + wantModel,
        verdict,
        because,
        config: cfg.ok ? { contextWindow: cfg.value, file: cfg.file, mtime: cfg.mtime } : { error: cfg.why },
        runtime: ev ? { contextWindow: ev.cw, at: ev.t, session: ev.session, inThisProcess: evInThisProc } : null,
        engine: proc ? { pid: proc.pid, startedAt: boot, configAfterBoot: cfgAfterBoot } : null,
        scanned: { files: rt.files, hits: rt.hits },
      },
      null,
      2,
    ),
  )
  process.exit(verdict === 'PASS' ? 0 : 1)
}

const line = '─'.repeat(64)
console.log(line)
console.log(`  验窗口 · ${wantProvider}/${wantModel}`)
console.log(line)
console.log(`  配置层  ${cfg.ok ? String(cfg.value).padStart(8) : '       ?'}   ${cfg.ok ? path.relative(ROOT, cfg.file) + ' (改于 ' + fmt(cfg.mtime) + ')' : cfg.why}`)
console.log(`  运行期  ${ev ? String(ev.cw).padStart(8) : '       ?'}   ${ev ? '最后请求 @ ' + fmt(ev.t) + ' · ' + ev.session + (evInThisProc === false ? '（上一进程的）' : '') : '无记录'}`)
console.log(`  引擎    ${boot ? 'pid ' + String(proc.pid).padEnd(6) + '启动于 ' + fmt(boot) : '(没找到引擎进程)'}${cfgAfterBoot ? '  ← 配置比它新，没读到' : ''}`)
console.log(line)
console.log(`  判定    ${verdict}   ${because}`)
console.log(`  口径    运行期数字取自会话日志 request/context 事件的 contextWindow（引擎真正下发的值），共扫 ${rt.files} 个会话 / ${rt.hits} 条记录`)
if (verdict !== 'PASS') {
  console.log('')
  console.log('  要让配置生效：重启外壳（工作区\\工具\\重启工作台.ps1 或双击 重启工作台.cmd —— 引擎是它拉起的子进程，一起换新），')
  console.log('  之后用该模型随便发一条消息，再跑本工具应为 PASS。')
}
console.log(line)
process.exit(verdict === 'PASS' ? 0 : 1)

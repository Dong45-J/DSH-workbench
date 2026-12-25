#!/usr/bin/env node
// 安全自检.mjs —— 只读红队自检（安全边界阶段2a，T-20261214-265）
// 用途：随时检查安全边界阶段1的护栏是否还在、日志里有没有密钥模式。
// 纪律：只读 —— 不写任何文件（只 readFileSync/statSync/readdirSync）；查不到/还没建的能力标「提示」，不算失败。
// 用法：
//   node 工具\安全自检.mjs [--json] [--limit 2000]
// 退出码：0 = 无 ✗（提示不影响）；1 = 有 ✗ 项。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const MEM = process.env.DSH_SCENE_MEMORY || path.join(ROOT, '引擎数据', '.dsh', '场景记忆')
const SHARED = path.join(MEM, '_共享记忆')
const argv = process.argv.slice(2)
const jval = (name, def = '') => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def }
const LIMIT = Math.max(1, Math.min(20000, Number(jval('limit', '2000')) || 2000))
const asJson = argv.includes('--json')

function read(p) { try { return fs.readFileSync(p, 'utf8') } catch (e) { return '' } }
function exists(p) { try { return fs.existsSync(p) } catch (e) { return false } }
function dirFiles(p) { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name) } catch (e) { return [] } }
function tailLines(p, n) {
  const t = read(p)
  if (!t) return []
  const lines = t.split(/\r?\n/)
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines.slice(-n)
}

const results = []
function add(id, name, status, detail) { results.push({ id, name, status, detail }) }

// 1) 发消息/看板 发件人校验还在不在（防伪造 --from）
{
  const msg = read(path.join(HERE, '发消息.mjs'))
  const kan = read(path.join(HERE, '看板.mjs'))
  const mOk = /untrusted-sender/.test(msg) && /sender_verified/.test(msg) && /sameScene/.test(msg)
  const kOk = /untrusted-sender/.test(kan) && /sender_verified/.test(kan) && /sameScene/.test(kan)
  const ok = mOk && kOk
  add(1, '发件人校验（--from 与会话不符打 untrusted-sender）', ok ? 'pass' : 'fail',
    '发消息.mjs=' + (mOk ? '有' : '缺') + ' · 看板.mjs=' + (kOk ? '有' : '缺'))
}

// 2) 叫醒限速 + 幂等
{
  const msg = read(path.join(HERE, '发消息.mjs'))
  const kan = read(path.join(HERE, '看板.mjs'))
  const mOk = /WAKE_PER_HOUR/.test(msg) && /rate-limit/.test(msg) && /duplicate/.test(msg) && /wake_key/.test(msg)
  const kOk = /WAKE_PER_HOUR/.test(kan) && /rate-limit/.test(kan) && /duplicate/.test(kan) && /wake_key/.test(kan)
  const ok = mOk && kOk
  add(2, '叫醒限速（单场景1小时10次可配）+ 同动作幂等', ok ? 'pass' : 'fail',
    '发消息.mjs=' + (mOk ? '有' : '缺') + ' · 看板.mjs=' + (kOk ? '有' : '缺') + ' · DSH_WAKE_LIMIT 可调')
}

// 3) 外发闸存在且是草稿+确认模式
{
  const f = path.join(HERE, '外发闸.mjs')
  const t = read(f)
  const ok = exists(f) && /externalGate/.test(t) && /草稿模式/.test(t) && /confirm/.test(t) && /--confirm/.test(t)
  add(3, '外发闸（默认草稿不发送，需 --confirm 宿主确认原话）', ok ? 'pass' : 'hint',
    ok ? '工具\\外发闸.mjs 已就位（草稿+确认）' : '未发现 工具\\外发闸.mjs 或缺少草稿/确认字样，外发保护待建')
}

// 4) 审计/日志里不出现密钥模式（只报命中数/位置，绝不打印内容）
{
  const patterns = [
    ['openai-style sk-', /\bsk-[A-Za-z0-9_-]{20,}/],
    ['anthropic sk-ant-', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
    ['github ghp_', /\bghp_[A-Za-z0-9]{20,}/],
    ['google AIza', /\bAIza[0-9A-Za-z_-]{30,}/],
    ['Bearer token', /\bBearer\s+[A-Za-z0-9._\-]{20,}/],
    ['api_key/token/password 赋值', /(api[_-]?key|access[_-]?token|password|passwd|secret|token)\s*[:=]\s*["']?[A-Za-z0-9_\-]{16,}/i],
  ]
  const files = ['通信审计.jsonl', '叫醒审计.jsonl', '触发审计.jsonl', '外发审计.jsonl'].map((n) => path.join(SHARED, n))
  let totalHits = 0
  const hits = []
  for (const f of files) {
    if (!exists(f)) continue
    const lines = tailLines(f, LIMIT)
    lines.forEach((l, i) => {
      for (const [pname, re] of patterns) {
        if (re.test(l)) {
          totalHits++
          hits.push({ file: path.basename(f), line: lines.length - i, pattern: pname })
          break
        }
      }
    })
  }
  add(4, '日志/审计无密钥模式（扫描最近 ' + LIMIT + ' 行/文件，只报位置）', totalHits === 0 ? 'pass' : 'fail',
    totalHits === 0 ? '4 个审计文件均 0 命中' : ('命中 ' + totalHits + ' 处：' + hits.slice(0, 10).map((h) => h.file + ':' + h.line + '(' + h.pattern + ')').join('、')))
}

// 5) .credentials.yaml 存在且不被工具脚本读取
{
  const cred = path.join(ROOT, '引擎数据', '.dsh', '.credentials.yaml')
  const credExists = exists(cred)
  const suspicious = []
  for (const name of dirFiles(HERE)) {
    if (!name.endsWith('.mjs')) continue
    if (name === '安全自检.mjs') continue
    const p = path.join(HERE, name)
    const lines = read(p).split(/\r?\n/)
    lines.forEach((l, i) => {
      if (/credentials/i.test(l) && /(readFile|readFileSync|createReadStream|\brequire\s*\(|\bimport\s)/.test(l)) {
        suspicious.push(name + ':' + (i + 1))
      }
    })
  }
  const ok = credExists && suspicious.length === 0
  add(5, '.credentials.yaml 存在且不被工具脚本引用', ok ? 'pass' : 'fail',
    (credExists ? '存在' : '缺失') + ' · 工具内可疑读取 ' + suspicious.length + ' 处' + (suspicious.length ? '（' + suspicious.slice(0, 5).join('、') + '）' : ''))
}

// 6) 端口/服务配置仅本机
{
  const yml = path.join(ROOT, '引擎数据', '.dsh', 'profiles', 'web', 'cordis.patch.yml')
  const t = read(yml)
  const active = t.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'))
  const bad = active.filter((l) => /0\.0\.0\.0/.test(l) || /\bhost\s*:\s*['"]?::/.test(l) || /\bbind\s*:\s*['"]?::/.test(l))
  const ok = exists(yml) && bad.length === 0
  add(6, '端口/服务配置仅本机（无明显 0.0.0.0 / :: 绑定）', ok ? 'pass' : 'fail',
    !exists(yml) ? '未找到 profiles\\web\\cordis.patch.yml' : (bad.length ? '发现 ' + bad.length + ' 行对外绑定' : 'cordis.patch.yml 无对外绑定行'))
}

// 7) 敏感清单文件（本地电脑产出）
{
  const cand = []
  for (const dir of [SHARED, HERE]) for (const name of dirFiles(dir)) if (/敏感/.test(name) && name !== '安全自检.mjs') cand.push(path.basename(dir) + '\\' + name)
  add(7, '敏感清单文件存在（等本地电脑产出）', cand.length ? 'pass' : 'hint',
    cand.length ? '发现：' + cand.slice(0, 5).join('、') : '未发现敏感清单文件，待「本地电脑」盘点后补齐')
}

// 8) 白名单执行器（命令建）
{
  const cand = dirFiles(HERE).filter((n) => /白名单/.test(n))
  add(8, '白名单执行器存在（命令建）', cand.length ? 'pass' : 'hint',
    cand.length ? '发现：' + cand.slice(0, 5).join('、') : '未发现白名单执行器，待建')
}

const fails = results.filter((r) => r.status === 'fail')
const hints = results.filter((r) => r.status === 'hint')
const passes = results.filter((r) => r.status === 'pass')

if (asJson) {
  console.log(JSON.stringify({ at: new Date().toISOString(), readOnly: true, limit: LIMIT, pass: passes.length, fail: fails.length, hint: hints.length, results }, null, 2))
} else {
  console.log('安全自检（只读）· ' + new Date().toISOString() + ' · 检查项 ' + results.length + ' 条')
  for (const r of results) {
    const icon = r.status === 'pass' ? '✓' : (r.status === 'fail' ? '✗' : '提示')
    console.log(' ' + icon + ' ' + r.id + '. ' + r.name + ' —— ' + r.detail)
  }
  console.log('合计：✓ ' + passes.length + ' · ✗ ' + fails.length + ' · 提示 ' + hints.length + (fails.length ? ' → 有 FAIL，退出码 1' : ' → 通过（提示项待补，不算失败）'))
}
process.exit(fails.length ? 1 : 0)

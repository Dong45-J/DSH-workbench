#!/usr/bin/env node
// run-all.mjs — 冒烟测试集入口（T-281 P6，2026-12-20 派单 自我复盘→命令）
// 依次跑 tests\smoke-*.mjs，汇总写 tests\last-run.json（体检.mjs 第 8 项读它）；任一红 → exit 1。
// 检出力保障：跑前/跑后对比生产 看板.json sha256，变了=冒烟碰了真数据，判红。
// 检出力测试用 --工具根 <目录>：对着（故意弄坏的）副本树跑，应报红 exit 1。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const val = (k) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : '' }
const toolRoot = val('--工具根') ? path.resolve(val('--工具根')) : path.resolve(HERE, '..')
const scriptsDir = path.join(toolRoot, 'tests')
const scripts = fs.existsSync(scriptsDir) ? fs.readdirSync(scriptsDir).filter((f) => /^smoke-.*\.mjs$/.test(f)).sort() : []
if (!scripts.length) { console.error('✗ ' + scriptsDir + ' 下没有 smoke-*.mjs'); process.exit(1) }

const sha = (f) => { try { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex') } catch (e) { return null } }
const prodBoard = path.join(toolRoot, '..', '引擎数据', '.dsh', '场景记忆', '_共享记忆', '看板.json')
const shaBefore = sha(prodBoard)

const t0 = Date.now()
const results = []
for (const s of scripts) {
  const st = Date.now()
  const r = spawnSync(process.execPath, [path.join(scriptsDir, s)], { cwd: toolRoot, timeout: 180000, encoding: 'utf8' })
  const ms = Date.now() - st
  const out = String(r.stdout || '') + String(r.stderr || '')
  const tail = out.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ').slice(0, 300)
  const okFlag = r.status === 0 && !r.error
  results.push({ script: s, ok: okFlag, exit: r.status, ms, tail })
  console.log((okFlag ? '  ✓ ' : '  ✗ ') + s + '（exit ' + r.status + ' · ' + ms + 'ms）' + (okFlag ? '' : ' ← ' + tail))
}

const shaAfter = sha(prodBoard)
if (shaBefore && shaAfter && shaBefore !== shaAfter) {
  results.push({ script: '(生产看板不变检查)', ok: false, exit: 1, ms: 0, tail: 'sha256 变了：' + shaBefore.slice(0, 12) + ' → ' + shaAfter.slice(0, 12) })
  console.log('  ✗ (生产看板不变检查) sha256 变了——冒烟碰了真数据！')
}

const failed = results.filter((r) => !r.ok)
const lr = { at: new Date().toISOString(), toolRoot, total: results.length, failed: failed.length, shaBefore: shaBefore || '(缺失，跳过对比)', shaAfter: shaAfter || '(缺失，跳过对比)', results }
try { fs.writeFileSync(path.join(scriptsDir, 'last-run.json'), JSON.stringify(lr, null, 1), 'utf8') } catch (e) { console.error('! last-run.json 写入失败：' + ((e && e.message) || e)) }
console.log((failed.length ? '✗ 冒烟测试集报红：' + failed.map((r) => r.script).join('、') : '✓ 冒烟测试集全绿（' + results.length + '/' + results.length + '）') + ' · ' + (Date.now() - t0) + 'ms')
process.exit(failed.length ? 1 : 0)

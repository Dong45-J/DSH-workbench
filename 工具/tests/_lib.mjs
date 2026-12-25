// 冒烟测试共享库（T-281 P6，2026-12-20 派单 自我复盘→命令）
// 原则：跑「真工具」（本树 工具\*.mjs），数据全进夹具（DSH_WORKBENCH_ROOT/DSH_SCENE_MEMORY 指临时目录），绝不碰生产看板。
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import os from 'node:os'

export const HERE = path.dirname(fileURLToPath(import.meta.url))
export const TOOLROOT = path.resolve(HERE, '..')
export const KANBAN = path.join(TOOLROOT, '看板.mjs')

export function mkFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-'))
  const mem = path.join(dir, '引擎数据', '.dsh', '场景记忆')
  fs.mkdirSync(path.join(mem, '_共享记忆'), { recursive: true })
  const env = {
    ...process.env,
    DSH_WORKBENCH_ROOT: dir,
    DSH_SCENE_MEMORY: mem,
    DSH_NO_COMMIT: '1',
    DSH_SCENE_NAME: '',
    DSH_SESSION_ID: '',
  }
  return { dir, mem, shared: path.join(mem, '_共享记忆'), scen: path.join(dir, '外壳', 'scenarios'), env }
}
export function boardPath(fx) { return path.join(fx.shared, '看板.json') }
export function seedBoard(fx, tasks, seq = 100) {
  fs.writeFileSync(boardPath(fx), JSON.stringify({ version: 2, seq, tasks }, null, 1) + '\n', 'utf8')
}
export function readBoard(fx) { return JSON.parse(fs.readFileSync(boardPath(fx), 'utf8').replace(/^\uFEFF/, '')) }
export function run(tool, args, env, opts = {}) {
  const r = spawnSync(process.execPath, [path.join(TOOLROOT, tool), ...args], {
    cwd: opts.cwd || TOOLROOT, encoding: 'utf8', timeout: opts.timeout || 60000, env: env || process.env,
  })
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error ? r.error.message : '' }
}
export function runKanban(args, env, opts) { return run('看板.mjs', args, env, opts) }

let failures = 0
export function ok(cond, msg) {
  if (cond) console.log('  ✓ ' + msg)
  else { failures++; console.error('  ✗ ' + msg) }
}
export function finish(name) {
  if (failures) { console.error(`✗ ${name}：${failures} 条断言失败`); process.exit(1) }
  console.log(`✓ ${name}：全部断言通过`)
  process.exit(0)
}
/** 本地时区 ISO（秒级带 +08:00），minutesAgo 分钟前 */
export function iso(minutesAgo = 0) {
  const d = new Date(Date.now() - minutesAgo * 60000)
  const p = (x) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}+08:00`
}

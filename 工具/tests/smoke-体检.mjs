#!/usr/bin/env node
// smoke-体检.mjs — 体检.mjs 冒烟（T-281 P6，2026-12-20 派单 自我复盘→命令）
// 覆盖：--json 形状 + exit 自洽；空夹具记忆项 fail；dod 不可验计数（黄牌）；看板项阻塞卡；
//       冒烟项四态（无记录=warn / 全绿=ok / 一红=fail+exit1 / 超7天=warn）。
// 数据全进夹具（DSH_WORKBENCH_ROOT 临时目录），绝不碰生产。体检的 MEM 由 ROOT 派生，两个 env 指同一棵夹具树。
import fs from 'node:fs'
import path from 'node:path'
import { mkFixture, seedBoard, run, ok, finish } from './_lib.mjs'

const fx = mkFixture()
const env = fx.env
const T = (args) => run('体检.mjs', args, env, { timeout: 120000 })
const item = (rep, re) => (rep.items || []).find((i) => re.test(String(i.key)) || re.test(String(i.label)))

// 1) 空夹具（空看板）：形状 + exit 自洽 + 记忆项 fail
seedBoard(fx, [], 0)
let r = T(['--json'])
let rep = null
try { rep = JSON.parse(r.stdout) } catch {}
ok(!!rep && Array.isArray(rep.items) && rep.items.length > 0 && rep.summary && Number.isFinite(rep.summary.total), '体检 --json 形状（items/summary.total）')
ok(!!rep && r.status === rep.exit, '进程 exit == 报告 exit（自洽）')
ok(!!rep && /一个场景都没查到/.test(JSON.stringify(rep)), '空夹具：记忆项报「一个场景都没查到」')
ok(!!rep && rep.exit === 1 && r.status === 1, '有 fail → exit 1')

// 2) dod 不可验计数 + 看板项阻塞卡
const baseCard = (over) => Object.assign({
  id: '', state: 'doing', from: '冒烟发件人', to: '冒烟目标', title: '体检卡', dod: 'x',
  ack: '需要', note: '', artifacts: [], created: '', updated: '', claimed_at: '', verified_at: '',
}, over)
seedBoard(fx, [
  baseCard({ id: 'T-D1', state: 'doing', dod: '把东西做好', note: '', artifacts: [] }),
  baseCard({ id: 'T-D2', state: 'done', dod: 'node --check → exit=0', note: '自测：x', verified_at: '2026-12-20T00:00:00+08:00' }),
  baseCard({ id: 'T-D3', state: 'block', dod: '把东西做好' }),
], 3)
r = T(['--json'])
rep = JSON.parse(r.stdout)
const dodItem = item(rep, /dod/i)
ok(!!dodItem && /1 张不可验/.test(String(dodItem.value)) && /T-D1/.test(String(dodItem.value)), 'dod 项：1 张不可验=T-D1（T-D2 有命令特征豁免、T-D3 block 不计）')
ok(!!dodItem && dodItem.level === 'warn', 'dod 项 level=warn（黄牌不阻塞）')
const boardItem = (rep.items || []).find((i) => /阻塞卡/.test(String(i.note)) || /阻塞卡/.test(String(i.value)))
ok(!!boardItem && boardItem.level === 'warn', '看板项：有阻塞卡 → warn')

// 3) 冒烟项四态（读 夹具\工具\tests\last-run.json）
const lrPath = path.join(fx.dir, '工具', 'tests', 'last-run.json')
const smokeOf = (rr) => item(JSON.parse(rr.stdout), /smoke|冒烟/)
// 3a 无记录
try { fs.rmSync(lrPath, { force: true }) } catch (e) { /* 没有就更好 */ }
let si = smokeOf(T(['--json']))
ok(!!si && /没有最近运行记录/.test(String(si.value)) && si.level === 'warn', '冒烟项：没有最近运行记录 → warn')
// 3b 全绿
fs.mkdirSync(path.dirname(lrPath), { recursive: true })
const now = new Date().toISOString()
fs.writeFileSync(lrPath, JSON.stringify({ at: now, toolRoot: fx.dir, total: 2, failed: 0, results: [{ script: 'smoke-a.mjs', ok: true, exit: 0 }, { script: 'smoke-b.mjs', ok: true, exit: 0 }] }, null, 1), 'utf8')
si = smokeOf(T(['--json']))
ok(!!si && /2\/2 全绿/.test(String(si.value)) && si.level === 'ok', '冒烟项：2/2 全绿 → ok')
// 3c 一红
fs.writeFileSync(lrPath, JSON.stringify({ at: now, toolRoot: fx.dir, total: 2, failed: 1, results: [{ script: 'smoke-a.mjs', ok: true, exit: 0 }, { script: 'smoke-b.mjs', ok: false, exit: 1 }] }, null, 1), 'utf8')
r = T(['--json'])
rep = JSON.parse(r.stdout)
si = item(rep, /smoke|冒烟/)
ok(!!si && /1\/2 红/.test(String(si.value)) && /smoke-b\.mjs/.test(String(si.value)) && si.level === 'fail', '冒烟项：1/2 红 → fail+点名脚本')
ok(rep.exit === 1, '冒烟报红 → 报告 exit 1')
// 3d 太远
fs.writeFileSync(lrPath, JSON.stringify({ at: new Date(Date.now() - 10 * 86400000).toISOString(), toolRoot: fx.dir, total: 2, failed: 0, results: [{ script: 'smoke-a.mjs', ok: true }, { script: 'smoke-b.mjs', ok: true }] }, null, 1), 'utf8')
si = smokeOf(T(['--json']))
ok(!!si && /太远/.test(String(si.value)) && si.level === 'warn', '冒烟项：超 7 天 → warn 太远')
finish('smoke-体检')

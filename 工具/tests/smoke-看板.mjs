#!/usr/bin/env node
// smoke-看板.mjs — 看板.mjs 主链冒烟（T-281 P6，2026-12-20 派单 自我复盘→命令）
// 覆盖：建/认领/重复认领拒/进度/完成自测门槛/验收--evidence/退回；--budget/--proj；挂proj；
//       生命周期 P5 预算两档（黄牌幂等/超2×转block/无预算不动/缺claimed_at跳过/干跑不落盘）；
//       stage-report 手算核算；项目清单 --cards 聚合；并发认领恰好一个成功。
// 数据全进夹具（DSH_WORKBENCH_ROOT/DSH_SCENE_MEMORY 指临时目录），绝不碰生产看板。
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { mkFixture, seedBoard, readBoard, run, runKanban, ok, finish, iso, KANBAN } from './_lib.mjs'

const fx = mkFixture()
const env = fx.env
const baseCard = (over) => Object.assign({
  id: '', state: 'todo', from: '冒烟发件人', to: '冒烟目标', title: '冒烟卡', dod: 'node --check → exit=0',
  ack: '需要', note: '', artifacts: [], created: iso(10), updated: iso(10),
  claimed_at: '', accepted_at: '', verified_at: '', closed_at: '',
}, over)

// 1) 主链：建→认领→重复认领拒→进度→完成缺自测拒→完成带自测→验收带证据→退回
let r = runKanban(['建', '--to', '冒烟目标', '--from', '冒烟发件人', '--title', '冒烟主链卡', '--dod', 'node --check → exit=0', '--state', 'todo'], env)
ok(r.status === 0, '建卡 exit 0')
let b = readBoard(fx)
const t1 = b.tasks.find((x) => x.title === '冒烟主链卡')
ok(!!t1 && t1.state === 'todo', '建卡后 state=todo')
const id1 = t1.id

r = runKanban(['认领', '--id', id1, '--by', '冒烟甲'], env)
ok(r.status === 0, '认领 exit 0')
b = readBoard(fx)
ok(b.tasks.find((x) => x.id === id1).state === 'doing' && !!b.tasks.find((x) => x.id === id1).claimed_at, '认领后 doing+claimed_at')

r = runKanban(['认领', '--id', id1, '--by', '冒烟乙'], env)
ok(r.status !== 0 && /已被/.test(r.stderr + r.stdout), '他人重复认领被拒（已被…）')

r = runKanban(['进度', '--id', id1, '--by', '冒烟甲', '--note', '推进中：写补丁'], env)
ok(r.status === 0, '进度回报 exit 0')

r = runKanban(['完成', '--id', id1, '--by', '冒烟甲', '--note', '干完了'], env)
ok(r.status === 2 && /自测/.test(r.stderr + r.stdout), '完成缺「自测：」被门槛拒（exit 2）')

r = runKanban(['完成', '--id', id1, '--by', '冒烟甲', '--note', '自测：跑 node --check\n✓ 全过\n改动：无\n未做：无'], env)
ok(r.status === 0, '完成带自测段 exit 0')
b = readBoard(fx)
const c1 = b.tasks.find((x) => x.id === id1)
ok(c1.state === 'done' && !!c1.closed_at, 'done+closed_at')

r = runKanban(['验收', '--id', id1, '--by', '自我复盘', '--evidence', 'node --check → exit=0'], env)
ok(r.status === 0, '验收 exit 0')
b = readBoard(fx)
const c1b = b.tasks.find((x) => x.id === id1)
ok(!!c1b.verified_at && /验收证据：/.test(String(c1b.note)) && /exit=0/.test(String(c1b.note)), '验收戳+证据落 note')

r = runKanban(['退回', '--id', id1, '--by', '自我复盘', '--note', '差一个用例'], env)
ok(r.status === 0, '退回 exit 0')
b = readBoard(fx)
const c1c = b.tasks.find((x) => x.id === id1)
ok(c1c.state === 'doing' && !c1c.verified_at, '退回后 doing、验收戳清掉')

// 2) --budget / --proj 建卡
r = runKanban(['建', '--to', '冒烟目标', '--from', '冒烟发件人', '--title', '预算卡', '--dod', 'x', '--state', 'todo', '--budget', '0'], env)
ok(r.status === 1 && /正整数/.test(r.stderr + r.stdout), '--budget 0 被拒')
r = runKanban(['建', '--to', '冒烟目标', '--from', '冒烟发件人', '--title', '预算卡', '--dod', 'x', '--state', 'todo', '--budget', 'abc'], env)
ok(r.status === 1, '--budget abc 被拒')
r = runKanban(['建', '--to', '冒烟目标', '--from', '冒烟发件人', '--title', '预算挂链卡', '--dod', 'x', '--state', 'todo', '--budget', '30', '--proj', '幽灵项目'], env)
ok(r.status === 0 && /不在登记表/.test(r.stdout), '--budget 30 --proj 幽灵项目：建卡成功+未登记警告')
b = readBoard(fx)
const t2 = b.tasks.find((x) => x.title === '预算挂链卡')
ok(!!t2 && t2.budget === 30 && t2.proj === '幽灵项目', 'budget/proj 落卡')

// 3) 挂proj 命令
r = runKanban(['挂proj', '--id', t2.id, '--proj', '项目乙'], env)
ok(r.status === 0 && /挂上 proj/.test(r.stdout), '挂proj exit 0')
b = readBoard(fx)
ok(b.tasks.find((x) => x.id === t2.id).proj === '项目乙', '挂proj 落卡')
r = runKanban(['挂proj', '--id', t2.id, '--proj', '无'], env)
ok(r.status === 0 && /摘下/.test(r.stdout), '挂proj --proj 无 摘下')
b = readBoard(fx)
ok(!('proj' in b.tasks.find((x) => x.id === t2.id)), '摘下后无 proj 字段')
r = runKanban(['挂proj', '--id', 'T-20990101-999', '--proj', 'X'], env)
ok(r.status !== 0 && /没有这张卡/.test(r.stderr + r.stdout), '挂proj 不存在的卡被拒')

// 4) 生命周期 P5 预算两档（新夹具）
const fx2 = mkFixture()
seedBoard(fx2, [
  baseCard({ id: 'T-YEL', state: 'doing', budget: 3, claimed_at: iso(5), updated: iso(0), by: '冒烟甲' }),
  baseCard({ id: 'T-BLK', state: 'doing', budget: 1, claimed_at: iso(5), updated: iso(0), by: '冒烟乙' }),
  baseCard({ id: 'T-NOB', state: 'doing', claimed_at: iso(5), updated: iso(0), by: '冒烟丙' }),
  baseCard({ id: 'T-MIS', state: 'doing', budget: 5, claimed_at: '', updated: iso(0), by: '冒烟丁' }),
], 10)
r = runKanban(['生命周期', '--干跑'], fx2.env)
let lc = null
try { lc = JSON.parse(r.stdout) } catch {}
ok(r.status === 0 && lc && Array.isArray(lc.acts) && lc.dry === true, '生命周期 --干跑 输出 {at,dry,acts}')
ok(!!lc && lc.acts.some((a) => a.includes('T-YEL') && /超预算黄牌/.test(a)) && lc.acts.some((a) => a.includes('T-BLK') && /超预算/.test(a)), '干跑列了黄牌与 block')
let b2 = readBoard(fx2)
ok(!('budgetWarned' in b2.tasks.find((x) => x.id === 'T-YEL')), '干跑不落盘')
r = runKanban(['生命周期'], fx2.env)
lc = JSON.parse(r.stdout)
ok(r.status === 0 && lc.acts.length >= 2, '生命周期 实跑 acts≥2')
b2 = readBoard(fx2)
const yel = b2.tasks.find((x) => x.id === 'T-YEL')
ok(yel.state === 'doing' && !!yel.budgetWarned && /超预算/.test(String(yel.note)), 'T-YEL 黄牌：budgetWarned+note、状态不变')
const blk = b2.tasks.find((x) => x.id === 'T-BLK')
ok(blk.state === 'block' && /疑似超预算/.test(String(blk.note)), 'T-BLK 超 2×预算 转 block')
ok(!('budgetWarned' in b2.tasks.find((x) => x.id === 'T-NOB')), 'T-NOB 无预算不动')
ok(b2.tasks.find((x) => x.id === 'T-MIS').state === 'doing' && !('budgetWarned' in b2.tasks.find((x) => x.id === 'T-MIS')), 'T-MIS 缺 claimed_at 跳过')
r = runKanban(['生命周期'], fx2.env)
lc = JSON.parse(r.stdout)
ok(!lc.acts.some((a) => a.includes('T-YEL')), '黄牌幂等：再跑不重复记 T-YEL')

// 5) stage-report 手算核算（只读，新夹具；播种老卡后不跑任何会 save 的命令）
const fx3 = mkFixture()
const mk = (sfx, created, claimed, closed, verified) => ({ id: 'T-STAGE-' + sfx, state: 'done', from: '冒烟发件人', to: '核算目标', title: '核算' + sfx, created, claimed_at: claimed, closed_at: closed, updated: closed, verified_at: verified || '', dod: '核算样例', note: '自测：核算样例卡', artifacts: [] })
seedBoard(fx3, [
  mk('R1', '2026-12-01T08:00:00+08:00', '2026-12-01T08:30:00+08:00', '2026-12-01T10:30:00+08:00', '2026-12-01T11:00:00+08:00'),
  mk('R2', '2026-12-01T09:00:00+08:00', '2026-12-01T09:10:00+08:00', '2026-12-01T10:10:00+08:00', '2026-12-01T10:25:00+08:00'),
  mk('R3', '2026-12-01T09:00:00+08:00', '2026-12-01T09:00:00+08:00', '2026-12-01T09:45:00+08:00', ''),
  mk('R4', '2026-12-01T09:00:00+08:00', '', '2026-12-01T09:20:00+08:00', '2026-12-01T09:30:00+08:00'),
], 4)
r = runKanban(['stage-report', '--json'], fx3.env)
let sr = null
try { sr = JSON.parse(r.stdout) } catch {}
ok(r.status === 0 && !!sr, 'stage-report --json 可解析')
if (sr) {
  const row = (id) => (sr.cards || []).find((x) => x.id === id) || {}
  ok(row('T-STAGE-R1').s1 === 30 && row('T-STAGE-R1').s2 === 120 && row('T-STAGE-R1').s3 === 30, 'R1 三段=30/120/30（手算一致）')
  ok(row('T-STAGE-R2').s1 === 10 && row('T-STAGE-R2').s2 === 60 && row('T-STAGE-R2').s3 === 15, 'R2 三段=10/60/15')
  ok(row('T-STAGE-R3').s1 === 0 && row('T-STAGE-R3').s2 === 45 && row('T-STAGE-R3').s3 === null, 'R3 派单0/执行45/验收缺')
  ok(row('T-STAGE-R4').s1 === null && row('T-STAGE-R4').s2 === null && row('T-STAGE-R4').s3 === 10, 'R4 派单执行缺/验收10')
  ok(sr.segments.dispatch.n === 3 && sr.segments.dispatch.miss === 1, 'dispatch n=3 缺1')
  ok(sr.segments.execute.n === 3 && sr.segments.execute.miss === 1, 'execute n=3 缺1')
  ok(sr.segments.accept.n === 3 && sr.segments.accept.miss === 1, 'accept n=3 缺1')
  ok(sr.bottleneck === '执行段', '瓶颈段=执行段（p50 60>30>15）')
  ok(sr.slowest[0] && sr.slowest[0].id === 'T-STAGE-R1' && sr.slowest.length === 3, '最慢卡第一=R1（共3张）')
}

// 6) 项目清单 --cards 聚合（新夹具）
const fx4 = mkFixture()
fs.writeFileSync(path.join(fx4.shared, '项目清单.json'), JSON.stringify({ version: 1, updated: iso(0), projects: { 项目乙: { name: '项目乙', dir: 'x', owner: '冒烟', note: '', files: [], created: iso(0), updated: iso(0) } } }, null, 1), 'utf8')
seedBoard(fx4, [
  baseCard({ id: 'T-C1', state: 'doing', proj: '项目乙', spent: 30 }),
  baseCard({ id: 'T-C2', state: 'done', proj: '项目乙', spent: 60 }),
  baseCard({ id: 'T-C3', state: 'todo', proj: '幽灵项目' }),
  baseCard({ id: 'T-C4', state: 'todo' }),
], 4)
r = run('项目清单.mjs', ['--cards', '--json'], fx4.env)
let pc = null
try { pc = JSON.parse(r.stdout) } catch {}
ok(r.status === 0 && !!pc, '项目清单 --cards --json 可解析')
if (pc) {
  const y = (pc.projects || []).find((x) => x.name === '项目乙') || {}
  ok(y.cards === 2 && y.live === 1 && y.spentSum === 90, '项目乙：卡2 活1 spent合计90')
  ok(y.byState && y.byState.doing === 1 && y.byState.done === 1, '项目乙状态分布 doing1/done1')
  ok((pc.unregistered || []).includes('幽灵项目'), '幽灵项目进 unregistered')
  ok(pc.noProjLive === 1, 'noProjLive=1（只有 T-C4 没挂 proj）')
}
r = run('项目清单.mjs', ['--cards'], fx4.env)
ok(r.status === 0 && /【项目乙】/.test(r.stdout) && /spent 合计 90/.test(r.stdout) && /幽灵项目/.test(r.stdout), '--cards 文本含项目乙/spent合计/未登记警告')

// 6b) 每周复盘「按项目」小节（T-281 DoD④）：同夹具下周报 JSON 的 byProject 与 --cards 口径一致
r = run('每周复盘.mjs', ['--json', '--no-冒烟'], fx4.env, { timeout: 120000 })
let wr = null
try { wr = JSON.parse(r.stdout) } catch {}
ok(r.status === 0 && !!wr && !!wr.byProject, '每周复盘 --json 含 byProject')
if (wr && wr.byProject) {
  const y = (wr.byProject.rows || []).find((x) => x.name === '项目乙') || {}
  ok(y.cards === 2 && y.live === 1 && y.spentSum === 90, '周报按项目：项目乙 卡2 活1 spent合计90')
  ok((wr.byProject.unregistered || []).includes('幽灵项目'), '周报按项目：幽灵项目进 unregistered')
  ok(wr.byProject.noProj === 1, '周报按项目：noProj=1（只有 T-C4）')
}

// 7) 并发认领恰好一个成功（新夹具，async spawn 双进程）
const fx5 = mkFixture()
seedBoard(fx5, [baseCard({ id: 'T-RACE', state: 'todo', by: '' })], 1)
const claimAsync = (who) => new Promise((resolve) => {
  const p = spawn(process.execPath, [KANBAN, '认领', '--id', 'T-RACE', '--by', who], { env: fx5.env })
  let so = '', se = ''
  p.stdout.on('data', (d) => { so += d })
  p.stderr.on('data', (d) => { se += d })
  p.on('close', (code) => resolve({ who, code, so, se }))
})
const [ra, rb] = await Promise.all([claimAsync('冒烟甲'), claimAsync('冒烟乙')])
const wins = [ra, rb].filter((x) => x.code === 0)
const loses = [ra, rb].filter((x) => x.code !== 0)
ok(wins.length === 1 && loses.length === 1, '并发认领恰好一个成功')
ok(loses.length === 1 && /已被/.test(loses[0].se + loses[0].so), '输家收到「已被…认领」')
const br = readBoard(fx5)
ok(wins.length === 1 && br.tasks.find((x) => x.id === 'T-RACE').by === wins[0].who, '卡归赢家（by=' + (wins[0] ? wins[0].who : '?') + '）')
finish('smoke-看板')

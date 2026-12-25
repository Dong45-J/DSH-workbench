#!/usr/bin/env node
// smoke-场景记忆.mjs — 场景记忆.mjs bind/check/append 冒烟（T-281 P6，2026-12-20 派单）
// 覆盖：check 报会话未绑定 → bind 对齐 json+身份索引并自动 stamp → 幂等重绑 → 坏会话 id 拒 →
//       bind 后 check 不再报 → append 原地追加 inode 不变。
// 数据全进夹具（DSH_SCENE_MEMORY/DSH_WORKBENCH_ROOT 临时目录）；场景记忆.mjs 的 audit() 是空操作，不写真树。
import fs from 'node:fs'
import path from 'node:path'
import { mkFixture, run, ok, finish } from './_lib.mjs'

const fx = mkFixture()
const env = fx.env
fs.mkdirSync(fx.scen, { recursive: true }) // mkFixture 不建 外壳/scenarios，场景 json 要落这里
const memDir = path.join(fx.mem, '冒烟场景')
fs.mkdirSync(memDir, { recursive: true })
const mainMd = path.join(memDir, '场景私有记忆.md')
fs.writeFileSync(mainMd, '# 冒烟场景\n\n夹具初始记忆。\n', 'utf8')
// check 在身份索引有条目时会直读 身份卡.md（无存在性守卫，缺了就 ENOENT 崩）——占位齐套，模拟 stamp 跑过的场景目录
for (const f of ['身份卡.md', '场景画像.md', '_文件索引.md']) fs.writeFileSync(path.join(memDir, f), '# 占位\n', 'utf8')
for (const d of ['项目记忆', '归档']) fs.mkdirSync(path.join(memDir, d), { recursive: true })
fs.writeFileSync(path.join(fx.scen, 'smoke-test.json'), JSON.stringify({ id: 'smoke-test', name: '冒烟场景', panels: [{ id: 'p1', type: 'harness', title: '冒烟面板', sessionId: '' }] }, null, 1), 'utf8')
fs.writeFileSync(path.join(fx.scen, 'smoke-test.md'), '# 冒烟场景卡\n', 'utf8')
const idxF = path.join(fx.scen, '_场景身份索引.md')
fs.writeFileSync(idxF, [
  '| smoke-test | p1 | 冒烟场景 | 冒烟会话 | `__待填__` | scenarios\\smoke-test.md | 冒烟技能 |',
  '',
].join('\n'), 'utf8')

const SM = (args) => run('场景记忆.mjs', args, env)

// 1) check：报会话未绑定
let r = SM(['check', '--场景', '冒烟场景'])
ok(/会话未绑定/.test(r.stdout + r.stderr), 'check 报会话未绑定场景 json')

// 2) bind：对齐 json + 身份索引，并自动 stamp
const SID = '__待填__'
r = SM(['bind', '--场景', '冒烟场景', '--session', SID])
ok(r.status === 0 && /绑定完成/.test(r.stdout), 'bind exit 0 + 绑定完成')
ok(/已重生成/.test(r.stdout), 'bind 自动 stamp（身份卡 + 场景画像 已重生成）')
const sj = JSON.parse(fs.readFileSync(path.join(fx.scen, 'smoke-test.json'), 'utf8'))
ok(sj.panels[0].sessionId === SID, '场景 json 面板 sessionId 已更新')
const idx = fs.readFileSync(idxF, 'utf8')
ok(idx.includes(SID) && !idx.includes('__待填__'), '身份索引会话 id 已更新（旧值清除）')
ok(fs.existsSync(path.join(memDir, '场景画像.md')) || fs.existsSync(path.join(memDir, '身份卡.md')), 'stamp 产物（身份卡/场景画像）落在场景目录')

// 3) bind 幂等
r = SM(['bind', '--场景', '冒烟场景', '--session', SID])
ok(r.status === 0 && /无需改/.test(r.stdout), '重绑幂等（已是该会话，无需改）')

// 4) 坏会话 id 拒
r = SM(['bind', '--场景', '冒烟场景', '--session', 'abc123'])
ok(r.status !== 0 && /完整会话 id/.test(r.stderr + r.stdout), '坏会话 id 被拒')

// 5) bind 后 check：不再报未绑定
r = SM(['check', '--场景', '冒烟场景'])
ok(!/会话未绑定/.test(r.stdout + r.stderr), 'bind 后 check 不再报会话未绑定')

// 6) append：原地追加 + inode 不变
const inoBefore = fs.statSync(mainMd).ino
r = SM(['append', '--场景', '冒烟场景', '--text', '冒烟追加一行'])
ok(r.status === 0 && /追加/.test(r.stdout) && /inode 不变/.test(r.stdout), 'append exit 0 + inode 不变')
ok(fs.readFileSync(mainMd, 'utf8').includes('冒烟追加一行'), '追加内容进文件')
ok(fs.statSync(mainMd).ino === inoBefore, 'inode 物理不变（硬链接安全）')
finish('smoke-场景记忆')

#!/usr/bin/env node
// smoke-发消息.mjs — 发消息.mjs 派单/回执/限速/幂等冒烟（T-281 P6，2026-12-20 派单）
// 覆盖：普通留言、缺 --from 拒、未知旗标拒（写文件前）、--回执 派单（契约：建卡落库）+叫醒入队、
//       限速（DSH_WAKE_LIMIT=1 → 第二单叫醒被拦 rate-limit）、同 corr 重发 exit 6、审计落夹具。
// 夹具带 外壳/scenarios/smoke-target.json（叫醒找得到 AI 面板）；负载门禁用 --force 跳过（门禁是真实环境检查，不进冒烟）。
import fs from 'node:fs'
import path from 'node:path'
import { mkFixture, seedBoard, readBoard, run, ok, finish } from './_lib.mjs'

const fx = mkFixture()
const env = fx.env
seedBoard(fx, [], 0) // 普通留言不建卡；先种空板，readBoard 才不会 ENOENT
fs.mkdirSync(fx.scen, { recursive: true })
fs.writeFileSync(path.join(fx.scen, 'smoke-target.json'), JSON.stringify({ id: 'smoke-target', name: '冒烟目标', panels: [{ id: 'pa', type: 'harness', title: 'AI·冒烟', sessionId: 'smoke-sess-1' }] }, null, 1), 'utf8')
// 记忆目录也备一份（发消息对 to 的解析可能落到记忆目录名）
fs.mkdirSync(path.join(fx.mem, '冒烟目标'), { recursive: true })
fs.writeFileSync(path.join(fx.mem, '冒烟目标', '场景私有记忆.md'), '# 冒烟目标\n\n冒烟夹具。\n', 'utf8')

const SEND = (args, e) => run('发消息.mjs', args, e || env)

// 1) 普通留言（不要回执 → 不建卡不叫醒）
let r = SEND(['--to', '冒烟目标', '--from', '冒烟发件人', '普通留言一条'])
ok(r.status === 0 && /已发/.test(r.stdout), '普通留言 exit 0')
let b = readBoard(fx)
ok(!(b.tasks || []).length, '普通留言不建卡')

// 2) 缺 --from → 拒
r = SEND(['--to', '冒烟目标', '没头没尾'])
ok(r.status === 1, '缺 --from exit 1')

// 3) 未知旗标 → 拒（且在写任何文件之前）
r = SEND(['--to', '冒烟目标', '--from', '冒烟发件人', '--bogus', 'x'])
ok(r.status === 2 && /未知旗标/.test(r.stderr + r.stdout), '未知旗标 exit 2')

// 4) --回执 派单：契约（2s 内建卡落库）+ 叫醒入队带 panel/card_id
r = SEND(['--to', '冒烟目标', '--from', '冒烟发件人', '--回执', '需要', '--corr', 'C-SMOKE-A', '--force', '冒烟派单一号'])
ok(r.status === 0 && /已发/.test(r.stdout), '派单 exit 0')
ok(/叫醒：/.test(r.stdout) && !/未入队/.test(r.stdout), '派单叫醒入队（非未入队）')
b = readBoard(fx)
const card = (b.tasks || []).find((x) => x.title === '冒烟派单一号')
ok(!!card, '派单建卡落 看板.json（契约）')
const qdir = path.join(fx.shared, '_叫醒队列')
const qfiles = fs.existsSync(qdir) ? fs.readdirSync(qdir).filter((f) => f.endsWith('.json')) : []
ok(qfiles.length >= 1, '叫醒队列有文件')
if (qfiles.length) {
  const rec = JSON.parse(fs.readFileSync(path.join(qdir, qfiles[0]), 'utf8'))
  ok(rec.panel === 'pa' && !!rec.card_id, '叫醒记录带 panel=pa + card_id')
}

// 5) 限速：DSH_WAKE_LIMIT=1，第二单派单卡照建、叫醒被 rate-limit 拦
const env2 = { ...env, DSH_WAKE_LIMIT: '1' }
r = SEND(['--to', '冒烟目标', '--from', '冒烟发件人', '--回执', '需要', '--corr', 'C-SMOKE-B', '--force', '冒烟派单二号'], env2)
ok(r.status === 0 && /已发/.test(r.stdout), '第二单派发 exit 0（卡照建）')
ok(/叫醒被拦：rate-limit/.test(r.stdout), '叫醒被限速拦（rate-limit）')
b = readBoard(fx)
ok((b.tasks || []).some((x) => x.title === '冒烟派单二号'), '第二单卡也落库')

// 6) 幂等：同 corr 重发 → exit 6（24h 内重复请求）
r = SEND(['--to', '冒烟目标', '--from', '冒烟发件人', '--回执', '需要', '--corr', 'C-SMOKE-B', '--force', '冒烟派单二号'], env2)
ok(r.status === 6 && /重复请求/.test(r.stderr + r.stdout), '同 corr 重发 exit 6（重复请求）')

// 7) 审计落夹具
const audit = path.join(fx.shared, '通信审计.jsonl')
ok(fs.existsSync(audit) && fs.readFileSync(audit, 'utf8').includes('C-SMOKE-A'), '通信审计.jsonl 落夹具（含 corr）')
finish('smoke-发消息')

#!/usr/bin/env node
// 派单台统一后端：派单 / 催办 / 改派 / 提交验收 / 验收通过 / 退回修改。
// 用法（主进程与自动化用 JSON，不靠解析看板中文播报）：
//   node 工具\派单台.mjs < payload.json
// payload.action = dispatch|nudge|reassign|complete|verify|reject
// 真源仍是 看板.json；本工具只做一次有锁的读改写，叫醒只写既有 _叫醒队列，不直接碰引擎会话。
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolveScene, memoryDir, nextCardId } from './场景别名.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const MEM = process.env.DSH_SCENE_MEMORY || path.join(ROOT, '引擎数据', '.dsh', '场景记忆')
const SHARED = path.join(MEM, '_共享记忆')
const JSONF = path.join(SHARED, '看板.json')
const QUEUE = path.join(SHARED, '_叫醒队列')
const AUDIT = path.join(SHARED, '派单审计.jsonl')
const RENDERER = path.join(HERE, '看板.mjs')
const SENDER = '命令'
const LIVE = ['todo', 'doing', 'wait', 'block', 'pending']
const COOLDOWN_MS = Math.max(0, Number(process.env.DISPATCH_NUDGE_COOLDOWN_MS || 300000))

const pad = (n) => String(n).padStart(2, '0')
function isoLocal(d = new Date()) {
  const off = -d.getTimezoneOffset()
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${off >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
}
const short = (s) => String(s || '').trim().replace(/^AI[·•]/, '').replace(/智能体$/, '').trim()
const text = (v, max = 1000) => String(v == null ? '' : v).trim().replace(/\s+/g, ' ').slice(0, max)
const rid = (p) => `${Date.now()}_${p}_${Math.random().toString(36).slice(2, 8)}`

function acquireLock(timeoutMs = 8000) {
  const dir = JSONF + '.lock'
  const ownerFile = path.join(dir, 'owner.json')
  const t0 = Date.now()
  for (;;) {
    try {
      fs.mkdirSync(dir)
      try { fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, at: isoLocal() })) }
      catch (w) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch (_) {} ; throw w }
      // 持锁期间每 5s 刷新锁目录时间：长操作不会被别的进程当成「陈旧锁」抢走
      const beat = setInterval(() => { try { const now = new Date(); fs.utimesSync(dir, now, now) } catch (_) {} }, 5000)
      if (beat.unref) beat.unref()
      return () => {
        clearInterval(beat)
        // 只删自己的锁：锁若已被别人接手（陈旧清理），别把新主人的锁删掉
        let mine = false
        try { mine = Number(JSON.parse(fs.readFileSync(ownerFile, 'utf8')).pid) === process.pid } catch (_) { mine = false }
        if (mine) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch (_) {} }
        else { try { console.error('看板锁已被别的进程接手，本次不释放（留给新主人）') } catch (_) {} }
      }
    }
    catch (e) {
      if (e.code !== 'EEXIST') throw e
      try { const st = fs.statSync(dir); if (Date.now() - st.mtimeMs > 15000) { fs.rmSync(dir, { recursive: true, force: true }); continue } } catch (_) {}
      if (Date.now() - t0 > timeoutMs) throw new Error('看板正忙，请稍后重试')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 35)
    }
  }
}
function loadBoard() {
  try {
    const db = JSON.parse(fs.readFileSync(JSONF, 'utf8'))
    if (!Array.isArray(db.tasks)) throw new Error('无 tasks 数组')
    return db
  } catch (e) {
    if (e.code === 'ENOENT') return { version: 2, seq: 0, tasks: [] }
    throw new Error('看板.json 不合法：' + e.message)
  }
}
function saveBoard(db) {
  fs.mkdirSync(SHARED, { recursive: true })
  const tmp = JSONF + `.dispatch-${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1) + '\n', 'utf8')
  fs.renameSync(tmp, JSONF)
}
function renderBoard() {
  try {
    const r = spawnSync(process.env.DSH_NODE || process.execPath, [RENDERER, '渲染'], { cwd: ROOT, env: process.env, encoding: 'utf8', windowsHide: true, timeout: 20000 })
    if (r.status !== 0) return { ok: false, err: String(r.stderr || r.stdout || '渲染失败').trim().slice(0, 300) }
    return { ok: true }
  } catch (e) { return { ok: false, err: String(e.message || e) } }
}
function audit(event, data) {
  try { const st = fs.statSync(AUDIT); if (st.size > 5 * 1024 * 1024) fs.renameSync(AUDIT, AUDIT + '.prev') } catch (_) { /* 首次没有文件，不用轮转 */ }
  try { fs.mkdirSync(SHARED, { recursive: true }); fs.appendFileSync(AUDIT, JSON.stringify(Object.assign({ at: isoLocal(), event, sender: SENDER }, data || {})) + '\n', 'utf8') }
  catch (e) { console.error('审计没写成：' + e.message) }
}

function targetOfScene(scene, panelInput) {
  if (!scene) throw new Error('找不到目标场景')
  const ais = scene.panels.filter((p) => p.ai)
  if (!ais.length) throw new Error(`场景「${scene.name}」没有可接单的 AI 面板`)
  let p = null
  const key = text(panelInput, 100)
  if (key) {
    if (/^(全员|全部|all|\*)$/i.test(key)) throw new Error('一次只派给一个负责人，不能用「全员」；请选择具体面板')
    p = ais.find((x) => x.id === key) || ais.find((x) => x.title === key) || ais.find((x) => short(x.title) === key)
  } else if (ais.length === 1) p = ais[0]
  if (!p) throw new Error(ais.length > 1 ? `场景「${scene.name}」有多个 AI 面板，必须明确指定收件人` : '指定的面板不是可接单的 AI 面板')
  const org = memoryDir(scene.id) || memoryDir(scene.name) || scene.name
  const shortTitle = short(p.title) || p.id
  const label = ais.length > 1 ? `${org}·${shortTitle}` : org
  return { scene, panel: p, org, shortTitle, label, actorId: `${scene.id}:${p.id}`, to: scene.name, toPanel: p.id }
}
function targetOfTask(task, strict = true) {
  const sc = resolveScene(task.toActor ? String(task.toActor).split(':')[0] : task.to)
  if (!sc) { if (strict) throw new Error(`原负责人场景「${task.to}」已不存在，请改派`); return null }
  const ais = sc.panels.filter((p) => p.ai)
  let p = task.toPanel ? ais.find((x) => x.id === task.toPanel) : null
  if (!p && !task.toPanel && ais.length === 1) p = ais[0]
  if (!p) { if (strict) throw new Error(`原负责人「${task.toLabel || task.to}」没有具体面板，不能安全投递；请先改派给明确负责人`); return null }
  return targetOfScene(sc, p.id)
}
function findTask(db, p) {
  const id = text(p.id, 80).toUpperCase()
  if (!id) throw new Error('缺少卡号')
  const t = db.tasks.find((x) => String(x.id).toUpperCase() === id)
  if (!t) throw new Error('找不到这张卡：' + id)
  return t
}
function dispatchMessage(task) {
  const wake = task.wake_requested
    ? `叫醒：{{叫醒时间}}（${SENDER} → ${task.toLabel}）`
    : '叫醒：未叫醒（仅进看板）'
  return `【派单｜${task.id}】${task.title}\n做什么：${task.actionText}\n验收：${task.dod}\n${wake}\n收到先认领；做完或卡住，都在原卡记结果。`
}

function enqueueWake(task, target, body, reason) {
  try {
    fs.mkdirSync(QUEUE, { recursive: true })
    const at = new Date()
    const wid = `wk_${rid('dispatch')}`
    const corr = `${task.id}:${reason}:${wid}`
    const job = { at: isoLocal(at), from: SENDER, to: target.org, scene: target.org, panel: target.panel.id, corr, needAck: reason === 'dispatch', text: body, wake_id: wid, card_id: task.id, reason, toLabel: target.label, fromActor: 'command', toActor: target.actorId }
    const file = path.join(QUEUE, `${target.org}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.json`)
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(job, null, 1) + '\n', 'utf8')
    fs.renameSync(tmp, file)
    audit('wake.enqueue', { card_id: task.id, wake_id: wid, panel: target.panel.id, to: target.label, reason })
    return { ok: true, wakeId: wid, file: path.basename(file) }
  } catch (e) { return { ok: false, err: '叫醒未入队：' + (e.message || e) } }
}
function cancelPending(cardId, reason, keepWakeId = '') {
  const out = []
  try {
    if (!fs.existsSync(QUEUE)) return out
    for (const f of fs.readdirSync(QUEUE)) {
      if (!/\.json$/i.test(f)) continue
      const full = path.join(QUEUE, f)
      try {
        const j = JSON.parse(fs.readFileSync(full, 'utf8'))
        if (String(j.card_id || '') !== String(cardId) || (keepWakeId && j.wake_id === keepWakeId)) continue
        fs.renameSync(full, full + '.cancelled')
        out.push({ wakeId: j.wake_id || '', file: f, reason })
        audit('wake.cancel', { card_id: cardId, wake_id: j.wake_id || '', file: f, reason })
      } catch (_) { /* 队列是尽力撤销；已投递的无法收回，会另发更正 */ }
    }
  } catch (e) { console.error('撤销待投递叫醒失败：' + e.message) }
  return out
}
function requireWokenSent(ok, task, w, view) {
  if (w.ok) { task.wake_status = 'queued'; return [] }
  task.wake_status = 'enqueue_failed'; task.wake_error = w.err
  return [w.err + '；已保存状态，可在界面重试催办/改派']
}

async function run(p) {
  const action = text(p.action, 30)
  if (['mark-delivered', 'mark-failed'].includes(action)) {
    const ids = Array.isArray(p.wakeIds) ? p.wakeIds.map(String).filter(Boolean) : []
    const release = acquireLock()
    let db2 = null
    try {
      db2 = loadBoard(); const now = isoLocal(); let changed = 0
      for (const task of db2.tasks) {
        const hist = Array.isArray(task.wake_history) ? task.wake_history : []
        const hit = ids.includes(String(task.wake_id || '')) || hist.some((h) => ids.includes(String(h.wake_id || '')))
        if (!hit) continue
        if (action === 'mark-delivered') {
          for (const h of hist) if (ids.includes(String(h.wake_id || ''))) h.delivered_at = now
          task.woke_at = now; changed++
          if (!['completed', 'cancelled'].includes(task.wake_status)) task.wake_status = 'sent'
          delete task.wake_error
        } else {
          for (const h of hist) if (ids.includes(String(h.wake_id || '')) && !h.delivered_at) h.failed_at = now
          if (task.state !== 'done' && task.state !== 'cancel') { task.wake_status = 'failed'; task.wake_error = text(p.error || '投递失败', 300) }
          changed++
        }
      }
      if (changed) { saveBoard(db2); audit(action, { wake_ids: ids, at: now }) }
    } finally { release() }
    // 回写只动 JSON 里的 wake 字段，md 视图不必重渲染（叫醒泵每 1.5s 就可能调一次）
    return { ok: true, action, changed: db2.tasks.filter((t) => ids.includes(String(t.wake_id || ''))).length, render: { ok: true, skipped: true }, renderNow: false }
  }
  if (!['dispatch', 'nudge', 'reassign', 'complete', 'verify', 'reject'].includes(action)) throw new Error('未知动作：' + action)
  // 先做不依赖看板锁的格式校验，绝不把半截内容写进去。
  let spec = null
  if (action === 'dispatch') {
    if (text(p.to, 80).length === 0) throw new Error('请选择派给谁')
    const title = text(p.title, 160)
    const what = text(p.what, 1000)
    const accept = text(p.accept, 1000)
    if (title.length < 2) throw new Error('标题要写清：对象 + 要做的动作')
    if (what.length < 2) throw new Error('请用一句话写清要做什么')
    if (accept.length < 2) throw new Error('请用一句话写清怎么验收')
    spec = { title, what, accept, target: targetOfScene(resolveScene(p.to), p.panel), wake: p.wake !== false }
  }

  const release = acquireLock()
  let result = null
  let db = null
  try {
    db = loadBoard()
    const now = isoLocal()
    if (action === 'dispatch') {
      const tgt = spec.target
      const id = nextCardId(db, now.slice(0, 10).replace(/-/g, ''), SHARED)
      const task = {
        id, state: 'doing', from: SENDER, to: tgt.to, toPanel: tgt.toPanel, toPanelName: tgt.shortTitle,
        toLabel: tgt.label, toActor: tgt.actorId, senderActor: 'command', title: spec.title,
        actionText: spec.what, dod: spec.accept, due: '', ack: '需要', created: now, updated: now,
        dispatched_at: now, claimed_at: now, accepted_at: '', autoClaim: true, by: tgt.to, note: `做什么：${spec.what}`,
        artifacts: [], replies: [], reminders: [], reassignments: [], wake_history: [],
        wake_requested: spec.wake, wake_status: spec.wake ? 'queued' : 'not_requested', woke_at: '', wake_id: '',
      }
      db.tasks.push(task)
      let notices = []
      if (spec.wake) {
        const body = dispatchMessage(task)
        const q = enqueueWake(task, tgt, body, 'dispatch')
        notices = requireWokenSent(q.ok, task, q, body)
        if (q.ok) task.wake_history.push({ wake_id: q.wakeId, reason: 'dispatch', at: q.at || now })
      }
      saveBoard(db)
      audit('dispatch', { card_id: id, to: tgt.label, wake_status: task.wake_status, wake_requested: spec.wake })
      result = { ok: true, action, card: task, message: dispatchMessage(task), notices, render: null }
    } else {
      const task = findTask(db, p)
      if (action === 'nudge') {
        if (!LIVE.includes(task.state) || (task.state === 'done' && !task.verified_at)) throw new Error('这张卡不在可催办的进行状态')
        if (task.state === 'done' && !task.verified_at) throw new Error('已经提交验收，等待验收，不再催办负责人')
        const tgt = targetOfTask(task, true)
        task.reminders = Array.isArray(task.reminders) ? task.reminders : []
        const last = task.reminders[task.reminders.length - 1]
        // 冷却既管两次催办之间，也管刚派单/改派就立刻重复催：基线取最近一次催办，没有催过就取最近一次派单。
        const lastAt = last ? last.at : (task.dispatched_at || task.created || '')
        const lastMs = lastAt ? Date.parse(lastAt) : 0
        if (COOLDOWN_MS && lastMs && Date.now() - lastMs < COOLDOWN_MS) {
          const left = Math.ceil((COOLDOWN_MS - (Date.now() - lastMs)) / 1000)
          const what = last ? '催过' : '派过'
          throw new Error(`刚在 ${String(lastAt).slice(11, 16)} ${what}，${left} 秒后可再催`)
        }
        const n = task.reminders.length + 1
        const body = `【催办｜${task.id}｜第${n}次】${task.title}\n请回原卡说清：做到哪了、卡在哪、下一步什么时候有结果。\n叫醒：{{叫醒时间}}（${SENDER} → ${tgt.label}）`
        task.reminders.push({ at: now, by: SENDER })
        task.nudge_count = n
        const q = enqueueWake(task, tgt, body, 'nudge')
        const notices = requireWokenSent(q.ok, task, q, body)
        if (q.ok) { task.wake_id = q.wakeId; task.wake_history.push({ wake_id: q.wakeId, reason: 'nudge', at: now }); delete task.wake_error }
        saveBoard(db)
        audit('nudge', { card_id: task.id, count: n, to: tgt.label })
        result = { ok: q.ok, action, card: task, message: body, notices, err: q.ok ? '' : q.err }
      } else if (action === 'reassign') {
        if (!LIVE.includes(task.state) || task.state === 'done') throw new Error('只有未收口的活卡可以改派')
        const tgt = targetOfScene(resolveScene(p.to), p.panel)
        let old = null
        try { old = targetOfTask(task, false) } catch (_) { old = null }
        if ((task.toActor || `${(resolveScene(task.to) || {}).id}:${task.toPanel || ''}`) === tgt.actorId) throw new Error('新负责人和原负责人是同一个，无需改派')
        const oldLabel = task.toLabel || (old ? old.label : `${task.to}${task.toPanelName ? '·' + task.toPanelName : ''}`)
        const cancelled = cancelPending(task.id, 'reassigned')
        task.reassignments = Array.isArray(task.reassignments) ? task.reassignments : []
        task.reassignments.push({ at: now, by: SENDER, from: oldLabel, fromActor: task.toActor || (old && old.actorId) || '', to: tgt.label, toActor: tgt.actorId, cancelled_wakes: cancelled.length })
        Object.assign(task, { state: 'doing', to: tgt.to, toPanel: tgt.toPanel, toPanelName: tgt.shortTitle, toLabel: tgt.label, toActor: tgt.actorId, by: tgt.to, autoClaim: true, dispatched_at: now, claimed_at: now, accepted_at: '', updated: now, ack: '需要', wake_status: 'queued', wake_id: '', woke_at: '' })
        delete task.wake_error; delete task.result; delete task.selfTest
        const body = `【改派给你｜${task.id}】${task.title}\n做什么：${task.actionText || String(task.note || '').replace(/^做什么：/, '') || '按原卡说明处理'}\n验收：${task.dod || '按原卡约定'}\n叫醒：{{叫醒时间}}（${SENDER} → ${tgt.label}）\n现在由你接手；做完或卡住仍原卡记结果。`
        const q = enqueueWake(task, tgt, body, 'reassign')
        const notices = requireWokenSent(q.ok, task, q, body)
        if (q.ok) { task.wake_id = q.wakeId; task.wake_history.push({ wake_id: q.wakeId, reason: 'reassign', at: now }) }
        let recallNotice = null
        if (old) {
          const rbody = `【已收回｜${task.id}】${task.title}\n这张卡已改派给${tgt.label}，你不用再处理，也不要继续回执。\n叫醒：{{叫醒时间}}（${SENDER} → ${old.label}）`
          const r = enqueueWake(task, old, rbody, 'recall')
          recallNotice = r.ok ? '已给原负责人排队收回通知' : ('原负责人收回通知未入队：' + r.err)
          if (r.ok) audit('recall.enqueue', { card_id: task.id, wake_id: r.wakeId, to: old.label })
        } else recallNotice = '原负责人没有可定位的面板，未发收回通知；请口头/另行告知'
        saveBoard(db)
        audit('reassign', { card_id: task.id, from: oldLabel, to: tgt.label })
        result = { ok: q.ok, action, card: task, message: body, notices: notices.concat(recallNotice ? [recallNotice] : []), err: q.ok ? '' : q.err }
      } else if (action === 'complete') {
        if (task.state === 'done' || task.state === 'cancel') throw new Error('这张卡已提交或已结束，不能重复完成')
        if (!['doing', 'block', 'wait'].includes(task.state)) throw new Error('这张卡还没被负责人接单，不能提交完成')
        const summary = text(p.result, 1500); const test = text(p.test, 1500)
        if (summary.length < 4) throw new Error('请写清交付结果：改了什么或交付了什么')
        if (test.length < 4) throw new Error('请写清自测：跑了什么、看到了什么结果')
        const tgt = targetOfTask(task, false)
        const cancelled = cancelPending(task.id, 'completed')
        const prev = { state: task.state, result: task.result || '', selfTest: task.selfTest || null }
        task.attempts = Array.isArray(task.attempts) ? task.attempts : []
        const actorLabel = tgt ? tgt.label : (task.toLabel || task.to)
        task.state = 'done'; task.updated = now; task.closed_at = now; task.closed_by = actorLabel + '（派单台提交）'; task.by = task.by || task.to
        if (prev.state === 'doing' && task.claimed_at) task.spent = Math.max(0, Math.round((Date.now() - Date.parse(task.claimed_at)) / 60000))
        task.result = summary; task.selfTest = { summary: test, at: now, by: actorLabel }
        task.note = `交付：${summary}；自测：${test}`
        delete task.verified_at; delete task.verified_by; delete task.verified
        task.wake_status = 'completed'; task.woke_at = task.woke_at || ''
        saveBoard(db)
        audit('complete', { card_id: task.id, by: actorLabel, cancelled_wakes: cancelled.length })
        result = { ok: true, action, card: task, message: '已提交验收，等待发单人验收。', notices: [], err: '' }
      } else if (action === 'verify') {
        if (task.state !== 'done') throw new Error('只有已提交完成的卡可以验收')
        if (task.verified_at) throw new Error('这张卡已经验收过，不能重复验收')
        if (!task.selfTest || !task.result) throw new Error('缺少交付结果或自测记录，不能验收；可先退回补齐')
        task.verified_at = now; task.verified_by = SENDER; task.verified = true; task.updated = now; task.closed_at = now
        task.review = { outcome: 'accepted', by: SENDER, at: now }
        task.note = (task.note ? String(task.note) + '；' : '') + '验收通过'
        saveBoard(db)
        audit('verify', { card_id: task.id, by: SENDER })
        result = { ok: true, action, card: task, message: '验收通过。', notices: [], err: '' }
      } else if (action === 'reject') {
        if (task.state !== 'done') throw new Error('只有提交待验收的卡可以退回')
        if (task.verified_at) throw new Error('已验收的卡不能退回修改')
        const reason = text(p.reason, 1000)
        if (reason.length < 2) throw new Error('请写清退回原因，让负责人知道怎么改')
        const tgt = targetOfTask(task, true)
        const nowMs = Date.now()
        task.attempts = Array.isArray(task.attempts) ? task.attempts : []
        task.attempts.push({ at: now, result: task.result || '', selfTest: task.selfTest || null, outcome: 'rejected', reason, by: SENDER })
        task.review = { outcome: 'rejected', reason, by: SENDER, at: now }
        Object.assign(task, { state: 'doing', by: tgt.to, autoClaim: true, claimed_at: now, updated: now, wake_status: 'queued', wake_id: '', woke_at: '' })
        delete task.closed_at; delete task.closed_by; delete task.result; delete task.selfTest; delete task.spent
        task.note = (task.note ? String(task.note) + '；' : '') + `验收退回：${reason}`
        const body = `【退回｜${task.id}】${task.title}\n验收没通过：${reason}\n请回原卡继续处理；改完写清结果和自测，再提交。\n叫醒：{{叫醒时间}}（${SENDER} → ${tgt.label}）`
        const q = enqueueWake(task, tgt, body, 'reject')
        const notices = requireWokenSent(q.ok, task, q, body)
        if (q.ok) { task.wake_id = q.wakeId; task.wake_history.push({ wake_id: q.wakeId, reason: 'reject', at: now }) }
        saveBoard(db)
        audit('reject', { card_id: task.id, by: SENDER, reason })
        result = { ok: q.ok, action, card: task, message: body, notices, err: q.ok ? '' : q.err }
      }
    }
  } finally { release() }

  if (result) {
    // 结果先回；看板 md 视图放到「响应写出之后」补渲染（见文件末尾），调用方不用等它
    result.render = { ok: true, deferred: true }
    result.renderNow = true
    if (result.card && result.card.wake_status === 'queued') result.wakeStatus = '已排队，等待工作台送达'
  }
  if (result) return result
  throw new Error('动作未产生结果：' + action)
}

let payload = ''
for await (const chunk of process.stdin) payload += String(chunk)
try {
  if (!payload.trim()) throw new Error('缺少 JSON 输入（请从 stdin 传参）')
  let obj
  try { obj = JSON.parse(payload) } catch (e) { throw new Error('输入不是合法 JSON') }
  const r = await run(obj || {})
  process.stdout.write(JSON.stringify(r) + '\n')
  process.exitCode = r.ok ? 0 : 2
  // 响应已经发出：现在补渲染看板 md（主进程读到 JSON 就不再等；CLI 调用者等进程退出即可）
  if (r && r.renderNow) {
    const rr = renderBoard()
    if (!rr.ok) { try { fs.appendFileSync(path.join(SHARED, '派单渲染失败.log'), isoLocal() + ' ' + rr.err + '\n', 'utf8') } catch (_) {} }
  }
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, err: String((e && e.message) || e) }) + '\n')
  process.exitCode = 1
}

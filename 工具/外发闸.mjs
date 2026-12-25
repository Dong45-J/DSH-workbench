#!/usr/bin/env node
// 外发闸.mjs —— 外发动作的草稿/确认闸（安全边界阶段1，T-20261214-264）
// 规则：任何发外部内容（微信/邮件/网页提交/公开渠道）的动作，默认只生成草稿并显示收件人+内容，不发送；
//   只有宿主明确确认（--confirm "宿主确认原话"）才允许继续调用发送回调。
//   每次草稿/确认都记 外发审计.jsonl，带 sender_verified 与 confirm。
//
// 库用法：
//   import { externalGate } from './外发闸.mjs'
//   const r = externalGate({ channel:'邮件', to:'a＠b.com', content:'…', card:'T-…',
//                           sender:'命令', senderVerified:true, senderHow:'环境变量',
//                           confirm: arg('confirm'), send: () => 真正发送() })
//   if (r.proceed) { … }  // 未确认时 r.proceed=false，send 不会被调用
//
// 命令行自测：
//   node 工具\外发闸.mjs --渠道 邮件 --收件人 a＠b.com --内容 "草稿内容" [--卡 T-…] [--发件人 命令] [--confirm "宿主确认原话"]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const MEM = process.env.DSH_SCENE_MEMORY || path.join(ROOT, '引擎数据', '.dsh', '场景记忆')
const SHARED = path.join(MEM, '_共享记忆')
const AUDIT = path.join(SHARED, '外发审计.jsonl')
const DRAFT_DIR = path.join(SHARED, '外发草稿')

function stamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
}
function appendAudit(o) {
  try {
    fs.mkdirSync(SHARED, { recursive: true })
    fs.appendFileSync(AUDIT, JSON.stringify(o) + '\n', 'utf8')
  } catch (e) { console.error("[降级] 工具/外发闸.mjs:35：" + ((e && e.message) || e)) }
}

export function externalGate(opts = {}) {
  const o = {
    channel: String(opts.channel || '未命名渠道'),
    to: String(opts.to || ''),
    content: String(opts.content || ''),
    card: String(opts.card || ''),
    sender: String(opts.sender || ''),
    senderVerified: !!opts.senderVerified,
    senderHow: String(opts.senderHow || ''),
    confirm: typeof opts.confirm === 'string' ? opts.confirm.trim() : '',
    send: typeof opts.send === 'function' ? opts.send : null,
  }
  const at = new Date().toISOString()
  const base = {
    at,
    channel: o.channel,
    to: o.to,
    card: o.card,
    sender: o.sender,
    sender_verified: o.senderVerified,
    sender_how: o.senderHow,
    confirm: null,
  }
  if (!o.confirm) {
    // 草稿模式：显示收件人+内容，落一份草稿文件，不发送
    let draft = ''
    try {
      fs.mkdirSync(DRAFT_DIR, { recursive: true })
      draft = path.join(DRAFT_DIR, '外发草稿-' + stamp() + '-.md')
      fs.writeFileSync(draft,
        '# 外发草稿（未发送）\n\n- 渠道：' + o.channel + '\n- 收件人/目标：' + o.to + '\n- 关联卡：' + (o.card || '—') + '\n- 生成时间：' + at + '\n\n## 内容\n\n' + o.content + '\n', 'utf8')
    } catch (e) { console.error("[降级] 工具/外发闸.mjs:69：" + ((e && e.message) || e)) }
    appendAudit({ ...base, action: 'draft', draft: draft || '', proceeded: false })
    return {
      proceed: false, sent: false, draft, recipient: o.to, content: o.content,
      confirm: null,
      message: '草稿模式：未发送；需宿主明确确认后再加 --confirm "宿主确认原话"',
    }
  }
  const confirmObj = { text: o.confirm, at, by: o.sender || '?' }
  appendAudit({ ...base, action: 'confirmed', draft: '', proceeded: true, confirm: confirmObj })
  let result = null
  let error = ''
  if (o.send) {
    try { result = o.send({ channel: o.channel, to: o.to, content: o.content, card: o.card, confirm: confirmObj }) } catch (e) { error = (e && e.message) || String(e) }
  }
  return {
    proceed: true, sent: !!o.send && !error, result, error, confirm: confirmObj,
    recipient: o.to, content: o.content,
    message: error ? '已过确认闸，但发送回调失败：' + error : (o.send ? '已过确认闸并调用发送回调' : '已过确认闸（未提供发送回调，调用方继续）'),
  }
}

// —— 命令行自测入口 ——
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const argv = process.argv.slice(2)
  const val = (name) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : '' }
  const r = externalGate({
    channel: val('渠道') || '自测',
    to: val('收件人'),
    content: val('内容'),
    card: val('卡'),
    sender: val('发件人'),
    senderVerified: argv.includes('--已验证'),
    confirm: val('confirm') || val('确认'),
  })
  console.log('渠道：' + (val('渠道') || '自测'))
  console.log('收件人/目标：' + (val('收件人') || '（空）'))
  console.log('内容：' + (val('内容') || '（空）'))
  if (!r.proceed) {
    console.log('✍ 草稿已生成：' + (r.draft || '（写草稿失败）'))
    console.log('⛔ 未发送 —— ' + r.message)
    process.exit(0)
  }
  console.log('✓ 已确认：confirm=' + JSON.stringify(r.confirm))
  console.log('（外发闸只放行，不代发；真实渠道脚本拿到 proceed 后再调用发送）')
}

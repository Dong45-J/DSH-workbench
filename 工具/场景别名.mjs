// 场景别名 / 面板解析（唯一实现，看板.mjs、发消息.mjs、体检 都走这里）
// 背景：场景会改名，而看板/通知里写的是显示名；这里统一成「按 id 认人」，
//   显示名、id、面板 id、面板标题都能认。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.DSH_WORKBENCH_ROOT || path.resolve(HERE, '..')
const SCEN = path.join(ROOT, '外壳', 'scenarios')

// 旧名 / 口语名 → 场景 id（改名时往这里加一行，别改各场景自己的 json）
const ALIAS = {
  '剪辑': 'video',
}

export function scenes() {
  const out = []
  let files = []
  try { files = fs.readdirSync(SCEN).filter((f) => f.endsWith('.json') && !f.startsWith('_')) } catch { return out }
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(SCEN, f), 'utf8'))
      if (!j || !j.id) continue
      out.push({
        id: j.id,
        name: j.name || j.id,
        // 2026-12-10：只有 type=harness 的才是「AI 面板」（能接单的）；神经元/预览/素材树是展示面板。
        //   派单/建卡只在「多个 AI 面板」时才逼你说清给谁（命令场景有神经元面板，但不是接单方）。
        panels: (j.panels || []).filter((p) => p && p.id).map((p) => ({
          id: p.id,
          title: p.title || p.sessionTitle || p.id,
          type: p.type || '',
          ai: p.type === 'harness',
          // 2026-12-11：goal 绑定要按面板找到**那条会话**（goals/* 的 agentId 就是 sessionId）
          sessionId: p.sessionId || '',
          sessionTitle: p.sessionTitle || '',
        })),
      })
    } catch (e) { console.error("[降级] 工具/场景别名.mjs:45：" + ((e && e.message) || e)) }
  }
  return out
}

// 显示名 / id / 面板 id / 面板标题 / 旧名 → 场景对象
export function resolveScene(text) {
  const s = String(text || '').trim()
  if (!s) return null
  const list = scenes()
  const id = ALIAS[s] || s
  const hit = list.find((x) => x.id === id)
    || list.find((x) => x.name === s)
    || list.find((x) => x.name === id)
    || list.find((x) => x.panels.some((p) => p.id === s))
    || list.find((x) => x.panels.some((p) => p.title.includes(s)))
    || list.find((x) => x.name.includes(s) || s.includes(x.name))
  return hit || null
}

// 场景 → 「场景记忆」下的目录名（留空：目录名=场景名/id）
const DIR_ALIAS = {}

export function memoryDir(text) {
  const raw = String(text || '').trim()
  if (!raw) return ''
  const MEM = path.join(ROOT, '引擎数据', '.dsh', '场景记忆')
  const exists = (n) => { try { return !!n && fs.existsSync(path.join(MEM, n)) } catch { return false } }
  if (exists(raw)) return raw
  if (exists(DIR_ALIAS[raw])) return DIR_ALIAS[raw]
  let sc = null
  try { sc = resolveScene(raw) } catch { sc = null }
  if (!sc) return ''
  for (const k of [sc.id, sc.name, DIR_ALIAS[sc.id], DIR_ALIAS[sc.name]]) {
    if (exists(k)) return k
  }
  return ''
}

export function resolvePanel(scene, word) {
  if (!scene || !scene.panels.length) return null
  const s = String(word || '').trim()
  if (!s) return null
  // 「全员」= 这个场景的所有 AI 面板都叫（宿主 2026-12-10：外核一直收不到测试）
  if (/^(全员|全部|all|\*)$/i.test(s)) {
    const ai = scene.panels.filter((p) => p.ai)
    return ai.length ? { id: '', title: '全员', all: true, ids: ai.map((p) => p.id) } : null
  }
  return scene.panels.find((p) => p.id === s)
    || scene.panels.find((p) => p.title === s)
    || scene.panels.find((p) => p.title.includes(s))
    || scene.panels.find((p) => s.includes(p.title))
    || null
}

// 场景显示名（写进看板/通知用），认不出来就原样返回
export function sceneName(text) {
  const r = resolveScene(text)
  return r ? r.name : String(text || '')
}

// 附带面板的完整标签：'<场景名> · <面板名>'
export function sceneLabel(text, panelWord) {
  const r = resolveScene(text)
  if (!r) return String(text || '')
  const p = resolvePanel(r, panelWord)
  return p ? r.name + ' · ' + p.title.replace(/^AI[·•]/, '').replace(/智能体$/, '').trim() : r.name
}
// 卡号：T-YYYYMMDD-NNN，按天从 001 开始（2026-12-23 宿主：不想再看一路累计到几百的号）
// 计数存在看板.json 的 daySeq 里（当天最大序号 +1），所以归档、删卡都不会让卡号重复。
// 某天第一次发号时，会把现有卡号 + 归档/审计里的当天卡号扫一遍补出起点，避免和历史卡撞号。
// db.seq 继续递增当全局计数留着（别的地方还在用）。
export function nextCardId(db, ymd, sharedDir) {
  const day = String(ymd || '').replace(/\D/g, '')
  const prefix = 'T-' + day + '-'
  if (!db.daySeq || typeof db.daySeq !== 'object') db.daySeq = {}
  if (db.daySeq[day] === undefined) {
    let max = 0
    const scan = (s) => {
      const re = new RegExp('T-' + day + '-(\\d+)', 'g')
      let m
      while ((m = re.exec(String(s || '')))) { const n = Number(m[1]) || 0; if (n > max) max = n }
    }
    for (const t of (db.tasks || [])) scan(t && t.id)
    if (sharedDir) {
      const files = [path.join(sharedDir, '派单审计.jsonl'), path.join(sharedDir, '派单审计.jsonl.prev')]
      try { for (const f of fs.readdirSync(path.join(sharedDir, '归档'))) files.push(path.join(sharedDir, '归档', f)) } catch (e) { /* 没有归档目录 */ }
      for (const f of files) {
        try { const st = fs.statSync(f); if (st.isFile() && st.size < 8 * 1024 * 1024) scan(fs.readFileSync(f, 'utf8')) } catch (e) { /* 读不到就跳过 */ }
      }
    }
    db.daySeq[day] = max
  }
  const n = (Number(db.daySeq[day]) || 0) + 1
  db.daySeq[day] = n
  // 只留最近 90 天的计数，别让 daySeq 无限长
  try {
    const keep = new Set()
    const base = new Date(Number(day.slice(0, 4)), Number(day.slice(4, 6)) - 1, Number(day.slice(6, 8)))
    for (let i = 0; i < 90; i++) {
      const d = new Date(base.getTime() - i * 86400000)
      keep.add(d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0'))
    }
    for (const k of Object.keys(db.daySeq)) if (!keep.has(k)) delete db.daySeq[k]
  } catch (e) { /* 清理失败不影响发号 */ }
  db.seq = (Number(db.seq) || 0) + 1
  return prefix + String(n).padStart(3, '0')
}

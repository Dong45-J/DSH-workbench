// 场景别名 / 面板解析（唯一实现，看板.mjs、发消息.mjs、体检 都走这里）
// 按 id / 显示名 / 面板 id / 面板标题统一认人。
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
    } catch { /* 坏 json 跳过，体检会报 */ }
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

// 面板：'内核' / '外核' / 面板 id / 面板标题 片段 → {id,title}
// 场景 → 「场景记忆」下的目录名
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

// 附带面板的完整标签：'场景名 · 面板名'
export function sceneLabel(text, panelWord) {
  const r = resolveScene(text)
  if (!r) return String(text || '')
  const p = resolvePanel(r, panelWord)
  return p ? r.name + ' · ' + p.title.replace(/^AI[·•]/, '').replace(/智能体$/, '').trim() : r.name
}
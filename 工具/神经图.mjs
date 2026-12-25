#!/usr/bin/env node
// 神经图数据端（T-20261210-104 · v12 契约）
// 只读真实文件，产出 nodes/links JSON，供壳内（外核）渲染。
// 用法：
//   node 工具\神经图.mjs                  # 打印 JSON 到 stdout
//   node 工具\神经图.mjs --out 路径.json   # 写文件
//   node 工具\神经图.mjs --自检            # 自检（条数/坐标/场景齐全），exit 0|1
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.join(path.dirname(fileURLToPath(import.meta.url)), '..'))
const MEM = path.join(ROOT, '引擎数据/.dsh/场景记忆')
const SHARED = path.join(MEM, '_共享记忆')
const DOCS = path.join(ROOT, '文档')
const argv = process.argv.slice(2)
const has = (k) => argv.includes(k)
const arg = (k, d = '') => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d }

// ---------- 1. 场景（真名取 索引.json，坐标人工分散） ----------
const SCENE_POS = {
  '自我复盘': [-0.23, -0.90, -0.43], // 宿主 2026-12-11：离中枢再远点；角度按最小夹角 61° 展开
  '命令': [0.85, 0.49, 0.28],
  'B站': [-0.75, 0.54, 0.43],
  '论文写作': [0.67, -0.77, 0.07],
  '剪辑': [-0.57, -0.66, 0.53],
  '本地电脑': [0.80, -0.01, -0.63],
  '视频': [-0.57, -0.66, 0.53],
}
let areaList = []
try {
  const idx = JSON.parse(fs.readFileSync(path.join(SHARED, '索引.json'), 'utf8'))
  areaList = (idx.areas || []).map((a) => ({ name: a.name || a.owner, owner: a.owner, panel: a.panel, memory: a.memory || '' }))
} catch (e) { console.error('! 索引.json 读失败：' + e.message) }
if (!areaList.length) areaList = Object.keys(SCENE_POS).map((name) => ({ name })) // 兜底
const SCENES = areaList.map((a) => a.name).filter(Boolean)
// 场景显示名与记忆目录名不一定相同，映射必须读 索引.json 的 memory
const memDir = (sc) => {
  const a = areaList.find((x) => x.name === sc)
  const rel = a && a.memory ? String(a.memory).replace(/^场景记忆[\\/]/, '') : sc
  return path.join(MEM, rel)
}

const nodes = [], links = [], seen = new Map()
function addNode(id, name, kind, scene) {
  if (seen.has(id)) return seen.get(id)
  const n = { id, name: String(name || '').slice(0, 26), kind, scene: scene || '' }
  seen.set(id, n); nodes.push(n); return n
}
const linkSet = new Set()
function addLink(a, b) {
  if (!seen.has(a) || !seen.has(b)) return
  const k = a + '|' + b
  if (linkSet.has(k)) return          // 同一对边只留一条（宿主 2026-12-11：有重复的线）
  linkSet.add(k)
  links.push([a, b])
}

addNode('core', '中枢', '中枢', '')
SCENES.forEach((s) => addNode('scene:' + s, s, '场景', s))

// ---------- 2. 看板卡（全部，含 done/cancel；真实条数） ----------
let tasks = []
try { tasks = (JSON.parse(fs.readFileSync(path.join(SHARED, '看板.json'), 'utf8')).tasks || []) } catch (e) { console.error('! 看板.json 读失败：' + e.message) }
// 旧场景名 → 现名（历史通知/任务里可能用旧名；现无映射）
const SCENE_ALIAS = {}
const sceneOf = (raw) => {
  let s = String(raw || '').split('·')[0].trim()
  if (SCENE_ALIAS[s]) s = SCENE_ALIAS[s]
  if (SCENES.includes(s)) return s
  const hit = SCENES.find((x) => s.startsWith(x) || x.startsWith(s))
  return hit || ''
}
// 2026-12-17 宿主令（F 类入图）：看板任务回图（2026-12-13 摘出令由宿主本人改回）
tasks.forEach((t) => {
  const id = 'task:' + t.id
  const to = sceneOf(t.to)
  addNode(id, (t.title || t.id).replace(/^【|】.*$/g, '').slice(0, 18), '任务', to)
  const from = sceneOf(t.from)
  if (from) addLink('scene:' + from, id)
  if (to) addLink(id, 'scene:' + to)
})

// ---------- 3. 笔记（自我复盘 md，含子目录一层） ----------
const SELF = path.join(MEM, '自我复盘')
const collectMd = (dir, depth = 1) => {
  let out = []
  let list = []
  try { list = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { return out }
  for (const d of list) {
    if (d.name.startsWith('_')) continue
    if (d.isDirectory()) { if (depth > 0) out = out.concat(collectMd(path.join(dir, d.name), depth - 1)) }
    else if (d.name.endsWith('.md')) out.push(path.join(dir, d.name))
  }
  return out
}
const noteFiles = collectMd(SELF, 0)
noteFiles.forEach((f) => {
  const base = path.basename(f)
  let title = base.replace(/\.md$/, '')
  try { const first = fs.readFileSync(f, 'utf8').split('\n').find((l) => l.startsWith('#')); if (first) title = first.replace(/^#+\s*/, '').slice(0, 22) } catch (e) { console.error("[降级] 工具/神经图.mjs:92：" + ((e && e.message) || e)) }
  const id = 'note:' + base
  addNode(id, title, '笔记', '自我复盘')
  addLink('scene:自我复盘', id)
})

// ---------- 4. 文档（统一在第 (d) 段递归全量收集） ----------
let docFiles = []

// ---------- 5. 记忆章节（自我复盘主文件 ## 节） ----------
let memCount = 0
try {
  const mem = fs.readFileSync(path.join(SELF, '场景私有记忆.md'), 'utf8')
  mem.split(/\n(?=## )/).filter((s) => s.trim().startsWith('## ')).forEach((s, i) => {
    const title = s.split('\n')[0].replace(/^#+\s*/, '').replace(/[§〇一二三四五六七八九十、\s]/g, '').slice(0, 16) || ('记忆' + i)
    const id = 'mem:' + i
    addNode(id, title, '记忆', '自我复盘')
    addLink('scene:自我复盘', id)
    memCount++
  })
} catch (e) { console.error('! 自我复盘/场景私有记忆.md 读失败：' + e.message) }

// ---------- 6. 跨场景通知（真实条数，最近优先） ----------
let notices = [], noticeUsed = 0
try {
  // T-20261210-112：通知已分片 ⇒ 读 通知\*.md 全部分片，按时间升序合并（滚动窗只有最近 20 条，不能当全量）
  const nd = path.join(SHARED, '通知')
  // 分片超 10KB 时最旧的进 通知\归档\ —— 图要的是「通知总量」，两边都读
  const files = fs.readdirSync(nd).filter((f) => f.endsWith('.md') && f !== '_索引.md')
  const archDir = path.join(nd, '归档')
  const archFiles = fs.existsSync(archDir) ? fs.readdirSync(archDir).filter((f) => f.endsWith('.md')).map((f) => path.join('归档', f)) : []
  notices = []
  for (const f of [...files, ...archFiles]) {
    for (const l of fs.readFileSync(path.join(nd, f), 'utf8').split('\n')) if (l.trim().startsWith('- [')) notices.push(l)
  }
  notices.sort((a, b) => (a.slice(2, 19) < b.slice(2, 19) ? -1 : a.slice(2, 19) > b.slice(2, 19) ? 1 : 0))
} catch (e) { console.error('! 通知分片读失败：' + e.message) }
const capRaw = arg('--通知上限', 'all')
const NOTICE_CAP = capRaw === 'all' ? Infinity : (Number(capRaw) || 120)
// 2026-12-17 宿主令（F 类入图）：通知回图，默认全量（--通知上限 N 可再设上限）
notices.slice(-(NOTICE_CAP === Infinity ? notices.length : NOTICE_CAP)).forEach((line, i) => {
  const m = line.match(/→\s*([^：]+)：/)
  const to = sceneOf(m ? m[1] : '')
  if (!to) return
  const fromRaw = (line.match(/来自\s*([^\s）)]+)/) || [])[1] || ''
  const from = sceneOf(fromRaw)
  const id = 'ntc:' + i
  addNode(id, '通知→' + to, '通知', to)
  if (from) addLink('scene:' + from, id)
  addLink('scene:' + to, id)
  noticeUsed++
})

// ---------- 6.5 补全：各场景记忆章节 / 技能 / 共享规范 / 文档（含知识库）/ 归档 / 项目记忆 ----------
// 宿主 2026-12-11：「节点看着有点少」⇒ 把散在各场景目录里的真文件也挂上（每类都有上限，可调）
const cap = (k, d) => { const v = Number(arg(k, String(d))); return Number.isFinite(v) && v >= 0 ? v : d }
// 2026-12-16 宿主：节点太少，按实际情况全量收（默认不限；需要时仍可用参数设上限）
const CHAP_CAP = cap('--章节上限', 999999)
const ARCHIVE_CAP = cap('--归档上限', 999999)
const FULL_CAP = cap('--全文上限', 999999)
const PROJ_CAP = cap('--项目上限', 999999)
let chapCount = 0, skillCount = 0, shareCount = 0, archCount = 0, fullCount = 0

// (a) 每个场景「场景私有记忆.md」里的 ## 章节（自我复盘的在第 5 段已按 mem: 加过，跳过免得重复）
SCENES.forEach((sc) => {
  if (sc === '自我复盘') return
  const f = path.join(memDir(sc), '场景私有记忆.md')
  if (!fs.existsSync(f)) return
  let secs = []
  try { secs = fs.readFileSync(f, 'utf8').split(/\n(?=## )/).filter((s) => s.trim().startsWith('## ')) } catch (e) { return }
  secs.slice(-CHAP_CAP).forEach((s, i) => {
    const title = s.split('\n')[0].replace(/^#+\s*/, '').replace(/[§、\s]/g, '').slice(0, 16) || (sc + '·' + i)
    const id = 'mem:' + sc + ':' + i
    addNode(id, title, '记忆', sc)
    addLink('scene:' + sc, id)
    chapCount++
  })
})

// (b) 技能：引擎数据/.dsh/skills/<key>/SKILL.md
const SKILL_SCENE = {
  bilibili: 'B站', command: '命令', 'paper-writing': '论文写作', 'pc-cleanup': '本地电脑',
  'self-review': '自我复盘', video: '剪辑'
}
try {
  const sd = path.join(ROOT, '引擎数据/.dsh/skills')
  for (const d of fs.readdirSync(sd, { withFileTypes: true })) {
    if (!d.isDirectory()) continue
    const f = path.join(sd, d.name, 'SKILL.md')
    if (!fs.existsSync(f)) continue
    const sc = SKILL_SCENE[d.name] || sceneOf(d.name)
    const id = 'skill:' + d.name
    addNode(id, d.name, '技能', sc)
    if (sc) addLink('scene:' + sc, id)
    skillCount++
  }
} catch (e) { console.error('! skills 读失败：' + e.message) }

// (c) 共享规范：_共享记忆/*.md（宪法 / 宿主偏好 / 方法地图 / 职能与地盘 / 引擎配置…；跳备份与下划线临时件），挂在中枢上
try {
  for (const f of fs.readdirSync(SHARED).filter((x) => x.endsWith('.md') && !x.startsWith('_') && !/\.bak/.test(x))) {
    const id = 'share:' + f
    addNode(id, f.replace(/\.md$/, '').slice(0, 20), '规范', '')
    addLink('core', id)
    shareCount++
  }
} catch (e) { console.error('! 共享规范读失败：' + e.message) }

// (d) 文档：文档/**/*.md 全量递归（含知识库/模板/知识等所有子目录），跳 _ 开头索引和备份
const walkKb = (dir, depth) => {
  let out = []
  let list = []
  try { list = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { return out }
  for (const d of list) {
    if (d.name.startsWith('_') || /\.bak/.test(d.name)) continue
    if (d.isDirectory()) { if (depth > 0) out = out.concat(walkKb(path.join(dir, d.name), depth - 1)) }
    else if (d.name.endsWith('.md')) out.push(path.join(dir, d.name))
  }
  return out
}
docFiles = walkKb(DOCS, 20)
docFiles.forEach((f) => {
  const rel = path.relative(DOCS, f).replace(/\\/g, '/')
  const id = 'doc:' + rel
  const base = path.basename(f).replace(/\.md$/, '')
  const label = (rel.includes('/') ? base.replace(/^\d+-/, '') : base.replace(/^方案-/, '')).slice(0, 22)
  addNode(id, label, '文档', '自我复盘')
  addLink('scene:自我复盘', id)
})

// (e) 归档 / 项目记忆：各场景目录下的散文件，按上限取最新的
SCENES.forEach((sc) => {
  const base = memDir(sc)
  const take = (sub, kind, limit) => {
    if (!(limit > 0)) return
    let list = []
    try { list = fs.readdirSync(path.join(base, sub)).filter((f) => f.endsWith('.md')).sort() } catch (e) { return }
    list.slice(-limit).forEach((f) => {
      const id = 'file:' + sc + ':' + sub + ':' + f
      addNode(id, f.replace(/\.md$/, '').slice(-16), kind, sc)
      addLink('scene:' + sc, id)
      archCount++
    })
  }
  take('归档', '归档', ARCHIVE_CAP)
  take('项目记忆', '笔记', PROJ_CAP)
  // 其余真实子目录（剪辑/提示词、自我复盘/学习笔记等）：一并收为「笔记」
  let subs = []
  try { subs = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort() } catch (e) { subs = [] }
  for (const dn of subs) {
    if (dn.startsWith('_') || dn === '归档' || dn === '项目记忆') continue
    for (const f of collectMd(path.join(base, dn), 2)) {
      const rel = path.relative(path.join(base, dn), f).replace(/\\/g, '/')
      const id = 'file:' + sc + ':' + dn + ':' + rel
      addNode(id, path.basename(f).replace(/\.md$/, '').slice(0, 22), '笔记', sc)
      addLink('scene:' + sc, id)
    }
  }
  // 项目记忆里的「<主题>-全文/」子目录：一篇视频就是一整篇真笔记（B站 90 篇），递归一层收，跳过 00-索引
  if (FULL_CAP > 0) {
    let dirs = []
    try {
      dirs = fs.readdirSync(path.join(base, '项目记忆'), { withFileTypes: true })
        .filter((d) => d.isDirectory()).map((d) => d.name).sort()
    } catch (e) { dirs = [] }
    const picked = []
    for (const dn of dirs) {
      let inner = []
      try {
        inner = fs.readdirSync(path.join(base, '项目记忆', dn))
          .filter((f) => f.endsWith('.md') && !/^00[-_]/.test(f)).sort()
      } catch (e) { continue }
      for (const f of inner) picked.push([dn, f])
    }
    picked.slice(-FULL_CAP).forEach(([dn, f]) => {
      const id = 'full:' + sc + ':' + dn + ':' + f
      const label = f.replace(/\.md$/, '')
        .replace(/-?BV[0-9A-Za-z]+-?/g, '·')
        .replace(/^L\d+-\d+-/, '')
        .slice(0, 20)
      addNode(id, label, '全文', sc)
      addLink('scene:' + sc, id)
      fullCount++
    })
  }
})
// (f) 场景顶层元文件（2026-12-17 宿主：A 类入图）：各场景 身份卡 / 场景画像 / _文件索引 等顶层 .md
//     自我复盘顶层已在第 3 段按 note: 入图，只补它的 _文件索引.md，避免重复
const SHELL_SCENE = '命令'
let topFileCount = 0, toolCount = 0, shellCount = 0, shareSubCount = 0
SCENES.forEach((sc) => {
  const base = memDir(sc)
  let files = []
  try { files = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name) } catch (e) { files = [] }
  for (const f of files) {
    if (!f.endsWith('.md') || /\.bak/.test(f) || /\.tmp/.test(f)) continue
    if (f.endsWith('场景私有记忆.md')) continue        // 主文件章节已入图（自我复盘主文件已在第 3 段）
    if (f.startsWith('_') && f !== '_文件索引.md') continue
    if (sc === '自我复盘' && f !== '_文件索引.md') continue  // 自我复盘顶层其余件已按 note: 入图
    const id = 'file:' + sc + ':顶层:' + f
    addNode(id, f.replace(/\.md$/, '').slice(0, 24), '笔记', sc)
    addLink('scene:' + sc, id)
    topFileCount++
  }
})

// (g) 工具脚本（B 类，2026-12-17 宿主令）：工具\ 顶层活跃文件（跳 .bak），挂「命令」
try {
  const td = path.join(ROOT, '工具')
  const list = fs.readdirSync(td, { withFileTypes: true })
    .filter((d) => d.isFile() && !/\.bak/.test(d.name))
    .map((d) => d.name)
    .sort()
  for (const f of list) {
    const id = 'script:工具:' + f
    addNode(id, f.slice(0, 24), '脚本', '命令')
    addLink('scene:命令', id)
    toolCount++
  }
} catch (e) { console.error('! 工具脚本读失败：' + e.message) }

// (h) 外壳脚本 / 场景配置（C 类）：外壳\scripts 与 外壳\scenarios，挂「命令」
for (const [sub, kind] of [['scripts', '脚本'], ['scenarios', '配置']]) {
  try {
    const dir = path.join(ROOT, '外壳', sub)
    const list = fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && /\.(mjs|js|ps1|json|md)$/.test(d.name) && !/\.bak/.test(d.name))
      .map((d) => d.name)
      .sort()
    for (const f of list) {
      const id = 'shell:' + sub + ':' + f
      addNode(id, f.slice(0, 24), kind, SHELL_SCENE)
      addLink('scene:' + SHELL_SCENE, id)
      shellCount++
    }
  } catch (e) { console.error('! 外壳' + sub + '读失败：' + e.message) }
}

// (i) 共享记忆子目录（D 类，2026-12-17 宿主令）：areas 与 事件的 .md（挂中枢；事件 jsonl 不入）
for (const sub of ['areas', '事件']) {
  try {
    for (const f of collectMd(path.join(SHARED, sub), 2)) {
      const rel = path.relative(SHARED, f).replace(/\\/g, '/')
      const id = 'share:' + rel
      addNode(id, path.basename(f).replace(/\.md$/, '').slice(0, 22), '规范', '')
      addLink('core', id)
      shareCount++
      shareSubCount++
    }
  } catch (e) { console.error('! 共享子目录' + sub + '读失败：' + e.message) }
}
// ---------- 7. 布局：场景手工坐标 + 子节点按归属高斯散布 ----------
let seed = 20261210
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
const gauss = () => { const u = 1 - rnd(), v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(6.283185307 * v) }
const perScene = new Map()
nodes.forEach((n) => { if (n.kind !== '场景' && n.kind !== '中枢' && n.scene) perScene.set(n.scene, (perScene.get(n.scene) || 0) + 1) })

// 高斯会出 5σ 长尾（实测有子节点飞到自己场景 1.24 外）⇒ 截到 ±2σ，保证「相关的都靠在自己场景旁边」
const g2 = () => Math.max(-2, Math.min(2, gauss()))
const SPREAD_BASE = Number(arg('--簇底', '0.045')) || 0.045
const SPREAD_K = Number(arg('--簇k', '0.090')) || 0.090
const PULL = Number(arg('--拉出', '0.90')) || 0.90 // 场景整体收拢系数（2026-12-17：宿主「外围限制去掉、小节点相对场景神经元成簇」⇒ 场景心 + 3D 高斯簇，不夹球）
// 共享规范（挂在中枢上）原来按「无归属」落在中枢 0.03~0.09 处 —— 比中枢球还小，
// 连线整个被中枢的球和光晕盖住（宿主 2026-12-11：中枢旁边的小节点没有连线）。
// 现在把它们摆在中枢外一圈（半径 0.135，宿主 19:05「再近点」），10 根线从球心扇形射出去，看得见。
const shareRing = nodes.filter((n) => n.kind === '规范')
const sharePos = new Map()
shareRing.forEach((n, i) => {
  const a = (i / Math.max(1, shareRing.length)) * Math.PI * 2 + 0.35
  const rr = 0.135 + ((i * 37) % 5) * 0.008
  sharePos.set(n.id, [rr * Math.cos(a), rr * 0.62 * Math.sin(a), rr * 0.55 * Math.sin(a * 1.7)])
})
nodes.forEach((n) => {
  if (n.kind === '中枢') { n.x = 0; n.y = 0; n.z = 0; return }
  if (n.kind === '规范') { const q = sharePos.get(n.id); if (q) { n.x = q[0]; n.y = q[1]; n.z = q[2]; return } }
  if (n.kind === '场景') { const p = SCENE_POS[n.name] || ringPos(SCENES.indexOf(n.name), SCENES.length); n.x = p[0] * PULL; n.y = p[1] * PULL; n.z = p[2] * PULL; return }
  const base = SCENE_POS[n.scene] || [0, 0, 0]
  const cnt = perScene.get(n.scene) || 1
  // 宿主 2026-12-17：「外围限制去掉，小节点跟各场景的神经元相对成簇」
  // ⇒ 不夹球、不夹立方体：以小节点的场景神经元（base·PULL）为中心撒 3D 高斯，成簇自然外溢。
  // 簇半径随本场景节点数 sqrt 增长（σ = 0.06 + 0.18·√(cnt/450)）；渲染端自动按最远点缩放相机兜住视野。
  const sig = SPREAD_BASE + SPREAD_K * Math.sqrt(cnt / 450)
  const s = String(n.id.split(':')[1] || '0')
  let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) % 1000
  const branch = (h % 5) - 2
  n.x = base[0] * PULL + g2() * sig + branch * 0.012
  n.y = base[1] * PULL + g2() * sig * 0.9 - branch * 0.008
  n.z = base[2] * PULL + g2() * sig
})
function ringPos(i, n) {
  if (n <= 0) return [0, 0, 0]
  const a = (i / n) * Math.PI * 2
  return [0.88 * Math.cos(a), 0.42 * Math.sin(a), 0.34 * Math.sin(a * 2)]
}

// ---------- 7.5 思考中（busy）：会话文件 12 秒内被写过 ----------
// 引擎每产生一个事件就往 引擎数据\.dsh\sessions\<项目>\<sessionId>\session.v4.jsonl.zstd 追加，
// 生成中/跑工具时它一直在动 ⇒ 拿 mtime 当「这个智能体正在思考」的活信号（比看板 lastEventAt 灵）。
const BUSY_MS = Number(arg('--思考窗', '12000')) || 12000
// 刚干过：12 秒～3 分钟内写过 —— 长工具（下载/转码）期间引擎不写事件，靠这一档保住「它还在干」
const RECENT_MS = Number(arg('--刚干窗', '180000')) || 180000
const SESS_DIR = path.join(ROOT, '引擎数据/.dsh/sessions')
// 引擎把每个 turn 的开关投影到这里：turnBoundary.openTurnStartSeq 非空 = 这个 turn 还没结束。
// 比日志 mtime 准得多（模型生成/等工具时日志不写，但 turn 是开的；turn 结束后投影还会再写一次）。
const PROJ_DIR = path.join(ROOT, '引擎数据/.dsh/storages/session_projcache/sessions')
const PROJ_STALE_MS = Number(arg('--投影过期', '300000')) || 300000
const SCEN_DIR = path.join(ROOT, '外壳/scenarios')
function scanScenarios() {
  const out = []
  let files = []
  try { files = fs.readdirSync(SCEN_DIR).filter((f) => f.endsWith('.json')) } catch (e) { return out }
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(SCEN_DIR, f), 'utf8'))
      const ids = (j.panels || []).map((p) => p && (p.sessionId || p.session)).filter(Boolean)
      out.push({ file: f.replace(/\.json$/, ''), name: String(j.name || ''), ids: ids.map(String) })
    } catch (e) { console.error("[降级] 工具/神经图.mjs:330：" + ((e && e.message) || e)) }
  }
  return out
}
const SCENARIO_META = scanScenarios()
function idsOfScene(scene) {
  const hit = SCENARIO_META.filter((m) => m.name === scene || m.file === scene)
  const area = areaList.find((a) => a.name === scene)
  if (area && area.owner) hit.push(...SCENARIO_META.filter((m) => m.file === area.owner || m.name === area.owner))
  return [...new Set(hit.flatMap((m) => m.ids))]
}
function sessionFile(id) {
  let dirs = []
  try { dirs = fs.readdirSync(SESS_DIR) } catch (e) { return '' }
  for (const d of dirs) {
    const p = path.join(SESS_DIR, d, id, 'session.v4.jsonl.zstd')
    try { fs.statSync(p); return p } catch (e) { console.error("[降级] 工具/神经图.mjs:346：" + ((e && e.message) || e)) }
  }
  return ''
}
function projTurn(id) {
  const f = path.join(PROJ_DIR, (id.indexOf('session-') === 0 ? id : 'session-' + id) + '.json')
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'))
    const rows = (j.record && j.record.rows) || {}
    const tb = rows.turnBoundary && rows.turnBoundary.val
    if (!tb) return null
    return { open: tb.openTurnStartSeq != null, ms: fs.statSync(f).mtimeMs }
  } catch (e) { return null }
}
function scanBusy() {
  const now = Date.now()
  const busy = {}
  for (const scene of SCENES) {
    let best = 0, bestId = ''
    let turnOpen = false, turnMs = 0, turnId = '', sawTurn = false
    for (const id of idsOfScene(scene)) {
      const f = sessionFile(id)
      if (f) {
        try {
          const ms = fs.statSync(f).mtimeMs
          if (ms > best) { best = ms; bestId = id }
        } catch (e) { console.error("[降级] 工具/神经图.mjs:372：" + ((e && e.message) || e)) }
      }
      const t = projTurn(id)
      if (t) {
        sawTurn = true
        // 投影太久没动 ⇒ 那个 open turn 是死的（引擎崩过/进程被杀），别一直挂着「思考中」
        if (t.open && now - t.ms <= PROJ_STALE_MS && t.ms >= turnMs) { turnOpen = true; turnMs = t.ms; turnId = id }
      }
    }
    const on = sawTurn ? turnOpen : (!!best && now - best <= BUSY_MS)
    const ageMs = turnOpen ? turnMs : best
    busy[scene] = {
      on: on,
      recent: !!best && now - best <= RECENT_MS,
      age: ageMs ? Math.round((now - ageMs) / 1000) : -1,
      id: turnOpen ? turnId : bestId,
      why: sawTurn ? (turnOpen ? 'turn' : 'idle') : 'mtime',
    }
  }
  return busy
}
const BUSY = scanBusy()

// ---------- 8. 场景热度（最近 1 小时内有卡变动/通知 → hot） ----------
const oneHourAgo = Date.now() - 3600 * 1000
const lastByScene = new Map()
const touch = (scene, when) => {
  if (!scene) return
  const ms = when ? Date.parse(String(when).replace(' ', 'T') + (String(when).length <= 16 ? ':00+08:00' : '')) : NaN
  if (!Number.isFinite(ms)) return
  if (!lastByScene.has(scene) || ms > lastByScene.get(scene)) lastByScene.set(scene, ms)
}
tasks.forEach((t) => { const s = sceneOf(t.to) || sceneOf(t.from); const w = t.updated || t.created; touch(s, w) })
notices.slice(-NOTICE_CAP).forEach((l) => { const m = l.match(/→\s*([^：]+)：/); touch(sceneOf(m ? m[1] : ''), (l.match(/^- \[([^\]]+)\]/) || [])[1]) })
const scenesOut = SCENES.map((s) => {
  const p = SCENE_POS[s] || ringPos(SCENES.indexOf(s), SCENES.length)
  const last = lastByScene.get(s) || 0
  const b = BUSY[s] || { on: false, age: -1 };
  return { id: 'scene:' + s, name: s, x: p[0], y: p[1], z: p[2], lastEventAt: last ? new Date(last).toISOString() : '', hot: last >= oneHourAgo, busy: !!b.on, busyRecent: !!b.recent, busyAge: b.age }
})

const busyScenes = SCENES.filter((x) => (BUSY[x] || {}).on)

const counts = { scenes: SCENES.length, busy: busyScenes.length, tasks: tasks.length, notes: noteFiles.length, docs: docFiles.length, mem: memCount, notices: noticeUsed, noticesTotal: notices.length, chapters: chapCount, skills: skillCount, share: shareCount, archive: archCount, full: fullCount, topFiles: topFileCount, tools: toolCount, shell: shellCount, sharedSub: shareSubCount }
const data = { version: 1, updatedAt: new Date().toISOString(), counts, scenes: scenesOut, nodes, links }
const json = JSON.stringify(data, null, has('--紧凑') ? 0 : 2)

// ---------- 9. 自检 ----------
const problems = []
if (!SCENES.length) problems.push('场景 0 个')
if (counts.tasks !== tasks.length) problems.push('任务条数不一致')
// 通知不入图后 counts.notices 恒 0，不再做解析失败报警
// 2026-12-17：外围不再夹球/夹立方体（小节点按场景心成簇自然外溢）⇒ 自检只查数值有效，不再查 [-1,1] 边界
const badPos = nodes.filter((n) => [n.x, n.y, n.z].some((v) => typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 3))
if (badPos.length) problems.push('坐标异常 ' + badPos.length + ' 个（如 ' + badPos[0].id + '）')
const dangling = links.filter(([a, b]) => !seen.has(a) || !seen.has(b))
if (dangling.length) problems.push('悬空边 ' + dangling.length)
if (has('--自检')) {
  const line = '神经图：nodes ' + nodes.length + ' · links ' + links.length + ' · ' +
    Object.keys(counts).map((k) => k + ' ' + counts[k]).join(' · ')
  if (problems.length) { console.error('✗ ' + line + '\n  ' + problems.join('\n  ')); process.exit(1) }
  console.log('✓ ' + line + '\n  场景：' + SCENES.join(' / ') + '\n  思考中：' + (busyScenes.join(' / ') || '（无）') + '\n  hot：' + scenesOut.filter((s) => s.hot).map((s) => s.name).join(' / ') || '（无）')
  process.exit(0)
}
const out = arg('--out')
if (out && !has('--watch')) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(path.resolve(out), json, 'utf8'); console.log('✓ 写入 ' + out + '（' + Buffer.byteLength(json) + ' B）') }
else if (!has('--watch')) console.log(json)
if (problems.length) { console.error('! ' + problems.join('；')); process.exit(1) }
// ---------- 10. 常驻模式（--watch 秒）：每 N 秒输出一行 JSON，供渲染端 spawn 一次持续读取 ----------
if (has('--watch')) {
  const gap = Math.max(1, Number(arg('--watch', '3')) || 3) * 1000
  // 首行立即输出，之后按间隔重跑自身（不带 --watch），保证计数随文件实时变化
  console.log(JSON.stringify({ t: new Date().toISOString(), mode: 'watch-start', gap }))
  const { spawn } = await import('node:child_process')
  const run = () => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--紧凑'], { stdio: ['ignore', 'pipe', 'inherit'] })
    let buf = ''
    child.stdout.on('data', (d) => { buf += d })
    child.on('close', () => { if (buf.trim()) console.log(buf.trim()) })
  }
  run()
  setInterval(run, gap)
}

#!/usr/bin/env node
/**
 * 播种.mjs —— 把复刻包里的白名单素材种成一台 Mac 上的工作台目录。
 *
 * 用法：
 *   node 播种.mjs                     # 默认种到 ~/dsh-workbench
 *   node 播种.mjs --到 /Users/你/wb    # 种到指定目录
 *   node 播种.mjs --看                 # 只打印计划，不写盘
 *
 * 做的事：
 *   1. 建目录：工具/ 文档/ 工作区/ 自我复盘/学习笔记/ 引擎数据/.dsh/{skills,场景记忆,叫醒队列}
 *   2. 拷白名单：工具 10 个、7 份 SKILL、共享记忆 4 篇、通用文档 6 篇
 *   3. 改路径：.md/.json 里的 Windows 反斜杠路径 → Mac 正斜杠
 *   4. 建空壳：看板.json（空）、叫醒映射.json、2 个场景模板、scenarios 最小配置
 *   5. 不覆盖：已存在的文件一律跳过（可重复跑）
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ASSETS = path.join(HERE, 'assets')
const args = process.argv.slice(2)
const flagVal = (k) => { const i = args.indexOf(k); return i >= 0 ? (args[i + 1] || '') : '' }
const BASE = path.resolve(flagVal('--到') || path.join(os.homedir(), 'dsh-workbench'))
const DRY = args.includes('--看')

const log = (...a) => console.log(...a)
log('📦 播种到：' + BASE + (DRY ? '（只看不写）' : ''))

// ---------- 路径改写：.md/.json 里的 Windows 反斜杠 ----------
const DIRS = ['引擎数据', '工具', '文档', '工作区', '自我复盘', '外壳', '场景记忆', '学习笔记', '共享记忆',
  'skills', 'scenarios', '叫醒队列', '项目记忆', '知识库', '论文写作', 'B站', '剪辑', '本地电脑', '命令',
  '_共享记忆', '_叫醒队列', '工作台']
const REWRITE = [
  // 先整段换掉「原机器的工作台根目录」，剩下的裸盘符再换成家目录写法
  // （正则不写死项目名：任何 <盘符>:\<某层>\…\12-源码照搬 都认）
  { from: /[A-Za-z]:\\[^\s"'|）)]*?\\12-源码照搬/g, to: '{工作台}' },
  { from: /[A-Za-z]:\\[^\\/]+/g, to: '~' },
  ...DIRS.map((d) => ({ from: new RegExp(d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\\\', 'g'), to: d + '/' })),
]
function fixPaths(text) {
  let out = text
  for (const r of REWRITE) out = out.replace(r.from, r.to)
  return out
}

// ---------- 拷贝（跳过已存在） ----------
let copied = 0, skipped = 0, missing = 0
function copyText(src, dst) {
  if (DRY) { log('  + ' + dst); copied++; return }
  if (fs.existsSync(dst)) { skipped++; return }
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  const ext = path.extname(dst).toLowerCase()
  let body = fs.readFileSync(src, 'utf8')
  if (ext === '.md' || ext === '.json') body = fixPaths(body)
  fs.writeFileSync(dst, body, 'utf8')
  copied++
}
function copyDir(srcDir, dstDir, filter) {
  if (!fs.existsSync(srcDir)) return
  for (const name of fs.readdirSync(srcDir)) {
    const s = path.join(srcDir, name)
    // 目录先判：filter 只管文件。否则 skills/bilibili 这种目录名不以 .md 结尾会被整枝跳过
    if (fs.statSync(s).isDirectory()) { copyDir(s, path.join(dstDir, name), filter); continue }
    if (filter && !filter(s, name)) continue
    copyText(s, path.join(dstDir, name))
  }
}
function writeNew(dst, body) {
  if (DRY) { log('  + ' + dst); copied++; return }
  if (fs.existsSync(dst)) { skipped++; return }
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  fs.writeFileSync(dst, body, 'utf8')
  copied++
}

// ---------- 1) 目录骨架 ----------
const dirs = ['工具', '文档', '工作区', '自我复盘/学习笔记', '外壳/scenarios',
  '引擎数据/.dsh/skills', '引擎数据/.dsh/场景记忆/_共享记忆/_叫醒队列',
  '引擎数据/.dsh/场景记忆/命令', '引擎数据/.dsh/场景记忆/自我复盘']
if (!DRY) for (const d of dirs) fs.mkdirSync(path.join(BASE, d), { recursive: true })

// ---------- 2) 白名单素材 ----------
log('· 工具脚本')
copyDir(path.join(ASSETS, '工具'), path.join(BASE, '工具'), (s, n) => n.endsWith('.mjs'))
log('· SKILL')
copyDir(path.join(ASSETS, 'skills'), path.join(BASE, '引擎数据/.dsh/skills'), (s, n) => n.endsWith('.md'))
log('· 共享记忆')
copyDir(path.join(ASSETS, '共享记忆'), path.join(BASE, '引擎数据/.dsh/场景记忆/_共享记忆'), (s, n) => n.endsWith('.md'))
log('· 通用文档')
copyDir(path.join(ASSETS, '文档'), path.join(BASE, '文档'), (s, n) => n.endsWith('.md'))

// ---------- 3) 空壳与模板 ----------
const MEM = path.join(BASE, '引擎数据/.dsh/场景记忆')
const SCEN = path.join(BASE, '外壳/scenarios')
log('· 空看板/映射/场景模板')
writeNew(path.join(MEM, '_共享记忆/看板.json'), JSON.stringify({ version: 2, seq: 0, tasks: [] }, null, 1))

writeNew(path.join(MEM, '_共享记忆/叫醒映射.json'), JSON.stringify({
  _说明: '场景名 → 网页版会话 sessionId。叫醒守护按这张表把话说给对的人。下面两个是示例，请改成你自己的会话。',
  命令: '',
  自我复盘: '',
}, null, 2))

// 共享索引：朋友以后加了东西，往这张表加一行
writeNew(path.join(MEM, '_共享记忆/索引.md'), `# 共享记忆 · 索引

> 放「多个场景都要用」的东西。只有会影响别人的内容才放共享层，其余放各场景自己的记忆。

| 主题 | 在哪 | 谁维护 |
|---|---|---|
| **工作台宪法**（最高规则：宿主主权、修改权分层、派单回执、隐私、归档只加不改） | \`00-宪法.md\` | 命令 |
| **宿主偏好**（怎么跟他配合：证据优先、先学再干、短指令复述、禁忌） | \`00-宿主偏好.md\` | 自我复盘 |
| **方法地图**（先查「学过没」→ 定位到 自我复盘/学习笔记/） | \`00-方法地图.md\` | 自我复盘 |
| 任务看板（派单/回执，只留没做完的） | \`看板.json\`（用 工具/看板.mjs 读写，别手改） | 派单方写 |
| 场景身份索引（场景 id ↔ 面板 ↔ 会话 ↔ 定位卡） | \`{工作台}/外壳/scenarios/_场景身份索引.md\` | 命令 |
| 引擎配置与路径（数据目录、常用命令） | \`引擎配置与路径.md\` | 命令 |
`)

// 场景骨架：两个起步场景（命令 / 自我复盘）
const SCN = ['command', 'self-review']
const SCN_NAME = { command: '命令', 'self-review': '自我复盘' }
const SCN_PANEL = { command: ['cmd-chat', 'AI·命令'], 'self-review': ['sr-ai', 'AI·自我复盘'] }

for (const id of SCN) {
  const name = SCN_NAME[id]
  const [panelId, panelTitle] = SCN_PANEL[id]
  writeNew(path.join(SCEN, id + '.json'), JSON.stringify({
    id, name, panels: [{ id: panelId, type: 'harness', title: panelTitle, sessionId: '' }],
  }, null, 2))

  // 定位卡（stamp 用它的指纹；也是这个场景的「一句话职责」）
  writeNew(path.join(SCEN, id + '-context.md'), `# ${name} · 定位卡

> 一句话：${name === '命令' ? '派活、验收、调度看板' : '学方法、写笔记、复盘'}
> 边界：只干上面这件事；越界的活回「本场景干不了」。

## 我管什么

- ${name === '命令' ? '接宿主的活 → 拆成卡 → 派给对的人 → 验收' : '把方法学成笔记，写进 自我复盘/学习笔记/'}

## 我不管什么

- ${name === '命令' ? '具体动手（那是各场景的活）' : '派单与验收（那是命令的活）'}
`)

  // 私有记忆：stub 里带「核心职责」和 §〇 四小节，check 才不报缺
  writeNew(path.join(MEM, name, '场景私有记忆.md'), `# ${name} · 场景私有记忆

> 身份与形态见 \`身份卡.md\` / \`场景画像.md\`（工具生成，⛔ 手改）
> 规矩：这份记忆只有本场景能改写；别的场景发现错误只能提醒。

## 核心职责

- ${name === '命令' ? '接活、拆卡、派单、验收' : '学方法、写笔记、复盘'}
- ${name === '命令' ? '看板只留没做完的；验收必须看自测' : '结论写进 场景私有记忆；方法进 学习笔记/'}
- ${name === '命令' ? '越界的活退回，不自己上手' : '方法要登记到 00-方法地图.md，别人才能查到'}

## §〇 当前交接（≤4 KB，新会话先读这一节）

### 1) 上次交接
- （刚建好，还没有交接）

### 2) 当前项目
| 项目 | 记忆文件 | 状态 | 下一步 |
|---|---|---|---|
| （暂无） | — | — | — |

### 3) 私有记忆变更
- 建场景骨架

### 4) 下一步 / 卡点
- 在网页版建一个标题叫「${name}」的会话，填进 叫醒映射.json

### 5) 全貌

- 项目记忆 0 个 · 归档 0 份 · 索引 \`_文件索引.md\`
- 身份卡 / 场景画像 已由 工具/场景记忆.mjs init 生成

## §一 我管什么 / 不管什么

- 管：
- 不管：

## §二 干活入口

- 项目记忆：\`项目记忆/\`（当前项目索引表放上面 §〇 第 2 小节）
- 归档：\`归档/\`
- 索引：\`_文件索引.md\`

## §五 决策与坑（只追加）
`)
}

// 身份索引（stamp 靠它认面板与会话；换会话后第 5 列要跟着换）
writeNew(path.join(SCEN, '_场景身份索引.md'), `# 场景身份索引

> 场景 id ↔ 面板 id ↔ 会话 id ↔ 定位卡。改完场景 json 记得同步这张表。

| 场景 id | 面板 id | 面板标题 | 会话名（pinTarget 首项） | 会话 id | 定位卡 | 主技能 |
|---|---|---|---|---|---|---|
${SCN.map((id) => '| `' + id + '` | `' + SCN_PANEL[id][0] + '` | ' + SCN_PANEL[id][1] + ' | ' + SCN_NAME[id] + ' |  | `scenarios\\' + id + '-context.md` | ' + id + ' |').join('\n')}

> 换会话之后：① 场景 json 的 sessionId 换新的；② 这张表第 5 列跟着换；③ 跑 \`node 工具/场景记忆.mjs stamp --场景 <名字>\`，否则 check 会报「会话未绑定」。
`)

// 宿主偏好/方法地图：不搬原文件（带宿主私人习惯），给空白模板
writeNew(path.join(MEM, '_共享记忆/00-宿主偏好.md'), '# 00-宿主偏好\n\n> 模板：把你自己的偏好写在这里（说话方式、交付标准、不能接受什么）。\n> 每写一条就编号，场景每次接活前读一遍。\n\n## 一、说话方式\n\n- \n')
writeNew(path.join(MEM, '_共享记忆/00-方法地图.md'), '# 00-方法地图\n\n> 模板：这里是你的知识地图。每学一篇笔记，在下面加一行「主题 → 文件路径」。\n> 场景找方法时先看这张表，再按路径去读原文。\n\n## A. 主题索引\n\n| 主题 | 文件 |\n|---|---|\n')

// 用工具自己生成 身份卡 / 场景画像 / 项目记忆 / 归档 / _文件索引（别手写，指纹对不上 check 会红）
if (!DRY) {
  for (const name of ['命令', '自我复盘']) {
    const r = spawnSync(process.execPath, [path.join(BASE, '工具/场景记忆.mjs'), 'init', '--场景', name], { cwd: BASE, encoding: 'utf8' })
    const out = ((r.stdout || '') + (r.stderr || '')).trim().split(/\r?\n/).filter(Boolean).pop() || ''
    if (r.status === 0) log('· ' + name + '：' + out)
    else { log('! ' + name + ' 初始化失败：' + out); missing++ }
  }
}

// ---------- 4) 结果 ----------
log('')
log('✅ 种完：新写 ' + copied + ' 个，跳过已存在 ' + skipped + ' 个，缺素材 ' + missing + ' 个')
log('')
log('下一步（按 README-第一周 走）：')
log('  1) cd ' + BASE)
log('  2) DSH_HOME=' + path.join(BASE, '引擎数据/.dsh') + ' dsh web')
log('  3) 打开 http://127.0.0.1:3083/ ，把「命令」「自我复盘」两个会话建出来')
log('  4) node 叫醒守护.mjs --会话列表   # 看会话 id，填进 叫醒映射.json')
log('  5) node 叫醒守护.mjs              # 常驻：自动启动网页版 + 叫醒')
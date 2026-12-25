#!/usr/bin/env node
// 壳体检 —— 工作台的"绿/黄/红"体检（只读，不修东西）
// 用法：node 工具\壳体检.mjs [--json]
// 退出码：0 = 无红；1 = 有红
// 检查项（对齐 文档\方案-壳场景搭建-v1.md §四.1）：
//   ① 场景 json 必填字段 / 面板 type 是否有渲染器 / 面板 id 全局唯一
//   ② preload 暴露的 ipc 通道是否都在 main.js 注册（死链）
//   ③ renderers.js / main.js 体积红线
//   ④ *.bak 数量、server.log 大小
//   ⑤ harness 面板 sessionId 是否还是 __待填__；绝对 root 目录是否存在
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SHELL = path.join(ROOT, '外壳');
const SCEN = path.join(SHELL, 'scenarios');
const AS_JSON = process.argv.includes('--json');

const rows = [];   // {lv:'ok'|'warn'|'bad', text}
const add = (lv, text) => rows.push({ lv, text });
const rd = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
const mb = (n) => (n / 1024 / 1024).toFixed(2) + ' MB';

// ---------- ① 场景 json ----------
// 2026-12-11（T-20261211-196）：渲染层回到单一真源 renderers.js（tail 已并入并停用——两文件同名注册会互相静默覆盖）
const RENDERER_FILES = ['renderer/renderers.js'];
const renderersSrc = RENDERER_FILES.map((rel) => rd(path.join(SHELL, rel))).join('\n');
const REN = new Set();
for (const m of renderersSrc.matchAll(/renderers(?:\.([A-Za-z0-9_$-]+)|\[\s*'([^']+)'\s*\])\s*=/g)) REN.add(m[1] || m[2]);
add(REN.size ? 'ok' : 'bad', `渲染器注册表：${REN.size} 个（${[...REN].slice(0, 6).join(', ')}…）`);

const sceneFiles = fs.existsSync(SCEN) ? fs.readdirSync(SCEN).filter((f) => f.endsWith('.json')) : [];
const seenPanel = new Map();
let sceneCount = 0;
for (const f of sceneFiles) {
  const p = path.join(SCEN, f);
  let j = null;
  try { j = JSON.parse(rd(p)); } catch (e) { add('bad', `${f}：JSON 解析失败（${e.message}）`); continue; }
  if (!j.id || !j.name || !Array.isArray(j.panels)) { add('bad', `${f}：缺 id/name/panels`); continue; }
  sceneCount += 1;
  for (const pn of j.panels) {
    const tag = `${j.id}/${pn.id || '(无id)'}`;
    if (!pn.id || !pn.title) add('bad', `${tag}：面板缺 id 或 title`);
    if (!pn.type) { add('bad', `${tag}：面板缺 type`); continue; }
    if (!REN.has(pn.type)) add('bad', `${tag}：type「${pn.type}」没有渲染器`);
    if (pn.id) {
      if (seenPanel.has(pn.id)) add('bad', `面板 id 重复：${pn.id}（${seenPanel.get(pn.id)} 与 ${j.id}）`);
      else seenPanel.set(pn.id, j.id);
    }
    if (pn.type === 'harness' && (!pn.sessionId || pn.sessionId === '__待填__')) add('warn', `${tag}：会话未绑（sessionId 为空/__待填__）`);
    if (pn.root && /^[A-Za-z]:[\\/]/.test(String(pn.root))) {
      if (!fs.existsSync(String(pn.root))) add('bad', `${tag}：root 目录不存在 ${pn.root}`);
    }
  }
}
add(sceneCount ? 'ok' : 'bad', `场景 json：${sceneCount} 个可解析`);

// ---------- ② preload 通道 → main 注册（死链） ----------
const preloadSrc = rd(path.join(SHELL, 'preload.js'));
const mainSrc = rd(path.join(SHELL, 'main.js'));
const chans = new Set();
for (const m of preloadSrc.matchAll(/ipcRenderer\.(?:invoke|send|sendSync)\(\s*'([^']+)'/g)) chans.add(m[1]);
const handled = new Set();
const shellJs = [];
const walkJs = (d) => {
  let es = [];
  try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
  for (const e of es) {
    if (e.name === 'node_modules' || e.name === 'renderer' || e.name === '.git') continue;
    const f = path.join(d, e.name);
    if (e.isDirectory()) walkJs(f); else if (e.name.endsWith('.js')) shellJs.push(f);
  }
};
walkJs(SHELL);
for (const f of shellJs) for (const m of rd(f).matchAll(/ipcMain\.(?:handle|handleOnce|on)\(\s*'([^']+)'/g)) handled.add(m[1]);
const dead = [...chans].filter((c) => !handled.has(c));
if (dead.length) add('bad', `死链：preload 有 ${dead.length} 个通道 main 没注册 → ${dead.slice(0, 6).join(', ')}`);
else add('ok', `契约：preload ${chans.size} 个通道全部在 main 注册`);

// ---------- ③ 体积红线 ----------
// 2026-12-10（T-20261210-102）：renderers 拆成两个文件，分别按 1.0/1.2 红线看
for (const [rel, warn, bad] of [['renderer/renderers.js', 1.2, 1.35], ['main.js', 0.4, 0.6]]) {
  const f = path.join(SHELL, rel);
  if (!fs.existsSync(f)) { add('bad', `${rel} 不存在`); continue; }
  const m = fs.statSync(f).size / 1024 / 1024;
  if (m >= bad) add('bad', `${rel} 体积 ${m.toFixed(2)} MB ≥ 红线 ${bad} MB`);
  else if (m >= warn) add('warn', `${rel} 体积 ${m.toFixed(2)} MB ≥ 黄线 ${warn} MB`);
  else add('ok', `${rel} ${m.toFixed(2)} MB`);
}

// ---------- ④ 杂物 ----------
// 2026-12-25（T-20261225-008）：Electron/Chromium profile 数据（Local Storage / IndexedDB / Session Storage 的
// leveldb 自动备份 *.log.bak）不是源码残留，不计入活动目录 .bak，只单列个数；文件本身不动（浏览器会话在用）。
const BROWSER_DATA = path.join(SHELL, 'data', 'electron-profile');
// 2026-12-25（T-20261225-008）：备份/归档类目录（含 _备份、backup、scenario-backup、_backup-*）里的 .bak
// 与 备份\ 同性质，是历史快照，不计入活动目录；只统计个数写进说明。
const BACKUP_DIR_RE = /^(备份|归档|_备份|backup|scenario-backup|_backup-.*)$/i;
let bak = 0, bakArchived = 0;
const countBak = (d) => {
  let n = 0, es = [];
  try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return 0; }
  for (const e of es) {
    const f = path.join(d, e.name);
    if (e.isDirectory()) n += countBak(f);
    else if (/\.bak($|[.\-])/i.test(e.name)) n += 1;
  }
  return n;
};
const walk = (d) => {
  let es = [];
  try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
  for (const e of es) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const f = path.join(d, e.name);
    if (e.isDirectory()) {
      if (BACKUP_DIR_RE.test(e.name)) { bakArchived += countBak(f); continue; }
      if (f === BROWSER_DATA) continue;
      walk(f);
    }
    else if (/\.bak($|[.\-])/i.test(e.name)) bak += 1;
  }
};
walk(ROOT);
// 备份/归档类目录里的 .bak 是历史快照自带的，不算脏（已在 walk 里计入 bakArchived）
const browserBak = countBak(BROWSER_DATA);
const bakNote = `备份/归档类目录里 ${bakArchived} 个不算；浏览器数据 electron-profile 内 ${browserBak} 个备份不计`;
if (bak > 200) add('bad', `活动目录 *.bak ${bak} 个（>200，该归档/清一批；${bakNote}）`);
else if (bak > 50) add('warn', `活动目录 *.bak ${bak} 个（>50；${bakNote}）`);
else add('ok', `活动目录 *.bak ${bak} 个（${bakNote}）`);

const logs = ['server.log', path.join('外壳', 'server.log'), path.join('引擎', 'server.log'), path.join('引擎数据', 'server.log')].map((x) => path.join(ROOT, x)).filter((x) => fs.existsSync(x));
if (!logs.length) add('warn', 'server.log 没找到（跳过大小检查）');
for (const lg of logs) {
  const m = fs.statSync(lg).size / 1024 / 1024;
  if (m > 20) add('bad', `${path.relative(ROOT, lg)} ${mb(fs.statSync(lg).size)} > 20 MB`);
  else if (m > 5) add('warn', `${path.relative(ROOT, lg)} ${mb(fs.statSync(lg).size)} > 5 MB`);
  else add('ok', `${path.relative(ROOT, lg)} ${mb(fs.statSync(lg).size)}`);
}

// ---------- 输出 ----------
const bad = rows.filter((r) => r.lv === 'bad').length;
const warn = rows.filter((r) => r.lv === 'warn').length;
if (AS_JSON) {
  console.log(JSON.stringify({ bad, warn, rows }, null, 2));
} else {
  const icon = { ok: '✓', warn: '⚠', bad: '✗' };
  for (const r of rows) console.log(`  ${icon[r.lv]} ${r.text}`);
  console.log('\n' + '-'.repeat(52));
  console.log(bad ? `⛔ ${bad} 红 · ${warn} 黄` : `全部通过 ✓（${warn} 黄）`);
}
process.exit(bad ? 1 : 0);

#!/usr/bin/env node
// 「换会话」按钮后端（2026-12-23 新增；顶栏 ⋯ → 换会话）
//
// 和 scripts\换会话.mjs 的分工（用户 2026-12-23 拍板）：
//   换会话.mjs   = 命令行「稳妥版」：两道闸（交接文件 2 小时内改过、场景记忆结构检查）硬拦。
//   本脚本       = 按钮「快版」：① 按了按钮**自动写交接**（跑 场景记忆.mjs 交接：归档旧版 + 补 §〇 四小节
//                  + stamp + 登记索引，再在 §〇 前面记一行「按钮自动交接」）；② 闸门不过只**提示风险**，
//                  加 --yes（二次确认）就放行；③ 引擎没在跑是**硬失败**，不给确认放行。
//
// 用法：
//   node 外壳\scripts\换会话按钮.mjs --list [--json]                  列出可换的面板 + 交接状态（只读）
//   node 外壳\scripts\换会话按钮.mjs --go <面板id> [--dry] [--json]   看计划 + 风险，不动任何东西
//   node 外壳\scripts\换会话按钮.mjs --go <面板id> [--yes] [--json]   真换（有风险时必须 --yes）
//   可加 --no-handoff：跳过自动写交接（你想自己写的时候用）
//
// 退出码：0 成功 / 2 参数或面板错 / 4 有风险待确认（needConfirm） / 5 引擎没在跑 / 6 轮换失败
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));        // …\外壳\scripts
const GUI = path.resolve(here, '..');                              // …\外壳
const PROJECT = path.resolve(here, '..', '..');                    // …\12-源码照搬
const MEMROOT = process.env.DSH_SCENE_MEMORY || path.join(PROJECT, '引擎数据', '.dsh', '场景记忆');
const SCEN_DIR = path.join(GUI, 'scenarios');
const SESSIONS = path.join(here, 'sessions.mjs');
const MEMTOOL = path.join(PROJECT, '工具', '场景记忆.mjs');
const NODE_EXE = process.env.DSH_NODE || (fs.existsSync(path.join(GUI, 'node24', 'node.exe')) ? path.join(GUI, 'node24', 'node.exe') : process.execPath);
const FRESH_MS = 2 * 60 * 60 * 1000;
const SEC0_CAP = 4096;                    // §〇 上限（场景记忆.mjs check 同口径）
const MAIN_CAP = 24.5 * 1024;             // 主文件 25 KB 红线留一点余量
// 场景 id → 记忆目录名（与 工具\场景记忆.mjs 的 ALIAS 同源；scene.name 优先，所以这里只是兜底）
const ALIAS = { bilibili: 'B站', 'pc-cleanup': '本地电脑', 'self-review': '自我复盘', command: '命令', 'video-workflow': '视频工作流', douyin: '刷抖音' };

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const args = argv.filter((a) => !a.startsWith('--'));
const JSON_OUT = flags.has('--json');
const say = (...a) => { if (!JSON_OUT) console.log(...a); };
const tail = (s, n) => String(s || '').split(/\r?\n/).filter((x) => x.trim()).slice(-n).join('\n');

// ---------------------------------------------------------------- 读面板
function panels() {
  const out = [];
  let files = [];
  try { files = fs.readdirSync(SCEN_DIR).filter((x) => x.endsWith('.json') && !x.startsWith('_')); } catch (e) { return out; }
  for (const f of files) {
    let j; try { j = JSON.parse(fs.readFileSync(path.join(SCEN_DIR, f), 'utf8')); } catch (e) { continue; }
    for (const p of (j.panels || [])) if (p && p.type === 'harness') out.push({ file: f, scene: j, p });
  }
  return out;
}
function memDirs() {
  try { return fs.readdirSync(MEMROOT, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('_')).map((e) => e.name); } catch (e) { return []; }
}
function resolveDir(scene, p) {
  const dirs = memDirs();
  const clean = (s) => String(s || '').replace(/^AI[·•.\s]*/, '').replace(/智能体$/, '').trim();
  const cands = [ALIAS[scene.id], scene.name, scene.id, clean(p.sessionTitle), clean(p.title)].filter(Boolean);
  for (const c of cands) if (dirs.includes(c)) return c;
  return '';
}
function handoffFileOf(dirName) { return dirName ? path.join(MEMROOT, dirName, '场景私有记忆.md') : ''; }
function ageMin(f) { try { return Math.round((Date.now() - fs.statSync(f).mtimeMs) / 60000); } catch (e) { return -1; } }

// ---------------------------------------------------------------- 引擎
function engineInfo() {
  const LOG = process.env.DSH_LOG || path.join(GUI, 'server.log');
  let port = '', token = '';
  try {
    const txt = fs.readFileSync(LOG, 'utf8');
    // 端口行：`dsh web: http://127.0.0.1:3083/?token=[redacted]`（新版外壳把 token 打码了，所以端口单独推）
    const ps = [...txt.matchAll(/dsh web:\s*http:\/\/127\.0\.0\.1:(\d+)\//g)];
    if (ps.length) port = ps[ps.length - 1][1];
    const tk = [...txt.matchAll(/token=([A-Za-z0-9_\-]{16,})/g)];      // 旧版明文日志才有；新版是 [redacted]
    if (tk.length) token = tk[tk.length - 1][1];
  } catch (e) { /* 没有日志就当读不到 */ }
  const envBase = process.env.DSH_GUI_BASE || '';
  const m = envBase.match(/:(\d+)/);
  if (m) port = m[1];
  return { port: port || '3080', token, base: 'http://127.0.0.1:' + (port || '3080') };
}
function probePort(port) {
  return new Promise((res) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; res(v); } };
    const s = net.connect({ host: '127.0.0.1', port: Number(port) });
    const t = setTimeout(() => { try { s.destroy(); } catch (e) { /* ignore */ } fin(false); }, 1500);
    s.on('connect', () => { clearTimeout(t); try { s.destroy(); } catch (e) { /* ignore */ } fin(true); });
    s.on('error', () => { clearTimeout(t); fin(false); });
  });
}
function runNode(script, list, opt = {}) {
  const r = spawnSync(NODE_EXE, [script, ...list], {
    cwd: PROJECT, encoding: 'utf8', windowsHide: true, timeout: opt.timeout || 120000,
    env: Object.assign({}, process.env, opt.env || {}),
  });
  return { ok: r.status === 0, code: r.status, out: String(r.stdout || ''), err: String(r.stderr || '') };
}

// ---------------------------------------------------------------- 自动写交接
function stampNow() {
  const d = new Date(), p = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function autoHandoff(scene, p, dirName) {
  const steps = [];
  const r = runNode(MEMTOOL, ['交接', '--场景', scene.id || dirName], { timeout: 180000 });
  steps.push({ step: '自动写交接（归档旧版 + 补 §〇 + stamp）', ok: r.ok, out: tail(r.out + r.err, 6) });
  if (!r.ok) return { ok: false, steps };
  const f = handoffFileOf(dirName);
  try {
    const body = fs.readFileSync(f, 'utf8');
    const note = '> 🔄 ' + stampNow() + ' 换会话按钮自动交接 · 面板 `' + p.id + '` · 旧会话 ' + String(p.sessionId || '').slice(0, 16) + '…（已归档；新会话 id 见 scenarios\\' + scene.id + '.json）\n'
      + '> 进度 / 下一步 / 卡点看下面 §〇 四小节与 `归档\\场景私有记忆-*.md`（按钮只保证结构与快照，不替你写进度）\n\n';
    if (Buffer.byteLength(body) + Buffer.byteLength(note) > MAIN_CAP) {
      steps.push({ step: '§〇 前记一行', ok: false, out: '主文件已接近 25 KB 红线，跳过写入（不影响交接）' });
      return { ok: true, steps };
    }
    const h = body.search(/^## (?:§〇|〇、|§0)/m);
    if (h < 0) { steps.push({ step: '§〇 前记一行', ok: false, out: '没找到 §〇 段，跳过写入' }); return { ok: true, steps }; }
    const nw = body.slice(0, h) + note + body.slice(h);          // 写在 §〇 **前面**：不占 §〇 的 4 KB 额度
    fs.writeFileSync(f, nw, 'utf8');                              // 原地写 ⇒ inode 不变 ⇒ 硬链接不断
    steps.push({ step: '§〇 前记一行', ok: true, out: '已写入按钮交接记录' });
  } catch (e) {
    steps.push({ step: '§〇 前记一行', ok: false, out: String((e && e.message) || e) });
  }
  return { ok: true, steps };
}

// ---------------------------------------------------------------- 闸门
function gateCheck(scene, dirName) {
  const risks = [];
  const f = handoffFileOf(dirName);
  if (!dirName) risks.push('这个场景没有记忆目录（' + MEMROOT + '），没法自动写交接 ⇒ 新会话读不到 §〇');
  else if (!fs.existsSync(f)) risks.push('交接文件不存在：' + f);
  else {
    const a = ageMin(f);
    if (a > FRESH_MS / 60000) risks.push('交接文件 ' + (a >= 60 ? Math.round(a / 60) + ' 小时' : a + ' 分钟') + ' 没更新过（2 小时内才算新鲜）');
  }
  let checkOk = null, checkOut = '';
  if (dirName) {
    const r = runNode(MEMTOOL, ['check', '--场景', scene.id || dirName], { timeout: 120000 });
    checkOk = r.ok; checkOut = tail(r.out + r.err, 8);
    if (!r.ok) {
      const detail = (r.out + r.err).split(/\r?\n/).filter((x) => x.includes('✗')).slice(0, 4).join('；');
      risks.push('场景记忆结构检查没过：' + (detail || '见输出'));
    }
  }
  return { risks, checkOk, checkOut, handoff: f };
}

// ---------------------------------------------------------------- 主流程
const info = engineInfo();
const engineUp = await probePort(info.port);

if (flags.has('--list') || (!flags.has('--go') && !args.length)) {
  const rows = panels().map(({ scene, p }) => {
    const dirName = resolveDir(scene, p);
    const f = handoffFileOf(dirName);
    const a = f && fs.existsSync(f) ? ageMin(f) : -1;
    return {
      panelId: p.id, panelTitle: p.title || '', sceneId: scene.id || '', sceneName: scene.name || '',
      sessionId: String(p.sessionId || ''), sessionTitle: String(p.sessionTitle || ''),
      memDir: dirName, handoff: f, handoffAgeMin: a, handoffFresh: a >= 0 && a <= FRESH_MS / 60000,
      bound: !!p.sessionId && p.sessionId !== '__待填__', hasTitle: !!String(p.sessionTitle || '').trim(),
    };
  });
  const out = { ok: true, mode: 'list', engine: { port: info.port, up: engineUp }, panels: rows };
  if (JSON_OUT) { console.log(JSON.stringify(out)); process.exit(0); }
  say('引擎 ' + info.port + (engineUp ? ' 在跑' : ' 没在跑') + '；可换面板 ' + rows.length + ' 个\n');
  for (const r of rows) {
    say('  ' + String(r.panelId).padEnd(9) + String(r.panelTitle).padEnd(12) + ' 会话 ' + String(r.sessionId).replace(/^session-/, '').slice(0, 8).padEnd(9)
      + ' 交接 ' + (r.memDir ? (r.handoffAgeMin < 0 ? '缺文件' : (r.handoffFresh ? '新鲜' : r.handoffAgeMin + ' 分钟前')) : '无记忆目录'));
  }
  process.exit(0);
}

const id = args[0] || '';
const hit = panels().find((x) => x.p.id === id || x.p.sessionId === id) || null;
if (!hit) {
  const out = { ok: false, mode: 'go', err: '没有这个面板：' + id, text: '没有这个面板：' + id };
  if (JSON_OUT) console.log(JSON.stringify(out)); else say('✗ ' + out.err);
  process.exit(2);
}
const { scene, p } = hit;
const dirName = resolveDir(scene, p);
const panelInfo = {
  panelId: p.id, panelTitle: p.title || '', sceneId: scene.id || '', sceneName: scene.name || '',
  sessionId: String(p.sessionId || ''), sessionTitle: String(p.sessionTitle || ''), memDir: dirName,
};

if (!panelInfo.sessionId || panelInfo.sessionId === '__待填__') {
  const out = { ok: false, mode: 'go', panel: panelInfo, err: '这个面板还没绑会话，不用换', text: '这个面板还没绑会话，不用换' };
  if (JSON_OUT) console.log(JSON.stringify(out)); else say('✗ ' + out.err);
  process.exit(2);
}
if (!panelInfo.sessionTitle.trim()) {
  const out = { ok: false, mode: 'go', panel: panelInfo, err: '面板没写 sessionTitle（轮换靠标题认人）', text: '面板没写 sessionTitle，先补上再换' };
  if (JSON_OUT) console.log(JSON.stringify(out)); else say('✗ ' + out.err);
  process.exit(2);
}

const steps = [];
const dry = flags.has('--dry');
const confirmed = flags.has('--yes');

// ① 引擎必须在跑（硬闸，不给确认放行）
if (!engineUp) {
  const out = { ok: false, mode: 'go', panel: panelInfo, engine: { port: info.port, up: false },
    err: '引擎没在跑（127.0.0.1:' + info.port + ' 没监听）—— 先把工作台打开再换会话', text: '引擎没在跑，先把工作台打开再换会话' };
  if (JSON_OUT) console.log(JSON.stringify(out)); else say('✗ ' + out.err);
  process.exit(5);
}

// ② 自动写交接（--dry 只报告不写）
let handoffOk = null;
if (!flags.has('--no-handoff') && dirName) {
  if (dry) steps.push({ step: '自动写交接', ok: true, out: '（--dry：没真写）' });
  else {
    const r = autoHandoff(scene, p, dirName);
    handoffOk = r.ok;
    steps.push(...r.steps);
  }
}

// ③ 闸门 → 风险
const gate = gateCheck(scene, dirName);
const risks = gate.risks.slice();
if (flags.has('--no-handoff')) risks.push('你选了「不自动写交接」—— 新会话可能读不到最新进度');
if (handoffOk === false) risks.push('自动写交接没成功（见上面步骤输出）');

const base = { mode: 'go', panel: panelInfo, engine: { port: info.port, up: true }, steps, risks, checkOk: gate.checkOk };
if (risks.length && !confirmed) {
  const out = Object.assign({}, base, { ok: false, needConfirm: true,
    text: '有 ' + risks.length + ' 处风险，确认后放行：\n' + risks.map((x) => '· ' + x).join('\n') });
  if (JSON_OUT) console.log(JSON.stringify(out));
  else { say('⚠ 有 ' + risks.length + ' 处风险（没动任何东西）：'); for (const x of risks) say('  · ' + x); say('\n确认要换就加 --yes 再跑一次。'); }
  process.exit(4);
}
if (risks.length && confirmed) steps.push({ step: '二次确认放行', ok: true, out: '已带 --yes 放行 ' + risks.length + ' 处风险' });
if (dry) {
  const out = Object.assign({}, base, { ok: true, dry: true, text: '（--dry：只看了计划，没动任何东西）\n计划：归档旧会话 ' + panelInfo.sessionId.slice(0, 16) + '… → 新建同名会话「' + panelInfo.sessionTitle + '」→ 回写 scenarios\\' + panelInfo.sceneId + '.json → 自动刷新面板' });
  if (JSON_OUT) console.log(JSON.stringify(out));
  else { say('面板 ' + panelInfo.panelId + '（' + panelInfo.sceneName + '）'); for (const s of steps) say('  ' + (s.ok ? '✓' : '⚠') + ' ' + s.step + (s.out ? '：' + s.out.split('\n').join(' / ') : '')); say('\n' + out.text); }
  process.exit(0);
}

// ④ 真换（交给 sessions.mjs；--force 只免它自己那道「2 小时内改过」，闸门我们已经在上面判过）
const handoff = gate.handoff && fs.existsSync(gate.handoff) ? gate.handoff : '';
const pass = ['--rotate', panelInfo.panelId];
if (handoff) pass.push('--handoff', handoff);
pass.push('--force');
const r = runNode(SESSIONS, pass, { timeout: 300000, env: { DSH_GUI_BASE: info.base } });
const txt = r.out + r.err;
steps.push({ step: '轮换（建新会话 + 归档旧会话 + 回写 json + --check）', ok: r.ok, out: tail(txt, 12) });
const mNew = txt.match(/新会话已建：([A-Za-z0-9_\-]+)/);
const result = {
  newSessionId: mNew ? mNew[1] : '',
  archived: /旧会话已真归档/.test(txt),
  renamed: /旧会话已归档为/.test(txt),
  seeded: /已给新会话写入开场消息/.test(txt),
  rosterSynced: /已同步名册/.test(txt),
  checkOk: /轮换完成/.test(txt) && !/重试 6 次仍未通过/.test(txt),
};
if (!r.ok || !result.newSessionId) {
  const out = Object.assign({}, base, { ok: false, result, err: '轮换失败（见 steps）',
    text: '没换成：' + (txt.split(/\r?\n/).filter((x) => x.includes('✗')).slice(-2).join('；') || '见输出') });
  if (JSON_OUT) console.log(JSON.stringify(out)); else { say(out.text); say(tail(txt, 20)); }
  process.exit(6);
}

// ⑤ 自动接上：这里**不写** reload-panels.cmd —— 主进程拿到结果后先让界面把「已换」显示出来，
//    再延迟 2 秒写那个命令（否则 500ms 内就把窗口重载了，用户看不到结果）。这里只把场景 id 报上去。
const reload = panelInfo.sceneId;
steps.push({ step: '自动刷新面板', ok: true, out: '主进程会在 2 秒后重载场景 ' + panelInfo.sceneId + ' 的面板' });

const out = Object.assign({}, base, { ok: true, result, reload,
  text: '已换：旧会话归档，新会话 ' + result.newSessionId.slice(0, 16) + '… 顶上「' + panelInfo.sessionTitle + '」'
    + (result.checkOk ? '，--check 通过' : '，--check 没通过（看一眼输出）')
    + (result.archived ? '，旧会话已真归档' : '，旧会话只改了名（归档没成）') });
if (JSON_OUT) console.log(JSON.stringify(out));
else { say('✅ ' + out.text); for (const s of steps) say('  ' + (s.ok ? '✓' : '⚠') + ' ' + s.step); }
process.exit(0);

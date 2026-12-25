#!/usr/bin/env node
// 外核体检 —— 整个外壳（面板/交互/样式）的一站式体检
// 用法：
//   node 工具\外核体检.mjs            # 人读报告
//   node 工具\外核体检.mjs --json     # 机器读（尾部一行 JSON）
//   node 工具\外核体检.mjs --快       # 跳过既有套件（只看静态）
// 设计：只读，不改任何文件；每项给 ✓ 通过 / ⚠ 提醒 / ✗ 不通过，末尾汇总退出码（✗>0 → 1）
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHELL = path.join(ROOT, '外壳');
const R = path.join(SHELL, 'renderer');
const args = process.argv.slice(2);
const JSON_OUT = args.includes('--json');
const QUICK = args.includes('--快');

const items = [];
const add = (level, area, name, detail) => items.push({ level, area, name, detail: detail || '' });
const ok = (a, n, d) => add('ok', a, n, d);
const warn = (a, n, d) => add('warn', a, n, d);
const fail = (a, n, d) => add('fail', a, n, d);
const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
const KB = (n) => (n / 1024).toFixed(0) + ' KB';
const MB = (n) => (n / 1048576).toFixed(1) + ' MB';

// ---------- A 文件体积红线 ----------
function checkSizes() {
  const red = [
    ['renderer/renderers.js', 1200 * 1024, 1350 * 1024],
    ['main.js', 400 * 1024, 480 * 1024],
    ['renderer/styles.css', 400 * 1024, 480 * 1024],
    ['renderer/renderer.js', 400 * 1024, 480 * 1024],
    ['preload.js', 200 * 1024, 240 * 1024],
    ['renderer/kb-board.js', 120 * 1024, 160 * 1024]
  ];
  for (const [rel, soft, hard] of red) {
    const p = path.join(SHELL, rel);
    if (!fs.existsSync(p)) { warn('体积', rel, '文件不存在（若已合并/改名可忽略）'); continue; }
    const n = fs.statSync(p).size;
    if (n > hard) fail('体积', rel, KB(n) + ' 超硬线 ' + KB(hard));
    else if (n > soft) warn('体积', rel, KB(n) + ' 超软线 ' + KB(soft));
    else ok('体积', rel, KB(n));
  }
}

// ---------- B JS 语法 ----------
function walkJs(dir, out, skip) {
  for (const n of fs.readdirSync(dir)) {
    if (skip.test(n)) continue;
    const p = path.join(dir, n);
    let st; try { st = fs.statSync(p); } catch { continue; }
    if (st.isDirectory()) walkJs(p, out, skip);
    else if (n.endsWith('.js')) out.push(p);
  }
  return out;
}
function checkSyntax() {
  const files = walkJs(SHELL, [], /^(node_modules|data|captures)$/);
  const bad = [];
  for (const f of files) {
    const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
    if (r.status !== 0) bad.push(path.relative(SHELL, f) + ' :: ' + String(r.stderr || '').split('\n')[0]);
  }
  if (bad.length) bad.forEach((b) => fail('语法', b));
  else ok('语法', files.length + ' 个 JS 全部 --check 通过');
}

// ---------- C 场景 json 与面板覆盖 ----------
function checkScenes() {
  const dir = path.join(SHELL, 'scenarios');
  const out = [];
  for (const n of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    try {
      const raw = fs.readFileSync(path.join(dir, n), 'utf8').replace(/^\uFEFF/, '');
      const o = JSON.parse(raw);
      if (!o.name || !o.id) throw new Error('缺 name/id');
      out.push(o);
    } catch (e) { fail('场景', n, '解析失败：' + e.message.slice(0, 80)); }
  }
  if (out.length) ok('场景', out.length + ' 个场景 json 全部合法', out.map((s) => s.name).join('、'));
  // 面板 id 重复 / 越界
  for (const s of out) {
    const ids = (s.panels || []).map((p) => p.id);
    const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
    if (dup.length) warn('场景', s.name, '面板 id 重复：' + [...new Set(dup)].join(','));
    for (const p of s.panels || []) {
      if (!p.id || !p.type) { warn('场景', s.name, '有面板缺 id/type'); break; }
    }
  }
  return out;
}

// ---------- D 渲染器注册表 ----------
function checkRenderers(scenes) {
  const src = read(path.join(R, 'renderers.js'));
  const regs = new Set();
  for (const m of src.matchAll(/renderers(?:\.([\w-]+)|\[\s*['"]([\w-]+)['"]\s*\])\s*=\s*(?:function|\()/g)) {
    regs.add(m[1] || m[2]);
  }
  const builtin = new Set(['embed', 'harness', 'review-doc', 'review-files', 'iframe', 'site', 'img']);
  const used = new Set();
  for (const s of scenes) for (const p of s.panels || []) if (p.type) used.add(p.type);
  if (!scenes.length) { // --快 时从文件再读一遍
    for (const n of fs.readdirSync(path.join(SHELL, 'scenarios')).filter((x) => x.endsWith('.json'))) {
      try { const o = JSON.parse(read(path.join(SHELL, 'scenarios', n)).replace(/^\uFEFF/, '')); for (const p of o.panels || []) if (p.type) used.add(p.type); } catch (e) { console.error("[降级] 工具/外核体检.mjs:108：" + ((e && e.message) || e)) }
    }
  }
  const missing = [...used].filter((t) => !regs.has(t) && !builtin.has(t));
  if (missing.length) fail('渲染器', '场景用到但没注册：' + missing.join(','));
  else ok('渲染器', regs.size + ' 种注册，场景用到的 ' + used.size + ' 种全部有实现');
  const orphan = [...regs].filter((t) => !used.has(t));
  if (orphan.length) warn('渲染器', '注册了但当前没有场景用到：' + orphan.join(',') + '（可能正常）');
  // 重复注册（同名两次 = 后者静默覆盖前者，前者变死代码）
  const dup = [];
  const seen = new Map();
  for (const m of src.matchAll(/renderers(?:\.([\w-]+)|\[\s*['"]([\w-]+)['"]\s*\])\s*=\s*(?:function|\()/g)) {
    const k = m[1] || m[2];
    const ln = src.slice(0, m.index).split('\n').length;
    if (seen.has(k)) dup.push(k + '（L' + seen.get(k) + ' 与 L' + ln + '，前者不生效）');
    else seen.set(k, ln);
  }
  if (dup.length) warn('渲染器', '重复注册（后者覆盖前者）：' + [...new Set(dup)].join('、'));
}

// ---------- E 引用完整性 ----------
function checkRefs() {
  const html = read(path.join(R, 'index.html'));
  if (!html) { fail('引用', 'index.html 读不到'); return; }
  const refs = [...html.matchAll(/(?:src|href)\s*=\s*["']([^"'#?]+)["']/g)].map((m) => m[1]);
  const miss = refs.filter((r) => !/^https?:/.test(r) && !fs.existsSync(path.join(R, r)));
  if (miss.length) fail('引用', 'index.html 引了不存在的文件：' + miss.join(','));
  else ok('引用', 'index.html 引用的 ' + refs.length + ' 个本地文件都在');
  const scripts = [...html.matchAll(/<script[^>]*src\s*=\s*["']([^"']+)["']/g)].map((m) => m[1]);
  const tail = fs.existsSync(path.join(R, 'renderers-tail.js'));
  if (tail && scripts.includes('renderers-tail.js')) fail('引用', '渲染层又变双文件（renderers-tail.js 回来了）');
  else ok('引用', '渲染层单一真源（无 renderers-tail.js）');
  // preload 暴露的 key 与 renderer 实际调用（粗查：preload 里 app.<key> 出现次数）
  const pre = read(path.join(SHELL, 'preload.js'));
  if (pre) ok('引用', 'preload.js 可读，暴露 API 段 ' + ((pre.match(/^\s{2,4}[\w$]+\s*[:(]/gm) || []).length) + ' 处');
  else fail('引用', 'preload.js 读不到');
}

// ---------- F 垃圾与日志 ----------
function checkJunk() {
  const junk = [];
  const logs = [];
  (function walk(d) {
    for (const n of fs.readdirSync(d)) {
      if (/^(node_modules|data|captures)$/.test(n)) continue;
      const p = path.join(d, n);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else if (/\.(bak|orig|old)$|\.bak-/.test(n) || /~$/.test(n)) junk.push([path.relative(SHELL, p), st.size]);
      else if (/\.log$/.test(n) || /\.log\.prev$/.test(n)) logs.push([path.relative(SHELL, p), st.size]);
    }
  })(SHELL);
  const bigLogs = logs.filter(([, s]) => s > 2 * 1048576);
  if (bigLogs.length) warn('垃圾', '日志超 2MB：' + bigLogs.map(([f, s]) => f + ' ' + MB(s)).join('、'));
  else ok('垃圾', logs.length + ' 个日志，无超 2MB', logs.map(([f, s]) => f + ' ' + KB(s)).join('、'));
  if (junk.length) warn('垃圾', junk.length + ' 个 .bak/.old 文件：' + junk.slice(0, 6).map(([f]) => f).join('、'));
  else ok('垃圾', '没有 .bak/.old 残留');
  const capDir = path.join(SHELL, 'captures');
  if (fs.existsSync(capDir)) {
    const caps = fs.readdirSync(capDir);
    const bytes = caps.reduce((s, n) => s + (fs.statSync(path.join(capDir, n)).size || 0), 0);
    if (bytes > 100 * 1048576) warn('垃圾', 'captures 目录 ' + caps.length + ' 个文件 ' + MB(bytes) + '，可考虑归档');
    else ok('垃圾', 'captures ' + caps.length + ' 个文件 ' + MB(bytes));
  }
}

// ---------- G 静态资源 ----------
function checkAssets() {
  const assets = path.join(R, 'assets');
  if (!fs.existsSync(assets)) { warn('静态资源', 'renderer/assets 不存在'); return; }
  // 把外壳里所有 js/css/html 的字面量拼起来（含动态路径 ../renderer/assets/xxx）
  let pool = '';
  (function walk(d) {
    for (const n of fs.readdirSync(d)) {
      if (/^(node_modules|data|captures)$/.test(n)) continue;
      const p = path.join(d, n);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else if (/\.(js|css|html|json)$/.test(n)) pool += read(p);
    }
  })(SHELL);
  const files = fs.readdirSync(assets).map((n) => [n, fs.statSync(path.join(assets, n)).size]);
  const total = files.reduce((s, [, b]) => s + b, 0);
  // 明知不用、但按宿主意思留着的（不再报成「无引用」）
  const KEEP = new Map([['boot-video-720p.mp4', '1440p 启动片头的 720p 备用，宿主 2026-12-11 定：留着']]);
  const unused = files.filter(([n]) => !pool.includes(n) && !KEEP.has(n));
  const kept = files.filter(([n]) => !pool.includes(n) && KEEP.has(n));
  if (kept.length) ok('静态资源', '按宿主决定保留：' + kept.map(([n]) => n + '（' + KEEP.get(n) + '）').join('、'));
  if (unused.length) warn('静态资源', 'assets 里没被引用、也不在保留名单：' + unused.map(([n, b]) => n + ' ' + MB(b)).join('、'));
  else ok('静态资源', files.length + ' 个文件 ' + MB(total) + '，全部被引用或在保留名单');
}

// ---------- H 既有套件 ----------
function runSuite(cmd, label, area, extra) {
  const argv = [path.join(ROOT, cmd)].concat(extra || []);
  const r = spawnSync(process.execPath, argv, {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 20 * 1048576
  });
  const out = (r.stdout || '') + (r.stderr || '');
  const last = out.trim().split('\n').filter(Boolean).slice(-1)[0] || '';
  if (r.status === 0) ok(area, label, last.slice(0, 120));
  else fail(area, label, 'exit=' + r.status + ' ' + last.slice(0, 160));
}

// ---------- I 记忆体 ----------
function checkMemory() {
  const dir = path.join(ROOT, '引擎数据', '.dsh', '场景记忆');
  if (!fs.existsSync(dir)) { warn('记忆体', '场景记忆目录不存在'); return; }
  let bad = 0, n = 0;
  for (const name of fs.readdirSync(dir)) {
    const f = path.join(dir, name, '场景私有记忆.md');
    if (!fs.existsSync(f)) continue;
    n++;
    const bytes = fs.statSync(f).size;
    if (bytes > 25600) { warn('记忆体', name, '主文件 ' + KB(bytes) + ' 超 25KB 红线（该瘦身了）'); bad++; }
  }
  if (!bad) ok('记忆体', n + ' 个场景记忆主文件都在 25KB 内');
}

// ---------- 主流程 ----------
function main() {
  checkSizes();
  checkSyntax();
  const scenes = checkScenes();
  checkRenderers(scenes);
  checkRefs();
  checkJunk();
  checkAssets();
  checkMemory();
  if (!QUICK) {
    runSuite('工具/壳体检.mjs', '壳体检', '套件');
    runSuite('工具/契约测试.mjs', '契约测试', '套件');
    runSuite('工具/场景体检.mjs', '场景体检', '套件');
    runSuite('工作区/tests/测-渲染器装载.mjs', '渲染器装载', '套件');
    runSuite('外壳/scripts/check-gui.mjs', 'check-gui', '套件');
    runSuite('工具/看板.mjs', '看板自检', '套件', ['自检']);
  }
  const n = { ok: 0, warn: 0, fail: 0 };
  for (const it of items) n[it.level]++;
  if (JSON_OUT) {
    console.log(JSON.stringify({ at: new Date().toISOString(), root: ROOT, summary: n, items }, null, 2));
  } else {
    const order = ['体积', '语法', '场景', '渲染器', '引用', '垃圾', '静态资源', '记忆体', '套件'];
    let area = '';
    for (const it of items.sort((a, b) => order.indexOf(a.area) - order.indexOf(b.area))) {
      if (it.area !== area) { area = it.area; console.log('\n【' + area + '】'); }
      const mark = it.level === 'ok' ? '✓' : it.level === 'warn' ? '⚠' : '✗';
      console.log('  ' + mark + ' ' + it.name + (it.detail ? ' — ' + it.detail : ''));
    }
    console.log('\n────────────────────────────────────────');
    console.log('合计：✓ ' + n.ok + ' · ⚠ ' + n.warn + ' · ✗ ' + n.fail);
    console.log(n.fail ? '体检不通过：先修 ✗ 项' : (n.warn ? '体检通过（有提醒项）' : '体检全绿 ✓'));
  }
  process.exit(n.fail ? 1 : 0);
}
main();
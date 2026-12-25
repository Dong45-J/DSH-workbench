#!/usr/bin/env node
// 契约测试 —— preload 暴露集合 vs renderers.js 调用集合 vs main.js ipcMain 注册集合
// 用法：node 工具\契约测试.mjs [--json]
// 退出码：0 = 无红；1 = 有红
// 三方关系：renderers 调 window.app.<组>.<方法> → preload 里该方法 invoke('通道') → main 里 ipcMain.handle('通道')
//   A 红：preload 用了通道，main 没注册（死链，点了必报错）
//   B 黄：renderers 调了 window.app.<组>.<方法>，preload 里没这个方法名（可能拼错/已改名）
//   C 黄：main 注册了通道，preload 没有任何方法用它（死代码，允许存在，只提示）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SHELL = path.join(ROOT, '外壳');
const AS_JSON = process.argv.includes('--json');
const rd = (p) => fs.readFileSync(p, 'utf8');

// 已知例外（写清原因，别悄悄加）
const WHITELIST = {
  channels: [],           // main 故意不注册的通道
  methods: [],            // renderers 里动态拼出来的方法名
};

const preload = rd(path.join(SHELL, 'preload.js'));
const main = rd(path.join(SHELL, 'main.js'));
// 2026-12-11（T-20261211-196）：单一真源 renderers.js（tail 已并入停用）
const renderers = rd(path.join(SHELL, 'renderer', 'renderers.js'));

// ---------- preload：方法名 → 通道 ----------
const fnToChan = new Map();     // "组.方法" -> 通道
const chanSet = new Set();
let group = '';
preload.split(/\r?\n/).forEach((ln) => {
  const g = ln.match(/^\s{2}([A-Za-z0-9_]+):\s*\{\s*$/);
  if (g) { group = g[1]; return; }
  if (/^\s{2}\},\s*$/.test(ln)) group = '';
  for (const m of ln.matchAll(/ipcRenderer\.(?:invoke|send|sendSync)\(\s*'([^']+)'/g)) {
    chanSet.add(m[1]);
    const fn = ln.match(/^\s{2,}([A-Za-z0-9_]+):/) || ln.match(/,\s*([A-Za-z0-9_]+):\s*\(/);
    if (fn) fnToChan.set((group ? group + '.' : '') + fn[1], m[1]);
  }
});
const fnNames = new Set([...fnToChan.keys()].map((k) => k.split('.').pop()));

// ---------- main：注册的通道（main.js + 外壳\scripts\*.js，sidebar.js 这类模块自己注册） ----------
const handled = new Set();
for (const m of main.matchAll(/ipcMain\.(?:handle|handleOnce|on)\(\s*'([^']+)'/g)) handled.add(m[1]);
const scriptsDir = path.join(SHELL, 'scripts');
if (fs.existsSync(scriptsDir)) {
  for (const f of fs.readdirSync(scriptsDir).filter((x) => x.endsWith('.js'))) {
    for (const m of rd(path.join(scriptsDir, f)).matchAll(/ipcMain\.(?:handle|handleOnce|on)\(\s*'([^']+)'/g)) handled.add(m[1]);
  }
}

// ---------- renderers：调用到的 app.<组>.<方法> ----------
const calls = new Map();        // "组.方法" -> 首次行号
renderers.split(/\r?\n/).forEach((ln, i) => {
  const t = ln.trim();
  if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;   // 注释不算调用
  for (const m of ln.matchAll(/(?:window\.)?app\.([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\s*\(/g)) {
    const key = m[1] + '.' + m[2];
    if (!calls.has(key)) calls.set(key, i + 1);
  }
});

// ---------- 判定 ----------
const rows = [];
const add = (lv, t) => rows.push({ lv, t });
const deadChan = [...chanSet].filter((c) => !handled.has(c) && !WHITELIST.channels.includes(c));
if (deadChan.length) add('bad', `A 死链：preload 通道 main 没注册（${deadChan.length}）→ ${deadChan.slice(0, 8).join(', ')}`);
else add('ok', `A 契约：preload ${chanSet.size} 个通道全部有 main 处理`);

const badCall = [...calls].filter(([k]) => !fnNames.has(k.split('.').pop()) && !WHITELIST.methods.includes(k));
if (badCall.length) add('warn', `B 疑似改名/拼错：renderers 调了 ${badCall.length} 个 preload 里没有的方法 → ${badCall.slice(0, 6).map(([k, l]) => k + '@' + l).join(', ')}`);
else add('ok', `B 契约：renderers 调用的 ${calls.size} 个 app 方法 preload 都有`);

const unusedChan = [...handled].filter((c) => !chanSet.has(c));
add('ok', `C 提示：main 注册但 preload 没用的通道 ${unusedChan.length} 个（死代码，不影响）`);

const bad = rows.filter((r) => r.lv === 'bad').length;
const warn = rows.filter((r) => r.lv === 'warn').length;
if (AS_JSON) console.log(JSON.stringify({ bad, warn, rows, deadChan, badCall }, null, 2));
else {
  const icon = { ok: '✓', warn: '⚠', bad: '✗' };
  for (const r of rows) console.log(`  ${icon[r.lv]} ${r.t}`);
  console.log('\n' + '-'.repeat(52));
  console.log(bad ? `⛔ ${bad} 红 · ${warn} 黄` : `全部通过 ✓（${warn} 黄）`);
}
process.exit(bad ? 1 : 0);
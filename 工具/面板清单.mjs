#!/usr/bin/env node
// 面板清单 —— 扫 renderers.js 注册表 + scenarios/*.json 的引用，生成只读清单
// 用法：node 工具\面板清单.mjs [--print]
// 产物：引擎数据\.dsh\场景记忆\_共享记忆\面板清单.json
// 谁在用：工作台「面板」页只读它；壳体检/契约测试也读它做交叉核对
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SHELL = path.join(ROOT, '外壳');
const OUT = path.join(ROOT, '引擎数据', '.dsh', '场景记忆', '_共享记忆', '面板清单.json');

const src = fs.readFileSync(path.join(SHELL, 'renderer', 'renderers.js'), 'utf8');
const lines = src.split(/\r?\n/);

// ---------- ① 注册表：renderers.x = … / renderers['x'] = … ----------
const reg = new Map();   // name -> { line, kind }
lines.forEach((ln, i) => {
  const m = ln.match(/renderers(?:\.([A-Za-z0-9_$-]+)|\[\s*'([^']+)'\s*\])\s*=/);
  if (!m) return;
  const name = m[1] || m[2];
  if (reg.has(name)) return;
  const kind = /review-(doc|files)/.test(name) ? '文档/目录'
    : name === 'harness' ? '智能体会话'
    : name === 'flow' ? '画布'
    : name === 'chart' ? '图表'
    : name === 'app-window' ? '外部窗口'
    : name === 'web' ? '网页'
    : name === 'embed' ? '内嵌'
    : name === 'log' ? '日志'
    : name === 'file' ? '文件树'
    : '其它';
  reg.set(name, { line: i + 1, kind });
});

// ---------- ② 引用：scenarios/*.json 里面板用了哪些 renderer ----------
const scenDir = path.join(SHELL, 'scenarios');
const uses = new Map();   // renderer -> [{scenario, panelId, title}]
const scenes = [];
if (fs.existsSync(scenDir)) {
  for (const f of fs.readdirSync(scenDir).filter((x) => x.endsWith('.json'))) {
    let j = null;
    try { j = JSON.parse(fs.readFileSync(path.join(scenDir, f), 'utf8')); } catch { continue; }
    if (!j || !Array.isArray(j.panels)) continue;
    scenes.push({ id: j.id, name: j.name, panels: j.panels.length });
    for (const p of j.panels) {
      if (!p.type) continue;
      if (!uses.has(p.type)) uses.set(p.type, []);
      uses.get(p.type).push({ scenario: j.id, scenarioName: j.name, panelId: p.id, title: p.title });
    }
  }
}

// ---------- ③ 数据源：面板里调了 window.app 的哪个组 ----------
const dsOf = (name, line) => {
  // 粗略：从注册行往后找 window.app.<group>. ，取出现最多的组
  const seg = lines.slice(line, line + 120).join('\n');
  const hits = {};
  for (const m of seg.matchAll(/window\.app\.([A-Za-z0-9_]+)/g)) hits[m[1]] = (hits[m[1]] || 0) + 1;
  return Object.entries(hits).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([g]) => g);
};

const panels = [...reg.entries()].map(([name, v]) => ({
  renderer: name,
  line: v.line,
  kind: v.kind,
  usedBy: uses.get(name) || [],
  dataSource: dsOf(name, v.line),
}));
const orphan = panels.filter((p) => p.usedBy.length === 0).map((p) => p.renderer);
const missing = [...uses.keys()].filter((t) => !reg.has(t));

const out = {
  generatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
  shell: { renderersJsLines: lines.length, scenarios: scenes },
  summary: {
    renderers: panels.length,
    used: panels.length - orphan.length,
    orphan,
    missingRenderer: missing,
  },
  panels,
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');

console.log(`面板清单：${panels.length} 个渲染器（被引用 ${panels.length - orphan.length}）`);
console.log(`  场景：${scenes.map((s) => s.id + '(' + s.panels + ')').join(' · ')}`);
if (orphan.length) console.log(`  未被任何场景引用：${orphan.join(', ')}`);
if (missing.length) console.log(`  json 引用了不存在的渲染器：${missing.join(', ')}`);
console.log(`  → ${path.relative(ROOT, OUT)}`);

if (process.argv.includes('--print')) {
  for (const p of panels) {
    const u = p.usedBy.map((x) => x.scenario + '/' + x.panelId).join(', ') || '—';
    console.log(`  ${String(p.line).padStart(5)}  ${p.renderer.padEnd(14)} ${p.kind.padEnd(6)} ${u}`);
  }
}
process.exit(missing.length ? 1 : 0);
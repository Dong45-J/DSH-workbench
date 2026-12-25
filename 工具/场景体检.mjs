#!/usr/bin/env node
/**
 * 场景体检 —— 六件套逐项检查（P0-②）
 *
 *   node 工具\场景体检.mjs            # 全部场景
 *   node 工具\场景体检.mjs --场景 命令 # 单个
 *   node 工具\场景体检.mjs --json     # 机器可读
 *
 * 六件套：配置 json / 定位卡 / 场景记忆 / 技能 / 面板 / 身份索引
 * 结论：每项 ✓ 或 ⛔（⛔ 写清缺什么、怎么补）；有 ⛔ 退出码 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const MEM = path.join(ROOT, '引擎数据', '.dsh', '场景记忆');
const SKILLS = path.join(ROOT, '引擎数据', '.dsh', 'skills');
const SCEN = path.join(ROOT, '外壳', 'scenarios');
const SHARED = path.join(MEM, '_共享记忆');

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : d; };
const only = arg('--场景', '');
const asJson = process.argv.includes('--json');

// 场景清单：自动扫 外壳\scenarios\*.json（2026-12-10 改），不再硬编码 —— 新场景加 json 即可被体检。
const SCENES = (() => {
  const known = ['command', 'bilibili', 'self-review', 'pc-cleanup', 'paper-writing'];
  const out = [];
  try {
    for (const f of fs.readdirSync(SCEN)) {
      if (!/\.json$/i.test(f) || f.startsWith('_')) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(SCEN, f), 'utf8'));
        const id = j.id || f.replace(/\.json$/i, '');
        out.push({ id, name: j.name || id });
      } catch (e) { console.error("[降级] 工具/场景体检.mjs:39：" + ((e && e.message) || e)) }
    }
  } catch (e) { console.error("[降级] 工具/场景体检.mjs:41：" + ((e && e.message) || e)) }
  out.sort((a, b) => {
    const ia = known.indexOf(a.id), ib = known.indexOf(b.id);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.id.localeCompare(b.id);
  });
  if (out.length) return out;
  return [
    { id: 'command', name: '命令' },
    { id: 'bilibili', name: 'B站' },
    { id: 'self-review', name: '自我复盘' },
    { id: 'pc-cleanup', name: '本地电脑' },
    { id: 'paper-writing', name: '论文写作' },
  ];
})();

const rd = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
const exists = (p) => fs.existsSync(p);

function checkOne(s) {
  const out = [];
  const add = (ok, item, fix) => out.push({ ok, item, fix: ok ? '' : fix });

  // 1 配置 json
  const json = path.join(SCEN, s.id + '.json');
  let panels = 0;
  try { const j = JSON.parse(rd(json)); panels = (j.panels || j.tabs || []).length; } catch (e) { console.error("[降级] 工具/场景体检.mjs:66：" + ((e && e.message) || e)) }
  add(exists(json) && panels > 0, '配置 json', `补齐 ${path.relative(ROOT, json)} 且 panels 非空`);

  // 2 定位卡（≥500B 且五节齐）
  const card = path.join(SCEN, s.id + '-context.md');
  const ct = rd(card);
  const secs = ['一句话', '我负责', '我不碰', '触发词', '资产'];
  const miss = secs.filter((k) => !ct.includes(k));
  add(Buffer.byteLength(ct, 'utf8') >= 500 && miss.length === 0, '定位卡', `补 ${path.relative(ROOT, card)}：缺 ${miss.join('/') || '内容太少'}`);

  // 3 场景记忆：主文件 + §〇 五节 + 核心职责 ≥3
  // 记忆目录：先按场景中文名，找不到再按 id
  const memDir = (() => {
    const byName = path.join(MEM, s.name);
    if (exists(byName)) return byName;
    const byId = path.join(MEM, s.id);
    if (exists(byId)) return byId;
    // 再退一步：扫记忆目录，身份卡里写了这个 id 的那家
    try {
      for (const d of fs.readdirSync(MEM)) {
        if (d.startsWith('_')) continue;
        const idc = path.join(MEM, d, '身份卡.md');
        if (exists(idc) && rd(idc).includes('`' + s.id + '`')) return path.join(MEM, d);
      }
    } catch (e) { console.error("[降级] 工具/场景体检.mjs:90：" + ((e && e.message) || e)) }
    return byName;
  })();
  const main = path.join(memDir, '场景私有记忆.md');
  const mt = rd(main);
  const s0 = mt.split(/^## /m).find((x) => /^[§\s]*〇/.test(x)) || '';
  const s0ok = (s0.match(/^### /gm) || []).length >= 3;
  const duty = (mt.match(/^- /gm) || []).length;
  add(exists(main) && s0ok, '场景记忆', `补 ${path.relative(ROOT, main)} 的 §〇 五节（1) 上次交接…5) 全貌）`);
  add(duty >= 3, '核心职责', '在 §一 写 ≥3 条职责');
  add(exists(path.join(memDir, '身份卡.md')), '身份卡', '跑 node 工具\\场景记忆.mjs stamp --场景 ' + s.name);

  // 4 技能
  const skill = path.join(SKILLS, s.id, 'SKILL.md');
  add(exists(skill), '技能', `补 ${path.relative(ROOT, skill)}`);

  // 5 身份索引
  const idx = rd(path.join(SHARED, '索引.md'));
  add(idx.includes(s.id) || idx.includes(s.name), '身份索引', `在 _共享记忆\\索引.md 加一行 ${s.id} / ${s.name}`);

  return { id: s.id, name: s.name, checks: out };
}

// 看板健康（T-20261210-096：改为调用 看板.mjs 健康 --json，避免两套口径各算各的）
function boardHealth() {
  const r = spawnSync(process.execPath, [path.join(ROOT, '工具', '看板.mjs'), '健康', '--json'], { cwd: ROOT, encoding: 'utf8' })
  let j = null
  try { j = JSON.parse(r.stdout) } catch (e) {
    return [{ ok: false, item: '看板健康', fix: '看板.mjs 健康 --json 跑不通：' + ((r.stderr || '').trim() || e.message) }]
  }
  const checks = Array.isArray(j.checks) ? j.checks : []
  if (!checks.length) return [{ ok: false, item: '看板健康', fix: '健康 --json 没返回 checks' }]
  return checks.map((c) => ({ ok: !!c.ok, item: '看板健康·' + c.key, fix: c.fix || '看板数据异常' }))
}

const list = SCENES.filter((s) => !only || s.id === only || s.name === only);
const res = list.map(checkOne);
const board = boardHealth();
const badBoard = board.filter((c) => !c.ok).length;
const bad = res.reduce((n, r) => n + r.checks.filter((c) => !c.ok).length, 0) + badBoard;

if (asJson) { console.log(JSON.stringify({ scenes: res, board, bad }, null, 2)); process.exit(bad ? 1 : 0); }

for (const r of res) {
  const errs = r.checks.filter((c) => !c.ok);
  console.log(`\n【${r.name}】${r.id}  ${errs.length ? '⛔ ' + errs.length + ' 项待修' : '✓ 六件套齐'}`);
  for (const c of r.checks) {
    console.log(`  ${c.ok ? '✓' : '⛔'} ${c.item}` + (c.ok ? '' : ` —— ${c.fix}`));
  }
}
console.log('\n【看板】');
for (const c of board) console.log(`  ${c.ok ? '✓' : '⛔'} ${c.item}` + (c.ok ? '' : ` —— ${c.fix}`));
console.log(`\n合计：${res.length} 个场景，⛔ ${bad} 项。${bad ? '修完再跑一次。' : '六件套全齐。'}`);
process.exit(bad ? 1 : 0);
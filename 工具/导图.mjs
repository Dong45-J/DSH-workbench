#!/usr/bin/env node
/**
 * 导图.mjs — 给笔记顶部生成/刷新「思维导图卡片块」
 *
 * 用法:
 *   node 工具\导图.mjs 自我复盘\学习笔记            # 整个目录
 *   node 工具\导图.mjs 自我复盘\学习笔记\xxx.md      # 单篇
 *
 * 产物: 标题下方一个 ```mindmap 围栏块（内容是 JSON），预览面板的 srMd 渲染成
 *       "一卡一节 + 左侧色条"的网格（见 外壳\renderer\renderers.js 的 srMindMap）。
 * 规则: 一节一张卡；卡内优先 H3，没有就取该节前 3 条列表项/首句；"来源/参考/附录/待补证"整节不收。
 */
import fs from 'node:fs';
import path from 'node:path';

const T = 30, I = 34, MAXSEC = 12;
const clean = s => String(s || '')
  .replace(/\[(.*?)\]\(.*?\)/g, '$1')
  .replace(/\*\*|__|`|~~/g, '')
  .replace(/\s+/g, ' ').trim();
const cut = (s, n) => { s = clean(s); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const SKIP = /来源|参考文献|参考|附录|待补证|延伸阅读/;

function build(lines) {
  let title = '';
  const secs = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const h1 = ln.match(/^#\s+(.*)$/); if (h1 && !title) { title = clean(h1[1]); continue; }
    const h2 = ln.match(/^##\s+(.*)$/);
    if (!h2) continue;
    const name = clean(h2[1]);
    let j = i + 1;
    const h3s = [], bullets = [];
    for (; j < lines.length; j++) {
      if (/^#{1,2}\s/.test(lines[j])) break;
      const h3 = lines[j].match(/^###\s+(.*)$/);
      if (h3) { h3s.push(clean(h3[1])); continue; }
      const li = lines[j].match(/^\s*(?:\d+[.)]|[-*+])\s+(.*)$/);
      if (li) { bullets.push(clean(li[1])); continue; }
      const raw = lines[j].trim();
      if (/^\|/.test(raw)) {
        const cs = raw.split('|').map(x => x.trim()).filter(Boolean);
        if (cs.length && !cs.every(c => /^:?-+:?$/.test(c)) && !bullets.length && !h3s.length) bullets.push(cs.join(' · '));
        continue;
      }
      if (raw && !/^[>#<]/.test(raw) && !bullets.length && !h3s.length) bullets.push(clean(raw));
    }
    i = j - 1;
    if (SKIP.test(name)) continue;                 // 来源/参考/附录 整节不进导图
    const items = h3s.length ? h3s.slice(0, 4).map(x => cut(x, I))
      : bullets.filter(b => b.length > 4).slice(0, 3).map(x => cut(x, I));
    secs.push({ t: cut(name, T), items });
  }
  if (!title) return null;
  const NUM = /^(?:0\d?|[1-9]\d?|[零一二三四五六七八九十]+)\s*[.、)．]\s*/;
  const norm = secs.slice(0, MAXSEC).map((s2, i2) => ({
    t: (i2 + 1) + '. ' + String(s2.t || '').replace(NUM, '').trim(),
    items: s2.items,
  }));
  return { title: cut(title, 40), sections: norm };
}

const BLOCK_RE = /^```mindmap$/;

function applyBlock(src, block) {
  let lines = src.split('\n').filter(l => !/^\s*<!--\s*导图:(start|end)\s*-->\s*$/.test(l));
  let s = -1, e = -1;
  for (let i = 0; i < lines.length; i++) {
    if (BLOCK_RE.test(lines[i].trim())) { s = i; break; }
  }
  if (s >= 0) {
    for (let j = s + 1; j < lines.length; j++) { if (lines[j].trim() === '```') { e = j; break; } }
  }
  const bl = block.split('\n');
  if (s >= 0 && e > s) { lines.splice(s, e - s + 1, ...bl); return lines.join('\n'); }
  const hl = lines.findIndex(l => /^#\s+/.test(l));
  if (hl < 0) return null;
  lines.splice(hl + 1, 0, '', ...bl);
  return lines.join('\n');
}

function processFile(file) {
  const src = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'); // CRLF 会让 ^# 正则的 $ 失配，先归一
  const data = build(src.split('\n'));
  if (!data) return false;
  const block = '```mindmap\n' + JSON.stringify(data) + '\n```';
  const out = applyBlock(src, block);
  if (out == null) return false;
  if (out !== src) { fs.writeFileSync(file, out); return true; }
  return false;
}

const target = process.argv[2];
if (!target) { console.error('用法: node 工具\\导图.mjs <目录或.md>'); process.exit(2); }
const st = fs.statSync(target);
const files = st.isDirectory() ? fs.readdirSync(target).filter(f => f.endsWith('.md')).map(f => path.join(target, f)) : [target];
let n = 0;
for (const f of files) {
  try { if (processFile(f)) { n++; console.log('✓ ' + path.basename(f)); } }
  catch (e) { console.error('✗ ' + f + ': ' + e.message); }
}
console.log(`\n完成：${n}/${files.length} 篇已写入导图卡片`);
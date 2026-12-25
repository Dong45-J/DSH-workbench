/**
 * 学习笔记-目录.mjs — 按磁盘实际文件重建 `自我复盘\学习笔记\_目录.md`
 *
 * 规矩（README.md）：文件名 `YYYY-MM-DD-标题.md`，类内按文件名排序即按时间排序；
 * 一个主题跨两类只放主用途那类；`_目录.md` 由本脚本生成，别手改。
 *
 * 主/附标记（2026-12-11 立）：同主题重复时，主文件 H1 后有一行
 *   `> 本主题主文件（2026-12-11 立）：…`
 * 其余为附录，H1 后有一行
 *   `> 归并（2026-12-11）：主文件 = `路径` · …`
 * 目录第 4 列据此显示「主（N 附）」/「附→主文件名」/「—」。
 *
 * 用法：node 工具\学习笔记-目录.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve('自我复盘/学习笔记');
const OUT = path.join(ROOT, '_目录.md');
const DATE_RE = /^(\d{4}-\d{2}-\d{2})-(.+)\.md$/;
const MAIN_RE = /^> 本主题主文件（2026-12-11 立）/m;
const SUB_RE = /^> 归并（2026-12-11）：主文件 = `([^`]+)`/m;

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// 相对路径 → markdown 链接（只转义，不整段 encode：保留 / 与中文，GUI 与编辑器都能点）
function linkOf(rel) {
  return rel.split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

const dirs = fs
  .readdirSync(ROOT, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));

// 第一遍：读标记
const filesOf = new Map();
const isMain = new Set();
const subOf = new Map(); // rel → 主文件 rel
const subCount = new Map(); // 主文件 rel → 附数
for (const dir of dirs) {
  const abs = path.join(ROOT, dir);
  const files = fs
    .readdirSync(abs, { withFileTypes: true })
    .filter((f) => f.isFile() && f.name.toLowerCase().endsWith('.md'))
    .map((f) => f.name)
    .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  filesOf.set(dir, files);
  for (const name of files) {
    const rel = `${dir}/${name}`;
    const src = fs.readFileSync(path.join(abs, name), 'utf8');
    if (MAIN_RE.test(src)) isMain.add(rel);
    const m = src.match(SUB_RE);
    if (m) {
      subOf.set(rel, m[1]);
    }
  }
}
for (const main of subOf.values()) subCount.set(main, (subCount.get(main) || 0) + 1);

// 第二遍：出表
const rows = [];
for (const dir of dirs) {
  const files = filesOf.get(dir);
  const lines = [`## ${dir}（${files.length}）`, '', '| 日期 | 主题 | 文件 | 主/附 |', '|---|---|---|---|'];
  for (const name of files) {
    const m = name.match(DATE_RE);
    const date = m ? m[1] : '—';
    const topic = m ? m[2] : name;
    const rel = `${dir}/${name}`;
    let tag = '—';
    if (isMain.has(rel)) tag = `主（${subCount.get(rel) || 0} 附）`;
    else if (subOf.has(rel)) tag = `附→${path.basename(subOf.get(rel)).replace(/\.md$/, '')}`;
    lines.push(`| ${date} | ${topic} | [\`${name}\`](${linkOf(rel)}) | ${tag} |`);
  }
  rows.push(lines.join('\n'));
}

const mains = isMain.size;
const subs = subOf.size;
const head = [
  '# 学习笔记 · 目录（自动生成）',
  '',
  '> 本文件由脚本按磁盘实际文件生成，别手改；新增/移动笔记后重跑生成即可。分类规则见 `README.md`，整理方法见 `文档\\知识库\\01-方法\\方法-知识整理.md`。',
  '> 「主/附」列：同主题只认一份主文件（结论源），其余为附录；标记写法见脚本头注释。',
  `> 生成时间：${stamp()} · 主文件 ${mains} 篇、附录 ${subs} 篇`,
  '',
].join('\n');

fs.writeFileSync(OUT, `${head}\n${rows.join('\n\n')}\n`, 'utf8');
const total = [...filesOf.values()].reduce((n, list) => n + list.length, 0);
console.log(`已重建 ${OUT}\n分类 ${rows.length} 个 · 笔记 ${total} 篇 · 主 ${mains} · 附 ${subs}`);
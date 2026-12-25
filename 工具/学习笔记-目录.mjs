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
 * 用法：
 *   node 工具\学习笔记-目录.mjs                       重建 _目录.md（默认行为不变）
 *   node 工具\学习笔记-目录.mjs --doctor              只读体检：断链 / 缺 frontmatter / 重名 / 分类一致
 *   node 工具\学习笔记-目录.mjs --digest [--days 7]   只读：近 N 天新增修改 + 重复主题 + 低置信/过期提示
 *   node 工具\学习笔记-目录.mjs --recall <关键词>     只读：Top5 路径 + 标题 + 一句话结论
 *
 * 三个子命令只读：不写任何笔记文件、不改 `_目录.md`、不自动 merge。
 * `--doctor` 退出码：0 = 无真问题；1 = 有真问题（断链/重名/目录与磁盘不一致/归并断头）；
 * 缺 frontmatter 只统计提示，旧 155 篇没有，不作为失败。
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

// 统一分隔符、去掉开头的 ./
function norm(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

// 解析 YAML frontmatter（只认简单的 key: value；多行缩进续行拼成一行）
function splitFrontmatter(src) {
  const m = src.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { front: null, body: src };
  const front = {};
  let key = null;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([^\s:#][^:]*):\s*(.*)$/);
    if (kv) {
      key = kv[1].trim();
      front[key] = kv[2].trim();
    } else if (key && /^\s+\S/.test(line)) {
      front[key] = `${front[key]} ${line.trim()}`;
    }
  }
  return { front, body: src.slice(m[0].length) };
}

function triggerList(front) {
  if (!front) return [];
  const raw = front.trigger || front['触发词'] || '';
  return raw
    .replace(/^\[|\]$/g, '')
    .split(/[,，、;；]/)
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

// 旧笔记没有 frontmatter 时：取正文第一句（跳过标题/引用/表格/代码围栏）
function firstSentence(body) {
  const lines = body.replace(/```[\s\S]*?```/g, '').split(/\r?\n/);
  for (let line of lines) {
    line = line.trim();
    if (!line || line.startsWith('#') || line.startsWith('|') || line.startsWith('---') || line.startsWith('>')) continue;
    line = line.replace(/^[-*+]\s+/, '').replace(/[*`_~]/g, '').trim();
    if (!line) continue;
    const cut = line.search(/[。！？!?]/);
    if (cut >= 0) return line.slice(0, cut + 1);
    return line.slice(0, 80);
  }
  return '';
}

function topicOf(name) {
  const m = name.match(DATE_RE);
  return m ? m[2] : name.replace(/\.md$/i, '');
}

function titleOf(n) {
  if (n.front && n.front.title) return n.front.title;
  const h1 = n.body.match(/^#\s+(.+)$/m);
  if (h1) return h1[1].trim();
  return topicOf(n.name);
}

function conclusionOf(n) {
  if (n.front && n.front['结论']) return n.front['结论'];
  const s = firstSentence(n.body);
  if (s) return s;
  return n.front && n.front['适用场景'] ? n.front['适用场景'] : '（无摘要）';
}

// 读全库：分类目录（跳过根下的 README/AI-ROUTING/_目录 等非类目文件）
function collectNotes() {
  const dirs = fs
    .readdirSync(ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  const notes = [];
  for (const dir of dirs) {
    const abs = path.join(ROOT, dir);
    const names = fs
      .readdirSync(abs, { withFileTypes: true })
      .filter((f) => f.isFile() && f.name.toLowerCase().endsWith('.md'))
      .map((f) => f.name)
      .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
    for (const name of names) {
      const absFile = path.join(abs, name);
      const src = fs.readFileSync(absFile, 'utf8');
      const { front, body } = splitFrontmatter(src);
      const st = fs.statSync(absFile);
      notes.push({ dir, name, rel: `${dir}/${name}`, abs: absFile, src, front, body, mtime: st.mtimeMs });
    }
  }
  return { dirs, notes };
}

// 同主题重名（排除主/附关系：一份主文件 + 若干附指向它，属正常）
function topicIssues(notes) {
  const map = new Map();
  for (const n of notes) {
    const t = topicOf(n.name);
    if (!map.has(t)) map.set(t, []);
    map.get(t).push(n);
  }
  const out = [];
  for (const [topic, list] of map) {
    if (list.length < 2) continue;
    const main = list.find((n) => MAIN_RE.test(n.src));
    let explained = false;
    if (main) {
      const subs = list.filter((n) => n !== main);
      explained = subs.every((s) => {
        const m = s.src.match(SUB_RE);
        return m && norm(m[1]) === main.rel;
      });
    }
    if (!explained) out.push({ topic, rels: list.map((n) => n.rel) });
  }
  return out;
}

// 归并断头：附指向的主文件不存在 / 主文件没打「本主题主文件」标记
function mainLinkIssues(notes) {
  const byRel = new Map(notes.map((n) => [n.rel, n]));
  const out = [];
  for (const n of notes) {
    const m = n.src.match(SUB_RE);
    if (!m) continue;
    const target = norm(m[1]);
    const t = byRel.get(target);
    if (!t) {
      out.push({ rel: n.rel, target, why: '主文件不存在' });
    } else if (!MAIN_RE.test(t.src)) {
      out.push({ rel: n.rel, target, why: '主文件缺「本主题主文件」标记' });
    }
  }
  return out;
}

function runDoctor() {
  const { notes } = collectNotes();
  const disk = new Map(notes.map((n) => [n.rel, n]));
  const issues = [];

  // 1) _目录.md 断链 & 目录/磁盘一致性
  const broken = [];
  const listed = new Map(); // rel -> 次数
  if (fs.existsSync(OUT)) {
    const cat = fs.readFileSync(OUT, 'utf8');
    const linkRe = /\]\(([^)]+)\)/g;
    let m;
    while ((m = linkRe.exec(cat))) {
      const raw = m[1];
      if (/^https?:/i.test(raw)) continue;
      let rel;
      try {
        rel = norm(decodeURIComponent(raw));
      } catch {
        rel = norm(raw);
      }
      listed.set(rel, (listed.get(rel) || 0) + 1);
      if (!fs.existsSync(path.resolve(ROOT, rel))) broken.push(rel);
    }
  } else {
    issues.push('`_目录.md` 不存在');
  }
  const diskNotListed = [...disk.keys()].filter((rel) => !listed.has(rel));
  const listedNotDisk = [...listed.keys()].filter((rel) => !disk.has(rel));

  // 2) 重名：跨分类同名文件
  const nameMap = new Map();
  for (const n of notes) {
    if (!nameMap.has(n.name)) nameMap.set(n.name, []);
    nameMap.get(n.name).push(n.rel);
  }
  const dupNames = [...nameMap.entries()].filter(([, rels]) => rels.length > 1);

  // 3) 重名：同主题（排除主/附）
  const dupTopics = topicIssues(notes);

  // 4) 归并断头
  const badMains = mainLinkIssues(notes);

  // 5) 缺 frontmatter（只提示，不计失败）
  const noFront = notes.filter((n) => !n.front);
  const frontMissingFields = notes.filter((n) => {
    if (!n.front) return false;
    return ['title', 'trigger', '结论', '适用场景'].some((k) => !n.front[k]);
  });

  if (broken.length) issues.push(`_目录.md 断链 ${broken.length} 条`);
  if (diskNotListed.length) issues.push(`磁盘有但 _目录.md 没列 ${diskNotListed.length} 篇`);
  if (listedNotDisk.length) issues.push(`_目录.md 列了但磁盘没有 ${listedNotDisk.length} 篇`);
  if (dupNames.length) issues.push(`跨分类同名文件 ${dupNames.length} 组`);
  if (dupTopics.length) issues.push(`同主题重复（无主/附说明）${dupTopics.length} 组`);
  if (badMains.length) issues.push(`归并断头 ${badMains.length} 篇`);

  console.log(`学习笔记 · doctor（只读）  ${stamp()}`);
  console.log(`分类 ${new Set(notes.map((n) => n.dir)).size} 个 · 笔记 ${notes.length} 篇`);
  console.log('');
  if (broken.length) {
    console.log(`[真问题] _目录.md 断链（${broken.length}）:`);
    for (const r of broken) console.log(`  - ${r}`);
  }
  if (diskNotListed.length) {
    console.log(`[真问题] 磁盘有但 _目录.md 没列（${diskNotListed.length}）:`);
    for (const r of diskNotListed) console.log(`  - ${r}`);
  }
  if (listedNotDisk.length) {
    console.log(`[真问题] _目录.md 列了但磁盘没有（${listedNotDisk.length}）:`);
    for (const r of listedNotDisk) console.log(`  - ${r}`);
  }
  if (dupNames.length) {
    console.log(`[真问题] 跨分类同名文件（${dupNames.length} 组）:`);
    for (const [name, rels] of dupNames) console.log(`  - ${name}：${rels.join(' | ')}`);
  }
  if (dupTopics.length) {
    console.log(`[真问题] 同主题重复、无主/附说明（${dupTopics.length} 组）:`);
    for (const g of dupTopics) console.log(`  - ${g.topic}：${g.rels.join(' | ')}`);
  }
  if (badMains.length) {
    console.log(`[真问题] 归并断头（${badMains.length} 篇）:`);
    for (const b of badMains) console.log(`  - ${b.rel} → ${b.target}（${b.why}）`);
  }
  console.log(`[提示·不计失败] 缺 frontmatter：${noFront.length} 篇（旧笔记本来没有，不批量回填）`);
  if (frontMissingFields.length) {
    console.log(`[提示] 有 frontmatter 但缺 title/trigger/结论/适用场景：${frontMissingFields.length} 篇:`);
    for (const n of frontMissingFields) console.log(`  - ${n.rel}`);
  }
  console.log('');
  if (!issues.length) {
    console.log('✓ 无真问题（exit 0）');
    process.exitCode = 0;
  } else {
    console.log(`✗ 发现 ${issues.length} 类真问题（exit 1）：${issues.join('；')}`);
    process.exitCode = 1;
  }
}

function runDigest() {
  const args = process.argv.slice(2);
  let days = 7;
  const di = args.indexOf('--days');
  if (di >= 0 && args[di + 1] && !Number.isNaN(Number(args[di + 1]))) days = Number(args[di + 1]);
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  const { notes } = collectNotes();
  const recent = notes.filter((n) => n.mtime >= cutoff).sort((a, b) => b.mtime - a.mtime);
  const pl = (t) => {
    const d = new Date(t);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  console.log(`学习笔记 · digest（只读，近 ${days} 天）  ${stamp()}`);
  console.log('');
  console.log(`一、近 ${days} 天新增/修改（${recent.length} 篇）:`);
  if (!recent.length) console.log('  （无）');
  for (const n of recent) {
    console.log(`  - ${pl(n.mtime)}  ${n.rel}`);
    console.log(`    标题：${titleOf(n)}`);
    console.log(`    结论：${conclusionOf(n)}`);
  }

  console.log('');
  const dupTopics = topicIssues(notes);
  console.log(`二、重复主题提示（无主/附说明，${dupTopics.length} 组）:`);
  if (!dupTopics.length) console.log('  （无）');
  for (const g of dupTopics) console.log(`  - ${g.topic}：${g.rels.join(' | ')}`);

  console.log('');
  const low = notes.filter((n) => n.front && /低/.test(n.front['来源与置信度'] || n.front['置信度'] || ''));
  console.log(`三、低置信度提示（${low.length} 篇）:`);
  if (!low.length) console.log('  （无）');
  for (const n of low) console.log(`  - ${n.rel}（${n.front['来源与置信度'] || n.front['置信度']}）`);

  const expired = [];
  for (const n of notes) {
    if (!n.front) continue;
    const v = n.front['有效期'];
    if (!v || /长期|永久|无/.test(v)) continue;
    const m = v.match(/(\d{4}-\d{2}-\d{2})/);
    if (m && new Date(`${m[1]}T23:59:59`) < new Date()) expired.push({ rel: n.rel, v });
  }
  console.log('');
  console.log(`四、过期待回看提示（${expired.length} 篇）:`);
  if (!expired.length) console.log('  （无）');
  for (const e of expired) console.log(`  - ${e.rel}（有效期 ${e.v}）`);
  console.log('');
  console.log(`注：仅提示，不改文件、不自动 merge。`);
}

function runRecall() {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--recall');
  const kw = idx >= 0 ? args.slice(idx + 1).filter((a) => !a.startsWith('--')).join(' ').trim() : '';
  if (!kw) {
    console.error('用法：node 工具\\学习笔记-目录.mjs --recall <关键词>');
    process.exitCode = 2;
    return;
  }
  const lc = kw.toLowerCase();
  const { notes } = collectNotes();
  const scored = [];
  for (const n of notes) {
    let score = 0;
    const hits = [];
    const has = (s) => s && s.toLowerCase().includes(lc);
    for (const t of triggerList(n.front)) {
      if (has(t)) {
        score += 5;
        hits.push('trigger');
        break;
      }
    }
    if (n.front && has(n.front['结论'])) {
      score += 4;
      hits.push('结论');
    }
    if (n.front && has(n.front['适用场景'])) {
      score += 3;
      hits.push('适用场景');
    }
    if (has(titleOf(n)) || has(topicOf(n.name))) {
      score += 3;
      hits.push('标题');
    }
    const fs1 = firstSentence(n.body);
    if (has(fs1)) {
      score += 2;
      hits.push('正文首句');
    } else if (has(n.body)) {
      score += 1;
      hits.push('正文');
    }
    if (score > 0) scored.push({ n, score, hits });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, 5);
  console.log(`学习笔记 · recall「${kw}」（只读）  ${stamp()}`);
  console.log(`命中 ${scored.length} 篇，取 Top5:`);
  if (!top.length) {
    console.log('  （没有匹配；可换关键词，或先 `--doctor` 看目录是否完整）');
    return;
  }
  top.forEach(({ n, score, hits }, i) => {
    console.log(`${i + 1}. ${n.rel}`);
    console.log(`   标题：${titleOf(n)}`);
    console.log(`   结论：${conclusionOf(n)}`);
    console.log(`   命中：${[...new Set(hits)].join('/')}（分 ${score}）${n.front ? '' : ' · 旧笔记无 frontmatter，回退标题/正文'}`);
  });
}

// 子命令分发：只读分支处理完直接结束，不落到下面的重建逻辑
const MODE = process.argv.slice(2).find((a) => a === '--doctor' || a === '--digest' || a === '--recall');
if (MODE === '--doctor') {
  runDoctor();
} else if (MODE === '--digest') {
  runDigest();
} else if (MODE === '--recall') {
  runRecall();
} else {
  // ↓ 默认行为：重建 `_目录.md`，格式与旧版完全一致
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
}

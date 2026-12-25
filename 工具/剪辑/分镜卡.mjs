// 工具\剪辑\分镜卡.mjs —— 由 shotlist.json 生成「占位分镜卡」动画（animatic）
// 用途：还没有真实拍摄/生成素材时，先用可读的分镜卡代替纯色占位，让片子在预览面板里能看懂。
// 用法：
//   node 工具\剪辑\分镜卡.mjs --项目 深夜便利店            # 只出命令到 工程\ffmpeg-分镜卡-<slug>.txt
//   node 工具\剪辑\分镜卡.mjs --项目 深夜便利店 --跑       # 真渲 → 成品库\成片\<slug>-animatic.mp4
//   --宽 720 --高 1280 --音轨 <相对路径或绝对路径>        # 默认竖屏，音轨默认取 <slug>-audio.mp4
// 只读 shotlist.json / audio.yaml，不写项目 JSON；产物落在 工程\_draft\animatic\。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const LIB = process.env.DSH_EDIT_LIB || path.join(ROOT, '剪辑库');
const WF = path.join(LIB, '视频工作流');
const OUT = path.join(LIB, '成品库', '成片');
// 字体：ffmpeg 的 filter 里 Windows 绝对路径（C:\...）会因冒号被劈开，且转义规则在 9.x 上很挑；
// 改成把字体复制到 animDir 当相对路径用，最稳。
const FONT = 'F.ttc';
const FONTB = 'FB.ttc';
const FONT_SRC = ['C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/msyhbd.ttc'];

const die = (m) => { console.error('✗ ' + m); process.exit(1); };
const rd = (f) => fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
const wr = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s, 'utf8'); };
const round = (v, n = 2) => Math.round(v * 10 ** n) / 10 ** n;

const argv = process.argv.slice(2);
const o = {};
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith('--')) continue;
  const k = argv[i].slice(2);
  o[k] = (argv[i + 1] && !argv[i + 1].startsWith('--')) ? argv[++i] : true;
}
const slug = o['项目'];
if (!slug || slug === true) die('缺少 --项目 <名>');
const dir = path.join(WF, slug);
if (!fs.existsSync(dir)) die(`项目不存在：${dir}`);

const W = Number(o['宽'] || 720), H = Number(o['高'] || 1280), FPS = 30;
const shots = JSON.parse(rd(path.join(dir, 'shotlist.json'))).shots || [];
if (!shots.length) die('shotlist.json 里没有 shots');

// 显示宽度：CJK 记 2，ASCII 记 1
const dw = (s) => [...s].reduce((n, ch) => n + (/[\u4e00-\u9fa5\u3000-\u303f\uff00-\uffef]/.test(ch) ? 2 : 1), 0);
function wrap(text, maxW) {
  const out = []; let line = '', w = 0;
  for (const ch of String(text || '')) {
    const cw = dw(ch);
    if (w + cw > maxW) { out.push(line); line = ''; w = 0; }
    line += ch; w += cw;
  }
  if (line) out.push(line);
  return out;
}
// drawtext 的 textfile 不能带换行 → 多行=多次 drawtext，逐行给 y
function drawLines(file, lines, { size, color, y0, lh, font, alpha = 1 }) {
  return lines.map((_, i) =>
    `drawtext=fontfile=${font}:textfile='${file}${i}':fontsize=${size}:fontcolor=${color}@${alpha}:x=(w-text_w)/2:y=${y0 + i * lh}`
  ).join(',');
}

const animDir = path.join(dir, '工程', '_draft', 'animatic');
fs.mkdirSync(animDir, { recursive: true });
// 字体落到 animDir，filter 里只用相对名
if (!fs.existsSync(path.join(animDir, FONT))) fs.copyFileSync(FONT_SRC[0], path.join(animDir, FONT));
if (!fs.existsSync(path.join(animDir, FONTB))) fs.copyFileSync(FONT_SRC[1], path.join(animDir, FONTB));

const cmds = [];
const parts = [];
let t = 0;
shots.forEach((s, idx) => {
  // 模板默认值：镜头号/台词/时长缺了也能出卡，不用手写 JSON
  const sid = s.shot_id || `S${String(idx + 1).padStart(2, '0')}`;
  const tag = `${sid} · ${s.shot_size || ''} · ${s.angle || ''} · ${s.move || ''}`.replace(/ · $/, '');
  const desc = wrap(s.action || s.subject || '', Math.floor(W / 16 / 2) * 2 || 26);
  const subSrc = s.subtitle || s.dialogue || '';
  const sub = subSrc ? wrap(subSrc, Math.floor(W / 20 / 2) * 2 || 22) : [];
  const note = ['占位分镜卡 · 示例数据（暂无真实拍摄素材）'];

  const meta = wrap([s.env, s.lighting, s.visual_anchor && `锚点：${s.visual_anchor}`].filter(Boolean).join('｜'), Math.floor(W / 13 / 2) * 2 || 26);
  const fTag = path.join(animDir, `t${idx}-`), fDesc = path.join(animDir, `d${idx}-`), fSub = path.join(animDir, `s${idx}-`), fNote = path.join(animDir, `n${idx}-`), fMeta = path.join(animDir, `m${idx}-`);
  wr(fTag + '0', tag);
  desc.forEach((l, i) => wr(fDesc + i, l));
  sub.forEach((l, i) => wr(fSub + i, l));
  wr(fNote + '0', note[0]);
  meta.forEach((l, i) => wr(fMeta + i, l));

  const dur = Number(s.duration || 3);
  const png = path.join(animDir, `${sid}.png`);
  const mp4 = path.join(animDir, `${sid}.mp4`);

  const base = (f) => path.basename(f);   // filter 里只放文件名（盘符冒号会劈开解析），执行时 cwd=animDir
  const vf = [
    drawLines(base(fTag), [tag], { size: Math.round(W * 0.038), color: '0x8fb3ff', y0: Math.round(H * 0.10), lh: 0, font: FONT }),
    drawLines(base(fDesc), desc, { size: Math.round(W * 0.042), color: 'white', y0: Math.round(H * 0.30), lh: Math.round(W * 0.070), font: FONT }),
    sub.length ? drawLines(base(fSub), sub, { size: Math.round(W * 0.050), color: '0xffd7a3', y0: Math.round(H * 0.72), lh: Math.round(W * 0.078), font: FONTB }) : '',
    meta.length ? drawLines(base(fMeta), meta, { size: Math.round(W * 0.030), color: '0x8f9aa6', y0: Math.round(H * 0.585), lh: Math.round(W * 0.048), font: FONT }) : '',
    drawLines(base(fNote), note, { size: Math.round(W * 0.026), color: '0x9aa3ad', y0: H - Math.round(H * 0.045), lh: 0, font: FONT, alpha: 0.85 }),
    'vignette=PI/5',
  ].filter(Boolean).join(',');

  const c1 = ['108.0', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `gradients=s=${W}x${H}:c0=0x0e141c:c1=0x2d3744:x0=0:y0=0:x1=${W}:y1=${H}:d=1`,
    '-vf', vf, '-frames:v', '1', '-f', 'image2', '-update', '1', base(png),
  ].join(' ')];
  cmds.push(c1);

  const c2 = ['108.0', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-loop', '1', '-i', base(png),
    '-t', String(dur),
    '-vf', `scale=${W * 2}:-2,zoompan=z='min(1+0.00055*on,1.09)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${W}x${H}:fps=${FPS},format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(FPS), base(mp4),
  ].join(' ')];
  cmds.push(c2);
  parts.push({ file: mp4, dur, shot: sid });
  t += dur;
});

// 拼片 + 合音轨（音轨默认复用已经达标的 -audio.mp4，不重新编码）
const listFile = path.join(animDir, 'concat.txt');
wr(listFile, parts.map((p) => `file '${p.file.replace(/\\/g, '/')}'`).join('\n') + '\n');
const draftVideo = path.join(animDir, 'video-only.mp4');
cmds.push(['108.0', `-y -hide_banner -loglevel error -f concat -safe 0 -i "${listFile}" -c copy "${draftVideo}"`]);

const audio = o['音轨'] && o['音轨'] !== true ? (path.isAbsolute(o['音轨']) ? o['音轨'] : path.join(LIB, o['音轨']))
  : path.join(OUT, `${slug}-audio.mp4`);
const finalOut = path.join(OUT, `${slug}-animatic.mp4`);
const audioIn = fs.existsSync(audio) ? audio : '';
cmds.push(['108.0', [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-i', `"${draftVideo}"`,
  audioIn ? `-i "${audioIn}"` : '',
  '-map', '0:v:0', audioIn ? '-map 1:a:0' : '',
  '-c:v', 'copy', audioIn ? '-c:a copy' : '',
  '-shortest', '-movflags', '+faststart', `"${finalOut}"`,
].filter(Boolean).join(' ')]);

const cmdFile = path.join(dir, '工程', `ffmpeg-分镜卡-${slug}.txt`);
wr(cmdFile, cmds.map(([v, c]) => `# ffmpeg ${v}\nffmpeg ${c}`).join('\n\n') + '\n');

console.log(`分镜卡 ${slug}  ${parts.length} 镜 · 总时长 ${round(t)}s · ${W}x${H}@${FPS}`);
console.log(`  命令：${path.relative(ROOT, cmdFile)}`);
if (o['跑'] !== true) { console.log('  （加 --跑 才会真渲）'); process.exit(0); }

const t0 = Date.now();
for (const [v, c] of cmds) {
  const r = spawnSync('ffmpeg', c.match(/"[^"]*"|\S+/g).map((x) => x.replace(/^"|"$/g, '')), { encoding: 'utf8', cwd: animDir });
  if (r.status !== 0) die(`ffmpeg 失败：\n${(r.stderr || '').slice(-600)}`);
}
const size = fs.statSync(finalOut).size;
console.log(`  ✓ 已出片 ${path.relative(ROOT, finalOut)}（${(size / 1024 / 1024).toFixed(2)} MB，${((Date.now() - t0) / 1000).toFixed(1)}s）`);
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
// 用法：node 工具\剪辑\讲座.mjs --讲稿 <slides.json> --名 <成片名> [--声 zh-CN-YunxiNeural] [--出 <目录>]
function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}
const SCRIPT_FILE = path.resolve(arg('讲稿', path.join(process.cwd(), 'slides.json')));
const root = path.dirname(SCRIPT_FILE);
const W = 1920, H = 1080, FPS = 25;
const PY = path.join(ROOT, '数据', 'venv-park', 'Scripts', 'python.exe');
const VOICE = arg('声', 'zh-CN-YunxiNeural');
const FONT = 'C:\\Windows\\Fonts\\msyh.ttc';
const FONTB = 'C:\\Windows\\Fonts\\msyhbd.ttc';
const CONTENT_BOTTOM = 880;
const SLUG = arg('名', path.basename(root)) + '';
const OUT_DIR = path.resolve(arg('出', path.join(ROOT, '剪辑库', '成品库', '成片')));

const slides = JSON.parse(fs.readFileSync(SCRIPT_FILE, 'utf8'));
const build = path.join(root, 'build');
fs.rmSync(build, { recursive: true, force: true });
fs.mkdirSync(path.join(build, 'seg'), { recursive: true });
fs.copyFileSync(FONT, path.join(build, 'msyh.ttc'));
fs.copyFileSync(FONTB, path.join(build, 'msyhbd.ttc'));

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: opts.cwd || build, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.slice(0, 6).join(' ')} failed(${r.status}): ${(r.stderr || '').slice(-800)}`);
  }
  return r;
}
function probeDur(file) {
  const r = sh('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
  return parseFloat(String(r.stdout).trim());
}
function wrap(text, max) {
  const out = [];
  let line = '';
  const keep = (ch) => /[0-9A-Za-z.%＋+\-—]/.test(ch);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    line += ch;
    if (line.length >= max) {
      // 不要把一个数字或英文单词劈成两半
      let j = i + 1;
      while (j < text.length && keep(text[j]) && keep(ch) && line.length < max + 8) { line += text[j]; j++; i = j - 1; }
      out.push(line); line = '';
    }
  }
  if (line) out.push(line);
  return out;
}
let textSeq = 0;
function tf(t) {
  const name = `t${String(textSeq++).padStart(3, '0')}.txt`;
  fs.writeFileSync(path.join(build, name), t, 'utf8');
  return `textfile=${name}`;
}

function makeSlide(idx, s) {
  const out = path.join(build, `s${String(idx).padStart(2, '0')}.png`);
  const filters = [];
  filters.push(`drawbox=x=0:y=0:w=${W}:h=8:color=0x38BDF8:t=fill`);
  filters.push(`drawtext=expansion=none:fontfile=msyhbd.ttc:${tf(`第 ${idx + 1} / ${slides.length} 讲`)}:x=120:y=84:fontsize=34:fontcolor=0x38BDF8`);
  const titleLines = wrap(s.h, 24);
  titleLines.forEach((ln, i) => {
    filters.push(`drawtext=expansion=none:fontfile=msyhbd.ttc:${tf(ln)}:x=120:y=${138 + i * 88}:fontsize=74:fontcolor=0xF8FAFC`);
  });
  const startY = 138 + titleLines.length * 88 + 56;
  let chosen = null;
  for (const fs2 of [38, 36, 34, 32, 30, 28, 26]) {
    const lh = Math.round(fs2 * 1.35);
    const maxChars = Math.floor((W - 240) / fs2);
    const lines = [];
    for (const b of s.bullets) {
      wrap(b, maxChars).forEach((ln, i) => lines.push({ text: (i === 0 ? '· ' : '   ') + ln, gapBefore: i === 0 }));
    }
    const height = lines.reduce((a, l) => a + lh + (l.gapBefore ? 14 : 0), 0);
    if (startY + height <= CONTENT_BOTTOM) { chosen = { fs: fs2, lh, lines }; break; }
  }
  if (!chosen) {
    const fs2 = 26, lh = Math.round(fs2 * 1.3), maxChars = Math.floor((W - 240) / fs2);
    const lines = [];
    for (const b of s.bullets) wrap(b, maxChars).forEach((ln, i) => lines.push({ text: (i === 0 ? '· ' : '   ') + ln, gapBefore: i === 0 }));
    chosen = { fs: fs2, lh, lines };
  }
  let y = startY;
  for (const l of chosen.lines) {
    if (l.gapBefore) y += 14;
    filters.push(`drawtext=expansion=none:fontfile=msyh.ttc:${tf(l.text)}:x=120:y=${y}:fontsize=${chosen.fs}:fontcolor=0xCBD5E1`);
    y += chosen.lh;
  }
  sh('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `color=c=0x0F172A:s=${W}x${H}`,
    '-vf', filters.join(','), '-frames:v', '1', '-f', 'image2', '-update', '1', out]);
  return out;
}

function makeAudio(idx, s) {
  const txt = path.join(build, `say${idx}.txt`);
  fs.writeFileSync(txt, s.say, 'utf8');
  const mp3 = path.join(build, `say${idx}.mp3`);
  sh(PY, ['-m', 'edge_tts', '--voice', VOICE, '--rate=-4%', '--file', txt, '--write-media', mp3]);
  const wav = path.join(build, `say${idx}.wav`);
  sh('ffmpeg', ['-y', '-v', 'error', '-i', mp3, '-ar', '48000', '-ac', '2', wav]);
  return wav;
}

const srt = [];
let t0 = 0;
const segList = [];
slides.forEach((s, i) => {
  process.stdout.write(`[${i + 1}/${slides.length}] ${s.h}\n`);
  const png = makeSlide(i, s);
  const wav = makeAudio(i, s);
  const dur = probeDur(wav);
  const seg = path.join(build, 'seg', `seg${String(i).padStart(2, '0')}.mp4`);
  sh('ffmpeg', ['-y', '-v', 'error', '-loop', '1', '-i', png, '-i', wav, '-t', String(dur), '-r', String(FPS),
    '-vf', `scale=${W}:${H},format=yuv420p`, '-c:v', 'libx264', '-crf', '20', '-preset', 'veryfast',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-shortest', seg]);
  const chunks = [];
  let cur = '';
  for (const ch of s.say) {
    cur += ch;
    if (/[，。；：！？]/.test(ch) && cur.length >= 8) { chunks.push(cur); cur = ''; }
    else if (cur.length >= 18) { chunks.push(cur); cur = ''; }
  }
  if (cur) chunks.push(cur);
  const totalCh = chunks.reduce((a, c) => a + c.length, 0);
  let t = t0;
  for (const c of chunks) {
    const d = dur * c.length / totalCh;
    srt.push({ i: srt.length + 1, from: t, to: t + d, text: c.trim().replace(/^[，。；：、\s]+/, '') });
    t += d;
  }
  segList.push(seg);
  t0 += dur;
  console.log(`   audio ${dur.toFixed(2)}s, total ${t0.toFixed(1)}s`);
});

function stamp(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  const ms = Math.round((s - Math.floor(s)) * 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(Math.floor(s)).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}
fs.writeFileSync(path.join(build, 'subs.srt'), srt.map(x => `${x.i}\n${stamp(x.from)} --> ${stamp(x.to)}\n${x.text}\n`).join('\n'), 'utf8');

const list = path.join(build, 'concat.txt');
fs.writeFileSync(list, segList.map(p => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
const joined = path.join(build, 'joined.mp4');
sh('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', joined]);

const outDir = OUT_DIR;
fs.mkdirSync(outDir, { recursive: true });
const final = path.join(outDir, `${SLUG}.mp4`);

const lm = sh('ffmpeg', ['-v', 'info', '-i', joined, '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-']);
const mm = String(lm.stderr).match(/\{[\s\S]*"input_i"[\s\S]*\}/);
const meas = JSON.parse(mm[0]);
const af = `loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=${meas.input_i}:measured_TP=${meas.input_tp}:measured_LRA=${meas.input_lra}:measured_thresh=${meas.input_thresh}:offset=${meas.target_offset}:linear=true,aresample=48000`;
sh('ffmpeg', ['-y', '-v', 'error', '-i', joined, '-vf',
  "subtitles=filename=subs.srt:fontsdir=.:force_style='FontName=Microsoft YaHei,FontSize=26,PrimaryColour=&H00FFFFFF,OutlineColour=&H80000000,BorderStyle=3,Outline=1,Shadow=0,MarginV=56'",
  '-af', af,
  '-c:v', 'libx264', '-crf', '19', '-preset', 'medium', '-pix_fmt', 'yuv420p',
  '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', final]);

const durF = probeDur(final);
console.log(`\n成片 ${final}\n时长 ${durF.toFixed(2)}s (${(durF / 60).toFixed(2)} min)`);
console.log(sh('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height,r_frame_rate', '-of', 'compact', final]).stdout.trim());
const loud = sh('ffmpeg', ['-v', 'info', '-i', final, '-af', 'loudnorm=I=-16:TP=-1.5:print_format=json', '-f', 'null', '-']);
const m = String(loud.stderr).match(/\{[\s\S]*"input_i"[\s\S]*\}/);
if (m) {
  const j = JSON.parse(m[0]);
  console.log(`响度 input_i=${j.input_i} input_tp=${j.input_tp} input_lra=${j.input_lra}`);
}
fs.writeFileSync(path.join(root, 'build-ok.json'), JSON.stringify({ slug: SLUG, dur: durF }, null, 2), 'utf8');
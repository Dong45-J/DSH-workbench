// 工具\剪辑\音频.mjs — 剪辑场景【音频契约】检查 / 响度实测 / 混音命令生成
// 契约：<剪辑库>\视频工作流\<项目>\工程\audio.yaml（找不到再找 <项目>\audio.yaml / audio.json）
// 用法：
//   node 音频.mjs 检查   --项目 深夜便利店
//   node 音频.mjs 测响度 --项目 深夜便利店 [--文件 <相对剪辑库或绝对路径>]
//   node 音频.mjs 混音   --项目 深夜便利店 [--原片 <成片草稿>] [--出 <输出mp4>]
//   node 剪辑.mjs 音频 检查 --项目 深夜便利店      # 集成入口（同一个实现）
// 设计口径：
//   · 只读写本机文件，不调模型、不发布、不代跑 ffmpeg（混音只出命令）
//   · 检查分两档：错误=契约不合规（exit 1）；提示=素材未落盘/密度偏高等（不影响 exit 0）
//   · 音效帧对齐铁律：|offset_frames| ≤ 2 帧（按 fps 换算秒）
//   · 交付响度：-14 LUFS ±1、真峰值 ≤ -1 dBTP（两遍 loudnorm）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..', '..');            // 12-源码照搬
const LIB = process.env.DSH_EDIT_LIB || path.join(ROOT, '剪辑库');
const WF = path.join(LIB, '视频工作流');
const OUT = path.join(LIB, '成品库');

const TRACKS = ['DX', 'SFX', 'MX', 'AMB'];
const TRACK_LABEL = { DX: '对白/配音', SFX: '音效', MX: '音乐', AMB: '环境' };
const MAX_OFFSET_FRAMES = 2;                                  // 音效帧对齐铁律
const VO_NAME_RE = /^VO-([A-Z][0-9]{2})-([0-9]{2})\.(wav|mp3|flac|m4a|ogg)$/i;
const AUDIO_EXT = /\.(wav|mp3|flac|m4a|aac|ogg|opus)$/i;

const now = () => new Date().toISOString();
function die(msg, code = 1) { console.error('✗ ' + msg); process.exit(code); }
const rd = (f) => fs.readFileSync(f, 'utf8');
const wr = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s, 'utf8'); };
const num = (v, d) => (v === undefined || v === null || v === '' ? d : Number(v));
const round = (v, n = 2) => Math.round(v * 10 ** n) / 10 ** n;

// ---------------------------------------------------------------- YAML
let _yaml = null;
function yamlLoad(text) {
  if (!_yaml) {
    try { _yaml = createRequire(path.join(ROOT, '引擎', 'package.json'))('js-yaml'); }
    catch { _yaml = false; }
  }
  if (!_yaml) throw new Error('读不到 js-yaml（引擎\\node_modules），无法解析 audio.yaml');
  return _yaml.load(text);
}

// ---------------------------------------------------------------- 路径
function args() {
  const a = process.argv.slice(2);
  const cmd = a[0] || '';
  const opts = {};
  for (let i = 1; i < a.length; i++) {
    if (!a[i].startsWith('--')) continue;
    const k = a[i].slice(2);
    opts[k] = (a[i + 1] && !a[i + 1].startsWith('--')) ? a[++i] : true;
  }
  return { cmd, opts };
}
function projDirOf(o) {
  const slug = o['项目'];
  if (!slug || slug === true) die('缺少 --项目 <名>（例：--项目 深夜便利店）');
  if (/[\\/:*?"<>|]/.test(slug)) die(`项目名不合法：${slug}`);
  const d = path.join(WF, slug);
  if (!fs.existsSync(d)) die(`项目不存在：${d}`);
  return { slug, dir: d };
}
function audioFileOf(dir) {
  for (const f of [path.join(dir, '工程', 'audio.yaml'), path.join(dir, '工程', 'audio.yml'),
    path.join(dir, 'audio.yaml'), path.join(dir, '工程', 'audio.json'), path.join(dir, 'audio.json')]) {
    if (fs.existsSync(f)) return f;
  }
  return null;
}
// 契约里的素材路径：绝对路径原样；相对路径先看项目目录，再看剪辑库根
function resolveAsset(dir, p) {
  if (!p || typeof p !== 'string') return '';
  if (path.isAbsolute(p)) return p;
  const a = path.join(dir, p);
  if (fs.existsSync(a)) return a;
  return path.join(LIB, p);
}
// 片段是否静音（无音轨 / 平均电平 ≤ -60dB 都算静音）——用来判「时间线这一镜有没有带原声」
function audioIsSilent(file) {
  if (!file || !fs.existsSync(file)) return true;
  const st = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', file], { encoding: 'latin1' });
  if (!st.stdout || !String(st.stdout).trim()) return true;
  const vo = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'latin1' });
  const txt = String(vo.stderr || '');
  const m = txt.match(/mean_volume:\s*(-?[0-9.]+)\s*dB/);
  if (!m) return false;
  return Number(m[1]) <= -60;
}
function shotIdsOf(dir) {
  const f = path.join(dir, 'shotlist.json');
  if (!fs.existsSync(f)) return null;
  try {
    const j = JSON.parse(rd(f).replace(/^\uFEFF/, ''));
    return new Set((j.shots || []).map((s) => s.shot_id).filter(Boolean));
  } catch { return null; }
}
function projectOf(dir) {
  const f = path.join(dir, 'project.json');
  if (!fs.existsSync(f)) return null;
  try { return JSON.parse(rd(f).replace(/^\uFEFF/, '')); } catch { return null; }
}

// ---------------------------------------------------------------- 载入契约
function loadContract(dir, slug) {
  const f = audioFileOf(dir);
  if (!f) die(`项目里没有音频契约：应在 ${path.join(dir, '工程', 'audio.yaml')}\n  先照 工具\\剪辑\\schemas\\audio.schema.json 立一份。`);
  let c;
  try {
    const raw = rd(f).replace(/^\uFEFF/, '');
    c = f.endsWith('.json') ? JSON.parse(raw) : yamlLoad(raw);
  } catch (e) { die(`${path.basename(f)} 解析失败：${e.message}`); }
  if (!c || typeof c !== 'object') die(`${path.basename(f)} 内容不是对象`);
  return { c, file: f, slug };
}

// ---------------------------------------------------------------- 检查
export function cmdCheck(o, quiet = false) {
  const { slug, dir } = projDirOf(o);
  const { c, file } = loadContract(dir, slug);
  const errs = [];
  const warns = [];
  const proj = projectOf(dir);
  const totalDur = num(c.duration_sec, proj?.target_duration_sec || 0);
  const fps = num(c.fps, 30);
  const shots = shotIdsOf(dir);

  if (!file.endsWith('.yaml') && !file.endsWith('.yml')) warns.push(`契约是 JSON 兜底文件（${path.basename(file)}），正式契约请落 audio.yaml`);
  if (String(c.project) !== slug) errs.push(`project 应等于目录名「${slug}」，现在是「${c.project}」`);
  if (!(totalDur > 0)) errs.push('duration_sec 必须 > 0（或让 project.json 有 target_duration_sec）');
  if (!(fps > 0)) errs.push('fps 必须 > 0');

  // ---- 四轨
  const tracks = c.tracks || {};
  for (const k of TRACKS) {
    const t = tracks[k];
    if (!t) { errs.push(`tracks 缺 ${k}（${TRACK_LABEL[k]}）`); continue; }
    if (!t.label || String(t.label).trim() === '') errs.push(`tracks.${k}.label 不能为空（一眼认轨靠它）`);
    if (t.gain_db !== undefined && (Number(t.gain_db) < -30 || Number(t.gain_db) > 12)) errs.push(`tracks.${k}.gain_db 超出 -30~12`);
  }
  for (const k of Object.keys(tracks)) if (!TRACKS.includes(k)) errs.push(`tracks 出现未知轨「${k}」（只能是 DX/SFX/MX/AMB）`);

  // ---- 配音
  const voice = Array.isArray(c.voice) ? c.voice : [];
  const seenFile = new Map();
  const missing = [];
  voice.forEach((v, i) => {
    const tag = `voice[${i}]（${v.shot || '?'}-${v.line || '?'}）`;
    if (!/^[A-Z][0-9]{2}$/.test(String(v.shot || ''))) errs.push(`${tag} shot 必须是 S01 这种格式`);
    else if (shots && !shots.has(v.shot)) errs.push(`${tag} shot「${v.shot}」不在 shotlist.json 里`);
    if (!/^[0-9]{2}$/.test(String(v.line || ''))) errs.push(`${tag} line 必须是两位数字（01、02…）`);
    if (!['dialogue', 'narration'].includes(v.kind)) errs.push(`${tag} kind 只能是 dialogue / narration`);
    if (!v.text || !String(v.text).trim()) errs.push(`${tag} text 不能为空`);
    if (!v.file) errs.push(`${tag} file 不能为空`);
    else {
      const base = path.basename(String(v.file));
      const m = VO_NAME_RE.exec(base);
      if (!m) errs.push(`${tag} 文件名不合规「${base}」：应形如 VO-${v.shot || 'S01'}-${v.line || '01'}.wav（镜号-句号，方便重录单句）`);
      else if (m[1] !== v.shot || m[2] !== v.line) errs.push(`${tag} 文件名「${base}」与 shot/line 不一致`);
      if (seenFile.has(base)) errs.push(`${tag} 文件名重复：${base}（一句一文件，别复用）`);
      seenFile.set(base, tag);
      if (!fs.existsSync(resolveAsset(dir, v.file))) missing.push(`${tag} ${v.file}`);
    }
    const st = num(v.start_sec, -1), du = num(v.duration_sec, -1);
    if (!(st >= 0)) errs.push(`${tag} start_sec 必须 ≥ 0`);
    if (!(du > 0)) errs.push(`${tag} duration_sec 必须 > 0`);
    if (st >= 0 && du > 0 && totalDur > 0 && st + du > totalDur + 0.25) errs.push(`${tag} 尾端 ${round(st + du)}s 超出片长 ${totalDur}s`);
    if (v.gain_db !== undefined && (Number(v.gain_db) < -24 || Number(v.gain_db) > 12)) errs.push(`${tag} gain_db 超出 -24~12`);
  });
  // 配音重叠（同段时间两句叠一起 → 听不清）
  const vs = voice.filter((v) => num(v.start_sec, -1) >= 0 && num(v.duration_sec, 0) > 0)
    .map((v) => ({ ...v, s: Number(v.start_sec), e: Number(v.start_sec) + Number(v.duration_sec) }))
    .sort((a, b) => a.s - b.s);
  for (let i = 1; i < vs.length; i++) {
    const ov = vs[i - 1].e - vs[i].s;
    if (ov > 0.1) warns.push(`配音重叠 ${round(ov)}s：${vs[i - 1].shot}-${vs[i - 1].line} 与 ${vs[i].shot}-${vs[i].line}（同一时刻两句会糊）`);
  }

  // ---- 音效
  const sfx = Array.isArray(c.sfx) ? c.sfx : [];
  const layers = [];
  sfx.forEach((s, i) => {
    const tag = `sfx[${i}]（${s.shot || '?'}）`;
    if (!/^[A-Z][0-9]{2}$/.test(String(s.shot || ''))) errs.push(`${tag} shot 格式不对`);
    else if (shots && !shots.has(s.shot)) errs.push(`${tag} shot「${s.shot}」不在 shotlist.json 里`);
    if (!s.asset) errs.push(`${tag} asset 不能为空`);
    else if (!fs.existsSync(resolveAsset(dir, s.asset))) missing.push(`${tag} ${s.asset}`);
    const off = num(s.offset_frames, 0);
    if (Math.abs(off) > MAX_OFFSET_FRAMES) errs.push(`${tag} offset_frames=${off} 超过 ±${MAX_OFFSET_FRAMES} 帧（帧对齐铁律，≈${Math.round(MAX_OFFSET_FRAMES / fps * 1000)}ms）`);
    const at = num(s.at_sec, -1);
    if (!(at >= 0)) errs.push(`${tag} at_sec 必须 ≥ 0`);
    else {
      const real = at + off / fps;
      if (totalDur > 0 && real > totalDur) errs.push(`${tag} 落点 ${round(real)}s 超出片长`);
      layers.push({ s: real, tag, e: real + 1.5 });
    }
    if (s.gain_db !== undefined && (Number(s.gain_db) < -30 || Number(s.gain_db) > 12)) errs.push(`${tag} gain_db 超出 -30~12`);
  });
  // 同一时刻 ≤3 层（音效铁律）
  layers.forEach((l) => {
    const n = layers.filter((x) => x.s <= l.s && x.e >= l.s).length;
    if (n > 3) warns.push(`音效层数 ${n} @ ${round(l.s)}s（${l.tag} 附近）——同一时刻最多 3 层，多了糊成噪音`);
  });

  // ---- BGM
  const bgm = c.bgm;
  if (!bgm) warns.push('没有 bgm 段：片子会干（若要留白请显式写背景说明）');
  else {
    if (!bgm.file) errs.push('bgm.file 不能为空');
    else if (!AUDIO_EXT.test(String(bgm.file))) errs.push(`bgm.file 不像音频文件：${bgm.file}`);
    else if (!fs.existsSync(resolveAsset(dir, bgm.file))) missing.push(`bgm ${bgm.file}`);
    const bpm = num(bgm.bpm, 0);
    if (!(bpm >= 50 && bpm <= 200)) errs.push(`bgm.bpm=${bgm.bpm} 超出 50~200（短片常用 90–120）`);
    if (bgm.section && !['intro', 'verse', 'build', 'drop', 'outro'].includes(bgm.section)) errs.push(`bgm.section 只能是 intro/verse/build/drop/outro`);
    if (bgm.gain_db !== undefined && (Number(bgm.gain_db) < -40 || Number(bgm.gain_db) > 12)) errs.push('bgm.gain_db 超出 -40~12');
    const duck = bgm.duck || {};
    if (duck.mode && !['sidechain', 'volume'].includes(duck.mode)) errs.push('bgm.duck.mode 只能是 sidechain / volume');
    if (duck.threshold_db !== undefined && (Number(duck.threshold_db) < -40 || Number(duck.threshold_db) > -5)) errs.push('duck.threshold_db 超出 -40~-5（常用 -18）');
    if (duck.ratio !== undefined && (Number(duck.ratio) < 1.5 || Number(duck.ratio) > 10)) errs.push('duck.ratio 超出 1.5~10（常用 3）');
    if (duck.attack_ms !== undefined && (Number(duck.attack_ms) < 1 || Number(duck.attack_ms) > 30)) errs.push('duck.attack_ms 超出 1~30（常用 10）');
    if (duck.release_ms !== undefined && (Number(duck.release_ms) < 50 || Number(duck.release_ms) > 600)) errs.push('duck.release_ms 超出 50~600（常用 200）');
    if (duck.drop_db !== undefined && (Number(duck.drop_db) < 3 || Number(duck.drop_db) > 15)) errs.push('duck.drop_db 超出 3~15（人声段常用 6–9）');
    (bgm.segments || []).forEach((sg, i) => {
      const a = num(sg.start_sec, -1), b = num(sg.end_sec, -1);
      if (!(a >= 0) || !(b > a)) errs.push(`bgm.segments[${i}] 区间不合法（要求 0 ≤ start < end）`);
      if (totalDur > 0 && b > totalDur + 0.25) errs.push(`bgm.segments[${i}] 超出片长`);
    });
  }

  // ---- 环境
  (c.amb || []).forEach((a, i) => {
    const tag = `amb[${i}]`;
    if (!a.file) errs.push(`${tag} file 不能为空`);
    else if (!fs.existsSync(resolveAsset(dir, a.file))) missing.push(`${tag} ${a.file}`);
    const s = num(a.start_sec, -1), e = num(a.end_sec, -1);
    if (!(s >= 0) || !(e > s)) errs.push(`${tag} 区间不合法（要求 0 ≤ start < end）`);
    if (totalDur > 0 && e > totalDur + 0.25) errs.push(`${tag} 超出片长`);
  });

  // ---- 口型（lipsync）与配乐（music）：T-051 追加，两段都按「先配音、后口型、再配乐卡点」的顺序校验
  const ORDER = ['配音定稿', '口型', '配乐卡点'];
  if (c.order !== undefined) {
    const got = Array.isArray(c.order) ? c.order.map(String) : [String(c.order)];
    if (got.join('>') !== ORDER.join('>')) errs.push(`order 必须写死为「${ORDER.join(' → ')}」，现在是「${got.join('>')}」（顺序反了必返工）`);
  } else warns.push('契约没有 order 段：建议显式写 order: [配音定稿, 口型, 配乐卡点]（防止下次反过来做）');

  const voiceBases = new Set(voice.map((v) => path.basename(String(v.file || ''))));
  const lipsync = Array.isArray(c.lipsync) ? c.lipsync : [];
  const LIPSYNC_TOOLS = ['latentsync-1.5', 'latentsync-1.6'];
  lipsync.forEach((l, i) => {
    const tag = `lipsync[${i}]（${l.id || l.shot || '?'}）`;
    if (!/^[A-Z][0-9]{2}$/.test(String(l.shot || ''))) errs.push(`${tag} shot 必须是 S01 这种格式`);
    else if (shots && !shots.has(l.shot)) errs.push(`${tag} shot「${l.shot}」不在 shotlist.json 里`);
    if (!l.src) errs.push(`${tag} src 不能为空（要指向定稿 take）`);
    else if (!fs.existsSync(resolveAsset(dir, l.src))) warns.push(`${tag} src 未落盘：${l.src}`);
    if (!l.audio) errs.push(`${tag} audio 不能为空（指向配音定稿文件）`);
    else {
      const base = path.basename(String(l.audio));
      if (!voiceBases.has(base)) errs.push(`${tag} audio「${base}」不在 voice[] 里（口型只能对已定稿的配音做）`);
      if (!fs.existsSync(resolveAsset(dir, l.audio))) warns.push(`${tag} audio 未落盘：${l.audio}`);
    }
    if (l.tool !== undefined && !LIPSYNC_TOOLS.includes(String(l.tool))) errs.push(`${tag} tool 只能是 ${LIPSYNC_TOOLS.join(' / ')}`);
    if (l.guidance !== undefined && (Number(l.guidance) < 1 || Number(l.guidance) > 3)) errs.push(`${tag} guidance 超出 1.0~3.0（抖动时先降 guidance，别加 steps）`);
    if (l.steps !== undefined && (Number(l.steps) < 20 || Number(l.steps) > 50)) errs.push(`${tag} steps 超出 20~50`);
    if (l.sync_conf !== undefined && l.sync_conf !== null && Number(l.sync_conf) < 3) warns.push(`${tag} sync_conf=${l.sync_conf} < 3（不合格，建议人工逐帧看齿/下巴/边缘）`);
    if (!l.out) errs.push(`${tag} out 不能为空（口型成片要落在工程里）`);
    // 铁律：配音改了口型就过期 —— audio 比 out 新就报
    const outP = l.out ? resolveAsset(dir, l.out) : '';
    const audP = l.audio ? resolveAsset(dir, l.audio) : '';
    if (outP && audP && fs.existsSync(outP) && fs.existsSync(audP)) {
      const dt = fs.statSync(audP).mtimeMs - fs.statSync(outP).mtimeMs;
      if (dt > 1000) errs.push(`${tag} 配音已改（${path.basename(audP)} 比 ${path.basename(outP)} 新 ${Math.round(dt / 60000)} 分钟），口型过期——重跑口型`);
    } else if (outP && !fs.existsSync(outP) && l.sync_conf === null) {
      warns.push(`${tag} 口型还没跑（out 不存在、sync_conf=null）：按 order 先定稿配音再跑`);
    }
  });

  // 口型片段自带配音音轨：若它同时被 timeline.json 当画面源，混音再把同一句 voice 叠上去就是双声
  const tlP = path.join(dir, 'timeline.json');
  if (lipsync.length && voice.length && fs.existsSync(tlP)) {
    try {
      const tl = JSON.parse(fs.readFileSync(tlP, 'utf8'));
      const clips = (tl.tracks && tl.tracks.video) || [];
      const srcBases = new Set(clips.map((v) => path.basename(String(v.source || ''))));
      const srcShots = new Set(clips.map((v) => String(v.source_shot_id || '')));
      lipsync.forEach((l, i) => {
        const outBase = path.basename(String(l.out || ''));
        const hit = (outBase && srcBases.has(outBase)) || (l.shot && srcShots.has(String(l.shot)));
        if (!hit) return;
        const base = path.basename(String(l.audio || ''));
        if (voiceBases.has(base)) {
          const clip = clips.find((v) => path.basename(String(v.source || '')) === outBase) || clips.find((v) => String(v.source_shot_id || '') === String(l.shot));
          const clipAbs = clip ? resolveAsset(dir, String(clip.source || '')) : '';
          if (audioIsSilent(clipAbs)) return;   // 时间线用的是静音版 → 不会叠两次，不报
          warns.push(`lipsync[${i}]（${l.id || l.shot || '?'}） 这条口型片自带「${base}」的音轨，时间线这一镜用的又是口型片（或其转码版）→ 混音会把这句配音叠两次；要么用静音版进时间线，要么混音前删掉这句 voice`);
        }
      });
    } catch (e) { console.error("[降级] 工具/剪辑/音频.mjs:304：" + ((e && e.message) || e)) }
  }
  const music = Array.isArray(c.music) ? c.music : [];
  const MUSIC_SRC = ['ace-step', '曲库'];
  music.forEach((m, i) => {
    const tag = `music[${i}]（${m.id || '?'}）`;
    if (!m.id) errs.push(`${tag} id 不能为空`);
    if (!MUSIC_SRC.includes(String(m.source))) errs.push(`${tag} source 只能是 ${MUSIC_SRC.join(' / ')}`);
    if (String(m.source) === 'ace-step') {
      if (!m.prompt || !String(m.prompt).trim()) errs.push(`${tag} source=ace-step 时 prompt 必填（生成描述）`);
      if (!m.license || !/AI|生成/i.test(String(m.license))) errs.push(`${tag} AI 生成的配乐必须在 license 里披露（含「AI 生成」字样）`);
    }
    if (m.bpm !== undefined && !(Number(m.bpm) >= 50 && Number(m.bpm) <= 200)) errs.push(`${tag} bpm 超出 50~200`);
    if (!Array.isArray(m.sections) || m.sections.length === 0) errs.push(`${tag} sections 至少要一段（卡点靠段落区间对）`);
    else m.sections.forEach((sg, j) => {
      const a = num(sg.start_sec, -1), b = num(sg.end_sec, -1);
      if (!(a >= 0) || !(b > a)) errs.push(`${tag} sections[${j}] 区间不合法（要求 0 ≤ start < end）`);
      if (totalDur > 0 && b > totalDur + 0.25) errs.push(`${tag} sections[${j}] 超出片长`);
    });
    if (m.file && !fs.existsSync(resolveAsset(dir, m.file))) warns.push(`${tag} file 未落盘：${m.file}`);
  });

  // ---- 响度
  const L = c.loudness || {};
  const tgt = num(L.target_lufs, NaN), tp = num(L.true_peak_db, NaN), lra = num(L.lra, 11);
  if (!Number.isFinite(tgt) || tgt < -20 || tgt > -8) errs.push('loudness.target_lufs 必须是 -20~-8（平台通用 -14）');
  if (!Number.isFinite(tp) || tp < -3 || tp > 0) errs.push('loudness.true_peak_db 必须是 -3~0（通用 -1）');
  if (lra < 5 || lra > 20) errs.push('loudness.lra 超出 5~20（通用 11）');
  if (L.tolerance_lu !== undefined && (Number(L.tolerance_lu) < 0.5 || Number(L.tolerance_lu) > 2)) errs.push('loudness.tolerance_lu 超出 0.5~2');

  if (missing.length) warns.push(`素材未落盘 ${missing.length} 个：` + missing.join('；'));

  if (!quiet) {
    console.log(`音频契约  ${slug}  ${path.relative(LIB, file)}`);
    console.log(`  片长 ${totalDur}s · ${fps}fps · 配音 ${voice.length} 句（DX）· 音效 ${sfx.length} 个（SFX）· BGM ${bgm ? (bgm.bpm + ' BPM') : '无'}（MX）· 环境 ${(c.amb || []).length} 段（AMB）`);
    console.log(`  目标响度 ${tgt} LUFS · 真峰值 ≤ ${tp} dBTP · LRA ${lra}`);
    if (errs.length) {
      console.log(`✗ 契约错误 ${errs.length} 项：`);
      errs.forEach((e) => console.log('  · ' + e));
    } else console.log('✓ 契约合规（字段/引用/命名/帧对齐/响度区间都过）');
    if (warns.length) {
      console.log(`⚠ 提示 ${warns.length} 项：`);
      warns.forEach((w) => console.log('  · ' + w));
    }
  }
  if (!quiet && errs.length) process.exitCode = 1;
  return { errs, warns, c, dir, slug, file, totalDur, fps };
}

// ---------------------------------------------------------------- 测响度
function findAudioTarget(dir, o) {
  if (o['文件'] && o['文件'] !== true) return resolveAsset(dir, o['文件']);
  const cands = [
    path.join(OUT, '成片', `${path.basename(dir)}-audio.mp4`),
    path.join(OUT, '成片', `${path.basename(dir)}-mix.mp4`),
    path.join(OUT, '成片', `${path.basename(dir)}-draft.mp4`),
  ];
  for (const f of cands) if (fs.existsSync(f)) return f;
  return '';
}
export function cmdMeasure(o) {
  const { slug, dir } = projDirOf(o);
  const { c } = loadContract(dir, slug);
  const target = findAudioTarget(dir, o);
  if (!target) die('没找到要测的文件：用 --文件 <mp4|wav> 指定（默认找 成品库\\成片\\<项目>-audio.mp4 / -mix.mp4 / -draft.mp4）');
  if (!fs.existsSync(target)) die(`文件不存在：${target}`);
  const L = c.loudness || {};
  const tgt = num(L.target_lufs, -14), tp = num(L.true_peak_db, -1), lra = num(L.lra, 11);
  const tol = num(L.tolerance_lu, 1);
  const probe = `loudnorm=I=${tgt}:TP=${tp}:LRA=${lra}:print_format=json`;
  let err = '';
  try {
    // loudnorm 的 JSON 走 stderr，成功时 exit=0 也可能有内容——所以两种都收
    const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', target, '-map', '0:a:0', '-af', probe, '-f', 'null', '-'], { encoding: 'utf8' });
    err = `${r.stdout || ''}\n${r.stderr || ''}`;
    if (r.error) err += '\n' + String(r.error.message || r.error);
  } catch (e) { err = String(e.stderr || e.message || ''); }
  const m = err.match(/\{[\s\S]*"input_i"[\s\S]*\}/);
  if (!m) die(`ffmpeg 没吐 loudnorm JSON（文件有音轨吗？）\n${err.slice(-800)}`);
  const j = JSON.parse(m[0]);
  const mi = Number(j.input_i), mtp = Number(j.input_tp), mlra = Number(j.input_lra);
  const okI = Math.abs(mi - tgt) <= tol, okTP = mtp <= tp;
  const res = {
    at: now(), project: slug, file: path.relative(LIB, target).replace(/\\/g, '/'),
    target_lufs: tgt, true_peak_db: tp, lra,
    measured_I: mi, measured_TP: mtp, measured_LRA: mlra,
    measured_thresh: Number(j.input_thresh), offset: Number(j.target_offset),
    pass: okI && okTP,
  };
  wr(path.join(dir, '工程', `响度-${slug}.json`), JSON.stringify(res, null, 2) + '\n');
  console.log(`响度实测  ${slug}  ${res.file}`);
  console.log(`  综合响度 ${mi.toFixed(2)} LUFS（目标 ${tgt} ± ${tol}）→ ${okI ? '✓' : '✗'}`);
  console.log(`  真峰值   ${mtp.toFixed(2)} dBTP（要求 ≤ ${tp}）→ ${okTP ? '✓' : '✗'}`);
  console.log(`  响度范围 ${mlra.toFixed(2)} LU · 门限 ${Number(j.input_thresh).toFixed(2)} · 偏移 ${Number(j.target_offset).toFixed(2)}`);
  console.log(`  结论：${res.pass ? '✓ 达标' : '✗ 不达标，需按第二遍参数重导'}`);
  if (!res.pass) {
    console.log('  第二遍（带 measured_* 参数）：');
    console.log(`  ffmpeg -y -i "${target}" -af loudnorm=I=${tgt}:TP=${tp}:LRA=${lra}:measured_I=${mi}:measured_TP=${mtp}:measured_LRA=${mlra}:measured_thresh=${Number(j.input_thresh)}:offset=${Number(j.target_offset)}:print_format=summary -c:v copy "${target.replace(/\.mp4$/i, '-norm.mp4')}"`);
  }
  console.log(`  记录：${path.join(dir, '工程', `响度-${slug}.json`)}`);
  return res;
}

// ---------------------------------------------------------------- 出混音命令
const db2lin = (db) => round(10 ** (Number(db) / 20), 6);
const f2 = (x) => (Math.round(Number(x) * 1000) / 1000).toString();
function cmdMix(o) {
  const { slug, dir } = projDirOf(o);
  const chk = cmdCheck(o, true);
  if (chk.errs.length) {
    console.log(`✗ 契约有 ${chk.errs.length} 项错误，不能出混音命令：`);
    chk.errs.forEach((e) => console.log('  · ' + e));
    process.exit(1);
  }
  const { c, totalDur, fps } = chk;
  const voice = Array.isArray(c.voice) ? c.voice : [];
  const sfx = Array.isArray(c.sfx) ? c.sfx : [];
  const amb = Array.isArray(c.amb) ? c.amb : [];
  const bgm = c.bgm || null;
  const L = c.loudness || {};
  const tgt = num(L.target_lufs, -14), tp = num(L.true_peak_db, -1), lra = num(L.lra, 11);

  const proj = path.join(dir, '工程');
  fs.mkdirSync(proj, { recursive: true });
  const draft = (o['原片'] && o['原片'] !== true)
    ? resolveAsset(dir, o['原片'])
    : (() => {
      // 混音输入必须是「有画面、没混过音」的底片：-draft/-base/-cut 优先，绝不能用 -audio/-mix 自己
      const base = path.join(OUT, '成片');
      const cands = [`${slug}-draft.mp4`, `${slug}-base.mp4`, `${slug}-cut.mp4`]
        .map((n) => path.join(base, n)).filter((f) => fs.existsSync(f));
      if (cands.length) return cands[0];
      const d0 = path.join(proj, '_draft');
      if (fs.existsSync(d0)) {
        const vids = fs.readdirSync(d0).filter((n) => /\.mp4$/i.test(n)).sort();
        if (vids.length) return path.join(d0, vids[0]);
      }
      return path.join(proj, '_draft', 'S01.mp4');
    })();
  const outMp4 = (o['出'] && o['出'] !== true)
    ? resolveAsset(dir, o['出'])
    : path.join(OUT, '成片', `${slug}-audio.mp4`);

  // 输入表：0=原片，其后按 配音→音效→BGM→环境
  const inputs = [draft];
  const idx = { voice: [], sfx: [], amb: [], bgm: -1 };
  voice.forEach((v) => { inputs.push(resolveAsset(dir, v.file)); idx.voice.push(inputs.length - 1); });
  sfx.forEach((s) => { inputs.push(resolveAsset(dir, s.asset)); idx.sfx.push(inputs.length - 1); });
  if (bgm) { inputs.push(resolveAsset(dir, bgm.file)); idx.bgm = inputs.length - 1; }
  amb.forEach((a) => { inputs.push(resolveAsset(dir, a.file)); idx.amb.push(inputs.length - 1); });

  const missing = inputs.filter((f) => !fs.existsSync(f));
  const fl = [];                                        // filter 链
  const rate = 48000;
  const dxGain = num(c.tracks?.DX?.gain_db, 0);
  fl.push(`[0:a]aresample=${rate},volume=${dxGain}dB[dxbase]`);

  // 配音：一句一条 adelay
  voice.forEach((v, i) => {
    const ms = Math.round(Number(v.start_sec) * 1000);
    const g = num(v.gain_db, 0);
    fl.push(`[${idx.voice[i]}:a]aresample=${rate},adelay=${ms}|${ms},volume=${g}dB[v${i + 1}]`);
  });
  const voParts = voice.map((_, i) => `[v${i + 1}]`).join('');
  const dxIn = voice.length ? `${voParts}amix=inputs=${voice.length}:normalize=0[vo];[dxbase][vo]amix=inputs=2:normalize=0[dx]` : '[dxbase]anull[dx]';
  fl.push(dxIn);

  // 音效：at_sec + offset_frames/fps
  sfx.forEach((s, i) => {
    const t = Number(s.at_sec) + Number(s.offset_frames || 0) / fps;
    const ms = Math.max(0, Math.round(t * 1000));
    fl.push(`[${idx.sfx[i]}:a]aresample=${rate},adelay=${ms}|${ms},volume=${num(s.gain_db, -6)}dB[s${i + 1}]`);
  });
  const sfxParts = sfx.map((_, i) => `[s${i + 1}]`).join('');
  if (sfx.length) fl.push(`${sfxParts}amix=inputs=${sfx.length}:normalize=0[sfx]`);

  // 环境
  amb.forEach((a, i) => {
    const st = num(a.start_sec, 0), du = Number(a.end_sec) - st;
    fl.push(`[${idx.amb[i]}:a]aresample=${rate},atrim=${f2(st)}:${f2(Number(a.end_sec))},asetpts=PTS-STARTPTS,volume=${num(a.gain_db, -18)}dB[a${i + 1}]`);
  });
  const ambParts = amb.map((_, i) => `[a${i + 1}]`).join('');

  // BGM：侧链压缩（推荐）/ 分段音量
  let bgTag = '';
  if (bgm) {
    const bgGain = num(bgm.gain_db, -12);
    const start = num(bgm.start_sec, 0), end = num(bgm.end_sec, totalDur);
    // 段落音量是「相对全局 gain」的增量，避免和 bgGain 叠加两次；顺带补淡入淡出
    const segs = (bgm.segments || []).map((sg) => {
      const d = num(sg.gain_db, bgGain) - bgGain;
      const parts = [];
      if (Math.abs(d) > 0.05) parts.push(`volume=${d}dB:enable='between(t,${f2(sg.start_sec)},${f2(sg.end_sec)})'`);
      if (num(sg.fade_in_sec, 0) > 0) parts.push(`afade=t=in:st=${f2(sg.start_sec)}:d=${f2(sg.fade_in_sec)}`);
      if (num(sg.fade_out_sec, 0) > 0) parts.push(`afade=t=out:st=${f2(Number(sg.end_sec) - num(sg.fade_out_sec, 0))}:d=${f2(sg.fade_out_sec)}`);
      return parts.filter(Boolean).join(',');
    }).filter(Boolean);
    const duck = bgm.duck || {};
    const pre = [`[${idx.bgm}:a]aresample=${rate}`, `atrim=${f2(start)}:${f2(end)}`, 'asetpts=PTS-STARTPTS', `volume=${bgGain}dB`, ...segs].join(',');
    if ((duck.mode || 'sidechain') === 'sidechain') {
      fl.push(`${pre}[bgraw]`);
      fl.push('[dx]asplit=2[dxa][dxb]');
      fl.push(`[bgraw][dxb]sidechaincompress=threshold=${db2lin(num(duck.threshold_db, -18))}:ratio=${num(duck.ratio, 3)}:attack=${num(duck.attack_ms, 10)}:release=${num(duck.release_ms, 200)}:level_sc=1[bgduck]`);
      bgTag = '[bgduck]';
    } else {
      fl.push('[dx]asplit=2[dxa][dxb]');
      const drop = num(duck.drop_db, 8);
      const vols = voice.map((v) => `volume=-${drop}dB:enable='between(t,${f2(Number(v.start_sec))},${f2(Number(v.start_sec) + Number(v.duration_sec))})'`);
      fl.push(`${pre},${vols.join(',')}[bgduck]`);
      bgTag = '[bgduck]';
    }
  } else {
    // 没有 BGM 就不需要给侧链拆分 dx，否则 dxb 悬空（ffmpeg: Filter 'asplit' has output 0 unconnected）
  }

  const mixParts = [bgTag ? '[dxa]' : '[dx]'];
  if (bgTag) mixParts.push(bgTag);
  if (sfx.length) mixParts.push('[sfx]');
  if (amb.length) mixParts.push(ambParts);
  // 母带前先压一道：把配音的尖峰收一收，让「响度 -14 / 峰值 -1」这对约束能同时满足
  fl.push(`${mixParts.join('')}amix=inputs=${mixParts.length}:normalize=0,acompressor=threshold=0.08:ratio=4:attack=5:release=150:makeup=3.2,alimiter=limit=0.7:level=disabled,apad=whole_dur=${f2(totalDur)}[mixpre]`);
  // 到 [mixpre] 为止另存一份：--跑 时先出这版 wav 做 loudnorm 量测（两遍法）
  const flPre = [...fl];
  // 单遍命令用偏置法：先压密度 → loudnorm 冲到「目标+0.8」→ 回收 0.8dB → 出口限幅
  const lnI = round(tgt + 0.8, 2), lnTP = round(tp - 0.3, 2), limLin = db2lin(round(tp - 0.3, 2));
  fl.push(`[mixpre]acompressor=threshold=0.08:ratio=4:attack=8:release=180,loudnorm=I=${lnI}:TP=${lnTP}:LRA=${lra}:print_format=summary,volume=-0.8dB,alimiter=limit=${limLin}:level=disabled[mixl]`);

  const q = (s) => `"${String(s).replace(/\\/g, '/')}"`;
  const cmdLines = [
    `@echo off`,
    `chcp 65001 >nul`,
    `rem 剪辑场景 · ${slug} · 音频混音（音频.mjs 生成，${now()}）`,
    `rem 顺序：DX 先定 → 补 SFX → 铺 MX/AMB；BGM 走 ${bgm ? (bgm.duck?.mode || 'sidechain') : '无'} ducking；出口做两遍 loudnorm`,
    `rem 响度目标 ${tgt} LUFS / TP ${tp} dBTP / LRA ${lra}`,
    missing.length ? `rem ⚠ 缺素材 ${missing.length} 个（跑之前先补齐）：` : `rem 素材齐`,
    ...missing.map((f) => `rem   · ${path.relative(LIB, f).replace(/\\/g, '/')}`),
    `set "OUT=${outMp4}"`,
    ``,
    // 单行长命令：cmd 的 ^ 续行在引号内不生效，拆行会把 filter_complex 撕成多个参数
    `ffmpeg -y ${inputs.map((f) => `-i ${q(f)}`).join(' ')} -filter_complex "${fl.join(';')}" -map 0:v -map "[mixl]" -c:v copy -map_metadata 0 -c:a aac -b:a 192k -movflags +faststart "%OUT%"`,
    ``,
    `rem ---- 2) 导出后测响度（应为 ${tgt}±1 LUFS、TP ≤ ${tp}）----`,
    `rem node 工具\\剪辑\\剪辑.mjs 音频 测响度 --项目 ${slug} --文件 "%OUT%"`,
    `rem ---- 3) 不达标时第二遍（用 响度-${slug}.json 里的 measured_* 重跑）----`,
    `rem ffmpeg -y -i "%OUT%" -af loudnorm=I=${tgt}:TP=${tp}:LRA=${lra}:measured_I=<占位>:measured_TP=<占位>:measured_LRA=<占位>:measured_thresh=<占位>:offset=<占位> -c:v copy "%OUT%"`,
  ];
  const fMix = path.join(proj, `ffmpeg-音频-${slug}.txt`);
  wr(fMix, cmdLines.join('\r\n') + '\r\n');

  // 人读的音频清单（台账用）
  const md = [
    `# ${slug} · 音频清单`,
    ``,
    `> 由 工具\\剪辑\\音频.mjs 生成 ${now()}；契约 ${path.relative(LIB, audioFileOf(dir)).replace(/\\/g, '/')}`,
    ``,
    `| 轨 | 内容 | 数量 |`,
    `|---|---|---|`,
    `| DX 对白/配音 | 台词 ${voice.filter((v) => v.kind === 'dialogue').length} · 旁白 ${voice.filter((v) => v.kind === 'narration').length} | ${voice.length} |`,
    `| SFX 音效 | 帧对齐 ±${MAX_OFFSET_FRAMES} 帧内 | ${sfx.length} |`,
    `| MX 音乐 | ${bgm ? `${bgm.bpm} BPM · ${bgm.section || '-'} · duck ${bgm.duck?.mode || 'sidechain'}` : '无'} | ${bgm ? 1 : 0} |`,
    `| AMB 环境 | 底噪单独一条 | ${amb.length} |`,
    ``,
    `出口：${tgt} LUFS / TP ≤ ${tp} / LRA ${lra}　混音命令：${path.relative(LIB, fMix).replace(/\\/g, '/')}`,
    missing.length ? `\n⚠ 缺素材：\n` + missing.map((f) => `- ${path.relative(LIB, f).replace(/\\/g, '/')}`).join('\n') : '',
  ].join('\n');
  const fMd = path.join(proj, `音频清单-${slug}.md`);
  wr(fMd, md + '\n');

  console.log(`✓ 混音命令已生成  ${fMix}`);
  console.log(`  原片      ${path.relative(LIB, draft)}`);
  console.log(`  输出      ${path.relative(LIB, outMp4)}`);
  console.log(`  输入      ${inputs.length} 路（配音 ${voice.length} / 音效 ${sfx.length} / BGM ${bgm ? 1 : 0} / 环境 ${amb.length}）`);
  console.log(`  filter     ${fl.length} 段；出口 loudnorm I=${tgt} TP=${tp} LRA=${lra}`);
  if (missing.length) console.log(`  ⚠ 缺素材 ${missing.length} 个（命令里已 rem 标出）`);
  console.log(`  音频清单  ${fMd}`);
  console.log('  只生成命令，未代跑 ffmpeg；加 --跑 才走两遍法真渲染并测响度。');
  if (o['跑'] && o['跑'] !== 'false') return runMix(o, { slug, dir, draft, outMp4, inputs, flPre, tgt, tp, lra, missing });
  return { fMix, fMd, missing };
}

// --跑：两遍法真渲染。1) 混到 wav（到 [mixpre]） 2) 量测 3) 线性 loudnorm + 出口限幅出片
function runMix(o, ctx) {
  const { slug, dir, draft, outMp4, inputs, flPre, tgt, tp, lra, missing } = ctx;
  if (missing.length) die(`缺素材 ${missing.length} 个，补齐再 --跑：\n  · ${missing.map((f) => path.relative(LIB, f)).join('\n  · ')}`);
  const proj = path.join(dir, '工程');
  const tmpWav = path.join(proj, `_mix-${slug}.wav`);
  const run = (args, what) => {
    const r = spawnSync('ffmpeg', ['-y', '-v', 'error', ...args], { encoding: 'utf8' });
    if (r.status !== 0) die(`${what} 失败：\n${(r.stderr || r.error?.message || '').slice(-700)}`);
  };
  console.log('\n▶ 第一遍：混到 wav 并量测');
  run([...inputs.flatMap((f) => ['-i', f]), '-filter_complex', flPre.join(';'), '-map', '[mixpre]', '-ar', '48000', '-ac', '2', tmpWav], '混音');
  const a = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', tmpWav, '-af', `loudnorm=I=${tgt}:TP=${tp}:LRA=${lra}:print_format=json`, '-f', 'null', '-'], { encoding: 'utf8' });
  const blob = `${a.stdout || ''}\n${a.stderr || ''}`;
  const jm = blob.match(/\{[\s\S]*?"input_i"[\s\S]*?\}/);
  if (!jm) die(`量测失败：loudnorm 没吐 JSON\n${blob.slice(-600)}`);
  const j = JSON.parse(jm[0]);
  console.log(`  measured  I=${j.input_i} TP=${j.input_tp} LRA=${j.input_lra} thresh=${j.input_thresh}`);
  // 静态增益法：按量测差值给统一增益，再把峰值压到 TP 以下。
  // 不用 loudnorm 线性二遍——稀疏素材上它会把增益抬得过大，人声被限幅压扁。
  let gain = round(tgt - Number(j.input_i), 2);
  const peakAfter = Number(j.input_tp) + gain;
  if (peakAfter > tp - 0.2) gain = round(gain - (peakAfter - (tp - 0.2)), 2);
  console.log(`▶ 第二遍：静态增益 ${gain >= 0 ? '+' : ''}${gain} dB（量测 I=${j.input_i} TP=${j.input_tp}）`);
  const af = `volume=${gain}dB,alimiter=limit=${db2lin(round(tp - 0.2, 2))}:level=disabled`;
  run(['-i', draft, '-i', tmpWav, '-filter_complex', `[1:a]${af}[mix]`, '-map', '0:v', '-map', '[mix]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', outMp4], '二遍渲染');
  try { fs.unlinkSync(tmpWav); } catch (e) { console.error("[降级] 工具/剪辑/音频.mjs:610：" + ((e && e.message) || e)) }
  console.log(`✓ 出片 ${path.relative(LIB, outMp4)}`);
  return cmdMeasure({ ...o, 文件: outMp4 });
}

// ---------------------------------------------------------------- 集成入口
export function audioMain(o) {
  // 兼容两种写法：node 音频.mjs 检查 --项目 X / node 剪辑.mjs 音频 检查 --项目 X
  // （剪辑.mjs 的 args() 只收 -- 选项，裸动作词会丢，这里从 argv 位置参数里补读）
  const pos = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const act = ['检查', '测响度', '混音'].find((k) => o[k] || pos.includes(k));
  if (act === '检查') return cmdCheck(o);
  if (act === '测响度') return cmdMeasure(o);
  if (act === '混音') return cmdMix(o);
  die('音频子命令要带动作：检查 / 测响度 / 混音（例：node 剪辑.mjs 音频 检查 --项目 深夜便利店）');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const { cmd, opts } = args();
  if (!['检查', '测响度', '混音'].includes(cmd)) {
    console.log('音频.mjs — 剪辑场景音频契约\n');
    console.log('  node 音频.mjs 检查   --项目 <名>');
    console.log('  node 音频.mjs 测响度 --项目 <名> [--文件 <mp4|wav>]');
    console.log('  node 音频.mjs 混音   --项目 <名> [--原片 <草稿mp4>] [--出 <输出mp4>]');
    console.log('  也支持：node 剪辑.mjs 音频 检查 --项目 <名>');
    process.exit(0);
  }
  try {
    if (cmd === '检查') cmdCheck(opts);
    else if (cmd === '测响度') cmdMeasure(opts);
    else cmdMix(opts);
  } catch (e) { die(e.message); }
}
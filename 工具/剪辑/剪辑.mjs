// 工具\剪辑\剪辑.mjs — 剪辑场景阶段门工作流（P0 想法 → P1 故事 → P2 分镜 → P3 资产 → P4 生成 → P5 时间线）
// 用法：
//   node 剪辑.mjs init   --项目 <名> [--标题 标题] [--时长 30] [--风格 都市温情] [--画幅 9:16] [--受众 短视频用户] [--语言 中文]
//   node 剪辑.mjs 校验   --项目 <名>
//   node 剪辑.mjs 推进   --项目 <名> --阶段 P2 [--确认] [--备注 说明]
//   node 剪辑.mjs 确认   --项目 <名> [--备注 说明]
//   node 剪辑.mjs 导出   --项目 <名> [--终版]（默认出 720p 草稿；--终版 出 1080p/crf18/aac192k）
//   node 剪辑.mjs 清单   --项目 <名>
// 数据：剪辑库\视频工作流\<项目>\{project,story,shotlist,assets,jobs,timeline}.json + events.jsonl
// 产出：工程\ffmpeg-<项目>.txt、工程\concat-<项目>.txt、成品库\字幕\<项目>.srt
// 只读写本机文件；不调模型、不发布、不代跑 ffmpeg（导出只给命令）。
// 路径：默认按脚本位置推 源码根\剪辑库；可用 DSH_EDIT_LIB 覆盖剪辑库根。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { audioMain } from './音频.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..', '..');                       // 12-源码照搬
const LIB = process.env.DSH_EDIT_LIB || path.join(ROOT, '剪辑库');
const ANIMATIC = path.join(__dirname, '分镜卡.mjs');                     // 预演调它 --跑
const WF = path.join(LIB, '视频工作流');
const OUT = path.join(LIB, '成品库');
const STAGES = ['P0', 'P1', 'P2', 'P3', 'P4', 'P5'];
const STAGE_FILE = { P0: 'project.json', P1: 'story.json', P2: 'shotlist.json', P3: 'assets.json', P4: 'jobs.json', P5: 'timeline.json' };
const GATED = new Set(['P1', 'P2', 'P3']);                              // 必须宿主确认才前进

const now = () => new Date().toISOString();

function die(msg, code = 1) { console.error('✗ ' + msg); process.exit(code); }
const rd = (f) => fs.readFileSync(f, 'utf8');
function rdJson(f) {
  try { return JSON.parse(rd(f).replace(/^\uFEFF/, '')); }
  catch (e) { throw new Error(`${path.basename(f)} 不是合法 JSON：${e.message}`); }
}
const wr = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s, 'utf8'); };
const wrJson = (f, o) => wr(f, JSON.stringify(o, null, 2) + '\n');

function args() {
  const a = process.argv.slice(2);
  const cmd = a[0] || '';
  const opts = {};
  for (let i = 1; i < a.length; i++) {
    if (!a[i].startsWith('--')) continue;
    const k = a[i].slice(2);
    const v = (a[i + 1] && !a[i + 1].startsWith('--')) ? a[++i] : true;
    // 同名参数可重复（如 --文件 A --文件 B），重复时收成数组
    if (opts[k] !== undefined) opts[k] = [].concat(opts[k], v);
    else opts[k] = v;
  }
  return { cmd, opts };
}
const noProj = (o) => die('缺少 --项目 <名>（例：--项目 深夜便利店）');
const projDir = (slug) => {
  if (!slug || /[\\/:*?"<>|]/.test(slug)) die(`项目名不合法：${slug}`);
  return path.join(WF, slug);
};
const readProject = (dir) => {
  const f = path.join(dir, 'project.json');
  if (!fs.existsSync(f)) die(`项目不存在或未 init：${dir}`);
  return rdJson(f);
};
const writeProject = (dir, p) => { p.updated = now(); wrJson(path.join(dir, 'project.json'), p); };
function event(dir, type, detail) {
  fs.appendFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ ts: now(), type, ...detail }) + '\n', 'utf8');
}

// ---------------------------------------------------------------- init
function cmdInit(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug);
  if (fs.existsSync(path.join(dir, 'project.json'))) die(`项目已存在：${dir}（换名或删掉重来）`);
  const p = {
    slug,
    title: (o['标题'] && o['标题'] !== true) ? o['标题'] : slug,
    target_duration_sec: Number(o['时长'] && o['时长'] !== true ? o['时长'] : 30),
    style: (o['风格'] && o['风格'] !== true) ? o['风格'] : '',
    aspect_ratio: (o['画幅'] && o['画幅'] !== true) ? o['画幅'] : '9:16',
    audience: (o['受众'] && o['受众'] !== true) ? o['受众'] : '',
    language: (o['语言'] && o['语言'] !== true) ? o['语言'] : '中文',
    stage: 'P0', status: 'IN_PROGRESS',
    preview: null,                 // 分镜卡预演产物：{file,dur,at}，预演 成功后写
    history: [{ ts: now(), from: null, to: 'P0', by: '剪辑.mjs init', note: '' }],
    created: now(), updated: now(),
  };
  fs.mkdirSync(path.join(dir, '工程'), { recursive: true });
  wrJson(path.join(dir, 'project.json'), p);
  event(dir, 'init', { stage: 'P0', title: p.title, target: p.target_duration_sec });
  console.log(`✓ 已建项目 ${slug}\n  ${dir}\n  目标 ${p.target_duration_sec}s · ${p.aspect_ratio} · 阶段 P0`);
  console.log('  下一步：写 story.json（P1 故事）后跑  推进 --项目 ' + slug + ' --阶段 P1');
}

// ---------------------------------------------------------------- 导入素材
const MEDIA_EXT = {
  '.mp4': 'video', '.mov': 'video', '.mkv': 'video', '.avi': 'video', '.webm': 'video', '.m4v': 'video',
  '.wav': 'audio', '.mp3': 'audio', '.m4a': 'audio', '.aac': 'audio', '.flac': 'audio', '.ogg': 'audio',
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.webp': 'image', '.gif': 'image', '.bmp': 'image',
};
const rel = (p) => path.relative(LIB, p).replace(/\\/g, '/');

// ---- assets.json（外核资产卡唯一数据源：renderers-tail.js:4767 readJson(<项目>/assets.json)）
// 结构契约见 skills\video\SKILL.md「assets.json 契约」；这里只做「读不到就建空壳、写完回写」。
const ASSETS_FILE = 'assets.json';
const JOB_FILE = 'jobs.json';
const TIMELINE_FILE = 'timeline.json';
const blankAssets = (slug) => ({
  version: 1, project: slug, auto: true,
  characters: [], locations: [], props: [],   // 面板按这三组渲染资产卡
  shot_asset_map: {},                         // {"S01":["C1","L1"]}
  media: [],                                  // 导入素材自动维护：[{id,name,kind,bytes,dest,added}]
  created: now(), updated: now(),
});
function readAssets(dir) {
  const f = path.join(dir, ASSETS_FILE);
  if (!fs.existsSync(f)) return null;
  try { return rdJson(f); } catch { return null; }
}
function writeAssets(dir, a) {
  a.updated = now();
  for (const g of ['characters', 'locations', 'props']) if (!Array.isArray(a[g])) a[g] = [];
  if (!Array.isArray(a.media)) a.media = [];
  if (typeof a.shot_asset_map !== 'object' || a.shot_asset_map === null) a.shot_asset_map = {};
  wrJson(path.join(dir, ASSETS_FILE), a);
  return a;
}
// 导入素材 → 追加 media 条目（按 dest 去重；同一文件重导一次只更新 bytes/added）
function registerMedia(dir, slug, imported) {
  const f = path.join(dir, ASSETS_FILE);
  let a = null;
  if (fs.existsSync(f)) {
    try { a = rdJson(f); } catch (e) { die(`assets.json 不是合法 JSON，先修好再导入：${f}（别让导入把手工资产卡冲掉）`); }
  }
  a = a || blankAssets(slug);
  const byDest = new Map((a.media || []).map((m) => [m.dest, m]));
  let next = (a.media || []).reduce((n, m) => Math.max(n, Number(String(m.id || 'M0').replace(/\D/g, '')) || 0), 0);
  for (const it of imported) {
    const old = byDest.get(it.dest);
    if (old) { old.bytes = it.bytes; old.added = now(); old.missing = false; continue; }
    byDest.set(it.dest, { id: `M${String(++next).padStart(3, '0')}`, name: it.name, kind: it.kind, bytes: it.bytes, dest: it.dest, added: now() });
  }
  a.media = [...byDest.values()];
  if (a.auto !== false) a.auto = a.characters.length === 0 && a.locations.length === 0 && a.props.length === 0;
  return writeAssets(dir, a);
}

// 落盘规则：剪辑库\视频素材\<项目>\<原名>；重名自动 -2 -3，不覆盖
function cmdImport(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug);
  readProject(dir);                                   // 没 init 过就报错，别凭空建目录
  const files = o['文件'];
  if (!files || files === true) die('缺少 --文件 <路径>（可重复：--文件 A --文件 B）');
  const list = Array.isArray(files) ? files : [files];
  const destDir = path.join(LIB, '视频素材', slug);
  fs.mkdirSync(destDir, { recursive: true });

  const imported = [], failed = [];
  for (const f of list) {
    const src = path.resolve(String(f));
    if (!fs.existsSync(src) || !fs.statSync(src).isFile()) { failed.push({ src, reason: '文件不存在' }); continue; }
    const ext = path.extname(src).toLowerCase();
    const kind = MEDIA_EXT[ext];
    if (!kind) { failed.push({ src, reason: `不支持的扩展名 ${ext || '（无）'}` }); continue; }
    const base = path.basename(src, ext);
    let dest = path.join(destDir, path.basename(src));
    for (let n = 2; fs.existsSync(dest); n++) dest = path.join(destDir, `${base}-${n}${ext}`);
    fs.copyFileSync(src, dest);
    imported.push({
      name: path.basename(dest), kind, bytes: fs.statSync(dest).size,
      src, dest: rel(dest), abs: dest,
    });
  }
  if (imported.length) event(dir, 'import_asset', { count: imported.length, files: imported.map((i) => i.name) });
  // 面板资产卡只读 assets.json：导入完就把 media 记进去，别让它永远空
  const assets = imported.length ? registerMedia(dir, slug, imported) : (readAssets(dir) || null);

  if (o['json']) {
    console.log(JSON.stringify({
      ok: failed.length === 0, project: slug, dir: rel(destDir), imported, failed,
      assets: assets ? `${dir}\\${ASSETS_FILE}` : null,
      media_count: assets ? assets.media.length : 0,
    }, null, 2));
  } else {
    imported.forEach((i) => console.log(`✓ 导入 ${i.kind} ${i.name}（${(i.bytes / 1024 / 1024).toFixed(2)} MB）→ ${i.dest}`));
    failed.forEach((i) => console.log(`✗ 失败 ${i.src}：${i.reason}`));
    if (imported.length) console.log(`\n落地目录：${destDir}`);
    else console.log('\n没有任何文件导入成功');
    if (assets) console.log(`  资产清单：${path.join(dir, ASSETS_FILE)}（media ${assets.media.length} 条；角色/场景/道具卡见 资产清单 --json）`);
  }
  if (failed.length) process.exit(1);
}

// ---------------------------------------------------------------- 加分镜
// 加一镜不用手写 JSON：给 --镜头 '{...}' 或直接给 --时长/--景别/… 参数，其余按模板补默认值
const SHOT_DEFAULTS = {
  duration: 3, shot_size: '近景', angle: '平视', move: '固定', transition_in: '切', transition_out: '切',
  subject: '', action: '', env: '', lighting: '自然光', mood: '平静',
  sfx: '', bgm: '', characters_in_shot: [], image_prompt: '', negative_prompt: '低清, 变形, 水印',
  continuity_notes: '', dialogue: '', subtitle: '',
};
const SHOT_PARAM = {
  '时长': 'duration', '景别': 'shot_size', '角度': 'angle', '运镜': 'move', '动作': 'action',
  '环境': 'env', '光位': 'lighting', '情绪': 'mood', '台词': 'dialogue', '字幕': 'subtitle',
  '锚点': 'visual_anchor', '画面': 'image_prompt', '台词稿': 'dialogue', '场景': 'scene_id',
  '节拍': 'beat_id', '转场': 'transition_out', '入场转场': 'transition_in', '音效': 'sfx', '音乐': 'bgm',
  '主体': 'subject', '出场': 'characters_in_shot', '负向': 'negative_prompt', '备注': 'continuity_notes',
};
function cmdAddShot(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug);
  readProject(dir);
  const f = path.join(dir, 'shotlist.json');
  let doc = fs.existsSync(f) ? rdJson(f) : { slug, shots: [] };
  if (!Array.isArray(doc.shots)) doc.shots = [];
  doc.slug = doc.slug || slug;

  // 1) --镜头 可以是一整个 JSON 对象
  let input = {};
  if (o['镜头'] && o['镜头'] !== true) {
    const raw = String(o['镜头']).trim();
    if (raw.startsWith('{')) {
      try { input = JSON.parse(raw); } catch (e) { die(`--镜头 不是合法 JSON：${e.message}`); }
    } else if (fs.existsSync(raw)) {                   // 也接受「指向一个 json 文件的路径」
      input = rdJson(raw);
    } else die('--镜头 需要 JSON 对象（{"duration":3,...}）或一个 .json 文件路径；简单改动用 --时长/--景别 等参数');
  }
  // 2) 其余 --参数 覆盖
  for (const [optKey, field] of Object.entries(SHOT_PARAM)) {
    const v = o[optKey];
    if (v === undefined || v === true) continue;
    if (field === 'characters_in_shot') input[field] = String(v).split(/[,，\s]+/).filter(Boolean);
    else if (field === 'duration') input[field] = Number(v);
    else input[field] = v;
  }

  // 3) 默认值：镜头号按 S01 S02… 顺延，场景/节拍沿用上一镜
  const prev = doc.shots.at(-1);
  const prefix = (prev?.shot_id || 'S01').replace(/\d+$/, '') || 'S';
  const maxN = doc.shots.reduce((m, s) => Math.max(m, Number(String(s.shot_id || '').match(/(\d+)$/)?.[1] || 0)), 0);
  const shot = {
    shot_id: input.shot_id || `${prefix}${String(maxN + 1).padStart(2, '0')}`,
    scene_id: input.scene_id || prev?.scene_id || 'SC01',
    beat_id: input.beat_id || prev?.beat_id || '',
    ...SHOT_DEFAULTS,
    ...input,
  };
  if (typeof shot.duration !== 'number') shot.duration = Number(shot.duration) || SHOT_DEFAULTS.duration;
  if (!(shot.duration > 0)) die(`镜头时长必须是正数秒，收到 ${shot.duration}（--时长 3 这样给）`);
  if (!Array.isArray(shot.characters_in_shot)) shot.characters_in_shot = String(shot.characters_in_shot || '').split(/[,，\s]+/).filter(Boolean);
  for (const k of ['dialogue', 'subtitle', 'image_prompt', 'negative_prompt', 'continuity_notes', 'sfx', 'bgm']) {
    if (typeof shot[k] !== 'string') shot[k] = String(shot[k] ?? '');
  }
  if (typeof shot.visual_anchor !== 'string') shot.visual_anchor = String(shot.visual_anchor ?? '');
  // 出场角色若已有资产卡，把锚点原文自动补进 image_prompt（校验要求 prompt 里必须有原文，别让人手抄）
  if (shot.characters_in_shot.length) {
    const a = readAssets(dir);
    if (a) {
      const cards = new Map((a.characters || []).map((c) => [String(c.id), c]));
      for (const cid of shot.characters_in_shot) {
        const c = cards.get(String(cid));
        if (!c || !c.visual_anchor) continue;
        if (shot.image_prompt.includes(c.visual_anchor)) continue;
        shot.image_prompt = [shot.image_prompt, `【${c.name || cid}】${c.visual_anchor}`].filter(Boolean).join('，');
      }
    }
  }

  if (doc.shots.some((s) => s.shot_id === shot.shot_id)) die(`镜头号已存在：${shot.shot_id}（给 --镜头 '{"shot_id":"S99"}' 指定别的）`);
  doc.shots.push(shot);
  doc.updated = now();
  wrJson(f, doc);
  event(dir, 'add_shot', { shot_id: shot.shot_id, duration: shot.duration });
  const total = doc.shots.reduce((n, s) => n + (Number(s.duration) || 0), 0);
  // 还差哪些必填项：面板可直接列出来让人逐个补，不用等校验报错
  const missing = REQ.shot.concat(['dialogue', 'subtitle']).filter((k) => isBlank(shot[k]));
  const diff = doc.shots.length ? (() => { const p = readProject(dir); const t = Number(p.target_duration_sec) || 0; return t > 0 ? +(t - total).toFixed(2) : null; })() : null;

  if (o['json']) {
    console.log(JSON.stringify({ ok: true, project: slug, shot, count: doc.shots.length, total_sec: total, missing, to_target_sec: diff, path: rel(f) }, null, 2));
  } else {
    console.log(`✓ 已加一镜 ${shot.shot_id}（${shot.shot_size}·${shot.angle}·${shot.move}，${shot.duration}s）`);
    console.log(`  镜头合计 ${doc.shots.length} 镜 / ${total}s${diff === null ? '' : `（距目标 ${diff > 0 ? '还差' : '超出'} ${Math.abs(diff)}s）`} · ${rel(f)}`);
    if (missing.length) console.log(`  待补：${missing.join(' ')}`);
    console.log(`  下一步：node 工具\\剪辑\\剪辑.mjs 校验 --项目 ${slug}`);
  }
}

// ---------------------------------------------------------------- 校验
const REQ = {
  story: [],   // idea/candidates/chosen/script 由下面「创作台」段逐项查（错误文案更具体，不在这里重复报）
  shot: ['shot_id', 'scene_id', 'duration', 'shot_size', 'angle', 'move', 'transition_in', 'transition_out'],
  // subject/env/lighting/mood/location_id/image_prompt/beat_id 是旧契约字段：P3-P5 用到时再抬成必需，现在给了就查、没给不拦
  asset: ['id', 'visual_anchor', 'consistency_prompt', 'negative_prompt', 'reference_images_needed'],
  job: ['job_id', 'shot_id', 'type', 'asset_refs', 'prompt', 'negative', 'aspect_ratio', 'seed', 'model', 'priority', 'status'],
};
const isBlank = (v) => v === undefined || v === null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
function need(obj, keys, where, errs) {
  for (const k of keys) if (isBlank(obj[k])) errs.push(`${where} 缺字段或为空：${k}`);
}

function validate(dir) {
  const errs = [];
  const p = readProject(dir);
  const files = {};
  for (const [st, name] of Object.entries(STAGE_FILE)) {
    const f = path.join(dir, name);
    if (!fs.existsSync(f)) { files[st] = null; continue; }
    try { files[st] = JSON.parse(rd(f).replace(/^\uFEFF/, '')); }
    catch (e) { errs.push(`${name} 不是合法 JSON：${e.message}`); files[st] = null; }
  }
  if (!files.P0) errs.push('project.json 缺失');
  else {
    need(files.P0, ['slug', 'title', 'target_duration_sec', 'aspect_ratio'], 'project.json', errs);
    if (!(Number(files.P0.target_duration_sec) > 0)) errs.push('project.json target_duration_sec 必须 > 0');
  }
  const target = files.P0 ? Number(files.P0.target_duration_sec) : 0;

  // ---- story
  const st = files.P1, shotsDoc = files.P2, assetsDoc = files.P3, jobsDoc = files.P4, tl = files.P5;
  const chars = new Map(), locs = new Map(), props = new Map();
  if (st) {
    need(st, REQ.story, 'story.json', errs);
    for (const k of ['assumptions', 'questions']) if (st[k] !== undefined && !Array.isArray(st[k])) errs.push(`story.${k} 必须是数组（可为空 []）`);
    // characters / plot_beats 是旧契约的可选字段：给了就查，没给不拦（创作台五步只写 idea/candidates/chosen/script）
    if (st.characters !== undefined) {
      if (!Array.isArray(st.characters)) errs.push('story.characters 必须是数组');
      else {
        for (const c of st.characters) {
          if (isBlank(c?.id) || isBlank(c?.name)) { errs.push('story.characters 有角色缺 id/name'); continue; }
          if (chars.has(c.id)) errs.push(`story.characters id 重复：${c.id}`);
          chars.set(c.id, c);
        }
      }
    }
    if (st.plot_beats !== undefined) {
      if (!Array.isArray(st.plot_beats)) errs.push('story.plot_beats 必须是数组');
      else {
        const ids = new Set();
        for (const b of st.plot_beats) {
          if (isBlank(b?.id) || isBlank(b?.beat)) { errs.push('story.plot_beats 有节拍缺 id/beat'); continue; }
          if (ids.has(b.id)) errs.push(`story.plot_beats id 重复：${b.id}`);
          ids.add(b.id);
        }
        st._beatIds = ids;
      }
    }

    // ---- 创作台：idea → candidates[3] → chosen → script.sections（见 文档\改造单-剪辑创作台-v1.md §四A）
    if (isBlank(st.idea)) errs.push('story.idea 缺失：把宿主原话原样写进去（不加工、不改写）');
    if (st.candidates === undefined) errs.push('story.candidates 缺失：至少 3 个候选方向（出方向 模板产出）');
    else if (!Array.isArray(st.candidates)) errs.push('story.candidates 必须是数组');
    else {
      if (st.candidates.length < 3) errs.push(`story.candidates 只有 ${st.candidates.length} 个，至少 3 个（方向要差异明显，不是同一句话换说法）`);
      const cids = new Set();
      st.candidates.forEach((c, i) => {
        const w = `story.candidates[${i + 1}]`;
        if (isBlank(c?.id)) errs.push(`${w} 缺 id`);
        else if (cids.has(c.id)) errs.push(`${w} id 重复：${c.id}`);
        else cids.add(c.id);
        for (const k of ['logline', 'type', 'conflict', 'hook']) if (isBlank(c?.[k])) errs.push(`${w} 缺字段或为空：${k}`);
      });
      if (!isBlank(st.chosen) && cids.size && !cids.has(st.chosen)) errs.push(`story.chosen=${st.chosen} 不在 candidates 的 id 里（现有 ${[...cids].join('/')}）`);
    }
    if (isBlank(st.chosen)) errs.push('story.chosen 缺失：写选定方向的 id');
    if (!st.script || !Array.isArray(st.script.sections) || !st.script.sections.length) {
      errs.push('story.script.sections 缺失：剧本至少 1 段（5–8 段为宜，每段 no/action/line/dur）');
    } else {
      let ssum = 0;
      st.script.sections.forEach((sec, i) => {
        const w = `story.script.sections[${i + 1}]`;
        if (isBlank(sec?.no)) errs.push(`${w} 缺 no（S1/S2…）`);
        if (isBlank(sec?.action) && isBlank(sec?.line)) errs.push(`${w} 画面与台词都是空的（至少写一个）`);
        const d = Number(sec?.dur);
        if (!(d > 0)) errs.push(`${w} dur 必须 > 0（秒）`); else ssum += d;
      });
      if (target > 0 && Math.abs(ssum - target) > 1.5) {
        errs.push(`story.script.sections 总时长 ${+ssum.toFixed(2)}s，与目标 ${target}s 差 ${(ssum - target).toFixed(2)}s（要求 ≤1.5s）`);
      }
    }
  }

  // ---- assets（P3，需要在 P2 交叉引用时可用）
  const assetIds = new Map();
  if (assetsDoc) {
    for (const [group, conv] of [['characters', chars], ['locations', locs], ['props', props]]) {
      const arr = assetsDoc[group];
      if (!Array.isArray(arr)) { errs.push(`assets.${group} 必须是数组`); continue; }
      if (!arr.length) { errs.push(`assets.${group} 还没有资产卡（补 id/name/visual_anchor/consistency_prompt 等 4 个必填，契约见 skills\\video\\SKILL.md）`); continue; }
      for (const a of arr) {
        need(a, REQ.asset, `assets.${group} 项`, errs);
        if (!isBlank(a.id)) {
          if (assetIds.has(a.id)) errs.push(`assets id 重复：${a.id}`);
          assetIds.set(a.id, a);
          conv.set(a.id, a);
        }
      }
    }
    if (typeof assetsDoc.shot_asset_map !== 'object' || assetsDoc.shot_asset_map === null) errs.push('assets.shot_asset_map 必须是对象');
  }
  const anchorOf = (id) => assetIds.get(id)?.visual_anchor || chars.get(id)?.visual_anchor || locs.get(id)?.visual_anchor || props.get(id)?.visual_anchor || '';

  // ---- shotlist
  const shotIds = new Set(); let total = 0;
  if (shotsDoc) {
    const arr = shotsDoc.shots;
    if (!Array.isArray(arr) || !arr.length) errs.push('shotlist.shots 必须是非空数组');
    else {
      for (const s of arr) {
        const where = s?.shot_id ? `shotlist.${s.shot_id}` : 'shotlist 某镜头';
        need(s, REQ.shot, where, errs);
        // dialogue / subtitle / sfx / bgm / continuity_notes 允许空串（无台词、无音效），但键必须在
        for (const k of ['dialogue', 'subtitle', 'sfx', 'bgm', 'continuity_notes']) if (typeof s?.[k] !== 'string') errs.push(`${where} 字段必须存在且为字符串（可空）：${k}`);
        if (s?.characters_in_shot !== undefined && !Array.isArray(s.characters_in_shot)) errs.push(`${where} characters_in_shot 必须是数组（空镜给 []）`);
        if (s?.shot_id) { if (shotIds.has(s.shot_id)) errs.push(`shot_id 重复：${s.shot_id}`); shotIds.add(s.shot_id); }
        const d = Number(s?.duration);
        if (!(d > 0)) errs.push(`${where} duration 必须 > 0`);
        else {
          total += d;
          if (d < 0.5) errs.push(`${where} 时长 ${d}s 低于下限 0.5s（差 ${(0.5 - d).toFixed(2)}s）`);
          else if (d > 12) errs.push(`${where} 时长 ${d}s 超上限 12s（超 ${(d - 12).toFixed(2)}s）`);
        }
        if (isBlank(s?.action) && isBlank(s?.dialogue)) errs.push(`${where} 既没有 action 也没有 dialogue（每镜至少一个）`);
        // 引用：节拍 / 角色 / 场景
        if (st && s?.beat_id && st._beatIds && !st._beatIds.has(s.beat_id)) errs.push(`${where} beat_id 不存在于 story.plot_beats：${s.beat_id}`);
        for (const cid of (s?.characters_in_shot || [])) {
          if (st && chars.size && !chars.has(cid) && !assetIds.has(cid)) errs.push(`${where} characters_in_shot 未在 story/assets 登记：${cid}`);
        }
        if (s?.location_id && st && chars.size && !locs.has(s.location_id) && st?.locations && !(st.locations || []).some((l) => l.id === s.location_id)) {
          // story 里没 locations 时只要求 assets 有；这里宽松处理
        }
        // 引用：镜头里的角色锚点必须出现在所有 prompt 里（assets 就位后）
        if (assetsDoc) {
          for (const cid of (s?.characters_in_shot || [])) {
            const anchor = anchorOf(cid);
            if (anchor && typeof s.image_prompt === 'string' && !s.image_prompt.includes(anchor)) {
              errs.push(`${where} image_prompt 缺角色锚点原文（${cid}）：${anchor}`);
            }
          }
        }
      }
      if (arr.length < 2 || arr.length > 10) {
        errs.push(`shotlist 镜数 ${arr.length}，要求 2–10 镜${arr.length < 2 ? `（至少 2 镜，还差 ${2 - arr.length} 镜）` : `（多 ${arr.length - 10} 镜）`}`);
      }
      if (target > 0 && Math.abs(total - target) > 1) {
        errs.push(`镜头时长合计 ${+total.toFixed(2)}s，与目标 ${target}s 差 ${(total - target).toFixed(2)}s（要求 ±1s，${total < target ? '还差' : '超出'} ${Math.abs(target - total).toFixed(2)}s）`);
      }
    }
  }

  // ---- assets.shot_asset_map 引用
  if (assetsDoc && typeof assetsDoc.shot_asset_map === 'object' && assetsDoc.shot_asset_map) {
    for (const [sid, list] of Object.entries(assetsDoc.shot_asset_map)) {
      if (shotsDoc && shotIds.size && !shotIds.has(sid)) errs.push(`shot_asset_map 引用了不存在的镜头：${sid}`);
      if (!Array.isArray(list)) { errs.push(`shot_asset_map.${sid} 必须是数组`); continue; }
      for (const aid of list) if (!assetIds.has(aid)) errs.push(`shot_asset_map.${sid} 引用了不存在的资产：${aid}`);
    }
  }

  // ---- jobs
  let jobIds = new Set();
  if (jobsDoc) {
    const arr = jobsDoc.jobs;
    if (!Array.isArray(arr) || !arr.length) errs.push('jobs.jobs 必须是非空数组');
    else for (const j of arr) {
      const where = j?.job_id ? `jobs.${j.job_id}` : 'jobs 某项';
      need(j, REQ.job, where, errs);
      // reference_image 允许空串（纯文生图），但键必须在
      if (typeof j?.reference_image !== 'string') errs.push(`${where} 字段必须存在且为字符串（可空）：reference_image`);
      if (j?.job_id) { if (jobIds.has(j.job_id)) errs.push(`job_id 重复：${j.job_id}`); jobIds.add(j.job_id); }
      if (j?.shot_id && shotsDoc && shotIds.size && !shotIds.has(j.shot_id)) errs.push(`${where} shot_id 不存在：${j.shot_id}`);
      if (j?.type && !['image', 'video', 'audio'].includes(j.type)) errs.push(`${where} type 必须是 image/video/audio`);
      if (j?.priority && !['draft', 'final'].includes(j.priority)) errs.push(`${where} priority 必须是 draft/final`);
      for (const aid of (j?.asset_refs || [])) if (assetsDoc && !assetIds.has(aid)) errs.push(`${where} asset_refs 不存在：${aid}`);
      // prompt 必含引用资产的锚点原文
      for (const aid of (j?.asset_refs || [])) {
        const anchor = anchorOf(aid);
        if (anchor && typeof j.prompt === 'string' && !j.prompt.includes(anchor)) errs.push(`${where} prompt 缺资产锚点原文（${aid}）：${anchor}`);
      }
    }
  }

  // ---- timeline
  if (tl) {
    const v = tl?.tracks?.video;
    if (!Array.isArray(v) || !v.length) errs.push('timeline.tracks.video 必须是非空数组');
    else for (const c0 of v) {
      const c = c0 && c0.clip_id ? c0 : { ...c0, clip_id: c0?.id };  // 老/外部时间线可能只写 id
      const where = c?.clip_id ? `timeline.video.${c.clip_id}` : 'timeline.video 某片段';
      need(c, ['clip_id', 'source_shot_id', 'source', 'start', 'in', 'out'], where, errs);
      if (c?.source_shot_id && shotsDoc && shotIds.size && !shotIds.has(c.source_shot_id)) errs.push(`${where} source_shot_id 不存在：${c.source_shot_id}`);
      if (!(Number(c?.out) > Number(c?.in))) errs.push(`${where} out 必须大于 in`);
    }
    const subs = tl?.tracks?.subtitle;
    if (!Array.isArray(subs) || !subs.length) errs.push('timeline.tracks.subtitle 必须是非空数组（导出 srt 要靠它）');
    else for (const s of subs) {
      if (isBlank(s?.text)) errs.push('timeline.subtitle 有字幕条目缺 text');
      if (!(Number(s?.end) > Number(s?.start))) errs.push('timeline.subtitle 有字幕 end 必须大于 start');
    }
    if (isBlank(tl?.render_settings?.draft)) errs.push('timeline.render_settings.draft 缺失（低清先行）');
  }

  return { p, files, errs };
}

// 把一行错误文本拆成「哪个镜 / 什么问题 / 怎么修」，面板按条目渲染
const FIX_RULES = [
  [/story\.candidates\[\d+\] (缺 id|缺字段或为空：)(\S+)?/, (e, m) => `补该方向的 ${m[2] || 'id'}（logline/type/conflict/hook 都要填）`],
  [/不是合法 JSON/, (e) => '该文件语法坏了：按行号补逗号/引号，或 `init` 之后重写该 json'],
  [/缺字段或为空：(\S+)/, (e, m) => `补上 ${m[1]} 字段（非空字符串/数字，数组至少一项）`],
  [/duration 必须 > 0/, () => '把该镜的 duration 改成正数秒（如 3）'],
  [/story\.idea 缺失/, () => '把宿主原话原样贴进 story.idea（别改写成书面语）'],
  [/story\.candidates 缺失|story\.candidates 只有/, () => '用「出方向」模板出 3 个方向，写进 story.candidates（各含 id/logline/type/conflict/hook）'],
  [/story\.candidates 必须是数组/, () => '把 candidates 写成数组：[{id:1,logline,type,conflict,hook}, …]'],
  [/story\.candidates\[\d+\] (缺 id|缺字段或为空：)/, (e, m) => `补该方向的 ${m[2] || 'id'}（logline/type/conflict/hook 都要填）`],
  [/story\.candidates\[\d+\] 缺 id/, (e) => '补该方向的 id'],
  [/story\.chosen 缺失/, () => '把选定方向的 id 写进 story.chosen'],
  [/story\.chosen=\S+ 不在/, () => 'chosen 改成 candidates 里真实存在的 id'],
  [/story\.script\.sections 缺失/, () => '用「出剧本」模板写 5–8 段到 story.script.sections（no/action/line/dur）'],
  [/script\.sections 总时长 .* 差/, () => '调各段 dur，让剧本总时长贴近目标 ±1.5s'],
  [/画面与台词都是空的/, () => '每段至少写 action（画面）或 line（台词）之一'],
  [/低于下限 0\.5s/, (e, m) => '单镜不能短于 0.5s：把这一镜补长，或与相邻镜合并'],
  [/超上限 12s/, () => '单镜不能超过 12s：把这一镜拆成两镜'],
  [/既没有 action 也没有 dialogue/, () => '给这一镜补 action（画面动作）或 dialogue（台词）'],
  [/要求 4–10 镜/, () => '镜数控制在 4–10：少了补镜，多了合并'],
  [/要求 2–10 镜/, () => '镜数控制在 2–10：少了补镜（最少 2 镜），多了合并'],
  [/与目标 .*差 .*要求 ±1s/, () => '按提示的差值补/删镜头时长，让合计进目标 ±1s'],
  [/duration 必须存在且为正数|must be > 0/, () => '补 duration，数字，单位秒'],
  [/时长合计 .* 不在目标/, () => '加/减镜头时长，让合计落进目标 ±5%（调 --时长 后重算）'],
  [/image_prompt 缺角色锚点原文（(\S+)）：(.+)$/, (e, m) => `把「${m[1]}」的锚点原文「${m[2]}」原样抄进 image_prompt`],
  [/prompt 缺资产锚点原文（(\S+)）：(.+)$/, (e, m) => `把资产「${m[1]}」的锚点原文「${m[2]}」原样抄进 prompt`],
  [/shot_id 重复：(\S+)/, (e, m) => `把重复的 shot_id（${m[1]}）改成未用过的，如 S99`],
  [/beat_id 不存在于 story\.plot_beats：(\S+)/, (e, m) => `beat_id 改成 story.plot_beats 里已有的 id（${m[1]} 不在其中）`],
  [/characters_in_shot 未在 story\/assets 登记：(\S+)/, (e, m) => `先把「${m[1]}」登记进 story.characters 或 assets.characters`],
  [/还没有资产卡/, (e, m) => '按 SKILL.md「assets.json 契约」补一张卡：id/name/visual_anchor/consistency_prompt 必填，negative_prompt 与 reference_images_needed 建议给'],
  [/必须是非空数组/, (e) => '该字段要有内容：至少放一项（镜头/资产/字幕条目）'],
  [/缺失$/, (e) => '补这个文件或字段；缺失的前置阶段产物要先写'],
  [/必须是数组/, () => '把该字段改成 JSON 数组'],
  [/必须是对象/, () => '把该字段改成 JSON 对象'],
  [/不在目标/, () => '调整时长使合计接近目标'],
  [/render_settings\.draft 缺失/, () => '在 timeline.render_settings.draft 写低清参数（如 720p）'],
  [/subtitle 有字幕条目缺 text/, () => '给该字幕条目补 text（不能为空串）'],
  [/end 必须大于 start/, () => '把字幕 end 调到 start 之后'],
  [/out 必须大于 in/, () => '把片段的 out 调到 in 之后（int 秒）'],
  [/未在 story\/assets 登记|不存在：(\S+)$/, (e, m) => `先把「${m && m[1] || ''}」登记到对应阶段产物，再引用`],
  [/必须存在且为字符串（可空）：(\S+)/, (e, m) => `补 ${m[1]} 键，值可以是空串 ""`],
  [/type 必须是 image\/video\/audio/, () => 'type 改成 image / video / audio'],
  [/priority 必须是 draft\/final/, () => 'priority 改成 draft / final'],
];
function fixOf(e) {
  for (const [re, fn] of FIX_RULES) { const m = e.match(re); if (m) return fn(e, m); }
  return '按提示修正对应 JSON 字段后重跑校验';
}
function shotOfErr(e) {
  const m = e.match(/(?:^|\s|:)(?:shotlist|timeline\.video|jobs)\.([^\s：]+)/);
  return m ? m[1] : '—';
}
function errItems(slug, errs) {
  return errs.map((e) => ({ 级别: '错误', 项目: slug, 镜号: shotOfErr(e), 问题: e, 怎么修: fixOf(e) }));
}

function cmdCheck(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug);
  // 面板要能解析失败态：--json 时连「项目不存在」也给 JSON，不走 stderr
  if (o['json'] && !fs.existsSync(path.join(dir, 'project.json'))) {
    console.log(JSON.stringify({ ok: false, project: slug, error: `项目不存在或未 init：${dir}`, stage: null, present: [], error_count: 0, items: [] }, null, 2));
    process.exit(1);
  }
  const { p, files, errs } = validate(dir);
  const present = Object.entries(files).filter(([, v]) => v).map(([k]) => k);
  event(dir, 'check', { ok: errs.length === 0, errors: errs.length, stage: p.stage });
  if (o['json']) {
    const items = errItems(slug, errs);
    console.log(JSON.stringify({
      ok: errs.length === 0, project: p.slug, title: p.title, stage: p.stage, status: p.status,
      present, error_count: items.length, items,
    }, null, 2));
    if (errs.length) process.exit(1);
    return;
  }
  console.log(`项目 ${p.slug} · 阶段 ${p.stage} · ${p.status}`);
  console.log(`已有：${present.join(' ') || '无'}`);
  if (errs.length) {
    const items = errItems(slug, errs);
    console.log(`\n✗ 校验未过（${errs.length} 项）：`);
    items.forEach((it) => console.log(`  · [${it.镜号}] ${it.问题}\n      → ${it.怎么修}`));
    process.exit(1);
  }
  console.log('\n✓ 校验通过');
}

// ---------------------------------------------------------------- 推进 / 确认
const nextOf = (s) => STAGES[STAGES.indexOf(s) + 1] || null;
function cmdAdvance(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug);
  const p = readProject(dir);
  const target = o['阶段'] && o['阶段'] !== true ? String(o['阶段']).toUpperCase() : null;
  if (target && !STAGES.includes(target)) die(`--阶段 只能是 ${STAGES.join('/')}，收到 ${target}`);

  // 待确认时：只有 --确认 才放行
  if (p.status === 'WAITING_CONFIRM') {
    if (!o['确认']) die(`阶段 ${p.stage} 待宿主确认。确认后加 --确认 重跑本条，或先用 确认 子命令。`);
    const nx = nextOf(p.stage) || 'DONE';
    p.history.push({ ts: now(), from: p.stage, to: nx, by: '宿主确认', note: (o['备注'] && o['备注'] !== true) ? o['备注'] : '' });
    p.stage = nx; p.status = p.stage === 'P5' ? 'COMPLETED' : 'IN_PROGRESS';
    writeProject(dir, p); event(dir, 'confirm', { from: p.history.at(-1).from, to: p.stage });
    console.log(`✓ 已确认：进入 ${p.stage}（${p.status}）`); return;
  }

  const { errs, files } = validate(dir);
  if (errs.length) {
    console.log(`✗ 当前阶段校验未过，不能推进（${errs.length} 项）：`);
    errs.forEach((e) => console.log('  · ' + e));
    process.exit(1);
  }
  if (!files[p.stage]) die(`阶段 ${p.stage} 的产物 ${STAGE_FILE[p.stage]} 不存在，先写文件再推进。`);
  const nx = nextOf(p.stage);
  if (target && nx && target !== nx) die(`只能推进到下一阶段 ${nx}，收到 ${target}`);
  if (target && !nx && target !== p.stage) die(`已在最后阶段 ${p.stage}`);

  if (!nx) {
    p.status = 'COMPLETED';
    p.history.push({ ts: now(), from: p.stage, to: 'DONE', by: '剪辑.mjs 推进', note: 'P5 完成' });
    writeProject(dir, p); event(dir, 'complete', { stage: p.stage });
    console.log('✓ P5 校验通过 → COMPLETED'); return;
  }
  if (GATED.has(p.stage)) {
    p.status = 'WAITING_CONFIRM';
    p.history.push({ ts: now(), from: p.stage, to: p.stage, by: '剪辑.mjs 推进', note: '等待宿主确认' });
    writeProject(dir, p); event(dir, 'wait_confirm', { stage: p.stage });
    console.log(`✓ ${p.stage} 产物校验通过 → WAITING_CONFIRM（等宿主确认）`);
    console.log(`  确认：node 剪辑.mjs 推进 --项目 ${slug} --确认`); return;
  }
  const nx2 = nx;
  p.history.push({ ts: now(), from: p.stage, to: nx2, by: '剪辑.mjs 推进', note: '' });
  p.stage = nx2; p.status = 'IN_PROGRESS';
  writeProject(dir, p); event(dir, 'advance', { to: p.stage });
  console.log(`✓ 推进：${p.stage}（${p.status}）`);
}

function cmdConfirm(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug);
  const p = readProject(dir);
  if (p.status !== 'WAITING_CONFIRM') die(`当前不是待确认状态（stage=${p.stage} status=${p.status}）`);
  const nx = nextOf(p.stage) || 'P5';
  p.history.push({ ts: now(), from: p.stage, to: nx, by: '宿主确认', note: (o['备注'] && o['备注'] !== true) ? o['备注'] : '' });
  p.stage = nx; p.status = 'IN_PROGRESS';
  writeProject(dir, p); event(dir, 'confirm', { from: p.history.at(-1).from, to: p.stage });
  console.log(`✓ 已确认，进入 ${p.stage}`);
}

// ---------------------------------------------------------------- story 写命令（创作台面板四条）
// 只改 story.json 的对应字段，其它字段与 script 的其它键原样保留；失败抛错让 main 统一回 --json
function storyPath(dir) { return path.join(dir, 'story.json'); }
function loadStoryForWrite(dir, p) {
  const f = storyPath(dir);
  if (fs.existsSync(f)) {
    const s = rdJson(f);
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('story.json 顶层必须是对象');
    if (!s.script || typeof s.script !== 'object' || Array.isArray(s.script)) s.script = { sections: [] };
    if (!Array.isArray(s.script.sections)) s.script.sections = [];
    if (!Array.isArray(s.candidates)) s.candidates = [];
    return s;
  }
  return {
    idea: '', target_duration_sec: p.target_duration_sec, candidates: [], chosen: null,
    script: { sections: [] }, assumptions: [], questions: [],
  };
}
function readPayload(o, name) {
  let raw = null;
  if (o['文件'] && o['文件'] !== true) raw = rd(String(o['文件']));
  else if (o['内容'] && o['内容'] !== true) raw = String(o['内容']);
  if (raw == null) throw new Error(`缺${name}内容：用 --文件 <json 路径> 或 --内容 '<json>'`);
  let j;
  try { j = JSON.parse(raw.replace(/^\uFEFF/, '')); }
  catch (e) { throw new Error(`${name} JSON 解析失败：${e.message}`); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(`${name} 顶层必须是对象`);
  return j;
}
function doneWrite(o, slug, p, extra, human) {
  if (o['json']) console.log(JSON.stringify({ ok: true, project: slug, file: 'story.json', stage: p.stage, ...extra }, null, 2));
  else console.log(human);
}
const str = (v) => (typeof v === 'string' ? v.trim() : '');
function cmdSaveIdea(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug); const p = readProject(dir);
  const j = readPayload(o, '想法');
  const idea = str(j.idea);
  if (!idea) throw new Error('idea 不能为空（传宿主原话）');
  const s = loadStoryForWrite(dir, p);
  s.idea = idea;
  if (!s.target_duration_sec) s.target_duration_sec = p.target_duration_sec;
  wrJson(storyPath(dir), s);
  event(dir, 'save_idea', { chars: idea.length });
  doneWrite(o, slug, p, { field: 'idea', chars: idea.length },
    `✓ 已存想法（${idea.length} 字）→ story.json.idea\n  ${idea.slice(0, 40)}${idea.length > 40 ? '…' : ''}`);
}
function cmdSaveCandidates(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug); const p = readProject(dir);
  const j = readPayload(o, '方向');
  if (!Array.isArray(j.candidates)) throw new Error('要传 {"candidates":[…]}]，收到不是数组');
  if (j.candidates.length < 3) throw new Error(`candidates 至少 3 个方向，收到 ${j.candidates.length} 个（校验也要求 ≥3）`);
  const list = j.candidates.map((c, i) => {
    if (!c || typeof c !== 'object') throw new Error(`candidates[${i}] 不是对象`);
    if (c.id === undefined || c.id === null || String(c.id).trim() === '') throw new Error(`candidates[${i}] 缺 id`);
    const missing = ['logline', 'type', 'conflict', 'hook'].filter((k) => !str(c[k]));
    if (missing.length) throw new Error(`candidates[${i}]（id=${c.id}）缺字段或为空：${missing.join('/')}`);
    return { id: typeof c.id === 'number' ? c.id : String(c.id).trim(), logline: str(c.logline), type: str(c.type), conflict: str(c.conflict), hook: str(c.hook) };
  });
  const ids = list.map((c) => String(c.id));
  if (new Set(ids).size !== ids.length) throw new Error(`候选 id 重复：${ids.join(',')}（选方向按 id 认，不能重）`);
  const s = loadStoryForWrite(dir, p);
  s.candidates = list;
  let cleared = false;
  if (s.chosen !== undefined && s.chosen !== null && !ids.includes(String(s.chosen))) { s.chosen = null; cleared = true; }
  if (!s.target_duration_sec) s.target_duration_sec = p.target_duration_sec;
  wrJson(storyPath(dir), s);
  event(dir, 'save_candidates', { count: list.length, ids, cleared_chosen: cleared });
  doneWrite(o, slug, p, { field: 'candidates', count: list.length, ids, cleared_chosen: cleared },
    `✓ 已存方向 ${list.length} 个（id=${ids.join(',')}）→ story.json.candidates${cleared ? '\n  旧 chosen 不在新方向里，已清空（要重新选方向）' : ''}`);
}
function cmdChooseCandidate(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug); const p = readProject(dir);
  const want = o['id'] !== undefined && o['id'] !== true ? String(o['id']).trim() : '';
  if (!want) throw new Error('缺 --id <候选 id>');
  const s = loadStoryForWrite(dir, p);
  const cand = s.candidates.find((c) => String(c.id) === want);
  if (!cand) {
    const have = s.candidates.map((c) => c.id);
    throw new Error(have.length ? `没有 id=${want} 的方向，现有：${have.join(',')}` : '还没有方向，先跑 存方向');
  }
  s.chosen = cand.id;
  wrJson(storyPath(dir), s);
  event(dir, 'choose_candidate', { chosen: cand.id });
  doneWrite(o, slug, p, { field: 'chosen', chosen: cand.id, logline: cand.logline },
    `✓ 已选方向 id=${cand.id}：${cand.logline}`);
}
function cmdSaveScript(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug); const p = readProject(dir);
  const j = readPayload(o, '剧本');
  if (!Array.isArray(j.sections)) throw new Error('要传 {"sections":[…]}]，收到不是数组');
  if (!j.sections.length) throw new Error('sections 是空的，至少一段');
  const secs = j.sections.map((x, i) => {
    if (!x || typeof x !== 'object') throw new Error(`sections[${i}] 不是对象`);
    const dur = Number(x.dur);
    if (!Number.isFinite(dur) || dur <= 0) throw new Error(`sections[${i}]${x.no !== undefined ? `（${x.no}）` : ''} 的 dur 必须是正数秒，收到 ${JSON.stringify(x.dur)}`);
    const no = x.no === undefined || x.no === null || String(x.no).trim() === '' ? `S${i + 1}` : (typeof x.no === 'number' ? x.no : String(x.no).trim());
    return { no, action: str(x.action), line: str(x.line), dur: +dur.toFixed(2) };
  });
  const s = loadStoryForWrite(dir, p);
  s.script.sections = secs;
  if (!s.target_duration_sec) s.target_duration_sec = p.target_duration_sec;
  const total = +secs.reduce((n, x) => n + x.dur, 0).toFixed(2);
  const target = Number(s.target_duration_sec || p.target_duration_sec);
  const drift = +(total - target).toFixed(2);
  wrJson(storyPath(dir), s);
  event(dir, 'save_script', { sections: secs.length, total, target, drift });
  const warn = Math.abs(drift) > 1.5 ? `\n  ⚠ 合计 ${total}s 与目标 ${target}s 差 ${drift}s（校验要求 ≤1.5s，先改再推进）` : '';
  doneWrite(o, slug, p, { field: 'script.sections', sections: secs.length, total, target, drift },
    `✓ 已存剧本 ${secs.length} 段 · 合计 ${total}s / 目标 ${target}s（差 ${drift}s）→ story.json.script.sections${warn}`);
}

// ---------------------------------------------------------------- 退回
// 退回到上一阶段（或 --到 Px）：把下游阶段的产物清掉，不留旧分镜/旧预演。
// 默认只打印计划 = dry-run；加 --确认 才真删。
const idxOf = (s) => STAGES.indexOf(s);
function previewFileOf(p, slug) {
  if (!p.preview || !p.preview.file) return null;
  const abs = path.join(LIB, p.preview.file);
  const dirOut = path.join(OUT, '成片');
  const inside = path.resolve(abs).startsWith(path.resolve(dirOut) + path.sep);
  const nameOk = path.basename(abs).startsWith(slug) && /\.mp4$/i.test(abs);
  return inside && nameOk ? abs : null;
}
function cmdBack(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug);
  const p = readProject(dir);
  const cur = p.stage;
  const want = o['到'] && o['到'] !== true ? String(o['到']).toUpperCase() : null;
  if (want && !STAGES.includes(want)) die(`--到 只能是 ${STAGES.join('/')}，收到 ${want}`);
  const to = want || STAGES[Math.max(0, idxOf(cur) - 1)];
  if (to === cur) die(`已经在 ${cur}，不用退回`);
  if (idxOf(to) > idxOf(cur)) die(`只能往回调：当前 ${cur}，--到 ${to} 是往前`);
  if (!want && !idxOf(cur) && idxOf(cur) !== 0) die(`project.json 的 stage 不认识：${cur}`);
  if (idxOf(cur) < 0) die(`project.json 的 stage 不认识：${cur}`);

  // 收集要清的东西：目标阶段之后的阶段产物 + （退回 P2 之前）预演片
  const plan = [];
  for (const st of STAGES.slice(idxOf(to) + 1, idxOf(cur) + 1)) {
    if (st === 'P0') continue;
    const f = path.join(dir, STAGE_FILE[st]);
    if (fs.existsSync(f)) plan.push({ stage: st, file: f, bytes: fs.statSync(f).size });
  }
  let dropPreview = null;
  if (idxOf(to) < idxOf('P2')) {
    const pv = previewFileOf(p, slug);
    if (pv && fs.existsSync(pv)) dropPreview = { file: pv, bytes: fs.statSync(pv).size };
  }

  const showList = () => {
    console.log(`退回 ${slug}：${cur} → ${to}`);
    if (!plan.length && !dropPreview) { console.log('  下游没有产物，只改阶段（不删文件）'); return; }
    for (const x of plan) console.log(`  删 ${x.stage} 产物  ${rel(x.file)}  ${(x.bytes / 1024).toFixed(1)} KB`);
    if (dropPreview) console.log(`  清 预演记录  ${rel(dropPreview.file)}  ${(dropPreview.bytes / 1024).toFixed(1)} KB`);
    const keep = STAGES.slice(0, idxOf(to) + 1).map((st) => STAGE_FILE[st]).filter((f) => fs.existsSync(path.join(dir, f)));
    console.log(`  保留：${keep.join('、') || '（无阶段产物）'}、视频素材（导入的素材不删）`);
  };

  if (o['json'] && !o['确认']) {
    console.log(JSON.stringify({ ok: true, project: slug, from: cur, to, executed: false, dry_run: true,
      removed: plan.map((x) => ({ stage: x.stage, path: rel(x.file), bytes: x.bytes })),
      preview_cleared: dropPreview ? rel(dropPreview.file) : null }, null, 2));
    return;
  }
  if (!o['确认']) {
    showList();
    console.log(`\n  未执行。确认要删就重跑并加 --确认：node 剪辑.mjs 退回 --项目 ${slug} --到 ${to} --确认`);
    return;
  }

  // 真删（只删本函数算出来的路径，逐条再做一次白名单校验）
  const dirWork = path.resolve(dir) + path.sep;
  const dirOut = path.resolve(path.join(OUT, '成片')) + path.sep;
  const removed = [];
  for (const x of plan) {
    const abs = path.resolve(x.file);
    if (!abs.startsWith(dirWork)) die(`拒绝删除项目目录之外的文件：${abs}`);
    fs.unlinkSync(abs);
    removed.push({ stage: x.stage, path: rel(abs), bytes: x.bytes });
  }
  let clearedPreview = null;
  if (dropPreview) {
    const abs = path.resolve(dropPreview.file);
    if (!abs.startsWith(dirOut)) die(`拒绝删除成片库之外的文件：${abs}`);
    fs.unlinkSync(abs);
    clearedPreview = rel(abs);
    p.preview = null;
  }
  const from = cur;
  p.stage = to;
  p.status = 'IN_PROGRESS';
  p.history.push({ ts: now(), from, to, by: '剪辑.mjs 退回', note: [(o['备注'] && o['备注'] !== true) ? o['备注'] : '', removed.length ? `清 ${removed.length} 件` : ''].filter(Boolean).join('；') });
  writeProject(dir, p);
  event(dir, 'back', { from, to, removed: removed.map((r) => r.path), preview_cleared: clearedPreview });

  if (o['json']) {
    console.log(JSON.stringify({ ok: true, project: slug, from, to, executed: true, removed, preview_cleared: clearedPreview
      , stage: p.stage, status: p.status }, null, 2));
  } else {
    showList();
    console.log(`\n✓ 已退回 ${to}（${p.status}）· 清 ${removed.length} 件${clearedPreview ? ' + 预演记录' : ''} · 事件已记 back`);
    const need = to === 'P0' ? '重写 story.json' : to === 'P1' ? '重写 story.json 后 推进 --阶段 P2' : `重写 ${STAGE_FILE[nextOf(to)]}`;
    console.log(`  下一步：${need}`);
  }
}

// ---------------------------------------------------------------- 导出
const pad = (n, w = 2) => String(n).padStart(w, '0');
function srtTime(sec) {
  const ms = Math.round(sec * 1000);
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), s = Math.floor((ms % 60000) / 1000), r = ms % 1000;
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(r, 3)}`;
}
function cmdExport(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug);
  const { p, files, errs } = validate(dir);
  if (errs.length) {
    console.log(`✗ 校验未过，不能导出（${errs.length} 项）：`);
    errs.forEach((e) => console.log('  · ' + e));
    process.exit(1);
  }
  const tl = files.P5, shots = files.P2?.shots || [];
  const durOf = new Map(shots.map((s) => [s.shot_id, Number(s.duration)]));
  const proj = path.join(dir, '工程');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(path.join(OUT, '字幕'), { recursive: true });
  fs.mkdirSync(path.join(OUT, '成片'), { recursive: true });

  const clips = tl.tracks.video;
  // source 解析：相对项目目录优先，其次相对剪辑库根；绝对路径原样用
  const resolveSrc = (s) => {
    if (path.isAbsolute(s)) return s;
    const inProj = path.join(dir, s);
    return fs.existsSync(inProj) ? inProj : path.join(LIB, s);
  };
  // 每镜先规范化（裁到镜头时长、统一分辨率/帧率/音轨）再拼：原素材规格不一会报 Conversion failed
  const final = !!(o['终版'] || o['高清']);
  const vert = !String(p.aspect_ratio || '9:16').match(/^(16:9|4:3|21:9|1:1)$/);
  const W = vert ? 1080 : 1920, H = vert ? 1920 : 1080;
  const fps = Number(tl.fps) || Number(p.fps) || 30;
  const normDir = path.join(proj, '_norm');
  fs.mkdirSync(normDir, { recursive: true });
  const hasAudio = (f) => {
    const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', f], { encoding: 'utf8' });
    return String(r.stdout || '').trim().length > 0;
  };
  const normLines = [];
  const concatLines = clips.map((c, i) => {
    const src = resolveSrc(c.source);
    const dur = Math.max(0.05, +(Number(c.out) - Number(c.in) || Number(durOf.get(c.source_shot_id)) || 0).toFixed(3));
    const norm = path.join(normDir, `${c.clip_id || 'V' + String(i + 1).padStart(2, '0')}.mp4`);
    const vf = `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},fps=${fps},tpad=stop_mode=clone:stop_duration=${dur}`;
    const audioIn = hasAudio(src) ? '' : ` -f lavfi -i anullsrc=channel_layout=stereo:sample_rate=48000`;
    const af = hasAudio(src) ? ' -af apad' : '';
    normLines.push(`%FF% -y -v error -i "${src}"${audioIn} -t ${dur} -vf "${vf}"${af} -c:v libx264 -crf 20 -preset veryfast -pix_fmt yuv420p -c:a aac -b:a 128k -ar 48000 -ac 2 -shortest "${norm}"`);
    return `file '${norm.replace(/\\/g, '/')}'`;
  });
  const concatFile = path.join(proj, `concat-${slug}.txt`);
  wr(concatFile, concatLines.join('\n') + '\n');

  // srt：优先用 timeline.subtitle，时间给绝对秒
  const srt = tl.tracks.subtitle.map((s, i) =>
    `${i + 1}\n${srtTime(Number(s.start))} --> ${srtTime(Number(s.end))}\n${String(s.text).trim()}\n`).join('\n');
  const srtFile = path.join(OUT, '字幕', `${slug}.srt`);
  wr(srtFile, srt);

  const outDraft = path.join(OUT, '成片', `${slug}${final ? '' : '-draft'}.mp4`);
  const bgm = (tl.tracks.audio || []).find((a) => a.source);
  const bgmSrc = bgm ? resolveSrc(bgm.source) : '';
  const subEsc = srtFile.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
  const fq = (s) => `"${s}"`;
  // 归一化已统一到 W×H；草稿再缩到 720
  const scale = final ? '' : (vert ? 'scale=720:-2,' : 'scale=-2:720,');
  const crf = final ? 18 : 28;
  const abr = final ? '192k' : '96k';
  const lines = [
    `@echo off`,
    `rem 剪辑场景 · ${slug} · 导出命令（剪辑.mjs 生成，${now()}）`,
    `rem ${final ? '终版：' + W + 'x' + H + ' / crf18 / aac192k' : '低清草稿：720p / crf28 / aac96k'}；先做第 0 步规范化再拼`,
    `set FF=ffmpeg`,
    `set "CONCAT=${concatFile}"`,
    `set "SRT=${srtFile}"`,
    `set "OUT=${outDraft}"`,
    ``,
    `rem ---- 0) 每镜规范化：裁到镜头时长 + 统一 ${W}x${H}@${fps} + 补静音音轨 ----`,
    ...normLines,
    ``,
    `rem ---- 1) 拼接 + 烧字幕 + 压成${final ? '终版' : '低清'} ----`,
    `%FF% -y -f concat -safe 0 -i "%CONCAT%" -vf "${scale}subtitles='${subEsc}'" -c:v libx264 -crf ${crf} -preset veryfast -c:a aac -b:a ${abr} -movflags +faststart "%OUT%"`,
    ``,
  ];
  if (bgmSrc) {
    lines.push(
      `rem ---- 2) BGM 混音（BGM 音量 ${bgm.volume ?? 0.25}，可先跑 1 再跑本条覆盖）----`,
      `if not exist "${bgmSrc}" ( echo 跳过 BGM：找不到 ${bgmSrc} & goto afterBGM )`,
      `%FF% -y -i "%OUT%" -i "${bgmSrc}" -filter_complex "[1:a]volume=${bgm.volume ?? 0.25}[bg];[0:a][bg]amix=inputs=2:duration=first[a]" -map 0:v -map "[a]" -c:v copy -c:a aac -b:a 96k -movflags +faststart "%OUT%"`,
      `:afterBGM`,
      ``,
    );
  }
  lines.push(
    `rem ---- 3) 字幕单独交付（平台侧上传用）----`,
    `echo 字幕文件：%SRT%`,
    ``,
    `rem ---- 4) 备选：EDL/CSV（剪映草稿格式不公开，先给可导入的清单）----`,
    `echo 见 工程\\${slug}-edl.csv`,
    `rem ---- 成片：%OUT% ----`,
  );
  const ffFile = path.join(proj, `ffmpeg-${slug}.txt`);
  wr(ffFile, lines.join('\r\n') + '\r\n');
  // 同时给一份 .bat（双击/命令行都能直接跑，.txt 只作交付说明）
  const batFile = path.join(proj, `ffmpeg-${slug}.bat`);
  wr(batFile, lines.join('\r\n') + '\r\nif "%~1"=="" pause\r\n');

  // EDL/CSV 备选（时间线表）
  const csv = ['clip_id,source_shot_id,source,start,in,out,duration'];
  let t = 0;
  for (const c of clips) {
    const d = Number(c.out) - Number(c.in) || durOf.get(c.source_shot_id) || 0;
    csv.push([c.clip_id, c.source_shot_id, String(c.source).replace(/,/g, '，'), t, c.in, c.out, d].join(','));
    t += Number(d);
  }
  wr(path.join(proj, `${slug}-edl.csv`), '\ufeff' + csv.join('\n') + '\n');

  console.log(`✓ 导出完成（总时长 ${t}s）`);
  console.log(`  ffmpeg 命令：${ffFile}`);
  console.log(`  concat 清单：${concatFile}`);
  console.log(`  EDL 备选  ：${path.join(proj, `${slug}-edl.csv`)}`);
  console.log(`  字幕      ：${srtFile}`);
  console.log(`  成片目标  ：${outDraft}`);
  console.log('  只生成命令，未代跑 ffmpeg。');
}

// ---------------------------------------------------------------- 资产清单
// 面板「资产卡」的数据出口：直接吐 assets.json 的摘要，别让人去翻文件
function cmdAssets(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug);
  readProject(dir);
  const f = path.join(dir, ASSETS_FILE);
  const a = readAssets(dir);
  const empty = blankAssets(slug);
  const doc = a || empty;
  const media = (doc.media || []).map((m) => {
    const abs = path.join(LIB, String(m.dest || '').replace(/\//g, path.sep));
    return { ...m, missing: !fs.existsSync(abs) };
  });
  const groups = {
    characters: (doc.characters || []).map((x) => ({ id: x.id, name: x.name, visual_anchor: x.visual_anchor || '' })),
    locations: (doc.locations || []).map((x) => ({ id: x.id, name: x.name, visual_anchor: x.visual_anchor || '' })),
    props: (doc.props || []).map((x) => ({ id: x.id, name: x.name, visual_anchor: x.visual_anchor || '' })),
  };
  const missing = [];
  if (!a) missing.push(`assets.json 不存在（先 导入素材，或手写最小骨架）`);
  if (!media.length) missing.push('media 为空：还没导入素材');
  for (const g of Object.keys(groups)) if (!groups[g].length) missing.push(`${g} 为空：面板资产卡不会显示这一类`);
  const mapN = Object.keys(doc.shot_asset_map || {}).length;
  if (!mapN) missing.push('shot_asset_map 为空：镜头还挂不上资产');
  const gone = media.filter((m) => m.missing).map((m) => m.dest);
  event(dir, 'assets', { exists: !!a, media: media.length, missing: gone.length });

  if (o['json']) {
    console.log(JSON.stringify({
      ok: !!a, project: slug, file: rel(f), exists: !!a,
      media: { count: media.length, list: media },
      characters: groups.characters, locations: groups.locations, props: groups.props,
      shot_asset_map: doc.shot_asset_map || {},
      missing, missing_files: gone,
    }, null, 2));
  } else {
    console.log(`资产清单 ${slug}${a ? '' : '（assets.json 还不存在）'}`);
    console.log(`  媒体 ${media.length} 条${gone.length ? `（${gone.length} 条文件已丢：${gone.join(', ')}）` : ''}`);
    media.slice(0, 12).forEach((m) => console.log(`    ${m.id} ${m.kind.padEnd(5)} ${m.name}  ${(m.bytes / 1024 / 1024).toFixed(2)} MB  ${m.missing ? '⚠ 文件不在' : ''}`));
    if (media.length > 12) console.log(`    … 还有 ${media.length - 12} 条`);
    for (const [k, v] of Object.entries(groups)) console.log(`  ${k} ${v.length} 个${v.length ? '：' + v.map((x) => `${x.id} ${x.name}`).join(' / ') : ''}`);
    console.log(`  镜头→资产 ${mapN} 条`);
    if (missing.length) missing.forEach((m) => console.log(`  · ${m}`));
  }
  if (!a) process.exit(1);
}

// ---------------------------------------------------------------- 资产卡 / 出图任务 / 时间线（P3–P5）
// P3 资产卡：面板读 assets.json 的三组，这里给「加一张卡」的写口
const ASSET_GROUPS = {
  角色: 'characters', 人物: 'characters', characters: 'characters',
  场景: 'locations', 地点: 'locations', locations: 'locations',
  道具: 'props', 物件: 'props', props: 'props',
};
function cmdAddAsset(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug);
  readProject(dir);
  const raw = str(o['类'] || o['组']);
  const gk = ASSET_GROUPS[raw || '角色'];
  if (!gk) die(`--类 只能是 角色/场景/道具（或 characters/locations/props），收到 ${raw}`);
  const id = str(o['id'] || o['编号']);
  if (!id) die('缺少 --id（例：--id C01）');
  const name = str(o['名'] || o['名称']);
  if (!name) die('缺少 --名（角色的名字 / 场景的地点名）');
  const anchor = str(o['锚点'] || o['visual_anchor']);
  if (!anchor) die('缺少 --锚点：视觉锚点要写原文（如「短发、左眉疤、藏青工装」），生成时按原文复现，别概括');
  const a = readAssets(dir) || blankAssets(slug);
  const list = a[gk];
  if (list.some((x) => String(x.id) === id)) die(`${gk} 里已有 id=${id} 的卡，换 id 或手工改 assets.json`);
  const item = {
    id, name, visual_anchor: anchor,
    consistency_prompt: str(o['一致词']) || anchor,
    negative_prompt: str(o['负向']) || '低清, 变形, 水印',
    reference_images_needed: true,
  };
  list.push(item);
  writeAssets(dir, a);
  event(dir, 'add_asset', { group: gk, id });
  if (o['json']) {
    console.log(JSON.stringify({ ok: true, project: slug, group: gk, item, count: list.length }, null, 2));
  } else {
    console.log(`✓ 已加资产卡 ${id} ${name}（${gk}）· 这类现有 ${list.length} 张`);
    console.log(`  锚点：${anchor}`);
    console.log(`  下一步：node 工具\\剪辑\\剪辑.mjs 出图任务 --项目 ${slug}`);
  }
}

// 稳定种子：同一项目同一镜永远同一个数（换机器也能复现）
function hashSeed(s) {
  let h = 2166136261;
  for (const ch of String(s)) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return h % 100000;
}

// P4 出图/出视频任务：按分镜 + 资产卡生成 jobs.json，角色/场景的锚点原文必须进 prompt
function cmdJobs(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug);
  const { p, files, errs } = validate(dir);
  if (errs.length) {
    if (o['json']) console.log(JSON.stringify({ ok: false, project: slug, error: '分镜表还没过校验，先修再出任务', error_count: errs.length, items: errItems(slug, errs) }, null, 2));
    else {
      console.log(`✗ 分镜表未过校验，不能出任务（${errs.length} 项）：`);
      errItems(slug, errs).slice(0, 12).forEach((it) => console.log(`  · [${it.镜号}] ${it.问题}\n      → ${it.怎么修}`));
    }
    process.exit(1);
  }
  const type = str(o['类']) || 'image';
  if (!['image', 'video', 'audio'].includes(type)) die(`--类 只能是 image/video/audio，收到 ${type}`);
  const priority = str(o['优先']) || 'draft';
  if (!['draft', 'final'].includes(priority)) die(`--优先 只能是 draft/final，收到 ${priority}`);
  const aspect = str(o['宽高比']) || str(p.aspect_ratio) || '9:16';
  const model = str(o['模型']) || '待定';

  const shots = files.P2.shots;
  const a = readAssets(dir) || blankAssets(slug);
  const byId = new Map();
  for (const g of ['characters', 'locations', 'props']) for (const x of a[g] || []) byId.set(String(x.id), { group: g, ...x });

  const jobsFile = path.join(dir, JOB_FILE);
  let old = [];
  if (fs.existsSync(jobsFile)) {
    try { old = rdJson(jobsFile).jobs || []; } catch (e) { die(`jobs.json 不是合法 JSON，先修好再重建：${jobsFile}`); }
  }
  const keep = new Map(old.map((j) => [j.job_id, j]));

  const jobs = []; const warns = [];
  shots.forEach((s) => {
    const refs = []; const bits = [];
    const base = str(s.image_prompt) || [s.shot_size, s.action || s.subject, s.env].filter(Boolean).join('，');
    if (!base) warns.push(`${s.shot_id} 没有 image_prompt/action，任务 prompt 会太空`);
    const chars = Array.isArray(s.characters_in_shot) ? s.characters_in_shot : String(s.characters_in_shot || '').split(/[,，\s]+/).filter(Boolean);
    for (const cid of chars) {
      const c = byId.get(String(cid));
      if (!c) { warns.push(`${s.shot_id} 引用的 ${cid} 不在 assets.json（拿不到一致性词）`); refs.push(String(cid)); continue; }
      refs.push(String(c.id));
      bits.push(`【${c.name} 一致性】${c.consistency_prompt || c.visual_anchor}`);
    }
    for (const lid of [s.location_id, ...(Array.isArray(s.locations) ? s.locations : [])].filter(Boolean)) {
      const l = byId.get(String(lid));
      if (!l) { warns.push(`${s.shot_id} 引用的场景 ${lid} 不在 assets.json`); continue; }
      if (!refs.includes(String(l.id))) { refs.push(String(l.id)); bits.push(`【${l.name}】${l.visual_anchor}`); }
    }
    for (const pid of (Array.isArray(s.props) ? s.props : []).filter(Boolean)) {
      const pr = byId.get(String(pid));
      if (!pr) { warns.push(`${s.shot_id} 引用的道具 ${pid} 不在 assets.json`); continue; }
      if (!refs.includes(String(pr.id))) { refs.push(String(pr.id)); bits.push(`【${pr.name}】${pr.visual_anchor}`); }
    }
    const jobId = `J_${s.shot_id}`;
    const prev = keep.get(jobId) || {};
    const job = {
      job_id: jobId, shot_id: s.shot_id, type,
      asset_refs: refs,
      prompt: [base, ...bits].filter(Boolean).join('\n'),
      negative: str(s.negative_prompt) || '低清, 变形, 水印',
      aspect_ratio: aspect,
      seed: prev.seed ?? hashSeed(`${slug}|${s.shot_id}`),
      model: str(o['模型']) ? model : (prev.model || model),
      reference_image: str(o['参考图']) || prev.reference_image || '',
      priority,
      status: prev.status || 'pending',
    };
    if (prev.output_path) job.output_path = prev.output_path;
    jobs.push(job);
  });
  if (!jobs.length) die('分镜表里没有镜头，先 加分镜');
  wrJson(jobsFile, { version: 1, project: slug, generated: now(), aspect_ratio: aspect, type, priority, jobs });
  event(dir, 'jobs', { count: jobs.length, type, priority, warns: warns.length });
  const withRefs = jobs.filter((j) => j.asset_refs.length).length;
  if (o['json']) {
    console.log(JSON.stringify({ ok: true, project: slug, file: rel(jobsFile), count: jobs.length, type, priority, aspect_ratio: aspect, with_asset_refs: withRefs, jobs: jobs.map((j) => ({ job_id: j.job_id, shot_id: j.shot_id, asset_refs: j.asset_refs, seed: j.seed, status: j.status })), warnings: warns }, null, 2));
  } else {
    console.log(`✓ 已出 ${jobs.length} 条${type}任务（${priority}）· ${jobsFile}`);
    console.log(`  带资产引用的 ${withRefs} 条 · 画幅 ${aspect} · 模型 ${model}`);
    jobs.slice(0, 6).forEach((j) => console.log(`    ${j.job_id}  refs=${j.asset_refs.join(',') || '—'}  seed=${j.seed}`));
    if (jobs.length > 6) console.log(`    … 还有 ${jobs.length - 6} 条`);
    if (warns.length) { console.log(`  ⚠ ${warns.length} 条提示：`); warns.slice(0, 6).forEach((w) => console.log(`    · ${w}`)); }
    console.log(`  下一步：生成后把 output_path 回填 jobs.json → node 工具\\剪辑\\剪辑.mjs 时间线 --项目 ${slug}`);
  }
}

// P5 时间线：按分镜表生成 timeline.json（video/subtitle/audio + 渲染参数），导出靠它
function cmdTimeline(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug);
  const { p, files, errs } = validate(dir);
  if (errs.length) {
    if (o['json']) console.log(JSON.stringify({ ok: false, project: slug, error: '分镜表还没过校验，先修再排时间线', error_count: errs.length, items: errItems(slug, errs) }, null, 2));
    else {
      console.log(`✗ 分镜表未过校验，不能排时间线（${errs.length} 项）：`);
      errItems(slug, errs).slice(0, 12).forEach((it) => console.log(`  · [${it.镜号}] ${it.问题}\n      → ${it.怎么修}`));
    }
    process.exit(1);
  }
  const shots = files.P2 && Array.isArray(files.P2.shots) ? files.P2.shots : null;
  if (!shots) die('还没有分镜表：先 加分镜 --项目 X（shotlist.json 不存在或里面没有 shots 数组）');
  const fps = Number(o['帧率']) || Number(p.fps) || 30;
  const mediaDir = (str(o['素材目录']) || `视频素材/${slug}`).replace(/\\/g, '/').replace(/\/+$/, '');
  const video = []; const subtitle = []; const missing = [];
  let t = 0;
  shots.forEach((s, i) => {
    const d = Number(s.duration) || 0;
    const src = str(s.video) || str(s.clip) || `${mediaDir}/${s.shot_id}.mp4`;
    const abs = path.isAbsolute(src) ? src : path.join(LIB, src);
    if (!fs.existsSync(abs)) missing.push(src);
    const cid = `V${String(i + 1).padStart(2, '0')}`;
    video.push({ id: cid, clip_id: cid, source_shot_id: s.shot_id, source: src, start: +t.toFixed(3), in: 0, out: d });
    const txt = str(s.subtitle) || str(s.dialogue);
    if (txt) subtitle.push({ start: +t.toFixed(3), end: +(t + d).toFixed(3), text: txt, shot_id: s.shot_id });
    t += d;
  });
  if (!subtitle.length) die('没有字幕：给镜头补 --字幕 或 --台词（srt 只从这里来）');
  const bgm = str(o['bgm']);
  const audio = bgm ? [{ clip_id: 'A01', source: bgm, start: 0, volume: Number(o['bgm音量']) || 0.25 }] : [];
  const tlFile = path.join(dir, TIMELINE_FILE);
  const doc = {
    version: 1, project: slug, fps, duration_sec: +t.toFixed(2),
    tracks: { video, overlay: [], audio, subtitle },
    transitions: [],
    missing_assets: missing,
    render_settings: {
      draft: str(o['低清']) || '720p / crf28 / aac96k',
      final: str(o['终版']) || '1080p / crf18 / aac192k',
      aspect_ratio: str(p.aspect_ratio) || '9:16',
      fps,
    },
    preview_notes: `${slug} · 由 剪辑.mjs 时间线 生成（${now()}）`,
  };
  wrJson(tlFile, doc);
  event(dir, 'timeline', { count: video.length, subtitles: subtitle.length, missing: missing.length });
  if (o['json']) {
    console.log(JSON.stringify({ ok: true, project: slug, file: rel(tlFile), duration_sec: doc.duration_sec, clips: video.length, subtitles: subtitle.length, missing_assets: missing, render_settings: doc.render_settings }, null, 2));
  } else {
    console.log(`✓ 时间线已生成 ${video.length} 段 / ${doc.duration_sec}s · 字幕 ${subtitle.length} 条 · ${tlFile}`);
    if (missing.length) { console.log(`  ⚠ ${missing.length} 段素材还不在盘上（先出片再回填，导出会照写路径）：`); missing.slice(0, 8).forEach((m) => console.log(`    · ${m}`)); }
    console.log(`  下一步：node 工具\\剪辑\\剪辑.mjs 导出 --项目 ${slug}（生成 concat/srt/ffmpeg 命令）`);
  }
}

// ---------------------------------------------------------------- 预演
// 分镜卡 animatic：调 分镜卡.mjs --跑，成功后把产物路径/时长写回 project.json.preview；失败不写、非 0 退出
function probeDur(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { encoding: 'utf8' });
  const v = Number(String(r.stdout || '').trim());
  return v > 0 ? +v.toFixed(2) : null;
}
function cmdPreview(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug);
  const { p, files, errs } = validate(dir);
  if (errs.length) {
    event(dir, 'preview', { ok: false, reason: 'validate', errors: errs.length });
    if (o['json']) {
      console.log(JSON.stringify({ ok: false, project: slug, error: '校验未过，先修分镜表', error_count: errs.length, items: errItems(slug, errs) }, null, 2));
    } else {
      const items = errItems(slug, errs);
      console.log(`✗ 校验未过，不能预演（${errs.length} 项）：`);
      items.forEach((it) => console.log(`  · [${it.镜号}] ${it.问题}\n      → ${it.怎么修}`));
    }
    process.exit(1);
  }
  if (!files.P2) die('没有 shotlist.json，先加分镜再预演（P2）');

  const shots = files.P2.shots || [];
  const total = +shots.reduce((n, s) => n + (Number(s.duration) || 0), 0).toFixed(2);
  const argv = [ANIMATIC, '--项目', slug, '--跑'];
  for (const k of ['音轨', '宽', '高']) if (o[k] && o[k] !== true) argv.push(`--${k}`, String(o[k]));

  const t0 = Date.now();
  const r = spawnSync(process.execPath, argv, { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 900000 });
  const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
  if (r.status !== 0) {
    event(dir, 'preview', { ok: false, reason: 'animatic', exit: r.status });
    console.error(out.split('\n').slice(-8).join('\n'));
    die(`分镜卡预演失败（exit ${r.status}）——project.json.preview 未写入`);
  }
  const outFile = path.join(OUT, '成片', `${slug}-animatic.mp4`);
  if (!fs.existsSync(outFile)) die(`分镜卡报成功但没找到产物：${outFile}`);
  const dur = probeDur(outFile);
  if (!dur) die(`产物读不出时长：${outFile}`);
  const drift = +(dur - total).toFixed(2);
  const at = now();
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  if (Math.abs(drift) > 1) {
    event(dir, 'preview', { ok: false, reason: 'duration_drift', dur, total, drift });
    die(`预演片长 ${dur}s 与分镜合计 ${total}s 差 ${drift}s（要求 ≤1s），project.json.preview 未写入`);
  }
  p.preview = { file: rel(outFile), dur, at };
  writeProject(dir, p);
  event(dir, 'preview', { ok: true, file: rel(outFile), dur, total, drift, secs, by: '分镜卡 animatic' });
  if (o['json']) {
    console.log(JSON.stringify({ ok: true, project: slug, file: rel(outFile), abs: outFile, dur, total, drift, secs: Number(secs), at }, null, 2));
  } else {
    console.log(`✓ 预演已出片 ${rel(outFile)}`);
    console.log(`  片长 ${dur}s · 分镜合计 ${total}s · 偏差 ${drift.toFixed(2)}s · 耗时 ${secs}s · ${shots.length} 镜`);
    console.log(`  已写回 project.json.preview（${at}）`);
  }
}

// ---------------------------------------------------------------- 清单
function cmdList(o) {
  const slug = o['项目']; if (!slug || slug === true) noProj(o);
  const dir = projDir(slug);
  const p = readProject(dir);
  event(dir, 'list', { stage: p.stage, status: p.status });
  console.log(`项目 ${p.slug}（${p.title}）`);
  console.log(`  阶段 ${p.stage} / ${p.status}   目标 ${p.target_duration_sec}s · ${p.aspect_ratio} · ${p.style || '-（未填风格）'}`);
  const lines = STAGES.map((st) => {
    const f = path.join(dir, STAGE_FILE[st]);
    const ok = fs.existsSync(f);
    const gate = GATED.has(st) ? (p.history.some((h) => h.to === nextOf(st)) ? ' 已过门' : ' 待确认') : '';
    return `  ${ok ? '✓' : '·'} ${st} ${STAGE_FILE[st].padEnd(14)} ${ok ? `${(fs.statSync(f).size / 1024).toFixed(1)} KB` : ''}${st === p.stage ? '  ← 当前' : ''}${gate}`;
  });
  console.log(lines.join('\n'));
  console.log(`  历史 ${p.history.length} 条 · 事件 ${fs.existsSync(path.join(dir, 'events.jsonl')) ? rd(path.join(dir, 'events.jsonl')).trim().split('\n').length : 0} 条`);
  console.log(`  目录 ${dir}`);
}

// ---------------------------------------------------------------- main
const { cmd, opts } = args();
const table = { 音频: audioMain, init: cmdInit, 导入素材: cmdImport, 资产清单: cmdAssets, 存想法: cmdSaveIdea, 存方向: cmdSaveCandidates, 选方向: cmdChooseCandidate, 存剧本: cmdSaveScript, 加分镜: cmdAddShot, 加资产: cmdAddAsset, 出图任务: cmdJobs, 时间线: cmdTimeline, 校验: cmdCheck, 预演: cmdPreview, 退回: cmdBack, 推进: cmdAdvance, 确认: cmdConfirm, 导出: cmdExport, 清单: cmdList };
if (!table[cmd]) {
  console.log('剪辑.mjs — 剪辑场景阶段门工作流\n');
  console.log('  node 剪辑.mjs init     --项目 <名> [--标题 xx] [--时长 30] [--风格 xx] [--画幅 9:16] [--受众 xx] [--语言 中文]');
  console.log('  node 剪辑.mjs 导入素材 --项目 <名> --文件 <路径> [--文件 <路径>…] [--json]');
  console.log('  node 剪辑.mjs 资产清单 --项目 <名> [--json]');
  console.log('  node 剪辑.mjs 存想法   --项目 <名> --文件 <json>           # {idea}    ← 面板调用');
  console.log('  node 剪辑.mjs 存方向   --项目 <名> --文件 <json>           # {candidates:[…≥3]}');
  console.log('  node 剪辑.mjs 选方向   --项目 <名> --id <候选id>           # {chosen}');
  console.log('  node 剪辑.mjs 存剧本   --项目 <名> --文件 <json>           # {sections:[{no,action,line,dur}]}');
  console.log('  node 剪辑.mjs 加分镜   --项目 <名> [--镜头 \'{"duration":3}\'] [--时长 3 --景别 近景 --台词 xx …] [--json]');
  console.log('  node 剪辑.mjs 加资产   --项目 <名> --类 角色|场景|道具 --id C01 --名 阿杰 --锚点 "原文" [--一致词 xx] [--json]');
  console.log('  node 剪辑.mjs 出图任务 --项目 <名> [--类 image|video] [--优先 draft|final] [--模型 xx] [--json]');
  console.log('  node 剪辑.mjs 时间线   --项目 <名> [--素材目录 视频素材/<名>] [--bgm <路径>] [--json]');
  console.log('  node 剪辑.mjs 校验     --项目 <名> [--json]');
  console.log('  node 剪辑.mjs 预演     --项目 <名> [--音轨 <路径>] [--宽 720 --高 1280] [--json]   # 分镜卡 animatic');
  console.log('  node 剪辑.mjs 退回     --项目 <名> [--到 P1] [--确认] [--json]   # 退回上一阶段，清下游产物');
  console.log('  node 剪辑.mjs 推进     --项目 <名> --阶段 P2');
  console.log('  node 剪辑.mjs 推进     --项目 <名> --确认        # 门放行');
  console.log('  node 剪辑.mjs 确认     --项目 <名>');
  console.log('  node 剪辑.mjs 导出     --项目 <名> [--终版]');
  console.log('  node 剪辑.mjs 清单     --项目 <名>');
  console.log('  node 剪辑.mjs 音频     检查|测响度|混音 --项目 <名>   # 音频契约：audio.yaml');
  process.exit(cmd ? 1 : 0);
}
try { table[cmd](opts); } catch (e) {
  if (opts.json) { console.log(JSON.stringify({ ok: false, error: e.message }, null, 2)); process.exit(1); }
  die(e.message);
}
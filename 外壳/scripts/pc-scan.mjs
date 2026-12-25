#!/usr/bin/env node
/**
 * pc-scan.mjs —— 「本地电脑」场景面板的数据生产者
 * ---------------------------------------------------------------------------
 * 谁在等这份数据：renderer/renderers.js 的 renderers['pc-toplarge'] / ['pc-junk']
 *   ① 磁盘大户排行  ② 可清理体检
 *   两块面板只认下面这个文件，自己不会扫盘（渲染层没有列目录 IPC）：
 *       <外壳>\data\pc-cleanup-scan.json
 *   面板每 15~20 秒重读一次 ⇒ 本脚本跑完 **不用重启 GUI**，十几秒内自己就变了。
 *
 * 为什么会有这个脚本：
 *   2026-12-09 面板一直显示「还没扫过」，查下来是 renderers.js 的注释里写着
 *   "由 scripts\pc-scan.mjs 产出"，但仓库里根本没有这个文件 —— 面板在等一个没人生产的文件。
 *
 * 用法（在 外壳 目录下）：
 *   node scripts\pc-scan.mjs              # 全盘扫，目录 ≥0.5 GB 才进榜
 *   node scripts\pc-scan.mjs --min-gb 2   # 只关心更大的
 *   node scripts\pc-scan.mjs --drive C    # 只扫 C 盘（调试用，快）
 *   node scripts\pc-scan.mjs --no-junk    # 不量可清理项
 *
 * 输出的 JSON 结构（改字段前先看 renderers.js:12343 与 :12397 怎么读）：
 *   { scannedAt, tookSec, minGb, drives:[],
 *     items:[{path,gb}],                    // 全盘排行（嵌套去重，见下）
 *     byDrive:{C:[{path,gb}], ...},         // 单盘排行（点分区卡时面板切这个）
 *     junk:[{k,gb,path,note}], junkTotalGb }
 *
 * 「嵌套去重」是什么：父目录和子目录都超线时只留父目录。
 *   F:\AIBuShu 54 GB 里头套着 StrataData 44 GB —— 两个都列出来等于同一块空间报两遍，
 *   排行榜就没用了。所以自下而上算完尺寸后，父目录一旦超线，就把它的子项从榜上摘掉。
 * ---------------------------------------------------------------------------
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHELL_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(SHELL_DIR, 'data');
const OUT_FILE = path.join(DATA_DIR, 'pc-cleanup-scan.json');

// ---- 参数 ----
const argv = process.argv.slice(2);
const argVal = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const MIN_GB = Math.max(0, Number(argVal('--min-gb', 0.5)) || 0.5);
const ONLY_DRIVE = String(argVal('--drive', '') || '').toUpperCase().replace(/:$/, '');
const DO_JUNK = !argv.includes('--no-junk');
const MAX_ITEMS = 60;         // 面板只画得下那么多行，多了也没人看
const MAX_PER_DRIVE = 30;

const GB = (bytes) => bytes / (1024 ** 3);
const r2 = (n) => Math.round(n * 100) / 100;

// ---- 哪些目录不进去 ----
// 只在**整盘遍历**时跳过：$Recycle.Bin 虽然不进去，但它的体积单独量（它就是常见的大户）。
const SKIP_NAMES = new Set([
  'System Volume Information',   // 系统卷影，普通权限读不了
  '$Recycle.Bin',                // 单独量，见 junk
  'Recovery',
]);

// ---- 可清理项候选 ----
// 只有"删了不会坏"的才放这里。用户在 §记忆 里定的规矩：清理=直接删，不留暂存。
// 想加新候选，别改代码：在 <外壳>\data\pc-cleanup-junk.json 里写数组，
//   [{ "k": "显示名", "path": "绝对路径", "note": "说明" }, ...]
// 同名 path 会覆盖默认项。
function defaultJunk() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const list = [
    { k: '用户临时文件', path: os.tmpdir(), note: 'TEMP，重启后大半可重建；正在被占用的文件删不掉是正常的' },
    { k: 'Windows 临时文件', path: 'C:\\Windows\\Temp', note: '' },
    { k: '崩溃转储', path: path.join(local, 'CrashDumps'), note: '报错时留下的内存快照，单个可能几百 MB' },
    { k: 'Windows 更新缓存', path: 'C:\\Windows\\SoftwareDistribution\\Download', note: '删了下次更新会重下' },
  ];
  return list;
}

async function loadJunkCandidates() {
  const base = defaultJunk();
  // 各盘回收站
  for (const d of await listDrives()) {
    base.push({ k: `回收站 ${d}:`, path: `${d}:\\$Recycle.Bin`, note: '清空回收站就没了，确认里面没有想找回的东西' });
  }
  // 可选覆盖
  const cfgFile = path.join(DATA_DIR, 'pc-cleanup-junk.json');
  try {
    const cfg = JSON.parse(await fsp.readFile(cfgFile, 'utf8'));
    if (Array.isArray(cfg)) {
      for (const it of cfg) {
        if (!it || !it.path) continue;
        const i = base.findIndex((b) => b.path.toLowerCase() === String(it.path).toLowerCase());
        const rec = { k: it.k || path.basename(it.path), path: it.path, note: it.note || '' };
        if (i >= 0) base[i] = rec; else base.push(rec);
      }
    }
  } catch { /* 没有配置文件 = 用默认 */ }
  return base;
}

async function listDrives() {
  const out = [];
  const isWin = process.platform === 'win32';
  if (!isWin) return ['/'];
  for (let i = 0; i < 26; i++) {
    const letter = String.fromCharCode(65 + i);
    try {
      await fsp.access(`${letter}:\\`);
      out.push(letter);
    } catch { /* 不存在 */ }
  }
  return out;
}

// ===========================================================================
// 遍历：一次 DFS 同时干三件事 —— 量目录尺寸、记大户、记可清理项尺寸
// ===========================================================================
class Scanner {
  constructor(minBytes, junkMap) {
    this.minBytes = minBytes;
    this.junkMap = junkMap;        // lower(path) -> 候选对象（命中即在遍历时就量好，省一次遍历）
    this.junkSizes = new Map();    // lower(path) -> bytes
    this.records = [];             // {path, bytes} 超线目录，待嵌套去重
    this.files = 0;
    this.dirs = 0;
    this.denied = 0;
  }

  /** 返回该目录总字节 */
  async walk(dir) {
    const lower = dir.toLowerCase();
    const isJunk = this.junkMap.has(lower);
    let total = 0;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      this.denied++;
      if (isJunk) this.junkSizes.set(lower, 0);
      return 0;
    }
    this.dirs++;

    const files = [];
    const dirs = [];
    for (const e of entries) {
      // 符号链接/联接点（junction）一律不跟：会重复计算，还可能死循环
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (SKIP_NAMES.has(e.name)) {
          // 回收站虽然不进去算尺寸，但它自己是个可清理项，得单独量
          const p = path.join(dir, e.name);
          const jl = p.toLowerCase();
          if (this.junkMap.has(jl)) this.junkSizes.set(jl, await this.sizeOfDir(p));
          continue;
        }
        dirs.push(path.join(dir, e.name));
      } else if (e.isFile()) {
        files.push(path.join(dir, e.name));
      }
    }

    // 文件：分批并发 stat（单文件串行太慢，一万个小文件能卡半天）
    const BATCH = 64;
    for (let i = 0; i < files.length; i += BATCH) {
      const chunk = files.slice(i, i + BATCH);
      const sizes = await Promise.all(chunk.map((f) => fsp.stat(f).then((s) => s.size, () => 0)));
      for (const s of sizes) total += s;
      this.files += chunk.length;
    }

    // 子目录：串行递归（并发递归容易把句柄吃光，收益也不大）
    for (const d of dirs) total += await this.walk(d);

    if (total >= this.minBytes) this.records.push({ path: dir, bytes: total });
    if (isJunk) this.junkSizes.set(lower, total);
    return total;
  }

  /** 兜底：整目录硬量（回收站这类被 SKIP 的名字） */
  async sizeOfDir(dir) {
    let total = 0;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return 0; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) total += await this.sizeOfDir(p);
      else if (e.isFile()) total += await fsp.stat(p).then((s) => s.size, () => 0);
    }
    return total;
  }

  /** 嵌套去重：父目录一旦上榜，把它的子孙从榜上摘掉 */
  dedupe() {
    // 盘根（C:\ 这种）不上榜：它就是整个盘，占一行毫无信息量，还会把它的子项全压掉
    const recs = this.records.filter((r) => !/^[a-z]:[\\/]*$/i.test(r.path));
    // 大的在前；同尺寸时**浅的在前**（post-order 会把子目录先插进来，不这样排就变成子目录吃父目录）
    const depth = (p) => p.split(/[\\/]/).filter(Boolean).length;
    recs.sort((a, b) => (b.bytes - a.bytes) || (depth(a.path) - depth(b.path)));
    const norm = (p) => p.replace(/[\\/]+$/, '').toLowerCase();   // F:\ → f:
    const kept = [];
    for (const rec of recs) {
      const p = norm(rec.path);
      const nested = kept.some((k) => p === k.p || p.startsWith(k.p + path.sep));
      if (!nested) kept.push({ p, rec });
    }
    return kept.map((k) => k.rec);
  }
}

// ===========================================================================
async function main() {
  const t0 = Date.now();
  const startedAt = new Date().toISOString();
  console.log(`[pc-scan] 开始 ${startedAt}`);
  console.log(`[pc-scan] 阈值 ${MIN_GB} GB${ONLY_DRIVE ? ` · 只扫 ${ONLY_DRIVE}:` : ' · 全盘'}`);

  const drives = (await listDrives()).filter((d) => !ONLY_DRIVE || d === ONLY_DRIVE);
  const junkCandidates = DO_JUNK ? await loadJunkCandidates() : [];
  // 只保留在本轮扫描范围内的候选；盘符不在 drives 里的不量
  const junk = junkCandidates.filter((j) => {
    const root = path.parse(j.path).root.toUpperCase().replace(':\\', '');
    return drives.includes(root);
  });
  const junkMap = new Map(junk.map((j) => [path.normalize(j.path).toLowerCase(), j]));

  const minBytes = MIN_GB * (1024 ** 3);
  const sc = new Scanner(minBytes, junkMap);

  const perDrive = {};
  for (const d of drives) {
    const root = `${d}:\\`;
    const before = sc.records.length;
    const t1 = Date.now();
    try {
      await sc.walk(root);
    } catch (e) {
      console.warn(`[pc-scan] ${root} 遍历中断：${e && e.message}`);
    }
    const mine = sc.records.slice(before);
    // 单盘也做嵌套去重
    const tmp = new Scanner(minBytes, new Map());
    tmp.records = mine;
    perDrive[d] = tmp.dedupe().slice(0, MAX_PER_DRIVE);
    console.log(`[pc-scan] ${root} 完成 ${((Date.now() - t1) / 1000).toFixed(1)}s · 累计目录 ${sc.dirs} · 文件 ${sc.files}`);
  }

  const all = sc.dedupe().slice(0, MAX_ITEMS);

  const junkOut = junk
    .map((j) => {
      const b = sc.junkSizes.get(path.normalize(j.path).toLowerCase()) || 0;
      return { k: j.k, gb: r2(GB(b)), path: j.path, note: j.note || '', _b: b };
    })
    .filter((j) => j._b > 0)
    .sort((a, b) => b._b - a._b)
    .map(({ _b, ...rest }) => rest);

  const out = {
    scannedAt: startedAt,
    tookSec: Math.round((Date.now() - t0) / 100) / 10,
    minGb: MIN_GB,
    drives,
    items: all.map((r) => ({ path: r.path, gb: r2(GB(r.bytes)) })),
    byDrive: Object.fromEntries(
      Object.entries(perDrive).map(([d, list]) => [d, list.map((r) => ({ path: r.path, gb: r2(GB(r.bytes)) }))]),
    ),
    junk: junkOut,
    junkTotalGb: r2(junkOut.reduce((a, j) => a + j.gb, 0)),
    stats: { dirs: sc.dirs, files: sc.files, denied: sc.denied },
  };

  await fsp.mkdir(DATA_DIR, { recursive: true });
  // 先写临时文件再改名：面板可能正好在这时重读，不能让它读到半个 JSON
  const tmpFile = OUT_FILE + '.tmp';
  await fsp.writeFile(tmpFile, JSON.stringify(out, null, 2), 'utf8');
  await fsp.rename(tmpFile, OUT_FILE);

  console.log(`[pc-scan] 大户 ${out.items.length} 条 · 可清理 ${out.junk.length} 项 合计 ${out.junkTotalGb} GB`);
  console.log(`[pc-scan] 用时 ${out.tookSec}s · 目录 ${sc.dirs} · 文件 ${sc.files} · 读不了 ${sc.denied}`);
  console.log(`[pc-scan] 已写入 ${OUT_FILE}（面板 15~20 秒内自己刷新，不用重启 GUI）`);
}

main().catch((e) => {
  console.error('[pc-scan] 失败：', e);
  process.exit(1);
});
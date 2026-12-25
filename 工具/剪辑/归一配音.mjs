// 配音归一（定点迭代）：volume → acompressor → alimiter，反复逼近目标 RMS
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const lib = path.join(ROOT, '剪辑库', '视频素材', '音频');
const vo = path.join(lib, 'vo');
const raw = path.join(vo, '_raw');
const TARGET = -17;
const CEIL = 0.5;

function levels(file) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  const out = String(r.stdout || '') + String(r.stderr || '');
  const mean = /mean_volume:\s*(-?[\d.]+) dB/.exec(out);
  const max = /max_volume:\s*(-?[\d.]+) dB/.exec(out);
  return { mean: mean ? +mean[1] : NaN, max: max ? +max[1] : NaN };
}
const r1 = (n) => Math.round(n * 10) / 10;

const files = fs.readdirSync(vo).filter(f => f.endsWith('.wav') && !f.includes('.p1.') && !f.includes('.p2.'));
for (const f of files) {
  const src = path.join(raw, f);
  const dst = path.join(vo, f);
  if (!fs.existsSync(src)) fs.copyFileSync(dst, src);
  let g = r1(TARGET - levels(src).mean);
  let lv = { mean: NaN, max: NaN };
  for (let i = 0; i < 4; i += 1) {
    const chain = `volume=${g}dB,acompressor=threshold=0.15:ratio=4:attack=5:release=120,alimiter=limit=${CEIL}:level=disabled`;
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', src, '-af', chain, '-ar', '44100', '-ac', '2', dst]);
    lv = levels(dst);
    if (Math.abs(TARGET - lv.mean) < 0.3) break;
    g = r1(g + (TARGET - lv.mean));
  }
  console.log(`${f.padEnd(16)} RMS ${lv.mean} dB · 峰值 ${lv.max} dB（增益 ${g}）`);
}
#!/usr/bin/env node
/**
 * 看片.mjs — B站视频 → 音频 → 逐字稿（一次性跑完）
 *
 * 用法:
 *   node 工具\看片\看片.mjs BV1qrxD6qEcY
 *   node 工具\看片\看片.mjs https://www.bilibili.com/video/BV1qrxD6qEcY --delete-audio
 *
 * 产物（默认）: 工作区\看片\<BV>\{audio.m4a, 逐字稿.txt, 逐字稿.srt}
 * 依赖: 工具\bin\yt-dlp.exe · ffmpeg · Python + faster-whisper（见 转写.py）
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const arg = process.argv[2];
if (!arg) { console.error('用法: node 工具\\看片\\看片.mjs <BV号或视频URL> [--delete-audio]'); process.exit(2); }
const delAudio = process.argv.includes('--delete-audio');
const m = String(arg).match(/BV[0-9A-Za-z]+/);
const bv = m ? m[0] : arg;
const url = bv.startsWith('BV') ? `https://www.bilibili.com/video/${bv}` : arg;

const ytdlp = path.join(ROOT, '工具', 'bin', 'yt-dlp.exe');
const py = process.env.FW_PY || '<机主>\\AppData\\Local\\Programs\\Python\\Python312\\python.exe';
const dir = path.join(ROOT, '工作区', '看片', bv);
fs.mkdirSync(dir, { recursive: true });
const audio = path.join(dir, 'audio.m4a');

function run(cmd, args, env) {
  const r = spawnSync(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, ...(env || {}) } });
  if (r.error) { console.error('✗ 启动失败:', cmd, String(r.error)); return 1; }
  return r.status ?? 1;
}

if (!fs.existsSync(audio) || fs.statSync(audio).size < 1024 * 100) {
  console.log(`[1/2] 下载音频 ${bv}`);
  const st = run(ytdlp, ['--no-playlist', '-f', 'ba/b', '-x', '--audio-format', 'm4a', '--audio-quality', '5',
    '-o', path.join(dir, 'audio.%(ext)s'), url]);
  if (st !== 0) { console.error('✗ 下载失败（可能需要 cookies：加 --cookies-from-browser chrome）'); process.exit(st); }
} else {
  console.log(`[1/2] 已有音频，跳过下载`);
}

console.log(`[2/2] 转写（首次会下载模型）`);
const st = run(py, [path.join(ROOT, '工具', '看片', '转写.py'), audio, path.join(dir, '逐字稿')],
  { HF_ENDPOINT: process.env.HF_ENDPOINT || 'https://hf-mirror.com' });
if (st !== 0) { console.error('✗ 转写失败'); process.exit(st); }
if (delAudio) { try { fs.rmSync(audio, { force: true }); } catch (e) { console.error("[降级] 工具/看片/看片.mjs:51：" + ((e && e.message) || e)) } }

console.log(`\n✓ 完成\n  目录: ${dir}\n  文本: ${path.join(dir, '逐字稿.txt')}\n  字幕: ${path.join(dir, '逐字稿.srt')}`);
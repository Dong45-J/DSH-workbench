#!/usr/bin/env node
/**
 * 出图.mjs —— 用本地 ComfyUI 出一张图
 *
 * 用法：
 *   node 出图.mjs --prompt "描述" [--width 720] [--height 1280] [--seed 123] [--out 样例]
 *
 * 做的事：
 *   1. 读 comfyui-出图.workflow.json（宽高是 {{width}}/{{height}} 占位）
 *   2. 把占位换成真值，POST 到 http://127.0.0.1:8188/prompt
 *   3. 轮询 /history/<id>，等到出图，把 PNG 落到 --out 目录
 *   4. 打印耗时、落盘路径、尺寸
 *
 * 依赖：只要求 node ≥18（内置 fetch），不装任何包。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOST = process.env.COMFY_HOST || '127.0.0.1:8188';
const WF_FILE = path.join(HERE, 'comfyui-出图.workflow.json');

const DEFAULTS = {
  width: 720,
  height: 1280,
  seed: 123456789,
  prompt:
    'a serene Chinese ink painting of bamboo forest in morning mist, tall vertical composition, minimal, elegant, soft light, high detail',
  negative_prompt:
    'blurry, low quality, deformed, watermark, text, signature, extra limbs, bad anatomy',
  out: path.join(HERE, '样例'),
};

function parseArgs(argv) {
  const o = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const take = () => argv[++i];
    if (a === '--prompt') o.prompt = take();
    else if (a === '--negative') o.negative_prompt = take();
    else if (a === '--width') o.width = Number(take());
    else if (a === '--height') o.height = Number(take());
    else if (a === '--seed') o.seed = Number(take());
    else if (a === '--out') o.out = path.resolve(take());
    else if (a === '-h' || a === '--help') {
      console.log('node 出图.mjs --prompt "..." [--width 720] [--height 1280] [--seed 1] [--out 目录]');
      process.exit(0);
    }
  }
  return o;
}

/** 把 {{key}} 占位换掉。宽高换成数字，其它换成字符串。 */
function fillPlaceholders(obj, vars) {
  const numeric = new Set(['width', 'height', 'seed', 'steps', 'cfg', 'denoise', 'batch_size']);
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v)) out[k] = walk(val);
      return out;
    }
    if (typeof v === 'string') {
      const m = v.match(/^\{\{(\w+)\}\}$/);
      if (m && m[1] in vars) {
        const key = m[1];
        const raw = vars[key];
        return numeric.has(key) ? Number(raw) : String(raw);
      }
      return v.replace(/\{\{(\w+)\}\}/g, (s, key) => (key in vars ? String(vars[key]) : s));
    }
    return v;
  };
  return walk(obj);
}

async function waitUp(timeoutMs = 120000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`http://${HOST}/system_stats`, { signal: AbortSignal.timeout(2500) });
      if (r.ok) return true;
    } catch (e) { console.error("[降级] 工具/出图/出图.mjs:85：" + ((e && e.message) || e)) }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));

  if (!(await waitUp())) {
    console.error(`连不上 ComfyUI（http://${HOST}）。先起服务：venv\\Scripts\\python.exe ComfyUI\\main.py --listen 127.0.0.1 --port 8188`);
    process.exit(1);
  }

  const wf = JSON.parse(fs.readFileSync(WF_FILE, 'utf8'));
  // seed 塞进 KSampler（节点 3），保持 workflow 文件里不带随机值
  const vars = {
    width: opt.width,
    height: opt.height,
    prompt: opt.prompt,
    negative_prompt: opt.negative_prompt,
    seed: opt.seed,
  };
  const graph = fillPlaceholders(wf, vars);
  for (const node of Object.values(graph)) {
    if (node.class_type === 'KSampler' && vars.seed !== undefined) node.inputs.seed = Number(opt.seed);
  }

  const clientId = 'dsh-' + Math.random().toString(36).slice(2, 10);
  const t0 = Date.now();

  const res = await fetch(`http://${HOST}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: graph, client_id: clientId }),
  });
  if (!res.ok) {
    console.error('提交失败', res.status, await res.text());
    process.exit(1);
  }
  const { prompt_id: pid } = await res.json();
  console.log(`已排队 prompt_id=${pid}  ${opt.width}x${opt.height}  seed=${opt.seed}`);

  // 轮询历史
  const deadline = Date.now() + 10 * 60 * 1000;
  let entry = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    const h = await fetch(`http://${HOST}/history/${pid}`);
    if (!h.ok) continue;
    const j = await h.json();
    if (j[pid]) {
      entry = j[pid];
      // 出错也算完成
      if (entry.status?.status_str === 'error') {
        console.error('出图失败：', JSON.stringify(entry.status).slice(0, 800));
        process.exit(1);
      }
      if (entry.outputs && Object.keys(entry.outputs).length) break;
    }
  }
  if (!entry) {
    console.error('超时（10 分钟）');
    process.exit(1);
  }

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  fs.mkdirSync(opt.out, { recursive: true });
  const saved = [];
  for (const [nodeId, out] of Object.entries(entry.outputs || {})) {
    for (const img of out.images || []) {
      const u = `http://${HOST}/view?filename=${encodeURIComponent(img.filename)}&subfolder=${encodeURIComponent(img.subfolder || '')}&type=${img.type || 'output'}`;
      const buf = Buffer.from(await (await fetch(u)).arrayBuffer());
      const dst = path.join(opt.out, img.filename);
      fs.writeFileSync(dst, buf);
      saved.push({ dst, bytes: buf.length });
    }
  }

  console.log(`耗时 ${elapsed} 秒（从提交到拿到图）`);
  for (const s of saved) console.log(`落盘 ${s.dst}  ${(s.bytes / 1024).toFixed(0)} KB`);
  if (!saved.length) {
    console.error('没有拿到任何图片文件');
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('异常：', e);
  process.exit(1);
});
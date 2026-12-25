# -*- coding: utf-8 -*-
"""B站/本地音视频 → 逐字稿 + SRT。
用法: python 转写.py <输入> <输出前缀> [模型]
模型默认 large-v3-turbo；首次运行会下载（可用 HF_ENDPOINT=https://hf-mirror.com 走镜像）。
"""
import os, sys, site

# 让 ctranslate2 找到 pip 装的 CUDA 运行库（cuBLAS / cuDNN）
for sp in site.getsitepackages():
    for pat in ('nvidia/cublas/bin', 'nvidia/cudnn/bin'):
        d = os.path.join(sp, pat)
        if os.path.isdir(d):
            os.environ['PATH'] = d + os.pathsep + os.environ.get('PATH', '')
            try:
                os.add_dll_directory(d)
            except Exception:
                pass

from faster_whisper import WhisperModel

src, out = sys.argv[1], sys.argv[2]
model_name = sys.argv[3] if len(sys.argv) > 3 else os.environ.get('FW_MODEL', 'large-v3-turbo')
device = os.environ.get('FW_DEVICE', 'cuda')
ctype = os.environ.get('FW_CTYPE', 'float16' if device == 'cuda' else 'int8')


def ts(t):
    h = int(t // 3600)
    m = int(t % 3600 // 60)
    s = t % 60
    return f'{h:02d}:{m:02d}:{s:06.3f}'.replace('.', ',')


print(f'[加载] {model_name} device={device} {ctype}', flush=True)
model = WhisperModel(model_name, device=device, compute_type=ctype)
print('[转写] 开始', flush=True)

segments, info = model.transcribe(src, language='zh', vad_filter=True,
                                  beam_size=5, condition_on_previous_text=False)

lines, srt = [], []
for i, seg in enumerate(segments, 1):
    text = seg.text.strip()
    if not text:
        continue
    lines.append(text)
    srt.append(f'{i}\n{ts(seg.start)} --> {ts(seg.end)}\n{text}\n')

open(out + '.txt', 'w', encoding='utf-8').write('\n'.join(lines))
open(out + '.srt', 'w', encoding='utf-8').write('\n'.join(srt))
print(f'[完成] {len(lines)} 段 · 语言={info.language} · 时长={info.duration:.1f}s', flush=True)
# 看片（B站视频 → 逐字稿）

把 B站视频变成可读的逐字稿，供「自我复盘」补录笔记、核对原话。

## 用法

```powershell
cd <工作台>
node 工具\看片\看片.mjs BV1qrxD6qEcY
```

产物：`工作区\看片\<BV>\` 下 `audio.m4a`、`逐字稿.txt`、`逐字稿.srt`。

## 组成

| 件 | 位置 | 说明 |
|---|---|---|
| yt-dlp | `工具\bin\yt-dlp.exe` | 下 B站 音频（免登录可下 1080P 以下音频） |
| ffmpeg | winget 装 | 音频转码（通常无需转，直接 m4a） |
| 转写 | `工具\看片\转写.py` | faster-whisper + large-v3-turbo，CUDA float16 |
| Python | `<机主>\AppData\Local\Programs\Python\Python312\python.exe` | 3.12.10（winget 装） |

## 实测（2026-12-10）

- 第 21 期《我怎么做记忆》6:31 音频 4.25MB，transcribe **16 秒**（≈24 倍速），233 段；
- 中文识别准，专有名词（场景、记忆、智能体）基本正确；`DSH`、场景名偶有错字，读完顺手改。

## 已知坑

- **无字幕可下**：UP 主未开 CC、B站 AI 字幕需登录也不一定有 → 必须 ASR。
- **PyAV 版本**：`faster-whisper 1.2.1` 与 `av 19` 不兼容（`metadata_errors` 参数没了）→ 已锁 `av==13.1.0`。
- **模型下载**：默认走 `HF_ENDPOINT=https://hf-mirror.com`；首次约 1.6GB。
- **登录/高清**：要 1080P+ 或看充电专属，加 `--cookies-from-browser chrome`（需先关浏览器）。
- 版权：仅个人学习留档，不二次分发。

## 批量

23 期串联（每期 2–7 分钟音频，单期 5–20 秒转写）：

```powershell
$bvs = @('BV1qrxD6qEcY','BV1auxD68EWh')
foreach ($bv in $bvs) { node 工具\看片\看片.mjs $bv }
```
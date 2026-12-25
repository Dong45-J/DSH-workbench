# LatentSync 1.5 (256px, 8GB VRAM) isolated setup for Windows box.
# ASCII only on purpose: PowerShell 5.1 reads BOM-less UTF-8 as ANSI.
$ErrorActionPreference = 'Continue'
$root = $PSScriptRoot
$repo = Join-Path $root 'LatentSync'
$venv = Join-Path $root '.venv-lipsync'
$log  = Join-Path $root 'setup.log'
$py   = Join-Path $venv 'Scripts\python.exe'
$hf   = Join-Path $venv 'Scripts\huggingface-cli.exe'

$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'
$env:HF_ENDPOINT = 'https://hf-mirror.com'
$env:HF_HOME = Join-Path $root 'hf-home'
$env:UV_LINK_MODE = 'copy'
$env:PIP_CACHE_DIR = Join-Path $root 'uv-cache'

function Log($m) { "[$((Get-Date).ToString('HH:mm:ss'))] $m" | Out-File $log -Append -Encoding utf8 }
"=== START $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') ===" | Out-File $log -Encoding utf8

Log 'stage 1: venv (python 3.10)'
if (-not (Test-Path $py)) {
  uv venv $venv --python 3.10 *>> $log
  Log "venv exit=$LASTEXITCODE  py exists=$(Test-Path $py)"
} else { Log 'venv already present' }

Log 'stage 2: torch 2.5.1 + torchvision 0.20.1 (cu121)'
uv pip install --python $py "torch==2.5.1" "torchvision==0.20.1" --index-url https://download.pytorch.org/whl/cu121 *>> $log
Log "torch exit=$LASTEXITCODE"

Log 'stage 3: runtime deps (no torch lines)'
$deps = @(
  'diffusers==0.32.2','transformers==4.48.0','accelerate==0.26.1','einops==0.7.0','omegaconf==2.3.0',
  'opencv-python==4.9.0.80','mediapipe==0.10.11','python_speech_features==0.6','librosa==0.10.1',
  'scenedetect==0.6.1','ffmpeg-python==0.2.0','imageio==2.31.1','imageio-ffmpeg==0.5.1','lpips==0.1.4',
  'face-alignment==1.4.1','huggingface-hub==0.30.2','numpy==1.26.4','kornia==0.8.0',
  'onnxruntime-gpu==1.21.0','DeepCache==0.1.1'
)
uv pip install --python $py @deps *>> $log
Log "deps exit=$LASTEXITCODE"

Log 'stage 4: decord / insightface'
uv pip install --python $py "decord==0.6.0" *>> $log
Log "decord exit=$LASTEXITCODE"
uv pip install --python $py "insightface==0.7.3" *>> $log
Log "insightface exit=$LASTEXITCODE (non-fatal if missing)"

Log 'stage 5: checkpoints LatentSync-1.5'
$ckpt = Join-Path $repo 'checkpoints'
New-Item -ItemType Directory -Force -Path $ckpt | Out-Null
if (-not (Test-Path (Join-Path $ckpt 'latentsync_unet.pt'))) {
  & $hf download ByteDance/LatentSync-1.5 --local-dir $ckpt *>> $log
  Log "hf exit=$LASTEXITCODE"
} else { Log 'checkpoints already present' }

Log 'stage 6: self check'
& $py -c "import torch,sys;print('torch',torch.__version__,'cuda',torch.cuda.is_available(),torch.cuda.get_device_name(0) if torch.cuda.is_available() else '')" *>> $log
Log "selfcheck exit=$LASTEXITCODE"
Get-ChildItem $ckpt -File | ForEach-Object { Log ("ckpt: " + $_.Name + " " + [math]::Round($_.Length/1MB,1) + "MB") }
Log '=== DONE ==='
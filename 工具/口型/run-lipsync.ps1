# Run LatentSync 1.5 (256px) inference on a face video + any wav.
# ASCII only: PowerShell 5.1 reads BOM-less UTF-8 as ANSI.
param(
  [Parameter(Mandatory=$true)][string]$Video,   # absolute path, face video
  [Parameter(Mandatory=$true)][string]$Audio,   # absolute path, speech wav
  [Parameter(Mandatory=$true)][string]$Out,     # absolute path, output mp4
  [int]$Steps = 20,
  [double]$Guidance = 1.5,
  [switch]$NoDeepCache
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$repo = Join-Path $root 'LatentSync'
$py = Join-Path $root '.venv-lipsync\Scripts\python.exe'

$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'
$env:HF_ENDPOINT = 'https://hf-mirror.com'
$env:HF_HOME = Join-Path $root 'hf-home'

$args = @(
  '-m','scripts.inference',
  '--unet_config_path','configs/unet/stage2.yaml',
  '--inference_ckpt_path','checkpoints/latentsync_unet.pt',
  '--inference_steps',"$Steps",
  '--guidance_scale',"$Guidance",
  '--video_path',$Video,
  '--audio_path',$Audio,
  '--video_out_path',$Out
)
if (-not $NoDeepCache) { $args += '--enable_deepcache' }

Push-Location $repo
try {
  & $py @args
  "INFERENCE_EXIT=$LASTEXITCODE"
} finally {
  Pop-Location
}
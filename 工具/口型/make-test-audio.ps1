# Generate a Chinese TTS wav for the lipsync pilot. ASCII-only script.
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$outDir = Join-Path $root 'test'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$wav = Join-Path $outDir 'zh-test.wav'
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$synth.SelectVoice('Microsoft Huihui Desktop')
$synth.Rate = -1
$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(48000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$synth.SetOutputToWaveFile($wav, $fmt)
$text = [IO.File]::ReadAllText((Join-Path $root 'test-text.txt'), [Text.Encoding]::UTF8)
$synth.Speak($text.Trim())
$synth.Dispose()
"saved $wav $((Get-Item $wav).Length) bytes"
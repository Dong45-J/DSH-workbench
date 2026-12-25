# 停滞扫描 的系统任务计划（T-20261211-157 拍板 ②：停滞检测走独立脚本 + 任务计划，不进壳 60s 定时器）
# 用法：
#   powershell -ExecutionPolicy Bypass -File 工具\停滞任务.ps1 注册      # 建计划任务（默认每 30 分钟）
#   powershell -ExecutionPolicy Bypass -File 工具\停滞任务.ps1 状态      # 看有没有、下次什么时候跑
#   powershell -ExecutionPolicy Bypass -File 工具\停滞任务.ps1 跑一次    # 立刻手动跑一轮（验收用）
#   powershell -ExecutionPolicy Bypass -File 工具\停滞任务.ps1 卸除      # 删任务
# 注意：注册需要管理员（Register-ScheduledTask 在未提权 shell 里 Access is denied，2026-12-11 16:46 实测）。
# 当前生效的是不需要管理员的那条：启动目录的停滞扫描 vbs → 工具\停滞扫描.mjs --每 15（常驻循环）。
# 有管理员 shell 时再跑 `停滞任务.ps1 注册`，然后删掉启动目录那个 vbs，二者只留一个，否则每轮扫两遍。
# 说明：任务只调 `node 工具\看板.mjs 停滞扫描`，脚本自己的结果写 触发审计.jsonl / 叫醒审计.jsonl / 叫醒队列。
param(
  [ValidateSet('注册', '卸除', '状态', '跑一次')][string]$动作 = '状态',
  [int]$间隔分钟 = 30
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot          # 工具\ 的上一级 = 工作台根
$Node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $Node) { $Node = (Get-Command node.exe).Source }
$Board = Join-Path $Root '工具\看板.mjs'
$LogDir = Join-Path $Root '引擎数据\.dsh\场景记忆\_共享记忆'
$TaskName = 'DSH工作台-停滞扫描'

if (-not (Test-Path $Board)) { throw "找不到 $Board（请把本脚本放在 工具\ 下）" }

function New-Action {
  $log = Join-Path $LogDir '停滞任务.log'
  $inner = "& '$Node' '$Board' 停滞扫描 *>> '$log'"
  $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($inner))
  New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument ("-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand " + $enc) `
    -WorkingDirectory $Root
}

switch ($动作) {
  '注册' {
    if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
    $trg = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
      -RepetitionInterval (New-TimeSpan -Minutes $间隔分钟) `
      -RepetitionDuration ([TimeSpan]::FromDays(3650))
    $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
      -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
    Register-ScheduledTask -TaskName $TaskName -Action (New-Action) -Trigger $trg -Settings $set `
      -Description "每 $间隔分钟 分钟扫一次 doing 卡停滞（看板.mjs 停滞扫描；只提醒，不自动转态）" -Force | Out-Null
    $t = Get-ScheduledTask -TaskName $TaskName
    Write-Output ("✓ 已注册：{0} · 状态 {1} · 每 {2} 分钟" -f $TaskName, $t.State, $间隔分钟)
  }
  '卸除' {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Output ("✓ 已卸除：{0}" -f $TaskName)
  }
  '跑一次' {
    Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    Start-Sleep -Seconds 6
    $log = Join-Path $LogDir '停滞任务.log'
    if (Test-Path $log) { Write-Output '--- 最近输出 ---'; Get-Content $log -Tail 20 }
    else { Write-Output '（还没日志；稍等再看：引擎数据\.dsh\场景记忆\_共享记忆\停滞任务.log）' }
  }
  '状态' {
    $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $t) { Write-Output ("✗ 没注册：{0}" -f $TaskName); break }
    $i = Get-ScheduledTaskInfo -TaskName $TaskName
    Write-Output ("✓ {0} · {1}" -f $TaskName, $t.State)
    Write-Output ("  上次跑：{0}（结果 {1}）" -f $i.LastRunTime, $i.LastTaskResult)
    Write-Output ("  下次跑：{0}" -f $i.NextRunTime)
  }
}
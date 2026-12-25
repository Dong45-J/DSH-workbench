' 启动.vbs —— 启动「我的工作台」
Option Explicit
Dim fso, sh, root, shellDir, engineData, electron, env
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(WScript.ScriptFullName)
shellDir = root & "\外壳"
engineData = root & "\引擎数据\.dsh"
If Not fso.FolderExists(engineData) Then fso.CreateFolder engineData
Set env = sh.Environment("PROCESS")
' 确保工作台启动时能找到 GitHub CLI / GitLab CLI
env("PATH") = "C:\Program Files\GitHub CLI;" & env("LOCALAPPDATA") & "\Programs\glab;" & env("PATH")
env("DSH_PORT") = "3083"
' 自带 Node 优先；仓库未带 node24 时用系统安装的 Node 24.22.3+
If fso.FileExists(root & "\外壳\node24\node.exe") Then env("DSH_NODE") = root & "\外壳\node24\node.exe"
On Error Resume Next
env.Remove "ELECTRON_RUN_AS_NODE"
On Error GoTo 0
env("DSH_CUSTOMER_HOME") = engineData
env("DSH_SHELL_DIR") = shellDir
electron = shellDir & "\node_modules\electron\dist\electron.exe"
If fso.FileExists(electron) Then
  sh.CurrentDirectory = shellDir
  sh.Run """" & electron & """ .", 1, False
Else
  MsgBox "还没装依赖：先在 外壳 目录里运行 npm install" & vbCrLf & shellDir, 48, "我的工作台"
End If


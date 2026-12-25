' ����.vbs ���� �������ҵĹ���̨��
Option Explicit
Dim fso, sh, root, shellDir, engineData, electron, env
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(WScript.ScriptFullName)
shellDir = root & "\���"
engineData = root & "\��������\.dsh"
If Not fso.FolderExists(engineData) Then fso.CreateFolder engineData
Set env = sh.Environment("PROCESS")
' ȷ������̨����ʱ���ҵ� GitHub CLI / GitLab CLI
env("PATH") = "C:\Program Files\GitHub CLI;" & env("LOCALAPPDATA") & "\Programs\glab;" & env("PATH")
env("DSH_PORT") = "3083"
env("DSH_NODE") = root & "\���\node24\node.exe"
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
  MsgBox "��ûװ���������� ��� Ŀ¼������ npm install" & vbCrLf & shellDir, 48, "�ҵĹ���̨"
End If


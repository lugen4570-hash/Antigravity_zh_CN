Option Explicit
Dim fso, sh, sysDir, conhostPath, psPath, args, cmd, i, a

Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
Set args = WScript.Arguments

If args.Count = 0 Then WScript.Quit 0

sysDir = sh.ExpandEnvironmentStrings("%SystemRoot%") & "\System32"
conhostPath = sysDir & "\conhost.exe"
psPath = sysDir & "\WindowsPowerShell\v1.0\powershell.exe"
If Not fso.FileExists(psPath) Then psPath = "powershell.exe"

If fso.FileExists(conhostPath) Then
  cmd = """" & conhostPath & """ --headless """ & psPath & """ -NoProfile -ExecutionPolicy Bypass -File"
Else
  cmd = """" & psPath & """ -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File"
End If

For i = 0 To args.Count - 1
  a = Replace(args(i), """", """""")
  cmd = cmd & " """ & a & """"
Next

sh.Run cmd, 0, True

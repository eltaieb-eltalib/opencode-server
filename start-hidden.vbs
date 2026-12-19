' Launches opencode-server hidden in the background (no opencode install needed).
' Put a shortcut to this file in shell:startup to run it at login.
' If the preferred port is taken, the server picks the next free one and records it in runtime.json.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh  = CreateObject("WScript.Shell")

dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir

Function ServerRunning()
  ServerRunning = False
  Set svc = GetObject("winmgmts:\\.\root\cimv2")
  ' Match node.exe and bun.exe so a manually started Bun instance also counts.
  Set procs = svc.ExecQuery("SELECT CommandLine FROM Win32_Process WHERE Name='node.exe' OR Name='bun.exe'")
  For Each p In procs
    If Not IsNull(p.CommandLine) Then
      If InStr(LCase(p.CommandLine), "server.mjs") > 0 Then ServerRunning = True
    End If
  Next
End Function

If ServerRunning() Then WScript.Quit 0

' Extra args are passed through, e.g.:
'   wscript start-hidden.vbs 3000 --proxy http://1.2.3.4:8080
' Optional: put OPENCODE_SERVER_PORT / OPENCODE_PROXY in .env instead.
arg = ""
For i = 0 To WScript.Arguments.Count - 1
  arg = arg & " """ & Replace(WScript.Arguments.Item(i), Chr(34), Chr(92) & Chr(34)) & """"
Next
sh.Run "cmd /c node server.mjs" & arg & " 1>nul 2>>server.err.log", 0, False

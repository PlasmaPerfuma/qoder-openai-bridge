' qoder-bridge silent launcher - rendered by install.ps1
' BASE = install dir, NODE = node.exe, PORT = listen port
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
base = "@BASE@"
node = "@NODE@"
port = "@PORT@"
logf = base & "\logs\bridge-stdout.log"
If fso.FileExists(logf) Then
  If fso.GetFile(logf).Size > 2097152 Then
    If fso.FileExists(base & "\logs\bridge-stdout.prev.log") Then fso.DeleteFile base & "\logs\bridge-stdout.prev.log", True
    fso.MoveFile logf, base & "\logs\bridge-stdout.prev.log"
  End If
End If
' stdout/stderr must be captured: a silently dying bridge otherwise leaves no trace.
' Note: when the first token after "cmd /c" is quoted, the whole thing needs an extra
' pair of quotes, otherwise cmd strips them and the path breaks into pieces.
q = Chr(34)
line = q & q & node & q & " " & q & base & "\bridge.cjs" & q & " >> " & q & logf & q & " 2>&1" & q
sh.Environment("PROCESS")("QODER_BRIDGE_PORT") = port
sh.CurrentDirectory = base
sh.Run "cmd /c " & line, 0, False

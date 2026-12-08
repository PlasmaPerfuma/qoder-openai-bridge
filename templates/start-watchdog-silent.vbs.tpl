' qoder-bridge watchdog silent launcher - rendered by install.ps1
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
base = "@BASE@"
node = "@NODE@"
port = "@PORT@"
logf = base & "\logs\watchdog-stdout.log"
If fso.FileExists(logf) Then
  If fso.GetFile(logf).Size > 2097152 Then
    If fso.FileExists(base & "\logs\watchdog-stdout.prev.log") Then fso.DeleteFile base & "\logs\watchdog-stdout.prev.log", True
    fso.MoveFile logf, base & "\logs\watchdog-stdout.prev.log"
  End If
End If
q = Chr(34)
line = q & q & node & q & " " & q & base & "\watchdog-bridge.cjs" & q & " >> " & q & logf & q & " 2>&1" & q
sh.Environment("PROCESS")("QODER_BRIDGE_PORT") = port
sh.CurrentDirectory = base
sh.Run "cmd /c " & line, 0, False

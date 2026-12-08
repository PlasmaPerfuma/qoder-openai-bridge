' 无窗口启动外部守护（watchdog-bridge.cjs）。要求 node 在 PATH 里。
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
base = fso.GetParentFolderName(WScript.ScriptFullName)
logf = base & "\logs\watchdog-stdout.log"
If fso.FileExists(logf) Then
  If fso.GetFile(logf).Size > 2097152 Then
    If fso.FileExists(base & "\logs\watchdog-stdout.prev.log") Then fso.DeleteFile base & "\logs\watchdog-stdout.prev.log", True
    fso.MoveFile logf, base & "\logs\watchdog-stdout.prev.log"
  End If
End If
q = Chr(34)
line = q & "node " & q & base & "\watchdog-bridge.cjs" & q & " >> " & q & logf & q & " 2>&1" & q
sh.CurrentDirectory = base
sh.Run "cmd /c " & line, 0, False

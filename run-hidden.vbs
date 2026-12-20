' Jalankan run.ps1 di folder ini tanpa window (window style 0 = hidden).
' Dipakai oleh Task Scheduler supaya tidak ada PowerShell yang nge-flash tiap jam.
Dim fso, shell, dir
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
shell.Run "powershell -NoProfile -ExecutionPolicy Bypass -File """ & dir & "\run.ps1""", 0, False

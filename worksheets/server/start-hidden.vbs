' Starts the Class Manager server with no console window, and restarts it if it crashes.
' Run at Windows sign-in by the "Class Manager" shortcut in the Startup folder
' (created by install-startup.ps1). Safe to run twice: serve.mjs exits with code 0 when
' another copy already holds the port, and this loop stops on a clean exit.
' serve.mjs writes what crashed it to server-errors.log; each restart is noted in restarts.log.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)

Do
  code = sh.Run("node """ & here & "\serve.mjs""", 0, True)
  If code = 0 Then Exit Do
  On Error Resume Next
  Set f = fso.OpenTextFile(here & "\restarts.log", 8, True)
  f.WriteLine Now & "  server exited with code " & code & ", restarting in 5 s"
  f.Close
  On Error GoTo 0
  WScript.Sleep 5000
Loop

; Upgrading an existing install normally lets the old uninstaller rename the
; previous tree into a temp directory first. NSIS 3.0's Win32 calls cannot
; reach paths past MAX_PATH, so an install tree whose unpacked runtime deps
; nest that deep makes the old uninstaller fail and the installer quit with
; "uninstall failed". Fall back to removing the old tree through an
; extended-length path before extracting the new files.
!ifndef BUILD_UNINSTALLER
  !include "LogicLib.nsh"

  !macro codepilotRemoveDirTree DIR
    # The installer's working directory is $INSTDIR from .onInit; leave it so
    # PowerShell can delete the root directory as well as its contents.
    SetOutPath $TEMP
    System::Call 'kernel32::SetEnvironmentVariableW(w "CODEPILOT_CLEANUP_DIR", w "${DIR}")'
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand JABQAHIAbwBnAHIAZQBzAHMAUAByAGUAZgBlAHIAZQBuAGMAZQAgAD0AIAAnAFMAaQBsAGUAbgB0AGwAeQBDAG8AbgB0AGkAbgB1AGUAJwAKACQARQByAHIAbwByAEEAYwB0AGkAbwBuAFAAcgBlAGYAZQByAGUAbgBjAGUAIAA9ACAAJwBTAHQAbwBwACcACgAkAHIAbwBvAHQAIAA9ACAAJABlAG4AdgA6AEMATwBEAEUAUABJAEwATwBUAF8AQwBMAEUAQQBOAFUAUABfAEQASQBSAAoAaQBmACAAKAAtAG4AbwB0ACAAJAByAG8AbwB0ACkAIAB7ACAAZQB4AGkAdAAgADIAIAB9AAoAJABwACAAPQAgACcAXABcAD8AXAAnACAAKwAgACQAcgBvAG8AdAAKAGkAZgAgACgAWwBTAHkAcwB0AGUAbQAuAEkATwAuAEQAaQByAGUAYwB0AG8AcgB5AF0AOgA6AEUAeABpAHMAdABzACgAJABwACkAKQAgAHsACgAgACAAUgBlAG0AbwB2AGUALQBJAHQAZQBtACAALQBMAGkAdABlAHIAYQBsAFAAYQB0AGgAIAAkAHAAIAAtAFIAZQBjAHUAcgBzAGUAIAAtAEYAbwByAGMAZQAgAC0ARQByAHIAbwByAEEAYwB0AGkAbwBuACAAUwB0AG8AcAAKAH0ACgBpAGYAIAAoAFsAUwB5AHMAdABlAG0ALgBJAE8ALgBEAGkAcgBlAGMAdABvAHIAeQBdADoAOgBFAHgAaQBzAHQAcwAoACQAcAApACkAIAB7ACAAZQB4AGkAdAAgADEAIAB9AAoAZQB4AGkAdAAgADAACgA='
    Pop $R5
    Pop $R8
    System::Call 'kernel32::SetEnvironmentVariableW(w "CODEPILOT_CLEANUP_DIR", w "")'
  !macroend

  !macro customUnInstallCheck
    ${If} $R0 != 0
      DetailPrint "Previous uninstaller exited with $R0; removing the install tree."
      !insertmacro codepilotRemoveDirTree $INSTDIR
      ${If} $R5 != 0
        DetailPrint "Could not remove the previous install tree (PowerShell exit $R5)."
        MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0" /SD IDOK
        SetErrorLevel 2
        Quit
      ${EndIf}
    ${EndIf}
  !macroend

  !macro customUnInstallCheckCurrentUser
    ${If} $R0 != 0
      StrCpy $R5 0
      ReadRegStr $R4 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${If} $R4 != ""
        !insertmacro codepilotRemoveDirTree $R4
      ${EndIf}
      ${If} $R5 != 0
        DetailPrint "Could not remove the previous per-user install tree (PowerShell exit $R5)."
        MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0" /SD IDOK
        SetErrorLevel 2
        Quit
      ${EndIf}
      DeleteRegKey HKCU "${UNINSTALL_REGISTRY_KEY}"
      !ifdef UNINSTALL_REGISTRY_KEY_2
        DeleteRegKey HKCU "${UNINSTALL_REGISTRY_KEY_2}"
      !endif
      DeleteRegKey HKCU "${INSTALL_REGISTRY_KEY}"
    ${EndIf}
  !macroend
!endif

; Installer hooks for Hazuki.
;
; OBS and ffmpeg (~200 MB, the "runtime") are not regular Tauri resources:
; they are installed here, and only when the installed runtime is missing or a
; different version. App updates that don't change OBS or ffmpeg then just
; replace hazuki.exe instead of rewriting hundreds of files.
;
; build.rs stages the runtime in src-tauri\runtime with:
;   runtime.nsh      !define HAZUKI_RUNTIME_VERSION "<hash>"
;   runtime.version  the same hash, copied next to hazuki.exe last
;   runtime.files    "F <file>" / "D <folder>" lines of everything installed

!include "${TAURIDIR}\runtime\runtime.nsh"

; Remove the files listed in $INSTDIR\runtime.files (an older runtime, or on
; uninstall). Folders are only removed when empty.
!macro HAZUKI_REMOVE_RUNTIME_FN UN
  Function ${UN}HazukiRemoveRuntime
    Push $R0
    Push $R1
    Push $R2
    Push $R3
    ClearErrors
    FileOpen $R0 "$INSTDIR\runtime.files" r
    IfErrors done
    next_line:
      ClearErrors
      FileRead $R0 $R1
      IfErrors close
      ; Strip the line break.
      trim:
        StrCpy $R2 $R1 1 -1
        StrCmp $R2 "$\r" cut
        StrCmp $R2 "$\n" cut
        Goto trimmed
      cut:
        StrCpy $R1 $R1 -1
        Goto trim
      trimmed:
      StrCpy $R2 $R1 2
      StrCpy $R3 $R1 "" 2
      StrCmp $R3 "" next_line
      StrCmp $R2 "F " 0 not_file
        Delete "$INSTDIR\$R3"
        Goto next_line
      not_file:
      StrCmp $R2 "D " 0 next_line
        RMDir "$INSTDIR\$R3"
        Goto next_line
    close:
    FileClose $R0
    done:
    Delete "$INSTDIR\runtime.files"
    Delete "$INSTDIR\runtime.version"
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
  FunctionEnd
!macroend
!insertmacro HAZUKI_REMOVE_RUNTIME_FN ""
!insertmacro HAZUKI_REMOVE_RUNTIME_FN "un."

!macro NSIS_HOOK_POSTINSTALL
  ; Installed runtime version ("" when there is none).
  StrCpy $R8 ""
  ClearErrors
  FileOpen $R9 "$INSTDIR\runtime.version" r
  ${IfNot} ${Errors}
    FileRead $R9 $R8
    FileClose $R9
  ${EndIf}

  ${If} $R8 == "${HAZUKI_RUNTIME_VERSION}"
  ${AndIf} ${FileExists} "$INSTDIR\obs.dll"
  ${AndIf} ${FileExists} "$INSTDIR\ffmpeg.exe"
    DetailPrint "OBS and ffmpeg are up to date (${HAZUKI_RUNTIME_VERSION})"
  ${Else}
    DetailPrint "Installing OBS and ffmpeg (${HAZUKI_RUNTIME_VERSION})"
    Call HazukiRemoveRuntime
    SetOutPath "$INSTDIR"
    File /r /x runtime.nsh /x runtime.version /x runtime.files "${TAURIDIR}\runtime\*"
    File "${TAURIDIR}\runtime\runtime.files"
    ; Last, so an interrupted install doesn't look complete.
    File "${TAURIDIR}\runtime\runtime.version"
  ${EndIf}

  ; Tauri's size for "Apps & features" leaves out the runtime; measure it all.
  ${GetSize} "$INSTDIR" "/S=0K" $InstalledSize $InstalledFileCount $InstalledDirCount
  IntFmt $InstalledSize "0x%08X" $InstalledSize
  WriteRegDWORD SHCTX "${UNINSTKEY}" "EstimatedSize" "$InstalledSize"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  Call un.HazukiRemoveRuntime
  RMDir "$INSTDIR"
!macroend

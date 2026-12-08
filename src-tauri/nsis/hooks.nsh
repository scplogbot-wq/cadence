; Cadence NSIS installer hooks (loaded by tauri-bundler before MUI pages)

!define MUI_HEADERIMAGE_RIGHT
!define MUI_WELCOMEPAGE_TITLE "Welcome to Cadence"
!define MUI_WELCOMEPAGE_TEXT "This setup will install Cadence on your computer.$\r$\n$\r$\nNo extra apps or administrator password are required. Desktop and Start Menu shortcuts will be ready in seconds.$\r$\n$\r$\nClick Next to continue."
!define MUI_CUSTOMFUNCTION_GUIINIT CadenceNormalizeLegacyVersion

Function CadenceNormalizeLegacyVersion
  ; Legacy Dec 2026 builds registered DisplayVersion "2.0.0" before the release line
  ; standardized on 1.2.x. Normalize that legacy registry entry before PageReinstall runs
  ; so SemverCompare treats 1.2.2+ as an upgrade instead of a false downgrade warning.
  Push $0
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Cadence" "DisplayVersion"
  StrCmp $0 "2.0.0" cadence_fix_legacy 0
  StrCmp $0 "2.0.0.0" cadence_fix_legacy cadence_legacy_done
  cadence_fix_legacy:
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Cadence" "DisplayVersion" "1.1.9"
  cadence_legacy_done:
  Pop $0
FunctionEnd

!macro NSIS_HOOK_POSTINSTALL
  ; Advance straight from the progress bar to the Finish page on success
  SetAutoClose true
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; Also remove Cadence's Rust Store config dir (%APPDATA%\Cadence) when user opts to delete app data
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    SetShellVarContext current
    RmDir /r "$APPDATA\Cadence"
  ${EndIf}
!macroend

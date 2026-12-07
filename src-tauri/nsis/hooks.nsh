; Cadence NSIS installer hooks (loaded by tauri-bundler before MUI pages)

!define MUI_HEADERIMAGE_RIGHT
!define MUI_WELCOMEPAGE_TITLE "Welcome to Cadence"
!define MUI_WELCOMEPAGE_TEXT "This setup will install Cadence on your computer.$\r$\n$\r$\nNo extra apps or administrator password are required. Desktop and Start Menu shortcuts will be ready in seconds.$\r$\n$\r$\nClick Next to continue."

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

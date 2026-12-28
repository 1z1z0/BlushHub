Var newStartMenuLink
Var oldStartMenuLink
Var newDesktopLink
Var oldDesktopLink
Var oldShortcutName
Var oldMenuDirectory
Var appExe
Var launchLink

!include "common.nsh"
!include "MUI2.nsh"
!include "multiUser.nsh"
!include "allowOnlyOneInstallerInstance.nsh"
!include "assistedInstaller.nsh"

!insertmacro addLangs

!ifmacrodef customHeader
  !insertmacro customHeader
!endif

Function .onInit
  Call setInstallSectionSpaceRequired

  SetOutPath $INSTDIR
  ${LogSet} on

  !ifmacrodef preInit
    !insertmacro preInit
  !endif

  !ifdef DISPLAY_LANG_SELECTOR
    !insertmacro MUI_LANGDLL_DISPLAY
  !endif

  !insertmacro check64BitAndSetRegView

  ${IfNot} ${UAC_IsInnerInstance}
    !insertmacro ALLOW_ONLY_ONE_INSTALLER_INSTANCE
  ${EndIf}

  !insertmacro initMultiUser

  !ifmacrodef customInit
    !insertmacro customInit
  !endif

  !ifmacrodef addLicenseFiles
    InitPluginsDir
    !insertmacro addLicenseFiles
  !endif
FunctionEnd

!include "installUtil.nsh"
!include "installer.nsh"

!macro doStartApp
  HideWindow
  !insertmacro StartApp
!macroend

Section "install" INSTALL_SECTION_ID
  ${if} $hasPerMachineInstallation == "1"
  ${andIf} ${Silent}
    ${ifNot} ${UAC_IsAdmin}
      ShowWindow $HWNDPARENT ${SW_HIDE}
      !insertmacro UAC_RunElevated
      ${Switch} $0
        ${Case} 0
          ${Break}
        ${Case} 1223
          ${Break}
        ${Default}
          MessageBox mb_IconStop|mb_TopMost|mb_SetForeground "Unable to elevate, error $0"
          ${Break}
      ${EndSwitch}
      Quit
    ${else}
      !insertmacro setInstallModePerAllUsers
    ${endIf}
  ${endIf}

  InitPluginsDir

  ${IfNot} ${Silent}
    SetDetailsPrint none
  ${endif}

  StrCpy $appExe "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  !insertmacro setLinkVars

  ${ifNot} ${UAC_IsInnerInstance}
    !insertmacro CHECK_APP_RUNNING
  ${endif}

  Var /GLOBAL keepShortcuts
  StrCpy $keepShortcuts "false"
  !insertMacro setIsTryToKeepShortcuts
  ${if} $isTryToKeepShortcuts == "true"
    ReadRegStr $R1 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" KeepShortcuts
    ${if} $R1 == "true"
    ${andIf} ${FileExists} "$appExe"
      StrCpy $keepShortcuts "true"
    ${endIf}
  ${endif}

  ; Preserve user-placed offline `installers/` before running the previous version's uninstaller
  ; (older v0.2.3 uninstallers executed `RMDir /r "$INSTDIR"` during first upgrade).
  StrCpy $R3 ""
  StrCpy $R4 ""
  StrCpy $R5 "$INSTDIR"
  ReadRegStr $R2 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${if} $R2 != ""
  ${andIf} ${FileExists} "$R2\*.*"
    StrCpy $R5 "$R2"
  ${endIf}
  ${if} ${FileExists} "$R5\installers\*.*"
    CreateDirectory "$PLUGINSDIR\preserved_installers_root"
    CopyFiles /SILENT "$R5\installers\*.*" "$PLUGINSDIR\preserved_installers_root"
    IfErrors 0 +3
      MessageBox mb_IconStop|mb_TopMost "无法在升级前备份离线安装包目录（$R5\installers），为防止数据丢失已中止升级。"
      Abort
    StrCpy $R3 "1"
  ${endIf}
  ${if} ${FileExists} "$R5\resources\installers\*.*"
    CreateDirectory "$PLUGINSDIR\preserved_installers_res"
    CopyFiles /SILENT "$R5\resources\installers\*.*" "$PLUGINSDIR\preserved_installers_res"
    IfErrors 0 +3
      MessageBox mb_IconStop|mb_TopMost "无法在升级前备份离线安装包目录（$R5\resources\installers），为防止数据丢失已中止升级。"
      Abort
    StrCpy $R4 "1"
  ${endIf}

  !insertmacro uninstallOldVersion SHELL_CONTEXT
  !insertmacro handleUninstallResult SHELL_CONTEXT

  ${if} $installMode == "all"
    !insertmacro uninstallOldVersion HKEY_CURRENT_USER
    !insertmacro handleUninstallResult HKEY_CURRENT_USER
  ${endIf}

  SetOutPath $INSTDIR

  !ifdef UNINSTALLER_ICON
    File /oname=uninstallerIcon.ico "${UNINSTALLER_ICON}"
  !endif

  !insertmacro extractEmbeddedAppPackage

  ${if} $R3 == "1"
    CreateDirectory "$INSTDIR\installers"
    CopyFiles /SILENT "$PLUGINSDIR\preserved_installers_root\*.*" "$INSTDIR\installers"
  ${endIf}
  ${if} $R4 == "1"
    CreateDirectory "$INSTDIR\resources\installers"
    CopyFiles /SILENT "$PLUGINSDIR\preserved_installers_res\*.*" "$INSTDIR\resources\installers"
  ${endIf}
  ${if} $installMode == "all"
    SetShellVarContext current
  ${endif}
  !insertmacro copyFile "$EXEPATH" "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  ${if} $installMode == "all"
    SetShellVarContext all
  ${endif}
  WriteUninstaller "$INSTDIR\${UNINSTALL_FILENAME}"

  !insertmacro registryAddInstallInfo
  !insertmacro addStartMenuLink $keepShortcuts
  !insertmacro addDesktopLink $keepShortcuts

  ${if} ${FileExists} "$newStartMenuLink"
    StrCpy $launchLink "$newStartMenuLink"
  ${else}
    StrCpy $launchLink "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${endIf}

  !ifmacrodef registerFileAssociations
    !insertmacro registerFileAssociations
  !endif

  !ifmacrodef customInstall
    !insertmacro customInstall
  !endif

  ${if} ${isForceRun}
  ${andIf} ${Silent}
    !insertmacro doStartApp
  ${endIf}
SectionEnd

Function setInstallSectionSpaceRequired
  !insertmacro setSpaceRequired ${INSTALL_SECTION_ID}
FunctionEnd

Section "Uninstall"
  SectionIn RO
  SetShellVarContext current
  nsExec::ExecToStack 'taskkill /F /IM "${APP_EXECUTABLE_FILENAME}"'
  Pop $0
  Pop $1
  Sleep 400

  Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
  Delete "$SMPROGRAMS\${SHORTCUT_NAME}.lnk"
  !ifdef MENU_FILENAME
    RMDir /r "$SMPROGRAMS\${MENU_FILENAME}"
  !endif

  SetOutPath $TEMP
  ; Remove only BlushHub-owned application binaries/resources so user-placed offline
  ; `installers/` packages and custom files in $INSTDIR survive upgrades & uninstalls.
  Delete "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  Delete "$INSTDIR\${UNINSTALL_FILENAME}"
  Delete "$INSTDIR\uninstallerIcon.ico"
  Delete "$INSTDIR\*.dll"
  Delete "$INSTDIR\*.pak"
  Delete "$INSTDIR\*.bin"
  Delete "$INSTDIR\*.dat"
  Delete "$INSTDIR\*.json"
  Delete "$INSTDIR\LICENSE*"
  Delete "$INSTDIR\LICENSES*"
  Delete "$INSTDIR\THIRD_PARTY_NOTICES.md"
  Delete "$INSTDIR\version"
  RMDir /r "$INSTDIR\locales"
  RMDir /r "$INSTDIR\swiftshader"
  Delete "$INSTDIR\resources\app.asar"
  Delete "$INSTDIR\resources\app-update.yml"
  Delete "$INSTDIR\resources\elevate.exe"
  Delete "$INSTDIR\resources\icon.ico"
  RMDir /r "$INSTDIR\resources\app.asar.unpacked"
  ; Non-recursive RMDir removes directories only when empty, preserving user `installers/`
  RMDir "$INSTDIR\resources"
  RMDir "$INSTDIR"

  DeleteRegKey HKCU "${UNINSTALL_REGISTRY_KEY}"
  !ifdef UNINSTALL_REGISTRY_KEY_2
    DeleteRegKey HKCU "${UNINSTALL_REGISTRY_KEY_2}"
  !endif
  DeleteRegKey HKCU "${INSTALL_REGISTRY_KEY}"
  System::Call 'shell32::SHChangeNotify(i, i, i, i) v (0x08000000, 0, 0, 0)'
SectionEnd

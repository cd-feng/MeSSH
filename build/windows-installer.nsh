!macro customWelcomePage
  !insertmacro skipPageIfUpdated
  !insertmacro MUI_PAGE_WELCOME
!macroend

; 用户选好范围和目录后，才检查最终的 $INSTDIR，避免取消向导也会创建默认安装目录。
!macro customPageAfterChangeDir
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW MeSSHCheckInstallDir
  Function MeSSHCheckInstallDir
    !insertmacro checkMeSSHDestination
  FunctionEnd
!macroend

!macro customInit
  IfSilent 0 +2
  Call MeSSHCheckInstallDir
!macroend

; NSIS 默认将 7z 复制失败也显示为“应用无法关闭”。在卸载旧版之前单独报出目录错误。
!macro checkMeSSHDestination
  Push $R9
  ClearErrors
  CreateDirectory "$INSTDIR"
  IfErrors messhWriteFailed
  GetTempFileName $R9 "$INSTDIR"
  IfErrors messhWriteFailed
  Delete "$R9"
  IfErrors messhWriteFailed
  Goto messhWriteOK

  messhWriteFailed:
    MessageBox MB_OK|MB_ICONSTOP "无法写入安装目录：$\r$\n$INSTDIR$\r$\n$\r$\n请将安装包复制到个人下载目录后重新运行，并检查安装目录是否可写。" /SD IDOK
    SetErrorLevel 5
    Quit
  messhWriteOK:
    Pop $R9
!macroend

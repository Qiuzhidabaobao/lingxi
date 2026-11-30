; ============================================================
; 灵析管理 安装程序附加脚本
;
; 需求：安装完成后，删除「安装包所在文件夹」里的旧版安装包
; （只删本软件的 Setup 文件，不碰其它文件，保持原有安装界面不变）。
; 由 package.json 的 build.nsis.include 引入。
; ============================================================

!include "LogicLib.nsh"
!include "WordFunc.nsh"

!ifndef BUILD_UNINSTALLER

; electron-builder 的安装收尾钩子：文件写完后执行清理
!macro customInstall
  Call DeleteOldSetupPackages
!macroend

; 清理 $EXEDIR 下版本低于当前 ${VERSION} 的本软件安装包：
; - 灵析管理-Setup-<版本>.exe（新名称）
; - 设计文件管理系统-Setup-<版本>.exe（改名前的旧名称）
; 以及它们对应的 .blockmap；正在运行的当前安装包一定跳过。
Function DeleteOldSetupPackages
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5

  ; ---- 新名称：灵析管理-Setup-x.y.z.exe ----
  StrCpy $R4 "灵析管理-Setup-"
  StrLen $R5 $R4
  FindFirst $R0 $R1 "$EXEDIR\灵析管理-Setup-*.exe"
  ling_loop:
    StrCmp $R1 "" ling_done
    StrCmp $R1 "$EXEFILE" ling_next
    StrCpy $R2 $R1 "" $R5
    StrCpy $R2 $R2 -4
    ${VersionCompare} "$R2" "${VERSION}" $R3
    ${If} $R3 == "2"
      Delete "$EXEDIR\$R1"
      Delete "$EXEDIR\$R1.blockmap"
    ${EndIf}
  ling_next:
    FindNext $R0 $R1
    Goto ling_loop
  ling_done:
  FindClose $R0

  ; ---- 旧名称：设计文件管理系统-Setup-x.y.z.exe ----
  StrCpy $R4 "设计文件管理系统-Setup-"
  StrLen $R5 $R4
  FindFirst $R0 $R1 "$EXEDIR\设计文件管理系统-Setup-*.exe"
  old_loop:
    StrCmp $R1 "" old_done
    StrCmp $R1 "$EXEFILE" old_next
    StrCpy $R2 $R1 "" $R5
    StrCpy $R2 $R2 -4
    ${VersionCompare} "$R2" "${VERSION}" $R3
    ${If} $R3 == "2"
      Delete "$EXEDIR\$R1"
      Delete "$EXEDIR\$R1.blockmap"
    ${EndIf}
  old_next:
    FindNext $R0 $R1
    Goto old_loop
  old_done:
  FindClose $R0

  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

!endif

; Inno Setup 6 安装包，在线更新要求 Authenticode 签名。
#ifndef AppVersion
  #error "Pass the version from the built runtime using scripts/build-installer.ps1"
#endif
#ifndef NumericVersion
  #error "Missing Windows numeric file version"
#endif
#ifndef RuntimeDirectory
  #define RuntimeDirectory "..\.cache\windows-runtime"
#endif
#ifndef CoreHostFile
  #define CoreHostFile RuntimeDirectory + "\core\nodex-corehost.exe"
#endif
#define NodexAppGuid "63226769-EF1E-4F84-859F-3CD874A80948"
#include "..\apps\windows\windows\Windows\NodexTaskbarId.h"
[Setup]
AppId={{{#NodexAppGuid}}
AppName=Nodex
AppPublisher=Nodex
AppVersion={#AppVersion}
VersionInfoVersion={#NumericVersion}
VersionInfoProductVersion={#NumericVersion}
VersionInfoTextVersion={#AppVersion}
VersionInfoProductTextVersion={#AppVersion}
DefaultDirName={autopf}\Nodex
UsePreviousAppDir=yes
UsePreviousTasks=yes
UsePreviousLanguage=yes
DefaultGroupName=Nodex
PrivilegesRequired=admin
ChangesAssociations=yes
; RNW 依赖 Windows 10 1903 起提供的系统 icu.dll。
MinVersion=10.0.18362
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\.cache\windows-packages
OutputBaseFilename=nodex-windows-amd64-setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
SetupIconFile=..\apps\windows\windows\Windows\Windows.ico
WizardImageFile=..\apps\windows\tools\installer-wizard.png
WizardSmallImageFile=..\apps\windows\windows\Windows.Package\Images\Square150x150Logo.scale-200.png
DisableStartupPrompt=yes
; 首次安装使用系统界面语言，更新时沿用安装语言。
ShowLanguageDialog=no
LanguageDetectionMethod=uilanguage
; 安装助手仅协调同一用户的客户端退出，禁用 Restart Manager 的跨会话关闭。
CloseApplications=no
CloseApplicationsFilter=nodex.exe,nodex-corehost.exe
RestartApplications=no
UninstallDisplayIcon={app}\nodex.exe
UninstallFilesDir={app}\tools
[Languages]
Name: "chinesesimplified"; MessagesFile: "languages\ChineseSimplified.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"
[Dirs]
; 配置根目录允许写入，各账户使用私有子目录，卸载时不删除用户配置。
Name: "{app}\config"; Permissions: users-modify; Flags: uninsneveruninstall
[Files]
; 退出助手位于压缩流开头，可在安装准备阶段独立运行。
Source: "{#RuntimeDirectory}\tools\nodex-installer-helper.exe"; DestName: "nodex-install-shutdown.exe"; Flags: dontcopy
; 安装助手与 TUN 提权宿主共用同一份签名文件，通配复制排除原始副本。
Source: "{#CoreHostFile}"; DestName: "nodex-install-corehost.exe"; Flags: dontcopy
Source: "{#CoreHostFile}"; DestDir: "{app}\core"; DestName: "nodex-corehost.exe"; Flags: ignoreversion
Source: "{#RuntimeDirectory}\*"; DestDir: "{app}"; Excludes: "\core\nodex-corehost.exe,\config\*,\.app-*\*,\.previous-app-*\*,*.pdb,*~,nodex-native-test.exe"; Flags: ignoreversion recursesubdirs createallsubdirs
[Icons]
Name: "{group}\Nodex"; Filename: "{app}\nodex.exe"; IconFilename: "{app}\nodex.exe"; AppUserModelID: "{#NODEX_TASKBAR_APP_ID}"
Name: "{autodesktop}\Nodex"; Filename: "{app}\nodex.exe"; IconFilename: "{app}\nodex.exe"; AppUserModelID: "{#NODEX_TASKBAR_APP_ID}"; Tasks: desktopicon
[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"
[Registry]
; 协议关联写入 HKLM，不受提权所用管理员账户影响。
Root: HKLM; Subkey: "Software\Classes\nodex"; ValueType: string; ValueData: "URL:nodex"
Root: HKLM; Subkey: "Software\Classes\nodex"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKLM; Subkey: "Software\Classes\nodex\DefaultIcon"; ValueType: string; ValueData: "{app}\nodex.exe,0"
Root: HKLM; Subkey: "Software\Classes\nodex\shell\open\command"; ValueType: string; ValueData: """{app}\nodex.exe"" ""%1"""
Root: HKLM; Subkey: "Software\Classes\clash"; ValueType: string; ValueData: "URL:clash"
Root: HKLM; Subkey: "Software\Classes\clash"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKLM; Subkey: "Software\Classes\clash\DefaultIcon"; ValueType: string; ValueData: "{app}\nodex.exe,0"
Root: HKLM; Subkey: "Software\Classes\clash\shell\open\command"; ValueType: string; ValueData: """{app}\nodex.exe"" ""%1"""
[Run]
Filename: "{app}\nodex.exe"; Description: "{cm:LaunchProgram,Nodex}"; Flags: nowait postinstall skipifsilent runasoriginaluser; Check: IsFirstInstall
[Code]
var
  IsUpgrade: Boolean;
  RelaunchRequested: Boolean;
  PostInstallCompleted: Boolean;
  PostInstallFailed: Boolean;
  ShutdownHelpersExtracted: Boolean;
  PreviousInstallDirectory: String;
  PreviousInstallRemoved: Boolean;
  RestoreOwnedStartup: Boolean;

const
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{{#NodexAppGuid}}_is1';
  CommandMessage = $0111;

function GetDialogControlId(Control: HWND): Integer;
  external 'GetDlgCtrlID@user32.dll stdcall';

procedure InitializeWizard;
var
  Index: Integer;
begin
  { 仅凭本产品的机器安装记录判断升级，准备阶段仍验证卸载程序与安装路径。 }
  IsUpgrade := RegKeyExists(HKLM64, UninstallKey);
  for Index := 1 to ParamCount do
    if CompareText(ParamStr(Index), '/NODEXRELAUNCH') = 0 then
      RelaunchRequested := True;
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := IsUpgrade and (PageID <> wpReady);
end;

procedure CurPageChanged(CurPageID: Integer);
var
  ButtonHandle: HWND;
begin
  { Inno 要求进入准备页前保留 wpReady。等待窗口显示后自动执行安装。 }
  if IsUpgrade and not WizardSilent and (CurPageID = wpReady) then begin
    ButtonHandle := WizardForm.NextButton.Handle;
    { BN_CLICKED 的通知码为 0。直接向父窗发送通知，无需用户先激活安装窗。 }
    PostMessage(WizardForm.NextButton.Parent.Handle, CommandMessage,
      GetDialogControlId(ButtonHandle) and $FFFF, ButtonHandle);
  end;
end;

function IsFirstInstall: Boolean;
begin
  Result := not IsUpgrade;
end;

function InstallerProcessId: LongWord;
  external 'GetCurrentProcessId@kernel32.dll stdcall';

procedure RemoveOwnedProtocol(const Scheme: String);
var
  Command: String;
  Key: String;
begin
  Key := 'Software\Classes\' + Scheme;
  { 关联可能已被用户改给其他客户端，卸载时只移除仍由本安装拥有的项目。 }
  if RegQueryStringValue(HKLM, Key + '\shell\open\command', '', Command) then
    if CompareText(Command, '"' + ExpandConstant('{app}\nodex.exe') + '" "%1"') = 0 then
      RegDeleteKeyIncludingSubkeys(HKLM, Key);
end;

function RunShutdownCommand(const ProgramPath, Arguments: String; AsOriginalUser: Boolean; var ExitCode: Integer): Boolean;
begin
  ExitCode := -1;
  try
    if AsOriginalUser then
      Result := ExecAsOriginalUser(ProgramPath, Arguments, '', SW_HIDE, ewWaitUntilTerminated, ExitCode)
    else
      Result := Exec(ProgramPath, Arguments, '', SW_HIDE, ewWaitUntilTerminated, ExitCode);
  except
    Result := False;
  end;
end;

function StopInstalledPrograms(AsOriginalUser: Boolean): String;
var
  ExitCode: Integer;
  HelperPath: String;
  CorePath: String;
  NeedsAdministrator: Boolean;
begin
  Result := '';
  if AsOriginalUser then begin
    if not ShutdownHelpersExtracted then begin
      ExtractTemporaryFile('nodex-install-shutdown.exe');
      ExtractTemporaryFile('nodex-install-corehost.exe');
      ShutdownHelpersExtracted := True;
    end;
    HelperPath := ExpandConstant('{tmp}\nodex-install-shutdown.exe');
    CorePath := ExpandConstant('{tmp}\nodex-install-corehost.exe');
  end else begin
    HelperPath := ExpandConstant('{app}\tools\nodex-installer-helper.exe');
    CorePath := ExpandConstant('{app}\core\nodex-corehost.exe');
    { 卸载兼容先前的同层布局；只取本安装目录，绝不任意搜索别处的辅助程序。 }
    if not FileExists(HelperPath) then HelperPath := ExpandConstant('{app}\nodex-installer-helper.exe');
    if not FileExists(CorePath) then CorePath := ExpandConstant('{app}\nodex-corehost.exe');
  end;
  if not FileExists(HelperPath) then begin Result := '缺少安全退出辅助程序，已停止覆盖，请修复安装包。'; Exit; end;
  { 先退出 UI，防止界面轮询重新拉起核心；辅助程序等到确切 UI 进程已结束才成功。 }
  if not RunShutdownCommand(HelperPath, '--ui', AsOriginalUser, ExitCode) then begin Result := '无法启动安全退出程序，已停止覆盖。'; Exit; end;
  NeedsAdministrator := ExitCode = 5;
  if NeedsAdministrator and AsOriginalUser then begin
    { 必须由原用户核对安装器进程 TokenUser；查不到或其他管理员 SID 都拒绝。 }
    if (not RunShutdownCommand(HelperPath, '--same-user ' + IntToStr(InstallerProcessId), True, ExitCode)) or (ExitCode <> 0) then begin
      Result := '无法确认管理员授权与当前用户属于同一 Windows 账户，未停止其他账户的程序，已停止覆盖。'; Exit;
    end;
    if (not RunShutdownCommand(HelperPath, '--ui', False, ExitCode)) or (ExitCode <> 0) then begin Result := '未能确认 Nodex 已正常退出，已停止覆盖。'; Exit; end;
    { 再以原用户确认；不能把管理员自己没有实例误报为原用户已退出。 }
    if (not RunShutdownCommand(HelperPath, '--ui', True, ExitCode)) or (ExitCode <> 0) then begin Result := '未能确认当前用户的 Nodex 已退出，已停止覆盖。'; Exit; end;
  end else if ExitCode <> 0 then begin Result := '未能确认 Nodex 已正常退出，已停止覆盖。'; Exit; end;
  { 新版静态核心工具只连接现有本用户 IPC；不会启动核心、读取候选配置或强杀进程。 }
  if not FileExists(CorePath) then begin Result := '缺少内核安全退出程序，已停止覆盖。'; Exit; end;
  if RunShutdownCommand(CorePath, '--shutdown', AsOriginalUser, ExitCode) and (ExitCode = 0) then Exit;
  if AsOriginalUser then begin
    if RunShutdownCommand(HelperPath, '--same-user ' + IntToStr(InstallerProcessId), True, ExitCode) and (ExitCode = 0) then
      if RunShutdownCommand(CorePath, '--shutdown', False, ExitCode) and (ExitCode = 0) then
        if RunShutdownCommand(CorePath, '--shutdown', True, ExitCode) and (ExitCode = 0) then Exit;
  end;
  Result := '无法确认内核已安全停止并恢复代理，已停止覆盖，现有配置保留。';
end;

procedure FailPostInstall(const Reason: String);
begin
  { 后台更新只记录失败，交给安装器的退出码处理；交互安装继续显示原有错误。 }
  PostInstallFailed := True;
  Log(Reason);
  SuppressibleMsgBox(Reason, mbError, MB_OK, IDOK);
  Abort;
end;

function GetCustomSetupExitCode: Integer;
begin
  Result := 0;
  if PostInstallFailed then Result := 15;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ProtocolScript: String;
  StopError: String;
  ExitCode: Integer;
  Succeeded: Boolean;
  StartupCommand: String;
  StartupTarget: String;
begin
  if CurStep = ssPostInstall then begin
    { 迁移到新的安装目录时，PrepareToInstall 阶段尚无目标 EXE 可调用。 }
    { 文件就绪后再次按原用户安全退出旧实例，防止新界面复用旧目录的内核。 }
    StopError := StopInstalledPrograms(True);
    if StopError <> '' then FailPostInstall(StopError);
    if (PreviousInstallDirectory <> '') and (CompareText(RemoveBackslashUnlessRoot(PreviousInstallDirectory), RemoveBackslashUnlessRoot(ExpandConstant('{app}'))) <> 0) then begin
      { 原用户只补自己 SID 的配置，已存在的新配置不被覆盖，旧目录保留。 }
      if (not RunShutdownCommand(ExpandConstant('{tmp}\nodex-install-shutdown.exe'),
        '--migrate-config "' + PreviousInstallDirectory + '" "' + ExpandConstant('{app}') + '"', True, ExitCode)) or (ExitCode <> 0) then
        FailPostInstall('程序文件已安装，但原用户配置迁移失败。旧安装目录的 config 已保留，未启动新程序。');
    end;
    if RestoreOwnedStartup then begin
      { 旧卸载器会移除其自启动项；只恢复核验过的开启意图，不恢复任何外部命令。 }
      StartupTarget := '"' + ExpandConstant('{app}\nodex.exe') + '"';
      StartupCommand := '';
      if (not RegValueExists(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', 'Nodex')) or
         (RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', 'Nodex', StartupCommand) and
          ((CompareText(StartupCommand, '"' + PreviousInstallDirectory + '\nodex.exe"') = 0) or
           (CompareText(StartupCommand, StartupTarget) = 0))) then
        if not RegWriteStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', 'Nodex', StartupTarget) then begin
          Log('程序已安装，但无法恢复原有的自启动设置。');
          SuppressibleMsgBox('程序已安装，但无法恢复原有的自启动设置。请在常规设置中重新开启。', mbError, MB_OK, IDOK);
        end;
    end;
    { 按用户要求直接接管这两个协议，移除原用户覆盖后使用上述机器关联。 }
    { 固定两个协议键，不接收外部路径、不改 UserChoice，也不遍历其他用户。 }
    { 缺键正常跳过；拒绝访问等真实错误必须显式提示，不能误报已关联成功。 }
    ProtocolScript := '$ErrorActionPreference = ''Stop''; try { ' +
      'foreach ($key in @(''Registry::HKEY_CURRENT_USER\Software\Classes\nodex'', ' +
      '''Registry::HKEY_CURRENT_USER\Software\Classes\clash'')) { ' +
      'if (Test-Path -LiteralPath $key -ErrorAction Stop) { ' +
      'Remove-Item -LiteralPath $key -Recurse -Force -ErrorAction Stop } }; exit 0 } catch { exit 1 }';
    ExitCode := -1;
    try
      Succeeded := ExecAsOriginalUser(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
        '-NoLogo -NoProfile -NonInteractive -Command "' + ProtocolScript + '"',
        '', SW_HIDE, ewWaitUntilTerminated, ExitCode);
    except
      Succeeded := False;
    end;
    if (not Succeeded) or (ExitCode <> 0) then begin
      Log('原用户订阅协议覆盖清理失败，退出码：' + IntToStr(ExitCode));
      SuppressibleMsgBox('程序已安装，但无法完成订阅链接关联。请检查原用户的注册表操作权限后重新安装。', mbError, MB_OK, IDOK);
    end;
    PostInstallCompleted := True;
  end else if (CurStep = ssDone) and (IsUpgrade or RelaunchRequested) and PostInstallCompleted then begin
    { [Run] 的普通条目先于 ssPostInstall。等旧进程退出、配置迁移完成后，才以原用户启动新版。 }
    try
      Succeeded := ExecAsOriginalUser(ExpandConstant('{app}\nodex.exe'), '', ExpandConstant('{app}'), SW_SHOWNORMAL, ewNoWait, ExitCode);
    except
      Succeeded := False;
    end;
    if not Succeeded then FailPostInstall('Nodex 已更新，但无法自动打开。请从开始菜单打开 Nodex。');
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Location: String;
  UninstallCommand: String;
  StartupCommand: String;
  ExitCode: Integer;
begin
  { 安装使用提权前的账户停止同一用户的实例，不误查授权管理员的另一个 SID。 }
  Result := StopInstalledPrograms(True);
  if Result <> '' then Exit;
  if PreviousInstallRemoved then Exit;
  if not RegQueryStringValue(HKLM64, UninstallKey, 'InstallLocation', Location) then Exit;
  if not RegQueryStringValue(HKLM64, UninstallKey, 'UninstallString', UninstallCommand) then begin
    Result := '已有安装缺少正常卸载信息，未覆盖原程序。'; Exit;
  end;
  Location := RemoveBackslashUnlessRoot(ExpandFileName(Location));
  UninstallCommand := RemoveQuotes(UninstallCommand);
  { 固定 AppId 的卸载器必须就在其登记安装根内，不执行带额外参数或指向外部的命令。 }
  if (Location = '') or ((CompareText(ExtractFileDir(UninstallCommand), Location) <> 0) and
     (CompareText(ExtractFileDir(UninstallCommand), Location + '\tools') <> 0)) or
     (CompareText(ExtractFileExt(UninstallCommand), '.exe') <> 0) or (Pos('unins', Lowercase(ExtractFileName(UninstallCommand))) <> 1) or
     (not FileExists(UninstallCommand)) then begin
    Result := '已有安装的卸载路径无效，未执行外部程序或覆盖原安装。'; Exit;
  end;
  { 旧卸载器只识别自身用户，其他管理员凭据授权不能拿来停止另一账户的实例。 }
  if (not RunShutdownCommand(ExpandConstant('{tmp}\nodex-install-shutdown.exe'), '--same-user ' + IntToStr(InstallerProcessId), True, ExitCode)) or (ExitCode <> 0) then begin
    Result := '旧版卸载需由同一 Windows 账户授权。当前管理员账户与原用户不一致，原程序及 config 已保留。'; Exit;
  end;
  RestoreOwnedStartup := RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', 'Nodex', StartupCommand) and
    (CompareText(StartupCommand, '"' + Location + '\nodex.exe"') = 0);
  PreviousInstallDirectory := Location;
  if (not RunShutdownCommand(UninstallCommand, '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART', False, ExitCode)) or (ExitCode <> 0) then begin
    Result := '已有版本未能正常卸载，未覆盖新文件，config 已保留。'; Exit;
  end;
  if RegKeyExists(HKLM64, UninstallKey) then begin
    Result := '无法确认已有版本已完成卸载，未覆盖新文件，config 已保留。'; Exit;
  end;
  PreviousInstallRemoved := True;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  StopError: String;
  StartupCommand: String;
begin
  if CurUninstallStep = usUninstall then begin
    { 卸载阶段没有原用户代理，保留失败即中止的策略。 }
    StopError := StopInstalledPrograms(False);
    if StopError <> '' then RaiseException(StopError);
    RemoveOwnedProtocol('nodex');
    RemoveOwnedProtocol('clash');
    { 只清理指向本次安装目录的登录启动，不误删其他目录的开发版本。 }
    if RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', 'Nodex', StartupCommand) then
      if CompareText(StartupCommand, '"' + ExpandConstant('{app}\nodex.exe') + '"') = 0 then
        RegDeleteValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', 'Nodex');
  end;
end;

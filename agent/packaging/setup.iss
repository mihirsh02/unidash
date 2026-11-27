; Windows setup wizard for the UniDash agent (Inno Setup 6).
; Built by build.sh:  ISCC /DAppVersion=2026.10.27 /DArch=amd64 packaging\setup.iss
; The wizard copies the exe, then hands over to `unidash-agent.exe install --here`,
; which registers the service, imports a previous agent, opens the firewall and
; waits until metrics are served.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef Arch
  #define Arch "amd64"
#endif

[Setup]
AppId={{C404CB54-6BE6-417C-98DB-1E2145D37573}
AppName=UniDash agent
AppVersion={#AppVersion}
AppVerName=UniDash agent {#AppVersion}
AppPublisher=Crimsoni
DefaultDirName={autopf}\UniDash
DefaultGroupName=UniDash
DisableProgramGroupPage=yes
; Always ask where to install - an update too, starting at the folder it is in.
DisableDirPage=no
UsePreviousAppDir=yes
PrivilegesRequired=admin
#if Arch == "arm64"
ArchitecturesAllowed=arm64
ArchitecturesInstallIn64BitMode=arm64
#else
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
#endif
WizardStyle=modern
SetupIconFile=icon\unidash.ico
UninstallDisplayIcon={app}\unidash-agent.exe
UninstallDisplayName=UniDash agent
OutputDir=..\dist\windows
OutputBaseFilename=unidash-agent-setup-{#AppVersion}-windows-{#Arch}
Compression=lzma2/max
SolidCompression=yes
CloseApplications=no

[Files]
Source: "..\dist\.bin\unidash-agent-windows-{#Arch}.exe"; DestDir: "{app}"; DestName: "unidash-agent.exe"; Flags: ignoreversion

[UninstallRun]
Filename: "{app}\unidash-agent.exe"; Parameters: "uninstall --keep-files"; Flags: runhidden waituntilterminated; RunOnceId: "RemoveService"

[UninstallDelete]
; Left behind by self-updates.
Type: files; Name: "{app}\unidash-agent.exe.old"
Type: files; Name: "{app}\unidash-agent.exe.new"

[Code]
var
  ServerPage: TInputQueryWizardPage;

// --- An earlier install -----------------------------------------------------
// Read from Windows' own list of installed programs (the entry this setup
// writes, under its AppId), so it is the version a person sees in Apps.

const
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{C404CB54-6BE6-417C-98DB-1E2145D37573}_is1';

function InstalledVersion(): String;
begin
  Result := '';
  if not RegQueryStringValue(HKLM, UninstallKey, 'DisplayVersion', Result) then
    Result := '';
end;

// The next number of a dotted version, consumed from S; 0 when none is left.
function NextPart(var S: String): Integer;
var
  P: Integer;
begin
  P := Pos('.', S);
  if P = 0 then begin
    Result := StrToIntDef(S, 0);
    S := '';
  end else begin
    Result := StrToIntDef(Copy(S, 1, P - 1), 0);
    S := Copy(S, P + 1, Length(S));
  end;
end;

// <0 when A is older than B, 0 the same, >0 newer: 2026.10.29.1 by its numbers.
function CompareVersions(A, B: String): Integer;
var
  I, X, Y: Integer;
begin
  Result := 0;
  for I := 1 to 4 do begin
    X := NextPart(A);
    Y := NextPart(B);
    if X <> Y then begin
      if X < Y then Result := -1 else Result := 1;
      exit;
    end;
  end;
end;

// Says what this run will do to an agent already here, and lets the person
// stop: an update, a reinstall of the same version, or a downgrade (which
// defaults to No). Silent runs - the agent updating itself - go ahead.
function InitializeSetup(): Boolean;
var
  Have, Msg: String;
  Cmp: Integer;
begin
  Result := True;
  Have := InstalledVersion();
  if (Have = '') or WizardSilent() then exit;
  Cmp := CompareVersions(Have, '{#AppVersion}');
  if Cmp < 0 then
    Msg := 'UniDash agent ' + Have + ' is installed on this machine.' + #13#10#13#10 +
      'Update it to {#AppVersion}? Its settings (UniDash address, key, certificate) are kept.'
  else if Cmp = 0 then
    Msg := 'UniDash agent {#AppVersion} is already installed on this machine.' + #13#10#13#10 +
      'Reinstall it? Its settings are kept.'
  else
    Msg := 'A newer UniDash agent, ' + Have + ', is installed on this machine.' + #13#10#13#10 +
      'Replace it with the older {#AppVersion}? Its settings are kept.';
  if Cmp > 0 then
    Result := MsgBox(Msg, mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES
  else
    Result := MsgBox(Msg, mbConfirmation, MB_YESNO) = IDYES;
end;

// The dashboard's address built into this setup (build.sh, UNIDASH_API_URL):
// the field starts with it, and left blank the agent uses it anyway.
#ifndef ApiUrl
  #define ApiUrl ""
#endif

// The address an earlier install saved, so an update starts pre-filled.
function SavedApiUrl(): String;
var
  S: AnsiString;
  I, J: Integer;
begin
  Result := '';
  if not LoadStringFromFile(ExpandConstant('{commonappdata}\UniDash\agent.json'), S) then exit;
  I := Pos('"api_url": "', S);
  if I = 0 then exit;
  S := Copy(S, I + 12, Length(S));
  J := Pos('"', S);
  if J > 0 then Result := Copy(S, 1, J - 1);
end;

procedure InitializeWizard();
begin
  ServerPage := CreateInputQueryPage(wpSelectDir,
    'UniDash server', 'Where should this machine report to?',
    'Enter the address of UniDash. A new machine also needs a one-time enrolment code ' +
    '(UniDash > Admin > Enrolment codes) before UniDash accepts it; an already enrolled one does not.' + #13#10#13#10 +
    'Without a code the agent still installs and serves metrics, and keeps trying to announce. ' +
    'Run setup again to add a code later.');
  ServerPage.Add('UniDash address (for example https://192.168.0.57):', False);
  ServerPage.Add('Enrolment code (optional):', False);
  ServerPage.Values[0] := SavedApiUrl();
  if ServerPage.Values[0] = '' then ServerPage.Values[0] := '{#ApiUrl}';
  // No certificate page: the agent carries UniDash's internal CA and
  // installs it itself (agent/unidash-ca.pem).
end;

// Whether UniDash answers its health check at this address. Only a
// reachability probe: certificate errors are ignored here (Windows may not
// trust an internal CA yet) - the agent itself verifies the certificate.
function UniDashAnswers(U: String): Boolean;
var
  Req: Variant;
  Body: String;
begin
  Result := False;
  try
    Req := CreateOleObject('WinHttp.WinHttpRequest.5.1');
    Req.SetTimeouts(3000, 3000, 3000, 5000);
    Req.Option[4] := 13056; // SslErrorIgnoreFlags: all
    Req.Option[6] := False; // do not follow redirects: agents cannot either
    Req.Open('GET', U + '/api/health', False);
    Req.Send('');
    Body := Req.ResponseText;
    Result := (Req.Status = 200) and (Pos('"status"', Body) > 0);
  except
  end;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  U: String;
begin
  Result := True;
  if CurPageID = ServerPage.ID then begin
    U := Trim(ServerPage.Values[0]);
    while (Length(U) > 0) and (U[Length(U)] = '/') do U := Copy(U, 1, Length(U) - 1);
    ServerPage.Values[0] := U;
    if (U <> '') and (Pos('https://', Lowercase(U)) <> 1) and (Pos('http://', Lowercase(U)) <> 1) then begin
      MsgBox('The address must start with https:// (or http://).', mbError, MB_OK);
      Result := False;
    end else if (U <> '') and not UniDashAnswers(U) then
      Result := MsgBox('UniDash does not answer at ' + U + '.' + #13#10#13#10 +
        'Check the address (it may be an old one), or continue to install anyway; the agent keeps trying.' + #13#10#13#10 +
        'Continue with this address?', mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES;
  end;
end;

function UpdateReadyMemo(Space, NewLine, MemoUserInfoInfo, MemoDirInfo, MemoTypeInfo,
  MemoComponentsInfo, MemoGroupInfo, MemoTasksInfo: String): String;
begin
  Result := MemoDirInfo + NewLine + NewLine + 'UniDash:' + NewLine + Space;
  if Trim(ServerPage.Values[0]) <> '' then Result := Result + ServerPage.Values[0]
  else Result := Result + '(metrics only, not reporting to UniDash)';
  if Trim(ServerPage.Values[1]) <> '' then Result := Result + NewLine + Space + 'Enrolment code: provided';
end;

// The running service holds the exe open: stop it before files are copied.
// Whether the agent's process is still alive (it holds the exe open).
function AgentRunning(): Boolean;
var
  R: Integer;
begin
  // find exits 0 when tasklist listed the image.
  Result := Exec(ExpandConstant('{cmd}'), '/c tasklist /FI "IMAGENAME eq unidash-agent.exe" /NH | find /I "unidash-agent.exe"',
    '', SW_HIDE, ewWaitUntilTerminated, R) and (R = 0);
end;

// The running service holds the exe open: stop it, and wait until it has
// really gone - up to 30 s, then force it - so the copy cannot fail on a
// locked file (a silent self-update would then leave the service stopped).
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  R, I: Integer;
begin
  Exec(ExpandConstant('{sys}\sc.exe'), 'stop unidash-agent', '', SW_HIDE, ewWaitUntilTerminated, R);
  I := 0;
  while AgentRunning() and (I < 30) do begin
    Sleep(1000);
    I := I + 1;
  end;
  if AgentRunning() then
    Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /IM unidash-agent.exe', '', SW_HIDE, ewWaitUntilTerminated, R);
  Result := '';
end;

// Whatever happened - a finished install, a failed copy, a cancel - the
// service is started again: an update must never leave the host unwatched.
// Harmless when it is already running.
procedure DeinitializeSetup();
var
  R: Integer;
begin
  Exec(ExpandConstant('{sys}\sc.exe'), 'start unidash-agent', '', SW_HIDE, ewWaitUntilTerminated, R);
end;

var
  ResultText: String;
  InstallOK: Boolean;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Params, LogFile: String;
  Output: AnsiString;
  R: Integer;
begin
  if CurStep <> ssPostInstall then exit;
  // Starting the service and waiting for its first announce takes up to
  // ~40 s: keep the bar moving and say what is happening.
  WizardForm.StatusLabel.Caption := 'Starting the UniDash agent service and contacting UniDash...';
  WizardForm.FilenameLabel.Caption := 'This can take up to a minute.';
  WizardForm.ProgressGauge.Style := npbstMarquee;
  LogFile := ExpandConstant('{tmp}\install.log');
  Params := '-elevated-log ' + AddQuotes(LogFile) + ' install --here';
  if Trim(ServerPage.Values[0]) <> '' then Params := Params + ' --api-url ' + AddQuotes(Trim(ServerPage.Values[0]));
  if Trim(ServerPage.Values[1]) <> '' then Params := Params + ' --code ' + AddQuotes(Trim(ServerPage.Values[1]));
  InstallOK := Exec(ExpandConstant('{app}\unidash-agent.exe'), Params, '', SW_HIDE, ewWaitUntilTerminated, R) and (R = 0);
  WizardForm.ProgressGauge.Style := npbstNormal;
  if not LoadStringFromFile(LogFile, Output) then Output := '';
  ResultText := String(Output);
  StringChangeEx(ResultText, #10, #13#10, True); // the agent writes Unix line ends
  if not InstallOK then
    ResultText := 'The agent was copied, but its service did not start:' + #13#10#13#10 + ResultText;
end;

// The finished page shows what the agent itself reported: service running,
// metrics served, and whether UniDash accepted the announce.
procedure CurPageChanged(CurPageID: Integer);
var
  Memo: TNewMemo;
begin
  if CurPageID <> wpFinished then exit;
  if InstallOK then
    WizardForm.FinishedHeadingLabel.Caption := 'UniDash agent is installed'
  else
    WizardForm.FinishedHeadingLabel.Caption := 'UniDash agent needs attention';
  WizardForm.FinishedLabel.Caption := 'Result:';
  Memo := TNewMemo.Create(WizardForm);
  Memo.Parent := WizardForm.FinishedPage;
  Memo.Left := WizardForm.FinishedLabel.Left;
  Memo.Top := WizardForm.FinishedLabel.Top + ScaleY(24);
  Memo.Width := WizardForm.FinishedPage.ClientWidth - Memo.Left - ScaleX(16);
  Memo.Height := ScaleY(150);
  Memo.ReadOnly := True;
  Memo.ScrollBars := ssVertical;
  Memo.WordWrap := True;
  Memo.Text := ResultText;
end;

# Silent per-user install of the NSIS installer into a temp dir, launch, sample RAM of the
# process tree (private bytes), close, uninstall. Usage:
#   powershell -File smoke-installed.ps1 -Installer <setup.exe> -InstallDir <dir> [-WaitSeconds 25] [-Samples 5]
#                                        [-MapStyle realistic|night|satellite|board] [-MapMode 3d|2d]
# -MapStyle / -MapMode start the measured run with that map look instead of the saved settings. A short first launch
# (WebView2 remote-debugging port on localhost via WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS, only for that launch) writes
# `mentalist.settings.v1` in localStorage and is closed, so the measured launch loads the map once with the right look and
# carries no state of another look; a last short launch restores the previous value. Each short launch waits (up to 45 s)
# for the page to load; a failed restore makes the run exit 1 and names the value left behind.
param(
  [Parameter(Mandatory)][string]$Installer,
  [Parameter(Mandatory)][string]$InstallDir,
  [int]$WaitSeconds = 25,
  [int]$Samples = 5,
  [ValidateSet("", "realistic", "night", "satellite", "board")][string]$MapStyle = "",
  [ValidateSet("", "3d", "2d")][string]$MapMode = ""
)
$ErrorActionPreference = "Stop"
function Get-Tree([int]$rootId) {
  $all = Get-CimInstance Win32_Process
  $ids = [System.Collections.Generic.HashSet[int]]::new()
  [void]$ids.Add($rootId)
  do { $added = $false
    foreach ($p in $all) { if ($ids.Contains([int]$p.ParentProcessId) -and $ids.Add([int]$p.ProcessId)) { $added = $true } }
  } while ($added)
  $ids | ForEach-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }
}
# /D must be the last argument and unquoted
Start-Process -FilePath $Installer -ArgumentList "/S", "/D=$InstallDir" -Wait
# the NSIS stub can return before the registry/shortcut writes finish
Start-Sleep -Seconds 3
$exe = Join-Path $InstallDir "mentalist.exe"
"installed exe exists: $(Test-Path $exe); tiles: $((Get-ChildItem (Join-Path $InstallDir 'tiles') -ErrorAction SilentlyContinue | ForEach-Object Name) -join ', ')"
$lnk = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\The Mentalist Archive.lnk"
$reg = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\The Mentalist Archive"
$ent = Get-ItemProperty $reg -ErrorAction SilentlyContinue
"uninstaller exists: $(Test-Path (Join-Path $InstallDir 'uninstall.exe'))"
"start-menu shortcut: $(Test-Path $lnk)"
"Apps entry: name='$($ent.DisplayName)' publisher='$($ent.Publisher)' icon=$($ent.DisplayIcon)"
# Runs one expression in the app page through the WebView2 debugging port and returns its string value.
function Invoke-Page([int]$port, [string]$expr) {
  $targets = Invoke-RestMethod "http://127.0.0.1:$port/json"
  $page = @($targets | Where-Object { $_.type -eq "page" })[0]
  $ws = [System.Net.WebSockets.ClientWebSocket]::new()
  try {
    $ws.ConnectAsync([uri]$page.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait()
    $msg = @{ id = 1; method = "Runtime.evaluate"; params = @{ expression = $expr; returnByValue = $true } } | ConvertTo-Json -Depth 5 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($msg)
    $ws.SendAsync([ArraySegment[byte]]::new($bytes), "Text", $true, [Threading.CancellationToken]::None).Wait()
    $buf = New-Object byte[] 65536
    $sb = [Text.StringBuilder]::new()
    do {
      $r = $ws.ReceiveAsync([ArraySegment[byte]]::new($buf), [Threading.CancellationToken]::None).Result
      [void]$sb.Append([Text.Encoding]::UTF8.GetString($buf, 0, $r.Count))
    } until ($r.EndOfMessage)
    $answer = $sb.ToString() | ConvertFrom-Json
    # An exception in the page is a failure, never an empty value (an empty previous value would delete the settings).
    if ($answer.result.exceptionDetails) { throw "page expression failed: $($answer.result.exceptionDetails.exception.description)" }
    return $answer.result.result.value
  } finally { $ws.Dispose() }
}
# Waits (bounded) until the debugging port lists the app page and its document has finished loading.
function Wait-Page([int]$port, [int]$timeoutSeconds = 45) {
  $end = (Get-Date).AddSeconds($timeoutSeconds)
  while ((Get-Date) -lt $end) {
    # The first page target can be a blank or error document without storage access: wait for the app document.
    $ready = "(function(){try{return document.readyState==='complete'&&typeof localStorage.getItem==='function'}catch(e){return false}})()"
    try { if ((Invoke-Page $port $ready) -eq $true) { return } } catch { }
    Start-Sleep -Milliseconds 500
  }
  throw "the app page was not ready on port $port after $timeoutSeconds s"
}
$override = ($MapStyle -ne "" -or $MapMode -ne "")
$port = 9333
# One short launch with the debugging port: runs the expression in the page, waits for storage to flush, closes the app.
function Invoke-Launch([string]$expr) {
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$port"
  $p = Start-Process -FilePath $exe -PassThru
  Remove-Item Env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
  try {
    Wait-Page $port
    $v = Invoke-Page $port $expr
    # localStorage commits to disk after a short delay; wait for it before the force-kill
    Start-Sleep -Seconds 6
    return $v
  } finally {
    Get-Tree $p.Id | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 3
  }
}
$previous = $null
$patched = $false
$restoreError = $null
$app = $null
# Inside try so a failed patch launch still uninstalls; the settings are restored only after a successful patch.
try {
  if ($override) {
    $patch = @{}
    if ($MapStyle -ne "") { $patch.mapStyle = $MapStyle }
    if ($MapMode -ne "") { $patch.mapMode = $MapMode }
    $patchJson = $patch | ConvertTo-Json -Compress
    $previous = Invoke-Launch "(function(){var k='mentalist.settings.v1',o=localStorage.getItem(k)||'';localStorage.setItem(k,JSON.stringify(Object.assign(JSON.parse(o||'{}'),$patchJson)));return o})()"
    $patched = $true
    "map override: $patchJson"
  }
  $app = Start-Process -FilePath $exe -PassThru
  Start-Sleep -Seconds $WaitSeconds
  $app.Refresh()
  "exited early: $($app.HasExited)"
  "main window: handle=$($app.MainWindowHandle) title='$($app.MainWindowTitle)'"
  $rows = for ($i = 1; $i -le $Samples; $i++) {
    $t = @(Get-Tree $app.Id)
    [pscustomobject]@{ Processes = $t.Count
      PrivateMB = [math]::Round(($t | Measure-Object PrivateMemorySize64 -Sum).Sum / 1MB, 1)
      WorkingSetMB = [math]::Round(($t | Measure-Object WorkingSet64 -Sum).Sum / 1MB, 1) }
    Start-Sleep -Seconds 2
  }
  $rows | Format-Table | Out-String
  "peak private MB: $(($rows | Measure-Object PrivateMB -Maximum).Maximum)"
} finally {
  if ($app) { Get-Tree $app.Id | Stop-Process -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 2
  if ($patched) {
    $restore = if (-not $previous) { "localStorage.removeItem('mentalist.settings.v1')" } else { "localStorage.setItem('mentalist.settings.v1', " + ($previous | ConvertTo-Json) + ")" }
    try { [void](Invoke-Launch "$restore; 1") } catch { $restoreError = "$_" }
  }
  Start-Sleep -Seconds 2
  $un = Join-Path $InstallDir "uninstall.exe"
  if (Test-Path $un) { Start-Process -FilePath $un -ArgumentList "/S", "_?=$InstallDir" -Wait }
  Remove-Item -Recurse -Force $InstallDir -ErrorAction SilentlyContinue
  "install dir removed: $(-not (Test-Path $InstallDir))"
  "start-menu shortcut removed: $(-not (Test-Path $lnk))"
  "Apps entry removed: $(-not (Test-Path $reg))"
}
# The app's settings live in the per-user WebView2 profile (shared with a real install): a failed restore fails the run.
if ($restoreError) {
  $left = if ($previous) { $previous } else { "(none saved before)" }
  [Console]::Error.WriteLine("FAILED to restore mentalist.settings.v1: $restoreError. It is left at the override $patchJson; previous value: $left")
  exit 1
}

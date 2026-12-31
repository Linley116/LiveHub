# 仅用于一次性 Windows 托管环境，避免接触本机正式安装和用户数据。
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Requires a GitHub-hosted Windows runner'
}
$setup = @(Get-ChildItem -Path 'dist/LiveHub-Setup-*-x64.exe')
if ($setup.Count -ne 1) { throw 'Expected one x64 installer' }
$folder = Join-Path $env:RUNNER_TEMP 'LiveHub 安装测试'
$exe = Join-Path $folder 'LiveHub.exe'
function Invoke-SetupProcess($file, $arguments) {
  $process = Start-Process -FilePath $file -ArgumentList $arguments -PassThru -Wait
  if ($process.ExitCode -ne 0) { throw "Setup process failed with $($process.ExitCode)" }
}
function Start-TestWindow {
  $process = Start-Process -FilePath $exe -PassThru
  for ($i = 0; $i -lt 100; $i++) {
    $process.Refresh()
    if ($process.HasExited) { throw 'Main process exited early' }
    if ($process.MainWindowHandle -ne 0) { return $process }
    Start-Sleep -Milliseconds 300
  }
  throw 'Main window did not appear'
}
function Stop-TestWindow($process) {
  if (!$process.CloseMainWindow() -or !$process.WaitForExit(15000)) { throw 'Window did not close' }
}
function Get-AppEndpoint($process) {
  $socket = Get-NetTCPConnection -State Listen -OwningProcess $process.Id |
    Where-Object { $_.LocalAddress -eq '127.0.0.1' } | Select-Object -First 1
  if (!$socket) { throw 'Missing local application server' }
  return "http://127.0.0.1:$($socket.LocalPort)"
}

Invoke-SetupProcess $setup[0].FullName "/S /D=$folder"
$main = Start-TestWindow
$endpoint = Get-AppEndpoint $main
if ((Invoke-WebRequest "$endpoint/api/rooms").Content.Trim() -ne '[]') { throw 'First run must be empty' }
foreach ($resource in @('/', '/app.js', '/vendor/hls.js/hls.min.js', '/vendor/mpegts.js/mpegts.js')) {
  if ((Invoke-WebRequest "$endpoint$resource").StatusCode -ne 200) { throw 'Runtime asset missing' }
}
$second = Start-Process -FilePath $exe -PassThru
if (!$second.WaitForExit(15000) -or $second.ExitCode -ne 0 -or $main.HasExited) { throw 'Duplicate launch failed' }
Invoke-RestMethod -Method Put -Uri "$endpoint/api/prefs?room=smoke" -ContentType 'application/json' -Body '{"volume":0.25}' | Out-Null
Stop-TestWindow $main
$main = Start-TestWindow
$endpoint = Get-AppEndpoint $main
if ((Invoke-RestMethod "$endpoint/api/prefs").smoke.volume -ne 0.25) { throw 'Preference lost after restart' }
Stop-TestWindow $main
Invoke-SetupProcess (Join-Path $folder 'Uninstall LiveHub.exe') '/S'
if (Test-Path $exe) { throw 'Uninstall left executable behind' }
Write-Output 'Windows x64 smoke test passed'

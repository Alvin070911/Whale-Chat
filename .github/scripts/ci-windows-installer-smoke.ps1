$ErrorActionPreference = "Stop"

$repo = (Get-Location).Path
$version = (Get-Content -LiteralPath (Join-Path $repo "apps/desktop-ui/package.json") -Raw | ConvertFrom-Json).version
$setup = Join-Path $repo "dist/WhaleChatSetup-$version.exe"
if (-not (Test-Path -LiteralPath $setup -PathType Leaf)) {
  throw "Installer artifact does not exist: $setup"
}

$testRoot = Join-Path $env:RUNNER_TEMP "WhaleChat-Installer-Smoke-$env:GITHUB_RUN_ID"
$installDir = Join-Path $testRoot "installed-app"
$dataDir = Join-Path $env:APPDATA "WhaleChat"
$sentinel = Join-Path $dataDir "installer-smoke-$env:GITHUB_RUN_ID.txt"
$createdDataDir = -not (Test-Path -LiteralPath $dataDir)
New-Item -ItemType Directory -Path $installDir -Force | Out-Null
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
Set-Content -LiteralPath $sentinel -Value "user data must survive installer lifecycle" -NoNewline

function Invoke-Installer([string]$LogPath) {
  $arguments = @(
    "/VERYSILENT",
    "/SUPPRESSMSGBOXES",
    "/NORESTART",
    "/DIR=$installDir",
    "/LOG=$LogPath"
  )
  $process = Start-Process -FilePath $setup -ArgumentList $arguments -Wait -PassThru
  if ($process.ExitCode -ne 0) {
    throw "Installer exited with code $($process.ExitCode); log: $LogPath"
  }
}

try {
  Write-Host "Installing $version into isolated directory: $installDir"
  Invoke-Installer (Join-Path $testRoot "install-first.log")

  $exe = Join-Path $installDir "WhaleChat.exe"
  $hostBundle = Join-Path $installDir "resources/host.mjs"
  $uiEntry = Join-Path $installDir "resources/app/dist/index.html"
  $uninstaller = Join-Path $installDir "unins000.exe"
  foreach ($required in @($exe, $hostBundle, $uiEntry, $uninstaller)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
      throw "Installed application is missing required file: $required"
    }
  }
  if (-not (Test-Path -LiteralPath $sentinel -PathType Leaf)) {
    throw "Installer modified the user's external WhaleChat data directory."
  }

  # Re-running the same AppId installer exercises the in-place overwrite /
  # repair path without requiring signing keys or a previous public release.
  Write-Host "Running an in-place reinstall/repair pass for the same AppId."
  Invoke-Installer (Join-Path $testRoot "install-repair.log")
  foreach ($required in @($exe, $hostBundle, $uiEntry, $uninstaller)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
      throw "In-place reinstall removed a required application file: $required"
    }
  }
  if (-not (Test-Path -LiteralPath $sentinel -PathType Leaf)) {
    throw "In-place reinstall removed user data outside the application directory."
  }

  Write-Host "Uninstalling the test installation."
  $uninstallLog = Join-Path $testRoot "uninstall.log"
  $process = Start-Process -FilePath $uninstaller -ArgumentList @(
    "/VERYSILENT",
    "/SUPPRESSMSGBOXES",
    "/NORESTART",
    "/LOG=$uninstallLog"
  ) -Wait -PassThru
  if ($process.ExitCode -ne 0) {
    throw "Uninstaller exited with code $($process.ExitCode); log: $uninstallLog"
  }
  if (Test-Path -LiteralPath $exe) {
    throw "Uninstall left the installed WhaleChat.exe behind."
  }
  if (-not (Test-Path -LiteralPath $sentinel -PathType Leaf)) {
    throw "Uninstall removed user data outside the application directory."
  }

  Write-Host "Installer install, same-version repair, uninstall and external user-data preservation passed."
}
finally {
  Remove-Item -LiteralPath $testRoot -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $sentinel -Force -ErrorAction SilentlyContinue
  if ($createdDataDir -and (Test-Path -LiteralPath $dataDir)) {
    $remaining = Get-ChildItem -LiteralPath $dataDir -Force -ErrorAction SilentlyContinue
    if (-not $remaining) {
      Remove-Item -LiteralPath $dataDir -Force -ErrorAction SilentlyContinue
    }
  }
}

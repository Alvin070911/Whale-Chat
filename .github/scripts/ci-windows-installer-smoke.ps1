$ErrorActionPreference = "Stop"

$repo = (Get-Location).Path
$version = (Get-Content -LiteralPath (Join-Path $repo "apps/desktop-ui/package.json") -Raw | ConvertFrom-Json).version
$setup = Join-Path $repo "dist/WhaleChatSetup-$version.exe"
if (-not (Test-Path -LiteralPath $setup -PathType Leaf)) {
  throw "Installer artifact does not exist: $setup"
}

# Pin the published v1.3.0 asset digest so the upgrade test never runs an unverified binary.
$legacyVersion = "1.3.0"
$legacySha256 = "5314eaf57f061c45404c58d9619cb5617d09def8199c7ce1773cb60a35e67d85"
if ([version]$version -le [version]$legacyVersion) {
  throw "Current installer version $version must be newer than legacy upgrade fixture $legacyVersion"
}

$testRoot = Join-Path $env:RUNNER_TEMP "WhaleChat-Installer-Smoke-$env:GITHUB_RUN_ID"
$installDir = Join-Path $testRoot "installed-app"
$legacyDir = Join-Path $testRoot "legacy"
$legacySetup = Join-Path $legacyDir "WhaleChatSetup-$legacyVersion.exe"
$dataDir = Join-Path $env:APPDATA "WhaleChat"
$sentinel = Join-Path $dataDir "installer-smoke-$env:GITHUB_RUN_ID.txt"
$createdDataDir = -not (Test-Path -LiteralPath $dataDir)
New-Item -ItemType Directory -Path $installDir, $legacyDir, $dataDir -Force | Out-Null
Set-Content -LiteralPath $sentinel -Value "user data must survive installer lifecycle" -NoNewline

function Assert-UserDataPreserved([string]$Stage) {
  if (-not (Test-Path -LiteralPath $sentinel -PathType Leaf)) {
    throw "$Stage removed user data outside the application directory."
  }
}

function Invoke-Installer([string]$InstallerPath, [string]$LogPath) {
  $arguments = @(
    "/VERYSILENT",
    "/SUPPRESSMSGBOXES",
    "/NORESTART",
    "/DIR=$installDir",
    "/LOG=$LogPath"
  )
  $process = Start-Process -FilePath $InstallerPath -ArgumentList $arguments -Wait -PassThru
  if ($process.ExitCode -ne 0) {
    throw "Installer $InstallerPath exited with code $($process.ExitCode); log: $LogPath"
  }
}

try {
  Write-Host "Downloading the published WhaleChat $legacyVersion installer."
  Invoke-WebRequest -Uri "https://github.com/Alvin070911/Whale-Chat/releases/download/v$legacyVersion/WhaleChatSetup-$legacyVersion.exe" -OutFile $legacySetup -UseBasicParsing

  $actualLegacySha256 = (Get-FileHash -LiteralPath $legacySetup -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualLegacySha256 -ne $legacySha256) {
    throw "Published WhaleChat $legacyVersion installer digest mismatch: $actualLegacySha256"
  }

  $legacySignature = Get-AuthenticodeSignature -FilePath $legacySetup
  $currentSignature = Get-AuthenticodeSignature -FilePath $setup
  Write-Host "Legacy installer Authenticode status: $($legacySignature.Status)"
  Write-Host "Current installer Authenticode status: $($currentSignature.Status)"
  if ($legacySignature.Status -eq "HashMismatch" -or $currentSignature.Status -eq "HashMismatch") {
    throw "An installer has an invalid Authenticode signature."
  }
  if ($legacySignature.Status -ne "Valid" -or $currentSignature.Status -ne "Valid") {
    Write-Warning "One or both installers are not Authenticode-signed. Upgrade behavior is tested, but signed-release verification remains outstanding."
  }

  Write-Host "Installing published WhaleChat $legacyVersion before upgrading to $version."
  Invoke-Installer $legacySetup (Join-Path $testRoot "install-legacy-$legacyVersion.log")

  $exe = Join-Path $installDir "WhaleChat.exe"
  $hostBundle = Join-Path $installDir "resources/host.mjs"
  $uiEntry = Join-Path $installDir "resources/app/dist/index.html"
  $uninstaller = Join-Path $installDir "unins000.exe"
  foreach ($required in @($exe, $hostBundle, $uiEntry, $uninstaller)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
      throw "Legacy installation is missing required file: $required"
    }
  }
  Assert-UserDataPreserved "Legacy installation"

  # Upgrade in place using the current AppId and the same installation path.
  Write-Host "Upgrading in place from $legacyVersion to $version."
  Invoke-Installer $setup (Join-Path $testRoot "upgrade-current-$version.log")
  foreach ($required in @($exe, $hostBundle, $uiEntry, $uninstaller)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
      throw "Upgrade removed a required application file: $required"
    }
  }
  # Electron's embedded EXE ProductVersion is the Electron runtime version,
  # not the WhaleChat application version. Read the packaged app manifest instead.
  $installedManifest = Join-Path $installDir "resources/app/package.json"
  if (-not (Test-Path -LiteralPath $installedManifest -PathType Leaf)) {
    throw "Upgrade is missing the packaged application manifest: $installedManifest"
  }
  $installedAppVersion = (Get-Content -LiteralPath $installedManifest -Raw | ConvertFrom-Json).version
  Write-Host "Installed WhaleChat application version: $installedAppVersion"
  if ($installedAppVersion -ne $version) {
    throw "Upgrade left application manifest version $installedAppVersion; expected $version"
  }
  Assert-UserDataPreserved "Cross-version upgrade"

  # A second install at the current version still exercises the repair path.
  Write-Host "Running a same-version repair pass for $version."
  Invoke-Installer $setup (Join-Path $testRoot "install-repair-$version.log")
  foreach ($required in @($exe, $hostBundle, $uiEntry, $uninstaller)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
      throw "Same-version repair removed a required application file: $required"
    }
  }
  Assert-UserDataPreserved "Same-version repair"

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
  Assert-UserDataPreserved "Uninstall"

  Write-Host "Installer legacy $legacyVersion -> current $version upgrade, same-version repair, uninstall and external user-data preservation passed."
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

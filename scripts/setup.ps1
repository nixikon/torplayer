param(
  [switch]$Offline,
  [switch]$SkipFfmpeg,
  [switch]$SkipDesktop
)

# TorPlayer developer bootstrap for a fresh clone:
#   1. portable Node.js 24 into runtime\node
#   2. npm dependencies for helper, desktop and the root tooling
#   3. ffmpeg.exe / ffprobe.exe into runtime\ffmpeg\bin
# Runtime folder and node_modules are gitignored; release builds use them as-is.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}

$Root = Split-Path -Parent $PSScriptRoot
$Runtime = Join-Path $Root 'runtime'
$NodeDir = Join-Path $Runtime 'node'
$NodeExe = Join-Path $NodeDir 'node.exe'
$HelperDir = Join-Path $Root 'helper'
$DesktopDir = Join-Path $Root 'desktop'
$NodeRelease = '24.18.0'

function Write-Step([string]$Text) {
  Write-Host ""
  Write-Host "==> $Text" -ForegroundColor Cyan
}

function Download-File([string]$Url, [string]$OutFile) {
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($curl) {
    & $curl.Source -L --fail --retry 3 --connect-timeout 30 --silent --show-error -o $OutFile $Url
    if ($LASTEXITCODE -ne 0) { throw "curl failed with code $LASTEXITCODE" }
  } else {
    Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing
  }
}

function Fail([string]$Text) {
  Write-Host ""
  Write-Host "ERROR: $Text" -ForegroundColor Red
  exit 1
}

Write-Host "TorPlayer setup" -ForegroundColor Magenta
Write-Host "Folder: $Root"

Write-Step "Portable Node.js"
$installedMajor = 0
if (Test-Path $NodeExe) {
  try {
    $installedVersion = (& $NodeExe --version).Trim()
    if ($installedVersion -match '^v(\d+)\.') { $installedMajor = [int]$Matches[1] }
    Write-Host "Installed portable Node.js: $installedVersion"
  } catch {}
}

if ($installedMajor -lt 24) {
  if ($Offline) {
    Write-Host "Portable Node.js 24+ is missing and -Offline was requested." -ForegroundColor Yellow
  } else {
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
    $url = "https://nodejs.org/dist/v$NodeRelease/node-v$NodeRelease-win-$arch.zip"
    $zip = Join-Path $env:TEMP "torplayer-node-$NodeRelease-$arch.zip"
    $extract = Join-Path $env:TEMP "torplayer-node-$NodeRelease-$arch"
    Write-Host "Downloading $url"
    try {
      Download-File $url $zip
      Remove-Item $extract -Recurse -Force -ErrorAction SilentlyContinue
      Expand-Archive -Path $zip -DestinationPath $extract -Force
      $folder = Get-ChildItem $extract -Directory | Select-Object -First 1
      if (-not $folder) { throw 'The Node.js archive did not contain a folder.' }
      New-Item -ItemType Directory -Force -Path $Runtime | Out-Null
      if (Test-Path $NodeDir) { Remove-Item $NodeDir -Recurse -Force }
      Move-Item $folder.FullName $NodeDir
      Remove-Item $zip -Force -ErrorAction SilentlyContinue
      Remove-Item $extract -Recurse -Force -ErrorAction SilentlyContinue
    } catch {
      Remove-Item $zip -Force -ErrorAction SilentlyContinue
      Remove-Item $extract -Recurse -Force -ErrorAction SilentlyContinue
      Write-Host "WARNING: portable Node.js was not downloaded: $($_.Exception.Message)" -ForegroundColor Yellow
    }
  }
}

$npmCli = Join-Path $NodeDir 'node_modules\npm\bin\npm-cli.js'
if (-not (Test-Path $NodeExe)) {
  $systemNode = Get-Command node -ErrorAction SilentlyContinue
  if (-not $systemNode) { Fail "Node.js was not found. Run setup.cmd with internet access." }
  $NodeExe = $systemNode.Source
  $npmCli = $null
  Write-Host "Using system Node.js: $NodeExe" -ForegroundColor Yellow
} else {
  Write-Host "Node.js is ready: $NodeExe"
}

$NodeVersionInstalled = (& $NodeExe --version).Trim()
Write-Host "Node version: $NodeVersionInstalled"
if ($NodeVersionInstalled -match '^v(\d+)\.') {
  $installedMajor = [int]$Matches[1]
} else {
  $installedMajor = 0
}
if ($installedMajor -lt 24) {
  $systemNode = Get-Command node -ErrorAction SilentlyContinue
  if ($systemNode) {
    $systemVersion = (& $systemNode.Source --version).Trim()
    if ($systemVersion -match '^v(\d+)\.' -and [int]$Matches[1] -ge 24) {
      $NodeExe = $systemNode.Source
      $npmCli = $null
      $NodeVersionInstalled = $systemVersion
      $installedMajor = [int]$Matches[1]
      Write-Host "Using system Node.js 24+: $NodeExe" -ForegroundColor Yellow
    }
  }
}
if ($installedMajor -lt 24) {
  Fail "Node.js 24+ is required for reliable tracker support, found $NodeVersionInstalled."
}

function Invoke-Npm([string]$Dir, [string[]]$Arguments, [string]$CheckPath, [string]$Label) {
  if ($CheckPath -and (Test-Path $CheckPath)) {
    Write-Host "$Label dependencies are ready"
    return
  }
  if ($Offline) { Fail "$Label dependencies are missing and -Offline was requested." }
  Push-Location $Dir
  try {
    if ($npmCli -and (Test-Path $npmCli)) {
      & $NodeExe $npmCli @Arguments --no-audit --no-fund
    } else {
      $npm = Get-Command npm -ErrorAction SilentlyContinue
      if (-not $npm) { Fail "npm was not found. Delete runtime\node and run setup again." }
      & $npm.Source @Arguments --no-audit --no-fund
    }
    if ($LASTEXITCODE -ne 0) { Fail "npm $($Arguments -join ' ') failed in $Label with code $LASTEXITCODE." }
  } finally {
    Pop-Location
  }
}

$ciArgs = @('ci')
if (-not (Test-Path (Join-Path $HelperDir 'package-lock.json'))) { $ciArgs = @('install') }

Write-Step "Helper dependencies"
Invoke-Npm -Dir $HelperDir -Arguments ($ciArgs + @('--omit=dev')) -CheckPath (Join-Path $HelperDir 'node_modules\webtorrent\package.json') -Label 'helper'

Write-Step "Root tooling dependencies"
Invoke-Npm -Dir $Root -Arguments $ciArgs -CheckPath (Join-Path $Root 'node_modules\eslint\package.json') -Label 'root'

if (-not $SkipDesktop) {
  Write-Step "Desktop dependencies (Electron)"
  $desktopCheck = Join-Path $DesktopDir 'node_modules\electron\dist\electron.exe'
  if (-not (Test-Path $desktopCheck)) {
    Push-Location $DesktopDir
    try {
      if ($npmCli -and (Test-Path $npmCli)) {
        & $NodeExe $npmCli ci --no-audit --no-fund
      } else {
        npm ci --no-audit --no-fund
      }
      if ($LASTEXITCODE -ne 0) { Fail "npm ci failed in desktop with code $LASTEXITCODE." }
    } finally {
      Pop-Location
    }
    Write-Host "desktop dependencies are ready"
  } else {
    Write-Host "desktop dependencies are ready"
  }
}

Write-Step "ffmpeg / ffprobe"
$ffmpegExe = Join-Path $Runtime 'ffmpeg\bin\ffmpeg.exe'
$ffprobeExe = Join-Path $Runtime 'ffmpeg\bin\ffprobe.exe'
if ((Test-Path $ffmpegExe) -and (Test-Path $ffprobeExe)) {
  Write-Host "ffmpeg is ready"
} elseif ($SkipFfmpeg) {
  Write-Host "ffmpeg download skipped (-SkipFfmpeg)" -ForegroundColor Yellow
} elseif ($Offline) {
  Write-Host "ffmpeg is not bundled; direct playback still works." -ForegroundColor Yellow
} else {
  $ffZip = Join-Path $env:TEMP 'torplayer-ffmpeg.zip'
  $ffExtract = Join-Path $env:TEMP 'torplayer-ffmpeg'
  $ffUrl = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip'
  Write-Host "Downloading $ffUrl (about 110 MB)"
  try {
    Download-File $ffUrl $ffZip
    Remove-Item $ffExtract -Recurse -Force -ErrorAction SilentlyContinue
    Expand-Archive -Path $ffZip -DestinationPath $ffExtract -Force
    $ffmpeg = Get-ChildItem $ffExtract -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1
    $ffprobe = Get-ChildItem $ffExtract -Recurse -Filter 'ffprobe.exe' | Select-Object -First 1
    if (-not $ffmpeg -or -not $ffprobe) { throw 'ffmpeg.exe / ffprobe.exe not found in the archive' }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $ffmpegExe) | Out-Null
    Copy-Item $ffmpeg.FullName $ffmpegExe -Force
    Copy-Item $ffprobe.FullName $ffprobeExe -Force
    Remove-Item $ffZip -Force -ErrorAction SilentlyContinue
    Remove-Item $ffExtract -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "ffmpeg is ready"
  } catch {
    Remove-Item $ffZip -Force -ErrorAction SilentlyContinue
    Remove-Item $ffExtract -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "WARNING: ffmpeg was not downloaded: $($_.Exception.Message)" -ForegroundColor Yellow
    Write-Host "Direct MP4/WebM playback works; AC3/DTS/HEVC remux needs ffmpeg." -ForegroundColor Yellow
  }
}

Write-Step "Done"
Write-Host "Run from sources:   npm run desktop" -ForegroundColor Green
Write-Host "Run checks:         npm run check" -ForegroundColor Green
Write-Host "Build portable exe: npm run desktop:dist" -ForegroundColor Green

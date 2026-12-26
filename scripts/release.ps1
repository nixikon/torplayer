param(
  [Parameter(Mandatory = $true)]
  [string]$Version,
  [string]$Notes = '',
  [string]$NotesFile = '',
  [string]$Repo = 'nixikon/torplayer',
  [string]$Branch = 'main',
  [switch]$SkipChecks,
  [switch]$NoPush
)

# TorPlayer release (local build + GitHub release + push):
#   powershell -ExecutionPolicy Bypass -File scripts\release.ps1 -Version 0.0.2 -Notes "Что нового"
# or: npm run release -- -Version 0.0.2 -Notes "Что нового"
#
# Steps: bump version everywhere -> npm run check -> build portable exe ->
#        generate latest.json -> gh release create vX.Y.Z torplayer.exe latest.json ->
#        git commit / tag / push.

$ErrorActionPreference = 'Continue'
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

if ($Version -notmatch '^\d+\.\d+\.\d+$') {
  Write-Host "Неверный формат версии: $Version (нужно X.Y.Z, например 0.0.2)" -ForegroundColor Red
  exit 1
}
$Tag = "v$Version"

function Invoke-Step([string]$Label, [scriptblock]$Action) {
  Write-Host ""
  Write-Host "==> $Label" -ForegroundColor Cyan
  $global:LASTEXITCODE = 0
  & $Action
  if ($LASTEXITCODE -ne 0) {
    Write-Host "$Label завершился с кодом $LASTEXITCODE" -ForegroundColor Red
    exit 1
  }
}

# ---------------------------------------------------------------- prerequisites
& git rev-parse --is-inside-work-tree *> $null
if ($LASTEXITCODE -ne 0) {
  Write-Host "Папка $Root не является git-репозиторием (нужен git init и remote origin)." -ForegroundColor Red
  exit 1
}
& gh auth status *> $null
if ($LASTEXITCODE -ne 0) {
  Write-Host "gh не авторизован: выполните gh auth login." -ForegroundColor Red
  exit 1
}
& gh release view $Tag --repo $Repo *> $null
if ($LASTEXITCODE -eq 0) {
  Write-Host "Релиз $Tag уже существует в $Repo." -ForegroundColor Red
  exit 1
}
$existingTag = & git tag --list $Tag
if ($existingTag) {
  Write-Host "Тег $Tag уже существует локально." -ForegroundColor Red
  exit 1
}
$remoteTag = & git ls-remote --tags origin "refs/tags/$Tag" 2>$null
if ($remoteTag) {
  Write-Host "Тег $Tag уже существует на origin." -ForegroundColor Red
  exit 1
}

if ($NotesFile) {
  if (-not (Test-Path $NotesFile)) {
    Write-Host "Файл заметок не найден: $NotesFile" -ForegroundColor Red
    exit 1
  }
  $notesText = (Get-Content -Raw -Encoding UTF8 $NotesFile).Trim()
} else {
  $notesText = $Notes.Trim()
}
if (-not $notesText) { $notesText = "TorPlayer $Version" }
$notesTmp = Join-Path $env:TEMP "torplayer-release-notes-$Tag.md"
[System.IO.File]::WriteAllText($notesTmp, $notesText + "`n", (New-Object System.Text.UTF8Encoding($false)))

# ---------------------------------------------------------------- version bump
Invoke-Step "Версия $Version" { & node scripts\bump-version.cjs $Version }

# ---------------------------------------------------------------- checks
if (-not $SkipChecks) {
  Invoke-Step "npm run check" { & npm run check }
}

# ---------------------------------------------------------------- build
Invoke-Step "Сборка torplayer.exe" { & npm run desktop:dist }
$exe = Join-Path $Root 'desktop\dist\torplayer.exe'
if (-not (Test-Path $exe)) {
  Write-Host "Сборка не создала $exe" -ForegroundColor Red
  exit 1
}

# ---------------------------------------------------------------- latest.json
Invoke-Step "latest.json" {
  & node scripts\make-latest.cjs --version $Version --notes-file $notesTmp --repo $Repo
}
$latest = Join-Path $Root 'desktop\dist\latest.json'
if (-not (Test-Path $latest)) {
  Write-Host "latest.json не создан" -ForegroundColor Red
  exit 1
}

# ---------------------------------------------------------------- git commit / tag / push
# The tag is created and pushed BEFORE gh release create: gh attaches the
# release to the existing tag instead of creating its own tag on origin.
Write-Host ""
Write-Host "==> git commit / tag / push" -ForegroundColor Cyan
& git add -A
& git diff --cached --quiet
if ($LASTEXITCODE -ne 0) {
  & git commit -m "Release $Tag"
  if ($LASTEXITCODE -ne 0) {
    Write-Host "git commit завершился с кодом $LASTEXITCODE" -ForegroundColor Red
    exit 1
  }
} else {
  Write-Host "изменений для коммита нет"
}
& git tag -a $Tag -m "TorPlayer $Version"
if ($LASTEXITCODE -ne 0) {
  Write-Host "git tag завершился с кодом $LASTEXITCODE" -ForegroundColor Red
  exit 1
}
if (-not $NoPush) {
  & git push -u origin $Branch
  if ($LASTEXITCODE -ne 0) {
    Write-Host "git push завершился с кодом $LASTEXITCODE" -ForegroundColor Red
    exit 1
  }
  & git push origin $Tag
  if ($LASTEXITCODE -ne 0) {
    Write-Host "git push $Tag завершился с кодом $LASTEXITCODE" -ForegroundColor Red
    exit 1
  }
} else {
  Write-Host "git push пропущен (-NoPush)"
}

# ---------------------------------------------------------------- GitHub release
Write-Host ""
Write-Host "==> GitHub release $Tag ($Repo)" -ForegroundColor Cyan
$global:LASTEXITCODE = 0
& gh release create $Tag $exe $latest --repo $Repo --title "TorPlayer $Version" --notes-file $notesTmp --latest --verify-tag
if ($LASTEXITCODE -ne 0) {
  Write-Host "gh release create завершился с кодом $LASTEXITCODE" -ForegroundColor Red
  exit 1
}

Write-Host ""
Write-Host "Готово: https://github.com/$Repo/releases/tag/$Tag" -ForegroundColor Green
Write-Host "Обновление: https://github.com/$Repo/releases/latest/download/latest.json"

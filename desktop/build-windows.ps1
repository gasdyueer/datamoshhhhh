param(
  [string]$OutDir = "E:/nsh-builds/datamoshhhhh/windows",
  [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
# Keep parallelism low on 16 GB machines (cargo/nsh builds).
$env:CARGO_BUILD_JOBS = "4"

$desktop = $PSScriptRoot
$repo = Split-Path -Parent $desktop
$dist = Join-Path $repo "dist"

if (-not $SkipBuild) {
  Write-Host "[1/4] 构建前端 (vite build)…"
  Push-Location $repo
  try {
    & npx --no-install vite build
    if ($LASTEXITCODE -ne 0) { throw "vite build 失败 (exit $LASTEXITCODE)" }
  } finally {
    Pop-Location
  }
}

if (-not (Test-Path (Join-Path $dist "index.html"))) {
  throw "未找到 $dist\index.html，请先构建前端（不要加 -SkipBuild）"
}

Write-Host "[2/4] nsh package --target windows -o $OutDir"
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
& nsh package $desktop --target windows --icon (Join-Path $desktop "icon.svg") -o $OutDir
if ($LASTEXITCODE -ne 0) { throw "nsh package 失败 (exit $LASTEXITCODE)" }

$exe = Get-ChildItem -Path $OutDir -Filter "datamoshhhhh.exe" -Recurse -File | Select-Object -First 1
if (-not $exe) { throw "在 $OutDir 下未找到 datamoshhhhh.exe" }
$appDir = $exe.Directory.FullName

Write-Host "[3/4] 复制 dist 到 $appDir\dist"
$targetDist = Join-Path $appDir "dist"
if (Test-Path $targetDist) { Remove-Item -Recurse -Force $targetDist }
Copy-Item -Recurse -Force $dist $targetDist
if (-not (Test-Path (Join-Path $targetDist "index.html"))) { throw "复制 dist 失败" }

$zip = Join-Path $OutDir "datamoshhhhh.zip"
if (Test-Path $zip) {
  Write-Host "[4/4] 重新打 zip（含 dist）: $zip"
  Remove-Item -Force $zip
  Compress-Archive -Path $appDir -DestinationPath $zip -CompressionLevel Optimal
} else {
  Write-Host "[4/4] 未找到 zip，跳过重新打包"
}

Write-Host "完成：$appDir"
Write-Host "启动：$($exe.FullName)"

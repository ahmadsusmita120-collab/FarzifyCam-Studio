# Builds a 100% clean, zero-private-data Self-Contained Portable Windows 10/11 (x64) Release ZIP
# Ready for direct upload to GitHub Releases and your website!
$ErrorActionPreference = "Stop"

$env:HTTP_PROXY = ""
$env:HTTPS_PROXY = ""
$env:ALL_PROXY = ""

$repoRoot = $PSScriptRoot
$csproj = Join-Path $repoRoot "native-win\FarzifyCamStudio.csproj"
$dotnet = (Get-Command dotnet -ErrorAction SilentlyContinue).Source
if (-not $dotnet) { $dotnet = "C:\Program Files\dotnet\dotnet.exe" }

$version = "2.0.0"
$outBase = Join-Path (Split-Path $repoRoot -Parent) "release-upload"
$stageDir = Join-Path $outBase "FarzifyCamStudio-v$version-Windows-x64-Portable"
$zipPath = Join-Path $outBase "FarzifyCamStudio-v$version-Windows-x64-Portable.zip"
$shaPath = Join-Path $outBase "SHA256SUMS.txt"

New-Item -ItemType Directory -Force -Path $outBase | Out-Null
if (Test-Path $stageDir) { Remove-Item $stageDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $stageDir | Out-Null

Write-Host "[1/3] Publishing self-contained .NET 8 Win64 binary..." -ForegroundColor Cyan
& $dotnet publish $csproj `
  -c Release -r win-x64 --self-contained true `
  -p:PublishReadyToRun=true `
  -o "$stageDir\app"
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed!" }

Write-Host "[2/3] Assembling clean portable folder (ZERO certs, ZERO private keys, ZERO personal paths)..." -ForegroundColor Cyan
Copy-Item (Join-Path $repoRoot "static") "$stageDir\static" -Recurse -Force
Copy-Item (Join-Path $repoRoot "luts") "$stageDir\luts" -Recurse -Force
Copy-Item (Join-Path $repoRoot "assets") "$stageDir\assets" -Recurse -Force
Copy-Item (Join-Path $repoRoot "Setup-Firewall-LAN.ps1") "$stageDir\" -Force
Copy-Item (Join-Path $repoRoot "Setup-Firewall-LAN.bat") "$stageDir\" -Force
Copy-Item (Join-Path $repoRoot "Start-FarzifyCam-Studio.bat") "$stageDir\" -Force
Copy-Item (Join-Path $repoRoot "Debug-FarzifyCam-Studio.bat") "$stageDir\" -Force
Copy-Item (Join-Path $repoRoot "README.md") "$stageDir\" -Force
Copy-Item (Join-Path $repoRoot "LICENSE") "$stageDir\" -Force

# Clean empty directories (each user's PC generates its own unique local LAN cert automatically on first launch!)
New-Item -ItemType Directory -Force -Path "$stageDir\Recordings" | Out-Null
New-Item -ItemType Directory -Force -Path "$stageDir\certs" | Out-Null

# Universal relative silent launcher (works from ANY folder/drive on ANY Windows PC — zero hardcoded paths!)
$vbs = @'
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
exePath = fso.BuildPath(baseDir, "app\FarzifyCamStudio.exe")
sh.CurrentDirectory = fso.BuildPath(baseDir, "app")
sh.Run """" & exePath & """", 1, False
'@
Set-Content -Path "$stageDir\Farzify Cam Studio.vbs" -Value $vbs -Encoding ASCII

# Strict privacy sanity check before zipping!
$forbidden = Get-ChildItem $stageDir -Recurse -File | Where-Object {
  $_.Extension -in @('.key', '.pfx', '.crt', '.cer', '.pem', '.lnk', '.mp4', '.mkv', '.webm') -or
  $_.Name -eq 'config.json'
}
if ($forbidden) {
  throw "PRIVACY AUDIT FAILED! Forbidden files detected in stageDir: $($forbidden.FullName -join ', ')"
}

Write-Host "[3/3] Creating clean distributable ZIP & SHA-256 checksum..." -ForegroundColor Cyan
if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
Compress-Archive -Path "$stageDir\*" -DestinationPath $zipPath -CompressionLevel Optimal

$hash = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
Set-Content -Path $shaPath -Value "$hash  $(Split-Path $zipPath -Leaf)" -Encoding ASCII

Write-Host "PUBLIC RELEASE ZIP: $zipPath" -ForegroundColor Green
Write-Host "SHA256:             $hash" -ForegroundColor Green

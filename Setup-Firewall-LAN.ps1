# Run as Administrator ONCE to allow iPhone/Android LAN HTTPS + WebRTC UDP (Private & Public networks)
$ErrorActionPreference = "Stop"
$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Start-Process powershell.exe -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
    exit
}

Write-Host "Configuring Windows Firewall for Farzify Cam Studio (LAN HTTPS + WebRTC UDP)..." -ForegroundColor Cyan

# Clean old Farzify rules and add clean Private+Public rules
Get-NetFirewallRule -DisplayName "Farzify Cam Studio*" -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue

New-NetFirewallRule -DisplayName "Farzify Cam Studio HTTP (18080)" -Direction Inbound -Protocol TCP -LocalPort 18080 -Profile Private,Public -Action Allow | Out-Null
New-NetFirewallRule -DisplayName "Farzify Cam Studio HTTPS (8443)" -Direction Inbound -Protocol TCP -LocalPort 8443 -Profile Private,Public -Action Allow | Out-Null

$exe = Join-Path $PSScriptRoot "app\FarzifyCamStudio.exe"
if (Test-Path $exe) {
    New-NetFirewallRule -DisplayName "Farzify Cam Studio App" -Direction Inbound -Program $exe -Profile Private,Public -Action Allow | Out-Null
}

# Crucial: Allow Microsoft WebView2 (which receives WebRTC UDP video from iPhone/Android!) on Private & Public LAN!
$wvDirs = @(
    "C:\Program Files (x86)\Microsoft\EdgeWebView\Application",
    "C:\Program Files\Microsoft\EdgeWebView\Application"
)
$wvExes = @()
foreach ($d in $wvDirs) {
    if (Test-Path $d) {
        $wvExes += Get-ChildItem -Path $d -Recurse -Filter "msedgewebview2.exe" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName
    }
}
$latestWv = $wvExes | Sort-Object -Descending | Select-Object -First 3
foreach ($wv in $latestWv) {
    New-NetFirewallRule -DisplayName "Farzify Cam Studio WebRTC UDP ($((Split-Path (Split-Path $wv) -Leaf)))" -Direction Inbound -Program $wv -Protocol UDP -Profile Private,Public -Action Allow | Out-Null
}

Write-Host "Done! Both LAN HTTPS and WebRTC 4K video UDP are now allowed for Farzify Cam Studio." -ForegroundColor Green
Start-Sleep -Seconds 3

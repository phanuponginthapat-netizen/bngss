# =====================================================================
#  FaceGate Setup for Windows (x64)
#  - ติดตั้ง Python + ไลบรารีตรวจใบหน้า (ArcFace/ONNX)
#  - ติดตั้งตัวโปรแกรม FaceGate ลงเครื่อง
#  - สร้างไอคอนบนเดสก์ท็อป + เปิดเองเมื่อเปิดเครื่อง
#  - เปิดหน้าสแกนแบบเต็มจอ
#
#  วิธีใช้ (Command Prompt / PowerShell):
#    แตก zip แลว ้ รัน:  powershell -ExecutionPolicy Bypass -File .\install.ps1
#    หร ือโหลดจากเว็บบ้าน:  Invoke-WebRequest "<เว็บบ้าน>/downloads/facegate-agent-installer.zip" -OutFile fg.zip; Expand-Archive fg.zip .
# =====================================================================

$ErrorActionPreference = "Stop"
if (-not $env:FACEGATE_CLOUD_URL) { $env:FACEGATE_CLOUD_URL = "__CLOUD_URL__" }
$env:FACEGATE_CLOUD_URL = $env:FACEGATE_CLOUD_URL.TrimEnd("/")
$siteUrl = if ($env:FACEGATE_SITE_URL) { $env:FACEGATE_SITE_URL.TrimEnd("/") } elseif ($env:FACEGATE_CLOUD_URL -match "/functions/v1$") { "https://bngss.lovable.app" } else { $env:FACEGATE_CLOUD_URL }
if (-not $env:FACEGATE_DEVICE_KEY) { $env:FACEGATE_DEVICE_KEY = "__DEVICE_KEY__" }
if ($env:FACEGATE_DEVICE_KEY -in @("__DEVICE_KEY__", "", "รหัสเครื่อง")) {
  $env:FACEGATE_DEVICE_KEY = Read-Host "ใส่รหัสเครื่อง (Device Key) จากหน้าหลังบ้าน"
}

$root = Join-Path $env:LOCALAPPDATA "FaceGate"
New-Item -ItemType Directory -Force -Path $root | Out-Null
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host "   FaceGate Setup (Windows x64)"               -ForegroundColor Cyan
Write-Host "   ปลายทาง: $root"                              -ForegroundColor Cyan
Write-Host "==============================================" -ForegroundColor Cyan

function Get-Python {
  foreach ($c in @("python", "python3", "py")) {
    try {
      $v = & $c -c "import sys;print('%d.%d' % sys.version_info[:2])" 2>$null
      if ($LASTEXITCODE -eq 0 -and [version]$v -ge [version]"3.9") { return $c }
    } catch {}
  }
  return $null
}

Write-Host "[1/5] ตรวจสอบ Python..." -ForegroundColor Cyan
$py = Get-Python
if (-not $py) {
  Write-Host "      ไม่พบ Python กำลังติดตั้งให้อัตโนมัติ..." -ForegroundColor Yellow
  $exe = Join-Path $env:TEMP "python-3.11.9-amd64.exe"
  Invoke-WebRequest "https://www.python.org/ftp/python/3.11.9/python-3.11.9-amd64.exe" -OutFile $exe
  Start-Process -FilePath $exe -ArgumentList "/quiet InstallAllUsers=0 PrependPath=1 Include_pip=1" -Wait
  $env:Path = "$env:LOCALAPPDATA\Programs\Python\Python311;$env:LOCALAPPDATA\Programs\Python\Python311\Scripts;$env:Path"
  $py = Get-Python
  if (-not $py) { throw "ติดตั้ง Python ไม่สำเร็จ กรุณาติดตั้งเองจาก python.org แล้วรันคำสั่งนี้ใหม่" }
}

Write-Host "[2/5] เตรี ่ยมไฟล์โปรแกรมตรวจใบหน ้า..." -ForegroundColor Cyan
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if ($scriptDir -and (Test-Path (Join-Path $scriptDir "agent.py")) -and (Test-Path (Join-Path $scriptDir "local_api.py"))) {
  Write-Host "      คัดลอกโปรแกรมจากไฟล์ต ิดต ั้ งในเครื่อง..." -ForegroundColor Gray
  Copy-Item (Join-Path $scriptDir "*.py") $root -Force
  Copy-Item (Join-Path $scriptDir "requirements.txt") $root -Force
  if (Test-Path (Join-Path $scriptDir "README.md")) { Copy-Item (Join-Path $scriptDir "README.md") $root -Force }
} else {
  $zip = Join-Path $env:TEMP "facegate-agent.zip"
  $zipUrl = if ($env:FACEGATE_ZIP_URL) { $env:FACEGATE_ZIP_URL } else { "$siteUrl/downloads/facegate-agent-installer.zip" }
  Invoke-WebRequest $zipUrl -OutFile $zip
  $tmp = Join-Path $env:TEMP ("facegate-agent-" + [Guid]::NewGuid().ToString("N"))
  Expand-Archive -Path $zip -DestinationPath $tmp -Force
  $src = Join-Path $tmp "facegate-agent"
  if (-not (Test-Path (Join-Path $src "agent.py"))) {
    $found = Get-ChildItem $tmp -Recurse -Filter "agent.py" | Select-Object -First 1
    if ($found) { $src = $found.DirectoryName }
  }
  if (-not (Test-Path (Join-Path $src "local_api.py"))) {
    throw "ดาวน ์โหลดไฟล์โปรแกรมไม่ได้ — ตรวจว่ าเครื่องต ่อข่ ายและเว็บบ้ านอยู่ท ี่ $($env:FACEGATE_CLOUD_URL)"
  }
  Copy-Item (Join-Path $src "*.py") $root -Force
  Copy-Item (Join-Path $src "requirements.txt") $root -Force
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
if (-not (Test-Path (Join-Path $root "agent.py"))) { throw "ไฟล์โปรแกรมไม่ครบ" }

Write-Host "[3/5] ติดตั้งไลบรารี (ครั้งแรกใช้เวลา 5-15 นาที ประมาณ 300 MB)..." -ForegroundColor Cyan
$venv = Join-Path $root ".venv"
if (-not (Test-Path (Join-Path $venv "Scripts\python.exe"))) { & $py -m venv $venv }
$vpy = Join-Path $venv "Scripts\python.exe"
$vpyw = Join-Path $venv "Scripts\pythonw.exe"
& $vpy -m pip install --upgrade pip --quiet
& $vpy -m pip install -r (Join-Path $root "requirements.txt")

Write-Host "[4/5] สร้างตัวเปิดโปรแกรม..." -ForegroundColor Cyan
$run = Join-Path $root "FaceGate.bat"
$batCloud = $env:FACEGATE_CLOUD_URL.Replace('%', '%%').Replace('"', '')
$batSite = $siteUrl.Replace('%', '%%').Replace('"', '')
$batKey = $env:FACEGATE_DEVICE_KEY.Replace('%', '%%').Replace('"', '')
$batContent = @"
@echo off
chcp 65001 >nul
set "FACEGATE_CLOUD_URL=$batCloud"
set "FACEGATE_SITE_URL=$batSite"
set "FACEGATE_DEVICE_KEY=$batKey"
cd /d "$root"
powershell -NoProfile -Command "if (-not @(Get-CimInstance Win32_Process -Filter 'Name=''pythonw.exe''' -ErrorAction SilentlyContinue).Where({ `$_.ExecutablePath -eq '$($vpyw.Replace("'", "''"))' -or `$_.CommandLine -like '*$($root.Replace("'", "''"))*agent.py*' }).Count) { exit 1 }" >nul 2>&1 || start "" "$vpyw" agent.py
timeout /t 6 /nobreak >nul
set "BROWSER="
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "BROWSER=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "BROWSER=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if defined BROWSER (
  start "" "%BROWSER%" --kiosk "%FACEGATE_SITE_URL%/kiosk" --autoplay-policy=no-user-gesture-required --use-fake-ui-for-media-stream --disable-background-timer-throttling
) else (
  start "" "%FACEGATE_SITE_URL%/kiosk"
)
"@
[System.IO.File]::WriteAllText($run, $batContent.Replace("`n", "`r`n"), (New-Object System.Text.UTF8Encoding($false)))

$ws = New-Object -ComObject WScript.Shell
foreach ($dir in @([Environment]::GetFolderPath("Desktop"), [Environment]::GetFolderPath("Startup"))) {
  $sc = $ws.CreateShortcut((Join-Path $dir "FaceGate.lnk"))
  $sc.TargetPath = $run
  $sc.WorkingDirectory = $root
  $sc.WindowStyle = 7
  $sc.Save()
}

$opt = @((Join-Path $scriptDir "optimize-kiosk.ps1"), (Join-Path $scriptDir "windows\optimize-kiosk.ps1")) | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($opt) {
  Write-Host "      ปรับ Windows ให้เหมาะกับเครื่องสแกน (ต้องสิทธิ์ผู้ดูแล)..." -ForegroundColor Gray
  try { Start-Process powershell -Verb RunAs -Wait -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$opt`"" } catch { Write-Host "      ข้ามการปรับ Windows: $_" -ForegroundColor Yellow }
}
Write-Host "[5/5] เริ่มโปรแกรม..." -ForegroundColor Cyan
Start-Process -FilePath $run -WindowStyle Minimized

Write-Host ""
Write-Host "==============================================" -ForegroundColor Green
Write-Host " ติดตั้งเสร็จแล้ว"                                -ForegroundColor Green
Write-Host " เปิดโปรแกรมได้จากไอคอน FaceGate บนเดสก์ท็อป"    -ForegroundColor Green
Write-Host " หน้าสแกน: $siteUrl/kiosk"                        -ForegroundColor Green
Write-Host "==============================================" -ForegroundColor Green

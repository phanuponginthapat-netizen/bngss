# Runs elevated in the logged-in kiosk user's session, never as SYSTEM.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSCommandPath
$installer = Join-Path $root 'FaceGateUpdate.exe'
$mutex = New-Object Threading.Mutex($false, 'Global\BNGFaceGateUpdate')
if (-not $mutex.WaitOne(0)) { exit }

function Normalize-Version([string]$v) {
  $parts = @($v.Trim().Split('.') | ForEach-Object { [int]$_ })
  while ($parts.Count -lt 4) { $parts += 0 }
  return [version]($parts[0..3] -join '.')
}

function Get-BangkokNow {
  return [TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTime]::UtcNow, 'SE Asia Standard Time')
}

function Wait-ForIdle([string]$healthUrl) {
  for ($attempt = 0; $attempt -lt 10; $attempt++) {
    $now = Get-BangkokNow
    if ($now.Hour -ne 10) { return $null }
    $health = Invoke-RestMethod $healthUrl -TimeoutSec 5
    if (-not $health.presence_active -and [int]($health.pending_uploads) -le 0) {
      return $health
    }
    if ($attempt -lt 9) { Start-Sleep -Seconds 30 }
  }
  return $null
}

$sacredNames = @('outbox.jsonl','facegate.env','machine-settings.json','faces.json','face-memory.json','facegate.db')

function Get-FreeMB([string]$path) {
  try {
    $qual = Split-Path -Qualifier $path
    if (-not $qual) { return $null }
    return [int][Math]::Floor((New-Object System.IO.DriveInfo($qual)).AvailableFreeSpace / 1MB)
  } catch { return $null }
}

function Rotate-LogIfLarge([string]$logPath, [int64]$maxBytes = 5242880) {
  if (-not (Test-Path $logPath -PathType Leaf)) { return }
  try {
    $item = Get-Item $logPath -ErrorAction Stop
    if ($item.Length -le $maxBytes) { return }
    $bak = "$logPath.1"
    if (Test-Path $bak) { Remove-Item $bak -Force -ErrorAction SilentlyContinue }
    Move-Item $logPath $bak -Force -ErrorAction Stop
  } catch {}
}

function Invoke-PreUpdateDiskCleanup([string]$appRoot) {
  $now = Get-Date
  $freeMB = Get-FreeMB $appRoot
  $aggressive = ($null -ne $freeMB -and $freeMB -lt 3072)
  $dirs = @($appRoot)
  if ($env:LOCALAPPDATA) {
    $dirs += (Join-Path $env:LOCALAPPDATA 'FaceGate')
    $dirs += (Join-Path $env:LOCALAPPDATA 'FaceGate\cache')
  }
  foreach ($d in ($dirs | Select-Object -Unique)) {
    if (-not (Test-Path $d -PathType Container)) { continue }
    foreach ($ln in @('agent.log','update.log','update-facegate.log','facegate-update.log','outbox.corrupt.jsonl')) {
      Rotate-LogIfLarge (Join-Path $d $ln)
    }
    Get-ChildItem $d -File -ErrorAction SilentlyContinue | ForEach-Object {
      $low = $_.Name.ToLowerInvariant()
      if ($sacredNames -contains $low) { return }
      if ($low.EndsWith('.tmp') -and ($now - $_.LastWriteTime).TotalHours -ge 1) {
        Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue
      } elseif (($low -eq 'facegateupdate.exe' -or $low.EndsWith('.part') -or $low.EndsWith('.download')) -and ($now - $_.LastWriteTime).TotalHours -ge 2) {
        Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue
      }
    }
  }
  if ($aggressive -and $env:LOCALAPPDATA) {
    $tmpDir = Join-Path $env:LOCALAPPDATA 'Temp'
    if (Test-Path $tmpDir -PathType Container) {
      Get-ChildItem $tmpDir -File -ErrorAction SilentlyContinue | ForEach-Object {
        if ($sacredNames -contains $_.Name.ToLowerInvariant()) { return }
        if (($now - $_.LastWriteTime).TotalDays -ge 7) {
          Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue
        }
      }
    }
  }
  return (Get-FreeMB $appRoot)
}

$managedApi = 'https://xgochomleomzyasmtjjm.supabase.co/functions/v1'
try {
  if ((Get-BangkokNow).Hour -ne 10) { exit }
  $envPath = Join-Path $root 'facegate.env'
  $config = @{}
  Get-Content $envPath -Encoding UTF8 | ForEach-Object {
    $line = ($_ -replace '^\uFEFF', '').Trim()
    if (-not $line -or $line.StartsWith('#')) { return }
    if ($line -match '^([^=]+)=(.*)$') {
      $config[$Matches[1].Trim()] = $Matches[2].Trim()
    }
  }
  if ($config['FACEGATE_AUTO_UPDATE'] -eq '0' -or -not $config['FACEGATE_DEVICE_KEY']) { exit }
  $cloudRaw = $config['FACEGATE_CLOUD_URL']
  if (-not $cloudRaw -or $cloudRaw -match 'dlkyxvhnnffblerwedjz|gwmszzoqqxmejefhayqf|bngss\.online|bngss\.lovable\.app') {
    $config['FACEGATE_CLOUD_URL'] = $managedApi
    $rawEnv = (Get-Content $envPath -Raw -Encoding UTF8) -replace '^\uFEFF', ''
    if ($rawEnv -match 'dlkyxvhnnffblerwedjz|gwmszzoqqxmejefhayqf') {
      ($rawEnv -replace 'dlkyxvhnnffblerwedjz|gwmszzoqqxmejefhayqf', 'xgochomleomzyasmtjjm') | Set-Content $envPath -NoNewline -Encoding UTF8
    }
  } elseif ($cloudRaw -match '^https://[^/]+\.supabase\.co' -and $cloudRaw -notmatch '/functions/v1/?$') {
    $config['FACEGATE_CLOUD_URL'] = ($cloudRaw -split '/functions/')[0].TrimEnd('/') + '/functions/v1'
  }
  $port = if ($config['FACEGATE_PORT']) { $config['FACEGATE_PORT'] } else { '8899' }
  $healthUrl = "http://127.0.0.1:$port/health"
  $health = Wait-ForIdle $healthUrl
  if (-not $health) { exit }
  $release = Invoke-RestMethod -Method Post -Uri ($config['FACEGATE_CLOUD_URL'].TrimEnd('/') + '/kiosk-api/update-release') -Headers @{'x-device-key'=$config['FACEGATE_DEVICE_KEY']} -ContentType 'application/json' -Body '{"platform":"windows"}' -TimeoutSec 30
  if (-not $release.enabled) { exit }
  if ((Normalize-Version $release.version) -le (Normalize-Version $health.version)) { exit }
  $expectedSha = ([string]$release.sha256).Trim().ToLowerInvariant()
  if ($expectedSha -notmatch '^[a-f0-9]{64}$' -or $release.url -notmatch '^https://') { throw 'Invalid release' }
  foreach ($name in @('installed-release.sha256','failed-release.sha256')) {
    $markerPath = Join-Path $root $name
    if ((Test-Path $markerPath) -and ((Get-Content $markerPath -Raw -Encoding UTF8) -replace '^\uFEFF', '').Trim().ToLowerInvariant() -eq $expectedSha) { exit }
  }
  $freeMB = Invoke-PreUpdateDiskCleanup $root
  if ($null -ne $freeMB -and $freeMB -lt 1024) {
    Add-Content (Join-Path $root 'update.log') ("$(Get-Date -Format o) Update skipped: low disk space ($freeMB MB free)")
    exit
  }
  Invoke-WebRequest $release.url -OutFile $installer -UseBasicParsing -TimeoutSec 300
  if ((Get-FileHash $installer -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expectedSha) { throw 'Checksum mismatch' }
  $health = Wait-ForIdle $healthUrl
  if (-not $health) { exit }
  $backup = Join-Path (Split-Path $root -Parent) 'BNG FaceGate rollback'
  if (Test-Path $backup) { Remove-Item $backup -Recurse -Force }
  New-Item $backup -ItemType Directory | Out-Null
  Get-ChildItem $root | Where-Object { $_.Name -ne 'FaceGateUpdate.exe' } | Copy-Item -Destination $backup -Recurse -Force
  $ok = $false
  try {
    $process = Start-Process $installer -ArgumentList @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART',"/DIR=`"$root`"") -PassThru
    if (-not $process.WaitForExit(600000)) {
      try { $process.Kill() } catch {}
      throw 'Installer timed out'
    }
    if ($process.ExitCode -eq 0) {
      Start-Process (Join-Path $root 'FaceGate.exe') -WorkingDirectory $root
      for ($i=0; $i -lt 180; $i++) {
        Start-Sleep 1
        try {
          $h = Invoke-RestMethod $healthUrl -TimeoutSec 3
          if ((Normalize-Version $h.version) -eq (Normalize-Version $release.version) -and $h.engine_ready) { $ok = $true; break }
        } catch {}
      }
    }
  } catch { $ok = $false }
  if ($ok) { Set-Content (Join-Path $root 'installed-release.sha256') $expectedSha -Encoding UTF8 } else {
    Get-Process FaceGate -ErrorAction SilentlyContinue | Stop-Process -Force
    Get-ChildItem $root | Where-Object { $_.Name -ne 'update.log' } | Remove-Item -Recurse -Force
    Get-ChildItem $backup | Copy-Item -Destination $root -Recurse -Force
    Set-Content (Join-Path $root 'failed-release.sha256') $expectedSha -Encoding UTF8
    Start-Process (Join-Path $root 'FaceGate.exe') -WorkingDirectory $root
    throw 'Update failed; previous release restored'
  }
} catch {
  Add-Content (Join-Path $root 'update.log') ("$(Get-Date -Format o) Update failed: " + $_.Exception.GetType().Name + ": " + $_.Exception.Message)
} finally {
  Remove-Item $installer -Force -ErrorAction SilentlyContinue
  $mutex.ReleaseMutex()
  $mutex.Dispose()
}

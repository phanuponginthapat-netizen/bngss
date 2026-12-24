# Deploy the updated Drive-first & Free-Tier Edge Functions to xgochomleomzyasmtjjm.
# Usage:
#   supabase login   (or set $env:SUPABASE_ACCESS_TOKEN = "sbp_...")
#   .\scripts\deploy-supabase-freetier.ps1

param(
  [string]$ProjectRef = "xgochomleomzyasmtjjm"
)

$ErrorActionPreference = "Stop"

$functions = @(
  "storage-tier",
  "upload-cms-image",
  "public-wall-feed",
  "ai-school-tools",
  "ai-chat",
  "ai-import-analyze",
  "kiosk-api",
  "line-vault-webhook",
  "line-vault-delete",
  "line-webhook",
  "upload-line-richmenu",
  "wizmind-bridge",
  "ci-storage"
)

Write-Host "==> Deploying $($functions.Count) Drive-first Edge Functions to $ProjectRef" -ForegroundColor Cyan
foreach ($fn in $functions) {
  Write-Host "--> $fn"
  supabase.cmd functions deploy $fn --project-ref $ProjectRef --use-api
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to deploy $fn"
  }
}

Write-Host "==> All functions deployed to $ProjectRef!" -ForegroundColor Green
Write-Host "Next steps:"
Write-Host "  1. Confirm SQL migrations are applied in Supabase Dashboard -> SQL Editor:"
Write-Host "     - supabase/migrations/20261224100000_free_tier_quota_guard.sql"
Write-Host "     - supabase/migrations/20261224100500_target_supabase_cron_and_drive.sql"
Write-Host "  2. Flip CANONICAL_BACKEND + installers to $ProjectRef (storageProvider: 'gdrive') and rebuild extension zips."
Write-Host "  3. Verify live upload/download/delete, then push to main."

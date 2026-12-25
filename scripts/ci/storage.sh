#!/usr/bin/env bash
# Shared helper: upload to the private app-downloads bucket through the ci-storage function.
# Requires env CI_UPLOAD_TOKEN. Usage: source scripts/ci/storage.sh; ci_upload <file> <content-type> <target>
CI_STORAGE_URL="${SUPABASE_URL:-https://xgochomleomzyasmtjjm.supabase.co}"
CI_STORAGE_URL="${CI_STORAGE_URL%/}"

ci_upload() {
  local path="$1" ctype="$2" target="$3" sign url mode code body drive_id size
  if [ -z "${CI_UPLOAD_TOKEN:-}" ]; then echo "::error::CI_UPLOAD_TOKEN secret is missing"; return 1; fi
  size="$(wc -c < "$path" | tr -d ' ')"
  sign="$(curl -sS --fail-with-body -X POST -H "x-ci-token: $CI_UPLOAD_TOKEN" -H "Content-Type: application/json" \
    --data "{\"action\":\"sign_upload\",\"path\":\"${target}\",\"contentType\":\"${ctype}\",\"sizeBytes\":${size}}" "${CI_STORAGE_URL}/functions/v1/ci-storage")" || { echo "sign ${target} failed: $sign"; return 1; }
  url="$(printf '%s' "$sign" | python3 -c 'import json,sys;print(json.load(sys.stdin)["signedUrl"])')" || return 1
  mode="$(printf '%s' "$sign" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("mode",""))')" || mode=""
  case "$url" in http*) ;; *) url="${CI_STORAGE_URL}/storage/v1${url}" ;; esac
  body="$(mktemp)"
  trap 'rm -f "'"$body"'"; trap - RETURN' RETURN
  if [ "$mode" = "gdrive" ]; then
    code="$(curl -sS -o "$body" -w "%{http_code}" -X PUT -H "Content-Type: $ctype" --data-binary "@${path}" "$url")"
    echo "drive upload ${target} -> HTTP ${code}: $(cat "$body")"
    [ "$code" = "200" ] || [ "$code" = "201" ] || return 1
    drive_id="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["id"])' "$body")" || return 1
    curl -sS --fail-with-body -X POST -H "x-ci-token: $CI_UPLOAD_TOKEN" -H "Content-Type: application/json" \
      --data "{\"action\":\"register_upload\",\"path\":\"${target}\",\"driveFileId\":\"${drive_id}\"}" "${CI_STORAGE_URL}/functions/v1/ci-storage"
  else
    code="$(curl -sS -o "$body" -w "%{http_code}" -X PUT -H "Content-Type: $ctype" -H "x-upsert: true" --data-binary "@${path}" "$url")"
    echo "upload ${target} -> HTTP ${code}: $(cat "$body")"
    [ "$code" = "200" ]
  fi
}

#!/usr/bin/env bash
# เผยแพร่ไฟล์ติดตั้งขึ้น GitHub Releases แบบ "รุ่นล่าสุดชุดเดียวต่อโปรแกรม"
#   - อัปโหลดไฟล์ล่าสุดขึ้น tag เดิมแบบปลอดภัย (ไม่ลบ release เดิมก่อนรุ่นใหม่พร้อม)
#   - ลบ asset/tag เก่าของโปรแกรมนี้หลังเผยแพร่สำเร็จ
#   - เขียน release-<product>.json ขึ้น app-downloads ให้หน้าเว็บอ่านลิงก์ดาวน์โหลด
# ใช้: publish-release.sh <product> <title> <version> <file>...
# ต้องมี env: GH_TOKEN, GITHUB_REPOSITORY  (CI_UPLOAD_TOKEN ถ้ามีจะอัปโหลด manifest)
set -euo pipefail
PRODUCT="$1"; TITLE="$2"; VERSION="$3"; shift 3
TAG="${PRODUCT}-latest"

# ใน CI ต้องรันจาก main เท่านั้น — กันการกด workflow_dispatch จากสาขาเก่าแล้วเผยแพร่ไฟล์รุ่นเก่า
if [ -n "${GITHUB_REF:-}" ] && [ "$GITHUB_REF" != "refs/heads/main" ]; then
  echo "::error::publish-release ต้องรันจาก main เท่านั้น (GITHUB_REF=$GITHUB_REF)"
  exit 1
fi

NOTES="รุ่นล่าสุด $VERSION — สร้างอัตโนมัติจาก ${GITHUB_SHA:-local}"
if gh release view "$TAG" >/dev/null 2>&1; then
  # Upload new assets onto the existing release first so downloads never 404.
  gh release upload "$TAG" "$@" --clobber
  gh release edit "$TAG" --title "$TITLE ($VERSION)" --notes "$NOTES"
  # Remove superseded assets from this release only after upload succeeded.
  KEEP_NAMES="$(python3 -c 'import os,sys; print("\n".join(os.path.basename(p) for p in sys.argv[1:]))' "$@")"
  gh release view "$TAG" --json assets -q '.assets[].name' | while read -r asset; do
    [ -n "$asset" ] || continue
    if ! printf '%s\n' "$KEEP_NAMES" | grep -qxF "$asset"; then
      gh release delete-asset "$TAG" "$asset" --yes || true
    fi
  done
else
  gh release create "$TAG" "$@" --title "$TITLE ($VERSION)" --notes "$NOTES" --target "${GITHUB_SHA:-main}"
fi

# ลบ release เก่าแบบแปะเวอร์ชันของโปรแกรมนี้หลังรุ่นล่าสุดพร้อมใช้งานแล้วเท่านั้น
gh release list --limit 200 --json tagName -q '.[].tagName' | while read -r t; do
  case "$t" in
    "${PRODUCT}-v"*) gh release delete "$t" --yes --cleanup-tag || true ;;
  esac
  # release รุ่นเก่าจากงาน APK เดิม (v<เวอร์ชัน>-<build>) ลบเมื่อเผยแพร่ android
  if [ "$PRODUCT" = "android" ] && [[ "$t" =~ ^v[0-9] ]]; then
    gh release delete "$t" --yes --cleanup-tag || true
  fi
done

if [ -n "${CI_UPLOAD_TOKEN:-}" ]; then
  MANIFEST="/tmp/release-${PRODUCT}.json"
  trap 'rm -f "$MANIFEST"' EXIT
  python3 - "$PRODUCT" "$TITLE" "$VERSION" "$GITHUB_REPOSITORY" "$TAG" "$@" > "$MANIFEST" <<'PY'
import json, os, sys, datetime, hashlib
product, title, version, repo, tag, *files = sys.argv[1:]
identity = {}
if product == "scanner":
  with open(os.environ["SCANNER_IDENTITY_FILE"]) as f:
    identity = json.load(f)
  if identity.get("appId") != "com.bngss.scanner" or identity.get("appName") != "BNG Scanner" or identity.get("identityVerified") is not True:
    raise SystemExit("Scanner APK identity has not been verified")
print(json.dumps({
  **identity,
  "product": product, "title": title, "version": version,
  "releasedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
  "pageUrl": f"https://github.com/{repo}/releases/tag/{tag}",
  "files": [{"name": os.path.basename(f), "sizeBytes": os.path.getsize(f),
             "sha256": hashlib.sha256(open(f, 'rb').read()).hexdigest(),
             "url": f"https://github.com/{repo}/releases/download/{tag}/{os.path.basename(f)}"} for f in files],
}, ensure_ascii=False))
PY
  source "$(dirname "$0")/storage.sh"
  ci_upload "$MANIFEST" application/json "release-$PRODUCT.json"
fi

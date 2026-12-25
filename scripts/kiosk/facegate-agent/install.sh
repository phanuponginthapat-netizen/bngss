#!/usr/bin/env bash
# =====================================================================
#  FaceGate Setup for Linux (x64)
#  ทำงานเหมือนไฟล์ติดตั้ง .exe บน Windows
#  - ติดตั้ง Python + ไลบรารีตรวจใบหน้า (ArcFace/ONNX)
#  - ติดตั้งตัวโปรแกรม FaceGate ลงเครื่อง
#  - สร้างคำสั่ง `facegate` + ไอคอนในเมนูโปรแกรม
#  - ตั้งให้เปิดเองทุกครั้งที่เปิดเครื่อง แล้วเปิดหน้าสแกนแบบเต็มจอ
#
#  วิธีใช้:
#    bash facegate-agent/install.sh   (หลังกแตก zip)
#    หรือโหลดจากเว็บบ้าน: curl -fsSL "<เว็บบ้าน>/downloads/facegate-agent-installer.zip" -o fg.zip && unzip fg.zip
#  หรือ:
# =====================================================================
set -euo pipefail

CLOUD_URL="${FACEGATE_CLOUD_URL:-__CLOUD_URL__}"
CLOUD_URL="${CLOUD_URL%/}"
case "$CLOUD_URL" in
  */functions/v1)
    SITE_URL="${FACEGATE_SITE_URL:-https://bngss.lovable.app}"
    ;;
  *)
    SITE_URL="${FACEGATE_SITE_URL:-$CLOUD_URL}"
    ;;
esac
SITE_URL="${SITE_URL%/}"
DEVICE_KEY="${FACEGATE_DEVICE_KEY:-__DEVICE_KEY__}"
ROOT="${FACEGATE_HOME:-$HOME/.facegate}"
# FACEGATE_NATIVE=1 → ใช้กล้องโดยตรง (V4L2) + หน้าต่างโปรแกรมของตัวเอง ไม่ผ่านเบราว์เซอร์
NATIVE="${FACEGATE_NATIVE:-1}"

if [ "$DEVICE_KEY" = "__DEVICE_KEY__" ] || [ -z "$DEVICE_KEY" ] || [ "$DEVICE_KEY" = "รหัสเครื่อง" ]; then
  if [ -t 0 ]; then
    printf "ใส่รหัสเครื่อง (Device Key) จากหน้าหลังบ้าน: "
    read -r DEVICE_KEY
  else
    DEVICE_KEY=""
  fi
fi

echo "=============================================="
echo "   FaceGate Setup (Linux x64)"
echo "   ปลายทาง: $ROOT"
echo "=============================================="
mkdir -p "$ROOT"

# ---------- 1) Python ----------
PY=""
for c in python3 python; do
  if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import sys;exit(0 if sys.version_info[:2]>=(3,9) else 1)' 2>/dev/null; then
    PY="$c"; break
  fi
done

SUDO=""
if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi

install_system_deps() {
  if command -v apt-get >/dev/null 2>&1; then
    $SUDO apt-get update -y
    $SUDO apt-get install -y python3 python3-venv python3-pip libgl1 libglib2.0-0 v4l-utils curl espeak-ng
  elif command -v dnf >/dev/null 2>&1; then
    $SUDO dnf install -y python3 python3-pip mesa-libGL glib2 curl
  elif command -v pacman >/dev/null 2>&1; then
    $SUDO pacman -Sy --noconfirm python python-pip mesa glib2 curl
  else
    echo "กรุณาติดตั้ง Python 3.9+ เองแล้วรันไฟล์นี้ใหม่"; exit 1
  fi
}

if [ -z "$PY" ]; then
  echo "[1/5] ไม่พบ Python 3.9+ กำลังติดตั้งให้อัตโนมัติ..."
  install_system_deps
  PY=python3
else
  echo "[1/5] พบ Python แล้ว ($PY)"
  if command -v apt-get >/dev/null 2>&1; then
    $SUDO apt-get install -y python3-venv libgl1 libglib2.0-0 espeak-ng >/dev/null 2>&1 || true
  fi
fi

# ---------- 2) โปรแกรม ----------
# ไฟลต์ัวโปรแกรมต้องมากับไฟล์ติดตั้งเสมอ (zip ที่ดาวน์โหลดจากหน้าเว็บบ้าน)
# รันจากโฟลเดอร์ที่แตก zip แล้ว → คัดลอกทันที   รันจากที่อื่น → ดาวน์โหลด zip ทั้งหมดแล้วแตกออก
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

install_program() {
  local src="$1" n=0
  cp -f "$src"/*.py "$src"/requirements.txt "$ROOT"/ 2>/dev/null || true
  [ -f "$src/README.md" ] && cp -f "$src/README.md" "$ROOT"/ || true
  for f in "$ROOT"/*.py; do n=$((n + 1)); done
  if [ ! -f "$ROOT/agent.py" ] || [ ! -f "$ROOT/local_api.py" ]; then
    echo "ไฟล์โปรแกรมไม่ครบ — ดาวน์โหลดใหม่ได้ที่ $SITE_URL/install"; exit 1
  fi
  echo "      คัดลอก $n ไฟล์เข้า $ROOT"
}

if [ -f "$SCRIPT_DIR/agent.py" ] && [ -f "$SCRIPT_DIR/local_api.py" ]; then
  echo "[2/5] คัดลอกโปรแกรมจากไฟล์ติดตั้งในเครื่อง..."
  install_program "$SCRIPT_DIR"
else
  echo "[2/5] ดาวน์โหลดโปรแกรมตรวจใบหน้า..."
  TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
  curl -fsSL "${FACEGATE_ZIP_URL:-$SITE_URL/downloads/facegate-agent-installer.zip}" -o "$TMP/facegate.zip"
  if command -v unzip >/dev/null 2>&1; then
    unzip -q -o "$TMP/facegate.zip" -d "$TMP"
  else
    "$PY" -m zipfile -e "$TMP/facegate.zip" "$TMP"
  fi
  SRC="$(dirname "$(find "$TMP" -name agent.py -print | head -1)")"
  if [ -z "$SRC" ] || [ ! -f "$SRC/local_api.py" ]; then
    echo "ดาวน์โหลดไฟล์โปรแกรมไม่ได้ — ตรวจว่าเครื่องต่อข่ายและเว็บบ้านอยู่ที่ $SITE_URL"; exit 1
  fi
  install_program "$SRC"
fi

# ---------- 3) ไลบรารี ----------
echo "[3/5] ติดตั้งไลบรารี (ครั้งแรกใช้เวลา 5-15 นาที ประมาณ 300 MB)..."
if [ "$NATIVE" = "1" ] && command -v apt-get >/dev/null 2>&1; then
  # หน้าต่างโปรแกรม (WebKitGTK) — เบากว่า Chrome มาก
  $SUDO apt-get install -y python3-gi gir1.2-gtk-3.0 v4l-utils >/dev/null 2>&1 || true
  $SUDO apt-get install -y gir1.2-webkit2-4.1 >/dev/null 2>&1 || $SUDO apt-get install -y gir1.2-webkit2-4.0 >/dev/null 2>&1 || true
fi
if [ "$NATIVE" = "1" ]; then
  [ -x "$ROOT/.venv/bin/python" ] || "$PY" -m venv --system-site-packages "$ROOT/.venv"
else
  [ -x "$ROOT/.venv/bin/python" ] || "$PY" -m venv "$ROOT/.venv"
fi
VPY="$ROOT/.venv/bin/python"
"$VPY" -m pip install --upgrade pip --quiet
"$VPY" -m pip install -r "$ROOT/requirements.txt"
if [ "$NATIVE" = "1" ]; then "$VPY" -m pip install --quiet "pywebview>=5,<6"; fi

if [ ! -f "$ROOT/config.env" ]; then
cat > "$ROOT/config.env" <<EOF
FACEGATE_CLOUD_URL=$CLOUD_URL
FACEGATE_SITE_URL=$SITE_URL
FACEGATE_DEVICE_KEY=$DEVICE_KEY
FACEGATE_AUTO_UPDATE=1
EOF
chmod 600 "$ROOT/config.env"
if [ "$NATIVE" = "1" ]; then
  cat >> "$ROOT/config.env" <<EOF
FACEGATE_NATIVE_CAMERA=1
FACEGATE_NATIVE_WINDOW=1
FACEGATE_CAMERA_INDEX=${FACEGATE_CAMERA_INDEX:-0}
PYWEBVIEW_GUI=gtk
EOF
fi
fi

# ---------- 4) ตัวเปิดโปรแกรม ----------
echo "[4/5] สร้างตัวเปิดโปรแกรม..."
cat > "$ROOT/facegate" <<EOF
#!/usr/bin/env bash
set -a; . "$ROOT/config.env"; set +a
export FACEGATE_THREADS="\${FACEGATE_THREADS:-\$(nproc)}"
cd "$ROOT"
# โหมดใช้กล้องโดยตรง: โปรแกรมเปิดกล้องและหน้าต่างเต็มจอเอง ไม่ใช้เบราว์เซอร์
if [ "\${FACEGATE_NATIVE_WINDOW:-0}" = "1" ]; then
  exec "$VPY" auto_update.py
fi
# เริ่มตัวประมวลผลใบหน้า ถ้ายังไม่ทำงาน
if ! curl -fsS --max-time 2 http://127.0.0.1:8899/health >/dev/null 2>&1; then
  nohup "$VPY" auto_update.py >"$ROOT/agent.log" 2>&1 &
fi
# รอให้พร้อมสูงสุด 60 วินาที
for i in \$(seq 1 60); do
  curl -fsS --max-time 2 http://127.0.0.1:8899/health >/dev/null 2>&1 && break
  sleep 1
done
# เปิดหน้าสแกนแบบเต็มจอ
UI_URL="\${FACEGATE_SITE_URL:-\${FACEGATE_CLOUD_URL%/functions/v1}}"
UI_URL="\${UI_URL%/}"
for B in google-chrome chromium chromium-browser microsoft-edge brave-browser; do
  if command -v "\$B" >/dev/null 2>&1; then
    exec "\$B" --kiosk --autoplay-policy=no-user-gesture-required \\
      --use-fake-ui-for-media-stream --disable-background-timer-throttling \\
      "\$UI_URL/kiosk"
  fi
done
if command -v firefox >/dev/null 2>&1; then exec firefox --kiosk "\$UI_URL/kiosk"; fi
echo "ไม่พบเบราว์เซอร์ กรุณาติดตั้ง chromium แล้วเปิด \$UI_URL/kiosk"
EOF
chmod +x "$ROOT/facegate"

mkdir -p "$HOME/.local/bin"
ln -sf "$ROOT/facegate" "$HOME/.local/bin/facegate"

mkdir -p "$HOME/.local/share/applications"
cat > "$HOME/.local/share/applications/facegate.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=FaceGate
Comment=ตู้สแกนใบหน้าเข้า-ออก
Exec=$ROOT/facegate
Terminal=false
Categories=Utility;
EOF

# ---------- 5) เปิดอัตโนมัติ ----------
echo "[5/5] ตั้งให้เปิดเองเมื่อเปิดเครื่อง..."
if [ "$NATIVE" = "1" ]; then
  # หน้าต่างโปรแกรมต้องเปิดหลังเข้าหน้าจอ → ใช้ autostart ของเดสก์ท็อป
  mkdir -p "$HOME/.config/autostart"
  cp "$HOME/.local/share/applications/facegate.desktop" "$HOME/.config/autostart/facegate.desktop"
elif command -v systemctl >/dev/null 2>&1; then
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$HOME/.config/systemd/user/facegate-agent.service" <<EOF
[Unit]
Description=FaceGate Face Engine
After=network-online.target

[Service]
EnvironmentFile=$ROOT/config.env
WorkingDirectory=$ROOT
ExecStart=$VPY $ROOT/auto_update.py
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload || true
  systemctl --user enable --now facegate-agent.service || ( set -a; . "$ROOT/config.env"; set +a; nohup "$VPY" "$ROOT/auto_update.py" >"$ROOT/agent.log" 2>&1 </dev/null & )
  command -v loginctl >/dev/null 2>&1 && loginctl enable-linger "$USER" >/dev/null 2>&1 || true
else
  mkdir -p "$HOME/.config/autostart"
  cp "$HOME/.local/share/applications/facegate.desktop" "$HOME/.config/autostart/facegate.desktop"
  ( set -a; . "$ROOT/config.env"; set +a; nohup "$VPY" "$ROOT/auto_update.py" >"$ROOT/agent.log" 2>&1 </dev/null & )
fi

echo
echo "=============================================="
echo " ติดตั้งเสร็จแล้ว"
echo " เปิดโปรแกรมด้วยคำสั่ง:  facegate"
echo " หรือเลือก FaceGate ในเมนูโปรแกรม"
echo " หน้าสแกน: $SITE_URL/kiosk"
echo "=============================================="

if [ -t 0 ] && command -v "$ROOT/facegate" >/dev/null 2>&1; then
  nohup "$ROOT/facegate" >/dev/null 2>&1 &
fi

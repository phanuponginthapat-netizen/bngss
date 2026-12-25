"""
FaceGate local agent
--------------------
Runs on the kiosk PC (Intel Atom + webcam) next to the browser kiosk page.

Responsibilities
1. Sync students, settings and face embeddings from the cloud.
2. Compute ArcFace embeddings (InsightFace buffalo_l) for photos registered in
   the admin site, and upload them back.
3. Receive a webcam frame from the browser, match it against known embeddings,
   run a simple anti-spoof (liveness) check, and record attendance in the cloud.

Start with:  python agent.py
"""

import asyncio
import base64
import hmac
import io
from datetime import datetime, timezone, timedelta
import json
import os
import platform
import threading
import time
from typing import Any
import sys
from native_settings import Settings as NativeSettings
from twin_pair import twin_partner, pick_twin
from face_memory import enrollment_anchors, learn as learn_face, prune as prune_memory, identity_clear
local_memory = {}

# Windows installer (FaceGateSetup.exe): settings live in a config file instead of a .bat launcher.
FROZEN = bool(getattr(sys, "frozen", False))


def _load_config_file() -> None:
    paths = []
    if FROZEN:
        paths.append(os.path.join(os.path.dirname(sys.executable), "facegate.env"))
    paths.append(os.path.join(os.environ.get("PROGRAMDATA", ""), "FaceGate", "facegate.env"))
    for path in paths:
        try:
            with open(path, encoding="utf-8-sig") as fh:
                for line in fh:
                    line = line.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    k, v = line.split("=", 1)
                    if k.strip() and v.strip():
                        os.environ.setdefault(k.strip(), v.strip())
        except OSError:
            continue


_load_config_file()

import disk_guard

if FROZEN and sys.stdout is None:
    try:
        _log_dir = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "FaceGate")
        os.makedirs(_log_dir, exist_ok=True)
        sys.stdout = sys.stderr = disk_guard.RotatingLogWriter(os.path.join(_log_dir, "agent.log"))
    except OSError:
        pass

import cv2
import numpy as np
import requests
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
import clock
import door
import power
import power_profile
from cloud_config import cloud_api_url
from power_schedule import plan as offline_power_plan, DailyShutdown
daily_shutdown = DailyShutdown()
from voice_prepare import VoicePreparation
voice_preparation = VoicePreparation()
import qr_reader
from school_scan_policy import evaluate_school_scan
from scan_outbox import ScanOutbox
from scan_state import confirmed_scan_keys
from receipt_stream import consume_receipts
from scan_guide import face_inside, completed_result, NEXT_PERSON_SECONDS
from face_engine import Face, FaceEngine
from pydantic import BaseModel

# Standalone build: everything (database, admin pages, kiosk screen) lives on
# this PC, so the "cloud" the agent talks to is its own local API.
#
# LAN mode adds a second role: one PC keeps the data (the hub, FACEGATE_STANDALONE=1)
# and extra kiosks run as satellites (FACEGATE_HUB_URL=http://<hub-ip>:8899) that
# scan with their own camera but read and write the hub's database.
STANDALONE = os.environ.get("FACEGATE_STANDALONE", "") in ("1", "true", "on", "yes")
PORT = int(os.environ.get("FACEGATE_PORT", "8899"))


def _hub_url() -> str:
    raw = os.environ.get("FACEGATE_HUB_URL", "").strip().rstrip("/")
    if not raw:
        return ""
    if not raw.startswith("http"):
        raw = f"http://{raw}"
    if not raw.endswith("/local"):
        raw = f"{raw}/local"
    return raw


HUB_URL = _hub_url()
SATELLITE = bool(HUB_URL)
if SATELLITE:
    STANDALONE = False
CLOUD_URL = (
    HUB_URL
    if SATELLITE
    else f"http://127.0.0.1:{PORT}/local"
    if STANDALONE
    else cloud_api_url(os.environ.get("FACEGATE_CLOUD_URL"))
)
DEVICE_KEY = os.environ.get("FACEGATE_DEVICE_KEY", "local") if STANDALONE else os.environ.get("FACEGATE_DEVICE_KEY", "")
SYNC_SECONDS = int(os.environ.get("FACEGATE_SYNC_SECONDS", "120"))
AGENT_VERSION = "1.15.3"


def default_cache_dir() -> str:
    base = os.environ.get("LOCALAPPDATA") or os.path.join(
        os.path.expanduser("~"), ".local", "share"
    )
    return os.path.join(base, "FaceGate", "cache")


CACHE_DIR = os.environ.get("FACEGATE_CACHE_DIR", default_cache_dir())
IMAGE_DIR = os.path.join(CACHE_DIR, "images")
FACES_FILE = os.path.join(CACHE_DIR, "faces.json")
STUDENTS_FILE = os.path.join(CACHE_DIR, "students.json")
SETTINGS_FILE = os.path.join(CACHE_DIR, "settings.json")
native_settings = NativeSettings(os.path.join(CACHE_DIR, "machine-settings.json"))
OUTBOX_FILE = os.path.join(CACHE_DIR, "outbox.jsonl")

os.makedirs(IMAGE_DIR, exist_ok=True)

HEADERS = {"x-device-key": DEVICE_KEY, "content-type": "application/json"}

def _public_origin() -> str:
    raw = (os.environ.get("FACEGATE_SITE_URL") or "").strip().rstrip("/")
    if raw.startswith(("https://", "http://")):
        return raw
    return "https://bngss.online"


_ALLOWED_ORIGINS = [
    "https://bngss.online",
    "https://www.bngss.online",
    "https://bngss.lovable.app",
    "capacitor://localhost",
    "https://localhost",
    "http://localhost",
]
_cfg_origin = _public_origin()
if _cfg_origin not in _ALLOWED_ORIGINS:
    _ALLOWED_ORIGINS.append(_cfg_origin)


def _is_authorized_lan(request: Request) -> bool:
    host = request.client.host if request.client else ""
    if host in ("127.0.0.1", "::1", "localhost"):
        return True
    if not DEVICE_KEY:
        return False
    provided = (request.headers.get("x-device-key") or "").strip()
    if not provided:
        auth = (request.headers.get("authorization") or "").strip()
        if auth.lower().startswith("bearer "):
            provided = auth[7:].strip()
    return bool(provided) and hmac.compare_digest(
        provided.encode("utf-8"), DEVICE_KEY.encode("utf-8")
    )


def _require_lan_auth(request: Request):
    if not _is_authorized_lan(request):
        return JSONResponse({"error": "unauthorized"}, status_code=401)
    return None


app = FastAPI(title="FaceGate Agent")
app.add_middleware(
    CORSMiddleware,
    allow_origins=_ALLOWED_ORIGINS,
    allow_origin_regex=r"^https?://(127\.0\.0\.1|localhost)(:\d+)?$",
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["*"],
)

if STANDALONE:
    import local_api
    import local_ui
    from fastapi.responses import HTMLResponse, RedirectResponse

    app.include_router(local_api.router, prefix="/local")

    @app.get("/kiosk")
    def kiosk_screen():  # offline kiosk screen
        return HTMLResponse(local_ui.KIOSK_HTML)

    @app.get("/admin")
    def admin_screen():  # offline admin pages
        return HTMLResponse(local_ui.ADMIN_HTML)

    @app.get("/visit")
    def visit_screen():  # visitor self-registration (opened from the kiosk QR code)
        return HTMLResponse(local_ui.VISIT_HTML)

    @app.get("/")
    def home_screen():
        return RedirectResponse("/kiosk")


if SATELLITE:
    # A satellite kiosk has no database of its own: it shows the same offline
    # kiosk screen and forwards every data request to the hub PC on the LAN.
    import local_ui
    from fastapi import Request as _Request
    from fastapi.responses import HTMLResponse, RedirectResponse, Response as _Response

    @app.get("/kiosk")
    def kiosk_screen_satellite():
        return HTMLResponse(local_ui.KIOSK_HTML)

    @app.get("/visit")
    def visit_screen_satellite():
        return HTMLResponse(local_ui.VISIT_HTML)

    @app.get("/")
    def home_screen_satellite():
        return RedirectResponse("/kiosk")

    @app.api_route("/local/{path:path}", methods=["GET", "POST", "DELETE"])
    async def hub_proxy(path: str, request: _Request):
        from starlette.concurrency import run_in_threadpool

        body = await request.body() if request.method != "GET" else None

        def call():
            return requests.request(
                request.method,
                f"{HUB_URL}/{path}",
                headers={"x-device-key": DEVICE_KEY,
                         "content-type": request.headers.get("content-type", "application/json")},
                params=dict(request.query_params),
                data=body,
                timeout=30,
            )

        try:
            res = await run_in_threadpool(call)
        except Exception as exc:  # noqa: BLE001
            return _Response(
                content=json.dumps({"detail": f"ติดต่อเครื่องแม่ไม่ได้: {exc}"}, ensure_ascii=False),
                status_code=503,
                media_type="application/json",
            )
        return _Response(
            content=res.content,
            status_code=res.status_code,
            media_type=res.headers.get("content-type"),
        )


# ArcFace. The detector input stays small so an Intel Atom can keep up; how
# small, and how much extra work a frame may do, is chosen by power_profile
# from the CPU the program is actually running on.
# The models are loaded in the background so the kiosk page can connect to the
# program straight away instead of waiting for onnxruntime to warm up.
POWER_MODE = power_profile.mode()
TUNING = power_profile.tuning(POWER_MODE)
PERF = power_profile.Timer()
_engine: FaceEngine | None = None
_engine_lock = threading.Lock()


def get_engine() -> FaceEngine:
    global _engine
    with _engine_lock:
        if _engine is None:
            _engine = FaceEngine(det_size=(power_profile.DET_SIZE, power_profile.DET_SIZE))
        return _engine


class _LazyEngine:
    """Loads the real engine on first use."""

    def __getattr__(self, name: str) -> Any:
        return getattr(get_engine(), name)


face_app = _LazyEngine()

state: dict[str, Any] = {
    "faces": {},  # face_id -> {student_id, embedding, geometry, version}
    "matrix": np.zeros((0, 512), dtype=np.float32),  # normalised embeddings
    "owners": [],  # student_id per row
    "geoms": [],  # landmark geometry per row
    "students": {},
    "settings": {},
    "last_sync": None,
    "last_activity": time.time(),
    "power": {},
    "camera_ok": None,
    "scan_date": None,
    "confirmed_scans": set(),
}
lock = threading.Lock()
outbox_lock = threading.Lock()


# --- Local cache -----------------------------------------------------------
def write_json_atomic(path: str, payload: Any) -> None:
    tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(payload, fh)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except Exception:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except OSError:
            pass
        raise


def read_json(path: str, fallback: Any) -> Any:
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:  # noqa: BLE001
        return fallback


def rebuild_matrix_locked() -> None:
    """Rebuild the search matrix from state['faces']. Caller holds the lock."""
    rows, owners, geoms = [], [], []
    for face in state["faces"].values():
        vec = np.array(face.get("embedding") or [], dtype=np.float32)
        if vec.size:
            rows.append(normalise(vec))
            owners.append(face["student_id"])
            geoms.append(face.get("geometry") or None)
    anchors = enrollment_anchors(state['faces'])
    state['anchor_matrix'] = np.vstack(rows) if rows else np.zeros((0, 512), dtype=np.float32)
    state['anchor_owners'] = list(owners)
    cleaned = prune_memory(local_memory, anchors)
    local_memory.clear()
    local_memory.update(cleaned)
    for sid, samples in local_memory.items():
        for sample in samples:
            rows.append(normalise(np.array(sample['embedding'], dtype=np.float32)))
            owners.append(sid)
            geoms.append(None)
    state["matrix"] = np.vstack(rows) if rows else np.zeros((0, 512), dtype=np.float32)
    state["owners"] = owners
    state["geoms"] = geoms


def save_cache() -> None:
    with lock:
        faces = dict(state["faces"])
        students = list(state["students"].values())
        settings = dict(state["settings"])
    try:
        write_json_atomic(FACES_FILE, faces)
        write_json_atomic(STUDENTS_FILE, students)
        write_json_atomic(SETTINGS_FILE, settings)
    except Exception as exc:  # noqa: BLE001
        print(f"[agent] cache write failed: {exc}")


def load_cache() -> None:
    faces = read_json(FACES_FILE, {}) or {}
    students = read_json(STUDENTS_FILE, []) or []
    settings = read_json(SETTINGS_FILE, {}) or {}
    loaded_memory = read_json(os.path.join(os.path.dirname(FACES_FILE), 'face-memory.json'), {}) or {}
    with lock:
        local_memory.update(loaded_memory)
        state["faces"] = {k: v for k, v in faces.items() if isinstance(v, dict)}
        state["students"] = {s["id"]: s for s in students if isinstance(s, dict)}
        state["settings"] = native_settings.merge(settings)
        rebuild_matrix_locked()
    print(f"[agent] loaded {len(faces)} cached faces from {CACHE_DIR}")


def prune_images(valid_ids: set[str]) -> None:
    try:
        for name in os.listdir(IMAGE_DIR):
            if os.path.splitext(name)[0] not in valid_ids:
                os.remove(os.path.join(IMAGE_DIR, name))
    except Exception:  # noqa: BLE001
        pass


def cache_image(face_id: str, data: bytes) -> None:
    if disk_guard.is_critical(CACHE_DIR):
        return
    try:
        tmp = os.path.join(IMAGE_DIR, f"{face_id}.{os.getpid()}.{threading.get_ident()}.tmp")
        with open(tmp, "wb") as fh:
            fh.write(data)
        os.replace(tmp, os.path.join(IMAGE_DIR, f"{face_id}.jpg"))
    except Exception:  # noqa: BLE001
        pass


def cached_image(face_id: str) -> bytes | None:
    path = os.path.join(IMAGE_DIR, f"{face_id}.jpg")
    try:
        with open(path, "rb") as fh:
            return fh.read()
    except Exception:  # noqa: BLE001
        return None


# --- Offline outbox --------------------------------------------------------
scan_outbox = ScanOutbox(OUTBOX_FILE)


def outbox_count() -> int:
    return scan_outbox.count()


def outbox_append(payload: dict) -> None:
    scan_outbox.append(payload)


_recent_ok: dict[str, float] = {}
outbox_wake = threading.Event()


def _post_attendance_bg(payload: dict) -> None:
    # The payload is already durable; there is only one uploader for all scans.
    outbox_wake.set()


def queue_attendance(payload: dict) -> bool:
    payload.setdefault("scanned_at", clock.now_tz(timezone.utc).isoformat())
    try:
        outbox_append(payload)
    except Exception as exc:
        scan_outbox.last_error = str(exc)
        print(f"[agent] cannot persist scan: {exc}")
        return False
    outbox_wake.set()
    return True


def _prune_recent_ok_locked(today: str) -> None:
    prefix = f"{today}:"
    for key in [k for k in _recent_ok if not k.startswith(prefix)]:
        _recent_ok.pop(key, None)


def _effective_direction(direction, settings: dict, now_utc: datetime) -> str:
    if direction in ("in", "out"):
        return direction
    default_dir = settings.get("device_default_direction")
    if default_dir in ("in", "out"):
        return default_dir
    try:
        return evaluate_school_scan(settings, None, now_utc)["direction"]
    except ValueError:
        now_bkk = now_utc.astimezone(timezone(timedelta(hours=7)))
        cutoff = str(settings.get("face_scan_mode_cutoff") or "12:00")
        try:
            ch, cm = map(int, cutoff.split(":", 1))
            return "in" if (now_bkk.hour * 60 + now_bkk.minute) < (ch * 60 + cm) else "out"
        except ValueError:
            return "in" if now_bkk.hour < 12 else "out"


def _scanned_today(sid: str, direction, settings: dict) -> bool:
    """Whether this person already has a scan today for the effective direction."""
    now_utc = clock.now_tz(timezone.utc)
    today = now_utc.astimezone(timezone(timedelta(hours=7))).date().isoformat()
    d = _effective_direction(direction, settings, now_utc)
    with lock:
        _prune_recent_ok_locked(today)
        confirmed = state.get("scan_date") == today and (sid, d) in state.get("confirmed_scans", set())
        recent = f"{today}:{sid}:{d}" in _recent_ok
    return confirmed or recent


def submit_attendance_fast(payload: dict, settings: dict, delay: int, extra: dict | None = None) -> dict:
    """Answer the kiosk instantly; duplicates are caught locally within the cooldown."""
    sid = payload["student_id"]
    with lock:
        person = state["students"].get(sid) or {}
    name = person.get("full_name") or "ผู้ใช้งาน"
    if not person or person.get("is_active") is False:
        return {"result": "denied", "message": "ไม่พบผู้ใช้งานที่กำลังใช้งานในทะเบียน", "next_delay_seconds": 1}
    if person.get('person_type') == 'visitor':
        today = clock.now_tz(timezone(timedelta(hours=7))).date().isoformat()
        if person.get('valid_until') != today:
            return {'result':'denied','message':'ทะเบียนผู้มาติดต่อหมดอายุ','next_delay_seconds':2}
        if not queue_attendance(payload):
            return {"result": "denied", "message": "เก็บผลสแกนไม่สำเร็จ กรุณาสแกนใหม่", "next_delay_seconds": 2}
        return {**(extra or {}), 'result': 'ok', 'student_id': sid, 'name': name, 'student': person,
                'avatar_url': person.get('avatar_url'), 'upload_status': 'pending', 'scanned_at': payload['scanned_at'], 'message': f'ผู้มาติดต่อ {name} กรุณาแจ้งเจ้าหน้าที่',
                'speak': f'บันทึกผู้มาติดต่อแล้ว {name}', 'next_delay_seconds': 2}
    try:
        rule = evaluate_school_scan(settings, payload.get("direction") or settings.get("device_default_direction"), clock.now_tz(timezone.utc))
    except ValueError:
        return {"result": "denied", "message": "ค่าช่วงเวลาสแกนไม่ถูกต้อง กรุณาซิงก์การตั้งค่าใหม่", "next_delay_seconds": 1}
    if not rule["allowed"]:
        return {"result": "denied", "message": rule["reason"], "speak": rule["reason"], "next_delay_seconds": 1}
    payload["direction"] = rule["direction"]
    today = clock.now_tz(timezone(timedelta(hours=7))).date().isoformat()
    duplicate_key = f"{today}:{sid}:{rule['direction']}"
    now = time.time()
    with lock:
        _prune_recent_ok_locked(today)
        confirmed = state.get("scan_date") == today and (sid, rule["direction"]) in state.get("confirmed_scans", set())
        last = _recent_ok.get(duplicate_key)
    is_staff = person.get("person_type") == "staff"
    cooldown_s = float(settings.get("duplicate_cooldown_minutes") or 0) * 60
    if not is_staff and (confirmed or (last is not None and cooldown_s > 0 and now - last < cooldown_s)):
        return {**(extra or {}), "result": "duplicate", "student_id": sid, "name": name,
                "message": f"{name} บันทึกเวลาไปแล้ววันนี้",
                "speak": f'{settings.get("voice_duplicate_text") or "บันทึกไปแล้ว"} {name}',
                "next_delay_seconds": 1}
    if not queue_attendance(payload):
        return {"result": "denied", "message": "เก็บผลสแกนไม่สำเร็จ กรุณาสแกนใหม่", "next_delay_seconds": 2}
    with lock:
        _recent_ok[duplicate_key] = now
    out = payload.get("direction") == "out"
    welcome = settings.get("voice_welcome_text") or "ยินดีต้อนรับ"
    return door_react({**(extra or {}), "result": "ok", "student_id": sid, "name": name, "student": person, "avatar_url": person.get("avatar_url"), "direction": rule["direction"], "upload_status": "pending", "scanned_at": payload["scanned_at"],
                       "message": f"{name} บันทึกเวลาออกแล้ว" if out else f"{name} บันทึกเวลาเข้าเรียบร้อย",
                       "speak": f"เดินทางปลอดภัย {name}" if out else f"{welcome} {name}",
                       "next_delay_seconds": delay})




def outbox_flush() -> None:
    def send(payload):
        response = requests.post(f"{CLOUD_URL}/kiosk-api/attendance", headers=HEADERS,
                                 json=payload, timeout=20)
        response.raise_for_status()
        return response.json()
    scan_outbox.flush(send)
    if not STANDALONE and not SATELLITE:
        receipt_wake.set()


def outbox_loop() -> None:
    while True:
        outbox_wake.clear()
        try:
            outbox_flush()
        except Exception as exc:
            scan_outbox.last_error = str(exc)
        outbox_wake.wait(30)


def normalise(vec: np.ndarray) -> np.ndarray:
    norm = np.linalg.norm(vec)
    return vec / norm if norm else vec


# --- Facial geometry -------------------------------------------------------
# ArcFace gives 5 landmarks: left eye, right eye, nose, left mouth, right mouth.
# We turn them into scale-invariant ratios (every distance divided by the
# eye-to-eye distance), which describe the individual layout of the face:
# how far the nose sits from each eye, mouth width, nose-to-mouth distance and
# so on. This is used as a second opinion on top of the ArcFace embedding.
GEOMETRY_KEYS = [
    "nose_left_eye",
    "nose_right_eye",
    "nose_eye_mid",
    "mouth_width",
    "nose_mouth_mid",
    "eye_mid_mouth_mid",
    "left_eye_mouth_left",
    "right_eye_mouth_right",
    "face_width",
    "face_height",
    "eye_asymmetry",
]


def geometry_features(face) -> dict[str, float] | None:
    kps = getattr(face, "kps", None)
    if kps is None or len(kps) < 5:
        return None
    pts = np.array(kps, dtype=np.float32)
    left_eye, right_eye, nose, mouth_l, mouth_r = pts[0], pts[1], pts[2], pts[3], pts[4]
    eye_dist = float(np.linalg.norm(right_eye - left_eye))
    if eye_dist < 1e-3:
        return None

    eye_mid = (left_eye + right_eye) / 2.0
    mouth_mid = (mouth_l + mouth_r) / 2.0
    x1, y1, x2, y2 = [float(v) for v in face.bbox]

    d = lambda a, b: float(np.linalg.norm(a - b)) / eye_dist  # noqa: E731
    nose_l = d(nose, left_eye)
    nose_r = d(nose, right_eye)

    feats = {
        "nose_left_eye": nose_l,
        "nose_right_eye": nose_r,
        "nose_eye_mid": d(nose, eye_mid),
        "mouth_width": d(mouth_l, mouth_r),
        "nose_mouth_mid": d(nose, mouth_mid),
        "eye_mid_mouth_mid": d(eye_mid, mouth_mid),
        "left_eye_mouth_left": d(left_eye, mouth_l),
        "right_eye_mouth_right": d(right_eye, mouth_r),
        "face_width": (x2 - x1) / eye_dist,
        "face_height": (y2 - y1) / eye_dist,
        "eye_asymmetry": abs(nose_l - nose_r) / max(nose_l + nose_r, 1e-3),
    }
    return {k: round(float(v), 5) for k, v in feats.items()}


def geometry_similarity(a: dict | None, b: dict | None) -> float | None:
    """1.0 = identical proportions. Relative difference, averaged."""
    if not a or not b:
        return None
    diffs = []
    for key in GEOMETRY_KEYS:
        av, bv = a.get(key), b.get(key)
        if av is None or bv is None:
            continue
        denom = abs(av) + abs(bv)
        if denom < 1e-6:
            continue
        diffs.append(abs(av - bv) / denom)
    if not diffs:
        return None
    return float(max(0.0, 1.0 - 2.0 * (sum(diffs) / len(diffs))))


# Size of the on-screen oval guide, as a share of the camera picture.
# Faces outside this oval belong to people walking past, not to the person
# being scanned, so they are ignored.
GUIDE_RX = 0.38
GUIDE_RY = 0.44
# Anyone whose face reaches within this much of the oval counts as crowding it.
GUIDE_MARGIN = 1.25


def inside_guide_margin(dets, i: int, cx: float, cy: float, rx: float, ry: float) -> bool:
    fx = (float(dets[i, 0]) + float(dets[i, 2])) / 2.0
    fy = (float(dets[i, 1]) + float(dets[i, 3])) / 2.0
    return ((fx - cx) / (rx * GUIDE_MARGIN)) ** 2 + ((fy - cy) / (ry * GUIDE_MARGIN)) ** 2 <= 1.0



def embed_image(bgr: np.ndarray):
    faces = face_app.get(bgr)
    if not faces:
        return None
    # Largest face wins (the person standing at the kiosk).
    face = max(faces, key=lambda f: (f.bbox[2] - f.bbox[0]) * (f.bbox[3] - f.bbox[1]))
    return face


def laplacian_sharpness(bgr: np.ndarray) -> float:
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    return float(cv2.Laplacian(gray, cv2.CV_64F).var())


def looks_like_a_real_person(bgr: np.ndarray, face) -> bool:
    """Cheap anti-spoof: printed photos / phone screens are flat and blurry."""
    x1, y1, x2, y2 = [int(v) for v in face.bbox]
    crop = bgr[max(y1, 0):y2, max(x1, 0):x2]
    if crop.size == 0:
        return False
    sharpness = laplacian_sharpness(crop)
    colour_spread = float(np.std(crop.reshape(-1, 3), axis=0).mean())
    return sharpness > 45 and colour_spread > 18


def crop_face_jpeg(bgr: np.ndarray, face, margin: float = 0.35) -> str | None:
    """JPEG (base64) of the scanned face, kept as evidence in the cloud."""
    x1, y1, x2, y2 = [int(v) for v in face.bbox]
    w, h = x2 - x1, y2 - y1
    mx, my = int(w * margin), int(h * margin)
    crop = bgr[max(y1 - my, 0): y2 + my, max(x1 - mx, 0): x2 + mx]
    if crop.size == 0:
        return None
    if crop.shape[0] > 480:
        scale = 480 / crop.shape[0]
        crop = cv2.resize(crop, (int(crop.shape[1] * scale), 480))
    ok, buf = cv2.imencode(".jpg", crop, [int(cv2.IMWRITE_JPEG_QUALITY), 80])
    return base64.b64encode(buf).decode() if ok else None


_disk_guard_lock = threading.Lock()
_disk_guard_stats: dict[str, Any] = {}


def _disk_extra_dirs() -> list[str]:
    dirs = [os.path.dirname(os.path.abspath(__file__))]
    if FROZEN:
        dirs.append(os.path.dirname(sys.executable))
    local_app = os.environ.get("LOCALAPPDATA")
    if local_app:
        dirs.append(os.path.join(local_app, "FaceGate"))
    dirs.append(os.path.join(os.path.expanduser("~"), ".facegate"))
    return dirs


def run_disk_maintenance(active_face_ids: set[str] | None = None) -> dict[str, Any]:
    try:
        summary = disk_guard.run_disk_cleanup(
            CACHE_DIR,
            active_face_ids=active_face_ids if active_face_ids else None,
            extra_dirs=_disk_extra_dirs(),
        )
    except Exception as exc:  # noqa: BLE001
        free_mb = disk_guard.disk_free_mb(CACHE_DIR)
        summary = {
            "freed_bytes": 0,
            "removed_files": 0,
            "rotated_logs": 0,
            "disk_free_mb": free_mb,
            "level": disk_guard.disk_level(free_mb),
            "error": str(exc)[:120],
        }
    with _disk_guard_lock:
        _disk_guard_stats.clear()
        _disk_guard_stats.update(summary)
    if summary.get("removed_files") or summary.get("rotated_logs"):
        print(
            f"[disk] freed {summary['freed_bytes'] // 1024} KB "
            f"(files={summary['removed_files']}, logs={summary['rotated_logs']}, "
            f"free={summary.get('disk_free_mb')} MB, level={summary.get('level')})"
        )
    return summary


def get_disk_guard_stats() -> dict[str, Any]:
    with _disk_guard_lock:
        if _disk_guard_stats:
            return dict(_disk_guard_stats)
    free_mb = disk_guard.disk_free_mb(CACHE_DIR)
    return {
        "freed_bytes": 0,
        "removed_files": 0,
        "rotated_logs": 0,
        "disk_free_mb": free_mb,
        "level": disk_guard.disk_level(free_mb),
    }


def disk_guard_loop() -> None:
    while True:
        summary = run_disk_maintenance()
        free_mb = summary.get("disk_free_mb")
        interval = 300 if (free_mb is not None and free_mb < disk_guard.WARN_FREE_MB) else 1800
        time.sleep(interval)


def device_health() -> dict:
    """Free disk space, camera and door status, reported on every sync so the
    school sees a problem on the health page before it stops the kiosk."""
    info: dict[str, Any] = {}
    dg = get_disk_guard_stats()
    free_mb = disk_guard.disk_free_mb(CACHE_DIR)
    if free_mb is not None:
        dg["disk_free_mb"] = free_mb
        dg["level"] = disk_guard.disk_level(free_mb)
        info["disk_free_mb"] = free_mb
    info["disk_guard"] = dg
    cam = state.get("camera_ok")
    if isinstance(cam, bool):
        info["camera_ok"] = cam
    try:
        door_state = door.status()
        info["door_ok"] = bool(door_state.get("connected")) if door_state.get("enabled") else True
    except Exception:
        info["door_ok"] = False
    notes = []
    if info.get("disk_free_mb") is not None and info["disk_free_mb"] < disk_guard.CRITICAL_FREE_MB:
        notes.append(f"พื้นที่ดิสก์วิกฤต ({info['disk_free_mb']} MB) ระบบล้างไฟล์ชั่วคราวแล้วแต่ยังไม่พอ")
    elif info.get("disk_free_mb") is not None and info["disk_free_mb"] < disk_guard.LOW_FREE_MB:
        notes.append(f"พื้นที่ดิสก์เหลือน้อย ({info['disk_free_mb']} MB) หลังล้างแคชอัตโนมัติ")
    if info.get("camera_ok") is False:
        notes.append("กล้องไม่ตอบสนอง")
    if info.get("door_ok") is False:
        notes.append("ไม่พบ micro:bit ประตู")
    power_err = power.status().get("last_error")
    if power_err:
        notes.append(f"พลังงาน: {power_err}")
    info["voice_progress"] = voice_preparation.status()
    info["health_note"] = " • ".join(notes)
    last = state.get("last_sync")
    info["face_sync"] = {
        "faces_loaded": int(state["matrix"].shape[0]),
        "people_loaded": len({f.get("student_id") for f in state["faces"].values()}),
        "last_sync_at": datetime.fromtimestamp(last, timezone.utc).isoformat() if last else None,
        "last_error": state.get("last_sync_error"),
    }
    return info


def sync_once() -> None:
    with lock:
        known = {fid: f.get("version") or "" for fid, f in state["faces"].items()}

    res = requests.post(
        f"{CLOUD_URL}/kiosk-api/sync",
        headers=HEADERS,
        json={
            "known": known,
            "agent_version": AGENT_VERSION,
            "platform": f"{platform.system()} {platform.release()}".strip(),
            **device_health(),
        },
        timeout=30,
    )
    res.raise_for_status()
    data = res.json()

    incremental = bool(data.get("incremental"))
    changed = data.get("embeddings", []) or []
    removed = data.get("removed", []) or []

    with lock:
        faces = dict(state["faces"]) if incremental else {}
        for item in changed:
            if not item.get("embedding"):
                continue
            faces[item["id"]] = {
                "student_id": item["student_id"],
                "embedding": item["embedding"],
                "geometry": item.get("geometry") or None,
                "version": item.get("version") or "",
            }
        for face_id in removed:
            faces.pop(face_id, None)
        state["faces"] = faces
        state["students"] = {s["id"]: {**s, "valid_until": datetime.now(timezone.utc).astimezone(timezone(timedelta(hours=7))).date().isoformat() if s.get("person_type")=="visitor" else None} for s in data.get("students", [])}
        cloud_cfg = data.get("settings") or {}
        state["cloud_settings"] = dict(cloud_cfg)
        state["settings"] = native_settings.merge(cloud_cfg)
        default_direction = (data.get("device") or {}).get("default_direction")
        state["settings"]["device_default_direction"] = default_direction if default_direction in ("in", "out") else None
        state["last_sync"] = time.time()
        state["scan_date"] = data.get("scan_date")
        state["confirmed_scans"] = confirmed_scan_keys(data, clock.now_tz(timezone(timedelta(hours=7))).date().isoformat())
        door_cfg = door_config_from_settings(state["settings"])
        rebuild_matrix_locked()
        valid_ids = set(faces.keys())

    save_cache()
    with lock:
        memory_snapshot = {k: list(v) for k, v in local_memory.items()}
    write_json_atomic(os.path.join(os.path.dirname(FACES_FILE), 'face-memory.json'), memory_snapshot)
    # Store every changed enrollment crop outside the live scan path.
    for item in changed:
        image = item.get('reference_image')
        if not image:
            continue
        try:
            if image.startswith('data:image/'):
                cache_image(item['id'], base64.b64decode(image.split(',', 1)[1], validate=True))
            else:
                response = requests.get(image, timeout=10)
                response.raise_for_status()
                cache_image(item['id'], response.content)
        except Exception as exc:
            print(f"[agent] reference photo unavailable: {item['id']}: {type(exc).__name__}")
    if valid_ids:
        prune_images(valid_ids)
    run_disk_maintenance(active_face_ids=valid_ids if valid_ids else None)
    try:
        door.configure(door_cfg)
    except Exception as exc:  # noqa: BLE001
        print(f"[door] config push failed: {exc}")
    if changed or removed:
        print(f"[agent] sync: +{len(changed)} / -{len(removed)} faces (total {len(valid_ids)})")

    pending = data.get("pending", [])
    if pending:
        process_pending(pending)


def process_pending(pending: list[dict]) -> None:
    """Compute embeddings for newly registered photos and send them back.

    Photos are kept on disk so the embeddings can be recomputed later without
    downloading them again.
    """
    results = []
    for item in pending:
        try:
            img_bytes = cached_image(item["id"])
            if img_bytes is None:
                if str(item['url']).startswith('data:image/'):
                    img_bytes = base64.b64decode(str(item['url']).split(',', 1)[1], validate=True)
                else:
                    response = requests.get(item['url'], timeout=30)
                    response.raise_for_status()
                    img_bytes = response.content
                cache_image(item["id"], img_bytes)
            if str(item['url']).startswith('data:image/'):
                img_bytes = base64.b64decode(str(item['url']).split(',', 1)[1], validate=True)
                cache_image(item['id'], img_bytes)
            arr = cv2.imdecode(np.frombuffer(img_bytes, np.uint8), cv2.IMREAD_COLOR)
            face = embed_image(arr) if arr is not None else None
            if face is None:
                results.append({"face_id": item["id"], "error": "ไม่พบใบหน้าในรูปนี้"})
                continue
            results.append(
                {
                    "face_id": item["id"],
                    "embedding": normalise(face.normed_embedding).tolist(),
                    "geometry": geometry_features(face),
                    "quality": float(getattr(face, "det_score", 0.0)),
                }
            )
        except Exception as exc:  # noqa: BLE001
            results.append({"face_id": item["id"], "error": str(exc)[:200]})

    response = requests.post(
        f"{CLOUD_URL}/kiosk-api/embeddings",
        headers=HEADERS,
        json={"results": results},
        timeout=60,
    )

    response.raise_for_status()
    if response.json().get('saved', 0) != sum(1 for item in results if item.get('embedding')):
        raise RuntimeError('Cloud did not confirm all prepared faces')

    # Make the new faces usable straight away instead of waiting for the next
    # sync round trip: a visitor who just registered can scan immediately.
    owners = {item["id"]: item.get("student_id") for item in pending}
    applied = 0
    with lock:
        for res in results:
            if res.get("error") or not res.get("embedding"):
                continue
            student_id = owners.get(res["face_id"])
            if not student_id:
                continue
            state["faces"][res["face_id"]] = {
                "student_id": student_id,
                "embedding": res["embedding"],
                "geometry": res.get("geometry"),
                "version": datetime.now(timezone.utc).isoformat(),
            }
            applied += 1
        if applied:
            rebuild_matrix_locked()
    if applied:
        save_cache()
    print(f"[agent] processed {len(results)} registration photos (+{applied} ready now)")



# --- Remote control, stranger alerts, visitors and self-update ----------------

_fails_lock = threading.Lock()
_fails = {"count": 0, "last": 0.0, "reported": False, "escalated": False, "epoch": 0}


def reset_failed_scans() -> None:
    with _fails_lock:
        _fails["count"] = 0
        _fails["last"] = 0.0
        _fails["reported"] = False
        _fails["escalated"] = False
        _fails["epoch"] += 1


def note_failed_scan(snapshot: str | None) -> dict:
    """Capture once, report once, then escalate once on the fifth attempt."""
    now = time.time()
    with lock:
        threshold = max(5, int(state["settings"].get("failed_alert_threshold") or 5))
    with _fails_lock:
        if now - _fails["last"] > 120:
            _fails["count"] = 0
            _fails["reported"] = False
            _fails["escalated"] = False
            _fails["epoch"] += 1
        _fails["last"] = now
        _fails["count"] += 1
        attempts = _fails["count"]
        cycle_epoch = _fails["epoch"]
        first_report = not _fails["reported"]
        escalation = attempts >= threshold and not _fails["escalated"]
        already_escalated = _fails["escalated"]
    if not first_report and not escalation:
        return {"attempts": attempts, "escalated": already_escalated}
    message = (
        "บุคคลไม่ทราบชื่อกำลังพยายามบุกรุกโรงเรียน กรุณาดำเนินมาตรการรักษาความปลอดภัย"
        if escalation
        else "พบบุคคลที่ไม่ใช่บุคลากรหรือนักเรียนของโรงเรียน กรุณาตรวจสอบ"
    )
    try:
        response = requests.post(
            f"{CLOUD_URL}/kiosk-api/alert",
            headers=HEADERS,
            json={
                "attempts": attempts,
                "snapshot": snapshot if first_report else None,
                "kind": "intrusion_attempt" if escalation else "unknown_person",
                "message": message,
                "detail": message,
            },
            timeout=10,
        )
        response.raise_for_status()
        with _fails_lock:
            if _fails["epoch"] == cycle_epoch:
                if first_report:
                    _fails["reported"] = True
                if escalation:
                    _fails["escalated"] = True
    except Exception as exc:  # noqa: BLE001
        print(f"[agent] alert failed: {exc}")
    return {"attempts": attempts, "escalated": escalation or already_escalated}


def log_visitor(snapshot: str | None, direction: str | None) -> dict | None:
    """Event mode: record guests instead of turning them away silently."""
    try:
        res = requests.post(
            f"{CLOUD_URL}/kiosk-api/visitor",
            headers=HEADERS,
            json={"snapshot": snapshot, "direction": direction or "in"},
            timeout=15,
        )
        data = res.json()
        res.raise_for_status()
        return data if data.get("visitor") else None
    except Exception as exc:  # noqa: BLE001
        print(f"[agent] visitor log failed: {exc}")
        return None


def report_command(data: dict, ok: bool, scheduled: bool = False) -> None:
    command_id = data.get('command_id')
    if not command_id:
        return
    response = requests.post(f'{CLOUD_URL}/kiosk-api/command-result', headers=HEADERS,
        json={'id': command_id, 'status': 'scheduled' if ok and scheduled else 'completed' if ok else 'failed',
              'detail': str(power.status().get('last_error') or '') if not ok else ''}, timeout=10)
    response.raise_for_status()


def command_once() -> None:
    res = requests.post(
        f"{CLOUD_URL}/kiosk-api/door-command", headers=HEADERS, json={}, timeout=15
    )
    res.raise_for_status()
    data = res.json()

    free_open = bool(data.get("free_open"))
    state["free_open"] = free_open
    if free_open and data.get("door_enabled", True):
        # Keep the barrier up during assembly time; refreshed every loop.
        door.open_door(90)

    command = data.get("command")
    if command == "open":
        door.open_door(float(data.get("seconds") or 5))
        print("[agent] remote open")
    elif command == "free":
        state["free_open"] = True
        door.open_door(float(data.get("seconds") or 300))
        print("[agent] remote free-open")
    elif command == "lock":
        state["free_open"] = False
        door.deny()
        print("[agent] remote lock")
    if command:
        report_command(data, bool(door.status().get("connected")))


def power_once() -> None:
    """Ask the cloud for remote power buttons and enforce the daily schedule."""
    res = requests.post(
        f"{CLOUD_URL}/kiosk-api/power-command",
        headers=HEADERS,
        json={},
        timeout=20,
    )
    res.raise_for_status()
    data = res.json() or {}
    with lock:
        state["power"] = data
        last_activity = float(state.get("last_activity") or time.time())

    command = data.get("command")
    if command == "wake":
        # Any online FaceGate machine on the same LAN can wake a sleeping kiosk.
        print("[power] remote command: wake")
        ok = power.wake_lan(
            str(data.get("wake_mac") or ""),
            str(data.get("wake_broadcast") or "255.255.255.255"),
            int(data.get("wake_port") or 9),
        )
        report_command(data, ok)
    elif command == 'live_view':
        _live["fast_until"] = time.time() + 300
        report_command(data, True)
    elif command == 'prepare_voice':
        import local_voice
        with lock:
            people, settings = list(state['students'].values()), dict(state['settings'])
        ok = voice_preparation.start(people, settings, local_voice.synthesize)
        report_command(data, ok, scheduled=True)
    elif command == 'test_voice':
        import local_voice
        clip = local_voice.synthesize('ทดสอบเสียง สแกนสำเร็จ ยินดีต้อนรับ')
        if clip:
            state['voice_test_at'] = time.time()
        report_command(data, bool(clip))
    elif command:
        print(f"[power] remote command: {command}")
        ok = power.apply(str(command), 60)
        report_command(data, ok, scheduled=command in ('shutdown', 'sleep'))

    with lock:
        saved_settings = dict(state.get('settings') or {})
    enforce_power_plan(offline_power_plan(saved_settings, clock.now_tz(timezone(timedelta(hours=7)))))
    power.tick()


def enforce_power_plan(data):
    with lock:
        last_activity = float(state.get('last_activity') or time.time())
        settings = dict(state.get('settings') or {})
    if data.get("power_saving_enabled"):
        idle_minutes = float(data.get("screen_idle_minutes") or 0)
        idle = idle_minutes > 0 and (time.time() - last_activity) > idle_minutes * 60
        should_be_off = (bool(data.get("screen_off_window")) or idle) and not power.presence_active()
        status = power.status()
        currently_off = bool(status.get("screen_off"))
        if should_be_off and not currently_off:
            power.screen_off(manual=False)
        elif not should_be_off and currently_off and not status.get("manual_screen_off"):
            power.screen_on()

        if data.get("power_off_due") and not power.pending() and daily_shutdown.reserve(clock.now_tz(timezone(timedelta(hours=7))), settings):
            action = str(data.get("power_off_action") or "shutdown")
            print(f"[power] scheduled {action} in 60s")
            power.schedule(action, 60)

POWER_POLL_SECONDS = max(10, int(os.environ.get("FACEGATE_POWER_POLL_SECONDS", "30")))


def power_loop() -> None:
    last_cloud_poll = 0.0
    while True:
        now = time.monotonic()
        if now - last_cloud_poll >= POWER_POLL_SECONDS:
            last_cloud_poll = now
            try:
                power_once()
            except Exception as exc:  # noqa: BLE001
                print(f"[agent] power poll failed: {exc}")
                with lock:
                    settings = dict(state.get('settings') or {})
                enforce_power_plan(offline_power_plan(settings, clock.now_tz(timezone(timedelta(hours=7)))))
        else:
            # Keep local daily shutdown/screen schedule accurate without polling Cloud every 5s.
            with lock:
                settings = dict(state.get('settings') or {})
            enforce_power_plan(offline_power_plan(settings, clock.now_tz(timezone(timedelta(hours=7)))))
        try:
            power.tick()
        except Exception:  # noqa: BLE001
            pass
        time.sleep(5)


class PowerRequest(BaseModel):
    command: str
    seconds: int | None = None


@app.get("/power/status")
def power_status():
    with lock:
        cloud = dict(state.get("power") or {})
    return {"ok": True, "cloud": cloud, **power.status()}


@app.post("/power/command")
def power_command(req: PowerRequest):
    """Run a power action locally (used by the kiosk screen and the test page)."""
    if req.command in ("screen_on", "cancel"):
        with lock:
            state["last_activity"] = time.time()
    if req.command not in ("screen_on", "cancel"):
        return {"ok": False, "error": "use authenticated school administration"}
    ok = power.apply(req.command, int(req.seconds or 60))
    return {"ok": ok, **power.status()}


def command_loop() -> None:
    while True:
        try:
            command_once()
        except Exception as exc:  # noqa: BLE001
            print(f"[agent] door command poll failed: {exc}")
        with lock:
            free_open = bool(state.get("free_open"))
            door_enabled = bool((state.get("settings") or {}).get("door_enabled"))
        time.sleep(15 if free_open else 30 if door_enabled else 60)


# โปรแกรมรุ ่ นใหม ่ถู กแพ็กลงพ ื้ นท ี่เก ็บของโรงเร ียนทุกคร ั้ งท ี่เข ียนโปรแกรมเล ียน (GitHub Actions
# ห ัวข ้อ "Build FaceGate Agent") — หน ้าต ่ ากันน ี้เพ ื่ อให ้เคร ื่ องต ู้สแกนอัปเดตรุ ่ นใหม ่เอง
def _storage_object_base() -> str:
    origin = CLOUD_URL.split("/functions/")[0] if "/functions/" in CLOUD_URL else CLOUD_URL
    return origin.rstrip("/") + "/storage/v1/object"


# Updates are owned by auto_update.py / the Windows scheduled task.
# Never overwrite imported program modules while the scanner is running.


def second_camera_loop() -> None:
    """Optional exit camera: scans on its own and records the set direction."""
    cap = None
    index = -1
    cam_motion: dict[str, Any] = {"prev": None, "visual": None}
    cam_scene_gate = power_profile.SceneGate(force_check_s=TUNING["force_check_s"])
    while True:
        with lock:
            wanted = int(state["settings"].get("second_camera_index", -1) or -1)
            direction = str(state["settings"].get("second_camera_direction") or "out")
        if wanted < 0:
            if cap is not None:
                cap.release()
                cap, index = None, -1
            time.sleep(5)
            continue
        if cap is None or index != wanted:
            if cap is not None:
                cap.release()
            cap = cv2.VideoCapture(wanted)
            index = wanted
            print(f"[agent] second camera #{wanted} -> {direction}")
        ok, frame = cap.read()
        if not ok or frame is None:
            time.sleep(2)
            continue
        try:
            ok_jpg, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 80])
            if ok_jpg:
                result = run_scan(
                    base64.b64encode(buf).decode(),
                    None if direction == "auto" else direction,
                    motion=cam_motion,
                    scene_gate=cam_scene_gate,
                )
                if result.get("result") == "ok":
                    time.sleep(float(result.get("next_delay_seconds") or 5))
        except Exception as exc:  # noqa: BLE001
            print(f"[agent] second camera scan failed: {exc}")
        time.sleep(0.8)


receipt_wake = threading.Event()
receipt_lock = threading.Lock()
receipt_cache: dict[str, Any] = {}
receipt_refresh_lock = threading.Lock()


def reconcile_receipts() -> None:
    if not receipt_refresh_lock.acquire(blocking=False):
        receipt_wake.set()
        return
    try:
        response = requests.get(f"{CLOUD_URL}/kiosk-api/receipt-state", headers=HEADERS, timeout=15)
        response.raise_for_status()
        data = response.json()
        if not isinstance(data.get("items"), list) or not isinstance(data.get("scans"), list):
            raise ValueError("receipt source unavailable")
        today = clock.now_tz(timezone(timedelta(hours=7))).date().isoformat()
        with lock:
            state["scan_date"] = data.get("scan_date")
            state["confirmed_scans"] = confirmed_scan_keys(data, today)
        with receipt_lock:
            receipt_cache.update(recent=data, updated_at=time.time())
    finally:
        receipt_refresh_lock.release()


def receipt_fallback_loop() -> None:
    while True:
        receipt_wake.wait(60)
        receipt_wake.clear()
        try:
            reconcile_receipts()
        except Exception:
            with receipt_lock:
                receipt_cache["error"] = "อ่านผลสแกนล่าสุดไม่สำเร็จ กำลังลองใหม่"


def receipt_loop() -> None:
    while True:
        try:
            with requests.get(f"{CLOUD_URL}/kiosk-api/receipt-stream", headers=HEADERS,
                              stream=True, timeout=(10, 35)) as response:
                response.raise_for_status()
                with receipt_lock:
                    receipt_cache["error"] = None
                consume_receipts(response, reconcile_receipts)
        except Exception:
            with receipt_lock:
                receipt_cache["error"] = "การเชื่อมต่อผลสแกนสดขัดข้อง กำลังเชื่อมต่อใหม่"
            try:
                reconcile_receipts()
            except Exception:
                pass
            receipt_wake.wait(10)
            receipt_wake.clear()


def sync_loop() -> None:
    while True:
        try:
            sync_once()
            state["last_sync_error"] = None
        except Exception as exc:  # noqa: BLE001
            state["last_sync_error"] = f"{type(exc).__name__}: {exc}"[:200]
            print(f"[agent] sync failed: {exc}")
        time.sleep(SYNC_SECONDS)


class ScanRequest(BaseModel):
    image: str


_live = {"at": 0.0, "fast_until": 0.0, "busy": False}


def push_live_frame(image: str) -> None:
    """Send a small preview picture only while an admin has the Live view open."""
    if SATELLITE or STANDALONE:
        return
    with lock:
        if not state["settings"].get("live_view_enabled", True):
            return
    status = ""
    now = time.time()
    # Stay silent when nobody is watching to stay within Supabase Free Tier limits.
    if now >= float(_live.get("fast_until") or 0):
        return
    if now - _live["at"] < 1.5 or _live.get("busy"):
        return
    _live["at"] = now
    _live["busy"] = True

    def send() -> None:
        try:
            small = image
            arr = cv2.imdecode(np.frombuffer(base64.b64decode(
                image.split(",")[-1]), np.uint8), cv2.IMREAD_COLOR)
            if arr is not None:
                height = max(1, int(320 * arr.shape[0] / arr.shape[1]))
                ok, buf = cv2.imencode(".jpg", cv2.resize(arr, (320, height)),
                                       [int(cv2.IMWRITE_JPEG_QUALITY), 55])
                if ok:
                    small = "data:image/jpeg;base64," + base64.b64encode(buf).decode()
            if not small.startswith("data:"):
                small = "data:image/jpeg;base64," + small
            requests.post(f"{CLOUD_URL}/kiosk-api/live", headers=HEADERS,
                          json={"image": small, "status": status}, timeout=10)
        except Exception as exc:  # noqa: BLE001
            print(f"[agent] live frame failed: {exc}")
        finally:
            _live["busy"] = False

    threading.Thread(target=send, daemon=True).start()


def detection_payload(dets: np.ndarray, kpss: np.ndarray, index: int, width: float, height: float):
    """Small visual payload for the kiosk overlay; recognition stays local."""
    x1, y1, x2, y2 = [float(value) for value in dets[index, :4]]
    return {
        "box": {"x": x1, "y": y1, "width": x2 - x1, "height": y2 - y1},
        "landmarks": [{"x": float(point[0]), "y": float(point[1])} for point in kpss[index]],
        "frame": {"width": width, "height": height},
        "score": round(float(dets[index, 4]), 4),
    }


def door_react(body: dict) -> dict:
    """Drive the micro:bit door lock from the decision made in the cloud."""
    with lock:
        settings = dict(state["settings"])
    if not settings.get("door_enabled", True):
        return body
    if state.get("free_open"):
        body["door"] = "free"
        return body
    seconds = float(settings.get("door_open_seconds") or 0) or None
    result = body.get("result")
    try:
        if result == "ok":
            body["door"] = "opened" if door.open_door(seconds) else "offline"
        elif result in ("denied", "duplicate", "out_of_window", "multiple_faces"):
            if settings.get("door_deny_alarm", True):
                door.deny()
            body["door"] = "locked"
    except Exception as exc:  # noqa: BLE001
        print(f"[door] control failed: {exc}")
    return body


def door_config_from_settings(settings: dict) -> dict:
    """Turn the cloud door settings into the micro:bit servo config."""
    return {
        "down": settings.get("door_angle_down", 10),
        "up": settings.get("door_angle_up", 100),
        "step": settings.get("door_move_step", 3),
        "delay": settings.get("door_move_delay_ms", 12),
        "hold": 1 if settings.get("door_hold_power", True) else 0,
        "buzzer": 1 if settings.get("door_buzzer_enabled", False) else 0,
        "relay": 1 if settings.get("door_use_relay", False) else 0,
        "manual": settings.get("door_open_seconds", 5),
        "invert": 1 if settings.get("door_invert_servo", False) else 0,
    }


class DoorRequest(BaseModel):
    seconds: float | None = None


@app.get("/door/status")
def door_status():
    return door.status()


@app.post("/door/test")
def door_test(req: DoorRequest, request: Request):
    denied = _require_lan_auth(request)
    if denied is not None:
        return denied
    ok = door.open_door(req.seconds)
    return {"ok": ok, **door.status()}


@app.post("/door/close")
def door_close(request: Request):
    denied = _require_lan_auth(request)
    if denied is not None:
        return denied
    ok = door.close_door()
    return {"ok": ok, **door.status()}


@app.post("/door/config")
def door_config(request: Request):
    """Re-send the servo settings from the cloud to the micro:bit."""
    denied = _require_lan_auth(request)
    if denied is not None:
        return denied
    with lock:
        settings = dict(state["settings"])
    ok = door.configure(door_config_from_settings(settings))
    return {"ok": ok, **door.status()}


@app.get("/health")
def health():
    with lock:
        known_faces = int(state["matrix"].shape[0])
        students = len(state["students"])
        last_sync = state["last_sync"]
    try:
        cached_images = len(os.listdir(IMAGE_DIR))
    except Exception:  # noqa: BLE001
        cached_images = 0
    stale = last_sync is None or (time.time() - float(last_sync)) > SYNC_SECONDS * 3
    return {
        "ok": True,
        # --- web-compat fields (หน้าเว็บ /face-kiosk ใช้ตรวจว่ามี agent) ---
        "engine": "scrfd_500m+w600k_mbf",
        "version": AGENT_VERSION,
        "geometry": True,
        "dim": 512,
        "detSize": 320,
        "known_faces": known_faces,
        "students": students,
        "last_sync": last_sync,
        "stale": stale,
        "cached_images": cached_images,
        "pending_uploads": outbox_count(),
        "upload_error": scan_outbox.last_error,
        "last_uploaded_at": scan_outbox.last_uploaded_at,
        "cache_dir": CACHE_DIR,
        "engine_ready": _engine is not None,
        "presence_active": power.presence_active(),
        "door": door.status(),
        "power": power.status(),
        "perf": PERF.status(),
        "disk_guard": get_disk_guard_stats(),
    }





_motion_lock = threading.Lock()
_motion: dict[str, Any] = {"prev": None, "visual": None}
_scene_gate = power_profile.SceneGate(force_check_s=TUNING["force_check_s"])

_clahe = cv2.createCLAHE(clipLimit=2.5, tileGridSize=(8, 8))


def scene_is_static(bgr: np.ndarray, motion: dict[str, Any] | None = None, scene_gate=None) -> bool:
    """True when the frame looks the same as the previous one (nobody there).

    Detection + recognition are by far the heaviest part on a low-power CPU, so
    an unchanged frame is skipped before any model runs. The cut-off comes from
    the camera's own noise floor instead of one fixed number: the cheap USB
    cameras schools use flicker with auto-exposure, and a fixed cut-off makes
    the scanner read every one of those frames as somebody arriving. A full
    detection is still forced about once a second, so a person standing
    perfectly still is never missed.
    """
    target_motion = _motion if motion is None else motion
    target_gate = _scene_gate if scene_gate is None else scene_gate
    small = cv2.resize(cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY), (64, 48))
    with _motion_lock:
        prev = target_motion.get("prev")
        target_motion["prev"] = small
        if prev is None:
            return False
        diff = float(np.mean(cv2.absdiff(prev, small)))
        static = target_gate.is_static(diff)
    if static:
        PERF.note_skipped()
    return static


def normalize_lighting(bgr: np.ndarray) -> np.ndarray:
    """Even out day/night, backlit and shadowed frames before detection.

    Auto gamma pulls very dark or very bright frames back to a mid exposure and
    CLAHE lifts local contrast (faces against a bright window, half-shadowed
    faces, warm evening light), which is what the detector actually needs.
    """
    lab = cv2.cvtColor(bgr, cv2.COLOR_BGR2LAB)
    light, a_ch, b_ch = cv2.split(lab)
    mean = float(np.mean(light))
    if mean < 5.0:
        mean = 5.0
    # target a mid-grey exposure of ~128
    gamma = float(np.clip(np.log(128.0 / 255.0) / np.log(mean / 255.0), 0.45, 2.2))
    if abs(gamma - 1.0) > 0.08:
        table = np.array(
            [((i / 255.0) ** (1.0 / gamma)) * 255 for i in range(256)], dtype=np.uint8
        )
        light = cv2.LUT(light, table)
    light = _clahe.apply(light)
    return cv2.cvtColor(cv2.merge((light, a_ch, b_ch)), cv2.COLOR_LAB2BGR)


_big_pass_lock = threading.Lock()
_big_pass_at = 0.0


def lighting_off(bgr: np.ndarray) -> bool:
    """True when the frame is too dark, too bright or too flat to trust as is."""
    lab = cv2.cvtColor(cv2.resize(bgr, (80, 60)), cv2.COLOR_BGR2LAB)
    light = lab[..., 0].astype(np.float32)
    mean = float(light.mean())
    spread = float(light.std())
    return mean < 70.0 or mean > 190.0 or spread < 28.0


def detect_adaptive(bgr: np.ndarray, det_min: float) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Detect faces, retrying with light correction and a larger input.

    Pass 1 is the cheap everyday path. The heavier passes run only when there is
    a reason to expect a face — the frame is badly lit, or the cheap pass found
    a weak hit — so an empty lobby costs one detection instead of three, and
    the student standing at the camera is not queued behind work wasted on
    nobody. The cost of every frame is measured so the real speed on the
    school's own PC can be read from /health.
    """
    global _big_pass_at
    t0 = time.perf_counter()
    dets, kpss = face_app.detect(bgr)
    top = max((float(dets[i, 4]) for i in range(dets.shape[0])), default=0.0)
    if top >= det_min:
        PERF.note((time.perf_counter() - t0) * 1000.0)
        return dets, kpss, bgr

    now = time.time()
    with _big_pass_lock:
        last_big = _big_pass_at
    light, big = power_profile.pass_plan(POWER_MODE, top, lighting_off(bgr), now, last_big)
    fixed = normalize_lighting(bgr)
    dets2, kpss2 = dets, kpss
    if light:
        dets2, kpss2 = face_app.detect(fixed)
        top = max(top, max((float(dets2[i, 4]) for i in range(dets2.shape[0])), default=0.0))
        if any(float(dets2[i, 4]) >= det_min for i in range(dets2.shape[0])):
            PERF.note((time.perf_counter() - t0) * 1000.0)
            return dets2, kpss2, fixed

    # Last resort: bigger detector input finds smaller / farther faces.
    if big:
        with _big_pass_lock:
            _big_pass_at = now
        dets3, kpss3 = face_app.detect(fixed, det_size=(512, 512))
        if dets3.shape[0]:
            PERF.note((time.perf_counter() - t0) * 1000.0)
            return dets3, kpss3, fixed

    PERF.note((time.perf_counter() - t0) * 1000.0)
    return dets2 if dets2.shape[0] else dets, kpss2 if dets2.shape[0] else kpss, fixed


def web_faces_payload(bgr: np.ndarray, want_crop: bool = False) -> list[dict]:
    """ผลลัพธ์รูปแบบเดียวกับ FaceGate Agent รุ่นเดิม (หน้าเว็บ /face-kiosk ใช้)."""
    out: list[dict] = []
    for f in face_app.get(bgr):
        x1, y1, x2, y2 = [float(v) for v in f.bbox]
        crop = bgr[max(int(y1), 0):max(int(y2), 0), max(int(x1), 0):max(int(x2), 0)]
        sharp = laplacian_sharpness(crop) if crop.size else 0.0
        spread = float(np.std(crop.reshape(-1, 3), axis=0).mean()) if crop.size else 0.0
        item = {
            "box": {"x": max(0.0, x1), "y": max(0.0, y1), "width": x2 - x1, "height": y2 - y1},
            "keypoints": [[float(p[0]), float(p[1])] for p in f.kps],
            "score": float(f.det_score),
            "descriptor": [float(v) for v in f.normed_embedding],
            "geometry": geometry_features(f),
            "live": bool(sharp > 45 and spread > 18),
            "sharpness": round(sharp, 2),
            "colorSpread": round(spread, 2),
        }
        if want_crop:
            item["crop"] = crop_face_jpeg(bgr, f)
        out.append(item)
    out.sort(key=lambda i: i["box"]["width"] * i["box"]["height"], reverse=True)
    return out


# Cloud mode (normal school install): the program opens its own scan screen,
# so nobody has to sign in to the website just to run the scanner.
RECENT_SCANS: list[dict] = []
if not STANDALONE and not SATELLITE:
    import local_ui
    from fastapi.responses import HTMLResponse as _CHTML, RedirectResponse as _CRedirect

    @app.get("/kiosk")
    def kiosk_screen_cloud():
        return _CHTML(local_ui.KIOSK_HTML)

    # GET /admin is served by native_admin.create_router (includes X-Frame-Options: SAMEORIGIN).
    from native_admin import create_router

    def enrollment_frame(image):
        raw = (image or "").split(",", 1)[-1]
        try:
            arr = decode_image(base64.b64decode(raw))
        except Exception:
            arr = None
        if arr is None:
            raise ValueError("ไม่พบภาพกล้อง")
        return arr

    def enrollment_embed(image):
        return web_faces_payload(enrollment_frame(image), want_crop=True)

    def enrollment_card(image):
        texts = qr_reader.read_qrs(enrollment_frame(image))
        with lock:
            people = {pid: p for pid, p in state["students"].items() if p.get("person_type") == "student"}
        index = qr_reader.build_code_index(people)
        for text in texts:
            pid = qr_reader.match_card(text, index)
            if pid:
                return pid
        return None

    def machine_settings_read():
        with lock:return native_settings.read(state.get('settings') or {})
    def machine_settings_write(values):
        with lock:
            result = native_settings.save(values, state.get('settings') or {})
            state['settings'] = native_settings.merge(state.get('settings') or {})
        save_cache()
        return result
    POWER_KEYS = ('power_saving_enabled', 'screen_idle_minutes', 'screen_off_time', 'screen_on_time', 'power_off_time', 'power_off_action')
    def machine_settings_reset_power():
        with lock:
            current = state.get('settings') or {}
            base = dict(state.get('cloud_settings') or current)
            if 'device_default_direction' in current:
                base['device_default_direction'] = current['device_default_direction']
            native_settings.clear(POWER_KEYS, base)
            state['settings'] = native_settings.merge(base)
        save_cache()
        try:
            sync_once()
        except Exception:  # noqa: BLE001
            pass
        with lock:
            return native_settings.read(state.get('settings') or {})
    def machine_power(command):
        if command not in ('screen_on','screen_off','sleep','shutdown','cancel'):
            raise ValueError('คำสั่งไม่ถูกต้อง')
        ok = power.apply(command,60)
        return {'ok':ok,'scheduled':ok and command in ('sleep','shutdown'), 'power':power.status()}
    def machine_diagnostics():
        with lock:
            return {'version':AGENT_VERSION,'last_sync':state.get('last_sync'),
                'students':sum(p.get('person_type')=='student' for p in state['students'].values()),
                'face_samples':len(state['faces']),'power':power.status()}
    app.include_router(create_router(CLOUD_URL, enrollment_embed, enrollment_card, sync_once,
        device_key=DEVICE_KEY,settings_read=machine_settings_read,settings_write=machine_settings_write,
        power_control=machine_power,diagnostics=machine_diagnostics,
        settings_reset_power=machine_settings_reset_power))

    @app.post("/local/kiosk-api/tts")
    async def cloud_voice(request: Request):
        from fastapi.responses import Response
        from starlette.concurrency import run_in_threadpool
        import local_voice
        body = await request.json()
        text = str(body.get("text") or "").strip()[:300]
        if not text:
            return Response(status_code=400)
        clip = await run_in_threadpool(local_voice.synthesize, text)
        if not clip:
            return Response(status_code=503)
        audio, mime = clip
        return Response(content=audio, media_type=mime)

    @app.get("/")
    def home_screen_cloud():
        return _CRedirect("/kiosk")

    _cloud_cache: dict[str, Any] = {}

    def _cloud_get(route: str, fallback):
        """Screen data from the school backend (CMS + settings); last good copy offline."""
        if DEVICE_KEY:
            try:
                res = requests.get(f"{CLOUD_URL}/kiosk-api/{route}", headers=HEADERS, timeout=6)
                if res.ok:
                    _cloud_cache[route] = res.json()
                    return _cloud_cache[route]
            except Exception:  # noqa: BLE001
                pass
        return _cloud_cache.get(route) or fallback()

    def _local_content():
        with lock:
            st = dict(state.get("settings") or {})
        out = {k: v for k, v in st.items() if isinstance(v, (str, int, float, bool)) or v is None}
        if not DEVICE_KEY:
            out["kiosk_subtitle"] = "ยังไม่ได้ใส่ Device Key — สแกนได้แต่ยังไม่ส่งข้อมูลเข้าระบบ"
        return out

    def _local_recent():
        today = time.strftime("%Y-%m-%d")
        return {"display": {"show_recent": True}, "items": [r for r in RECENT_SCANS if r["scanned_at"].startswith(today)][:12]}

    def _local_stats():
        today = time.strftime("%Y-%m-%d")
        seen = {r["id"] for r in RECENT_SCANS if r["scanned_at"].startswith(today) and r["direction"] != "out"}
        return {"students_present": len(seen), "staff_present": 0, "server_time": None,
                "visitor_register_enabled": False}

    @app.get("/local/kiosk-api/content")
    def cloud_content():
        return _cloud_get("content", _local_content)

    @app.get("/local/kiosk-api/recent")
    def cloud_recent():
        with receipt_lock:
            recent = receipt_cache.get("recent")
            result = dict(recent) if recent else None
            stream_error = receipt_cache.get("error")
        if result is None:
            result = {"items": [], "display": {"show_recent": True}}
            stream_error = stream_error or "กำลังเชื่อมต่อผลสแกนสด"
        result["realtime_error"] = stream_error
        result["receipt_revision"] = {"server_time": result.get("server_time"), "items": [(r.get("receipt_id"), r.get("scanned_at")) for r in result.get("items", [])]}
        result["voice_test_at"] = state.get("voice_test_at")
        with lock:
            local = native_settings.read(state.get('settings') or {})
        result['display'] = {**(result.get('display') or {}), 'mirror':local['kiosk_mirror'],
            'rotate':local['kiosk_camera_rotate'],'voice_enabled':local['voice_enabled']}
        return result

    @app.get("/local/kiosk-api/today-stats")
    def cloud_today_stats():
        return _cloud_get("today-stats", _local_stats)

    @app.get('/local/api/public/visit/qr.svg')
    def cloud_visit_qr():
        import qrcode
        import qrcode.image.svg
        from fastapi.responses import Response
        output = io.BytesIO()
        qrcode.make(f'{_public_origin()}/visit', image_factory=qrcode.image.svg.SvgPathImage).save(output)
        return Response(content=output.getvalue(), media_type='image/svg+xml')

    @app.post("/local/kiosk-api/live")
    async def cloud_live(request: Request):
        try:
            body = await request.json()
            def send_live():
                res = requests.post(f"{CLOUD_URL}/kiosk-api/live", headers=HEADERS, json=body, timeout=8)
                return res.json()
            return await asyncio.to_thread(send_live)
        except Exception:  # noqa: BLE001
            return {"ok": False, "watch": False, "interval_ms": 2000}


def remember_scan(result: dict) -> None:
    """Keep the last scans in memory for the program's own scan screen."""
    if not isinstance(result, dict) or result.get("result") != "ok" or result.get("test"):
        return
    sid = result.get("student_id") or result.get("name") or ""
    with lock:
        person = state["students"].get(sid) or {}
    RECENT_SCANS.insert(0, {
        "id": sid,
        "name": result.get("name") or person.get("full_name") or "ผู้ใช้งาน",
        "detail": result.get("detail") or person.get("class_name") or "",
        "avatar_url": person.get("avatar_url") or "",
        "direction": result.get("direction") or "in",
        "scanned_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
    })
    del RECENT_SCANS[50:]


def decode_image(raw: bytes) -> np.ndarray | None:
    return cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)


import native_camera  # noqa: E402


@app.get("/camera/status")
def camera_status():
    return native_camera.status()


@app.get("/camera/frame.jpg")
def camera_frame(request: Request, rotate: int = 0):
    denied = _require_lan_auth(request)
    if denied is not None:
        return denied
    from fastapi.responses import Response as _Resp
    data = native_camera.jpeg(rotate, 70)
    if data is None:
        return _Resp(status_code=503)
    return _Resp(content=data, media_type="image/jpeg", headers={"cache-control": "no-store"})


@app.get("/camera/stream")
def camera_stream(request: Request):
    """MJPEG preview of the direct camera for the scan screen."""
    denied = _require_lan_auth(request)
    if denied is not None:
        return denied
    from fastapi.responses import StreamingResponse

    def gen():
        while True:
            data = native_camera.jpeg(0, 70)
            if data:
                yield b"--frame\r\nContent-Type: image/jpeg\r\n\r\n" + data + b"\r\n"
            time.sleep(0.066)

    return StreamingResponse(gen(), media_type="multipart/x-mixed-replace; boundary=frame")


@app.post("/scan")
async def scan(request: Request):
    """คีออส (JSON {image}) = สแกน+บันทึกเวลา / หน้าเว็บ (raw JPEG) = ตรวจจับ+embedding."""
    ctype = (request.headers.get("content-type") or "").lower()
    body = await request.body()
    if "application/json" in ctype:
        denied = _require_lan_auth(request)
        if denied is not None:
            return denied
        payload = json.loads(body or b"{}") or {}
        image = payload.get("image") or ""
        if not image and payload.get("native"):
            def encode_native():
                img = native_camera.latest(int(payload.get("rotate") or 0))
                if img is None:
                    return None
                ok_jpg, buf = cv2.imencode(".jpg", img, [int(cv2.IMWRITE_JPEG_QUALITY), 85])
                return base64.b64encode(buf).decode() if ok_jpg else ""
            image = await asyncio.to_thread(encode_native)
            if image is None:
                return {"result": "no_camera", "message": "ไม่พบกล้อง กรุณาตรวจสายกล้อง"}
            push_live_frame(image)
            result = await asyncio.to_thread(run_scan, image, None, False, payload.get("guide"))
            remember_scan(result)
            if result.get("result") in ("ok", "duplicate", "denied"):
                result["snapshot_b64"] = image
            return result
        push_live_frame(image)
        result = await asyncio.to_thread(run_scan, image, None, False, payload.get("guide"))
        remember_scan(result)
        return result
    # เส้นทางเข้ากันได้กับรุ่นเดิม: รับ JPEG ดิบ คืนใบหน้าพร้อม embedding
    t0 = time.time()
    def process_raw():
        img = decode_image(body)
        if img is None:
            return None
        return web_faces_payload(img)
    faces = await asyncio.to_thread(process_raw)
    if faces is None:
        return {"faces": [], "error": "decode_failed"}
    return {"faces": faces, "faceCount": len(faces), "ms": round((time.time() - t0) * 1000, 1)}


class EmbedRequest(BaseModel):
    image: str
    crop: bool = False


@app.post("/embed")
def embed(req: EmbedRequest, request: Request):
    """ใช้ตอนลงทะเบียนใบหน้าบนหน้าเว็บ — คืน embedding 512 มิติ + รูปครอป."""
    denied = _require_lan_auth(request)
    if denied is not None:
        return denied
    t0 = time.time()
    raw = (req.image or "").split(",", 1)[-1]
    try:
        img = decode_image(base64.b64decode(raw))
    except Exception:  # noqa: BLE001
        img = None
    if img is None:
        return {"faces": [], "error": "decode_failed"}
    return {"faces": web_faces_payload(img, want_crop=req.crop), "ms": round((time.time() - t0) * 1000, 1)}



@app.post("/test/scan")
def test_scan(req: ScanRequest, request: Request):
    """Recognise a face and drive the door, but never record attendance.

    Used by the backend "test scan + door" screen so staff can verify the
    micro:bit reacts to a successful match without polluting the history.
    """
    denied = _require_lan_auth(request)
    if denied is not None:
        return denied
    return run_scan(req.image, dry_run=True)


_qr_guard = qr_reader.RepeatGuard(hold_s=6.0)


def scan_card_qr(arr: np.ndarray, direction: str | None, dry_run: bool, delay: int) -> dict | None:
    """Record attendance from the QR on a student card; None when no card QR."""
    texts = qr_reader.read_qrs(arr)
    if not texts:
        return None
    with lock:
        people = dict(state["students"])
    index = qr_reader.build_code_index(people)
    person_id = None
    for text in texts:
        person_id = qr_reader.match_card(text, index)
        if person_id:
            break
    if not person_id:
        # Ignore foreign QRs (LINE/URLs/etc.) silently so face scanning continues uninterrupted.
        return None
    if not _qr_guard.allow(person_id):
        return {"result": "no_face", "message": ""}
    name = (people.get(person_id) or {}).get("full_name") or "ผู้ใช้งาน"
    if dry_run:
        return {"result": "ok", "test": True, "student_id": person_id, "name": name,
                "message": f"อ่านบัตรได้: {name} (ไม่บันทึกประวัติ)", "next_delay_seconds": 0}
    payload: dict[str, Any] = {"student_id": person_id, "method": "qr"}
    if direction in ("in", "out"):
        payload["direction"] = direction
    photo = qr_reader.frame_evidence_jpeg(arr)
    if photo:
        payload["snapshot"] = base64.b64encode(photo).decode()
    with lock:
        settings = dict(state["settings"])
    result = submit_attendance_fast(payload, settings, delay)
    if result.get("result") in ("ok", "duplicate"):
        reset_failed_scans()
    return result


def run_scan(image: str, direction: str | None = None, dry_run: bool = False, guide=None, motion: dict[str, Any] | None = None, scene_gate=None):
    return completed_result(_run_scan(image, direction, dry_run, guide, motion, scene_gate))


def _run_scan(image: str, direction: str | None = None, dry_run: bool = False, guide=None, motion: dict[str, Any] | None = None, scene_gate=None):
    raw = image.split(",", 1)[-1]
    arr = cv2.imdecode(np.frombuffer(base64.b64decode(raw), np.uint8), cv2.IMREAD_COLOR)
    with lock:
        state["camera_ok"] = arr is not None
    if arr is None:
        return {"result": "no_face", "message": ""}

    with lock:
        matrix = state["matrix"]
        owners = list(state["owners"])
        geoms = list(state["geoms"])
        anchor_matrix = state.get('anchor_matrix', matrix)
        anchor_owners = list(state.get('anchor_owners', owners))
        settings = dict(state["settings"])

    threshold = float(settings.get("match_threshold") or 0.45)
    delay = NEXT_PERSON_SECONDS
    det_min = float(settings.get("detector_min_score") or 0.5)
    min_coverage = float(settings.get("min_face_coverage") or 0.0)

    target_motion = _motion if motion is None else motion
    if scene_is_static(arr, motion=target_motion, scene_gate=scene_gate):
        with _motion_lock:
            visual_cached = target_motion.get("visual")
        return {
            "result": "no_face",
            "message": "",
            "face_detection": visual_cached,
        }

    # Student-card QR fallback for faces that are hard to recognise.
    if settings.get("qr_card_enabled", True):
        card = scan_card_qr(arr, direction, dry_run, delay)
        if card is not None:
            if card.get("result") != "no_face":
                power.note_presence()
                with lock:
                    state["last_activity"] = time.time()
            return card

    # Detect only (cheap); the expensive embedding runs for one face at most.
    dets, kpss, arr = detect_adaptive(arr, det_min)
    strong = [i for i in range(dets.shape[0]) if float(dets[i, 4]) >= det_min]
    if not strong:
        with _motion_lock:
            target_motion["visual"] = None
        return {"result": "no_face", "message": ""}

    frame_h, frame_w = float(arr.shape[0]), float(arr.shape[1])
    frame_area = frame_h * frame_w
    areas = {
        i: float((dets[i, 2] - dets[i, 0]) * (dets[i, 3] - dets[i, 1])) for i in strong
    }
    # Only faces big enough to matter count as "people standing at the kiosk".
    big = [i for i in strong if areas[i] / frame_area >= max(min_coverage, 0.01)]
    if not big:
        return {
            "result": "no_face",
            "message": "กรุณาเข้าใกล้กล้องอีกนิด",
        }

    # Wake before recognition and guide filtering so an approaching person
    # can see where to stand, including faces not registered yet.
    power.note_presence()
    with lock:
        state["last_activity"] = time.time()

    # The whole detected face must fit the visible rectangle, not just its centre.
    # Filter before embedding so outside faces are never recognised or recorded.
    present = [i for i in big if face_inside(dets[i, :4], frame_w, frame_h, guide)]
    if not present:
        with _motion_lock:
            target_motion["visual"] = None
        return {
            "result": "no_face",
            "message": "กรุณาจัดใบหน้าให้อยู่ในกรอบ",
            "has_face": True,
        }
    # Queue scanning: when several faces are inside the guide, scan the
    # largest one — that is the person who stepped up to the camera. People
    # waiting behind are ignored instead of blocking the queue, so each
    # student takes seconds even when the next in line is already in view.
    idx = max(present, key=lambda i: areas[i])
    visual = detection_payload(dets, kpss, idx, frame_w, frame_h)
    with _motion_lock:
        target_motion["visual"] = visual
    face = Face(
        bbox=dets[idx, :4],
        kps=kpss[idx],
        det_score=float(dets[idx, 4]),
        normed_embedding=face_app.embed(arr, kpss[idx]),
    )

    if settings.get("require_liveness") and not looks_like_a_real_person(arr, face):
        return {
            "result": "denied",
            "message": "ตรวจพบว่าไม่ใช่บุคคลจริง",
            "speak": "ไม่สามารถยืนยันตัวตนได้ กรุณามองกล้องอีกครั้ง",
            "next_delay_seconds": delay,
            "face_detection": visual,
        }

    if matrix.shape[0] == 0:
        return {
            "result": "denied",
            "message": "ยังไม่มีข้อมูลใบหน้าในระบบ",
            "speak": "ยังไม่มีข้อมูลใบหน้าในระบบ",
            "next_delay_seconds": delay,
            "face_detection": visual,
        }

    query = normalise(face.normed_embedding)
    live_geometry = geometry_features(face)
    geo_weight = float(settings.get("geometry_weight") or 0.0)

    scores = matrix @ query
    combined = scores.astype(np.float32, copy=True)
    geo_per_row: list[float | None] = [None] * len(owners)

    # Geometry is only worth computing for the few rows that already look close
    # to the live face — comparing every photo wastes CPU on the kiosk PC.
    if live_geometry and geo_weight > 0:
        top = np.argsort(scores)[::-1][: min(len(owners), 30)]
        for i in top:
            sim = geometry_similarity(live_geometry, geoms[int(i)])
            geo_per_row[int(i)] = sim
            if sim is not None:
                combined[int(i)] = (1.0 - geo_weight) * scores[int(i)] + geo_weight * sim

    # Decide per person, not per photo: a student with several good photos
    # should beat a stranger who happens to match one odd-angle photo.
    per_student: dict[str, float] = {}
    for i, owner in enumerate(owners):
        value = float(combined[i])
        if value > per_student.get(owner, -2.0):
            per_student[owner] = value

    ranked = sorted(per_student.items(), key=lambda kv: kv[1], reverse=True)
    student_id, best_score = ranked[0]
    runner_up = ranked[1][1] if len(ranked) > 1 else -1.0

    if best_score < threshold:
        snapshot = crop_face_jpeg(arr, face)
        failure = note_failed_scan(snapshot)
        if settings.get("visitor_mode"):
            visitor = log_visitor(snapshot, direction)
            if visitor:
                return {**visitor, "face_detection": visual}
        return door_react({
            "result": "denied",
            "message": (
                "ท่านกำลังพยายามบุกรุกโรงเรียน ทางเราจำเป็นต้องใช้มาตรการรักษาความปลอดภัย"
                if failure.get("escalated")
                else "ท่านไม่ใช่บุคลากรหรือนักเรียนของเรา กรุณาติดต่อเจ้าหน้าที่"
            ),
            "speak": (
                "ท่านกำลังพยายามบุกรุกโรงเรียน ทางเราจำเป็นต้องใช้มาตรการรักษาความปลอดภัย"
                if failure.get("escalated")
                else settings.get("voice_denied_text") or "ท่านไม่ใช่บุคลากรหรือนักเรียนของเรา กรุณาติดต่อเจ้าหน้าที่"
            ),
            "next_delay_seconds": delay,
            "face_detection": visual,
        })

    # Two people scoring almost the same means the frame is not good enough to
    # tell them apart — ask for another scan instead of guessing.
    # Adaptive samples must never override ambiguous original enrollment.
    anchored_scores = {}
    for sid, score in zip(anchor_owners, anchor_matrix @ query):
        anchored_scores[sid] = max(anchored_scores.get(sid, -1.), float(score))
    own_anchor = anchored_scores.get(student_id, -1.)
    other_anchor = max((v for sid, v in anchored_scores.items() if sid != student_id), default=-1.)
    ambiguous = (best_score - runner_up < 0.08 and runner_up > 0) or own_anchor < threshold or not identity_clear(student_id, anchored_scores)
    if ambiguous and not dry_run:
        with lock:
            people = dict(state["students"])
        partner = twin_partner(student_id, anchored_scores, people, threshold)
        if partner:
            student_id = pick_twin(student_id, partner, lambda sid: _scanned_today(sid, direction, settings))
            ambiguous = False
    if ambiguous:
        return {
            "result": "denied",
            "message": "ใบหน้าคล้ายกัน กรุณาใช้ QR บัตรนักเรียนแทน",
            "speak": "ใบหน้าคล้ายกัน กรุณาใช้ QR บัตรนักเรียนแทน",
            "next_delay_seconds": 2,
            "face_detection": visual,
        }

    rows_of_student = [i for i, owner in enumerate(owners) if owner == student_id]
    confidence = float(max(scores[i] for i in rows_of_student))
    geometry_score = None
    if live_geometry:
        sims = [
            geometry_similarity(live_geometry, geoms[i]) for i in rows_of_student
        ]
        sims = [s for s in sims if s is not None]
        if sims:
            geometry_score = max(sims)

    # Test mode: prove the match and the door reaction, record nothing.
    if dry_run:
        with lock:
            person = state["students"].get(student_id) or {}
        name = person.get("full_name") or "ผู้ใช้งาน"
        return door_react({
            "result": "ok",
            "test": True,
            "student_id": student_id,
            "name": name,
            "confidence": round(confidence, 4),
            "geometry_score": None if geometry_score is None else round(float(geometry_score), 4),
            "message": f"จำใบหน้าได้: {name} (ไม่บันทึกประวัติ)",
            "next_delay_seconds": 0,
            "face_detection": visual,
        })

    payload = {

        "student_id": student_id,
        "confidence": round(confidence, 4),
        "embedding": query.tolist(),
    }
    if direction in ("in", "out"):
        payload["direction"] = direction
    if geometry_score is not None:
        payload["geometry_score"] = round(float(geometry_score), 4)
    if live_geometry:
        payload["geometry"] = live_geometry
    snapshot = crop_face_jpeg(arr, face)
    if snapshot:
        payload["snapshot"] = snapshot

    geo_min = float(settings.get("geometry_min_score") or 0)
    if geometry_score is not None and geo_min > 0 and geometry_score < geo_min:
        return {"result": "denied", "message": "สัดส่วนใบหน้าไม่ตรงกับข้อมูลที่ลงทะเบียนไว้ กรุณาสแกนอีกครั้ง",
                "speak": "กรุณาสแกนอีกครั้ง", "next_delay_seconds": 1, "face_detection": visual}
    result = submit_attendance_fast(payload, settings, delay, {"face_detection": visual})
    # Learn only clear, enrollment-anchored student matches; never unknowns,
    # visitors, test scans, QR images, or ambiguous twins. No raw scan copies.
    if result.get('result') in ('ok', 'duplicate'):
        reset_failed_scans()
        x1, y1, x2, y2 = [max(0, int(v)) for v in face.bbox]
        crop = arr[y1:y2, x1:x2]
        sharpness = laplacian_sharpness(crop) if crop.size else 0
        with lock:
            person = state['students'].get(student_id) or {}
            if person.get('person_type') == 'student' and learn_face(local_memory,
                    enrollment_anchors(state['faces']), student_id, query.tolist(),
                    sharpness, float(face.det_score)):
                rebuild_matrix_locked()
                try:
                    write_json_atomic(os.path.join(os.path.dirname(FACES_FILE), 'face-memory.json'), local_memory)
                except OSError as exc:
                    print(f'[agent] local face memory not persisted: {type(exc).__name__}')
    return result


def open_firewall(port: int) -> None:
    """Best-effort: let other PCs on the school network reach this program.

    Windows blocks incoming connections by default, which shows up as
    "refused to connect" in the browser on a teacher's PC. Adding the rule
    needs administrator rights; when it fails we simply carry on.
    """
    if os.name != "nt":
        return
    try:
        import subprocess

        name = f"FaceGate {port}"
        subprocess.run(
            ["netsh", "advfirewall", "firewall", "delete", "rule", f"name={name}"],
            capture_output=True, timeout=15, check=False,
        )
        done = subprocess.run(
            ["netsh", "advfirewall", "firewall", "add", "rule", f"name={name}",
             "dir=in", "action=allow", "protocol=TCP", f"localport={port}",
             "profile=private,domain"],
            capture_output=True, timeout=15, check=False,
        )
        print(f"[agent] firewall rule for port {port}: {'ok' if done.returncode == 0 else 'skipped'}")
    except Exception as exc:  # noqa: BLE001
        print(f"[agent] firewall rule skipped: {exc}")


def open_kiosk_browser() -> None:
    """Open the scan page full screen once the local service answers (exe build)."""
    import subprocess
    time.sleep(5)
    # Always the program's own scan screen — no website sign-in needed.
    url = f"http://127.0.0.1:{PORT}/kiosk"
    candidates = [
        os.path.join(os.environ.get("PROGRAMFILES(X86)", ""), "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(os.environ.get("PROGRAMFILES", ""), "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(os.environ.get("PROGRAMFILES", ""), "Google", "Chrome", "Application", "chrome.exe"),
    ]
    for exe in candidates:
        if exe and os.path.exists(exe):
            # Own browser profile, like the original FaceGate window: opens
            # straight to the scan screen even if Edge is already running.
            profile = os.path.join(CACHE_DIR, "kiosk-browser")
            subprocess.Popen([exe, "--kiosk", url, f"--user-data-dir={profile}",
                              "--no-first-run", "--edge-kiosk-type=fullscreen", "--autoplay-policy=no-user-gesture-required",
                              "--use-fake-ui-for-media-stream", "--disable-background-timer-throttling"])
            return
    import webbrowser
    webbrowser.open(url)


if __name__ == "__main__":
    import uvicorn

    if not DEVICE_KEY and not STANDALONE:
        print("ตั้งค่า FACEGATE_DEVICE_KEY ก่อนเริ่มโปรแกรม (ดูรหัสได้ในหน้าตั้งค่าระบบ)")
    if SATELLITE:
        print(f"[agent] LAN kiosk mode — hub: {HUB_URL}")
    if STANDALONE:
        import local_api

        def embed_photo(jpeg: bytes) -> dict:
            """Turn a registration photo into an ArcFace embedding (local admin)."""
            arr = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
            if arr is None:
                raise ValueError("อ่านไฟล์ภาพไม่ได้")
            face = embed_image(arr)
            if face is None:
                raise ValueError("ไม่พบใบหน้าในภาพนี้ กรุณาถ่ายใหม่ให้เห็นหน้าชัดเจน")
            return {
                "embedding": normalise(np.asarray(face.normed_embedding, dtype=np.float32)).tolist(),
                "geometry": geometry_features(face),
                "quality": round(min(1.0, laplacian_sharpness(arr) / 200.0), 3),
            }

        local_api.set_embedder(embed_photo)
        print(f"[agent] standalone mode — data in {local_api.db.DATA_DIR}")

    clock.sync_now()
    clock.start()
    load_cache()
    run_disk_maintenance()
    threading.Thread(target=disk_guard_loop, daemon=True).start()
    door.start()
    threading.Thread(target=sync_loop, daemon=True).start()
    threading.Thread(target=outbox_loop, daemon=True).start()
    if not STANDALONE and not SATELLITE:
        threading.Thread(target=receipt_loop, daemon=True).start()
        threading.Thread(target=receipt_fallback_loop, daemon=True).start()
    threading.Thread(target=command_loop, daemon=True).start()
    threading.Thread(target=power_loop, daemon=True).start()
    threading.Thread(target=second_camera_loop, daemon=True).start()
    native_camera.start()

    def warm_engine() -> None:
        try:
            get_engine()
            print("[agent] face models ready")
        except Exception as exc:  # noqa: BLE001
            print(f"[agent] loading face models failed: {exc}")

    threading.Thread(target=warm_engine, daemon=True).start()

    # The standalone PC always answers the school LAN so staff can open the
    # reports from another computer without restarting anything. Access still
    # needs an admin login, and satellites still need a device key.
    host = "127.0.0.1"
    if os.environ.get("FACEGATE_BIND"):
        host = os.environ["FACEGATE_BIND"]
    else:
        # Every install answers the school LAN so tablets (BNG Scanner) can use
        # this PC's face engine; the normal school install used to listen only
        # on itself, which made tablets show "cannot reach FaceGate".
        host = "0.0.0.0"  # noqa: S104 — school LAN only
        try:
            open_firewall(PORT)
        except Exception as exc:  # noqa: BLE001
            print(f"[agent] opening the network port failed: {exc}")
        if STANDALONE:
            try:
                import local_api

                # The address shown in the admin site must be the port we really
                # listen on, otherwise staff type a port nothing answers on.
                local_api.db.save_settings({"lan_port": PORT})
            except Exception as exc:  # noqa: BLE001
                print(f"[agent] saving the LAN port failed: {exc}")
        print(f"[agent] LAN ready — open http://<this-pc-ip>:{PORT}/admin")

    want_window = (FROZEN or os.environ.get("FACEGATE_NATIVE_WINDOW") == "1") and os.environ.get("FACEGATE_OPEN_KIOSK", "1") not in ("0", "false", "off", "no")
    server = None
    if want_window:
        # Native full-screen window (like the original FaceGate program) — no
        # web browser. Face recognition itself always runs in this program.
        try:
            import webview  # pywebview → Windows WebView2 / Linux WebKitGTK

            os.environ.setdefault(
                "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
                "--use-fake-ui-for-media-stream --autoplay-policy=no-user-gesture-required "
                "--disable-background-timer-throttling --disable-renderer-backgrounding",
            )
            uv_config = uvicorn.Config(app, host=host, port=PORT)
            uv_server = uvicorn.Server(uv_config)
            server = threading.Thread(target=uv_server.run, daemon=True)
            server.start()
            for _ in range(60):  # wait until the scan page answers
                try:
                    if requests.get(f"http://127.0.0.1:{PORT}/health", timeout=1).ok:
                        break
                except Exception:  # noqa: BLE001
                    time.sleep(0.5)
            class KioskWindowApi:
                def open_admin(self):
                    if STANDALONE:
                        import webbrowser
                        webbrowser.open(f"http://127.0.0.1:{PORT}/admin")
                    elif webview.windows:
                        webview.windows[0].evaluate_js("openNativeAdmin()")
                    return True

            webview.create_window(
                "BNG FaceGate", f"http://127.0.0.1:{PORT}/kiosk",
                fullscreen=True, frameless=True, background_color="#000000", js_api=KioskWindowApi(),
            )
            webview.start(private_mode=False, storage_path=os.path.join(CACHE_DIR, "window"))
            uv_server.should_exit = True
            server.join(timeout=5)
            for stream in (sys.stdout, sys.stderr):
                try:
                    if stream:
                        stream.flush()
                except Exception:  # noqa: BLE001
                    pass
            if server.is_alive():
                os._exit(0)
            raise SystemExit(0)
        except Exception as exc:  # noqa: BLE001
            print(f"[agent] native window unavailable, using browser: {exc}")
            threading.Thread(target=open_kiosk_browser, daemon=True).start()
            if server is not None and server.is_alive():
                server.join()
                raise SystemExit(0)

    uvicorn.run(app, host=host, port=PORT)

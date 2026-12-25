"""Student-card QR fallback for FaceGate.

When a face is hard to recognise, a student can hold the QR on their student
card up to the same camera. The card QR holds only the student code, so a QR
is accepted only when its text is exactly a code the kiosk already knows —
LINE-link QRs, URLs or anything else on the card are ignored.
"""
from __future__ import annotations

import threading
import time

import cv2
import numpy as np

_detector = cv2.QRCodeDetector()
_detector_lock = threading.Lock()


def build_code_index(people: dict) -> dict[str, str]:
    """student_code -> person id, for active people synced from the school."""
    index: dict[str, str] = {}
    for pid, person in (people or {}).items():
        code = str((person or {}).get("student_code") or "").strip()
        if code:
            index[code] = pid
    return index


def match_card(text: str | None, index: dict[str, str]) -> str | None:
    """Return the person id only when the QR text is exactly a known code."""
    if not text:
        return None
    value = text.strip()
    if not value or len(value) > 32 or any(ch.isspace() for ch in value):
        return None
    return index.get(value)


def read_qrs(bgr: np.ndarray) -> list[str]:
    """Decode all QRs from a camera frame (raw, then contrast-boosted)."""
    if bgr is None or bgr.size == 0:
        return []
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY) if bgr.ndim == 3 else bgr
    boosted = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(gray)
    found: list[str] = []
    seen: set[str] = set()
    for img in (gray, boosted):
        texts: list[str] = []
        with _detector_lock:
            if hasattr(_detector, "detectAndDecodeMulti"):
                try:
                    ok, decoded, _, _ = _detector.detectAndDecodeMulti(img)
                    if ok and decoded is not None:
                        texts.extend(t for t in decoded if t)
                except cv2.error:
                    pass
            if not texts:
                try:
                    text, _, _ = _detector.detectAndDecode(img)
                    if text:
                        texts.append(text)
                except cv2.error:
                    pass
        for t in texts:
            if t not in seen:
                seen.add(t)
                found.append(t)
    return found


def read_qr(bgr: np.ndarray) -> str | None:
    """Decode one QR from a camera frame (raw, then contrast-boosted)."""
    texts = read_qrs(bgr)
    return texts[0] if texts else None


class RepeatGuard:
    """Stops one card held in front of the camera from posting every frame."""

    def __init__(self, hold_s: float = 6.0):
        self.hold_s = hold_s
        self._last: dict[str, float] = {}
        self._lock = threading.Lock()

    def allow(self, person_id: str, now: float | None = None) -> bool:
        now = time.time() if now is None else now
        with self._lock:
            expired = [k for k, v in self._last.items() if now - v >= self.hold_s]
            for k in expired:
                del self._last[k]
            last = self._last.get(person_id)
            if last is not None and now - last < self.hold_s:
                return False
            self._last[person_id] = now
            return True


def frame_evidence_jpeg(bgr: np.ndarray, max_h: int = 480) -> bytes | None:
    """Whole-frame photo kept for teachers to check who held the card."""
    img = bgr
    if img.shape[0] > max_h:
        scale = max_h / img.shape[0]
        img = cv2.resize(img, (int(img.shape[1] * scale), max_h))
    ok, buf = cv2.imencode(".jpg", img, [int(cv2.IMWRITE_JPEG_QUALITY), 80])
    return buf.tobytes() if ok else None

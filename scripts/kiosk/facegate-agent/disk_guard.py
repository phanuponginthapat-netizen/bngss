"""Automatic disk-space self-management for FaceGate (Windows & Linux).

Keeps logs, update leftovers, stale face crops, and voice caches bounded so
kiosk PCs with small eMMC/SSD drives always have space to persist attendance.
"""
from __future__ import annotations

import os
import shutil
import tempfile
import threading
import time
from typing import Any

WARN_FREE_MB = 3072
LOW_FREE_MB = 1024
CRITICAL_FREE_MB = 512
MAX_LOG_BYTES = 5 * 1024 * 1024
MAX_VOICE_CACHE_BYTES = 50 * 1024 * 1024

STALE_TMP_SECONDS = 3600
STALE_UPDATE_SECONDS = 7200
AGGRESSIVE_VOICE_AGE_SECONDS = 14 * 86400
AGGRESSIVE_TEMP_AGE_SECONDS = 7 * 86400

SACRED_FILES = frozenset({
    "outbox.jsonl",
    "facegate.env",
    "machine-settings.json",
    "faces.json",
    "face-memory.json",
    "facegate.db",
})

LOG_NAMES = (
    "agent.log",
    "update.log",
    "update-facegate.log",
    "facegate-update.log",
    "outbox.corrupt.jsonl",
)


def default_voice_dir() -> str:
    data_dir = os.environ.get("FACEGATE_DATA_DIR")
    if not data_dir:
        base = os.environ.get("APPDATA") or os.environ.get("LOCALAPPDATA")
        if not base:
            base = os.path.join(os.path.expanduser("~"), ".local", "share")
        data_dir = os.path.join(base, "facegate", "data")
    return os.path.join(data_dir, "voice")


def _existing_anchor(path: str) -> str:
    cur = os.path.abspath(path or os.getcwd())
    while cur and not os.path.exists(cur):
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    return cur or os.getcwd()


def disk_free_mb(path: str) -> int | None:
    try:
        usage = shutil.disk_usage(_existing_anchor(path))
        return int(usage.free / (1024 * 1024))
    except OSError:
        return None


def disk_level(free_mb: int | None) -> str:
    if free_mb is None:
        return "ok"
    if free_mb < CRITICAL_FREE_MB:
        return "critical"
    if free_mb < LOW_FREE_MB:
        return "low"
    if free_mb < WARN_FREE_MB:
        return "warn"
    return "ok"


def is_critical(path: str | None = None) -> bool:
    free = disk_free_mb(path or os.getcwd())
    return free is not None and free < CRITICAL_FREE_MB


def _is_sacred(path: str) -> bool:
    norm = os.path.normpath(path)
    base = os.path.basename(norm).lower()
    if base in SACRED_FILES:
        return True
    parts = {part.lower() for part in norm.split(os.sep) if part}
    return "models" in parts


def _safe_remove_file(path: str) -> int:
    if _is_sacred(path):
        return 0
    try:
        size = os.path.getsize(path)
        os.remove(path)
        return size
    except OSError:
        return 0


def _safe_rmtree(path: str) -> tuple[int, int]:
    if _is_sacred(path) or not os.path.isdir(path):
        return 0, 0
    freed = 0
    removed = 0
    for root, dirs, files in os.walk(path, topdown=False):
        if _is_sacred(root):
            continue
        for name in files:
            fpath = os.path.join(root, name)
            if _is_sacred(fpath):
                continue
            try:
                size = os.path.getsize(fpath)
                os.remove(fpath)
                freed += size
                removed += 1
            except OSError:
                pass
        for name in dirs:
            try:
                os.rmdir(os.path.join(root, name))
            except OSError:
                pass
    try:
        os.rmdir(path)
    except OSError:
        pass
    return freed, removed


class RotatingLogWriter:
    """Thread-safe UTF-8 log writer that keeps at most two files (active + .1)."""

    encoding = "utf-8"

    def __init__(self, path: str, max_bytes: int = MAX_LOG_BYTES):
        self.path = os.path.abspath(path)
        self.max_bytes = max(1024, int(max_bytes))
        self._lock = threading.Lock()
        self._stream = None
        self._bytes = 0
        self._ensure_open()

    def _ensure_open(self) -> None:
        if self._stream is not None:
            return
        try:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            self._bytes = os.path.getsize(self.path) if os.path.exists(self.path) else 0
            self._stream = open(self.path, "a", encoding="utf-8", buffering=1)
        except OSError:
            self._stream = None

    def _rotate_locked(self) -> None:
        if self._stream is not None:
            try:
                self._stream.flush()
                self._stream.close()
            except OSError:
                pass
            self._stream = None
        backup = self.path + ".1"
        try:
            if os.path.exists(backup):
                os.remove(backup)
        except OSError:
            pass
        try:
            if os.path.exists(self.path):
                os.replace(self.path, backup)
        except OSError:
            # File may be held open by another process on Windows; reopen without crashing.
            pass
        self._ensure_open()

    def write(self, data: str) -> int:
        if not data:
            return 0
        encoded_len = len(data.encode("utf-8", errors="replace"))
        with self._lock:
            try:
                self._ensure_open()
                if self._stream is None:
                    return 0
                if self._bytes > 0 and self._bytes + encoded_len > self.max_bytes:
                    self._rotate_locked()
                if self._stream is None:
                    return 0
                self._stream.write(data)
                self._bytes += encoded_len
            except OSError:
                return 0
        return len(data)

    def writelines(self, lines) -> None:
        for line in lines:
            self.write(line)

    def flush(self) -> None:
        with self._lock:
            if self._stream is not None:
                try:
                    self._stream.flush()
                except OSError:
                    pass

    def close(self) -> None:
        with self._lock:
            if self._stream is not None:
                try:
                    self._stream.flush()
                    self._stream.close()
                except OSError:
                    pass
                self._stream = None

    def isatty(self) -> bool:
        return False


def prune_log_file(path: str, max_bytes: int = MAX_LOG_BYTES) -> tuple[int, bool]:
    """Rotate an oversized log to a single .1 backup, or keep its tail if locked."""
    if not path or _is_sacred(path) or not os.path.isfile(path):
        return 0, False
    try:
        size = os.path.getsize(path)
    except OSError:
        return 0, False
    if size <= max_bytes:
        return 0, False
    backup = path + ".1"
    freed = 0
    try:
        if os.path.exists(backup):
            freed += os.path.getsize(backup)
            os.remove(backup)
        os.replace(path, backup)
        return freed, True
    except OSError:
        # Fallback: keep tail of the file in-place when rename is blocked.
        keep = max(1024, max_bytes // 2)
        try:
            with open(path, "rb") as fh:
                fh.seek(max(0, size - keep))
                tail = fh.read()
            nl = tail.find(b"\n")
            if 0 <= nl < len(tail) - 1:
                tail = tail[nl + 1:]
            with open(path, "wb") as fh:
                fh.write(tail)
            return max(0, size - len(tail)), True
        except OSError:
            return 0, False


def _unique_dirs(paths: list[str | None]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for raw in paths:
        if not raw:
            continue
        norm = os.path.normcase(os.path.abspath(raw))
        if norm in seen or not os.path.isdir(raw):
            continue
        seen.add(norm)
        out.append(os.path.abspath(raw))
    return out


def _is_update_artifact(name: str, is_temp_dir: bool) -> bool:
    low = name.lower()
    if low == "facegateupdate.exe" or low == ".update-stage":
        return True
    if is_temp_dir:
        return (
            (low.startswith("facegate") and low.endswith((".part", ".download", ".tmp")))
            or (low.startswith("fg-voice-") and low.endswith(".wav"))
            or (low.startswith("fg-") and low.endswith((".tmp", ".part", ".download")))
        )
    return low.endswith((".part", ".download"))


def run_disk_cleanup(
    cache_dir: str,
    active_face_ids: set[str] | None = None,
    extra_dirs: list[str] | None = None,
    aggressive: bool | None = None,
    voice_dir: str | None = None,
    update_active: bool = False,
) -> dict[str, Any]:
    """Reclaim disk space safely while preserving sacred data and model files."""
    now = time.time()
    free_before = disk_free_mb(cache_dir)
    if aggressive is None:
        aggressive = free_before is not None and free_before < WARN_FREE_MB

    freed_bytes = 0
    removed_files = 0
    rotated_logs = 0

    parent_dir = os.path.dirname(os.path.abspath(cache_dir))
    scan_dirs = _unique_dirs([cache_dir, parent_dir, *(extra_dirs or [])])
    images_dir = os.path.join(cache_dir, "images")
    temp_dir = tempfile.gettempdir()

    # 1) Stale *.tmp files older than 1 hour in cache/extra/images directories.
    tmp_dirs = _unique_dirs([*scan_dirs, images_dir])
    for d in tmp_dirs:
        if _is_sacred(d):
            continue
        try:
            entries = list(os.scandir(d))
        except OSError:
            continue
        for entry in entries:
            try:
                if not entry.is_file(follow_symlinks=False):
                    continue
                if not entry.name.lower().endswith(".tmp"):
                    continue
                if _is_sacred(entry.path):
                    continue
                if now - entry.stat(follow_symlinks=False).st_mtime < STALE_TMP_SECONDS:
                    continue
                freed = _safe_remove_file(entry.path)
                if freed or not os.path.exists(entry.path):
                    freed_bytes += freed
                    removed_files += 1
            except OSError:
                pass

    # 2) Leftover update artifacts older than 2 hours (skip while an update is active).
    if not update_active:
        artifact_dirs = _unique_dirs([*scan_dirs, temp_dir])
        temp_norm = os.path.normcase(os.path.abspath(temp_dir))
        for d in artifact_dirs:
            if _is_sacred(d):
                continue
            in_temp = os.path.normcase(d) == temp_norm
            try:
                entries = list(os.scandir(d))
            except OSError:
                continue
            for entry in entries:
                try:
                    if not _is_update_artifact(entry.name, in_temp):
                        continue
                    if _is_sacred(entry.path):
                        continue
                    st = entry.stat(follow_symlinks=False)
                    if now - st.st_mtime < STALE_UPDATE_SECONDS:
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        f_b, r_n = _safe_rmtree(entry.path)
                        freed_bytes += f_b
                        removed_files += r_n
                    elif entry.is_file(follow_symlinks=False):
                        freed = _safe_remove_file(entry.path)
                        if freed or not os.path.exists(entry.path):
                            freed_bytes += freed
                            removed_files += 1
                except OSError:
                    pass

    # 3) Rotate / cap oversized logs across cache, parent, and extra dirs.
    for d in scan_dirs:
        for log_name in LOG_NAMES:
            log_path = os.path.join(d, log_name)
            freed, rotated = prune_log_file(log_path, MAX_LOG_BYTES)
            if rotated:
                freed_bytes += freed
                rotated_logs += 1

    # 4) Prune stale face reference crops ONLY when we have a non-empty synced ID set.
    if active_face_ids and os.path.isdir(images_dir):
        valid = {str(fid) for fid in active_face_ids if fid}
        if valid:
            try:
                for entry in os.scandir(images_dir):
                    try:
                        if not entry.is_file(follow_symlinks=False):
                            continue
                        if entry.name.lower().endswith(".tmp"):
                            continue
                        stem = os.path.splitext(entry.name)[0]
                        if stem not in valid:
                            freed = _safe_remove_file(entry.path)
                            if freed or not os.path.exists(entry.path):
                                freed_bytes += freed
                                removed_files += 1
                    except OSError:
                        pass
            except OSError:
                pass

    # 5) Bound voice cache size (<= 50 MB oldest-first; aggressive age/critical prune).
    vdir = voice_dir or default_voice_dir()
    if os.path.isdir(vdir):
        clips: list[tuple[float, int, str]] = []
        try:
            for entry in os.scandir(vdir):
                try:
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    if not entry.name.lower().endswith((".mp3", ".wav")):
                        continue
                    st = entry.stat(follow_symlinks=False)
                    clips.append((st.st_mtime, st.st_size, entry.path))
                except OSError:
                    pass
        except OSError:
            pass
        clips.sort(key=lambda item: item[0])  # oldest first
        critical_now = free_before is not None and free_before < CRITICAL_FREE_MB
        remaining: list[tuple[float, int, str]] = []
        total_voice = 0
        for mtime, size, path in clips:
            if critical_now or (aggressive and now - mtime > AGGRESSIVE_VOICE_AGE_SECONDS):
                freed = _safe_remove_file(path)
                if freed or not os.path.exists(path):
                    freed_bytes += freed
                    removed_files += 1
                    continue
            remaining.append((mtime, size, path))
            total_voice += size
        for _mtime, size, path in remaining:
            if total_voice <= MAX_VOICE_CACHE_BYTES:
                break
            freed = _safe_remove_file(path)
            if freed or not os.path.exists(path):
                freed_bytes += freed
                removed_files += 1
                total_voice -= size

    # 6) Aggressive cleanup when disk free < 3 GB.
    if aggressive:
        win_temp = os.path.join(os.environ.get("LOCALAPPDATA", ""), "Temp") if os.name == "nt" else ""
        agg_dirs = _unique_dirs([temp_dir, win_temp or None])
        win_temp_norm = os.path.normcase(os.path.abspath(win_temp)) if win_temp else ""
        for d in agg_dirs:
            is_win_temp = bool(win_temp_norm) and os.path.normcase(d) == win_temp_norm
            try:
                entries = list(os.scandir(d))
            except OSError:
                continue
            for entry in entries:
                try:
                    if _is_sacred(entry.path):
                        continue
                    name_low = entry.name.lower()
                    is_fg = name_low.startswith(("facegate", "fg-")) or name_low == ".update-stage"
                    st = entry.stat(follow_symlinks=False)
                    age = now - st.st_mtime
                    if is_fg and age >= STALE_TMP_SECONDS:
                        if entry.is_dir(follow_symlinks=False):
                            f_b, r_n = _safe_rmtree(entry.path)
                            freed_bytes += f_b
                            removed_files += r_n
                        elif entry.is_file(follow_symlinks=False):
                            freed = _safe_remove_file(entry.path)
                            if freed or not os.path.exists(entry.path):
                                freed_bytes += freed
                                removed_files += 1
                    elif is_win_temp and age >= AGGRESSIVE_TEMP_AGE_SECONDS and entry.is_file(follow_symlinks=False):
                        freed = _safe_remove_file(entry.path)
                        if freed or not os.path.exists(entry.path):
                            freed_bytes += freed
                            removed_files += 1
                except OSError:
                    pass

    free_after = disk_free_mb(cache_dir)
    return {
        "freed_bytes": freed_bytes,
        "removed_files": removed_files,
        "rotated_logs": rotated_logs,
        "disk_free_mb": free_after,
        "level": disk_level(free_after),
    }

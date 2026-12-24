"""
Power saving helpers for the FaceGate kiosk PC.

Everything here is best-effort: the kiosk must keep scanning faces even when
the machine refuses to blank its screen or is not allowed to power off.

Supported actions
  screen_off / screen_on   blank or wake the monitor
  sleep                    suspend the machine (wakes on key press / Wake-on-LAN)
  shutdown                 power the machine off
"""

from __future__ import annotations

import os
import platform
import subprocess
import threading
import time

IS_WINDOWS = platform.system().lower().startswith("win")

_state: dict[str, object] = {
    "screen_off": False,
    "last_action": None,
    "last_action_at": None,
    "last_error": None,
    "pending": None,  # {"action": "shutdown", "at": epoch}
}
_lock = threading.Lock()
_presence_at: float | None = None


def presence_active() -> bool:
    """Keep the scan screen visible briefly while someone is at the camera."""
    with _lock:
        return _presence_at is not None and time.monotonic() - _presence_at < 15


def note_presence() -> None:
    """A detected face wakes even a manually requested kiosk screensaver."""
    global _presence_at
    with _lock:
        _presence_at = time.monotonic()
        asleep = bool(_state.get("screen_off"))
    if asleep:
        screen_on()

_NO_WINDOW = 0x08000000 if IS_WINDOWS else 0


def _run(cmd: list[str]) -> bool:
    try:
        done = subprocess.run(
            cmd,
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            creationflags=_NO_WINDOW,
            timeout=15,
        )
        if done.returncode != 0:
            detail = (done.stderr or "").strip().replace("\r", " ").replace("\n", " ")[:180]
            with _lock:
                _state["last_error"] = f"{os.path.basename(cmd[0])} exited {done.returncode}" + (f": {detail}" if detail else "")
            return False
        return True
    except Exception as exc:  # noqa: BLE001
        with _lock:
            _state["last_error"] = f"{os.path.basename(cmd[0])}: {exc}"
        return False


def _clear_execution_state() -> None:
    if not IS_WINDOWS:
        return
    try:
        import ctypes
        # ES_CONTINUOUS clears display/system keep-awake flags set by screen_on().
        ctypes.windll.kernel32.SetThreadExecutionState(0x80000000)
    except Exception:  # noqa: BLE001
        pass


def _enable_shutdown_privilege() -> tuple[bool, int]:
    """Enable SeShutdownPrivilege on this process token without requiring pywin32."""
    import ctypes
    from ctypes import wintypes

    TOKEN_ADJUST_PRIVILEGES = 0x0020
    TOKEN_QUERY = 0x0008
    SE_PRIVILEGE_ENABLED = 0x00000002
    ERROR_NOT_ALL_ASSIGNED = 1300

    class _LUID(ctypes.Structure):
        _fields_ = [("LowPart", wintypes.DWORD), ("HighPart", wintypes.LONG)]

    class _LUID_AND_ATTRIBUTES(ctypes.Structure):
        _fields_ = [("Luid", _LUID), ("Attributes", wintypes.DWORD)]

    class _TOKEN_PRIVILEGES(ctypes.Structure):
        _fields_ = [("PrivilegeCount", wintypes.DWORD), ("Privileges", _LUID_AND_ATTRIBUTES * 1)]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    advapi32.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
    advapi32.OpenProcessToken.restype = wintypes.BOOL
    advapi32.LookupPrivilegeValueW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR, ctypes.POINTER(_LUID)]
    advapi32.LookupPrivilegeValueW.restype = wintypes.BOOL
    advapi32.AdjustTokenPrivileges.argtypes = [
        wintypes.HANDLE, wintypes.BOOL, ctypes.POINTER(_TOKEN_PRIVILEGES),
        wintypes.DWORD, ctypes.c_void_p, ctypes.c_void_p,
    ]
    advapi32.AdjustTokenPrivileges.restype = wintypes.BOOL

    token = wintypes.HANDLE()
    if not advapi32.OpenProcessToken(kernel32.GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, ctypes.byref(token)):
        return False, ctypes.get_last_error()
    try:
        luid = _LUID()
        if not advapi32.LookupPrivilegeValueW(None, "SeShutdownPrivilege", ctypes.byref(luid)):
            return False, ctypes.get_last_error()
        tp = _TOKEN_PRIVILEGES()
        tp.PrivilegeCount = 1
        tp.Privileges[0].Luid = luid
        tp.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED
        ctypes.set_last_error(0)
        if not advapi32.AdjustTokenPrivileges(token, False, ctypes.byref(tp), 0, None, None):
            return False, ctypes.get_last_error()
        err = ctypes.get_last_error()
        if err == ERROR_NOT_ALL_ASSIGNED:
            return False, err
        return True, 0
    finally:
        kernel32.CloseHandle(token)


def _windows_sleep() -> bool:
    import ctypes

    _clear_execution_state()
    priv_ok, priv_err = _enable_shutdown_privilege()
    if not priv_ok:
        with _lock:
            _state["last_error"] = f"SeShutdownPrivilege denied (winerr={priv_err})"
        return False
    try:
        powrprof = ctypes.WinDLL("powrprof", use_last_error=True)
        powrprof.SetSuspendState.argtypes = [ctypes.c_bool, ctypes.c_bool, ctypes.c_bool]
        powrprof.SetSuspendState.restype = ctypes.c_bool
        ctypes.set_last_error(0)
        # Call Win32 directly instead of rundll32 (which ignores return value and mis-passes args).
        if not powrprof.SetSuspendState(False, False, False):
            err = ctypes.get_last_error()
            with _lock:
                _state["last_error"] = f"SetSuspendState failed (winerr={err})"
            return False
        return True
    except Exception as exc:  # noqa: BLE001
        with _lock:
            _state["last_error"] = f"SetSuspendState: {exc}"
        return False


def _windows_shutdown_exe() -> str:
    candidate = os.path.join(os.environ.get("SystemRoot") or r"C:\Windows", "System32", "shutdown.exe")
    return candidate if os.path.exists(candidate) else "shutdown"


def _remember(action: str, ok: bool) -> bool:
    with _lock:
        _state["last_action"] = action
        _state["last_action_at"] = time.time()
        if ok:
            _state["last_error"] = None
    return ok


def screen_off(manual: bool = True) -> bool:
    """Show the FaceGate idle screen (media + attendance) instead of the OS.

    Turning the monitor off through Windows on tablets with Modern Standby
    (HP Pavilion x2 and similar) locks the session and stops the camera, and
    it cannot be woken remotely. The kiosk screen polls /power/status and
    shows its own idle screen while this flag is set.
    """
    with _lock:
        _state["screen_off"] = True
        _state["manual"] = bool(manual)
    return _remember("screen_off", True)


def screen_on() -> bool:
    """Leave the FaceGate idle screen and return to scanning."""
    with _lock:
        _state["screen_off"] = False
        _state["manual"] = False
    if IS_WINDOWS:
        try:  # wake the display if Windows dimmed it on its own
            import ctypes
            ctypes.windll.kernel32.SetThreadExecutionState(0x80000000 | 0x00000002 | 0x00000001)
            ctypes.windll.user32.mouse_event(1, 1, 0, 0, 0)
            ctypes.windll.user32.mouse_event(1, -1, 0, 0, 0)
        except Exception:  # noqa: BLE001
            pass
    else:
        _run(["xset", "dpms", "force", "on"])
    return _remember("screen_on", True)


def wake_lan(mac: str, broadcast: str = "255.255.255.255", port: int = 9) -> bool:
    """Send a Wake-on-LAN magic packet.

    Works from any machine that shares the LAN with the sleeping kiosk, and from
    the internet when the school router forwards this UDP port to the kiosk
    (Wake-on-WAN).
    """
    import socket

    clean = "".join(ch for ch in str(mac or "") if ch in "0123456789abcdefABCDEF")
    if len(clean) != 12:
        with _lock:
            _state["last_error"] = f"bad mac: {mac}"
        return False
    packet = b"\xff" * 6 + bytes.fromhex(clean) * 16
    ok = False
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            sock.sendto(packet, (broadcast or "255.255.255.255", int(port or 9)))
            # Port 7 is the other common WoL port; harmless to try both.
            try:
                sock.sendto(packet, (broadcast or "255.255.255.255", 7))
            except Exception:  # noqa: BLE001
                pass
        ok = True
    except Exception as exc:  # noqa: BLE001
        with _lock:
            _state["last_error"] = str(exc)
    return _remember("wake_lan", ok)


def sleep_machine() -> bool:
    if IS_WINDOWS:
        ok = _windows_sleep()
    else:
        ok = _run(["systemctl", "suspend"])
    return _remember("sleep", ok)


def shutdown_machine() -> bool:
    if IS_WINDOWS:
        _clear_execution_state()
        ok = _run([_windows_shutdown_exe(), "/s", "/t", "5", "/f"])
    else:
        ok = _run(["systemctl", "poweroff"]) or _run(["shutdown", "-h", "now"])
    return _remember("shutdown", ok)


def cancel_shutdown() -> bool:
    """Abort a countdown, including one already handed to the OS."""
    with _lock:
        _state["pending"] = None
    if IS_WINDOWS:
        _run([_windows_shutdown_exe(), "/a"])
    else:
        _run(["shutdown", "-c"])
    return _remember("cancel", True)


def schedule(action: str, seconds: int) -> None:
    """Start a visible countdown before sleeping or powering off."""
    if action not in ("shutdown", "sleep"):
        return
    with _lock:
        _state["pending"] = {"action": action, "at": time.time() + max(seconds, 0)}


def pending() -> dict | None:
    with _lock:
        value = _state.get("pending")
    return dict(value) if isinstance(value, dict) else None


def tick() -> None:
    """Run a due countdown. Call this from the agent's power loop."""
    item = pending()
    if not item:
        return
    if time.time() < float(item.get("at") or 0):
        return
    with _lock:
        _state["pending"] = None
    action = "sleep" if item.get("action") == "sleep" else "shutdown"
    print(f"[power] executing {action}")
    ok = sleep_machine() if action == "sleep" else shutdown_machine()
    if not ok:
        print(f"[power] {action} failed: {status().get('last_error')}")


def apply(command: str, seconds: int = 60) -> bool:
    """Run one remote command coming from the admin site."""
    if command == "screen_off":
        return screen_off()
    if command == "screen_on":
        return screen_on()
    if command == "cancel":
        return cancel_shutdown()
    if command in ("sleep", "shutdown"):
        schedule(command, seconds)
        return True
    if command == "restart_app":
        # The Electron shell watches this file; touching it asks for a restart.
        try:
            path = os.path.join(os.path.dirname(__file__), ".restart-requested")
            with open(path, "w", encoding="utf-8") as handle:
                handle.write(str(time.time()))
            return _remember("restart_app", True)
        except Exception as exc:  # noqa: BLE001
            with _lock:
                _state["last_error"] = str(exc)
            return False
    return False


def status() -> dict:
    with _lock:
        return {
            "screen_off": bool(_state.get("screen_off")),
            "manual_screen_off": bool(_state.get("manual")),
            "last_action": _state.get("last_action"),
            "last_action_at": _state.get("last_action_at"),
            "last_error": _state.get("last_error"),
            "pending": dict(_state["pending"]) if isinstance(_state.get("pending"), dict) else None,
            "platform": platform.system(),
        }

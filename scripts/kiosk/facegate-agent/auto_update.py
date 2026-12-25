"""Linux supervisor: verified releases, isolated dependencies and health rollback."""
import hashlib
import io
import json
import os
import fcntl
from pathlib import Path
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone, timedelta
import zipfile
import requests

PROGRAM_FILES = ('.py', '.txt', '.md')
UPDATE_COOLDOWN_OK = 3600
UPDATE_BACKOFF_RETRY = 300

def update_window(now=None):
    now = now or datetime.now(timezone(timedelta(hours=7)))
    return now.hour == 10  # 10:00–10:59 Bangkok, while kiosks are powered on after morning arrival

def _parse_version(value):
    parts = tuple(int(p) for p in str(value).strip().split('.'))
    if not parts:
        raise ValueError('empty version')
    return parts

def newer_version(candidate, current):
    try:
        a, b = _parse_version(candidate), _parse_version(current)
        size = max(len(a), len(b))
        return a + (0,) * (size - len(a)) > b + (0,) * (size - len(b))
    except (ValueError, AttributeError):
        return False

def unpack_verified(body, sha, target):
    expected = str(sha or '').strip().lower()
    if len(expected) != 64 or hashlib.sha256(body).hexdigest() != expected:
        raise ValueError('update checksum mismatch')
    with zipfile.ZipFile(io.BytesIO(body)) as archive:
        if sum(i.file_size for i in archive.infolist()) > 20_000_000:
            raise ValueError('update archive too large')
        for item in archive.infolist():
            parts = item.filename.split('/')
            if len(parts) != 2 or parts[0] != 'facegate-agent' or not parts[1]:
                continue
            name = parts[1]
            if name.startswith('.') or '\\' in name or not name.endswith(PROGRAM_FILES):
                continue
            (target / name).write_bytes(archive.read(item))
    for required in ('agent.py', 'auto_update.py', 'requirements.txt'):
        if not (target / required).is_file():
            raise ValueError('incomplete release')

def ready(port, version):
    try:
        health = requests.get(f'http://127.0.0.1:{port}/health', timeout=3).json()
        return health.get('version') == version and health.get('engine_ready') is True
    except Exception:
        return False

def start(root):
    return subprocess.Popen([str(root / '.venv/bin/python'), str(root / 'agent.py')], cwd=root)

def stop(child):
    child.terminate()
    try:
        child.wait(timeout=20)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()

def install_release(root, stage, child, version):
    """Only program files and the isolated venv change; config/cache/outbox never do."""
    backup = root / '.update-backup'
    if backup.exists():
        shutil.rmtree(backup)
    backup.mkdir()
    old = [p for p in root.iterdir() if p.is_file() and p.name.endswith(PROGRAM_FILES)]
    for file in old:
        shutil.copy2(file, backup / file.name)
    stop(child)
    shutil.move(str(root / '.venv'), str(backup / '.venv'))
    try:
        shutil.move(str(stage / '.venv'), str(root / '.venv'))
        for file in stage.iterdir():
            if file.is_file() and file.name.endswith(PROGRAM_FILES):
                shutil.copy2(file, root / file.name)
        child = start(root)
        for _ in range(180):
            if child.poll() is not None:
                break
            if ready(os.environ.get('FACEGATE_PORT', '8899'), version):
                return child, True
            time.sleep(1)
        stop(child)
        raise RuntimeError('new release did not become ready')
    except Exception:
        for file in root.iterdir():
            if file.is_file() and file.name.endswith(PROGRAM_FILES):
                file.unlink()
        shutil.rmtree(root / '.venv', ignore_errors=True)
        if (backup / '.venv').exists():
            shutil.move(str(backup / '.venv'), str(root / '.venv'))
        for file in backup.iterdir():
            if file.is_file():
                shutil.copy2(file, root / file.name)
        print('[update] rolled back to previous release', flush=True)
        return start(root), False

def install(root, stage, child, version):
    return install_release(root, stage, child, version)[0]

def main():
    import disk_guard
    from cloud_config import cloud_api_url
    root = Path(__file__).resolve().parent
    child = start(root)
    next_check = 0.0
    cache = Path(os.environ.get('FACEGATE_CACHE_DIR', str(Path.home() / '.local/share/FaceGate/cache')))
    marker = cache / 'installed-release.sha256'
    blocked = cache / 'failed-release.sha256'
    stage = root / '.update-stage'
    try:
        while True:
            if child.poll() is not None:
                time.sleep(5)
                child = start(root)
            if update_window() and time.time() >= next_check and os.environ.get('FACEGATE_AUTO_UPDATE', '1') != '0':
                # Short retry backoff for deferred/transient errors; long cooldown only after clean check/install.
                next_check = time.time() + UPDATE_BACKOFF_RETRY
                try:
                    endpoint = cloud_api_url(os.environ.get('FACEGATE_CLOUD_URL'))
                    response = requests.post(endpoint + '/kiosk-api/update-release', headers={'x-device-key': os.environ.get('FACEGATE_DEVICE_KEY', '')}, json={'platform': 'linux'}, timeout=30)
                    response.raise_for_status()
                    release = response.json()
                    sha = str(release['sha256']).strip().lower()
                    if any(p.exists() and p.read_text().strip().lower() == sha for p in (marker, blocked)):
                        next_check = time.time() + UPDATE_COOLDOWN_OK
                        continue
                    health = requests.get('http://127.0.0.1:' + os.environ.get('FACEGATE_PORT', '8899') + '/health', timeout=5).json()
                    if not newer_version(release['version'], health.get('version')):
                        next_check = time.time() + UPDATE_COOLDOWN_OK
                        continue
                    if not release.get('enabled'):
                        next_check = time.time() + UPDATE_COOLDOWN_OK
                        continue
                    if health.get('presence_active') or health.get('pending_uploads'):
                        continue
                    cleanup = disk_guard.run_disk_cleanup(str(cache), extra_dirs=[str(root)], update_active=True)
                    free_mb = cleanup.get('disk_free_mb')
                    if free_mb is not None and free_mb < disk_guard.CRITICAL_FREE_MB:
                        print(f'[update] skipped: low disk space ({free_mb} MB)', flush=True)
                        continue
                    download = requests.get(release['url'], timeout=180)
                    download.raise_for_status()
                    try:
                        shutil.rmtree(stage, ignore_errors=True)
                        stage.mkdir()
                        unpack_verified(download.content, sha, stage)
                        subprocess.run([sys.executable, '-m', 'venv', '--system-site-packages', str(stage / '.venv')], check=True, timeout=120)
                        subprocess.run([str(stage / '.venv/bin/python'), '-m', 'pip', 'install', '-r', str(stage / 'requirements.txt'), 'pywebview>=5,<6'], check=True, timeout=600)
                        # Recheck the queue after preparation, before stopping scanning.
                        health = requests.get('http://127.0.0.1:' + os.environ.get('FACEGATE_PORT', '8899') + '/health', timeout=5).json()
                        if not update_window() or health.get('presence_active') or health.get('pending_uploads'):
                            continue
                        child, installed = install_release(root, stage, child, release['version'])
                        cache.mkdir(parents=True, exist_ok=True)
                        (marker if installed else blocked).write_text(sha)
                        next_check = time.time() + UPDATE_COOLDOWN_OK
                    finally:
                        shutil.rmtree(stage, ignore_errors=True)
                except Exception as exc:
                    print('[update] failed:', type(exc).__name__, str(exc)[:200], flush=True)
            time.sleep(10)
    finally:
        stop(child)

if __name__ == '__main__':
    with open(Path(__file__).resolve().parent / '.update.lock', 'w') as guard:
        try:
            fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit(0)
        main()
"""Durable scan queue, compatible with existing outbox.jsonl files."""
import json
import os
import threading
import time
from collections import Counter


class ScanOutbox:
    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        self.flush_lock = threading.Lock()
        self.last_error = None
        self.last_uploaded_at = None

    def _lines(self):
        try:
            with open(self.path, encoding="utf-8") as stream:
                return [line for line in stream if line.strip()]
        except FileNotFoundError:
            return []

    def count(self):
        with self.lock:
            return len(self._lines())

    def append(self, payload):
        line = json.dumps(payload, ensure_ascii=False) + "\n"
        with self.lock:
            os.makedirs(os.path.dirname(os.path.abspath(self.path)), exist_ok=True)
            with open(self.path, "a", encoding="utf-8") as stream:
                stream.write(line)
                stream.flush()
                os.fsync(stream.fileno())

    def flush(self, send):
        if not self.flush_lock.acquire(blocking=False):
            return
        try:
            with self.lock:
                lines = self._lines()
            confirmed = Counter()
            quarantined = Counter()
            corrupt_lines = []
            review_error = None
            network_error = None
            for line in lines:
                try:
                    payload = json.loads(line)
                    if not isinstance(payload, dict):
                        raise ValueError("Scan entry must be a JSON object")
                except (json.JSONDecodeError, ValueError):
                    corrupt_lines.append(line if line.endswith("\n") else line + "\n")
                    quarantined[line] += 1
                    review_error = "Corrupt scan line quarantined to outbox.corrupt.jsonl; manual review required"
                    continue
                if not payload.get("scanned_at"):
                    review_error = "Pending scan has no original timestamp; manual review required"
                    continue  # Retain unresolved evidence, but do not block later valid scans.
                try:
                    reply = send(payload)
                    if reply.get("result") not in ("ok", "duplicate"):
                        raise RuntimeError(reply.get("message") or "Cloud did not confirm attendance")
                    confirmed[line] += 1
                    self.last_error = None
                    self.last_uploaded_at = time.time()
                except Exception as exc:
                    network_error = str(exc)
                    self.last_error = network_error
                    # Keep ordering and avoid hammering an unavailable server.
                    break
            if confirmed or quarantined:
                with self.lock:
                    if corrupt_lines:
                        corrupt_path = os.path.join(
                            os.path.dirname(os.path.abspath(self.path)),
                            "outbox.corrupt.jsonl",
                        )
                        os.makedirs(os.path.dirname(corrupt_path), exist_ok=True)
                        with open(corrupt_path, "a", encoding="utf-8") as stream:
                            stream.writelines(corrupt_lines)
                            stream.flush()
                            os.fsync(stream.fileno())
                    to_remove = confirmed + quarantined
                    remaining = []
                    for line in self._lines():
                        if to_remove[line]:
                            to_remove[line] -= 1
                        else:
                            remaining.append(line)
                    with open(self.path + ".tmp", "w", encoding="utf-8") as stream:
                        stream.writelines(remaining)
                        stream.flush()
                        os.fsync(stream.fileno())
                    os.replace(self.path + ".tmp", self.path)
            if review_error and not network_error:
                self.last_error = review_error
        finally:
            self.flush_lock.release()
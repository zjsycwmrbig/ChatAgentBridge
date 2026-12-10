"""Minimal Python client for relay-term HTTP API (zero third-party dependencies)."""

import json
import os
import sys
import urllib.parse
import urllib.request


class RelayClient:
    def __init__(self, relay_url: str, token: str):
        self.relay_url = relay_url.rstrip("/")
        self.token = token

    def _headers(self, extra=None):
        headers = {
            "Authorization": f"Bearer {self.token}",
            "User-Agent": "relay-term-python-client/1.0",
        }
        if extra:
            headers.update(extra)
        return headers

    def info(self) -> dict:
        req = urllib.request.Request(f"{self.relay_url}/info", headers=self._headers())
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def exec(self, cmd: str, cwd: str | None = None, timeout_ms: int = 60000) -> dict:
        payload = {"cmd": cmd, "timeoutMs": timeout_ms}
        if cwd:
            payload["cwd"] = cwd
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            f"{self.relay_url}/exec",
            data=data,
            headers=self._headers({"Content-Type": "application/json"}),
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout_ms / 1000 + 10) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def read_file(self, path: str) -> bytes:
        qs = urllib.parse.urlencode({"path": path})
        req = urllib.request.Request(f"{self.relay_url}/file?{qs}", headers=self._headers())
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.read()

    def write_file(self, path: str, content: bytes | str) -> dict:
        if isinstance(content, str):
            content = content.encode("utf-8")
        qs = urllib.parse.urlencode({"path": path})
        req = urllib.request.Request(
            f"{self.relay_url}/file?{qs}",
            data=content,
            headers=self._headers({"Content-Type": "application/octet-stream"}),
            method="PUT",
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))


if __name__ == "__main__":
    relay = os.environ.get("RELAY_URL", "http://127.0.0.1:8080")
    token = os.environ.get("TUNNEL_TOKEN")
    if not token:
        print("用法: RELAY_URL=http://... TUNNEL_TOKEN=rt_xxx python3 client.py", file=sys.stderr)
        sys.exit(1)

    client = RelayClient(relay, token)
    print("Host info:", client.info())
    print("Exec pwd:", client.exec("pwd"))

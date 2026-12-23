#!/usr/bin/env python3
"""Aquicast v1 CLI probe & benchmark client (Python 3 stdlib only)."""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import select
import socket
import ssl
import struct
import sys
import time
import urllib.parse

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
HEADER_FMT = ">BBHIIIQ"
HEADER_SIZE = struct.calcsize(HEADER_FMT)
FRAME_CONFIG, FRAME_KEY, FRAME_DELTA = 1, 2, 3
FLAG_DISCONTINUITY = 0x01


def pack_video_header(
    frame_type: int, flags: int, stream_id: int, seq: int,
    layout_epoch: int, enc_lat_us: int, pts_us: int,
) -> bytes:
    return struct.pack(HEADER_FMT, frame_type, flags, stream_id, seq, layout_epoch, enc_lat_us, pts_us)


def unpack_video_header(data: bytes) -> dict:
    if len(data) < HEADER_SIZE:
        raise ValueError(f"video packet too short: {len(data)} < {HEADER_SIZE}")
    t, fl, sid, seq, ep, lat, pts = struct.unpack_from(HEADER_FMT, data, 0)
    return {
        "type": t, "flags": fl, "streamId": sid, "seq": seq,
        "layoutEpoch": ep, "encLatUs": lat, "ptsUs": pts,
    }


def pct(vals: list[float], p: float) -> float:
    if not vals:
        return 0.0
    s = sorted(vals)
    idx = min(len(s) - 1, max(0, int(round((len(s) - 1) * p))))
    return round(s[idx], 2)


def summarize_samples(vals: list[float]) -> dict:
    if not vals:
        return {"count": 0, "min": 0, "p50": 0, "p95": 0, "max": 0}
    return {
        "count": len(vals),
        "min": round(min(vals), 2),
        "p50": pct(vals, 0.50),
        "p95": pct(vals, 0.95),
        "max": round(max(vals), 2),
    }


class WsClient:
    """Minimal RFC 6455 WebSocket client using stdlib sockets."""

    def __init__(self, url: str, origin: str | None = None, timeout: float = 5.0):
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme not in ("ws", "wss"):
            raise ValueError(f"unsupported scheme: {parsed.scheme}")
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or (443 if parsed.scheme == "wss" else 80)
        path = parsed.path or "/ws"
        if parsed.query:
            path += "?" + parsed.query
        host_hdr = f"{host}:{port}" if parsed.port else host

        sock = socket.create_connection((host, port), timeout=timeout)
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        if parsed.scheme == "wss":
            sock = ssl.create_default_context().wrap_socket(sock, server_hostname=host)
        self.sock = sock
        self._buf = bytearray()
        self.close_code = 0
        self.close_reason = ""

        key = base64.b64encode(os.urandom(16)).decode("ascii")
        hdrs = [
            f"GET {path} HTTP/1.1",
            f"Host: {host_hdr}",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Key: {key}",
            "Sec-WebSocket-Version: 13",
        ]
        if origin is not None:
            hdrs.append(f"Origin: {origin}")
        self.sock.sendall(("\r\n".join(hdrs) + "\r\n\r\n").encode("ascii"))

        while b"\r\n\r\n" not in self._buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError("EOF during WebSocket handshake")
            self._buf.extend(chunk)
        idx = self._buf.index(b"\r\n\r\n")
        head = bytes(self._buf[:idx]).decode("latin-1")
        del self._buf[:idx + 4]

        lines = head.split("\r\n")
        if " 101 " not in lines[0]:
            raise ConnectionError(f"WS upgrade rejected: {lines[0]}")
        resp_hdrs = {k.lower(): v.strip() for line in lines[1:] if ":" in line for k, v in [line.split(":", 1)]}
        expected = base64.b64encode(hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")
        if resp_hdrs.get("sec-websocket-accept") != expected:
            raise ConnectionError("invalid Sec-WebSocket-Accept")

    def _read_exact(self, n: int) -> bytes:
        while len(self._buf) < n:
            chunk = self.sock.recv(max(4096, n - len(self._buf)))
            if not chunk:
                raise EOFError("socket closed")
            self._buf.extend(chunk)
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    def send_frame(self, opcode: int, payload: bytes) -> None:
        mask = os.urandom(4)
        n = len(payload)
        hdr = bytearray([0x80 | opcode])
        if n < 126:
            hdr.append(0x80 | n)
        elif n < 65536:
            hdr.append(0x80 | 126)
            hdr.extend(struct.pack("!H", n))
        else:
            hdr.append(0x80 | 127)
            hdr.extend(struct.pack("!Q", n))
        hdr.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        self.sock.sendall(bytes(hdr) + masked)

    def send_json(self, obj: dict) -> None:
        self.send_frame(0x1, json.dumps(obj, separators=(",", ":")).encode("utf-8"))

    def recv_frame(self, timeout: float) -> tuple[int, bytes] | None:
        if not self._buf:
            r, _, _ = select.select([self.sock], [], [], max(0.0, timeout))
            if not r:
                return None
        b0, b1 = self._read_exact(2)
        opcode = b0 & 0x0F
        masked = bool(b1 & 0x80)
        length = b1 & 0x7F
        if length == 126:
            length = struct.unpack("!H", self._read_exact(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", self._read_exact(8))[0]
        mask = self._read_exact(4) if masked else b""
        payload = self._read_exact(length)
        if masked:
            payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        if opcode == 0x9:
            self.send_frame(0xA, payload)
            return (0x9, payload)
        if opcode == 0x8:
            if len(payload) >= 2:
                self.close_code = struct.unpack("!H", payload[:2])[0]
                self.close_reason = payload[2:].decode("utf-8", errors="replace")
            return (0x8, payload)
        return (opcode, payload)

    def close(self, code: int = 1000) -> None:
        try:
            self.send_frame(0x8, struct.pack("!H", code))
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass


def extract_token(url: str, cli_token: str | None) -> str:
    if cli_token:
        return cli_token
    frag = urllib.parse.urlparse(url).fragment
    for part in frag.split("&"):
        if part.startswith("token="):
            return urllib.parse.unquote(part[6:])
    return ""


def parse_args(argv: list[str]) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Aquicast v1 WebSocket smoke probe & benchmark")
    ap.add_argument("--url", default="ws://127.0.0.1:18765/ws", help="WebSocket URL (supports #token=)")
    ap.add_argument("--token", default=None, help="Auth token (overrides #token= fragment)")
    ap.add_argument("--origin", default=None, help="Optional Origin header for CSWSH testing")
    ap.add_argument("--profiles", default="atlas-hevc,atlas-h264", help="Comma-separated profiles")
    ap.add_argument("--duration", type=float, default=5.0, help="Benchmark duration in seconds")
    ap.add_argument("--idle-check", action="store_true", help="Fail if any video frames arrive")
    ap.add_argument("--resize", default=None, help="Send win_ctrl resize WxH (e.g. 1200x800)")
    ap.add_argument("--key", default=None, help="Send evdev key code(s) down+up (e.g. 30 or 30,28)")
    ap.add_argument("--pointer", default=None, help="Send pointer move+down+up at X,Y (e.g. 320,140)")
    return ap.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    token = extract_token(args.url, args.token)
    profiles = [p.strip() for p in args.profiles.split(",") if p.strip()]

    summary: dict = {
        "ok": False,
        "url": args.url.split("#")[0],
        "durationSec": args.duration,
        "closeCode": 0,
        "closeReason": "",
        "errors": [],
        "serverHello": None,
        "layout": {"count": 0, "latestEpoch": 0, "streams": [], "tiles": []},
        "video": {
            "totalFrames": 0, "config": 0, "key": 0, "delta": 0,
            "discontinuities": 0, "seqGaps": 0, "totalBytes": 0,
            "fps": 0.0, "kbps": 0.0, "encLatUs": {},
        },
        "rttMs": {},
        "serverStats": None,
        "actionsSent": [],
        "idleCheck": {"enabled": args.idle_check, "passed": True},
    }

    try:
        ws = WsClient(args.url, origin=args.origin)
    except Exception as exc:
        summary["errors"].append(f"connect: {exc}")
        print(json.dumps(summary, indent=2))
        return 1

    enc_lats: list[float] = []
    rtts: list[float] = []
    last_seq: dict[int, int] = {}
    actions_done = False

    def run_actions(win_id: int) -> None:
        nonlocal actions_done
        if actions_done:
            return
        actions_done = True
        ts = int(time.monotonic() * 1000) & 0x7FFFFFFF
        if args.resize:
            w_s, h_s = args.resize.lower().split("x", 1)
            ws.send_json({"t": "win_ctrl", "winId": win_id, "op": "resize", "w": int(w_s), "h": int(h_s), "scale": 1.0})
            summary["actionsSent"].append({"op": "resize", "winId": win_id, "w": int(w_s), "h": int(h_s)})
        if args.pointer:
            x_s, y_s = args.pointer.split(",", 1)
            x, y = float(x_s), float(y_s)
            ws.send_json({"t": "pointer", "winId": win_id, "op": "move", "x": x, "y": y, "btn": 0, "src": "mouse", "ts": ts})
            ws.send_json({"t": "pointer", "winId": win_id, "op": "down", "x": x, "y": y, "btn": 272, "src": "mouse", "ts": ts + 1})
            ws.send_json({"t": "pointer", "winId": win_id, "op": "up", "x": x, "y": y, "btn": 272, "src": "mouse", "ts": ts + 2})
            summary["actionsSent"].append({"op": "pointer", "winId": win_id, "x": x, "y": y})
        if args.key:
            for code_s in args.key.split(","):
                code = int(code_s.strip())
                ws.send_json({"t": "key", "winId": win_id, "code": code, "down": True, "mods": 0, "locked": 0, "ts": ts})
                ws.send_json({"t": "key", "winId": win_id, "code": code, "down": False, "mods": 0, "locked": 0, "ts": ts + 5})
                summary["actionsSent"].append({"op": "key", "winId": win_id, "code": code})

    started = time.monotonic()
    last_ping = 0.0
    deadline = started + max(0.1, args.duration)
    auth_deadline = started + 3.0

    try:
        ws.send_json({
            "t": "client_hello", "v": 1, "auth": token, "profiles": profiles,
            "maxStreams": 4, "maxTexSize": 4096, "maxFps": 60,
        })

        while True:
            now = time.monotonic()
            if summary["serverHello"] is None and now >= auth_deadline:
                summary["errors"].append("auth timeout (3000ms)")
                break
            if now >= deadline:
                break
            if summary["serverHello"] is not None and now - last_ping >= 2.0:
                ws.send_json({"t": "ping", "t0": int(time.time() * 1000)})
                last_ping = now
                if not actions_done and (args.resize or args.key or args.pointer) and (now - started) > 0.5:
                    tiles = summary["layout"]["tiles"]
                    run_actions(tiles[0]["winId"] if tiles else 1)

            wait = min(0.1, max(0.0, deadline - now))
            try:
                frame = ws.recv_frame(wait)
            except EOFError:
                summary["errors"].append("connection closed by peer")
                break
            if frame is None:
                continue
            opcode, payload = frame
            if opcode == 0x8:
                summary["closeCode"] = ws.close_code
                summary["closeReason"] = ws.close_reason
                break
            if opcode == 0x1:
                msg = json.loads(payload.decode("utf-8"))
                t = msg.get("t")
                if t == "server_hello":
                    summary["serverHello"] = {
                        "v": msg.get("v"),
                        "profile": msg.get("profile"),
                        "emitter": msg.get("emitter"),
                        "features": msg.get("features", []),
                    }
                    ws.send_json({"t": "ping", "t0": int(time.time() * 1000)})
                    last_ping = time.monotonic()
                elif t == "error":
                    summary["errors"].append(f"server error {msg.get('code')}: {msg.get('msg')}")
                elif t == "layout":
                    summary["layout"]["count"] += 1
                    summary["layout"]["latestEpoch"] = msg.get("epoch", 0)
                    summary["layout"]["streams"] = msg.get("streams", [])
                    summary["layout"]["tiles"] = msg.get("tiles", [])
                    if not actions_done and (args.resize or args.key or args.pointer) and msg.get("tiles"):
                        run_actions(msg["tiles"][0]["winId"])
                elif t == "ping":
                    ws.send_json({"t": "pong", "t0": msg.get("t0", 0)})
                elif t == "pong":
                    t0 = msg.get("t0")
                    if isinstance(t0, (int, float)):
                        rtts.append(max(0.0, time.time() * 1000.0 - float(t0)))
                    if "stats" in msg:
                        summary["serverStats"] = msg["stats"]
            elif opcode == 0x2:
                hdr = unpack_video_header(payload)
                vid = summary["video"]
                vid["totalBytes"] += len(payload)
                ft = hdr["type"]
                if ft == FRAME_CONFIG:
                    vid["config"] += 1
                else:
                    vid["totalFrames"] += 1
                    if ft == FRAME_KEY:
                        vid["key"] += 1
                    elif ft == FRAME_DELTA:
                        vid["delta"] += 1
                    if hdr["flags"] & FLAG_DISCONTINUITY:
                        vid["discontinuities"] += 1
                    sid, seq = hdr["streamId"], hdr["seq"]
                    if sid in last_seq and seq > last_seq[sid] + 1:
                        vid["seqGaps"] += seq - last_seq[sid] - 1
                    last_seq[sid] = seq
                    if hdr["encLatUs"] > 0:
                        enc_lats.append(float(hdr["encLatUs"]))
    finally:
        ws.close()

    elapsed = max(0.001, time.monotonic() - started)
    vid = summary["video"]
    vid["fps"] = round(vid["totalFrames"] / elapsed, 2)
    vid["kbps"] = round((vid["totalBytes"] * 8.0) / (elapsed * 1000.0), 2)
    vid["encLatUs"] = summarize_samples(enc_lats)
    summary["rttMs"] = summarize_samples(rtts)
    if args.idle_check and vid["totalFrames"] > 0:
        summary["idleCheck"]["passed"] = False
        summary["errors"].append(f"idle-check failed: received {vid['totalFrames']} video frames")

    summary["ok"] = (
        summary["serverHello"] is not None
        and summary["serverHello"].get("v") == 1
        and summary["closeCode"] in (0, 1000)
        and not summary["errors"]
        and summary["idleCheck"]["passed"]
    )
    print(json.dumps(summary, indent=2))
    return 0 if summary["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

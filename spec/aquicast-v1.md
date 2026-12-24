# Aquicast v1 Wire Protocol Specification (Frozen)

Version: `1` (`"v": 1`)  
Status: **Frozen Baseline for M1 (Oronix P2-Lite + Web Client)**

Aquicast v1 is a minimal, emitter-agnostic protocol for streaming individual application windows over a single WebSocket connection. It cleanly decouples **video streams** (`streamId`) from **logical windows** (`winId`) via atomic versioned **`layout`** snapshots, enabling both mobile single-encoder atlases (`atlas-h264`, `atlas-hevc`) and desktop per-window encoders (`per-window-hevc`, `per-window-av1`, `per-window-av1-444`, future `local-surface`) to share one receiver implementation and shader.

---

## 1. Transport, Security & Session Lifecycle

1. **Bearer**: Single RFC 6455 WebSocket connection (`TCP_NODELAY = true`, `SO_SNDBUF <= 262144` on emitter).
   - Default binding is `127.0.0.1` (port `18765`, ephemeral fallback if occupied), natively a browser `[SecureContext]` over USB `adb forward` and headset local loopback with zero TLS certificates.
   - Remote wireless browsers use an HTTPS reverse proxy (e.g., Tailscale `*.ts.net`). Built-in self-signed TLS is out of scope for `v1.0`.
2. **HTTP Endpoints (same origin)**:
   - `GET /` → serves the self-contained Aquicast Web Client (`text/html; charset=utf-8`), with `Cache-Control: no-store` and `Content-Security-Policy: default-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; media-src 'self' blob:;`.
   - `GET /ws` → WebSocket upgrade endpoint.
   - **No query tokens**: Tokens MUST NOT be passed in URL query strings (`?token=`). Browser launch URLs pass tokens in the URL fragment: `http://127.0.0.1:<port>/#token=<32-hex>`. The web client reads `location.hash`, strips it immediately via `history.replaceState`, and submits the token inside the first WebSocket JSON frame (`client_hello.auth`).
3. **Origin & CSWSH Protection (HTTP Upgrade)**:
   - Duplicate `Origin` headers MUST be rejected (`403`).
   - Literal `"null"` `Origin` MUST be rejected (`403`).
   - Absent `Origin` header is allowed (native/CLI clients; still requires `client_hello.auth`).
   - Present `Origin` MUST strictly match the request `Host` header:
     - Loopback mode (default): `Host` MUST be `127.0.0.1:<p>` or `localhost:<p>` (any valid port `<p>` in `1..65535`, supporting cross-port `adb forward`), and `Origin` MUST be `http://<same-host>` or `https://<same-host>`.
     - Proxy/remote mode (explicit opt-in): `Origin` MUST match `https://<same-host>` (or exact `http://<loopback-host>`).
4. **Authentication & Single Active Client**:
   - Client MUST send `client_hello` within **3000 ms** of WebSocket open.
   - Emitter verifies `auth` in constant time against the active 128-bit random hex token (`32` lowercase hex chars).
   - Failure sends `error` and closes with WebSocket close code:
     - `4001`: Auth failed / timeout
     - `4002`: Protocol / version / profile mismatch
     - `4003`: Session superseded by a newly authenticated client (single active client policy; preemption only AFTER the new client passes authentication)
5. **WebSocket Framing Constraints**:
   - Text frames (`opcode 0x1`, `FIN=1`) carry UTF-8 JSON control messages. Maximum payload: `65536` bytes (`262144` bytes for `clipboard`). Fragmented control frames (`FIN=0`) are rejected.
   - Binary frames (`opcode 0x2`, `FIN=1`) carry video access units. Unknown JSON fields MUST be silently ignored for forward compatibility.

---

## 2. Binary Video Frame Format (24-Byte Big-Endian Header)

Every binary WebSocket frame starts with a **24-byte naturally aligned big-endian header** (`struct.pack(">BBHIIIQ", ...)`), immediately followed by raw codec payload bytes (Annex-B NAL units for H.264/HEVC, OBU stream for AV1). B-frames MUST be disabled (`0` B-frames; decode order == presentation order).

| Offset | Size | Type | Field | Semantics |
| :---: | :---: | :---: | :--- | :--- |
| `0` | `1` | `u8` | `type` | `0x01 = CONFIG` (SPS/PPS/VPS, `seq = 0`), `0x02 = KEY` (IDR), `0x03 = DELTA` (P-frame) |
| `1` | `1` | `u8` | `flags` | Bitmask: `0x01 = DISCONTINUITY` (post-drop resync IDR), `0x02 = CONFIG_INLINE` (parameter sets prepended inside payload). Bits `2..7` reserved (`0`). |
| `2` | `2` | `u16` | `streamId` | Stream identifier referenced by `layout.streams[].id` (`1..65535`). |
| `4` | `4` | `u32` | `seq` | Per-stream monotonically increasing video frame sequence (`1, 2, 3, ...`; `0` for `CONFIG`). |
| `8` | `4` | `u32` | `layoutEpoch` | `layout.epoch` active when this frame was composited (`0` for `CONFIG`). |
| `12` | `4` | `u32` | `encLatUs` | Emitter-measured encode latency in microseconds (`encodeDoneMonoUs - submitMonoUs`, `0` if unavailable). |
| `16` | `8` | `u64` | `ptsUs` | Monotonic presentation timestamp in microseconds. Passed to `EncodedVideoChunk.timestamp` and recovered from `VideoFrame.timestamp` to look up `layoutEpoch`. |

### Backpressure, Idle 0 FPS & Fresh IDR Semantics

- **Idle 0 FPS invariant**: When no window submits damage, the emitter emits **0 video frames** (`0 FPS / 0 kbps`).
- **Late-join / Recovery**: Emitters MUST NOT replay stale cached IDR payloads (`FLAG_REPLAY` does not exist). Instead, emitters retain only `<128 B` `CONFIG` (SPS/PPS/VPS), request a sync frame on the encoder, and trigger **one** asynchronous fresh composite of the latest window buffers, emitting a 100% up-to-date `KEY` frame before returning immediately to `0 FPS`.
- **Drop-to-Next-IDR**: Emitters MUST NOT block compositor/encoder loops on slow sockets. Under outbound queue overflow (e.g. `>8` video frames or `>2 MiB`), the emitter drops queued `DELTA` frames for that stream (preserving JSON and `CONFIG`), sets `waitingForKey = true`, requests a sync frame, and resumes sending at the next `KEY` frame with `FLAG_DISCONTINUITY (0x01)` set.

---

## 3. Control Plane: 14 Flat JSON Messages

Every JSON text frame is an object with a string `"t"` discriminator.

### 3.1 Handshake & Error (3)

1. **`client_hello`** (Client → Emitter)
   ```json
   {
     "t": "client_hello",
     "v": 1,
     "auth": "0123456789abcdef0123456789abcdef",
     "profiles": ["atlas-hevc", "atlas-h264"],
     "maxStreams": 4,
     "maxTexSize": 4096,
     "maxFps": 60
   }
   ```
   - `profiles`: ordered preference list. Baseline mandatory profile: `"atlas-h264"`. Recognized profiles: `"atlas-h264"`, `"atlas-hevc"`, `"per-window-hevc"`, `"per-window-av1"`, `"per-window-av1-444"`, `"local-surface"` (reserved).

2. **`server_hello`** (Emitter → Client)
   ```json
   {
     "t": "server_hello",
     "v": 1,
     "profile": "atlas-h264",
     "emitter": "oronix",
     "features": ["ime", "clipboard", "resize", "multi-window"]
   }
   ```
   - `profile`: single negotiated profile selected from `client_hello.profiles`.

3. **`error`** (Bidirectional)
   ```json
   {"t": "error", "code": 4001, "msg": "invalid_auth"}
   ```

### 3.2 Atomic State & Layout (2)

4. **`layout`** (Emitter → Client) — Atomic idempotent snapshot of all active streams and windows.
   ```json
   {
     "t": "layout",
     "epoch": 3,
     "gutter": 64,
     "streams": [
       {"id": 1, "codec": "avc1.640033", "w": 2560, "h": 1440, "fps": 60}
     ],
     "tiles": [
       {
         "winId": 1,
         "streamId": 1,
         "x": 0, "y": 0, "w": 1248, "h": 1440,
         "lw": 1248, "lh": 1440, "scale": 1.0,
         "title": "foot", "appId": "foot",
         "parentWinId": 0, "focused": true, "imeActive": false
       }
     ]
   }
   ```
   - `streams[].codec`: RFC 6381 WebCodecs codec string (e.g. `"avc1.640033"`, `"hvc1.1.6.L123.B0"`, `"av01.0.08M.08"`, or reserved `"local-surface"`).
   - `tiles[]`: `x, y, w, h` are pixel coordinates inside `streamId`'s encoded frame (origin top-left). `lw, lh` are window logical dimensions; `scale` is logical-to-physical scale factor (`scale120 / 120.0`).
   - Streams or windows absent from the new `layout` are treated as closed; newly present ones are opened. Receivers retain the last 8 `layout` snapshots indexed by `epoch`.

5. **`win_meta`** (Emitter → Client) — Lightweight metadata update that does NOT bump `layout.epoch`.
   ```json
   {"t": "win_meta", "winId": 1, "title": "nvim - main.c", "imeActive": true}
   ```

### 3.3 Window Control & Recovery (2)

6. **`win_ctrl`** (Client → Emitter)
   ```json
   {"t": "win_ctrl", "winId": 1, "op": "resize", "w": 1200, "h": 800, "scale": 1.0}
   {"t": "win_ctrl", "winId": 1, "op": "focus", "focused": true}
   {"t": "win_ctrl", "winId": 1, "op": "close"}
   ```
   - `op`: `"resize"` | `"focus"` | `"close"`. Both ends debounce `"resize"` (`150–250 ms`).

7. **`keyframe_req`** (Client → Emitter)
   ```json
   {"t": "keyframe_req", "streamId": 1, "reason": "stall"}
   ```
   - Rate-limited on emitter to `<= 1 / 250 ms` per stream. Triggers fresh sync frame + `nativeStreamResubmitLast()`.

### 3.4 Per-Window Interaction (5)

All input messages carry `winId` and **window-local logical coordinates `(x, y)`** in `[0..lw, 0..lh]`.

8. **`pointer`** (Client → Emitter)
   ```json
   {"t": "pointer", "winId": 1, "op": "move", "x": 320.5, "y": 140.0, "btn": 0, "src": "mouse", "ts": 12345}
   ```
   - `op`: `"move"` | `"down"` | `"up"` | `"leave"` | `"rel"` | `"touch_down"` | `"touch_move"` | `"touch_up"`.
   - `btn`: Linux input button code (`272`=left, `273`=right, `274`=middle, `275`=side, `276`=extra; `0` when unused).
   - `dx`, `dy`: used when `op === "rel"`.
   - `id`: pointer/touch ID for `touch_*`.
   - `src` (optional): `"mouse"` | `"touch"` | `"ray"` (reserved for XR spatial ray).

9. **`wheel`** (Client → Emitter)
   ```json
   {"t": "wheel", "winId": 1, "x": 320.0, "y": 140.0, "dx": 0.0, "dy": 15.0, "discrete": true, "ts": 12345}
   ```
   - `dx`/`dy`: Wayland axis deltas in logical units (positive `dy` = scroll down, positive `dx` = scroll right).

10. **`key`** (Client → Emitter)
    ```json
    {"t": "key", "winId": 1, "code": 30, "down": true, "mods": 0, "locked": 0, "ts": 12345}
    ```
    - `code`: Linux evdev keycode (`KEY_A = 30`, `KEY_ENTER = 28`, etc.).
    - `mods`: XKB depressed modifier bitmask (`1=Shift`, `4=Ctrl`, `8=Alt`, `64=Super`; `-1` to keep current).
    - `locked`: XKB locked modifier bitmask (`2=CapsLock`, `16=NumLock`; `-1` to keep current).
    - On client disconnect or window unfocus, the emitter MUST release all pressed keys to prevent stuck keys.

11. **`ime`** (Client → Emitter)
    ```json
    {"t": "ime", "winId": 1, "commit": "你好", "preedit": "", "cursor": 0, "delBefore": 0, "delAfter": 0}
    ```
    - Maps 1:1 to `zwp_text_input_v3` / `WaylandServer.imeUpdate`.
    - `cursor`: caret offset inside `preedit` in **UTF-8 bytes** (`0..utf8ByteLength(preedit)`), matching `zwp_text_input_v3.set_preedit_string` byte-offset semantics (not UTF-16 code units). Sending `commit: ""`, `preedit: ""`, `cursor: 0` cancels/clears any active preedit.

12. **`clipboard`** (Bidirectional)
    ```json
    {"t": "clipboard", "text": "hello world", "seq": 1}
    ```
    - Plain UTF-8 text only (`<= 262144` bytes). MUST NOT bridge Wayland `zwp_primary_selection_v1`.

### 3.5 Keepalive & Telemetry (2)

13. **`ping`** (Bidirectional)
    ```json
    {"t": "ping", "t0": 1710000000123}
    ```
    - Sent every `2000 ms`; connection considered dead after `8000 ms` without response.

14. **`pong`** (Bidirectional)
    ```json
    {
      "t": "pong",
      "t0": 1710000000123,
      "serverUs": 987654321,
      "stats": {"submitted": 420, "encoded": 420, "dropped": 0, "encLatUs": 15800}
    }
    ```

---

## 4. Unified Tile UV-Inset Rendering Rule

For every decoded `VideoFrame` from stream `S` with texture size `(texW, texH)`:
1. Look up `layoutEpoch` in the stream's 16-entry `ptsUs → layoutEpoch` ring table (matched via `frame.timestamp`); fall back to latest `layout.epoch` if evicted.
2. Fetch the matching `layout` snapshot from the 8-entry epoch ring buffer and find all `tiles` with `tile.streamId === S`.
3. Compute half-pixel inset UV bounds to eliminate YUV 4:2:0 / linear-filter bleeding across atlas gutters:
   ```text
   u0 = (tile.x + 0.5) / texW
   v0 = (tile.y + 0.5) / texH
   u1 = (tile.x + tile.w - 0.5) / texW
   v1 = (tile.y + tile.h - 0.5) / texH
   ```
   - For per-window streams where `tile = (0, 0, texW, texH)`, this exact same formula degenerates to `[0.5/W .. 1 - 0.5/W]`, matching `CLAMP_TO_EDGE` with zero special-casing.
   - Emitters packing atlases MUST align tile origins to 64 px CTU boundaries, leave `gutter = 64` px black separation, and clamp/repeat 2 px border pixels where applicable.

---

## 5. v1.1 / v1.2 / v1.3 Backward-Compatible Extensions

Aquicast v1.1, v1.2, and v1.3 preserve `"v": 1` and the **24-byte binary video header unchanged**, adding optional capability-negotiated extensions for horizontal scrolling column workspaces (Niri-style), dynamic viewport sizing, Mode 3 offscreen culling, an allowlisted remote app launcher, browser Pointer Lock relative mouse capture, browser-to-Linux file drag-and-drop, bidirectional image clipboard, 1-to-N multi-window fan-out, and unified Hyprland-style multi-workspace sessions. Unknown JSON fields and optional capabilities remain safely ignorable by older v1 peers.

### 5.1 Handshake Capabilities & Initial Viewport

1. **`client_hello` optional viewport fields** (Client → Emitter):
   - `"vw"` (`number`, optional): workspace CSS logical width in pixels.
   - `"vh"` (`number`, optional): workspace CSS logical height in pixels.
   - `"dpr"` (`number`, optional): `window.devicePixelRatio` (`> 0`).
2. **`server_hello.features` additions** (Emitter → Client):
   - `"viewport"`: emitter accepts `viewport` messages and dynamically sizes active windows to match the client workspace and column mode.
   - `"active-set"`: emitter supports Mode 3 offscreen culling based on `viewport.visible`.
   - `"launcher"`: emitter exposes the allowlisted remote app launcher messages (`app_list_req` / `app_list` / `app_launch` / `app_launch_ack`).
   - `"pointer-lock"`: emitter advertises per-window pointer lock requests (`layout.tiles[].ptrLocked`, `win_meta.ptrLocked`) and accepts `win_ctrl` `op: "ptr_lock"` notifications plus locked raw relative pointer input.
   - `"file-drop"`: emitter accepts browser-to-Linux file drag-and-drop uploads via `POST /drop`.
   - `"image-clipboard"`: emitter supports bidirectional image clipboard via `POST /clip/image`, `GET /clip/image?seq=<n>`, and the `clipboard_img` WebSocket notification.

### 5.2 Dynamic Viewport & Active-Set Reporting

15. **`viewport`** (Client → Emitter)
    ```json
    {"t": "viewport", "w": 1440, "h": 876, "dpr": 2.0, "cols": 1, "visible": [3]}
    ```
    - `w`, `h`: workspace CSS logical dimensions (`>= 0`).
    - `dpr`: client device pixel ratio (`> 0`).
    - `cols`: active column layout mode — `1` (100% single column) or `2` (50%/50% dual column).
    - `visible`: ordered array of `winId`s currently visible in the viewport (`1` or `2` entries; `[]` when 0 windows are open).
    - Clients debounce viewport updates (`~200 ms` on window resize, `~50 ms` on column scroll / mode / visibility changes) and deduplicate identical `(w, h, dpr, cols, visible)` payloads.

### 5.3 Mode 3 Offscreen Culled Tiles in `layout`

- `layout.tiles[]` MUST continue listing **all** open windows (up to 64) so clients retain complete tab/column ordering and metadata.
- Visible tiles carry `streamId > 0`, `w > 0`, `h > 0`.
- Offscreen culled tiles carry `streamId: 0, x: 0, y: 0, w: 0, h: 0` while preserving `lw`, `lh`, `scale`, `title`, `appId`, `parentWinId`, `focused`, and `imeActive`.
- **Client snapshot invariant**: Receivers MUST NOT clear or resize an offscreen window's `<canvas>` when `streamId === 0 || w < 1 || h < 1`, preserving its last rendered frame as an instant scroll snapshot until a fresh frame arrives.
- When 0 windows are visible, `layout.streams` MAY be empty (`[]`), and clients cleanly close unused decoders.

### 5.4 Allowlisted Remote App Launcher

16. **`app_list_req`** (Client → Emitter)
    ```json
    {"t": "app_list_req"}
    ```
17. **`app_list`** (Emitter → Client)
    ```json
    {
      "t": "app_list",
      "enabled": true,
      "reason": "",
      "apps": [
        {"instId": "debian", "instName": "Debian", "appKey": "foot", "name": "Foot Terminal"}
      ]
    }
    ```
    - `reason` (`string`, optional): may be omitted or `""` when `enabled` is `true`. When `enabled` is `false`, `reason` carries an optional explanation (e.g. `"lan_disabled"`) and `apps` is `[]`.
    - Emitters MAY push an updated `app_list` live whenever launcher availability changes so clients immediately unlock or update the app list without reconnecting.
18. **`app_launch`** (Client → Emitter)
    ```json
    {"t": "app_launch", "instId": "debian", "appKey": "foot"}
    ```
19. **`app_launch_ack`** (Emitter → Client)
    ```json
    {"t": "app_launch_ack", "instId": "debian", "appKey": "foot", "ok": true, "msg": ""}
    ```

### 5.5 Pointer Lock & Relative Pointer Capture (`"pointer-lock"`)

Enables true raw relative mouse input for 3D games and apps that request Wayland pointer lock / relative pointer constraints, without bumping `PROTOCOL_VERSION` (`"v": 1`).

1. **Emitter → Client lock state**:
   - `layout.tiles[].ptrLocked` (`boolean`, optional; defaults to `false` when omitted by older emitters): `true` when the guest window currently requests/holds pointer lock. Preserved on Mode 3 offscreen culled tiles alongside other tile metadata.
   - `win_meta.ptrLocked` (`boolean`, optional): lightweight update that toggles `ptrLocked` for `winId` without bumping `layout.epoch`:
     ```json
     {"t": "win_meta", "winId": 1, "ptrLocked": true}
     ```
2. **Client → Emitter browser lock state (`win_ctrl` `op: "ptr_lock"`)**:
   - Extends `win_ctrl.op` with `"ptr_lock"` and optional boolean `ptrLocked`:
     ```json
     {"t": "win_ctrl", "winId": 1, "op": "ptr_lock", "ptrLocked": true}
     {"t": "win_ctrl", "winId": 1, "op": "ptr_lock", "ptrLocked": false}
     ```
   - Sent with `ptrLocked: true` when the client acquires browser Pointer Lock (`document.pointerLockElement`) on `winId`'s canvas, and `ptrLocked: false` when Pointer Lock exits (`Esc`, tab blur/visibility loss, focus/window switch, modal/drawer open, or window close).
   - Before sending `ptrLocked: false`, the client releases any mouse buttons pressed while locked (via coordinate-less `pointer` `op: "up"`) and all held keys.
3. **Locked input semantics (`pointer` & `wheel` while Pointer Lock is active on `winId`)**:
   - **Relative motion**: clients emit `pointer` with `op: "rel"` carrying raw movement deltas (`dx`, `dy`); zero deltas (`dx === 0 && dy === 0`) are skipped:
     ```json
     {"t": "pointer", "winId": 1, "op": "rel", "dx": 12, "dy": -5, "src": "mouse", "ts": 12345}
     ```
   - **Locked mouse buttons**: clients emit `pointer` with `op: "down"` or `"up"` and **MUST omit `x` and `y`** so the emitter dispatches directly to captured Wayland pointer buttons without warping or modifying pointer view coordinates:
     ```json
     {"t": "pointer", "winId": 1, "op": "down", "btn": 272, "src": "mouse", "ts": 12345}
     {"t": "pointer", "winId": 1, "op": "up", "btn": 272, "src": "mouse", "ts": 12360}
     ```
   - **Locked wheel**: clients emit `wheel` with `"x": 0, "y": 0` (preserving v1 schema compatibility while the emitter skips synthetic hover-move when pointer-locked):
     ```json
     {"t": "wheel", "winId": 1, "x": 0, "y": 0, "dx": 0.0, "dy": 15.0, "discrete": true, "ts": 12370}
     ```
   - **Recapture click swallowing & graceful fallback**: when `ptrLocked` is `true` and browser Pointer Lock is not yet active, a mouse click on the canvas requests Pointer Lock and swallows the matching `pointerdown`/`pointerup` pair so no bogus click leaks to the guest. If the browser denies Pointer Lock (`pointerlockerror` / rejected promise), clients fall back to normal absolute pointer events for that window until the guest re-requests lock or the user triggers manual lock.

### 5.6 File Drop (`"file-drop"`) & Image Clipboard (`"image-clipboard"`)

Transfers binary file drops and clipboard images over same-origin HTTP side-channel endpoints alongside the existing WebSocket control plane, preserving `"v": 1` and keeping large binary payloads off the JSON text frame channel.

#### Common HTTP Side-Channel Security Requirements
All side-channel endpoints (`POST /drop`, `POST /clip/image`, `GET /clip/image`) share strict security invariants:
- **Bearer authentication only**: Clients MUST send `Authorization: Bearer <32-hex-token>`. Tokens MUST NEVER be passed in URL query strings (`?token=`). Emitters verify the token in constant time and reject invalid/missing credentials with `401 Unauthorized`.
- **Origin / Host validation**: Emitters MUST enforce the exact same strict `Origin` / `Host` checks as §1.3 (rejecting duplicate `Origin`, literal `"null"`, or cross-origin requests with `403 Forbidden`).
- **Response hardening headers**: All responses MUST include `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
- **HTTP status codes**: Emitters use standard status codes across side-channel endpoints: `400` (malformed headers/parameters), `401` (missing/invalid Bearer token), `403` (Origin/Host violation), `404` (missing/stale resource or unknown window), `405` (wrong HTTP method), `408` (upload read timeout), `409` (batch/index conflict), `411` (`Content-Length` required), `413` (payload/batch limit exceeded), `415` (unsupported media type), and `429` (rate/concurrency limit exceeded).

#### 1. Browser → Linux File Drop (`POST /drop`)
- **Limits**: maximum `128 MiB` (`134217728` bytes) per file, `256 MiB` (`268435456` bytes) total per batch, and `16` files per drop batch. Clients validate these limits before uploading; emitters enforce them server-side (`413 Payload Too Large` / `400 Bad Request`).
- **Request**: Raw file bytes as the HTTP body, uploaded sequentially (`index = 0 .. count - 1`) for multi-file batches, with headers:
  - `Authorization: Bearer <token>` (required)
  - `X-Cast-Win`: target `winId` (integer string)
  - `X-Cast-X`: window-local logical drop X coordinate (number string)
  - `X-Cast-Y`: window-local logical drop Y coordinate (number string)
  - `X-Cast-Name`: percent-encoded UTF-8 filename (`<= 1024` ASCII bytes, no NUL/CR/LF; clients clamp by Unicode code point while preserving short extensions up to 16 chars)
  - `X-Cast-Mime`: MIME type string (`<= 256` bytes, no CR/LF/NUL; empty string `""` if unknown)
  - `X-Cast-Count`: total file count in the drop batch (`"1"` for single-file drops, `"2".."16"` for multi-file batches)
  - `X-Cast-Batch`: `16..32` hex character batch identifier (present when `X-Cast-Count > 1`)
  - `X-Cast-Index`: zero-based file index `"0".."count-1"` (present when `X-Cast-Count > 1`)
- **Response** (`application/json`):
  - Intermediate file in a multi-file batch (`index < count - 1`):
    ```json
    {"ok": true, "staged": true, "index": 0, "count": 3}
    ```
  - Final file (`index === count - 1`, or single-file drop):
    ```json
    {"ok": true, "delivered": true, "count": 3, "accepted": true, "guestDir": "/run/user/0/dnd/cast-a1b2c3d4"}
    ```
  - When the guest application declines Wayland drag-and-drop (or cannot accept the drop directly), the emitter retains the staged file(s) on disk and responds with `"delivered": true, "accepted": false` and `"guestDir"` (e.g. `"/run/user/0/dnd/cast-..."`). On error, the emitter responds with a non-2xx status and optional `{"ok": false, "msg": "..."}`.

#### 2. Browser → Linux Image Clipboard (`POST /clip/image`)
- **Limits**: payload size MUST be `> 0` and `<= 16 MiB` (`16777216` bytes).
- **Request**: Raw image bytes as the HTTP body, with headers:
  - `Authorization: Bearer <token>` (required)
  - `Content-Type`: image MIME type (e.g. `image/png`, `image/jpeg`, `image/webp`, or `application/octet-stream` if unknown)
- **Response** (`application/json`): `200 OK` with `{"ok": true, "mime": "image/png", "bytes": 184320}` on success, or non-2xx with optional `{"ok": false, "msg": "..."}` on failure (`413` if `> 16 MiB`, `415` if unsupported).

#### 3. Linux → Browser Image Clipboard (`clipboard_img` + `GET /clip/image`)
20. **`clipboard_img`** (Emitter → Client, WebSocket JSON control message)
    ```json
    {"t": "clipboard_img", "seq": 5, "mime": "image/png", "size": 184320}
    ```
    - `seq` (`number`): positive monotonic clipboard sequence number (`>= 1`).
    - `mime` (`string`): non-empty image MIME type (e.g. `"image/png"`, `"image/jpeg"`, `"image/webp"`).
    - `size` (`number`): payload size in bytes (`1 .. 16777216`).
    - Receiving `clipboard` (text) supersedes any prior `clipboard_img`, and receiving `clipboard_img` supersedes any prior `clipboard` (text) as the active remote clipboard content.
- **Image fetch (`GET /clip/image` / `GET /clip/image?seq=<n>`)**:
  - Client fetches the image on demand with `Authorization: Bearer <token>` (NEVER `?token=` in the query string). `?seq=<n>` is optional; when provided, the emitter validates freshness and returns `404 Not Found` if `seq` is stale or unavailable (when omitted, returns the current clipboard image if present, else `404`).
  - Emitter responds `200 OK` with the raw image bytes, `Content-Type: <mime>`, `Cache-Control: no-store`, and `X-Content-Type-Options: nosniff`.
  - On `[SecureContext]` browsers with `navigator.clipboard.write` + `ClipboardItem`, clients SHOULD invoke `navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlobPromise })])` synchronously within the click gesture (converting non-PNG blobs to `image/png` inside the promise chain) to preserve user activation on Safari and slow-LAN Chromium. On non-secure HTTP LAN origins or if clipboard write is rejected, clients display an inline preview modal with right-click copy and download fallback.

### 5.7 Multi-Window Fan-Out (`"fanout"`)

Aquicast v1.2 adds backward-compatible 1-to-N multi-browser window fan-out (supporting VR spatial browser windows, multi-monitor desktop pop-outs, and cross-device companion views from a single hardware encoder), preserving `"v": 1` and the **24-byte binary video header unchanged**.

1. **Feature advertisement (`server_hello.features`)**:
   - `"fanout"`: emitter supports concurrent multi-client sessions (up to `MAX_CLIENTS = 4`), shared single-encoder atlas fan-out, per-window claiming, and `4004 max_clients` admission control.
2. **`client_hello` optional fields** (Client → Emitter):
   ```json
   {
     "t": "client_hello",
     "v": 1,
     "auth": "0123456789abcdef0123456789abcdef",
     "clientId": "a1b2c3d4e5f60718",
     "mode": "window",
     "pinWinId": 3,
     "profiles": ["atlas-hevc", "atlas-h264"],
     "maxStreams": 4,
     "maxTexSize": 4096,
     "maxFps": 60,
     "vw": 1280, "vh": 800, "dpr": 1.5
   }
   ```
   - `clientId` (`string`, optional): per-tab/window client identifier matching `^[0-9a-f]{16,32}$` (browser clients persist it in `sessionStorage` under `aq_cid` so reloads keep the same ID while newly opened windows get distinct IDs). If omitted or invalid, the emitter degrades to legacy single-client mode and preempts all existing sessions with `4003`.
   - `mode` (`"workspace"` | `"window"`, optional; default `"workspace"`): selects either Hub Niri scrolling column mode (`"workspace"`) or independent single-window spatial mode (`"window"`).
   - `pinWinId` (`number`, optional; `> 0`): initial window hint asking the emitter to include `pinWinId` in the initial visible union `V` on first frame without an extra layout round-trip.
3. **`layout.tiles[]` optional field** (Emitter → Client):
   - `claimed` (`boolean`, optional; defaults to `false` when omitted): `true` when the window is currently claimed by at least one online `"window"`-mode client. Exposes no peer `clientId`s and enables `#win=auto` clients to pick the first unclaimed window.
4. **`viewport` optional field** (Client → Emitter):
   - `mode` (`"workspace"` | `"window"`, optional): updates the emitter's session mode when switching live between single-window and Hub workspace modes, keeping `layout.tiles[].claimed` accurate. In `"window"` mode, clients send `cols: 1`, `mode: "window"`, and `visible: [activeWinId]` (or `[]` when no window is bound).
5. **WebSocket Close & Error Codes**:
   - `4003` (`superseded`): when a newly authenticated client presents a valid `clientId` matching an existing online session, ONLY that matching session is closed with `4003` and replaced; peer sessions remain untouched. When a legacy client omits `clientId` (or supplies an invalid one), all existing sessions are closed with `4003`.
   - `4004` (`max_clients`): all `4` concurrent client slots are occupied (excluding same-`clientId` replacement). The emitter sends `{"t": "error", "code": 4004, "msg": "max_clients"}` and closes the new connection with `4004` without disrupting existing sessions. Clients MUST treat `4004` as fatal and MUST NOT auto-reconnect in a loop (require explicit user retry).
6. **Heterogeneous Codec Intersection**:
   - A single hardware encoder outputs one shared bitstream. The emitter intersects `supportedProfiles` across all active sessions: `"atlas-hevc"` is selected only if hardware/settings allow HEVC and **every** active session declares `"atlas-hevc"`. If any connecting session is H.264-only (e.g., plain HTTP MSE client), the emitter downgrades globally to `"atlas-h264"`, broadcasts a new `layout` epoch with updated `streams[].codec`, and emits fresh `CONFIG` + `KEY` frames for seamless decoder rebuild. Disconnect of an H.264-only client does not forcibly restart the encoder; HEVC is re-evaluated on the next fresh encoder start.
7. **MRU 4-Slot Visible Union (`V = ⋃ V_i`) & 4K Thermal Guardrail**:
   - Each session tracks a monotonically increasing `lastInteractSeq` (bumped on auth, focus, pointer down, key, IME, viewport update, or pin). The emitter forms the visible union `V` by scanning sessions in descending `lastInteractSeq` order and adding alive `visibleWinIds` without duplicates up to `|V| <= 4`.
   - Windows outside `V` remain in `layout.tiles[]` with `streamId: 0, x: 0, y: 0, w: 0, h: 0` (Mode 3 culled) with full metadata preserved. A `"window"`-mode client whose active target is evicted (`streamId === 0 || w < 1 || h < 1`) MUST preserve its `<canvas>` last frame (Mode 3 snapshot invariant) and display a clickable resume affordance that sends `win_ctrl(activeWinId, "focus", focused: true)` (plus `viewport` if needed) to promote the window back into `V`.
   - For `N = 1` client, single-client adaptive viewport packing (`v1.1`) is preserved identically. For `N >= 2` clients with `|V| == 2`, the emitter uses a fixed `2×1` shared atlas (`2560×1440` or `3840×2160` if 4K is enabled) at `60 fps`. For `N >= 2` clients with `|V| ∈ {3, 4}`, the emitter uses a fixed `2×2` shared atlas: `2560×1440@60fps` by default, or **`3840×2160@30fps`** when 4K is enabled (mandatory VPU/thermal guardrail).
   - When multiple sessions view the same `winId`, the highest-`lastInteractSeq` session viewing it is authoritative for `dpr`/scale and explicit `resize` requests to prevent `wl_configure` oscillation.
8. **URL Fragment Launch Semantics (`#token=<32hex>&win=auto|<id>`)**:
   - Workspace Hub: `http://<host>:<port>/#token=<32hex>`
   - Single-window pinned: `http://<host>:<port>/#token=<32hex>&win=<id>`
   - Single-window auto-claim: `http://<host>:<port>/#token=<32hex>&win=auto`
   - Fragment parameters are order-independent (and preserve `mse=1` if present). Clients MUST extract `token` into memory on load (and `hashchange`) and immediately strip `token=` via `history.replaceState` while preserving `#win=...` (and `mse=1` if present) so page reloads retain window mode without leaking the token in URL history.
9. **`parentWinId` Modal Child Stack Routing**:
   - In `"window"` mode pinned to root window `P`, when `layout` introduces a newly added window `C` whose `parentWinId` ancestor chain reaches `P` (walked up to depth 16 with cycle detection, covering both native Wayland modal dialogs and emitter-synthesized logical parents such as `PortalFileChooser` `zenity`/`kdialog`), the client pushes `C` onto a temporary `modalStack`, switches `visible` and focus to `C` (showing a `Dialog for <P.title>` indicator), and automatically pops back to `P` (or the previous stack top) when `C` closes. If `P` itself disappears from `layout`, the client clears `modalStack` and displays a closed-window action card instead of a dead black screen.

### 5.8 Multi-Workspace (`"workspaces"`)

Aquicast v1.3 introduces a unified Hyprland-style multi-workspace model (`1..9`), preserving `"v": 1` and the **24-byte binary video header unchanged**. Every connected browser window operates as a complete workspace view (`mode: "workspace"`) with its own filtered tab bar, independent `1|2` scrolling columns, app launcher targeting the active workspace, window move/tear-off controls, and per-column `4/4` evicted resume overlays.

1. **Feature advertisement & workspace assignment (`server_hello`)**:
   - `features` includes `"workspaces"` (alongside `"fanout"`, `"viewport"`, `"active-set"`, `"launcher"`, etc.).
   - `ws` (`integer`, optional; `1..9`): server-assigned active workspace ID for this session. When omitted by older emitters, clients default to workspace `1`.
2. **`client_hello` optional workspace request** (Client → Emitter):
   ```json
   {
     "t": "client_hello",
     "v": 1,
     "auth": "0123456789abcdef0123456789abcdef",
     "clientId": "a1b2c3d4e5f60718",
     "mode": "workspace",
     "ws": 0,
     "profiles": ["atlas-hevc", "atlas-h264"],
     "maxStreams": 4,
     "maxTexSize": 4096,
     "maxFps": 60,
     "vw": 1280, "vh": 800, "dpr": 1.5
   }
   ```
   - `clientId` (`string`, optional): matches `^[0-9a-f]{16,32}$`. When browser `sessionStorage` and `window.name` both hold the same `clientId` (same-tab reload OR Chrome "Duplicate Tab"), clients perform a fast (`~100 ms`) `BroadcastChannel("aq_cid_v1")` claim probe (`{t: "probe", cid}` → `{t: "in_use", cid}`). Fresh tabs and `+WS` popups (`window.name === ""`) skip the probe with 0 ms delay. If a live peer tab replies, the duplicate tab resolves immediately, mints a fresh `clientId`, and resets its initial `ws` request to `0` (`auto`) instead of superseding the original tab.
   - `mode`: `"workspace"`.
   - `ws` (`integer`, optional; `0..9`): `0` requests auto-assignment of the lowest workspace `1..9` not currently viewed by another online session; `1..9` binds directly to workspace `ws`.
3. **Collaborative viewing & `layout` additions** (Emitter → Client):
   - Multiple browser windows MAY view the same workspace concurrently without kicking or swapping one another.
   - `layout.wsViewers` (`integer[]`, optional): sorted array of active workspace IDs (`1..9`) with multiplicity — one entry per online session (e.g., `[1, 1, 2]`). The peer viewer count for workspace `k` is `max(0, count(wsViewers, k) - (k === myWs ? 1 : 0))`. Clients display a subtle green peer-viewer dot on any workspace pill where `peerCount > 0`. No peer `clientId`s are exposed.
   - `layout.tiles[].ws` (`integer`, optional; `1..9`, defaulting to `1` when omitted by older emitters): workspace ID owning the window.
   - `layout.tiles[]` continues listing all open windows across all workspaces so clients maintain workspace occupancy badges, move-to-workspace menus, and instant workspace switching.
   - **Workspace focus isolation**: clients filter visible columns, tabs, and local focus strictly to their active workspace `myWs` (saving and restoring per-workspace `[scrollIdx, focusedId]`). Only windows newly created in `myWs` or moved into `myWs` auto-focus in `myWs`; windows opening in other workspaces MUST NOT steal focus or scroll position.
4. **`viewport` workspace binding & empty-workspace encoder sleep** (Client → Emitter):
   ```json
   {"t": "viewport", "w": 1440, "h": 876, "dpr": 2.0, "cols": 1, "visible": [], "mode": "workspace", "ws": 2}
   ```
   - `ws` (`integer`, optional; `1..9`): active workspace currently viewed by this session. Updating `ws` in `viewport` switches the session's workspace live and updates `layout.wsViewers` without reconnecting.
   - **Empty-workspace `visible: []` invariant**: clients MUST always include `visible`, sending `visible: []` whenever the active workspace has `0` windows. This ensures the emitter does not pull windows from workspace `1` into the visible union `V` and can pause the hardware encoder (`0 FPS`) when all online sessions are viewing empty workspaces.
   - **Per-column eviction overlay**: when a visible column in the active workspace is evicted from the `4/4` MRU shared atlas union (`streamId === 0 || w < 1 || h < 1`), clients preserve that column's `<canvas>` snapshot (Mode 3 invariant) and render a per-column clickable overlay (`Slot limit (4/4) · Click to resume`) that sends `win_ctrl(winId, "focus", focused: true)` + `viewport` without disrupting sibling columns.
5. **Workspace-targeted `app_launch`** (Client → Emitter):
   ```json
   {"t": "app_launch", "instId": "debian", "appKey": "foot", "ws": 2}
   ```
   - `ws` (`integer`, optional; `1..9`): places the newly launched application window directly in workspace `ws`.
6. **Window move operation (`win_ctrl` `op: "move_ws"`)** (Client → Emitter):
   ```json
   {"t": "win_ctrl", "winId": 3, "op": "move_ws", "ws": 2}
   ```
   - Extends `win_ctrl.op` with `"move_ws"` and required `ws` (`integer`, `1..9`), moving `winId` to workspace `ws`.
7. **URL Fragment Launch Semantics (`#token=<32hex>&ws=<1..9|auto>&mse=1`)**:
   - Plain `#token=<32hex>` (no `ws=`) or `#token=<32hex>&ws=auto` sends `ws: 0` in `client_hello`, so opening multiple tabs with the same URL automatically assigns distinct free workspaces (`WS 1`, `WS 2`, ...).
   - `#token=<32hex>&ws=<1..9>` sends `ws: <1..9>` in `client_hello`.
   - Clients extract `token` into memory, cache it strictly in tab-scoped `sessionStorage["aq_tok"]` (NEVER `localStorage`, NEVER URL query strings, NEVER `window.name`; cleared immediately on `4001` auth failure), and immediately strip `token=` via `history.replaceState`, keeping `#ws=<assignedWs>` (and `&mse=1` if active). This allows seamless F5 reload on the same workspace and Chrome "Duplicate Tab" auto-workspace assignment without leaking tokens in URL history or across closed browser sessions. Legacy `#win=...` parameters are ignored and stripped gracefully.
8. **Workspace Strip & Keyboard Shortcuts**:
   - The top bar always displays workspace pills `1` `2` `3` `4`, plus dynamically displays any workspace `5..9` that is active, has `>= 1` window, or is viewed by another peer browser, followed by `+WS`.
   - `Alt+Shift+Digit1..Digit9` (matched via `KeyboardEvent.code`, `!ctrlKey && !metaKey`) switches the current browser window to `WS 1..9`.
   - `Ctrl+Alt+Shift+Digit1..Digit9` (`ctrlKey && altKey && shiftKey && !metaKey`) moves the currently focused window to `WS 1..9`.
   - `Alt+BracketLeft` / `Alt+BracketRight` and `Alt+Wheel` navigate columns within the current workspace. Matching `keyup` events for swallowed shortcuts are also swallowed.

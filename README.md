# Aquicast

English | [简体中文](README_zh.md) | [Oronix](https://github.com/qrzbing/oronix)

> [!NOTE]
> Aquicast is currently **experimental**. Protocol v1 (with backward-compatible v1.1 / v1.2 / v1.3 extensions), Hyprland-style numbered multi-workspaces (`1..9`), Niri scrolling columns, and 1-to-N multi-browser / VR spatial fan-out work end-to-end with [Oronix](https://github.com/qrzbing/oronix), while edge cases (such as long fanless thermal runs and iPadOS Safari `ManagedMediaSource` field testing) are still being refined.

Aquicast is Oronix's lightweight, emitter-agnostic **per-window spatial workspace & wire protocol**. It streams individual Linux Wayland application windows over WebSocket into **1..4 concurrent Hyprland-style numbered browser workspaces (`WS 1..9`)** — each running its own isolated Niri horizontal scrolling columns (for VR headsets such as Quest / PICO / Vision Pro / Android XR, multi-monitor desktops, and PC + tablet setups) — keeping idle windows and empty workspaces at **0 FPS / 0 kbps** while sharing one minimal wire contract ([spec/aquicast-v1.md](spec/aquicast-v1.md)) across decoding backends.

The web client has **zero runtime dependencies** and compiles via `esbuild` into a single self-contained HTML bundle ([web/dist/index.html](web/dist/index.html), ~58.9 KB raw / ~25.1 KB gzip) distributed with a protocol-major-versioned SHA-256 manifest ([web/dist/web-v1.json](web/dist/web-v1.json)).

---

## Features

- **Hyprland-style numbered Multi-Workspace & 1-to-N zero-copy fan-out (`v1.3`, `"workspaces"` + `"fanout"`)**
  - Connects **1..4 concurrent browser windows** to a single hardware encoder, where **each browser window is an independent numbered workspace (`WS 1..9`)**. Opening a new tab with the same URL, clicking **`+WS`**, or using Chrome **Duplicate Tab** (`BroadcastChannel` + `sessionStorage`/`window.name` `aq_cid` & tab-scoped `aq_tok`) automatically assigns the lowest unviewed workspace (e.g., Window 1 → `WS 1`, Window 2 → empty `WS 2`) without duplicating or kicking Window 1 (`4003` replaces only matching `clientId` on reload; a 5th concurrent window receives fatal `4004 max_clients` with a non-looping retry card).
  - Top bar displays Hyprland Waybar-style numbered workspace pills (**`1` `2` `3` `4`** always visible, `5..9` shown dynamically when active/occupied/peer-viewed, plus **`+WS`**) and browser tab title `[WS N] <title> · Aquicast`. Collaborative viewing is allowed (a subtle green dot indicates another online browser window is viewing that workspace).
  - Every workspace filters its own `#tabs` and Niri columns (`1|2`), launches apps directly into itself (`app_launch.ws`), inherits parent workspaces for native Wayland modals and Portal `zenity`/`kdialog` file dialogs, moves windows (with modal subtrees) via tab **`→`** / right-click menu or **`↗`** tear-off to a fresh workspace popup, and lets empty workspaces show a direct **Launch App** + **Move window here** panel while sleeping the encoder (`visible: []` → 0 idle power).
  - Supports **`Alt+Shift+1..9`** to switch workspaces and **`Ctrl+Alt+Shift+1..9`** to move the focused window (matched via `ev.code` with zero conflict with Linux app `Alt+1..9` tabs).
  - Preserves each window's last rendered `<canvas>` snapshot when evicted past the 4-tile atlas cap (`streamId === 0`), overlaying a per-column click-to-resume pill (`Slot limit (4/4) · Click to resume`) that swallows blind clicks and promotes the window back into the active visible union.
- **Niri-style scrolling workspace & dynamic viewport (`v1.1`)**
  - Organizes streamed windows into a horizontal scrolling strip with single-column (`100%`) and dual-column (`50% / 50%`) toggle (`1|2`), top-bar tab pills with close buttons, `Alt+[` / `Alt+]` window focus switching, and `Alt+Wheel` (or tab-bar wheel) column scrolling.
  - Dynamically reports browser viewport dimensions, `devicePixelRatio`, column mode, and visible window IDs (`viewport` message, debounced `200 ms` on resize and `50 ms` on scroll/mode changes) so the emitter adapts stream resolution to the active window layout.
  - Supports **Mode 3 offscreen culling** (up to 64 tracked windows): offscreen tiles carry `streamId: 0` while preserving each window's last rendered `<canvas>` snapshot with zero clearing or flicker until scrolled back into view.
  - Provides a clean **0-window empty state** and an allowlisted **remote app launcher drawer** (`+`, `app_list_req` / `app_list` / `app_launch` / `app_launch_ack`) with real-time filtering and live unlock updates without reconnecting.
- **Browser Pointer Lock & relative mouse capture (`"pointer-lock"`)**
  - Integrates the standard HTML5 Pointer Lock API (`requestPointerLock({ unadjustedMovement: true })` with cached automatic fallback to `requestPointerLock()` when `unadjustedMovement` is unsupported) for 3D games and apps that request Wayland `zwp_locked_pointer_v1` / `zwp_relative_pointer_v1`.
  - Works over both loopback/HTTPS and plain-HTTP LAN connections (no `isSecureContext` gating), emitting raw `op: "rel"` deltas, coordinate-less locked mouse buttons (`op: "down"` / `"up"` with 5-button bitmask chord reconciliation), and locked wheel events (`x: 0, y: 0`).
  - Swallows the recapture click pair (`pointerdown` / `pointerup`) so locking never leaks a stray click to the guest, guards against Chromium's ~1.25 s post-`Esc` Pointer Lock cooldown without falsely poisoning fallback mode, cleanly releases held mouse buttons and keys on `Esc` / tab blur / drawer open / disconnect, and exposes a top-bar `Lock` / `Locked` button plus a non-blocking floating pill (`Click to lock mouse · Esc to release`).
- **Dual decoding backends (`WebCodecs` + `fMP4/MSE`) on one WebGL2 pipeline**
  - **WebCodecs (`WC`)**: Selected automatically on loopback (`127.0.0.1` / `localhost`, e.g. USB `adb forward`) and HTTPS (`*.ts.net`), supporting `atlas-hevc` (`hvc1`) and `atlas-h264` (`avc1.640033`) with `ptsUs → layoutEpoch` frame correlation and strict **0 FPS / 0 kbps** idle semantics.
  - **Plain-HTTP fMP4/MSE fallback (`MSE`)**: Selected automatically on non-HTTPS LAN / USB tethering via a built-in pure-TypeScript single-frame fragmented MP4 muxer targeting Safari/iPadOS `ManagedMediaSource` and Chrome/Edge/Firefox `MediaSource` (`atlas-h264`), feeding the exact same **0.5 px UV-inset WebGL2 atlas shader** (zero YUV 4:2:0 gutter bleeding). Pass `?mse=1` or `#mse=1` to force MSE mode for testing.
- **Per-window input, CJK IME, file drag-drop & bidirectional text/image clipboard**
  - `object-fit: contain` aspect-accurate coordinate mapping for mouse, touch, and XR spatial rays, full Linux evdev keycode + XKB modifier/lock state (`CapsLock` / `NumLock`) mapping, touch modifier bar (`Shift` / `Ctrl` / `Alt` / `Super`), hidden `<textarea>` CJK/IME composition bridge (`zwp_text_input_v3`), multi-file browser-to-Linux drag-and-drop (`POST /drop`, up to 16 files / 128 MiB per file), and bidirectional text + raster image clipboard (`POST/GET /clip/image` + WS `clipboard_img`, supporting both SecureContext `ClipboardItem` and plain-HTTP LAN Paste/Preview modals, strictly isolated from Wayland primary selection).
- **Minimal frozen v1 wire protocol & shared golden vectors**
  - Decouples video streams (`streamId`) from logical windows (`winId`) via atomic epoch-versioned `layout` snapshots and a frozen **24-byte big-endian binary video header** (`0` B-frames, fresh IDR recovery without stale replay, Drop-to-Next-IDR backpressure).
  - Shared [spec/vectors/vectors.json](spec/vectors/vectors.json) golden vectors validated identically by Aquicast's TypeScript test suite and Oronix's pure-JVM Java test suite.

---

## Architecture

```text
Oronix / Aquicast Emitter (HTTP + Single RFC 6455 WebSocket, 128-bit #token + Origin check)
        │
        ├─► Binary Frames (24-byte big-endian header + Annex-B H.264 / HEVC / AV1 AU)
        │       ├─ SecureContext (127.0.0.1 / HTTPS) ──► WebCodecsDecoderPool (WC)
        │       └─ Plain-HTTP LAN / ?mse=1           ──► Pure-TS fMP4 Muxer → MseDecoderPool (MSE)
        │                                                       │
        │                                                       ▼
        │                                       WebGL2 Atlas Renderer (0.5 px UV-inset)
        │                                       └─► Unified Multi-Workspace (#ws=1..9|auto): Filtered Niri Columns per WS
        │
        └─► JSON Control Plane (v1.0 14 messages + v1.1..v1.3 viewport / launcher / pointer-lock / clipboard_img / fanout / workspaces)
                ├─ Emitter → Client : server_hello (ws), layout (Mode 3 culled + ws + wsViewers), win_meta, app_list, app_launch_ack,
                │                     clipboard, clipboard_img, pong, error (4001..4004)
                └─ Client → Emitter : client_hello (clientId/ws), viewport (ws/visible), win_ctrl (resize/focus/close/ptr_lock/move_ws),
                                      keyframe_req, pointer (abs/rel/touch), wheel, key, ime, clipboard, app_list_req, app_launch (ws), ping
```

### Repository Layout

| Path | Description |
| :--- | :--- |
| [spec/aquicast-v1.md](spec/aquicast-v1.md) | Frozen Aquicast v1 wire protocol specification (24-byte big-endian video header, 14 v1.0 control messages, and backward-compatible v1.1..v1.3 extensions: `viewport`, Mode 3 culling, `launcher`, `pointer-lock`, `file-drop`, `image-clipboard`, `fanout`, and `workspaces`) |
| [spec/vectors/vectors.json](spec/vectors/vectors.json) | Shared golden test vectors (binary header packing, UV-inset math, token parsing, CSWSH Origin rules) verified by both TypeScript (`web/`) and Java (Oronix) |
| [web/core/](web/core/) | Zero-DOM pure TypeScript logic: [proto.ts](web/core/proto.ts) (wire codec & strict validator), [layout.ts](web/core/layout.ts) (workspace-filtered Niri columns, per-WS scroll/focus memory, Mode 3 culling, `ptsUs → epoch` ring), [workspace.ts](web/core/workspace.ts) (per-tab `clientId` + `BroadcastChannel` duplicate-tab probe, tab-scoped `aq_tok`, WS pill/peer math, `#ws=` URL builders), [input_map.ts](web/core/input_map.ts) (evdev/button/wheel/contain math), and [session.ts](web/core/session.ts) (handshake, keepalive, stats) |
| [web/platform/](web/platform/) | Browser adapters: [decoder_webcodecs.ts](web/platform/decoder_webcodecs.ts), [decoder_mse.ts](web/platform/decoder_mse.ts) (built-in single-frame fMP4 muxer + `ManagedMediaSource`/`MediaSource` pool), [renderer_webgl2.ts](web/platform/renderer_webgl2.ts), and [dom_input.ts](web/platform/dom_input.ts) (Pointer Lock state machine, workspace shortcuts, mouse/touch/keyboard/IME/file-drop/clipboard) |
| [web/main.ts](web/main.ts) & [web/template.html](web/template.html) | Unified multi-workspace controller, Hyprland workspace pill strip (`1..4` + dynamic `5..9` + `+WS`), filtered tab strip (`→` move / `↗` tear-off / `×`), per-column 4/4 resume overlay, launcher drawer, and minimal CSS shell |
| [web/build.sh](web/build.sh) | Reproducible `esbuild` bundler logging raw/gzip bundle sizes and emitting [web/dist/index.html](web/dist/index.html) + [web/dist/web-v1.json](web/dist/web-v1.json) |
| [web/test/](web/test/) | Node.js built-in test runner (`node --test`) suites ([core.test.ts](web/test/core.test.ts), [ime.test.ts](web/test/ime.test.ts), [drop_clip.test.ts](web/test/drop_clip.test.ts), [workspace.test.ts](web/test/workspace.test.ts)) covering protocol vectors, Niri layout/culling, input mapping, session lifecycle, fMP4/MSE decoder pool, Pointer Lock, CJK IME, file drag-drop, bidirectional image clipboard, and v1.3 multi-workspace fan-out (39 tests) |
| [tools/bench_ws.py](tools/bench_ws.py) | Zero-dependency Python 3 WebSocket smoke probe & latency/FPS/idle benchmark CLI |

---

## Usage & Controls

### Connecting from Oronix

1. In Oronix, open **Settings → Aquicast (Experimental)**, download the **Aquicast Web Client** (fetched on demand from `web/dist/web-v1.json` with SHA-256 verification), and enable Aquicast.
2. Connect via one of two transport paths:
   - **USB / Loopback (recommended, WebCodecs)**: run `adb forward tcp:18765 tcp:18765` and open the copied `http://127.0.0.1:18765/#token=<32-hex>` URL in a desktop browser.
   - **Trusted LAN / USB Tethering (opt-in, plain-HTTP fMP4/MSE)**: enable **Allow LAN / USB tethering direct access** in Oronix and open `http://<phone-ip>:18765/#token=<32-hex>` (or use an HTTPS reverse proxy such as Tailscale `*.ts.net` for WebCodecs).

### Workspace Controls & Shortcuts

| Control / Shortcut | Action |
| :--- | :--- |
| Top bar `1` `2` `3` `4`… / `+WS` | Switch this browser window to workspace `1..9`, or pop out a new browser window automatically assigned to the next unviewed workspace (`#ws=auto`) |
| Tab `→` (or right-click) / `↗` | Move a window (and its modal dialogs) to another workspace `1..9`, or tear it off into a fresh workspace popup |
| `Alt+Shift+1..9` / `Ctrl+Alt+Shift+1..9` | Switch current browser window to workspace `1..9` / move focused window to workspace `1..9` (zero conflict with Linux app `Alt+1..9` tabs) |
| Top bar `1\|2` | Toggle between 1-column (`100%`) and 2-column (`50% / 50%`) Niri layout inside the active workspace |
| Top bar `+` | Open the allowlisted remote app launcher drawer |
| Top bar `Lock` / `Locked` | Acquire or release browser Pointer Lock on the focused window (shown when the guest requests pointer lock) |
| `Esc` (while Pointer Locked) | Release browser Pointer Lock and automatically release held locked buttons & keys |
| `Alt+[` / `Alt+]` | Focus previous / next window column |
| `Alt+Wheel` (or wheel on tab strip) | Scroll Niri window columns horizontally (plain wheel on `<canvas>` always goes to the Linux app) |
| Top bar `Full` / `Copy` / `Paste` / `IME` / `Key` | Toggle fullscreen (with Keyboard Lock when supported), copy/paste UTF-8 clipboard, toggle mobile modifier/IME bar, or re-enter auth token |

---

## Building & Testing

### Prerequisites

- **Web bundle & unit tests**: Node.js 22+ (native TypeScript execution for `node --test`) and `esbuild` (`PATH` or `nix shell nixpkgs#esbuild`).
- **CLI WebSocket benchmark**: Python 3 (standard library only).

### Commands

```bash
# 1. Run unit tests (39 tests: golden vectors, layout, input, session, MSE/fMP4, Pointer Lock, CJK IME, file drop, image clipboard, multi-workspace fan-out)
cd web
npm test

# 2. Build single-file HTML bundle and update web/dist/web-v1.json
./build.sh

# 3. Optional: probe & benchmark a live Aquicast emitter via CLI
python3 ../tools/bench_ws.py --url "ws://127.0.0.1:18765/ws#token=<32-hex>" --duration 5
```

### On-Demand Distribution Manifest (`web/dist/web-v1.json`)

Oronix fetches [web/dist/web-v1.json](web/dist/web-v1.json) (`protocolMajor: 1`) on demand, enforces repository-pinned HTTPS URLs and exact SHA-256 matching, and caches [web/dist/index.html](web/dist/index.html) offline inside app storage. Every release that modifies `web/` must rebuild both `web/dist/index.html` and `web/dist/web-v1.json` via `web/build.sh` so the manifest size and digest stay synchronized.

---

## Security Notes

- **Fragment-only token handoff**: Session tokens are passed exclusively in the URL fragment (`#token=<32-hex>` or `#token=<32-hex>&ws=auto|<1..9>`), stripped immediately on load via `history.replaceState` (preserving only non-secret `#ws=` / `mse=1` parameters), cached only in tab-scoped `sessionStorage['aq_tok']` (never `localStorage`, query strings, `window.name`, or server access logs, and cleared on `4001` auth failure), and submitted inside `client_hello.auth` or HTTP side-channel `Authorization: Bearer` headers.
- **CSWSH & Origin enforcement**: Emitters must reject duplicate `Origin` headers, `"null"` origins, and cross-origin WebSocket/HTTP side-channel requests (`isAllowedCastWsOrigin`).
- **Plain-HTTP LAN warning**: Non-HTTPS LAN / USB tethering mode carries unencrypted video and input over the local network and should only be used on trusted local networks; prefer USB `adb forward` (`127.0.0.1`) or an HTTPS reverse proxy whenever possible.
- **Clipboard boundary**: Aquicast bridges plain UTF-8 text (`<= 256 KiB`) and raster images (`<= 16 MiB` via same-origin `/clip/image`) only, and never exposes Wayland `zwp_primary_selection_v1`.

---

## Known Limitations

- **Audio**: Network audio streaming is not included in Aquicast v1; audio remains on the host device (e.g., Oronix AAudio).
- **Multi-browser fan-out bounds**: Up to **4 concurrent browser windows** (`4004 max_clients`) share one hardware encoder and up to **4 active visible atlas tiles** (additional windows stay resident offscreen with click-to-resume MRU promotion); opt-in 4K with `>= 3` visible tiles enforces a `3840×2160@30fps` VPU/thermal guardrail.
- **Browser Pointer Lock quirks**: Chromium imposes a ~1.25 s cooldown after pressing `Esc` before a canvas can re-acquire Pointer Lock; browsers without `requestPointerLock` (such as iOS/iPadOS Safari) hide Pointer Lock UI and use absolute pointer coordinates.
- **Plain-HTTP MSE codec**: When falling back to `MSE` over plain HTTP (or when any concurrent fan-out client only supports H.264), streams use baseline `atlas-h264` (`avc1.640033`) rather than HEVC.

---

## License

MIT — see [LICENSE](LICENSE).

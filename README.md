# Aquicast (Experimental)

> **Experimental — Oronix's lightweight per-window spatial workspace & wire protocol**

> [!NOTE]
> Aquicast is currently **experimental** (initial usable milestone). Protocol v1 and core multi-window streaming work end-to-end with Oronix, while edge cases (such as non-resizable fixed-buffer apps, long fanless thermal runs, and iPadOS Safari `ManagedMediaSource` field testing) are still being refined.

Aquicast streams individual Linux application windows from Oronix into a **Niri-style horizontal scrolling column** WebGL2 workspace (v1.1), keeping idle windows at **0 FPS / 0 kbps** while sharing one minimal wire contract (`spec/aquicast-v1.md`) across decoding backends:

- **Niri Workspace & Dynamic Viewport (v1.1)** — Single-column (`100%`) or dual-column (`50%/50%`) horizontal scrolling layout with Mode 3 offscreen culling (preserving last-frame snapshots), `object-fit: contain` aspect-accurate pointer mapping, `viewport` dynamic sizing, 0-window empty state, and an allowlisted remote app launcher drawer.
- **WebCodecs (`WC`)** — Used automatically on loopback (`127.0.0.1` / `localhost`, e.g. USB `adb forward`) and HTTPS (`*.ts.net`), supporting `atlas-h264`, `atlas-hevc`, and per-window streams when supported by the browser.
- **Plain-HTTP fMP4/MSE Fallback (`MSE`)** — Used automatically on non-HTTPS LAN / USB tethering (iPadOS Safari `ManagedMediaSource`, Chrome/Edge/Firefox `MediaSource`) with zero TLS friction (`atlas-h264`), rendering through the same 0.5 px UV-inset WebGL2 atlas shader. Pass `?mse=1` or `#mse=1` to force MSE mode for testing.

## Repository Layout

- [`spec/aquicast-v1.md`](spec/aquicast-v1.md) — Aquicast v1 wire protocol (frozen 24-byte big-endian video header + 14 v1.0 control messages + v1.1 backward-compatible extensions).
- [`spec/vectors/vectors.json`](spec/vectors/vectors.json) — Shared golden test vectors validated by TypeScript (`web/`) and Java (Oronix) implementations.
- `web/` — Zero-dependency native TypeScript Niri multi-window client (WebCodecs + fMP4/MSE fallback + WebGL2 atlas renderer), bundled with `esbuild` into a single-file HTML artifact (`web/dist/index.html`, `<= 48 KiB` raw / `<= 20 KiB` gzip) with a versioned SHA-256 manifest at `web/dist/web-v1.json`.

## Quick Start (Web Bundle)

```bash
cd web
./build.sh        # Builds dist/index.html and dist/web-v1.json via esbuild
npm test          # Runs protocol, Niri layout, input mapping, session, and fMP4 muxer tests (node --test)
```

## License

MIT — see [LICENSE](LICENSE).

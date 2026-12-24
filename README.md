# Aquicast (Experimental)

> **Experimental — Oronix's lightweight per-window spatial workspace & wire protocol**

> [!NOTE]
> Aquicast is currently **experimental** (initial usable milestone). Protocol v1 and core multi-window streaming work end-to-end with Oronix, while edge cases (such as non-resizable fixed-buffer apps, long fanless thermal runs, and iPadOS Safari `ManagedMediaSource` field testing) are still being refined.

Aquicast streams individual Linux application windows from Oronix into a multi-window WebGL2 workspace, keeping idle windows at **0 FPS / 0 kbps** while sharing one minimal wire contract (`spec/aquicast-v1.md`) across decoding backends:

- **WebCodecs (`WC`)** — Used automatically on loopback (`127.0.0.1` / `localhost`, e.g. USB `adb forward`) and HTTPS (`*.ts.net`), supporting `atlas-h264`, `atlas-hevc`, and per-window streams when supported by the browser.
- **Plain-HTTP fMP4/MSE Fallback (`MSE`)** — Used automatically on non-HTTPS LAN / USB tethering (iPadOS Safari `ManagedMediaSource`, Chrome/Edge/Firefox `MediaSource`) with zero TLS friction (`atlas-h264`), rendering through the same 0.5 px UV-inset WebGL2 atlas shader. Pass `?mse=1` or `#mse=1` to force MSE mode for testing.

## Repository Layout

- [`spec/aquicast-v1.md`](spec/aquicast-v1.md) — Frozen Aquicast v1 wire protocol (24-byte big-endian video header + 14 flat JSON control messages).
- [`spec/vectors/vectors.json`](spec/vectors/vectors.json) — Shared golden test vectors validated by TypeScript (`web/`) and Java (Oronix) implementations.
- `web/` — Zero-dependency native TypeScript multi-window client (WebCodecs + fMP4/MSE fallback + WebGL2 atlas renderer), bundled with `esbuild` into a single-file HTML artifact (`<= 21 KiB` raw / `<= 10.5 KiB` gzip).

## Quick Start (Web Bundle)

```bash
cd web
./build.sh        # Builds dist/index.html via esbuild
npm test          # Runs protocol, layout, session, and fMP4 muxer tests (node --test)
```

## License

MIT — see [LICENSE](LICENSE).

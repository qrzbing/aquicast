# Aquicast

> **Open Per-Window Spatial Streaming Protocol — built for Oronix & Linux Wayland**

Aquicast streams individual Linux application windows (not monolithic desktops) at low latency over WebCodecs/WebGL2, keeping idle windows at **0 FPS / 0 kbps** and unifying mobile dynamic atlases (`atlas-h264`/`atlas-hevc`), desktop per-window streams (`per-window-hevc`/`per-window-av1`), and future zero-copy local surfaces (`local-surface`) under one minimal wire contract.

## Repository Layout

- [`spec/aquicast-v1.md`](spec/aquicast-v1.md) — Frozen Aquicast v1 wire protocol (24-byte big-endian video header + 14 flat JSON control messages).
- [`spec/vectors/vectors.json`](spec/vectors/vectors.json) — Shared golden test vectors validated by TypeScript (`web/`) and Java (Oronix) implementations.
- `web/` — Zero-framework native TypeScript WebCodecs + WebGL2 multi-window client, built with `esbuild` into a `<15 KiB` self-contained single-file HTML bundle.

## Quick Start (Web Bundle)

```bash
cd web
./build.sh        # Builds dist/index.html (<15 KiB) via esbuild
npm test          # Runs pure-logic & golden vector tests (node --test)
```

## License

MIT — see [LICENSE](LICENSE).

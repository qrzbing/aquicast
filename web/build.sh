#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIST_DIR="$DIR/dist"
OUT="$DIST_DIR/index.html"
TMP_JS="$(mktemp "${TMPDIR:-/tmp}/aquicast-bundle.XXXXXX.js")"
trap 'rm -f "$TMP_JS"' EXIT

MAX_RAW_BYTES=21504
MAX_GZIP_BYTES=10752

NIX_ESBUILD="/nix/store/9p2wbx51shwmbr0vw61ipnmzh3x9yc00-esbuild-0.27.2/bin/esbuild"
if [[ -x "$NIX_ESBUILD" ]]; then
  ESBUILD=("$NIX_ESBUILD")
elif command -v esbuild >/dev/null 2>&1; then
  ESBUILD=("$(command -v esbuild)")
elif command -v nix >/dev/null 2>&1; then
  ESBUILD=(nix shell nixpkgs#esbuild -c esbuild)
else
  echo "error: esbuild not found (checked nix store, PATH, and nix shell)" >&2
  exit 1
fi

mkdir -p "$DIST_DIR"

"${ESBUILD[@]}" "$DIR/main.ts" \
  --bundle \
  --minify \
  --mangle-props='^_[a-z]' \
  --format=iife \
  --target=es2022 \
  --legal-comments=none \
  --outfile="$TMP_JS"

node -e '
const fs = require("fs");
const tpl = fs.readFileSync(process.argv[1], "utf8");
const js = fs.readFileSync(process.argv[2], "utf8").trim().replace(/<\/script/gi, "<\\/script");
const marker = "/*__APP_JS__*/";
if (!tpl.includes(marker)) throw new Error("Missing marker in template.html");
fs.writeFileSync(process.argv[3], tpl.replace(marker, () => js));
' "$DIR/template.html" "$TMP_JS" "$OUT"

RAW_BYTES=$(wc -c < "$OUT")
GZIP_BYTES=$(gzip -9c "$OUT" | wc -c)
echo "Built $OUT: ${RAW_BYTES} bytes raw (${GZIP_BYTES} bytes gzip, limits ${MAX_RAW_BYTES}/${MAX_GZIP_BYTES} bytes)"

if (( RAW_BYTES > MAX_RAW_BYTES || GZIP_BYTES > MAX_GZIP_BYTES )); then
  echo "error: bundle exceeds hard size budget (${RAW_BYTES} raw / ${GZIP_BYTES} gzip > ${MAX_RAW_BYTES} / ${MAX_GZIP_BYTES})" >&2
  exit 1
fi

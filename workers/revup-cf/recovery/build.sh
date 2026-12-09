#!/usr/bin/env bash
# Rebuilds the exact live shape of revup-cf: stage 1 wrangler bundle of src/worker.ts (worker.js),
# stage 2 esbuild wrapper (recovery-entry.mjs) that serves the embedded brand images (assets.mjs).
# Output: $1/recovery-entry.js. Verified 9 Dec 2026 against live version 8f8294ed (v136 code) by diff:
# the only difference was the TableBuzz guard being inline JS in the live bundle vs a module here (same logic).
set -euo pipefail
OUT=${1:?output dir}; HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$HERE/..
rm -rf "$OUT" "$OUT.stage1"; mkdir -p "$OUT"
( cd "$ROOT" && npx wrangler deploy --dry-run --outdir "$OUT.stage1" >/dev/null )
cp "$OUT.stage1/worker.js" "$OUT/worker.js"; cp "$HERE/assets.mjs" "$OUT/assets.mjs"
sed 's#../src/worker#./worker.js#; s#import index from#import index_default from#; s#index\.fetch#index_default.fetch#; s#\.\.\.index,#...index_default,#' "$HERE/recovery-entry.mjs" > "$OUT/recovery-entry.mjs"
( cd "$ROOT" && npx esbuild "$OUT/recovery-entry.mjs" --bundle --format=esm --platform=neutral \
  --external:events --external:util --external:util/types --external:crypto --external:dns --external:fs --external:net --external:tls --external:path --external:stream --external:string_decoder --external:os --external:url --external:zlib --external:buffer --external:node:* \
  --outfile="$OUT/recovery-entry.js" --log-level=error )
ls -l "$OUT/recovery-entry.js"

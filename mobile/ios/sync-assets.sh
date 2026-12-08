#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEST="$ROOT/mobile/ios/Sources/Pantry/www"
rm -rf "$DEST"
mkdir -p "$DEST/static"
cp -r "$ROOT/static/." "$DEST/static/"
cp "$ROOT/static/index.html" "$DEST/index.html"
echo "Synced web assets to $DEST"

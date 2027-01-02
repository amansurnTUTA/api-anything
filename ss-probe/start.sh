#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
WORK="/tmp/ss"
mkdir -p "$WORK"
node "$DIR/gen-config.mjs"
"$DIR/bin/sing-box" run -c "$WORK/sing-box.json" > "$WORK/sing-box.log" 2>&1 &
echo $! > "$WORK/sing-box.pid"
for i in $(seq 1 40); do
  if (echo > /dev/tcp/127.0.0.1/25345) 2>/dev/null; then break; fi
  sleep 0.5
done
cat "$WORK/sing-box.log" || true
export PROXY_URL="http://127.0.0.1:25345"
exec node "$DIR/probe.mjs"

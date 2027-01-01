#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
BIN="$DIR/bin"
WORK="/tmp/warp"
mkdir -p "$WORK"
cd "$WORK"
rm -f wgcf-account.toml wgcf-profile.conf wireproxy.conf
"$BIN/wgcf" register --accept-tos
"$BIN/wgcf" generate
cat > wireproxy.conf <<CONF
WGConfig = $WORK/wgcf-profile.conf
[http]
BindAddress = 127.0.0.1:25345
[Socks5]
BindAddress = 127.0.0.1:25344
CONF
"$BIN/wireproxy" -c wireproxy.conf > /tmp/wireproxy.log 2>&1 &
echo $! > /tmp/wireproxy.pid
for i in $(seq 1 40); do
  if (echo > /dev/tcp/127.0.0.1/25345) 2>/dev/null; then break; fi
  sleep 0.5
done
tail -20 /tmp/wireproxy.log || true
export PROXY_URL="http://127.0.0.1:25345"
exec node "$DIR/probe.mjs"

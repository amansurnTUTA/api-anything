#!/usr/bin/env bash
set -euo pipefail
mkdir -p bin
curl -fsSL -o bin/sb.tgz https://github.com/SagerNet/sing-box/releases/download/v1.11.0/sing-box-1.11.0-linux-amd64.tar.gz
tar -xzf bin/sb.tgz -C bin
SB=$(find bin -name sing-box -type f | head -1)
chmod +x "$SB"
cp "$SB" bin/sing-box
rm -rf bin/sing-box-* bin/sb.tgz
ls -la bin

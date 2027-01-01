#!/usr/bin/env bash
set -euo pipefail
mkdir -p bin
curl -fsSL -o bin/wgcf https://github.com/ViRb3/wgcf/releases/download/v2.3.1/wgcf_2.3.1_linux_amd64
curl -fsSL -o bin/wireproxy.tgz https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_linux_amd64.tar.gz
tar -xzf bin/wireproxy.tgz -C bin
rm -f bin/wireproxy.tgz
chmod +x bin/wgcf bin/wireproxy
ls -la bin

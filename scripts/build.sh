#!/bin/bash
# Build the dependency-free ESM host package.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

rm -rf lib
mkdir -p lib
cp src/*.js lib/
echo "=== Build complete ==="

#!/usr/bin/env sh
set -eu
nous_root="$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)"
cd "$nous_root"
bun run check
if [ "${1:-}" = "--all" ]; then
    bun run test
fi

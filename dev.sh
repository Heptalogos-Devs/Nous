#!/usr/bin/env bash
NOUS_REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
export NOUS_REPO_ROOT
export TEMP="$NOUS_REPO_ROOT/temp/runtime"
export TMP="$TEMP"
export TMPDIR="$TEMP"
export BUN_INSTALL_CACHE_DIR="$NOUS_REPO_ROOT/temp/cache/bun"
export npm_config_cache="$NOUS_REPO_ROOT/temp/cache/npm"
export UV_CACHE_DIR="$NOUS_REPO_ROOT/temp/cache/uv"
export UV_PYTHON_INSTALL_DIR="$NOUS_REPO_ROOT/temp/tools/python"
export XDG_CACHE_HOME="$NOUS_REPO_ROOT/temp/cache/xdg"
export ZVEC_GREP_HOME="$NOUS_REPO_ROOT/temp/tools/zvec-grep/runtime"
export ZVEC_GREP_MODEL_CACHE="$NOUS_REPO_ROOT/temp/tools/zvec-grep/models"
mkdir -p "$TEMP" "$BUN_INSTALL_CACHE_DIR" "$npm_config_cache" \
    "$UV_CACHE_DIR" "$UV_PYTHON_INSTALL_DIR" "$XDG_CACHE_HOME" \
    "$ZVEC_GREP_HOME" "$ZVEC_GREP_MODEL_CACHE"

for nous_bin in "$NOUS_REPO_ROOT/temp/tools/codegraph/node_modules/.bin" "$NOUS_REPO_ROOT/temp/tools/zvec-grep/node_modules/@zvec/zvec-grep/bin"; do
    case ":$PATH:" in *":$nous_bin:"*) ;; *) PATH="$nous_bin:$PATH" ;; esac
done
export PATH
if [ "${1:-env}" = "env" ]; then
    return 0 2>/dev/null || exit 0
fi
if (cd -- "$NOUS_REPO_ROOT" && uv run --no-project --with tomlkit python -B "$NOUS_REPO_ROOT/scripts/workspace.py" "$1"); then
    return 0 2>/dev/null || exit 0
else
    nous_status=$?
    return "$nous_status" 2>/dev/null || exit "$nous_status"
fi

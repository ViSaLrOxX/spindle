#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ -x "$root/spindle" ]; then
    exec "$root/spindle" "$@"
fi
case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) printf '%s\n' 'No bundled binary for this system; build with Go.' >&2; exit 1 ;;
esac
case "$(uname -m)" in
    aarch64|arm64) arch=arm64 ;;
    x86_64|amd64) arch=amd64 ;;
    *) printf '%s\n' 'No bundled binary for this CPU; build with Go.' >&2; exit 1 ;;
esac
binary="$root/bin/spindle-$os-$arch"
if [ ! -x "$binary" ]; then
    printf '%s\n' 'No bundled binary found. Run: go build -o spindle .' >&2
    exit 1
fi
export SPINDLE_RENDER_SCRIPT="${SPINDLE_RENDER_SCRIPT:-$root/browser/render.mjs}"
exec "$binary" "$@"

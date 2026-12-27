#!/bin/sh
# The lane embeds a bundled DOM library. Generate it once before building:
#   native/build.sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/../lab-native/js"
npm ci
npm run build
mkdir -p "$here/gen"
cp ../gen/dom.js "$here/gen/dom.js"
cd "$here/../lab-native"
go run ./compile "$here/gen/dom.js" "$here/gen/dom.qbc"
cp js/shim.js "$here/shim.js"
go run ./compile "$here/shim.js" "$here/gen/shim.qbc"

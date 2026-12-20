#!/usr/bin/env bash
# Cross-compile with the repository's pinned compiler and Node headers. The npm
# package needs neither a compiler nor an install script on a user's machine.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
[[ -f $root/flake.lock ]] || root=$(dirname "$root")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
zig=${ZIG_ROOT:-$(nix build --inputs-from "$root" nixpkgs#zig_0_15 --no-link --print-out-paths)}
node=${NODE_ROOT:-$(nix build --inputs-from "$root" nixpkgs#nodejs_24 --no-link --print-out-paths)}
cd "$work"
export SOURCE_DATE_EPOCH=0
"$zig/bin/zig" cc -target x86_64-windows-gnu -DNAPI_VERSION=8 -Os -Wall -Wextra -Werror \
  -I"$node/include/node" -isystem "$zig/lib/zig/libc/include/any-windows-any" \
  -nostdlib -shared -s "$here/folder.c" -o folder.node -lkernel32
if [[ ${1:-} == --check ]]; then
  cmp folder.node "$here/folder.node"
else
  install -m 644 folder.node "$here/folder.node"
fi

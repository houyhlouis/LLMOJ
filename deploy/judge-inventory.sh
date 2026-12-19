#!/bin/bash
set -euo pipefail
prefix=/opt/LLMOJ
args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --prefix) prefix="${2:?--prefix needs a directory}"; shift 2 ;;
    --json) args+=(--json); shift ;;
    *) echo "Usage: $0 [--prefix DIR] [--json]" >&2; exit 2 ;;
  esac
done
exec "$prefix/runtime/node/bin/node" "$prefix/deploy/judge-inventory.mjs" --root "$prefix" "${args[@]}"

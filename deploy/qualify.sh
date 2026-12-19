#!/bin/bash
# Run the installed judge in an isolated delegated unit. Results go to standard output.
set -euo pipefail
prefix=/opt/LLMOJ
args=()
usage() { echo "Usage: $0 [--prefix DIRECTORY] [--json]" >&2; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --prefix)
      if [[ $# -lt 2 || "$2" != /* ]]; then usage; exit 2; fi
      prefix="$2"
      shift 2 ;;
    --json) args+=(--json); shift ;;
    --help) usage; exit 0 ;;
    *) usage; exit 2 ;;
  esac
done
exec "$prefix/runtime/node/bin/node" "$prefix/deploy/qualify.mjs" "${args[@]}"

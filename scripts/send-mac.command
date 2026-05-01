#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

if [ "$#" -eq 0 ]; then
  read -r -p "File or folder path to send: " target
  set -- "$target"
fi

node ./src/cli.js send "$@"

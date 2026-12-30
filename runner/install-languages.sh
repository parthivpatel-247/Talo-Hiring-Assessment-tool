#!/usr/bin/env bash
# Installs the latest Piston package for each language Talo offers (src/lib/coderunner.ts).
# Runs inside the compose network, so the package API is never exposed. Safe to re-run.
set -euo pipefail
cd "$(dirname "$0")"
NET="$(basename "$PWD" | tr -cd 'a-z0-9_-')_default" # docker compose names the network after the folder
WANT="python java gcc node typescript mono go kotlin ruby" # gcc gives C and C++; node gives JavaScript; mono gives C#
DOCKER_CMD="${DOCKER_CMD:-docker}"
api() { $DOCKER_CMD run --rm --network "$NET" curlimages/curl:8.8.0 -sS "$@"; }
LIST="$(api http://piston:2000/api/v2/packages)"
for lang in $WANT; do
  ver="$(printf '%s' "$LIST" | $DOCKER_CMD run --rm -i ghcr.io/jqlang/jq:1.7.1 -r --arg l "$lang" '[.[] | select(.language == $l) | .language_version] | last // empty')"
  if [ -z "$ver" ]; then echo "!! no package for $lang"; continue; fi
  echo "-> $lang $ver"
  api -X POST -H 'Content-Type: application/json' -d "{\"language\":\"$lang\",\"version\":\"$ver\"}" http://piston:2000/api/v2/packages; echo
done
echo "Installed runtimes:"
api http://piston:2000/api/v2/runtimes

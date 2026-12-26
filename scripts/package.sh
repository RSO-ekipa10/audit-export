#!/usr/bin/env bash
# The package of the function: dist/, host.json, package.json and the production dependencies, as Azure unpacks it.
#   package.sh <file.zip>
# Needs a build (npm run build) and zip. Installs into a folder of its own, so node_modules here keeps what the tests need.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
zip=$(realpath -m "${1:?package.sh <file.zip>}")
[[ -d "$root/dist/functions" ]] || { echo "no dist/functions: run npm run build first" >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -r "$root/dist" "$root/host.json" "$root/package.json" "$root/package-lock.json" "$work/"
npm ci --prefix "$work" --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error
rm -rf "$work/package-lock.json" "$work/node_modules/.package-lock.json" "$work/node_modules/.bin"

rm -f "$zip"
(cd "$work" && zip --quiet --recurse-paths -X "$zip" .)
echo "$(basename "$zip"): $(du -h "$zip" | cut -f1), $(find "$work" -type f | wc -l) files"

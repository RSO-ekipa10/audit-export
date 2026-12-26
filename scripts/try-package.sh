#!/usr/bin/env bash
# Tries a package before it is deployed: holds what is in it against what should be, loads the function as the host does
# and asks it once. A dependency that is only among the dev ones shows here and not on Azure.
#   try-package.sh <file.zip>
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
zip=$(realpath "${1:?try-package.sh <file.zip>}")
work=$(mktemp -d)
host=
trap '[[ -z "$host" ]] || kill "$host" 2> /dev/null || true; rm -rf "$work"' EXIT
die() { echo "::error::$*"; exit 1; }

unzip -q "$zip" -d "$work"
cd "$work"
found=$(find . -mindepth 1 -maxdepth 1 -printf '%f\n' | sort | tr '\n' ' ')
[[ "$found" == "dist host.json node_modules package.json " ]] || die "the package holds: $found"
for name in $(jq -r '.devDependencies | keys[]' package.json); do
  [[ ! -e "node_modules/$name" ]] || die "$name is only for development and is in the package"
done

# The files "main" names, as the host reads it. Outside the host the library says that it runs in test mode.
compgen -G "$(jq -r .main package.json)" > /dev/null || die "\"main\" of package.json names no file"
for file in dist/functions/*.js; do
  node --input-type=module -e "await import('$work/$file')" > /dev/null 2>&1 || die "$file does not load from the package"
done

# The stand-in for the host is no part of the package, it only runs on its dependencies.
mkdir scripts && cp "$root/scripts/local-host.mjs" scripts/
AUDIT_API_BASE_URL=http://127.0.0.1:9 LOCAL_HOST_PORT=${TRY_PORT:-7079} node scripts/local-host.mjs > host.log 2>&1 &
host=$!
answer=
for _ in $(seq 50); do
  if answer=$(curl -s -m 5 -w '\n%{http_code}' "http://127.0.0.1:${TRY_PORT:-7079}/api/audit-export"); then break; fi
  sleep 0.2
done
[[ "${answer##*$'\n'}" == 401 && "$answer" == *urn:chance:problem:unauthorized* ]] \
  || die "without a token the function answered: ${answer:-nothing} $(tail -n 5 host.log)"
echo "the package has what it needs: the function loads and refuses a caller without a token"

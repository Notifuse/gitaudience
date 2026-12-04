#!/usr/bin/env bash
# Fails when a message of the console is not extracted into the Lingui
# catalogs (AGENTS.md §8). Runs `lingui extract --clean` and compares the
# catalogs; the working tree is left as it was.
set -euo pipefail
cd "$(dirname "$0")/../apps/console"

snapshot=$(mktemp -d)
trap 'rm -rf "$snapshot"' EXIT
cp -R src/locales "$snapshot/locales"

pnpm exec lingui extract --clean > /dev/null
if ! diff -r "$snapshot/locales" src/locales > "$snapshot/diff.txt"; then
  rm -rf src/locales && cp -R "$snapshot/locales" src/locales
  echo "i18n-check: the Lingui catalogs are not up to date; run 'pnpm --filter @gitaudience/console run i18n:extract' and translate the new messages:" >&2
  cat "$snapshot/diff.txt" >&2
  exit 1
fi
echo "i18n-check: catalogs up to date"

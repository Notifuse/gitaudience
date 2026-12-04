#!/usr/bin/env bash
# make perf (AGENTS.md §4 and §7, fiche 18): the CI set of 100,000 people,
# produced by `gitaudience seed --scenario perf` (fiche 23) and kept in cache
# by key (version of the generator, last migration, fingerprint of the migrations and of the writer, seed) as a pg_dump; then
# the perf tests (`*.perf.test.ts`, vitest project `perf`): plan assertions
# are blocking, p95 times are reported (.perf/report.md).
#
# A Postgres 18 container `gitaudience_perf`, initialised with the roles
# script of deploy/postgres/ and the reference settings of model §8 (scaled
# to the memory of the container), pg_stat_statements and auto_explain
# loaded. The base is generated once per key (PERF_CACHE_DIR, by default
# ~/.cache/gitaudience/perf); every run restores it in a fresh container,
# so the tests that write (sync, starred lists, enrichments) start from the
# same base. PERF_KEEP=1 keeps the container after the run. The key does not
# see a change of the write functions without a migration: such a change
# raises GENERATOR_VERSION (packages/fixtures/src/version.ts, #96), and
# PERF_REGENERATE=1 generates the base again whatever the cache (the CI does
# it once a week, .github/workflows/perf-weekly.yml). PERF_PREVIOUS_REPORT
# (the results.jsonl of a previous run) lets T18.9 report the change of each
# size.
set -euo pipefail
cd "$(dirname "$0")/../.."

CONTAINER="${PERF_CONTAINER:-gitaudience_perf}"
VOLUME="${PERF_VOLUME:-gitaudience_perf_data}"
PORT="${PERF_POSTGRES_PORT:-55532}"
SEED=1
# A fixed `now` (fiche 23: the cache key holds no date): the day of the record of the public figures.
NOW=2026-11-17T00:00:00.000Z
CACHE_DIR="${PERF_CACHE_DIR:-$HOME/.cache/gitaudience/perf}"
REPORT_DIR=.perf

# Passwords of the test cluster (test/support/postgres/container.ts): the perf tests connect as in the tests.
SUPER_PASSWORD=postgres-test
MIGRATE_PASSWORD=gitaudience-test
API_PASSWORD=gitaudience-test
WORKER_PASSWORD=gitaudience-test

generator=$(sed -n 's/^export const GENERATOR_VERSION = \([0-9]*\);.*/\1/p' packages/fixtures/src/version.ts)
migration=$(node -e "const fs=require('node:fs');const j=JSON.parse(fs.readFileSync('packages/db/migrations/meta/_journal.json','utf8'));process.stdout.write(j.entries.sort((a,b)=>a.idx-b.idx).at(-1).tag)")
# A fingerprint of the content of every migration: a migration changed in place (the v16 starting migration, while the
# branch is not merged) never reuses a stale base.
migrations_hash=$(cat packages/db/migrations/*.sql | shasum -a 256 | cut -c1-12)
# A fingerprint of the writer of the fictitious data and of the write functions it calls: while the branch v16 keeps
# GENERATOR_VERSION at 25 (fiche 23), a change of what the generation writes never reuses a stale base either.
writer_hash=$(find packages/fixtures/src packages/db/src -name '*.ts' ! -name '*.test.ts' \( -path '*/fixtures/src/*' -o -name write.ts \) \
  | LC_ALL=C sort | xargs cat | shasum -a 256 | cut -c1-12)
[ -n "$generator" ] && [ -n "$migration" ] && [ -n "$migrations_hash" ] && [ -n "$writer_hash" ] || { echo "perf: cannot read the cache key" >&2; exit 2; }
KEY="g${generator}-${migration}-${migrations_hash}-w${writer_hash}-s${SEED}"
DUMP="$CACHE_DIR/perf-$KEY.dump"
# T02.2 (v16): the durations of the installation (migrate on an empty base, then seed), measured when the base is
# generated and kept with it, so that a run on the cached base reports them too.
INSTALL="$CACHE_DIR/perf-$KEY.install.jsonl"
mkdir -p "$CACHE_DIR" "$REPORT_DIR"
# The results of the previous run are kept for T18.9 (the change of each size), unless PERF_PREVIOUS_REPORT names others.
if [ -f "$REPORT_DIR/results.jsonl" ]; then cp "$REPORT_DIR/results.jsonl" "$CACHE_DIR/previous-results.jsonl"; fi
if [ -z "${PERF_PREVIOUS_REPORT:-}" ] && [ -f "$CACHE_DIR/previous-results.jsonl" ]; then
  PERF_PREVIOUS_REPORT="$CACHE_DIR/previous-results.jsonl"
fi
rm -f "$REPORT_DIR"/*

url() { echo "postgres://$1:$2@127.0.0.1:$PORT/${3:-gitaudience}"; }
psql_super() { docker exec -i -u postgres "$CONTAINER" psql -v ON_ERROR_STOP=1 -q -U postgres -d gitaudience "$@"; }

cleanup() {
  if [ "${PERF_KEEP:-0}" != "1" ]; then
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    docker volume rm "$VOLUME" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

if [ "${PERF_REUSE:-0}" = "1" ] && docker ps --format '{{.Names}}' | grep -qx "$CONTAINER"; then
  # PERF_REUSE=1: the tests again on the container kept by a previous run (PERF_KEEP=1), without restoring it.
  PERF_KEEP=1
  status=0
  PERF_POSTGRES_HOST=127.0.0.1 PERF_POSTGRES_PORT="$PORT" PERF_REPORT_DIR="$PWD/$REPORT_DIR" \
    pnpm exec vitest run --project perf "$@" || status=$?
  PERF_PREVIOUS_REPORT="${PERF_PREVIOUS_REPORT:-}" node test/perf/report.mjs "$REPORT_DIR" "$KEY" "reused container"
  exit $status
fi
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
docker volume rm "$VOLUME" >/dev/null 2>&1 || true
# Reference settings of deploy/postgres/postgresql.reference.conf (model §8), for a container of about 8 GB:
# shared_buffers 25 %, effective_cache_size 75 %,
# work_mem 32MB, maintenance_work_mem 1GB, max_wal_size 8GB; pg_stat_statements (dev and perf) and auto_explain.
docker run -d --name "$CONTAINER" \
  -e POSTGRES_PASSWORD="$MIGRATE_PASSWORD" \
  -e GITAUDIENCE_TEST_ADMIN_PASSWORD="$SUPER_PASSWORD" \
  -v "$PWD/deploy/postgres/roles.sql:/gitaudience/roles.sql:ro" \
  -v "$PWD/deploy/postgres/initdb/10-roles.sh:/docker-entrypoint-initdb.d/10-roles.sh:ro" \
  -v "$PWD/test/support/postgres/99-test-admin.sh:/docker-entrypoint-initdb.d/99-test-admin.sh:ro" \
  -v "$VOLUME:/var/lib/postgresql" \
  -p "127.0.0.1:$PORT:5432" \
  --shm-size=1g \
  postgres:18 \
  -c shared_buffers=2GB -c effective_cache_size=6GB -c work_mem=32MB -c maintenance_work_mem=1GB \
  -c max_wal_size=8GB -c checkpoint_timeout=30min -c max_connections=100 \
  -c shared_preload_libraries=pg_stat_statements,auto_explain -c pg_stat_statements.track=all \
  -c track_io_timing=on >/dev/null

for _ in $(seq 1 60); do
  if docker exec "$CONTAINER" pg_isready -h 127.0.0.1 -U gitaudience -d gitaudience >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$CONTAINER" pg_isready -h 127.0.0.1 -U gitaudience -d gitaudience >/dev/null

started=$(date +%s)
if [ "${PERF_REGENERATE:-0}" = "1" ]; then
  echo "perf: PERF_REGENERATE=1, the cached base $DUMP is generated again"
  rm -f "$DUMP" "$INSTALL"
fi
if [ -f "$DUMP" ]; then
  echo "perf: restoring the CI set from the cache ($DUMP)"
  docker cp "$DUMP" "$CONTAINER:/tmp/perf.dump"
  docker exec -e PGPASSWORD="$MIGRATE_PASSWORD" "$CONTAINER" pg_restore -h 127.0.0.1 -U gitaudience -d gitaudience --no-owner --no-privileges -j 4 /tmp/perf.dump
  docker exec "$CONTAINER" rm -f /tmp/perf.dump
  # A restored base has no visibility map yet (no index-only scan) nor statistics: as a base kept by autovacuum.
  psql_super -c 'VACUUM (INDEX_CLEANUP ON, ANALYZE)'
  generated=cached
  if [ -f "$INSTALL" ]; then cat "$INSTALL" >>"$REPORT_DIR/results.jsonl"; fi
else
  echo "perf: no cache for $KEY: migrate, then gitaudience seed --scenario perf (long: once per key)"
  migrate_start=$(date +%s)
  env -u POSTGRES_PASSWORD DATABASE_URL="$(url gitaudience "$MIGRATE_PASSWORD")" pnpm --silent --filter @gitaudience/api run migrate:dev
  migrate_seconds=$(($(date +%s) - migrate_start))
  seed_start=$(date +%s)
  # The world is drawn person by person; a larger heap than the default leaves room to the lists of a pass.
  env -u POSTGRES_PASSWORD NODE_OPTIONS="--max-old-space-size=6144" DATABASE_URL="$(url gitaudience "$WORKER_PASSWORD")" \
    pnpm --silent --filter @gitaudience/api run seed:dev \
    --scenario perf --seed "$SEED" --now "$NOW"
  seed_seconds=$(($(date +%s) - seed_start))
  psql_super -c 'VACUUM (INDEX_CLEANUP ON, ANALYZE)'
  tmp="$DUMP.tmp"
  docker exec -e PGPASSWORD="$MIGRATE_PASSWORD" "$CONTAINER" pg_dump -h 127.0.0.1 -U gitaudience -d gitaudience -Fc -Z 1 -f /tmp/perf.dump
  docker cp "$CONTAINER:/tmp/perf.dump" "$tmp"
  docker exec "$CONTAINER" rm -f /tmp/perf.dump
  mv "$tmp" "$DUMP"
  generated="generated in ${seed_seconds}s"
  echo "{\"test\":\"T23.17\",\"kind\":\"generation\",\"key\":\"$KEY\",\"seconds\":$seed_seconds}" >>"$REPORT_DIR/results.jsonl"
  # T02.2 (v16): installation on the CI set, each step measured and reported.
  {
    echo "{\"test\":\"T02.2\",\"kind\":\"migrate\",\"key\":\"$KEY\",\"seconds\":$migrate_seconds}"
    echo "{\"test\":\"T02.2\",\"kind\":\"seed\",\"key\":\"$KEY\",\"seconds\":$seed_seconds}"
  } >"$INSTALL"
  cat "$INSTALL" >>"$REPORT_DIR/results.jsonl"
fi
psql_super -c 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements' -c 'GRANT pg_read_all_stats TO gitaudience' \
  -c 'ANALYZE'
psql_super -c 'SELECT pg_stat_statements_reset()' >/dev/null
echo "perf: base ready ($generated, $(($(date +%s) - started))s), key $KEY"

# One vitest run per file, in the order of their names: the files that read run before those that write, on
# the same restored base (vitest orders files by their past durations, whatever the sequencer of a project).
status=0
for file in $(ls test/perf/*.perf.test.ts | sort); do
  PERF_POSTGRES_HOST=127.0.0.1 PERF_POSTGRES_PORT="$PORT" PERF_CACHE_KEY="$KEY" PERF_CACHE_DIR="$CACHE_DIR" PERF_REPORT_DIR="$PWD/$REPORT_DIR" \
    PERF_PREVIOUS_REPORT="${PERF_PREVIOUS_REPORT:-}" \
    pnpm exec vitest run --project perf "$file" || status=1
done
PERF_PREVIOUS_REPORT="${PERF_PREVIOUS_REPORT:-}" node test/perf/report.mjs "$REPORT_DIR" "$KEY" "$generated"
exit $status

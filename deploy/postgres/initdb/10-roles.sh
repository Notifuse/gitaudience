#!/bin/sh
# Bootstrap one application account; administrative access is local peer only.
set -eu
: "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required}"
if [ "${POSTGRES_USER:-postgres}" != postgres ]; then
  echo 'GitAudience requires postgres as the internal bootstrap administrator' >&2
  exit 1
fi
psql --no-psqlrc --username postgres --dbname "${POSTGRES_DB:-postgres}" \
  -v app_password="$POSTGRES_PASSWORD" -f "${GITAUDIENCE_ROLES_SQL:-/gitaudience/roles.sql}"
cat > "$PGDATA/pg_hba.conf" <<'HBA'
local all postgres peer
local all all scram-sha-256
host all postgres all reject
host all all all scram-sha-256
HBA

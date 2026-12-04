#!/bin/sh
# Testcontainers only: TCP administration is needed to clone isolated databases.
set -eu
psql --no-psqlrc --username postgres --dbname postgres -v admin_password="$GITAUDIENCE_TEST_ADMIN_PASSWORD" <<'SQL'
ALTER ROLE postgres PASSWORD :'admin_password';
SQL
hba="$PGDATA/pg_hba.conf"
{ printf '%s\n' 'host all postgres 0.0.0.0/0 scram-sha-256' 'host all postgres ::0/0 scram-sha-256'; cat "$hba"; } > "$hba.test"
mv "$hba.test" "$hba"

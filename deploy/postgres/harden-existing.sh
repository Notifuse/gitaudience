#!/bin/sh
# Explicit maintenance of a dedicated Compose cluster. Run as OS user postgres
# only after backing up and stopping api/worker. Keeps data and passwords intact.
set -eu
psql --no-psqlrc --username postgres --dbname gitaudience --set ON_ERROR_STOP=1 <<'SQL'
BEGIN;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_database WHERE NOT datistemplate AND datname NOT IN ('postgres','gitaudience')) THEN
    RAISE EXCEPTION 'This maintenance script requires a dedicated GitAudience cluster';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_database d JOIN pg_roles r ON r.oid=d.datdba WHERE d.datname='gitaudience' AND r.rolname='gitaudience') THEN
    RAISE EXCEPTION 'The database must be owned by gitaudience';
  END IF;
END $$;
ALTER ROLE gitaudience NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='gitaudience_api') THEN ALTER ROLE gitaudience_api NOLOGIN; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='gitaudience_worker') THEN ALTER ROLE gitaudience_worker NOLOGIN; END IF;
END $$;
ALTER ROLE postgres PASSWORD NULL;
COMMIT;
SQL
cat > "$PGDATA/pg_hba.conf" <<'HBA'
local all postgres peer
local all all scram-sha-256
host all postgres all reject
host all all all scram-sha-256
HBA
psql --no-psqlrc --username postgres --dbname gitaudience --set ON_ERROR_STOP=1 -c 'SELECT pg_reload_conf()'

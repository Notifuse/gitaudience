#!/bin/sh
# GitAudience: backup of the database (stack.md « Sauvegardes », fiche 22).
#
# Runs pg_dump inside the postgres container of the reference compose (the
# same major version as the server), as the role gitaudience (owner of the
# schema), in the custom format, and writes the dump on the host:
#   <directory>/gitaudience-<UTC date and time>.dump
# The password is the POSTGRES_PASSWORD of the container itself, read
# inside it: it never appears on a command line, in the output nor in a file.
#
# Usage: deploy/backup.sh [directory]      (default: ./backups)
# Optional environment:
#   POSTGRES_CONTAINER    the Postgres container (default: the service postgres
#                         of the compose project COMPOSE_PROJECT_NAME, gitaudience)
#   GITAUDIENCE_DB_NAME   the database (default: gitaudience); an identifier only
#                         (letters, digits, _), never a connection string
#
# Restore into an empty database of the same version, for example:
#   docker exec -i <container> sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" \
#     pg_restore --host=127.0.0.1 --username=gitaudience --dbname=gitaudience \
#     --no-owner --no-privileges --exit-on-error' < gitaudience-<date>.dump
set -eu
# Byte ranges in the patterns below, whatever the locale of the host.
export LC_ALL=C

# The dump holds personal data: readable by its owner only.
umask 077

directory="${1:-./backups}"
database="${GITAUDIENCE_DB_NAME-gitaudience}"
project="${COMPOSE_PROJECT_NAME:-gitaudience}"

# An identifier only: pg_dump reads a connection string in --dbname, which could send the password elsewhere.
case "$database" in
  '' | *[!A-Za-z0-9_]*)
    echo "backup: GITAUDIENCE_DB_NAME must be an identifier (letters, digits, _)" >&2
    exit 1
    ;;
esac

container="${POSTGRES_CONTAINER:-}"
if [ -z "$container" ]; then
  container="$(docker ps --quiet \
    --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=postgres")"
fi
case "$container" in
  '')
    echo "backup: no running postgres container (compose project $project); set POSTGRES_CONTAINER" >&2
    exit 1
    ;;
  *[[:space:]]*)
    echo "backup: several postgres containers in compose project $project; set POSTGRES_CONTAINER" >&2
    exit 1
    ;;
esac

mkdir -p "$directory"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
# The partial dump: a file of its own (mktemp, mode 600 from its creation) in the destination directory.
partial="$(mktemp "$directory/.gitaudience-backup.XXXXXXXX")"
trap 'rm -f "$partial"' EXIT
trap 'exit 1' HUP INT TERM

# The single quotes keep $POSTGRES_PASSWORD and $1 for the shell of the container; the host is explicit.
# shellcheck disable=SC2016
docker exec "$container" sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" exec pg_dump --host=127.0.0.1 --port=5432 --username=gitaudience --no-password --format=custom --dbname="$1"' \
  sh "$database" >"$partial"

if [ ! -s "$partial" ]; then
  echo "backup: pg_dump wrote nothing" >&2
  exit 1
fi

# The dated name, never an existing file: ln fails when the name is taken (two backups in the same second).
file="$directory/gitaudience-$stamp.dump"
n=1
until ln "$partial" "$file" 2>/dev/null; do
  if [ ! -e "$file" ]; then
    echo "backup: cannot write $file" >&2
    exit 1
  fi
  n=$((n + 1))
  file="$directory/gitaudience-$stamp-$n.dump"
done
rm -f "$partial"
trap - EXIT
echo "backup: $file"

#!/bin/sh
# Give the application a role of its own instead of the cluster superuser.
#
# The postgres image makes POSTGRES_USER a superuser, and until this script
# the API connected as that user - so a SQL injection, or anyone holding the
# API's database URL, held the whole cluster: every database, COPY ... TO
# PROGRAM, the lot. The API needs none of that. It needs to own the `unidash`
# database and the tables in it, and this role does exactly that.
#
#   superuser  POSTGRES_SUPERUSER (default postgres) / POSTGRES_PASSWORD
#              used by: the restore drill, which creates a scratch database
#   app role   POSTGRES_APP_USER (default unidash_app) / POSTGRES_APP_PASSWORD
#              used by: the API, the backup, restore.py
#
# RUN AUTOMATICALLY ONLY ON A NEW VOLUME. The image runs
# /docker-entrypoint-initdb.d/* once, when it initialises an empty data
# directory, and never again. For a volume that already exists, run it by
# hand - it is idempotent, and also hands over tables an earlier version
# created as the superuser:
#
#   docker compose exec postgres sh /docker-entrypoint-initdb.d/10-unidash-app-role.sh
#
# (OPERATIONS.md, "Moving an existing database to the app role", has the
# whole sequence.)
#
# The password travels as a psql variable and is quoted by psql itself
# (:'app_password'), so no character in it can end the string early.
#
# The body is a function run in a subshell because the image SOURCES a *.sh
# in initdb.d that is not executable (a plain git checkout does not keep the
# bit): `set -eu` and `exit` inside a subshell cannot leak into the image's
# own entrypoint, and a failure still stops it, since the entrypoint runs
# under `set -e`.

unidash_app_role() (
set -eu

APP_USER="${POSTGRES_APP_USER:-unidash_app}"
DB="${POSTGRES_DB:-unidash}"
# The *_FILE forms are what compose passes: the values live in the settings
# volume, not in the environment. The image's entrypoint resolves
# POSTGRES_USER_FILE itself during init; run by hand, this reads the file.
SUPER="${POSTGRES_USER:-}"
if [ -z "$SUPER" ] && [ -n "${POSTGRES_USER_FILE:-}" ] && [ -r "$POSTGRES_USER_FILE" ]; then
  SUPER=$(cat "$POSTGRES_USER_FILE")
fi
SUPER="${SUPER:-postgres}"
if [ -z "${POSTGRES_APP_PASSWORD:-}" ] && [ -n "${POSTGRES_APP_PASSWORD_FILE:-}" ] && [ -r "$POSTGRES_APP_PASSWORD_FILE" ]; then
  POSTGRES_APP_PASSWORD=$(cat "$POSTGRES_APP_PASSWORD_FILE")
fi

if [ -z "${POSTGRES_APP_PASSWORD:-}" ]; then
  echo "10-unidash-app-role: ERROR neither POSTGRES_APP_PASSWORD nor a readable POSTGRES_APP_PASSWORD_FILE" >&2
  exit 1
fi
if [ "$APP_USER" = "$SUPER" ]; then
  echo "10-unidash-app-role: ERROR POSTGRES_APP_USER must differ from the superuser ($SUPER)" >&2
  exit 1
fi

psql -v ON_ERROR_STOP=1 --no-psqlrc --username "$SUPER" --dbname "$DB" \
  -v app_user="$APP_USER" -v app_password="$POSTGRES_APP_PASSWORD" -v db="$DB" <<'SQL'
-- Created if missing, password (re)set either way, so re-running this after a
-- password change in the settings volume is how it reaches the database.
SELECT format('CREATE ROLE %I LOGIN', :'app_user')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_user') \gexec
ALTER ROLE :"app_user" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION
  PASSWORD :'app_password';

-- Owning the database is what lets it create its schema on first start
-- (public is owned by pg_database_owner from PostgreSQL 15 on).
ALTER DATABASE :"db" OWNER TO :"app_user";

-- Anything already there - a volume from before this script - changes hands
-- too, or the app could read its tables but not migrate them. Sequences
-- owned by a table's column follow the table.
SELECT format('ALTER TABLE %I.%I OWNER TO %I', schemaname, tablename, :'app_user')
  FROM pg_tables WHERE schemaname = 'public' \gexec
SELECT format('ALTER SEQUENCE %I.%I OWNER TO %I', sequence_schema, sequence_name, :'app_user')
  FROM information_schema.sequences s
 WHERE sequence_schema = 'public'
   AND NOT EXISTS (SELECT 1 FROM pg_depend d
                    WHERE d.objid = format('%I.%I', s.sequence_schema, s.sequence_name)::regclass
                      AND d.deptype IN ('a', 'i')) \gexec
SQL

echo "10-unidash-app-role: $APP_USER owns database $DB"
)

unidash_app_role

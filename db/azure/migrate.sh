#!/usr/bin/env bash
# Applies db/azure/00_platform.sql and then each supabase/migrations/*.sql once,
# to the database the PG* environment variables point at.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
psql -X -q -v ON_ERROR_STOP=1 -f "$ROOT/db/azure/00_platform.sql"
for f in "$ROOT"/supabase/migrations/*.sql; do
  name=$(basename "$f")
  case "$name" in *[!A-Za-z0-9_.-]*) echo "unexpected migration file name: $name"; exit 1;; esac
  applied=$(psql -X -A -t -v ON_ERROR_STOP=1 -c "select count(*) from tide_meta.applied_migrations where name = '$name'")
  if [ "$applied" = "1" ]; then echo "already applied: $name"; continue; fi
  echo "applying: $name"
  { echo "begin;"; cat "$f"; echo; echo "insert into tide_meta.applied_migrations (name) values ('$name');"; echo "commit;"; } \
    | psql -X -q -v ON_ERROR_STOP=1
done

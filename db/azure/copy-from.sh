#!/usr/bin/env bash
# Copies all of The Tide's data from SOURCE_DB_URL (Supabase) into the database
# that the PG* environment variables point at (Azure), inside one transaction.
# Each table streams from the source straight into the target session: the data
# never touches disk, and only row counts are printed. Refuses to copy into a
# database that already holds releases.
set -euo pipefail
: "${SOURCE_DB_URL:?Set SOURCE_DB_URL to the source database connection string.}"

existing=$(psql -X -A -t -c "select count(*) from public.releases")
if [ "$existing" != "0" ]; then echo "::error::The target already has $existing releases; not copying again."; exit 1; fi

tables="auth.users public.projects public.project_members public.record_identities public.releases public.release_records public.publication_events public.session_states public.checklist_items public.gm_notes public.print_jobs public.print_attempts public.builds public.activity_events public.project_invites"

script=$(mktemp)
trap 'rm -f "$script"' EXIT
echo "begin;" > "$script"
for t in $tables; do
  schema=${t%%.*}; name=${t#*.}
  if [ "$t" = "auth.users" ]; then
    cols="id,email"
  else
    cols=$(psql -X -A -t -c "select string_agg(quote_ident(column_name), ',' order by ordinal_position) from information_schema.columns where table_schema = '$schema' and table_name = '$name' and is_generated = 'NEVER'")
  fi
  echo "\\copy $t ($cols) from program 'psql \"\$SOURCE_DB_URL\" -X -q -c \"copy (select $cols from $t) to stdout with (format csv)\"' with (format csv)" >> "$script"
done
echo "commit;" >> "$script"
psql -X -q -v ON_ERROR_STOP=1 -f "$script"

echo "Row counts (source → target):"
for t in $tables; do
  src=$(psql "$SOURCE_DB_URL" -X -A -t -c "select count(*) from $t")
  dst=$(psql -X -A -t -c "select count(*) from $t")
  echo "  $t: $src → $dst"
  if [ "$src" != "$dst" ]; then echo "::error::Row counts differ for $t"; exit 1; fi
done

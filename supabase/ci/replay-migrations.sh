#!/usr/bin/env bash
# Local database only. Rebuild an empty schema in two stages without
# renaming applied migration versions or modifying the checked-out files.
set -euo pipefail
export LC_ALL=C

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/supabase/migrations"
cp "$root/supabase/config.toml" "$stage/supabase/config.toml"

# The existing 001–053 and 54–99 filenames already replay in order when
# isolated. Timestamped files must not interleave with that baseline.
timestamped=()
for file in "$root"/supabase/migrations/*.sql; do
  name="${file##*/}"
  if [[ "$name" =~ ^[0-9]{14}_.+\.sql$ ]]; then
    timestamped+=("$file")
  elif [[ "$name" =~ ^([0-9]{2}|[0-9]{3})_.+\.sql$ ]]; then
    version="${name%%_*}"
    if (( 10#$version < 1 || 10#$version > 109 )); then
      echo "Unexpected baseline migration: $name" >&2
      exit 1
    fi
    cp "$file" "$stage/supabase/migrations/"
  else
    echo "Unrecognized migration filename: $name" >&2
    exit 1
  fi
done

# Explicitly local and intentionally destructive to the local schema.
supabase --workdir "$stage" db start
supabase --workdir "$stage" db reset --local --no-seed

# Keep the original files/versions; the CLI records each applied version.
for file in "${timestamped[@]}"; do
  cp "$file" "$stage/supabase/migrations/"
done
supabase --workdir "$stage" db push --local --include-all --yes

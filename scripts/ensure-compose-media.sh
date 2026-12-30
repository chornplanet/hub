#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
environment=$(docker compose config --environment)
parent=$(sed -n 's/^LOCAL_DIRECTORY_PARENT=//p' <<< "$environment")
case "$parent" in
  /mnt/c|/mnt/c/*) mountpoint -q /mnt/c ;;
esac
for directory in drama people; do
  test -d "$parent/$directory" && test -r "$parent/$directory" &&
    test -w "$parent/$directory" && test -x "$parent/$directory" || {
      printf 'Hub media directory is unavailable: %s\n' "$directory" >&2
      exit 1
    }
done

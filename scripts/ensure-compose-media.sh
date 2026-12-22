#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
recover=${1:-}
if [[ "$recover" == --recover ]]; then
  mkdir -p .state
  exec 9>.state/deploy.lock
  flock -n 9 || exit 0
  container=$(docker compose ps --all --quiet hub)
  [[ -n "$container" ]] || exit 0
fi

environment=$(docker compose config --environment)
parent=$(sed -n 's/^LOCAL_DIRECTORY_PARENT=//p' <<< "$environment")
case "$parent" in
  /mnt/g|/mnt/g/*) ;;
  *) exit 0 ;;
esac

restored=$(timeout 20s bash scripts/ensure-drive-media.sh "$parent")
if [[ "$recover" == --recover ]]; then
  status=$(docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$container")
  if [[ "$restored" == mounted || "$status" == 'running unhealthy' || "$status" == exited\ * || "$status" == created\ * ]]; then
    docker restart "$container"
  fi
fi

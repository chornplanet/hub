#!/usr/bin/env bash
set -euo pipefail

# The SSH key forces this script. Accept only the commit published by the workflow.
requested_revision=
if [[ -n "${SSH_CONNECTION:-}" ]]; then
  if [[ ! "${SSH_ORIGINAL_COMMAND:-}" =~ ^deploy\ ([0-9a-f]{40})$ ]]; then
    printf '%s\n' 'Expected deploy followed by a full commit SHA.' >&2
    exit 1
  fi
  requested_revision="${BASH_REMATCH[1]}"
fi

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
mkdir -p .state
exec 9>.state/deploy.lock
flock -w 120 9
test "$(git branch --show-current)" = main
test -z "$(git status --porcelain)"
git fetch origin main
revision=$(git rev-parse origin/main)
if [[ -n "$requested_revision" && "$requested_revision" != "$revision" ]]; then
  printf 'Skipping %s because main now points to %s.\n' "$requested_revision" "$revision"
  exit 0
fi
git merge-base --is-ancestor HEAD "$revision"
export HUB_IMAGE="ghcr.io/chornplanet/hub:$revision"

if [[ -z "$requested_revision" && "$(cat .state/deployed 2>/dev/null || true)" == "$revision" ]]; then
  exit 0
fi

# The image exists only after GitHub Actions checks and promotes this commit.
# Leave the current release running if the image is not yet available.
docker pull "$HUB_IMAGE"
git merge --ff-only "$revision"
bash scripts/ensure-compose-media.sh
docker compose up -d --no-deps --no-build --wait --wait-timeout 75 hub
curl --fail --silent --show-error http://127.0.0.1:18787/health
printf '%s\n' "$revision" > .state/deployed

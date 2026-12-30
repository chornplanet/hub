# Chorn Planet Hub

- Work in `.system/hub`, the independent `chornplanet/hub` repository. Use short-lived branches from current `main` and require the `Hub checks` status check. Enable GitHub's automatic deletion for merged PR branches; preserve unmerged work.
- Run `pnpm install --frozen-lockfile`, `uv sync --project image-processing --locked`, `pnpm check`, `pnpm test`, the Python encoder tests, and a Docker build before requesting release approval.
- Connect is the user-facing gateway and owns D1 and publication. Hub owns local media work, R2 media uploads, and retryable local jobs. Keep both services' job contracts in sync.
- For Drama, work under `LOCAL_DIRECTORY_PARENT/drama`, preserve original PNGs and unrelated files, and only delete manifest-listed derived files and the staged intro MP4 after verifying the R2 copy. For People, only remove a source PNG after verifying its matching WebP in R2 and receiving acknowledgment from Connect. Use isolated local fixtures in tests.
- Keep credentials outside Git and logs. Obtain explicit approval before enabling publishing, deployment, or changes to live data. See `README.md` for setup and rollback.

## Development Environment

- Project folder: `/home/chorn/projects/chornplanet/.system/hub`

## Production Environment

- Project folder: `/home/chorn/hub`
- Deployment: approved updates to `main` use GitHub Actions (`.github/workflows/CICD.yml`).

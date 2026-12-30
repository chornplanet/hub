# Chorn Planet Hub

Hub runs in WSL and processes local Drama and People media for [Chorn Planet Connect](https://connect.chornplanet.com). Hub stores its local jobs and results in SQLite and uploads media to R2. Connect owns D1, Drama publication, and People image references.

## Media workflows

Use the batch `POST /v1/build_webp/start` on **Connect** to build, upload, verify, and clean. Use `POST /v1/build_webp/clean_images` on **Connect** for leftovers from completed trailers. Both use the Connect API bearer token without a request body. Follow a trailer on Connect with `GET /v1/build_webp/jobs/<trailer-slug>`.

Hub receives `POST /v1/build_webp/local_start` and `POST /v1/build_webp/local_clean_images` from Connect. Both accept a job ID, phase, trailer slug, and Gregorian year, persist the job before returning `202`, and safely accept repeat dispatches for the same job and phase. Hub retries delivery of the result to Connect until acknowledged.

Build results report whether all manifest-listed base PNGs are readable across `desktop`, `square`, and `verticals`, along with independent upload results for images and video. Hub saves the results with the job so retries send the same evidence. An unavailable mount or interrupted check does not report missing files as a confirmed finding. Connect independently verifies R2 and owns the Drama overview and its publication flag.

Hub reads `image.json` and `video.json` from `R2_DATA_BUCKET` and uses their exact asset keys. Place the trailer’s source PNGs and the intro MP4 under `${LOCAL_DIRECTORY_PARENT}/drama/life-story-<year + 543>/<trailer-slug>/` at the manifest paths. Existing 2569 yearless PNG folders and Classroom’s `square/s.square.png` are also supported. Hub builds missing WebP and Open Graph PNGs, uploads these and the manifest-listed intro MP4 if absent, and preserves existing R2 objects. On cleanup it compares local files to their R2 copies before deleting them; original PNGs, unrelated files, and files that cannot be matched are kept. Hub also removes empty directories along those generated file paths, including directories left by earlier cleanup runs. It keeps the trailer’s root, non-empty directories, and unrelated directories.

### People reference images

Place source PNGs in `${LOCAL_DIRECTORY_PARENT}/people/`. Submit an authenticated `POST /v1/people/create` to **Hub** using its job bearer and, for the public Tunnel hostname, the Cloudflare Access service credentials. The request has no body. Hub returns `202` with a job ID and a `Location` for authenticated `GET` polling. A second submission while a batch is pending returns the same job.

Name files after active Connect `people_id` values. A filename such as `alice-arisara.png` targets one person; `khwan-nichaphat and tonkla-phuwin (2).png` targets both. Suffixes like `(2)` and `(warrior)` stay in the asset key. Hub uploads WebPs under `people/` without overwriting different remote files. It removes an unchanged source PNG after Connect confirms the matching R2 upload, then links the image to People records. After Connect acknowledges the link, Hub removes the unchanged local WebP, including any pre-existing WebP that matches R2. The job reports `result.processed`, `result.removed_pngs`, and `result.removed_webps`. If linking fails, the local WebP remains available for retry; inspect `result.failures`, correct the reported issue, and submit another batch.

## Development environment

Work from `/home/chorn/projects/chornplanet/.system/hub`. Use Node.js 24, pnpm from `package.json`, and uv:

```sh
pnpm install --frozen-lockfile
uv sync --project image-processing --locked
cp -n .env.example .env
```

In `.env`, set an absolute `LOCAL_DIRECTORY_PARENT`. The WSL media location is `LOCAL_DIRECTORY_PARENT="/mnt/c/paradise/Chorn Planet"`; use a separate directory with disposable `drama/` and `people/` fixtures when testing. Set separate randomly generated `HUB_JOB_TOKEN` and `HUB_CALLBACK_TOKEN` values, and copy those values into Connect’s `.dev.vars` along with `HUB_URL=http://127.0.0.1:8787`. Use an independent `API_TOKEN` in Connect.

In Connect, run `pnpm db:migrate:local`, then `LOCAL_R2_S3=1 pnpm dev --port 8788 --test-scheduled`. In Hub, run `pnpm dev` (port `8787`). The sample Hub environment shares Connect’s local R2 buckets through [Wrangler’s local S3 endpoint](https://developers.cloudflare.com/r2/local-development/#serve-buckets-over-the-s3-api). Register a disposable trailer and its content through local Connect before testing media. For a pending dispatch retry in local development, call Connect’s `/cdn-cgi/local/scheduled` test endpoint.

```sh
pnpm check
pnpm test
uv run --project image-processing --locked python -m unittest discover -s tests -p test_build_webp.py
pnpm build
```

## Production environment (after approval)

1. Clone `chornplanet/hub` to `/home/chorn/hub`. Keep that checkout on `main` with no tracked edits. Prepare a private `.env` from `.env.example`; set `HUB_LOCAL_R2=false`, `CONNECT_URL=https://connect.chornplanet.com`, the two service tokens, and the real account and bucket names. Use separate R2 S3 credentials: Object Read for `R2_DATA_BUCKET` and Object Read & Write for `R2_ASSET_BUCKET`. Keep credentials out of Git and GitHub Actions.
2. Set `LOCAL_DIRECTORY_PARENT="/mnt/c/paradise/Chorn Planet"`. Compose binds `drama/` and `people/`; the non-root container (UID/GID `1000`) needs read, write, and delete permissions on the intended files. Run one Hub replica and keep the `hub-state` Docker volume for pending work and callbacks. Production listens on WSL loopback `127.0.0.1:18787`; the container listens on `8787`.
3. Route `hub.chornplanet.com` to `http://127.0.0.1:18787` through [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/). Protect the hostname with Cloudflare Access and a **Service Auth** policy for Connect’s [service token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/). Connect sends both Access headers and the Hub job bearer. The Hub callback authenticates to Connect with the separate callback bearer.
4. In GitHub, protect `main`, require pull requests and `Hub checks`, and under **Settings → General → Pull Requests**, enable **Automatically delete head branches**. Only merged PR branches should be auto-deleted.
5. Create a GitHub Actions environment named `production` restricted to `main`. After approval, create the **repository Actions variable** `HUB_DEPLOY_ENABLED=true`. The next merge and push to `main` runs `.github/workflows/CICD.yml` and publishes `ghcr.io/chornplanet/hub:<commit>` after checks pass. If the package already exists, grant this repository Actions write access to it. For a private GHCR package, sign in to GHCR on WSL as the production user using a credential with package read access; no registry credential is needed on WSL for a public package.
6. Leave `HUB_SSH_DEPLOY_ENABLED` unset for the first publish. Once **Publish Hub production image** succeeds, start Hub from the production checkout using that checked `main` commit. Docker and network access must work for this WSL user.

   ```sh
   cd /home/chorn/hub
   git pull --ff-only origin main
   export HUB_IMAGE="ghcr.io/chornplanet/hub:$(git rev-parse HEAD)"
   docker pull "$HUB_IMAGE"
   bash scripts/ensure-compose-media.sh &&
     docker compose up -d --no-build --wait hub
   curl --fail http://127.0.0.1:18787/health
   ```

7. Set up SSH rollout for later releases. The GitHub-hosted runner must be able to reach the production SSH endpoint. Use a dedicated key authorized for the same WSL account that owns the production checkout and can run Docker. Add its public key to that user's `~/.ssh/authorized_keys` with this forced command (adjust the absolute path if needed):

   ```text
   restrict,command="/bin/bash /home/chorn/hub/scripts/deploy-main.sh" ssh-ed25519 <deployment-public-key> hub-actions
   ```

   In the GitHub `production` environment, set variables `HUB_DEPLOY_SSH_HOST`, `HUB_DEPLOY_SSH_USER`, and `HUB_DEPLOY_SSH_PORT` (optional, defaults to `22`). Set secrets `HUB_DEPLOY_SSH_KEY` (the dedicated private key) and `HUB_DEPLOY_SSH_KNOWN_HOSTS` (the server host-key entry verified out of band, using `[host]:port` for a non-default port). After testing production reachability and getting approval, set the **repository Actions variable** `HUB_SSH_DEPLOY_ENABLED=true`. Keep WSL and its SSH service running. If the old polling timer was ever installed, stop and disable it before enabling SSH rollout.

   GitHub Actions publishes the image, then requests deployment of that exact commit. WSL skips superseded runs, pulls the published image, starts it with Compose, and checks loopback health. Deploy output is available in the Actions run.

8. Verify `https://hub.chornplanet.com/health` with authorized Cloudflare Access credentials and confirm the protected hostname rejects unauthenticated requests. Follow the [Connect cutover](https://github.com/chornplanet/connect#drama-media-workflow) to enable Hub. After approval, call `POST /v1/build_webp/clean_images` on Connect with its API bearer token and no body. Follow an eligible trailer through `GET /v1/build_webp/jobs/<trailer-slug>` until its cleanup result is recorded; the initial response only confirms the batch request.

To roll back Hub, turn off `HUB_SSH_DEPLOY_ENABLED` and ensure no deploy job is running. From the production checkout, run `bash scripts/ensure-compose-media.sh` to verify the drive, then run `HUB_IMAGE=ghcr.io/chornplanet/hub:<previous-commit> docker compose up -d --no-deps --no-build --wait hub`. Check health and keep the SQLite volume. Fix or revert `main` before re-enabling deployment.

`scripts/normalize-drama-media.py` is a historical one-off R2 manifest normalization tool for the reviewed 2569 trailers. It is separate from job processing and requires production approval for writes.

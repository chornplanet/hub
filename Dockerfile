FROM node:24-bookworm-slim AS node
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN npm install --global pnpm@10.34.6 \
    && pnpm install --frozen-lockfile --prod

FROM python:3.14-slim-bookworm
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=ghcr.io/astral-sh/uv:0.13.17 /uv /usr/local/bin/uv
WORKDIR /app
COPY --from=node /app/node_modules ./node_modules
COPY image-processing/pyproject.toml image-processing/uv.lock ./image-processing/
RUN uv sync --project image-processing --locked --no-dev --no-managed-python \
    && mkdir -p /state /media \
    && chown 1000:1000 /state
COPY image-processing/build_webp.py ./image-processing/
COPY src/ ./src/
USER 1000:1000
ENV HOST=0.0.0.0 PORT=8787 HUB_DB_PATH=/state/hub.sqlite HUB_PYTHON=/app/image-processing/.venv/bin/python
EXPOSE 8787
CMD ["node", "src/server.mjs"]

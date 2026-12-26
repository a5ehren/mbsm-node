FROM ghcr.io/voidzero-dev/vite-plus:latest AS build
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .node-version ./
RUN vp install --frozen-lockfile
COPY . .
RUN vp build && vp pack
RUN cp "$(vp env which node | head -1)" /tmp/node

FROM ghcr.io/voidzero-dev/vite-plus:latest AS deps
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .node-version ./
RUN vp install --frozen-lockfile --prod

FROM debian:trixie-slim AS runtime
ENV NODE_ENV=production \
    DATA_DIR=/app/minecraft-data \
    PORT=3001 \
    HOST=0.0.0.0
RUN apt-get update \
    && apt-get install -y --no-install-recommends libatomic1 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /tmp/node /usr/local/bin/node
RUN node --version
COPY --from=build /src/dist ./dist
COPY --from=deps /src/node_modules ./node_modules
COPY package.json ./
RUN mkdir -p /app/minecraft-data
EXPOSE 3001
CMD ["node", "--permission", "--allow-fs-read=/app", "--allow-fs-read=/var/run/docker.sock", "--allow-fs-write=/app/minecraft-data", "--allow-fs-write=/var/run/docker.sock", "--allow-net", "dist/server/main.mjs"]

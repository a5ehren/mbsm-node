# mbsm-node

A self-hosted Minecraft Bedrock server manager built on Node.js 26, Hono, Docker, SQLite, Preact, and Tailwind CSS. It manages one or more `itzg/minecraft-bedrock-server` containers through a dark web control panel.

## Features

- Create, import, start, stop, restart, reconfigure, and delete Bedrock containers
- Live WebSocket console with command input and HTTP log polling fallback
- Player list with kick, ban, op, and deop actions
- Sandboxed file manager with streaming multipart uploads, zip/unzip, inline editing, and downloads
- Add-on and world package installation for `.mcaddon`, `.mcpack`, `.mcworld`, `.mctemplate`, and `.zip`
- Unified behavior/resource pack pairing, per-world pack toggles, and world switching
- Streaming world backups and rollback-protected restore
- NetherNet/RakNet port allocation and WireGuard forwarding config generation
- Server-sent events for live dashboard refresh
- Password login, cookie sessions, login lockout, security headers, CSRF-aware WebSocket origin validation
- Node.js 26 permission-model hardening in production

## Quickstart: local development

Prerequisites: Docker, [`vp`](https://viteplus.dev/), and the Node version in `.node-version`.

```sh
cp .env.example .env
# edit LOGIN_PASSWORD and SESSION_SECRET
vp install
vp test
vp build && vp pack
npm run dev:server
```

Open <http://127.0.0.1:3001>. For frontend hot reload, run `vp dev` in another terminal; it proxies `/api` to port 3001.

Useful commands:

- `vp check` — format, lint, and typecheck
- `vp test` — unit and integration tests
- `vp build` — production SPA build in `dist/web`
- `vp pack` — server bundle at `dist/server/main.mjs`
- `npm start` — run the packed server locally

## Docker Compose

```sh
mkdir -p data
cat > .env <<'ENV'
LOGIN_PASSWORD=change-me
SESSION_SECRET=replace-with-random-secret
PUBLIC_IP=your.public.ip
ENV
docker compose up --build -d
```

The compose service mounts:

- `./data:/app/minecraft-data` for SQLite state, server worlds, uploads, and backups
- `/var/run/docker.sock:/var/run/docker.sock` so the manager can control sibling Bedrock containers

The service drops all Linux capabilities and enables `no-new-privileges`. The Docker socket is powerful; only trusted administrators should be able to reach the manager.

## Docker image

The multi-stage Dockerfile uses `ghcr.io/voidzero-dev/vite-plus` to install dependencies and build the frontend/server bundle, then copies the matching Node binary into a minimal `debian:trixie-slim` runtime with only `libatomic1` and CA certificates added. `.github/workflows/docker-publish.yml` publishes multi-architecture `linux/amd64` and `linux/arm64` images to GHCR for `v*` tags.

## Security and Node permissions

Production starts the packed server with Node's permission model:

```text
node --permission \
  --allow-fs-read=/app \
  --allow-fs-read=/var/run/docker.sock \
  --allow-fs-write=/app/minecraft-data \
  --allow-fs-write=/var/run/docker.sock \
  --allow-net \
  dist/server/main.mjs
```

No child-process, worker-thread, native addon, WASI, or FFI permission is granted. Server data files are additionally constrained by application-level path canonicalization and traversal protection.

## Environment variables

See `.env.example` for the complete list. Common variables:

| Variable         | Purpose                                                |
| ---------------- | ------------------------------------------------------ |
| `PORT` / `HOST`  | HTTP bind address, default `3001` / `0.0.0.0`          |
| `DATA_DIR`       | Persistent application data directory                  |
| `DOCKER_HOST`    | Docker socket/address, normally `/var/run/docker.sock` |
| `HOST_DATA_DIR`  | Host-side path matching `DATA_DIR` for bind mounts     |
| `LOGIN_PASSWORD` | Required web UI password                               |
| `SESSION_SECRET` | Session HMAC secret                                    |
| `PUBLIC_IP`      | Public VPS IP used in generated WireGuard config       |
| `MAX_UPLOAD_MB`  | Aggregate multipart upload cap                         |
| `TRUST_PROXY`    | Trust proxy headers when behind a reverse proxy        |

## API overview

The SPA consumes versioned-by-process routes under `/api`, including health/auth, server lifecycle, logs/console WebSocket, players, files, addons, worlds, backups, settings, WireGuard previews, and server-sent events. The server responds with JSON errors and never exposes raw filesystem paths outside the configured sandbox.

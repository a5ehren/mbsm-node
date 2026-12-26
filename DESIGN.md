# Minecraft Bedrock Server Manager — Node.js 26.15 LTS + Vite+ Clean-Room Design

## 1. Overview & Goals

A self-hosted web control panel for deploying and managing multiple `itzg/minecraft-bedrock-server` Docker containers, built from scratch on **Node.js 26.15 LTS ("Lithium")** and **TypeScript**, managed end-to-end with **Vite+ (`vp`)**.

### Functional goals (feature parity with the original manager)

- **Multi-server Docker lifecycle:** Create, start, stop, restart, rename, delete, and import/migrate existing `itzg/minecraft-bedrock-server` containers; configure version (`LATEST`, `PREVIEW`, or pinned), memory limits, game port, transport, and Docker healthcheck.
- **NetherNet & RakNet networking:** Publish TCP + UDP game ports, allocate non-overlapping 16-port UDP blocks (`server-udp-ports`, default base `20000`) for NetherNet, manage public IP propagation, and generate WireGuard VPS/home tunnel configs.
- **Real-time console & events:** Live container logs, interactive `send-command` console, instant container status/health updates across tabs.
- **Player management:** Online player discovery, kick, ban, op, deop, and optional Bedrock gamertag/XUID enrichment via `mcprofile.io`.
- **File manager & backups:** Directory browsing, multi-file upload (up to 500 MB), download, inline text editing, rename, delete, zip/unzip, and world backup/restore.
- **Addon & world manager:** Upload `.mcaddon`, `.mcpack`, `.mcworld`, `.mctemplate`; unified BP/RP addon list with manifest parsing and per-world enable/disable; list, switch, and delete worlds.
- **Authentication:** Password-protected dashboard with brute-force lockout and 24-hour sessions.

### Architectural improvements over the legacy codebase

1. **Real server-side auth** (the legacy app exposed `LOGIN_PASSWORD` via `/api/config/login` and left `/api/*` unauthenticated).
2. **Single container-spec pipeline** (replaces 5+ duplicated container recreation blocks).
3. **Strict filesystem sandboxing** (canonical path + symlink containment on every file/addon/backup route).
4. **Native Node 26 streaming & zero bloat** (drops `dockerode` + ~100 transitive deps, `socket.io` + CDN script download, `express`, `multer`, `fs-extra`, `pm2`, `nodemon`).
5. **Unified Rust-accelerated DX via Vite+** (`vp check`, `vp test`, `vp dev`, `vp build`, `vp pack`) with **100% standard Node.js 26 LTS** in production.

---

## 2. Technology Stack

| Concern                      | Choice                                                                                                 | Rationale                                                                                                                                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Production Runtime**       | **Node.js 26.15 LTS ("Lithium")** pinned in `.node-version`                                            | Official LTS with stable TypeScript type-stripping, `node:sqlite`, stable `--permission` model, rock-solid `node:http`/`node:stream` Unix-socket & backpressure handling.                                                                      |
| **Toolchain & Env Manager**  | **Vite+ (`vp`)** (`vite-plus`) backed by **pnpm**                                                      | Unifies Node version management, package management (`vp install`), Vite + Rolldown (`vp dev`/`vp build`), Vitest (`vp test`), Oxlint + Oxfmt + single-pass type-aware checking (`vp check`), tsdown (`vp pack`), and cached tasks (`vp run`). |
| **HTTP Router & Validation** | **Hono** + **`@hono/node-server`** + **Zod**                                                           | Lightweight typed API with end-to-end RPC type safety (`hono/client`) shared directly with the Vite frontend; clean middleware composition.                                                                                                    |
| **Docker Engine Client**     | **Custom typed REST client** (~250 LOC over `node:http` `socketPath` / TCP)                            | Native Node Unix-socket HTTP and stream hijacking for `/var/run/docker.sock`, `/logs`, `/exec`, and `/events`; avoids `dockerode`'s ~100 transitive deps (`grpc-js`, `protobufjs`, `ssh2`, `cpu-features`).                                    |
| **Real-Time Updates**        | **SSE** (`GET /api/events`) + **WebSocket** (`@hono/node-ws` + `ws` on `GET /api/servers/:id/console`) | Zero frontend socket library (native `EventSource` + native `WebSocket`), automatic reconnect, clean reverse-proxy compatibility.                                                                                                              |
| **Metadata & Session DB**    | Built-in **`node:sqlite`** (`DatabaseSync`)                                                            | Atomic SQLite transactions for server registry, port/UDP allocation, sessions, and lockout counters; zero native C++ addon builds (`better-sqlite3` not needed).                                                                               |
| **Streaming Uploads & Zip**  | **`busboy`** (streaming multipart) + **`yazl` / `yauzl`** (streaming zip read/write)                   | Pure Node `stream.pipeline` backpressure for 500 MB+ `.mcworld` uploads and multi-GB world backups with flat memory usage.                                                                                                                     |
| **Frontend**                 | **Vite + Preact (or React) + Tailwind CSS v4**                                                         | First-class Vite+ workflow (`vp dev`, `vp build`, `vp test`), modular components, compiled to `dist/web/` and served by Node.                                                                                                                  |

---

## 3. Repository Layout

```text
.
├── .node-version                  # 26.15.1 (auto-provisioned by `vp`)
├── package.json                   # "type": "module", deps, pnpm config, scripts
├── pnpm-lock.yaml                 # Committed lockfile (`vp install --frozen-lockfile`)
├── tsconfig.json                  # strict + erasableSyntaxOnly: true (matches Node 26 type-stripping)
├── vite.config.ts                 # Unified Vite+ config: frontend build, pack (tsdown), test, lint, fmt, run
├── Dockerfile                     # Multi-stage: ghcr.io/voidzero-dev/vite-plus -> debian:bookworm-slim/distroless
├── compose.yml                    # Reference Docker Compose deployment
├── .github/workflows/
│   ├── ci.yml                     # setup-vp, vp install --frozen-lockfile, vp check, vp test, vp build
│   └── docker-publish.yml         # Multi-arch amd64 + arm64 Docker publish
├── src/
│   ├── server/
│   │   ├── main.ts                # Entrypoint: config, DB, Docker events, HTTP + WS server, graceful shutdown
│   │   ├── app.ts                 # Hono app factory (injectable deps for Vitest integration tests)
│   │   ├── config.ts              # Zod-validated env config (uses Node `--env-file` in dev)
│   │   ├── db/
│   │   │   ├── client.ts          # node:sqlite DatabaseSync + WAL mode + migrations
│   │   │   └── migrations.ts      # Schema versions (settings, servers, sessions, lockouts)
│   │   ├── auth/
│   │   │   ├── service.ts         # node:crypto timingSafeEqual password check, sessions, IP lockout
│   │   │   └── middleware.ts      # Hono session cookie guard + Origin/CSRF check
│   │   ├── docker/
│   │   │   ├── client.ts          # Typed Docker Engine v1.45+ REST client over node:http (Unix & TCP)
│   │   │   ├── stream.ts          # Transform stream demuxing Docker's 8-byte stdout/stderr headers
│   │   │   ├── spec.ts            # Single source of truth: buildContainerSpec()
│   │   │   ├── lifecycle.ts       # create, recreate, import/migrate, host-mount resolution
│   │   │   └── events.ts          # Reconnecting /events stream -> EventEmitter / RealtimeHub
│   │   ├── bedrock/
│   │   │   ├── properties.ts      # Lossless server.properties parser/updater
│   │   │   ├── nethernet.ts       # 16-port UDP block allocator & IPv4 validation
│   │   │   ├── healthcheck.ts     # auto/custom/disabled Docker Healthcheck builder
│   │   │   ├── wireguard.ts       # VPS + home wg0.conf generator
│   │   │   ├── players.ts         # `send-command list` parser + cached mcprofile.io lookup
│   │   │   ├── addons.ts          # .mcaddon/.mcpack/.mcworld/.mctemplate + JSONC manifest parser
│   │   │   └── worlds.ts          # World discovery, switching, deletion
│   │   ├── files/
│   │   │   ├── sandbox.ts         # resolveSafePath() canonical & symlink-escape guard
│   │   │   ├── upload.ts          # busboy -> temp file streaming with hard byte cap
│   │   │   └── archive.ts         # yazl/yauzl streaming zip/unzip + zip-slip protection + backups
│   │   ├── realtime/
│   │   │   └── hub.ts             # Pub/sub hub for SSE & console WebSocket clients
│   │   └── routes/
│   │       ├── auth.ts
│   │       ├── servers.ts
│   │       ├── players.ts
│   │       ├── files.ts
│   │       ├── backups.ts
│   │       ├── addons.ts
│   │       ├── worlds.ts
│   │       ├── settings.ts
│   │       └── stream.ts
│   └── web/                       # Frontend SPA (Preact/React + Tailwind v4)
│       ├── index.html
│       └── src/
│           ├── api.ts             # Typed Hono RPC client (`hc<AppType>`) + SSE/WS hooks
│           ├── components/
│           └── pages/             # Login, Dashboard, Console, Files, Addons, Backups, Settings
└── tests/
    ├── unit/                      # Vitest pure domain tests
    ├── integration/               # Vitest API + auth + real Unix/TCP mock Docker daemon tests
    └── helpers/mock_docker.ts     # In-process node:http fake Docker Engine API (Unix socket + TCP)
```

---

## 4. Toolchain, TypeScript & Runtime Configuration

### Node.js 26 TypeScript Rules (`tsconfig.json`)

Node 26 runs `.ts` directly via stable type-stripping (with `--experimental-transform-types` removed in v26.0), so the server codebase enforces erasable TypeScript syntax:

- `"erasableSyntaxOnly": true` (no `enum`, `namespace`, or constructor parameter properties)
- `"verbatimModuleSyntax": true` (explicit `import type`)
- `"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, `"target": "ES2024"`, `"strict": true`
- Dev server runs directly via `node --watch --env-file-if-exists=.env src/server/main.ts` alongside `vp dev` (Vite proxies `/api` and WS to the backend).
- Production server can either run `src/server/main.ts` directly on Node 26 or bundle cleanly into `dist/server/main.mjs` via `vp pack` (tsdown).

### Unified `vite.config.ts` (Vite+)

Configure frontend build, server bundling (`pack`), linting (`lint`), formatting (`fmt`), testing (`test`), and task caching (`run`) in one file:

- `vp dev` — frontend Vite dev server with `/api` proxy to local Node 26 backend
- `vp check` — single-pass Oxfmt + type-aware Oxlint + TypeScript checking
- `vp test` — Vitest runner (unit + integration tests)
- `vp build` — Rolldown production build of `src/web/` → `dist/web/`
- `vp pack` — tsdown build of `src/server/main.ts` → `dist/server/main.mjs` (or optional standalone executable)

### Environment Variables (`src/server/config.ts`, validated via Zod at startup)

| Variable                | Default                                                      | Notes                                                           |
| ----------------------- | ------------------------------------------------------------ | --------------------------------------------------------------- |
| `PORT`                  | `3001`                                                       | HTTP/WS listen port                                             |
| `HOST`                  | `0.0.0.0`                                                    | Bind address                                                    |
| `DATA_DIR`              | _(required)_                                                 | Root directory holding `servers/`, `backups/`, and `manager.db` |
| `DOCKER_HOST`           | `/var/run/docker.sock` (Unix) / `tcp://localhost:2375` (Win) | Supports `unix://...` or `tcp://host:port`                      |
| `HOST_DATA_DIR`         | _(optional auto-detect)_                                     | Explicit host bind-mount path when manager runs in Docker       |
| `LOGIN_PASSWORD`        | _(required in prod; fail-closed if unset)_                   | Never returned by any API endpoint                              |
| `SESSION_SECRET`        | _(auto-generated 32-byte random if unset)_                   | HMAC secret for session cookies                                 |
| `MAX_LOGIN_ATTEMPTS`    | `5`                                                          | Lockout threshold per IP                                        |
| `LOGIN_LOCKOUT_MINUTES` | `15`                                                         | Lockout window                                                  |
| `PUBLIC_IP`             | `""`                                                         | Optional initial IPv4 for NetherNet `server-udp-ports`          |
| `MAX_UPLOAD_MB`         | `500`                                                        | Streaming upload cap enforced by `busboy`                       |
| `NODE_ENV`              | `development`                                                | `production` enables `Secure` cookies behind TLS                |

### Node.js 26 Permission Model & Supply-Chain Hardening

- **Package installs:** Configure pnpm (`onlyBuiltDependencies: []` / `vp pm approve-builds`) so npm lifecycle (`postinstall`) scripts do not run automatically.
- **Runtime seat belt (Node 26 `--permission`):**
  - Use `--permission-audit` during staging to observe all resource checks on `node:diagnostics_channel`.
  - In production, run with:
    ```bash
    node --permission \
      --allow-fs-read=/app --allow-fs-read="$DATA_DIR" --allow-fs-read=/var/run/docker.sock \
      --allow-fs-write="$DATA_DIR" --allow-fs-write=/var/run/docker.sock \
      --allow-net \
      dist/server/main.mjs
    ```
    This explicitly omits `--allow-child-process`, `--allow-worker`, `--allow-addons`, `--allow-wasi`, and `--allow-ffi`.
  - _Caveat:_ Unlike Deno, Node 26's `--allow-net` is boolean (no per-host allowlist) and Node documents `--permission` as a seat belt for trusted code rather than a malicious-code sandbox. Pair it with Docker container hardening (`cap_drop: [ALL]`, `no-new-privileges: true`, minimal runtime image).

---

## 5. Data & Persistence Design

### SQLite Database (`${DATA_DIR}/manager.db` via `node:sqlite`)

Enable `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`.

```sql
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- Keys: public_ip, udp_range_base (20000), wg_public_iface (eth0), wg_interface (wg0), wg_home_ip (10.8.0.2)

CREATE TABLE servers (
  id               TEXT PRIMARY KEY,          -- URL-safe slug / UUID
  name             TEXT NOT NULL UNIQUE,      -- Display & container name
  container_id     TEXT,                      -- Last known Docker container ID
  version          TEXT NOT NULL DEFAULT 'LATEST',
  memory_mb        INTEGER NOT NULL DEFAULT 2048,
  game_port        INTEGER NOT NULL UNIQUE,   -- TCP + UDP (e.g. 19132)
  udp_start        INTEGER NOT NULL UNIQUE,   -- Start of 16-port NetherNet UDP block (e.g. 20000)
  transport        TEXT NOT NULL DEFAULT 'nethernet' CHECK (transport IN ('nethernet', 'raknet')),
  healthcheck_json TEXT NOT NULL,             -- { mode, test?, interval, timeout, retries, startPeriod }
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);

CREATE TABLE sessions (
  id          TEXT PRIMARY KEY,               -- SHA-256 hash of cookie token
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  ip          TEXT,
  user_agent  TEXT
);

CREATE TABLE login_attempts (
  ip            TEXT PRIMARY KEY,
  attempts      INTEGER NOT NULL DEFAULT 0,
  locked_until  INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL
);
```

### On-Disk Layout (`${DATA_DIR}`)

```text
${DATA_DIR}/
├── manager.db                 # SQLite registry, settings, sessions
├── .tmp/                      # Streaming upload staging directory (cleaned on startup)
├── servers/
│   └── <serverId>/            # Mounted into container at /data
│       ├── server.properties
│       ├── worlds/
│       ├── behavior_packs/
│       ├── resource_packs/
│       └── permissions.json
└── backups/
    └── <serverId>/
        └── <timestamp>-<world>.zip
```

**Docker-in-Docker Host Path Translation:** When the manager runs inside a container with `-v /host/path:/app/minecraft-data`, creating sibling Bedrock containers requires the **host** path in `HostConfig.Binds`. Resolve once at startup by inspecting mounts targeting `DATA_DIR` (or use `HOST_DATA_DIR` when explicitly provided).

---

## 6. Core Domain Subsystems

### 6.1 Docker Engine REST Client (`src/server/docker/`)

Built directly on `node:http` (`socketPath` for Unix sockets, `host`/`port` for TCP `DOCKER_HOST`)—leveraging Node 26's native streaming and backpressure without `dockerode`:

- **Endpoints (~12 total):**
  - `GET /containers/json?all=1`, `GET /containers/{id}/json`
  - `POST /containers/create?name={name}`, `POST /containers/{id}/start|stop|restart`, `DELETE /containers/{id}?force=1`
  - `GET /containers/{id}/logs?stdout=1&stderr=1&tail=N&follow=0|1` (piped through a `Transform` stream demuxing Docker's 8-byte `[streamType, 0, 0, 0, sizeBE32]` frame headers)
  - `POST /containers/{id}/exec` + `POST /exec/{execId}/start`
  - `POST /images/create?fromImage=itzg/minecraft-bedrock-server&tag=latest` (NDJSON progress stream)
  - `GET /events?filters={"type":["container"],"event":["start","stop","die","health_status","destroy"]}` (auto-reconnecting with exponential backoff)

- **Single Spec Builder (`src/server/docker/spec.ts`):**
  - Image: `itzg/minecraft-bedrock-server`
  - Labels: `{ "bds-manager.managed": "true", "bds-manager.server-id": server.id }`
  - Env: `EULA=TRUE`, `VERSION=${server.version}`, `SERVER_PORT=${server.gamePort}`, `SERVER_NAME=${server.name}`
  - Ports & `PortBindings`:
    - `${gamePort}/tcp` → host `${gamePort}` (NetherNet signalling)
    - `${gamePort}/udp` → host `${gamePort}` (RakNet / legacy)
    - `${udpStart + i}/udp` for `i = 0..15` → host `${udpStart + i}` (NetherNet media; host port **must** equal container port)
  - `HostConfig`: `Memory: memoryMb * 1024 * 1024`, `Binds: ["${hostServerPath}:/data"]`, `RestartPolicy: { Name: "unless-stopped" }`
  - `Healthcheck` (`src/server/bedrock/healthcheck.ts`):
    - `auto` (default): `["CMD-SHELL", 'curl -fsS -o /dev/null --max-time 3 "http://127.0.0.1:${SERVER_PORT:-19132}/v1/join" || mc-monitor status-bedrock --host 127.0.0.1 --port "${SERVER_PORT:-19132}"']`
    - `custom`: validated command + interval/timeout/retries/startPeriod (in nanoseconds)
    - `disabled`: `{ Test: ["NONE"] }`

- **Declarative Recreation (`recreateContainer(serverId)`):**
  - Single implementation shared by rename, version, memory, port, transport, and healthcheck updates: stop if running → remove old container → apply `server.properties` updates → create from `buildContainerSpec()` → restart if previously running → broadcast SSE update.

### 6.2 NetherNet, Port Allocation & WireGuard (`src/server/bedrock/`)

- **UDP Block Allocation (`nethernet.ts`):** `UDP_RANGE_BASE = 20000`, `UDP_PORTS_PER_SERVER = 16`. Allocated atomically inside a SQLite transaction checking both `servers.udp_start` and live Docker published ports.
- **`server.properties` Updater (`properties.ts`):** Preserves comments, line order, and EOL (`\n` vs `\r\n`); rewrites the 16 `server-udp-ports=${publicIp ? publicIp + ":" : ""}${p}:${p}` entries; preserves existing `transport=` or defaults to `nethernet`; validates `publicIp` strictly with `node:net`'s `isIPv4()`.
- **WireGuard Config Generator (`wireguard.ts`):** Generates copy-pasteable VPS (`wg0.conf` with `iptables` DNAT/MASQUERADE rules for all active TCP/UDP game ports and NetherNet UDP blocks) and home peer configs.

### 6.3 Security & Filesystem Sandbox (`src/server/auth/`, `src/server/files/sandbox.ts`)

- **Auth (`node:crypto`):**
  - `POST /api/auth/login` compares SHA-256 digests with `crypto.timingSafeEqual()`, enforces per-IP lockouts via `login_attempts`, generates `crypto.randomBytes(32).toString('base64url')`, stores SHA-256(token) in `sessions`, sets `HttpOnly; SameSite=Lax; Path=/; Max-Age=86400` cookie (+ `Secure` behind HTTPS).
  - Auth middleware gates every `/api/*` route except `/api/auth/login`, `/api/auth/status`, and `/api/health`, plus validates `Origin`/`Referer` on mutating requests.
- **Filesystem Containment (`resolveSafePath(rootDir, userRelPath)`):**
  1. Reject null bytes and drive/root escapes.
  2. Resolve `target = path.resolve(rootDir, "." + path.sep + userRelPath)`.
  3. Verify `target === rootDir || target.startsWith(rootDir + path.sep)`.
  4. Resolve existing target (or nearest existing ancestor for writes) with `fs.realpath()` and re-verify containment against symlink escapes.

### 6.4 Streaming Uploads, Backups & Addons (`src/server/files/`, `src/server/bedrock/addons.ts`)

- **Uploads (`upload.ts`):** Pipe incoming HTTP request streams directly into `busboy` → `stream.pipeline()` → `fs.createWriteStream(tmpPath)` with a hard `MAX_UPLOAD_MB` byte counter. Zero full-file RAM buffering.
- **Archives (`archive.ts`):** Use `yazl` (streaming zip creation) and `yauzl` (streaming zip extraction) with `stream.pipeline()`. Every extracted entry path is validated through `resolveSafePath()` (zip-slip protection) before creating files or directories.
- **Addons & Worlds (`addons.ts`, `worlds.ts`):**
  - Tolerant manifest parser stripping `//` / `/* */` comments and trailing commas.
  - Handles `.mcaddon`, `.mcpack`, `.mcworld`, `.mctemplate`; pairs matching BP/RP packs into unified entries (`"BP" | "RP" | "BP+RP"`).
  - Atomic JSON updates to `worlds/<activeWorld>/world_behavior_packs.json` and `world_resource_packs.json` (write `.tmp` + `fs.rename`).

---

## 7. API & Real-Time Contract

All routes (except `/api/auth/login`, `/api/auth/status`, `/api/health`) require a valid session cookie. Request payloads are validated with Zod; errors return `{ error: string, code?: string }`.

| Group                  | Endpoints                                                                                                                                                                                                                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Auth / Health**      | `GET /api/health`, `GET /api/auth/status`, `POST /api/auth/login`, `POST /api/auth/logout`                                                                                                                                                                                       |
| **Servers**            | `GET /api/servers`, `POST /api/servers`, `POST /api/servers/import`, `POST /api/servers/:id/{start,stop,restart,rename,version}`, `PUT /api/servers/:id/{memory,port,transport,healthcheck,config}`, `GET /api/servers/:id/{config,healthcheck,logs}`, `DELETE /api/servers/:id` |
| **Console & Players**  | `POST /api/servers/:id/command`, `GET /api/servers/:id/players`, `POST /api/servers/:id/players/:name/{kick,ban,op,deop}`                                                                                                                                                        |
| **Files**              | `GET /api/servers/:id/files`, `GET /api/servers/:id/files/content`, `PUT /api/servers/:id/files/content`, `GET /api/servers/:id/files/download`, `POST /api/servers/:id/files/upload`, `POST /api/servers/:id/files/{folder,rename,zip,unzip}`, `DELETE /api/servers/:id/files`  |
| **Backups**            | `GET /api/servers/:id/backups`, `POST /api/servers/:id/backups`, `POST /api/servers/:id/backups/:backupId/restore`, `DELETE /api/servers/:id/backups/:backupId`                                                                                                                  |
| **Addons & Worlds**    | `GET /api/servers/:id/addons`, `POST /api/servers/:id/addons/upload`, `POST /api/servers/:id/addons/:id/toggle`, `DELETE /api/servers/:id/addons/:id`, `GET /api/servers/:id/worlds`, `POST /api/servers/:id/worlds/:name/enable`, `DELETE /api/servers/:id/worlds/:name`        |
| **Settings & Network** | `GET /api/settings`, `PUT /api/settings`, `GET /api/wireguard`                                                                                                                                                                                                                   |
| **Real-time**          | `GET /api/events` (SSE: `server:status`, `server:health`, `server:players`, `server:updated`), `GET /api/servers/:id/console` (WebSocket: streams live demuxed container logs + accepts `{ type: "command", command: string }`)                                                  |

---

## 8. Frontend Architecture (`src/web/`)

- **Framework:** Preact (or React) + Tailwind CSS v4 + TypeScript, served and built by Vite+ (`vp dev` / `vp build`).
- **End-to-end types:** Export `type AppType = typeof app` from `src/server/app.ts` and instantiate `hc<AppType>("/")` in `src/web/src/api.ts`.
- **Real-time:** `EventSource("/api/events")` drives live dashboard state; the Console view connects via native `WebSocket` to `/api/servers/:id/console` with fallback to HTTP log polling.
- **Auth UX:** Check `GET /api/auth/status` on startup; display Login screen until authenticated; intercept 401 responses cleanly.

---

## 9. Testing & CI Strategy (`vp test` / `vp check`)

1. **Unit tests (`tests/unit/` via Vitest):**
   - `properties.test.ts`: round-trip formatting, EOL preservation, `server-udp-ports` updates, transport preservation.
   - `nethernet.test.ts`: 16-port UDP block allocation, overlap detection, manual block & IPv4 validation.
   - `sandbox.test.ts`: `../` traversal, drive/root escapes, null bytes, symlink escapes, zip-slip archives.
   - `addons.test.ts`: JSONC manifest parsing, BP/RP pairing, atomic `world_*_packs.json` updates.
   - `docker-stream.test.ts`: 8-byte Docker log frame demuxing across arbitrary chunk splits.
   - `auth.test.ts`: lockout threshold/expiry, timing-safe login, session lifecycle.
2. **Integration tests (`tests/integration/` via Vitest):**
   - Run `tests/helpers/mock_docker.ts` on both a **real temp Unix socket** (`.sock`) and TCP port to verify the `node:http` Docker client, log streaming, `exec`, and `/events` reconnection end-to-end.
   - Exercise auth middleware (401 without cookie), full server CRUD/recreation, and streaming upload/zip/backup/restore.
3. **GitHub Actions CI (`.github/workflows/ci.yml`):**
   - Uses `voidzero-dev/setup-vp`:
     `vp install --frozen-lockfile` → `vp check` (Oxfmt + type-aware Oxlint + TS check in one pass) → `vp test` → `vp build` → `vp pack`.

---

## 10. Docker & Distribution (`linux/amd64` + `linux/arm64`)

Following Vite+'s official production Docker pattern (build in `ghcr.io/voidzero-dev/vite-plus`, run in a clean glibc image with **zero** `vp` or devDependencies in production):

```dockerfile
# syntax=docker/dockerfile:1

# Stage 1: Build frontend + server bundle with Vite+
FROM ghcr.io/voidzero-dev/vite-plus:latest AS build
WORKDIR /app

COPY --chown=vp:vp package.json pnpm-lock.yaml .node-version ./
RUN vp install --frozen-lockfile

COPY --chown=vp:vp . .
RUN vp build && vp pack
RUN cp "$(vp env which node | head -1)" /tmp/node

# Stage 2: Clean production-only dependencies (excludes vite-plus & devDependencies)
FROM ghcr.io/voidzero-dev/vite-plus:latest AS deps
WORKDIR /app

COPY --chown=vp:vp package.json pnpm-lock.yaml .node-version ./
RUN vp install --frozen-lockfile --prod

# Stage 3: Minimal glibc runtime (Debian slim — or distroless/cc-debian13)
FROM debian:bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV DATA_DIR=/app/minecraft-data
ENV PORT=3001

# Required by official Node.js 25+/26 Linux binaries
RUN apt-get update \
  && apt-get install -y --no-install-recommends libatomic1 ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY --from=build /tmp/node /usr/local/bin/node
RUN node --version

COPY --from=build /app/dist ./dist
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/package.json ./

EXPOSE 3001
CMD ["node", "dist/server/main.mjs"]
```

> **Note on runtime stage:** If you prefer not to manage `libatomic1` manually, `FROM node:26-bookworm-slim AS runtime` is an equally clean drop-in Stage 3. For Alpine (`musl`), note that `vp` itself treats musl as experimental—so always keep Stage 1/2 on the glibc `vite-plus` image (and if deploying on Alpine, use `node:26-alpine` for Stage 3 with `node_modules` installed there).

---

## 11. Phased Implementation Roadmap

Build and ship in 5 small milestones—every milestone must pass `vp check` and `vp test` before moving on:

1. **Milestone 1 — Core Skeleton, Auth & DB**
   - `.node-version`, `package.json`, `tsconfig.json`, `vite.config.ts`, `src/server/{config,db,auth,app,main}.ts`, CI workflow.
   - _Done when:_ Login/logout/lockout + session-protected routes + `/api/health` pass Vitest integration tests.
2. **Milestone 2 — Docker Client & Server Lifecycle**
   - `src/server/docker/` (Unix + TCP REST client, `Transform` log demuxer, `buildContainerSpec`, `recreateContainer`, `/events` watcher), `src/server/bedrock/{properties,nethernet,healthcheck,wireguard}.ts`, `src/server/routes/{servers,settings,stream}.ts`.
   - _Done when:_ Full container lifecycle + SSE events pass against both Unix-socket `mock_docker.ts` and a real local Docker daemon.
3. **Milestone 3 — Console, Players, Files & Backups**
   - `src/server/files/{sandbox,upload,archive}.ts`, `src/server/bedrock/players.ts`, `src/server/routes/{players,files,backups}.ts`, `@hono/node-ws` console WebSocket.
   - _Done when:_ Path-traversal & zip-slip tests pass; 100 MB+ `busboy` upload & `yazl`/`yauzl` backup/restore stream with flat memory; live console WS works.
4. **Milestone 4 — Addons & Worlds**
   - `src/server/bedrock/{addons,worlds}.ts`, `src/server/routes/{addons,worlds}.ts`.
   - _Done when:_ `.mcaddon`/`.mcpack`/`.mcworld`/`.mctemplate` uploads, BP+RP toggle, and world switching pass tests.
5. **Milestone 5 — Frontend SPA, Hardening & Multi-Arch Docker**
   - `src/web/` Vite SPA consuming Hono RPC + SSE/WS, `--permission-audit` pass + `--permission` verification, multi-stage `Dockerfile`, `compose.yml`, `README.md`, and live container E2E smoke test.

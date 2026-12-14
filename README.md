# KodYazar-Bot

All-in-one Discord server bot: announcements, backups, auto/reaction roles, temp voice, moderation, staff tracking, logging. Local-first, SQLite, TR/EN.

> **Status:** pre-release. The runnable runtime — config validation, JSON
> logging, `GET /healthz`, SQLite storage, `/ping`, and the Docker/compose
> deploy — is merged; the umbrella tracker is
> [#1](https://github.com/KodYazicam/KodYazar-Bot/issues/1). See
> [ROADMAP.md](./ROADMAP.md) for what is next.

## Quick start

Requires Node.js 22.13 or newer (the bot uses the built-in `node:sqlite`
module) and `git` (the pinned `sparkcord` dependency is installed from a
commit). Run `npm ci`, copy `.env.example` to `.env`, fill `TOKEN`
and `CLIENT_ID`, then `npm run build && npm start`. On startup `sparkcord` loads
the commands in `src/commands/` and registers `/ping`, opens the gateway with the
`GUILDS` intent only (no privileged intents), and replies with gateway latency
and process uptime. The reply uses the invoking user's Discord locale when it is
Turkish (`tr`) or English (`en`), falls back to the guild locale, and finally to
English; localization adds no dependency and makes no network call. Set
`GUILD_ID` while
developing so the command appears immediately. The health server listens on
`PORT` (default 3000 when unset or empty; `0` picks an ephemeral port on
bare-metal runs only — the Docker image needs a fixed port) and
`/healthz` answers `GET` and `HEAD` with
`{"status":"ok","uptime":<seconds>,"version":"<version>"}`; `HEAD` omits the
body. Other paths return 404, and other methods return 405 with
`Allow: GET, HEAD`. `npm test` builds and runs the `node --test`
suite without a token or network. The token is never printed: the startup summary
masks it and validation errors name the variable only.

## Run with Docker

The image is multi-stage and runs as the unprivileged `bot` user; `tini` is PID 1
so SIGTERM reaches the bot, and the image health check calls `/healthz`. The
image needs a fixed `PORT` (default 3000): `PORT=0` is rejected by the health
check because a published container port cannot follow an ephemeral one, so use
an ephemeral port only for bare-metal runs.

```bash
cp .env.example .env    # fill TOKEN and CLIENT_ID
docker build -t kodyazar-bot .
docker run --rm --publish 3000:3000 --env-file .env kodyazar-bot
curl --fail http://127.0.0.1:3000/healthz
```

Or use the compose stack, which keeps `/app/data` in the `bot-data` named volume
and mounts the root filesystem read-only:

```bash
cp .env.example .env
docker compose up --build --detach
docker compose ps          # the bot service should report healthy
docker compose logs --follow bot
docker compose down        # add --volumes to delete the persisted data
```

The compose stack publishes the same `PORT` it passes to the container (default
3000), so a fixed non-default `PORT` in `.env` stays reachable. If you use
`docker run` with a different `PORT`, publish that same port explicitly.

`.env` never enters the image (`.dockerignore` excludes it); pass secrets with
`--env-file` or your orchestrator's secret store. CI builds the image, proves it
runs as `bot`, and waits for the container health check to report `healthy`.

## Storage

Persistent state lives in one SQLite database at `DATA_DIR/kodyazar.sqlite`
(`DATA_DIR` defaults to `./data`). It is created on first boot and migrated
forward-only; the schema version is logged once as `schema_version` in the
`storage ready` line. The Docker image and compose stack already keep
`/app/data` on the `bot-data` volume.

SQLite runs in WAL mode, so while the bot is running you will also see
`kodyazar.sqlite-wal` and `kodyazar.sqlite-shm` next to the database; treat all
three files as one unit. Do not copy a live database with `cp`: use the snapshot
command in [docs/BACKUP.md](./docs/BACKUP.md), which writes a consistent copy
while the bot is running. Never store Discord tokens in this database — bot
tokens belong in the environment.

`src/db.ts` exposes `openDatabase()` (open + migrate) and
`openGuildSettingsStore()` (per-guild key/value settings with bound
parameters). New tables arrive as numbered migrations in that file; a failed
migration rolls back instead of leaving a half-applied schema. Before applying
anything, `openDatabase()` also compares every row in `schema_migrations` with
the migrations compiled into this build: a database written by a newer build,
an unknown version, or a renamed applied migration is refused with an error
instead of being opened against the wrong schema. Use
`npm run settings:export` to review or move per-guild configuration as a
deterministic JSON file; an import path is tracked as follow-up work in
[ROADMAP.md](./ROADMAP.md). See
[Storage and backups](./docs/OPERATIONS.md#storage-and-backups).

## Logging

Logs are one JSON object per line on stdout, filtered by `LOG_LEVEL`
(`debug` | `info` | `warn` | `error`, default `info`):

```json
{"ts":"2026-11-17T00:00:00.000Z","level":"info","msg":"kodyazar-bot ready","token":"<redacted>","version":"0.1.0"}
```

`src/logger.ts` is a single redacting sink for the process. Keys that name a
credential (`token`, `secret`, `password`, `authorization`, `api_key`, `cookie`,
`session`, …) are replaced with `<redacted>` at any depth, and the bot token is
registered as a secret value so it is replaced even when it arrives inside an
error message or free text. Errors serialise to `{name, message, stack}` through
the same filter. Logging is best-effort: circular references become
`[Circular]`, deep nesting becomes `[Truncated]`, and the logger never throws on
the boot path.

## Operations

For self-hosting, see the [operator runbook](./docs/OPERATIONS.md): configuration
reference, source and Docker deploys, health semantics, log redaction, graceful
shutdown, upgrade/rollback, token rotation, and a troubleshooting table.
## Gateway lifecycle

`discord.js` owns the socket and its reconnect backoff. Terminal failures — an
invalid token, disabled intents, or an unsupported API version — reject
`client.login()` or surface as a client `error` event; the bot logs one
`discord gateway failed` line, stops `/healthz`, and exits non-zero so the
supervisor restarts or alerts instead of the container reporting healthy while
the bot is offline. When that happens, check `TOKEN`, the bot intents enabled
for the application, and that the gateway API version is still supported.

## Contributing and security

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a pull request.
- Report vulnerabilities privately through [SECURITY.md](./SECURITY.md).
- See [ROADMAP.md](./ROADMAP.md) for planned work and [CHANGELOG.md](./CHANGELOG.md) for changes.
- Participation is covered by the [Code of Conduct](./CODE_OF_CONDUCT.md).

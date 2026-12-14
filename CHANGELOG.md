# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows
[Semantic Versioning](https://semver.org/). There is no tagged release yet.

## [Unreleased]

### Fixed

- Docker Compose port mapping (#31 follow-up): the stack now publishes the same
  `PORT` it passes to the container (`${PORT:-3000}` on both sides) instead of a
  hardcoded `3000:3000`, so a fixed non-default `PORT` in `.env` is reachable
  from the host. `tests/compose-port.test.mjs` keeps the mapping and container
  value in sync; `PORT=0` remains unsupported in compose.
- Configuration: an empty `LOG_LEVEL` now falls back to the documented `info`
  default instead of failing startup, matching how empty `PORT` and `DATA_DIR`
  are handled. Unknown non-empty levels are still rejected.
- Storage: a `guild_settings` value containing a NUL character is rejected
  instead of being written as its prefix. SQLite's TEXT path stops at the first
  NUL, so the store previously accepted a write that could never round-trip; a
  rejected write leaves the existing value untouched.
- Explicit `DiscordClient.stop()` now rejects a `start()` that has not reached
  `READY` instead of leaving its promise pending forever (#59). Stopping after a
  successful start stays silent.
- Version reporting: `GET /healthz` and the `kodyazar-bot ready` line read
  `version` from the shipped `package.json` instead of relying on
  `npm_package_version`, which is unset in the Docker image and in the
  documented systemd unit. A version bump no longer leaves monitoring on the
  previous release; a missing or malformed manifest reports `unknown` instead of
  failing to boot.
- Docker health check (#31): the shipped image no longer probes
  `http://127.0.0.1:0/healthz` when `PORT=0` is set. `src/docker-healthcheck.ts`
  parses `PORT` with the same decimal rules as `parseConfig()`, rejects
  `0`/non-decimal/out-of-range values with a clear message instead of starting a
  probe against port 0, and is covered by `tests/docker-healthcheck.test.ts`.
  README, `.env.example`, and `docs/OPERATIONS.md` now scope `PORT=0` to
  bare-metal runs and state that the image needs a fixed port.

### Added

- Portable settings export (#68): `src/settings-file.ts` defines a versioned
  JSON document (`format: "kodyazar-bot/settings"`, `version: 1`) and
  `src/settings-cli.ts` exposes `npm run settings:export` with `--database`,
  `--out`, and repeatable `--guild` options. Exports are deterministic, refuse
  to overwrite an existing file, and use mode `0600`; `GuildSettingsStore` gains
  `guildIds()` so the command can enumerate guilds without a schema change.
- Portable settings import (#69): `npm run settings:import` reads a v1 document
  from `--in` or stdin, validates the whole document before any write, merges
  values, overwrites keys present in the file, never deletes a key, and supports
  `--dry-run` against a read-only connection. `GuildSettingsStore.setMany()`
  validates every entry and upserts one guild in a transaction. A NUL or a value
  over 64 KiB is rejected without echoing the value.
  Import is the next slice (#69).
- Localized `/ping` (#48): `src/i18n.ts` resolves the invoking user's Discord
  locale (`tr` or `en`) and then the guild locale, falling back to English.
  Only the uptime label changes; latency and uptime formatting are unchanged,
  and localization adds no dependency or network call. The command still
  registers one English name and description.
- Online SQLite backups (#61): `src/backup.ts` adds `snapshotDatabase()`, which
  uses a bound `VACUUM INTO` to write a consistent copy of a live WAL database
  without overwriting an existing file and with mode `0600`.
  `node dist/src/backup-cli.js <source-db> <destination-file>` exposes it for
  operators, and `docs/BACKUP.md` documents backup, verification, and restore.
- SQLite storage spine (#18): `src/db.ts` opens `DATA_DIR/kodyazar.sqlite`,
  applies forward-only migrations recorded in `schema_migrations` (v1 adds
  `guild_settings`), runs in WAL mode with a 5s busy timeout, and exposes a
  per-guild settings store with bound parameters and validated guild ids, keys,
  and values. `src/index.ts` opens it after config validation, logs only the
  schema version, and closes it on shutdown or gateway failure. `engines.node`
  is now `>=22.13` for unflagged `node:sqlite`.
- Operator runbook (#22): `docs/OPERATIONS.md` covers configuration, source and
  Docker deploys, `/healthz` liveness semantics, log redaction, shutdown,
  upgrade/rollback, token rotation, and troubleshooting, plus
  `tests/operations-docs.test.mjs` to fail CI when the runbook references a
  removed script, environment variable, or repository path.
- Self-hosting assets (#14): a multi-stage, non-root Docker image with `tini`
  and a `/healthz` health check, `.dockerignore`, a compose stack with a named
  data volume and a read-only root filesystem, a `docker` CI job that builds and
  smoke-tests the image, and `tests/docker-assets.test.mjs` to keep those
  invariants from regressing.
- Redacting JSON logger (#16): `src/logger.ts` is now the single JSON-lines sink
  for the process, with level filtering, child context, recursive redaction of
  credential-shaped keys, and registered secret values (the bot token) replaced
  in messages, context strings, and `Error` output. `src/index.ts` routes every
  line through it.
- Discord connection (#12): a dependency-free gateway adapter behind `src/client.ts`
  (IDENTIFY, heartbeat ACK tracking, capped reconnect), commands, and `/ping`.
- TypeScript runtime spine (#8): `package.json`/`tsconfig.json`, validated env
  config, a `GET /healthz` server, graceful shutdown, a `node --test` suite, and
  a `CI` workflow (Node 22) that runs `npm ci`, typecheck, and tests.
- `.env.example`, a `data/` ignore rule, and npm Dependabot updates now that
  `package.json` and `package-lock.json` exist.
- Repository governance: `CONTRIBUTING.md`, `SECURITY.md`,
  `CODE_OF_CONDUCT.md`, `ROADMAP.md`, this changelog, issue and pull request
  templates, `CODEOWNERS`, and Dependabot configuration.
- A "Contributing and security" section in the README.
- A `repo-hygiene` workflow (Node 22) that runs
  `node --test "tests/**/*.test.mjs"` on every push and pull request to `main`.
- `tests/dependabot-config.test.mjs`, which fails when an active Dependabot
  ecosystem has no manifest.
- Code scanning (#29): `.github/workflows/codeql.yml` runs CodeQL for
  `javascript-typescript` on every push and pull request to `main` and on a
  weekly schedule, with least-privilege permissions and the ecosystem's
  `Analyze (javascript-typescript)` check name. It is the first code scanning in
  this repo, and `tests/code-scanning.test.mjs` fails `repo-hygiene` if the
  workflow, its triggers, language, or pinned action major regress.

### Changed

- Discord runtime (#26): `src/index.ts` now builds a `discord.js` client with
  only the `Guilds` intent and dispatches through `createSparkBot()` from the
  pinned `sparkcord` SDK. `/ping` became a `CommandDefinition` default export,
  the catalogue is registered when the client is ready, and the temporary
  adapter's unit tests were replaced by a dispatch regression test that fails
  when the command module or its default export breaks.

### Fixed

- Gateway handshake: a socket that opens but never dispatches `READY` used to
  leave `start()` pending with no timer or reconnect, so the bot stayed offline
  while `/healthz` kept reporting healthy. Each connection now gets a 15 second
  `READY` timeout that logs `gateway handshake timed out`, closes with code
  `4000`, and reconnects through the existing capped backoff (#63).
- A command handler that throws now still acknowledges its interaction with an
  ephemeral `Something went wrong. Please try again.` reply instead of leaving
  the user with Discord's "The application did not respond" timeout (#33).
- Logger: a context value that throws while being read (a getter, a Proxy trap,
  or any other hostile object) no longer aborts the log line or escapes to the
  caller. The message is still emitted, the unsafe context is replaced with
  `[Unserialisable]`, and `context_error` names the cause after the same secret
  redaction. This keeps the documented "logging never throws" guarantee.
- Logger: a registered secret value is now also redacted when it appears as an
  object key, not only as a value or inside a message, so the bot token cannot
  leak through a context map keyed by it (#39).
- Database schema guard (#35): `openDatabase()` now validates every row in
  `schema_migrations` against the migrations compiled into the build before
  applying anything. A database from a newer build, an unknown version, or a
  renamed applied migration is refused with an actionable error instead of
  being opened against the wrong schema, and the SQLite handle is closed on
  that failure path.
- Health probe: `HEAD /healthz` now returns the same headers as `GET` without a
  body, and `405` responses advertise `Allow: GET, HEAD` as required by HTTP
  (#37).
- Source deploys: `npm start` now loads `.env` with Node's
  `--env-file-if-exists` flag, so the documented `cp .env.example .env` then
  `npm start` flow picks up `TOKEN` and `CLIENT_ID` instead of failing with
  `TOKEN is required`. Variables already set in the environment keep precedence,
  and a missing `.env` is not an error.
- Configuration: `PORT` is parsed as a decimal integer. An empty value now
  falls back to the documented default 3000 instead of silently selecting an
  ephemeral port, and hex/exponent forms such as `0x10` or `1e3` are rejected
  before they can bind a port the Docker healthcheck does not probe (#20).
- Gateway close codes are classified (#24): `4004` and `4010`–`4014` are terminal,
  so the client stops its timers, rejects a pending `start()`, closes the
  `/healthz` server, and exits non-zero instead of reconnecting forever. Transient
  codes (`1006`, `4003`, `4008`) keep the existing capped backoff.
- Gateway frame shape is validated (#50): a valid JSON value that is not an
  object (`null`, a primitive, or an array) is now ignored with a warning
  instead of throwing out of the socket listener, and an `INTERACTION_CREATE`
  whose `d` is missing or not an object is dropped instead of becoming an
  unhandled rejection. A malformed frame can no longer take the process down.
- Scheduled Dependabot runs no longer fail on `main` with
  `dependency_file_not_found`: the `github-actions` ecosystem now has a workflow
  file, and the `npm` ecosystem is commented out until #1 adds `package.json`.
- Logger serialisation no longer throws or bypasses redaction on special context
  values (#44): an invalid `Date` is emitted as `"Invalid Date"` instead of
  raising `RangeError`, and function-valued properties (including an own
  `toJSON`) are treated as non-data, so a callable `toJSON` can no longer return
  an unredacted secret or throw after the redaction pass.
  file. The `npm` ecosystem was commented out until #1 added `package.json`, then
  re-enabled together with the manifest in #8 (see Added).

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Storage spine for the bot: a versioned SQLite database plus the per-guild
 * key/value settings every later feature area builds on.
 *
 * Node's built-in `node:sqlite` keeps the scaffold dependency-free and works in
 * the Alpine runtime image; see ROADMAP.md ("SQLite migrations").
 */

export const SCHEMA_VERSION = 1;
export const MAX_SETTING_VALUE_BYTES = 64 * 1024;

interface Migration {
  version: number;
  name: string;
  sql: string;
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'guild_settings',
    sql: `
      CREATE TABLE guild_settings (
        guild_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (guild_id, key)
      );
      CREATE INDEX guild_settings_guild_idx ON guild_settings (guild_id);
    `,
  },
];

/** Guild ids and setting keys accepted by the store and the portable document. */
export const GUILD_ID_PATTERN = /^\d{17,20}$/;
export const SETTING_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

function assertGuildId(guildId: unknown): asserts guildId is string {
  if (typeof guildId !== 'string' || !GUILD_ID_PATTERN.test(guildId)) {
    throw new Error('guild id must be a Discord snowflake (17-20 digits)');
  }
}

function assertSettingKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || !SETTING_KEY_PATTERN.test(key)) {
    throw new Error('setting key must match ^[a-z][a-z0-9_]{0,63}$');
  }
}

function assertSettingValue(value: unknown): asserts value is string {
  if (typeof value !== 'string') throw new Error('setting value must be a string');
  // SQLite's TEXT path stops at the first NUL, so a value such as "a\0b" would
  // be written as "a" and read back silently truncated. Reject it instead of
  // accepting a write that cannot round-trip.
  if (value.includes('\u0000')) throw new Error('setting value must not contain NUL');
  if (Buffer.byteLength(value, 'utf8') > MAX_SETTING_VALUE_BYTES) {
    throw new Error(`setting value must be at most ${MAX_SETTING_VALUE_BYTES} bytes`);
  }
}

/** Opens (and creates when needed) the database and brings the schema up to date. */
export function openDatabase(file: string): DatabaseSync {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    migrate(db);
    return db;
  } catch (error) {
    // A database we refuse to open must not keep a WAL handle or a lock open.
    db.close();
    throw error;
  }
}

/**
 * Compares the recorded history with the migrations compiled into this build.
 * Refuses a database written by a newer build, an unknown version, or a
 * renamed applied migration, so an older binary never runs against a schema
 * it does not understand.
 */
function assertCompatibleHistory(db: DatabaseSync): Set<number> {
  const rows = db
    .prepare('SELECT version, name FROM schema_migrations ORDER BY version')
    .all() as Array<{ version: number; name: string }>;
  const known = new Map(MIGRATIONS.map((migration) => [migration.version, migration.name]));

  for (const row of rows) {
    if (row.version > SCHEMA_VERSION) {
      throw new Error(
        `database schema version ${row.version} is newer than this build supports (${SCHEMA_VERSION}); upgrade the bot before opening this database`,
      );
    }
    const expected = known.get(row.version);
    if (expected === undefined) {
      throw new Error(
        `database schema history contains unknown migration version ${row.version}; restore a backup or use the build that wrote it`,
      );
    }
    if (expected !== row.name) {
      throw new Error(
        `database schema history was rewritten: migration ${row.version} is recorded under a different name than this build expects ("${expected}"); restore a backup or use a matching build`,
      );
    }
  }

  return new Set(rows.map((row) => row.version));
}

/** Applies pending migrations in order; each one commits or rolls back as a unit. */
export function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);
  const applied = assertCompatibleHistory(db);
  const record = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(migration.sql);
      record.run(migration.version, migration.name, Date.now());
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

export interface GuildSettingsStore {
  /** Returns the stored value, or null when the key is unset. */
  get(guildId: string, key: string): string | null;
  /** Inserts or overwrites one setting. */
  set(guildId: string, key: string, value: string): void;
  /**
   * Inserts or overwrites many settings for one guild in a single transaction.
   * Every entry is validated before the transaction starts, so a bad entry
   * leaves the existing rows untouched. Keys absent from `values` are kept.
   */
  setMany(guildId: string, values: Record<string, string>): void;
  /** Returns true when a row was deleted. */
  remove(guildId: string, key: string): boolean;
  /** Returns every setting for one guild, keyed by name. */
  list(guildId: string): Record<string, string>;
  /** Returns every guild that has at least one setting, sorted by id. */
  guildIds(): string[];
  close(): void;
}

export interface GuildSettingsStoreOptions {
  /** Injectable clock keeps `updated_at` deterministic in tests. */
  now?: () => number;
}

export function openGuildSettingsStore(
  db: DatabaseSync,
  { now = Date.now }: GuildSettingsStoreOptions = {},
): GuildSettingsStore {
  const selectOne = db.prepare('SELECT value FROM guild_settings WHERE guild_id = ? AND key = ?');
  const selectAll = db.prepare('SELECT key, value FROM guild_settings WHERE guild_id = ? ORDER BY key');
  const selectGuilds = db.prepare('SELECT DISTINCT guild_id FROM guild_settings ORDER BY guild_id');
  const upsert = db.prepare(`
    INSERT INTO guild_settings (guild_id, key, value, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  const deleteOne = db.prepare('DELETE FROM guild_settings WHERE guild_id = ? AND key = ?');

  return {
    get(guildId, key) {
      assertGuildId(guildId);
      assertSettingKey(key);
      const row = selectOne.get(guildId, key) as { value: string } | undefined;
      return row?.value ?? null;
    },
    set(guildId, key, value) {
      assertGuildId(guildId);
      assertSettingKey(key);
      assertSettingValue(value);
      upsert.run(guildId, key, value, now());
    },
    setMany(guildId, values) {
      assertGuildId(guildId);
      // Validate every entry before opening the transaction so one bad value
      // cannot leave a partially applied batch. SQLite's TEXT path stops at a
      // NUL, so reject it here even when a direct caller bypasses the document
      // parser.
      const entries = Object.entries(values);
      for (const [key, value] of entries) {
        assertSettingKey(key);
        assertSettingValue(value);
        if (value.includes('\u0000')) throw new Error('setting value must not contain NUL');
      }
      if (entries.length === 0) return;

      // One timestamp for the batch keeps the write deterministic and makes it
      // obvious that these rows changed together.
      const updatedAt = now();
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const [key, value] of entries) upsert.run(guildId, key, value, updatedAt);
        db.exec('COMMIT');
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // The transaction may already be gone after a failed COMMIT.
        }
        throw error;
      }
    },
    remove(guildId, key) {
      assertGuildId(guildId);
      assertSettingKey(key);
      const result = deleteOne.run(guildId, key);
      return Number(result.changes) > 0;
    },
    list(guildId) {
      assertGuildId(guildId);
      const rows = selectAll.all(guildId) as Array<{ key: string; value: string }>;
      const settings: Record<string, string> = {};
      for (const row of rows) settings[row.key] = row.value;
      return settings;
    },
    guildIds() {
      const rows = selectGuilds.all() as Array<{ guild_id: string }>;
      return rows.map((row) => row.guild_id);
    },
    close() {
      db.close();
    },
  };
}

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openDatabase, openGuildSettingsStore, SCHEMA_VERSION } from '../src/db.js';

const GUILD_A = '123456789012345678';
const GUILD_B = '987654321098765432';

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'kodyazar-db-'));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function migrationRows(db: ReturnType<typeof openDatabase>): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number };
  return row.n;
}

/** Writes a migration row the way an older, newer, or hand-edited build would. */
function recordMigration(file: string, version: number, name: string): void {
  const db = new DatabaseSync(file);
  try {
    db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
      version,
      name,
      Date.now(),
    );
  } finally {
    db.close();
  }
}

function renameMigration(file: string, version: number, name: string): void {
  const db = new DatabaseSync(file);
  try {
    db.prepare('UPDATE schema_migrations SET name = ? WHERE version = ?').run(name, version);
  } finally {
    db.close();
  }
}

test('creates the parent directory and applies the v1 migration exactly once', () => {
  withTempDir((dir) => {
    const file = join(dir, 'nested', 'kodyazar.sqlite');
    const first = openDatabase(file);
    assert.equal(existsSync(file), true);
    assert.equal(migrationRows(first), 1);
    first.close();

    const second = openDatabase(file);
    assert.equal(migrationRows(second), 1);
    const version = second.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number };
    assert.equal(version.v, SCHEMA_VERSION);
    second.close();
  });
});

test('refuses a database written by a newer schema version', () => {
  withTempDir((dir) => {
    const file = join(dir, 'future.sqlite');
    openDatabase(file).close();
    recordMigration(file, SCHEMA_VERSION + 1, 'from_the_future');

    assert.throws(
      () => openDatabase(file),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, new RegExp(`version ${SCHEMA_VERSION + 1} is newer`));
        assert.match(error.message, /upgrade the bot/i);
        return true;
      },
    );
  });
});

test('refuses an unknown migration version below the current schema', () => {
  withTempDir((dir) => {
    const file = join(dir, 'unknown.sqlite');
    openDatabase(file).close();
    recordMigration(file, 0, 'from_the_past');

    assert.throws(() => openDatabase(file), /unknown migration version 0/);
  });
});

test('refuses a schema history whose applied migration was renamed', () => {
  withTempDir((dir) => {
    const file = join(dir, 'renamed.sqlite');
    openDatabase(file).close();
    renameMigration(file, SCHEMA_VERSION, 'rewritten_history');

    assert.throws(() => openDatabase(file), /history was rewritten/);
  });
});

test('reopens a clean database and leaves its schema history untouched', () => {
  withTempDir((dir) => {
    const file = join(dir, 'clean.sqlite');
    openDatabase(file).close();

    const db = openDatabase(file);
    try {
      const rows = db.prepare('SELECT version, name FROM schema_migrations ORDER BY version').all() as Array<{
        version: number;
        name: string;
      }>;
      assert.deepEqual(
        rows.map((row) => ({ version: row.version, name: row.name })),
        [{ version: SCHEMA_VERSION, name: 'guild_settings' }],
      );
    } finally {
      db.close();
    }
  });
});

test('enables WAL for file-backed databases', () => {
  withTempDir((dir) => {
    const db = openDatabase(join(dir, 'wal.sqlite'));
    const mode = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    assert.equal(mode.journal_mode, 'wal');
    db.close();
  });
});

test('stores, lists, overwrites, and removes settings per guild', () => {
  const db = openDatabase(':memory:');
  let clock = 1_000;
  const store = openGuildSettingsStore(db, { now: () => clock });
  try {
    store.set(GUILD_A, 'prefix', '!');
    store.set(GUILD_A, 'welcome_channel', '111111111111111111');
    store.set(GUILD_B, 'prefix', '?');

    assert.equal(store.get(GUILD_A, 'prefix'), '!');
    assert.equal(store.get(GUILD_B, 'prefix'), '?');
    assert.deepEqual(store.list(GUILD_A), { prefix: '!', welcome_channel: '111111111111111111' });
    assert.deepEqual(store.list(GUILD_B), { prefix: '?' });

    clock = 2_000;
    store.set(GUILD_A, 'prefix', '$');
    assert.equal(store.get(GUILD_A, 'prefix'), '$');
    const row = db.prepare('SELECT updated_at FROM guild_settings WHERE guild_id = ? AND key = ?').get(GUILD_A, 'prefix') as { updated_at: number };
    assert.equal(row.updated_at, 2_000);

    assert.equal(store.remove(GUILD_A, 'prefix'), true);
    assert.equal(store.get(GUILD_A, 'prefix'), null);
    assert.equal(store.remove(GUILD_A, 'prefix'), false);

    assert.equal(store.get(GUILD_A, 'missing'), null);
    assert.deepEqual(store.list('111111111111111111'), {});
  } finally {
    store.close();
  }
});

test('setMany upserts one guild in a transaction and leaves other keys and guilds alone', () => {
  const db = openDatabase(':memory:');
  let clock = 1_000;
  const store = openGuildSettingsStore(db, {
    now: () => {
      const value = clock;
      clock += 1;
      return value;
    },
  });
  try {
    store.set(GUILD_A, 'prefix', '!');
    store.set(GUILD_A, 'welcome_channel', '111111111111111111');
    store.set(GUILD_B, 'prefix', '?');

    store.setMany(GUILD_A, { prefix: '$', log_channel: '222222222222222222' });

    assert.deepEqual(store.list(GUILD_A), {
      log_channel: '222222222222222222',
      prefix: '$',
      welcome_channel: '111111111111111111',
    });
    assert.deepEqual(store.list(GUILD_B), { prefix: '?' });
    const stamps = db.prepare(
      'SELECT DISTINCT updated_at FROM guild_settings WHERE guild_id = ? AND key IN (?, ?)',
    ).all(GUILD_A, 'prefix', 'log_channel') as Array<{ updated_at: number }>;
    assert.equal(stamps.length, 1, 'a batch must share one updated_at timestamp');

    store.setMany(GUILD_A, {});
    assert.equal(store.get(GUILD_A, 'prefix'), '$');
  } finally {
    store.close();
  }
});

test('setMany rejects the whole batch before writing', () => {
  const db = openDatabase(':memory:');
  const store = openGuildSettingsStore(db);
  try {
    store.set(GUILD_A, 'prefix', 'keep');
    const unchanged = () => assert.deepEqual(store.list(GUILD_A), { prefix: 'keep' });

    assert.throws(() => store.setMany(GUILD_A, { prefix: 'changed', Bad: 'x' }), /setting key/i);
    unchanged();
    assert.throws(
      () => store.setMany(GUILD_A, { prefix: 'changed', log_channel: 'nul\u0000value' }),
      /NUL/,
    );
    unchanged();
    assert.throws(
      () => store.setMany(GUILD_A, { prefix: 'changed', log_channel: 'x'.repeat(64 * 1024 + 1) }),
      /65536/,
    );
    unchanged();
    assert.throws(() => store.setMany('not-a-guild', {}), /guild id/i);
  } finally {
    store.close();
  }
});

test('persists settings across close and reopen', () => {
  withTempDir((dir) => {
    const file = join(dir, 'persist.sqlite');
    const first = openGuildSettingsStore(openDatabase(file));
    first.set(GUILD_A, 'log_channel', '222222222222222222');
    first.close();

    const second = openGuildSettingsStore(openDatabase(file));
    try {
      assert.equal(second.get(GUILD_A, 'log_channel'), '222222222222222222');
    } finally {
      second.close();
    }
  });
});

test('rejects invalid guild ids, keys, and values without echoing them', () => {
  const db = openDatabase(':memory:');
  const store = openGuildSettingsStore(db);
  try {
    for (const guildId of ['not-a-guild', '123', '1'.repeat(21)]) {
      assert.throws(() => store.get(guildId, 'prefix'), /guild id/i);
    }
    for (const key of ['Prefix', '__proto__', 'a'.repeat(65), '']) {
      assert.throws(() => store.set(GUILD_A, key, 'x'), /setting key/i);
    }
    assert.throws(() => store.set(GUILD_A, 'prefix', undefined as unknown as string), /string/i);

    const huge = 'x'.repeat(64 * 1024 + 1);
    assert.throws(
      () => store.set(GUILD_A, 'prefix', huge),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /65536/);
        assert.equal(error.message.includes('xxxx'), false);
        return true;
      },
    );
  } finally {
    store.close();
  }
});

test('lists the guilds that have settings, sorted by id', () => {
  const db = openDatabase(':memory:');
  const store = openGuildSettingsStore(db);
  try {
    assert.deepEqual(store.guildIds(), []);
    store.set(GUILD_B, 'prefix', '?');
    store.set(GUILD_A, 'prefix', '!');
    assert.deepEqual(store.guildIds(), [GUILD_A, GUILD_B]);
    store.remove(GUILD_A, 'prefix');
    assert.deepEqual(store.guildIds(), [GUILD_B]);
  } finally {
    store.close();
  }
});

test('rejects NUL in a setting value instead of storing a truncated prefix', () => {
  const db = openDatabase(':memory:');
  const store = openGuildSettingsStore(db);
  try {
    store.set(GUILD_A, 'prefix', 'keep');
    store.set(GUILD_A, 'welcome_channel', '');
    store.set(GUILD_A, 'welcome_message', 'merhaba dünya');
    for (const value of ['\u0000', 'a\u0000b', 'abc\u0000']) {
      assert.throws(
        () => store.set(GUILD_A, 'prefix', value),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /NUL/);
          assert.equal(error.message.includes('\u0000'), false);
          return true;
        },
      );
    }
    // A rejected write must not overwrite or create a row with a truncated value.
    assert.equal(store.get(GUILD_A, 'prefix'), 'keep');
    assert.equal(store.get(GUILD_A, 'welcome_channel'), '');
    assert.equal(store.get(GUILD_A, 'welcome_message'), 'merhaba dünya');
    assert.equal(store.get(GUILD_A, 'missing'), null);
  } finally {
    store.close();
  }
});

test('SCHEMA_VERSION matches the highest applied migration', () => {
  const db = openDatabase(':memory:');
  try {
    const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number };
    assert.equal(row.v, SCHEMA_VERSION);
  } finally {
    db.close();
  }
});

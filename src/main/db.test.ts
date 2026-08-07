import { describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { DatabaseSync } from 'node:sqlite';
import { migrate, openDatabase, transaction, MIGRATIONS, type Migration } from './db';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'acp-db-'));
}

describe('database migrations (US-1201)', () => {
  it('creates the schema and records the version', () => {
    const dir = tempDir();
    const db = openDatabase(dir);
    try {
      const [version] = db.prepare('PRAGMA user_version').all() as Array<{ user_version: number }>;
      expect(version.user_version).toBe(MIGRATIONS.length);
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((row) => row.name);
      expect(tables).toEqual(
        expect.arrayContaining([
          'conversations',
          'messages',
          'runs',
          'run_context_snapshots',
          'run_context_items',
          'meta'
        ])
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is idempotent across reopens and enforces foreign keys', () => {
    const dir = tempDir();
    const first = openDatabase(dir);
    first
      .prepare(
        'INSERT INTO conversations (id, title, created_at, updated_at, sort_order) VALUES (?, ?, ?, ?, ?)'
      )
      .run('c1', 'Kept', 1, 1, 0);
    first.close();

    const second = openDatabase(dir);
    try {
      expect(second.prepare('SELECT COUNT(*) AS n FROM conversations').all()).toEqual([{ n: 1 }]);
      expect(() =>
        second
          .prepare(
            'INSERT INTO messages (id, conversation_id, seq, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)'
          )
          .run('m1', 'missing-conversation', 0, 'user', 'hi', 1)
      ).toThrow();
    } finally {
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back a failing migration and leaves the version unchanged', () => {
    const dir = tempDir();
    const db = openDatabase(dir);
    const broken: Migration[] = [
      ...MIGRATIONS,
      {
        id: MIGRATIONS.length + 1,
        name: 'broken',
        up: (target) => {
          target.exec('CREATE TABLE half_applied (id TEXT)');
          target.exec('THIS IS NOT SQL');
        }
      }
    ];
    try {
      expect(() => migrate(db, broken)).toThrow(/broken/);
      const [version] = db.prepare('PRAGMA user_version').all() as Array<{ user_version: number }>;
      expect(version.user_version).toBe(MIGRATIONS.length);
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE name = 'half_applied'").all() as unknown[]
      ).length;
      expect(tables).toBe(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a non-contiguous migration id', () => {
    const dir = tempDir();
    const db = openDatabase(dir);
    try {
      expect(() =>
        migrate(db, [
          ...MIGRATIONS,
          { id: MIGRATIONS.length + 5, name: 'gap', up: () => undefined }
        ])
      ).toThrow(/not contiguous/);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back the whole transaction when the work throws', () => {
    const dir = tempDir();
    const db = openDatabase(dir);
    try {
      expect(() =>
        transaction(db, () => {
          db.prepare(
            'INSERT INTO conversations (id, title, created_at, updated_at, sort_order) VALUES (?, ?, ?, ?, ?)'
          ).run('c1', 'Rolled back', 1, 1, 0);
          throw new Error('boom');
        })
      ).toThrow('boom');
      expect(db.prepare('SELECT COUNT(*) AS n FROM conversations').all()).toEqual([{ n: 0 }]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is reachable only from the main process', () => {
    // AC: SQLite runs in the Electron main process only. The renderer and preload bundles must
    // never open the database directly; they reach it through the validated IPC surface.
    const roots = [join(__dirname, '..', 'renderer', 'src'), join(__dirname, '..', 'preload')];
    const offenders: string[] = [];

    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
          walk(path);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(entry.name)) continue;
        const source = readFileSync(path, 'utf8');
        if (/node:sqlite|DatabaseSync|from '.*\/db'/.test(source)) offenders.push(path);
      }
    };

    for (const root of roots) walk(root);
    expect(offenders).toEqual([]);
  });
});

describe('run context snapshot history (US-1202, migration 4)', () => {
  /** Migrations as they shipped before the snapshot rebuild. */
  const SHIPPED = MIGRATIONS.slice(0, 3);
  const REBUILD = MIGRATIONS[3];

  /** A database pinned at the pre-rebuild schema, holding one legacy snapshot and item. */
  function legacyDatabase(dir: string): DatabaseSync {
    const db = openDatabase(dir, SHIPPED);
    db.prepare(
      'INSERT INTO conversations (id, title, created_at, updated_at, sort_order) VALUES (?, ?, ?, ?, ?)'
    ).run('c1', 'Kept', 1, 1, 0);
    db.prepare(
      `INSERT INTO runs (id, conversation_id, depth, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run('r1', 'c1', 0, 'completed', 5, 5);
    db.prepare(
      `INSERT INTO run_context_snapshots
         (run_id, stage, context_window, completion_reserve, budget, estimated_tokens,
          dropped_messages, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('r1', 'initial', 32_768, 4_096, 28_672, 42, 3, 7);
    db.prepare(
      'INSERT INTO run_context_items (run_id, position, item_id, kind, tokens) VALUES (?, ?, ?, ?, ?)'
    ).run('r1', 0, 'identity', 'identity', 20);
    return db;
  }

  it('re-keys snapshots on (run_id, seq) and carries legacy rows across', () => {
    const dir = tempDir();
    const db = legacyDatabase(dir);
    try {
      expect(migrate(db, MIGRATIONS)).toBe(MIGRATIONS.length);

      // The legacy single-pass row becomes pass 0 of the run; nothing is lost.
      expect(db.prepare('SELECT run_id, seq, stage FROM run_context_snapshots').all()).toEqual([
        { run_id: 'r1', seq: 0, stage: 'initial' }
      ]);
      expect(
        db.prepare('SELECT run_id, seq, position, item_id FROM run_context_items').all()
      ).toEqual([{ run_id: 'r1', seq: 0, position: 0, item_id: 'identity' }]);

      // A second assembly pass for the same run is now storable rather than an overwrite.
      db.prepare(
        `INSERT INTO run_context_snapshots
           (run_id, seq, stage, context_window, completion_reserve, budget, estimated_tokens,
            dropped_messages, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run('r1', 1, 'synthesis', 32_768, 4_096, 28_672, 11, 0, 9);
      db.prepare(
        'INSERT INTO run_context_items (run_id, seq, position, item_id, kind, tokens) VALUES (?, ?, ?, ?, ?, ?)'
      ).run('r1', 1, 0, 'input', 'input', 7);
      expect(db.prepare('SELECT COUNT(*) AS n FROM run_context_snapshots').all()).toEqual([
        { n: 2 }
      ]);

      // An item can only belong to a pass that exists.
      expect(() =>
        db
          .prepare(
            'INSERT INTO run_context_items (run_id, seq, position, item_id, kind, tokens) VALUES (?, ?, ?, ?, ?, ?)'
          )
          .run('r1', 9, 0, 'ghost', 'input', 1)
      ).toThrow();

      // The rebuilt schema keeps the cascade chain conversation -> run -> snapshot -> item.
      db.prepare('DELETE FROM conversations WHERE id = ?').run('c1');
      expect(db.prepare('SELECT COUNT(*) AS n FROM run_context_snapshots').all()).toEqual([
        { n: 0 }
      ]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM run_context_items').all()).toEqual([{ n: 0 }]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops orphaned legacy item rows instead of blocking startup, and records the count', () => {
    const dir = tempDir();
    const db = legacyDatabase(dir);
    try {
      // Legacy items referenced the run, not the snapshot, so an item could outlive its
      // snapshot row. Re-parenting it verbatim would raise a foreign-key error on every start.
      db.prepare(
        `INSERT INTO runs (id, conversation_id, depth, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run('r2', 'c1', 0, 'failed', 6, 6);
      db.prepare(
        'INSERT INTO run_context_items (run_id, position, item_id, kind, tokens) VALUES (?, ?, ?, ?, ?)'
      ).run('r2', 0, 'orphan', 'input', 4);

      expect(migrate(db, MIGRATIONS)).toBe(MIGRATIONS.length);
      expect(db.prepare('SELECT run_id, seq FROM run_context_items').all()).toEqual([
        { run_id: 'r1', seq: 0 }
      ]);
      const [marker] = db
        .prepare('SELECT value FROM meta WHERE key = ?')
        .all('migration:4:orphaned-context-items') as Array<{ value: string }>;
      expect(JSON.parse(marker.value)).toMatchObject({ dropped: 1 });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is idempotent: reopening an already-migrated database changes nothing', () => {
    const dir = tempDir();
    const first = legacyDatabase(dir);
    migrate(first, MIGRATIONS);
    first.close();

    const second = openDatabase(dir);
    try {
      const [version] = second.prepare('PRAGMA user_version').all() as Array<{
        user_version: number;
      }>;
      expect(version.user_version).toBe(MIGRATIONS.length);
      expect(second.prepare('SELECT run_id, seq FROM run_context_snapshots').all()).toEqual([
        { run_id: 'r1', seq: 0 }
      ]);
      expect(second.prepare('SELECT COUNT(*) AS n FROM run_context_items').all()).toEqual([
        { n: 1 }
      ]);
      // The scratch tables used by the rebuild are not left behind.
      expect(
        second.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%\\_v2' ESCAPE '\\'").all()
      ).toEqual([]);
    } finally {
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed: a throw during the rebuild restores the legacy tables and rows', () => {
    const dir = tempDir();
    const db = legacyDatabase(dir);
    try {
      // The rebuild drops and renames tables. SQLite DDL is transactional, so a later
      // failure must restore the legacy shape rather than leave the audit trail destroyed.
      const failing: Migration = {
        ...REBUILD,
        up: (target) => {
          REBUILD.up(target);
          throw new Error('boom');
        }
      };
      expect(() => migrate(db, [...SHIPPED, failing])).toThrow(/boom/);

      const [version] = db.prepare('PRAGMA user_version').all() as Array<{ user_version: number }>;
      expect(version.user_version).toBe(SHIPPED.length);
      expect(db.prepare('SELECT run_id, position FROM run_context_items').all()).toEqual([
        { run_id: 'r1', position: 0 }
      ]);
      expect(db.prepare('SELECT run_id, stage FROM run_context_snapshots').all()).toEqual([
        { run_id: 'r1', stage: 'initial' }
      ]);
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%\\_v2' ESCAPE '\\'").all()
      ).toEqual([]);

      // Retryable: the real migration then completes from the untouched legacy state.
      expect(migrate(db, MIGRATIONS)).toBe(MIGRATIONS.length);
      expect(db.prepare('SELECT run_id, seq FROM run_context_items').all()).toEqual([
        { run_id: 'r1', seq: 0 }
      ]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('derived context schema (US-1303 / US-1304, migrations 7 and 8)', () => {
  /** Migrations as they shipped before checkpoints and durable context. */
  const SHIPPED = MIGRATIONS.slice(0, 6);
  const CHECKPOINTS = MIGRATIONS[6];
  const DURABLE = MIGRATIONS[7];

  function seeded(dir: string, migrations = MIGRATIONS): DatabaseSync {
    const db = openDatabase(dir, migrations);
    db.prepare(
      'INSERT INTO conversations (id, title, created_at, updated_at, sort_order) VALUES (?, ?, ?, ?, ?)'
    ).run('c1', 'Kept', 1, 1, 0);
    return db;
  }

  function addCheckpoint(db: DatabaseSync, id: string, start = 0, end = 3): void {
    db.prepare(
      `INSERT INTO conversation_checkpoints
         (id, conversation_id, start_seq, end_seq, message_count, summary, method, model,
          version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, 'c1', start, end, end - start + 1, 'Summary', 'truncation', null, 1, 10);
    db.prepare(
      'INSERT INTO conversation_checkpoint_sources (checkpoint_id, position, kind, ref, seq) VALUES (?, ?, ?, ?, ?)'
    ).run(id, 0, 'message', 'm-0', start);
  }

  function addItem(db: DatabaseSync, id: string, supersedes: string | null = null): void {
    db.prepare(
      `INSERT INTO durable_context_items
         (id, conversation_id, agent_id, scope, kind, content, importance, confidence,
          supersedes, superseded_by, status, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      'c1',
      null,
      'conversation',
      'fact',
      'A value',
      3,
      0.9,
      supersedes,
      null,
      'active',
      null,
      20,
      20
    );
    db.prepare(
      'INSERT INTO durable_context_sources (item_id, position, kind, ref, seq) VALUES (?, ?, ?, ?, ?)'
    ).run(id, 0, 'message', 'm-1', 1);
  }

  it('creates the checkpoint and durable tables at the head schema', () => {
    const dir = tempDir();
    const db = openDatabase(dir);
    try {
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((row) => row.name);
      expect(tables).toEqual(
        expect.arrayContaining([
          'conversation_checkpoints',
          'conversation_checkpoint_sources',
          'durable_context_items',
          'durable_context_sources'
        ])
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is idempotent: applying the migrations again over an existing database changes nothing', () => {
    const dir = tempDir();
    const first = seeded(dir);
    addCheckpoint(first, 'cp-1');
    addItem(first, 'item-1');
    first.close();

    const second = openDatabase(dir);
    try {
      const [version] = second.prepare('PRAGMA user_version').all() as Array<{
        user_version: number;
      }>;
      expect(version.user_version).toBe(MIGRATIONS.length);
      // Re-running the whole list is a no-op rather than a duplicate CREATE TABLE.
      expect(migrate(second, MIGRATIONS)).toBe(MIGRATIONS.length);
      expect(second.prepare('SELECT id FROM conversation_checkpoints').all()).toEqual([
        { id: 'cp-1' }
      ]);
      expect(second.prepare('SELECT id FROM durable_context_items').all()).toEqual([
        { id: 'item-1' }
      ]);
    } finally {
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['checkpoints', 6, () => MIGRATIONS[6]],
    ['durable context', 7, () => MIGRATIONS[7]]
  ])(
    'fails closed: a throw inside the %s migration leaves the schema untouched',
    (_name, index, pick) => {
      const dir = tempDir();
      const db = openDatabase(dir, MIGRATIONS.slice(0, index));
      try {
        const target = pick();
        const failing: Migration = {
          ...target,
          up: (handle) => {
            target.up(handle);
            throw new Error('boom');
          }
        };
        expect(() => migrate(db, [...MIGRATIONS.slice(0, index), failing])).toThrow(/boom/);

        const [version] = db.prepare('PRAGMA user_version').all() as Array<{
          user_version: number;
        }>;
        expect(version.user_version).toBe(index);
        const created = (
          db
            .prepare(
              "SELECT name FROM sqlite_master WHERE name IN ('conversation_checkpoints', 'durable_context_items')"
            )
            .all() as Array<{ name: string }>
        ).map((row) => row.name);
        expect(created).toEqual(index === 6 ? [] : ['conversation_checkpoints']);

        // Retryable: the real migration then completes from the untouched state.
        expect(migrate(db, MIGRATIONS)).toBe(MIGRATIONS.length);
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it('keeps re-summarizing a range idempotent through the uniqueness constraint', () => {
    const dir = tempDir();
    const db = seeded(dir);
    try {
      addCheckpoint(db, 'cp-1', 0, 3);
      expect(() => addCheckpoint(db, 'cp-2', 0, 3)).toThrow(/UNIQUE/i);
      addCheckpoint(db, 'cp-2', 4, 7);
      expect(db.prepare('SELECT COUNT(*) AS n FROM conversation_checkpoints').all()).toEqual([
        { n: 2 }
      ]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cascades checkpoints and durable items when their conversation is deleted', () => {
    const dir = tempDir();
    const db = seeded(dir);
    try {
      addCheckpoint(db, 'cp-1');
      addItem(db, 'item-1');
      addItem(db, 'item-2', 'item-1');
      db.prepare('DELETE FROM conversations WHERE id = ?').run('c1');

      for (const table of [
        'conversation_checkpoints',
        'conversation_checkpoint_sources',
        'durable_context_items',
        'durable_context_sources'
      ]) {
        expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).all()).toEqual([{ n: 0 }]);
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('unfiles a supersession link instead of destroying the surviving row', () => {
    const dir = tempDir();
    const db = seeded(dir);
    try {
      addItem(db, 'item-1');
      addItem(db, 'item-2', 'item-1');
      db.prepare('UPDATE durable_context_items SET superseded_by = ?, status = ? WHERE id = ?').run(
        'item-2',
        'superseded',
        'item-1'
      );

      db.prepare('DELETE FROM durable_context_items WHERE id = ?').run('item-1');
      // The correction survives with a null link rather than cascading away with its target.
      expect(db.prepare('SELECT id, supersedes FROM durable_context_items').all()).toEqual([
        { id: 'item-2', supersedes: null }
      ]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses provenance and items that reference a conversation that is not there', () => {
    const dir = tempDir();
    const db = seeded(dir);
    try {
      expect(() => addCheckpoint(db, 'cp-x', 0, 3)).not.toThrow();
      expect(() =>
        db
          .prepare(
            'INSERT INTO conversation_checkpoint_sources (checkpoint_id, position, kind, ref, seq) VALUES (?, ?, ?, ?, ?)'
          )
          .run('missing-checkpoint', 0, 'message', 'm-0', 0)
      ).toThrow();
      expect(() =>
        db
          .prepare(
            `INSERT INTO durable_context_items
               (id, conversation_id, agent_id, scope, kind, content, importance, confidence,
                supersedes, superseded_by, status, expires_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            'x',
            'missing',
            null,
            'conversation',
            'fact',
            'v',
            3,
            0.9,
            null,
            null,
            'active',
            null,
            1,
            1
          )
      ).toThrow();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names the migrations it applies', () => {
    expect(CHECKPOINTS).toMatchObject({ id: 7, name: 'conversation-checkpoints' });
    expect(DURABLE).toMatchObject({ id: 8, name: 'durable-context-items' });
    expect(SHIPPED).toHaveLength(6);
  });
});

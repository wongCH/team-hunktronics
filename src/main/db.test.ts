import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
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
});

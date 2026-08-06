import type { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'fs';
import { join, resolve } from 'path';

/**
 * `node:sqlite` is resolved at runtime rather than statically imported: Vite (and therefore
 * Vitest and electron-vite) strips the `node:` prefix and `module.builtinModules` has no bare
 * `sqlite` entry, so a static import fails to resolve. The type import above is erased.
 */
const { DatabaseSync: Database } = process.getBuiltinModule('node:sqlite');

/**
 * Numbered, transactional schema migrations (US-1201).
 *
 * Rules:
 * - Migrations are append-only. Never edit or reorder a published migration.
 * - `id` must be contiguous from 1 and matches SQLite's `user_version` pragma.
 * - Each migration runs inside its own transaction; a failure rolls back and aborts startup
 *   rather than leaving the database on a half-applied schema.
 */
export interface Migration {
  id: number;
  name: string;
  up: (db: DatabaseSync) => void;
}

export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: 'conversations-messages-runs',
    up: (db) => {
      db.exec(`
        CREATE TABLE conversations (
          id            TEXT PRIMARY KEY,
          title         TEXT    NOT NULL DEFAULT '',
          thread_type   TEXT,
          agent_id      TEXT,
          connection_id TEXT,
          model         TEXT,
          created_at    INTEGER NOT NULL,
          updated_at    INTEGER NOT NULL,
          sort_order    INTEGER NOT NULL
        );
        CREATE INDEX conversations_order ON conversations (sort_order);

        -- Messages are ordered by (conversation_id, seq) and keep a stable id for their
        -- lifetime. Only the trailing streaming draft is rewritten; finalized turns are not.
        CREATE TABLE messages (
          id              TEXT    PRIMARY KEY,
          conversation_id TEXT    NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
          seq             INTEGER NOT NULL,
          role            TEXT    NOT NULL,
          content         TEXT    NOT NULL,
          created_at      INTEGER NOT NULL,
          UNIQUE (conversation_id, seq)
        );

        -- One durable record per model turn, independent of the in-memory run registry.
        CREATE TABLE runs (
          id              TEXT PRIMARY KEY,
          conversation_id TEXT REFERENCES conversations (id) ON DELETE CASCADE,
          agent_id        TEXT,
          parent_run_id   TEXT,
          root_run_id     TEXT,
          depth           INTEGER NOT NULL DEFAULT 0,
          connection_id   TEXT,
          model           TEXT,
          status          TEXT    NOT NULL,
          error           TEXT,
          output_summary  TEXT,
          created_at      INTEGER NOT NULL,
          updated_at      INTEGER NOT NULL
        );
        CREATE INDEX runs_conversation ON runs (conversation_id, created_at);

        -- What the trusted assembler actually sent, so a run can be audited without
        -- replaying or storing the prompt itself.
        CREATE TABLE run_context_snapshots (
          run_id             TEXT PRIMARY KEY REFERENCES runs (id) ON DELETE CASCADE,
          stage              TEXT    NOT NULL,
          context_window     INTEGER NOT NULL,
          completion_reserve INTEGER NOT NULL,
          budget             INTEGER NOT NULL,
          estimated_tokens   INTEGER NOT NULL,
          dropped_messages   INTEGER NOT NULL,
          created_at         INTEGER NOT NULL
        );

        CREATE TABLE run_context_items (
          run_id   TEXT    NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
          position INTEGER NOT NULL,
          item_id  TEXT    NOT NULL,
          kind     TEXT    NOT NULL,
          tokens   INTEGER NOT NULL,
          PRIMARY KEY (run_id, position)
        );

        CREATE TABLE meta (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
    }
  },
  {
    id: 2,
    name: 'projects-tasks',
    up: (db) => {
      db.exec(`
        CREATE TABLE projects (
          id          TEXT    PRIMARY KEY,
          name        TEXT    NOT NULL,
          description TEXT    NOT NULL DEFAULT '',
          repo        TEXT,
          icon        TEXT,
          color       TEXT,
          archived    INTEGER NOT NULL DEFAULT 0,
          sort_order  INTEGER NOT NULL,
          created_at  INTEGER NOT NULL,
          updated_at  INTEGER NOT NULL
        );
        CREATE INDEX projects_order ON projects (sort_order);

        -- Cards on the project board. Deleting a project keeps its work: the card is
        -- unfiled (project_id NULL) rather than destroyed.
        CREATE TABLE tasks (
          id              TEXT    PRIMARY KEY,
          project_id      TEXT    REFERENCES projects (id) ON DELETE SET NULL,
          title           TEXT    NOT NULL DEFAULT '',
          description     TEXT    NOT NULL DEFAULT '',
          status          TEXT    NOT NULL,
          priority        TEXT    NOT NULL,
          agent_id        TEXT,
          conversation_id TEXT,
          current_run_id  TEXT,
          last_error      TEXT,
          sort_order      INTEGER NOT NULL,
          created_at      INTEGER NOT NULL,
          updated_at      INTEGER NOT NULL
        );
        CREATE INDEX tasks_column ON tasks (project_id, status, sort_order);
      `);
    }
  },
  {
    id: 3,
    name: 'swimlanes',
    up: (db) => {
      db.exec(`
        CREATE TABLE swimlanes (
          id         TEXT    PRIMARY KEY,
          project_id TEXT    NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
          name       TEXT    NOT NULL,
          sort_order INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX swimlanes_project ON swimlanes (project_id, sort_order);

        -- Deleting a swimlane unfiles its cards (ON DELETE SET NULL) rather than destroying them.
        ALTER TABLE tasks ADD COLUMN swimlane_id TEXT REFERENCES swimlanes (id) ON DELETE SET NULL;
        CREATE INDEX tasks_swimlane ON tasks (swimlane_id, status, sort_order);
      `);
    }
  }
];

/** Applies every migration newer than the database's current `user_version`. */
export function migrate(db: DatabaseSync, migrations: Migration[] = MIGRATIONS): number {
  const [row] = db.prepare('PRAGMA user_version').all() as Array<{ user_version: number }>;
  let version = row?.user_version ?? 0;
  for (const migration of migrations) {
    if (migration.id <= version) continue;
    if (migration.id !== version + 1) {
      throw new Error(
        `Migration ${migration.id} (${migration.name}) is not contiguous with schema version ${version}.`
      );
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      migration.up(db);
      // PRAGMA does not accept bound parameters; the id is a validated integer literal.
      db.exec(`PRAGMA user_version = ${migration.id}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw new Error(
        `Migration ${migration.id} (${migration.name}) failed: ${(error as Error).message}`
      );
    }
    version = migration.id;
  }
  return version;
}

/** Opens (creating if needed) the application database and brings its schema up to date. */
export function openDatabase(dir: string): DatabaseSync {
  const root = resolve(dir);
  mkdirSync(root, { recursive: true });
  const db = new Database(join(root, 'app.db'));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return db;
}

/** Runs `work` inside a transaction, rolling back on any throw. */
export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

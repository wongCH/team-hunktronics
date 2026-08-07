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
  },
  {
    id: 4,
    name: 'run-context-snapshot-history',
    up: (db) => {
      // Migration 1 keyed a snapshot by `run_id` alone, so a run that assembles context more
      // than once (initial -> tool-round(s) -> synthesis) overwrote its own audit trail and
      // only the final pass survived. Re-key on (run_id, seq) so every assembly pass of a run
      // keeps its selected item ids and token counts (US-1202).
      //
      // SQLite cannot widen a primary key in place, so this is the standard
      // create-copy-verify-swap rebuild. It runs inside the caller's transaction: any throw
      // below rolls the whole rebuild back and leaves the shipped schema untouched.
      db.exec(`
        CREATE TABLE run_context_snapshots_v2 (
          run_id             TEXT    NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
          seq                INTEGER NOT NULL,
          stage              TEXT    NOT NULL,
          context_window     INTEGER NOT NULL,
          completion_reserve INTEGER NOT NULL,
          budget             INTEGER NOT NULL,
          estimated_tokens   INTEGER NOT NULL,
          dropped_messages   INTEGER NOT NULL,
          created_at         INTEGER NOT NULL,
          PRIMARY KEY (run_id, seq)
        );

        -- Items now hang off one snapshot pass rather than off the run, so a later pass
        -- cannot silently discard the items an earlier pass recorded.
        CREATE TABLE run_context_items_v2 (
          run_id   TEXT    NOT NULL,
          seq      INTEGER NOT NULL,
          position INTEGER NOT NULL,
          item_id  TEXT    NOT NULL,
          kind     TEXT    NOT NULL,
          tokens   INTEGER NOT NULL,
          PRIMARY KEY (run_id, seq, position),
          FOREIGN KEY (run_id, seq)
            REFERENCES run_context_snapshots_v2 (run_id, seq) ON DELETE CASCADE
        );

        INSERT INTO run_context_snapshots_v2
          (run_id, seq, stage, context_window, completion_reserve, budget,
           estimated_tokens, dropped_messages, created_at)
        SELECT run_id, 0, stage, context_window, completion_reserve, budget,
               estimated_tokens, dropped_messages, created_at
          FROM run_context_snapshots;

        -- Items are re-parented onto the snapshot pass. A legacy item row whose snapshot is
        -- missing has no pass to belong to; passing it through would raise a foreign-key
        -- error that permanently blocks startup, so it is dropped and counted instead
        -- (same tolerance the US-1201 legacy import applies to unresolvable references).
        INSERT INTO run_context_items_v2 (run_id, seq, position, item_id, kind, tokens)
        SELECT i.run_id, 0, i.position, i.item_id, i.kind, i.tokens
          FROM run_context_items i
          JOIN run_context_snapshots s ON s.run_id = i.run_id;
      `);

      // Verified before the old tables are dropped: a short copy aborts the migration with
      // the legacy rows still intact instead of destroying an audit trail.
      const counts = (sql: string): number => {
        const [row] = db.prepare(sql).all() as [{ total: number }];
        return Number(row?.total ?? 0);
      };
      const snapshots = counts('SELECT COUNT(*) AS total FROM run_context_snapshots');
      const copiedSnapshots = counts('SELECT COUNT(*) AS total FROM run_context_snapshots_v2');
      if (copiedSnapshots !== snapshots) {
        throw new Error(`copied ${copiedSnapshots} of ${snapshots} context snapshot row(s)`);
      }
      const items = counts('SELECT COUNT(*) AS total FROM run_context_items');
      const expectedItems = counts(
        `SELECT COUNT(*) AS total FROM run_context_items i
          WHERE EXISTS (SELECT 1 FROM run_context_snapshots s WHERE s.run_id = i.run_id)`
      );
      const copiedItems = counts('SELECT COUNT(*) AS total FROM run_context_items_v2');
      if (copiedItems !== expectedItems) {
        throw new Error(`copied ${copiedItems} of ${expectedItems} context item row(s)`);
      }
      if (items > expectedItems) {
        db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
          'migration:4:orphaned-context-items',
          JSON.stringify({ at: Date.now(), dropped: items - expectedItems })
        );
      }

      db.exec(`
        DROP TABLE run_context_items;
        DROP TABLE run_context_snapshots;
        ALTER TABLE run_context_snapshots_v2 RENAME TO run_context_snapshots;
        ALTER TABLE run_context_items_v2 RENAME TO run_context_items;
      `);
    }
  },
  {
    id: 5,
    name: 'run-context-dropped-items',
    up: (db) => {
      // US-1302 records which optional sections the token budget forced out of a pass.
      // Additive column, so no rebuild: existing rows are retained items by definition.
      db.exec(`
        ALTER TABLE run_context_items ADD COLUMN dropped INTEGER NOT NULL DEFAULT 0;
      `);
    }
  },
  {
    id: 6,
    name: 'prompt-presets',
    up: (db) => {
      // US-601. `connection_id` is deliberately NOT a foreign key: connections live in
      // connections.json (their secrets stay in the safeStorage vault), so there is no row
      // for SQLite to reference. `Store.removeConnection` deletes the owning presets
      // explicitly, and every read is filtered by connection id.
      //
      // Only bounded, non-secret fields are stored. Prompt text is redacted before it
      // reaches this table, and no API key or vault handle is ever written here.
      db.exec(`
        CREATE TABLE prompt_presets (
          id                TEXT    PRIMARY KEY,
          connection_id     TEXT    NOT NULL,
          name              TEXT    NOT NULL,
          system_prompt     TEXT    NOT NULL DEFAULT '',
          temperature       REAL,
          top_p             REAL,
          max_tokens        INTEGER,
          frequency_penalty REAL,
          presence_penalty  REAL,
          created_at        INTEGER NOT NULL,
          updated_at        INTEGER NOT NULL
        );
        CREATE INDEX prompt_presets_connection ON prompt_presets (connection_id, created_at);

        -- Which preset a conversation runs under. Deleting the preset unfiles the
        -- conversation rather than destroying it, matching the tasks/projects rule.
        ALTER TABLE conversations
          ADD COLUMN preset_id TEXT REFERENCES prompt_presets (id) ON DELETE SET NULL;
      `);
    }
  },
  {
    id: 7,
    name: 'conversation-checkpoints',
    up: (db) => {
      // US-1303. A checkpoint summarizes a CLOSED range of a conversation; the raw messages
      // are never deleted or rewritten, so `start_seq`/`end_seq` always resolve back to the
      // original turns. `UNIQUE (conversation_id, start_seq, end_seq)` makes re-running a
      // summarization pass idempotent instead of stacking duplicate summaries.
      //
      // Provenance lives in its own table rather than a JSON blob so a source reference is
      // queryable and bounded. Only identifiers are stored — never message text.
      db.exec(`
        CREATE TABLE conversation_checkpoints (
          id              TEXT    PRIMARY KEY,
          conversation_id TEXT    NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
          start_seq       INTEGER NOT NULL,
          end_seq         INTEGER NOT NULL,
          message_count   INTEGER NOT NULL,
          summary         TEXT    NOT NULL,
          method          TEXT    NOT NULL,
          model           TEXT,
          version         INTEGER NOT NULL,
          created_at      INTEGER NOT NULL,
          UNIQUE (conversation_id, start_seq, end_seq)
        );
        CREATE INDEX conversation_checkpoints_range
          ON conversation_checkpoints (conversation_id, start_seq);

        CREATE TABLE conversation_checkpoint_sources (
          checkpoint_id TEXT    NOT NULL
            REFERENCES conversation_checkpoints (id) ON DELETE CASCADE,
          position      INTEGER NOT NULL,
          kind          TEXT    NOT NULL,
          ref           TEXT    NOT NULL,
          seq           INTEGER,
          PRIMARY KEY (checkpoint_id, position)
        );
      `);
    }
  },
  {
    id: 8,
    name: 'durable-context-items',
    up: (db) => {
      // US-1304. Supersession is modelled with two links rather than an in-place update:
      // the newer row carries `supersedes`, the older row carries `superseded_by` plus
      // `status = 'superseded'`. Nothing is deleted, so the history stays auditable while
      // selection (which only reads active rows with no `superseded_by`) stops injecting the
      // stale value. Both links are self-referential with ON DELETE SET NULL so a cascade
      // from the conversation cannot fail on ordering.
      db.exec(`
        CREATE TABLE durable_context_items (
          id              TEXT    PRIMARY KEY,
          conversation_id TEXT    NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
          agent_id        TEXT,
          scope           TEXT    NOT NULL,
          kind            TEXT    NOT NULL,
          content         TEXT    NOT NULL,
          importance      INTEGER NOT NULL,
          confidence      REAL    NOT NULL,
          supersedes      TEXT    REFERENCES durable_context_items (id) ON DELETE SET NULL,
          superseded_by   TEXT    REFERENCES durable_context_items (id) ON DELETE SET NULL,
          status          TEXT    NOT NULL,
          expires_at      INTEGER,
          created_at      INTEGER NOT NULL,
          updated_at      INTEGER NOT NULL
        );
        CREATE INDEX durable_context_scope
          ON durable_context_items (conversation_id, status, importance);

        CREATE TABLE durable_context_sources (
          item_id  TEXT    NOT NULL REFERENCES durable_context_items (id) ON DELETE CASCADE,
          position INTEGER NOT NULL,
          kind     TEXT    NOT NULL,
          ref      TEXT    NOT NULL,
          seq      INTEGER,
          PRIMARY KEY (item_id, position)
        );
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

/**
 * Opens (creating if needed) the application database and brings its schema up to date.
 * `migrations` is overridable so tests can pin a database at an older shipped schema.
 */
export function openDatabase(dir: string, migrations: Migration[] = MIGRATIONS): DatabaseSync {
  const root = resolve(dir);
  mkdirSync(root, { recursive: true });
  const db = new Database(join(root, 'app.db'));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db, migrations);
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

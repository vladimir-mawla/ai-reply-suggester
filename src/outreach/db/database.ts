/**
 * Storage.
 *
 * `node:sqlite` is used deliberately over `better-sqlite3`: this is a
 * single-operator tool that should install with `npm install` on any machine
 * and never fail on a native build step. The cost is that the module is still
 * flagged experimental in Node 22, so the npm scripts silence that one warning
 * rather than train the operator to ignore warnings in general.
 *
 * Everything here is synchronous. For a workload of a few hundred rows and one
 * user that is not a compromise — it removes an entire class of interleaving
 * bugs from the queue, which has to reason about "how many have I sent today"
 * without a race.
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { SCHEMA_STATEMENTS } from "./schema.js";

/** Value types `node:sqlite` accepts as a bound parameter. */
export type SqlValue = string | number | bigint | null | Uint8Array;

/** A row as SQLite hands it back, before mapping into a domain type. */
export type Row = Record<string, SqlValue>;

export interface OpenOptions {
  /** Path to the database file, or `:memory:` for tests. */
  path: string;
}

/**
 * Opens (creating if needed) the outreach database with the schema applied.
 *
 * Foreign keys are off by default in SQLite and have to be asked for per
 * connection — without this the `ON DELETE CASCADE` clauses in the schema are
 * decorative and deleting a lead would strand its emails.
 */
export function openDatabase({ path }: OpenOptions): DatabaseSync {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }

  const db = new DatabaseSync(path);

  db.exec("PRAGMA foreign_keys = ON");
  // WAL lets the dashboard read while a send loop writes. Meaningless for
  // :memory:, which SQLite silently ignores, so it is unconditional.
  if (path !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL");
  }

  applySchema(db);
  return db;
}

export function applySchema(db: DatabaseSync): void {
  for (const statement of SCHEMA_STATEMENTS) {
    db.exec(statement);
  }
}

/**
 * Runs `work` in a transaction, rolling back if it throws.
 *
 * The rollback is itself wrapped: if the transaction was already rolled back
 * by SQLite (a constraint violation can do that), a second ROLLBACK throws and
 * would mask the real error the caller needs to see.
 */
export function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Already rolled back. The original error is the interesting one.
    }
    throw error;
  }
}

/** ISO-8601 in UTC. One format everywhere, so string comparison equals time comparison. */
export function nowIso(): string {
  return new Date().toISOString();
}

/**
 * SQLite has no boolean type, and `node:sqlite` refuses to bind a JS boolean
 * rather than coercing it. These two functions are the only place that
 * mismatch is allowed to be visible.
 */
export function toSqlBool(value: boolean): number {
  return value ? 1 : 0;
}

export function fromSqlBool(value: SqlValue | undefined): boolean {
  return value === 1 || value === 1n || value === "1";
}

/**
 * Narrowing helpers for reading rows.
 *
 * They accept `undefined` as well as `SqlValue` because indexed access into a
 * row is only as safe as the column list in the query — a renamed alias would
 * otherwise be a compile error at every call site instead of a defined
 * fallback at one.
 */
export function text(value: SqlValue | undefined): string {
  return typeof value === "string" ? value : String(value ?? "");
}

export function optionalText(value: SqlValue | undefined): string | null {
  return value === null || value === undefined ? null : text(value);
}

export function integer(value: SqlValue | undefined): number {
  return typeof value === "bigint" ? Number(value) : Number(value ?? 0);
}

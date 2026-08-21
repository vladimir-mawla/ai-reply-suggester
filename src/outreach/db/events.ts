/**
 * The audit log.
 *
 * Append-only, never updated. When an operator asks "why did this lead get two
 * emails" or "who approved this", the answer has to come from a record that no
 * later state change can rewrite — the lead and email rows only ever show the
 * current state.
 */

import type { DatabaseSync } from "node:sqlite";

import type { Event } from "../domain/types.js";
import { integer, nowIso, optionalText, text, type Row, type SqlValue } from "./database.js";

export interface EventInput {
  leadId?: number | null;
  emailId?: number | null;
  kind: string;
  detail?: string | null;
}

export class EventRepository {
  constructor(private readonly db: DatabaseSync) {}

  add(input: EventInput): void {
    this.db
      .prepare(
        "INSERT INTO events (lead_id, email_id, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        input.leadId ?? null,
        input.emailId ?? null,
        input.kind,
        input.detail ?? null,
        nowIso(),
      );
  }

  listForLead(leadId: number, limit = 50): Event[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM events WHERE lead_id = ? ORDER BY created_at DESC, id DESC LIMIT ?",
      )
      .all(leadId, limit);
    return rows.map((row) => mapEvent(row as Row));
  }

  recent(options: { kind?: string; limit?: number } = {}): Event[] {
    const params: SqlValue[] = [];
    let clause = "";
    if (options.kind) {
      clause = "WHERE kind = ?";
      params.push(options.kind);
    }
    const rows = this.db
      .prepare(`SELECT * FROM events ${clause} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...params, options.limit ?? 50);
    return rows.map((row) => mapEvent(row as Row));
  }
}

function mapEvent(row: Row): Event {
  return {
    id: integer(row["id"]),
    leadId: row["lead_id"] === null ? null : integer(row["lead_id"]),
    emailId: row["email_id"] === null ? null : integer(row["email_id"]),
    kind: text(row["kind"]),
    detail: optionalText(row["detail"]),
    createdAt: text(row["created_at"]),
  };
}

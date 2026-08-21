/**
 * Research persistence.
 *
 * Every attempt is stored, including failed ones. A failed fetch is a fact the
 * operator needs — it is the difference between "this lead has no research
 * yet" and "this site blocks us, write from notes or drop it" — and silently
 * dropping failures would make the queue look stalled for no visible reason.
 */

import type { DatabaseSync } from "node:sqlite";

import type { Research, ResearchSource } from "../domain/types.js";
import {
  fromSqlBool,
  integer,
  nowIso,
  optionalText,
  text,
  toSqlBool,
  type Row,
} from "./database.js";

export interface ResearchInput {
  leadId: number;
  source: ResearchSource;
  raw: string;
  summary?: string | null;
  fetchedUrl?: string | null;
  ok: boolean;
}

export class ResearchRepository {
  constructor(private readonly db: DatabaseSync) {}

  add(input: ResearchInput): Research {
    const result = this.db
      .prepare(
        `INSERT INTO research (lead_id, source, raw, summary, fetched_url, ok, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.leadId,
        input.source,
        input.raw,
        input.summary ?? null,
        input.fetchedUrl ?? null,
        toSqlBool(input.ok),
        nowIso(),
      );

    const research = this.get(Number(result.lastInsertRowid));
    if (!research) throw new Error("Research insert did not produce a row.");
    return research;
  }

  get(id: number): Research | null {
    const row = this.db.prepare("SELECT * FROM research WHERE id = ?").get(id);
    return row ? mapResearch(row as Row) : null;
  }

  /** The newest *successful* record — what the generator should write from. */
  latestUsable(leadId: number): Research | null {
    const row = this.db
      .prepare(
        "SELECT * FROM research WHERE lead_id = ? AND ok = 1 ORDER BY created_at DESC, id DESC LIMIT 1",
      )
      .get(leadId);
    return row ? mapResearch(row as Row) : null;
  }

  /** The newest record of any kind — what the dashboard should show. */
  latest(leadId: number): Research | null {
    const row = this.db
      .prepare(
        "SELECT * FROM research WHERE lead_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      )
      .get(leadId);
    return row ? mapResearch(row as Row) : null;
  }

  /**
   * The newest successful record from each source.
   *
   * The generator wants everything known about a lead, not the single most
   * recent fetch: a website scrape and a Perplexity lookup answer different
   * questions, and "latest" alone would silently discard whichever ran first.
   */
  latestPerSource(leadId: number): Research[] {
    const rows = this.db
      .prepare(
        `SELECT r.* FROM research r
          WHERE r.ok = 1
            AND r.lead_id = ?
            AND r.id = (
              SELECT r2.id FROM research r2
               WHERE r2.lead_id = r.lead_id AND r2.source = r.source AND r2.ok = 1
               ORDER BY r2.created_at DESC, r2.id DESC LIMIT 1
            )
          ORDER BY r.source`,
      )
      .all(leadId);
    return rows.map((row) => mapResearch(row as Row));
  }

  listForLead(leadId: number): Research[] {
    const rows = this.db
      .prepare("SELECT * FROM research WHERE lead_id = ? ORDER BY created_at DESC, id DESC")
      .all(leadId);
    return rows.map((row) => mapResearch(row as Row));
  }
}

export function mapResearch(row: Row): Research {
  return {
    id: integer(row["id"]),
    leadId: integer(row["lead_id"]),
    source: text(row["source"]) as ResearchSource,
    raw: text(row["raw"]),
    summary: optionalText(row["summary"]),
    fetchedUrl: optionalText(row["fetched_url"]),
    ok: fromSqlBool(row["ok"] ?? 0),
    createdAt: text(row["created_at"]),
  };
}

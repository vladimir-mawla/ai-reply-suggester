/**
 * Lead persistence.
 *
 * Import is the risky operation here — the same CSV gets dropped in twice, or
 * a lead is added by hand that already exists — so `add` is explicit about
 * duplicates rather than throwing a raw constraint error, and `addMany`
 * reports what it skipped so the operator sees it in the import summary.
 */

import type { DatabaseSync } from "node:sqlite";

import { advanceStatus } from "../domain/status.js";
import type { Lead, LeadInput, LeadStatus } from "../domain/types.js";
import {
  integer,
  nowIso,
  optionalText,
  text,
  type Row,
  type SqlValue,
} from "./database.js";

export interface LeadFilter {
  status?: LeadStatus;
  niche?: string;
  /** Case-insensitive substring across company, contact, and email. */
  search?: string;
  /** ISO date (inclusive) — leads added on or after this day. */
  addedSince?: string;
  limit?: number;
  offset?: number;
}

export interface ImportSummary {
  inserted: number;
  /** Rows whose email already existed. Not an error; the existing lead is kept. */
  skipped: number;
  /** Rows rejected before they reached the database, with the reason. */
  invalid: Array<{ row: number; reason: string }>;
}

export class LeadRepository {
  constructor(private readonly db: DatabaseSync) {}

  /** Returns the new lead, or the existing one when the address is already known. */
  add(input: LeadInput): { lead: Lead; duplicate: boolean } {
    const email = normaliseEmail(input.email);
    const existing = this.byEmail(email);
    if (existing) return { lead: existing, duplicate: true };

    const now = nowIso();
    const result = this.db
      .prepare(
        `INSERT INTO leads (company, contact_name, email, website, niche, notes, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'new', ?, ?)`,
      )
      .run(
        input.company.trim(),
        blankToNull(input.contactName),
        email,
        normaliseWebsite(input.website),
        blankToNull(input.niche),
        blankToNull(input.notes),
        now,
        now,
      );

    const lead = this.get(Number(result.lastInsertRowid));
    if (!lead) throw new Error("Lead insert did not produce a row.");
    return { lead, duplicate: false };
  }

  addMany(inputs: LeadInput[]): ImportSummary {
    const summary: ImportSummary = { inserted: 0, skipped: 0, invalid: [] };

    inputs.forEach((input, index) => {
      const problem = validateLead(input);
      if (problem) {
        // Row numbers are 1-based and count the header, matching what the
        // operator sees in their spreadsheet.
        summary.invalid.push({ row: index + 2, reason: problem });
        return;
      }
      const { duplicate } = this.add(input);
      if (duplicate) summary.skipped += 1;
      else summary.inserted += 1;
    });

    return summary;
  }

  get(id: number): Lead | null {
    const row = this.db.prepare("SELECT * FROM leads WHERE id = ?").get(id);
    return row ? mapLead(row as Row) : null;
  }

  byEmail(email: string): Lead | null {
    const row = this.db
      .prepare("SELECT * FROM leads WHERE email = ? COLLATE NOCASE")
      .get(normaliseEmail(email));
    return row ? mapLead(row as Row) : null;
  }

  list(filter: LeadFilter = {}): Lead[] {
    const { clause, params } = buildFilter(filter);
    const limit = filter.limit ?? 500;
    const offset = filter.offset ?? 0;

    const rows = this.db
      .prepare(
        `SELECT * FROM leads ${clause} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset);

    return rows.map((row) => mapLead(row as Row));
  }

  count(filter: LeadFilter = {}): number {
    const { clause, params } = buildFilter(filter);
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM leads ${clause}`)
      .get(...params) as Row;
    return integer(row["n"]);
  }

  /** Applies the monotonic status rules; returns the status actually stored. */
  advance(id: number, next: LeadStatus): LeadStatus {
    const lead = this.get(id);
    if (!lead) throw new Error(`No lead ${id}.`);

    const resolved = advanceStatus(lead.status, next);
    if (resolved !== lead.status) this.writeStatus(id, resolved);
    return resolved;
  }

  /**
   * Sets status without the monotonic guard. Reserved for operator decisions
   * (`closed`, `discarded`, reopening to `new`), which are allowed to move a
   * lead backwards precisely because a human asked for it.
   */
  setStatus(id: number, status: LeadStatus): void {
    this.writeStatus(id, status);
  }

  update(id: number, patch: Partial<LeadInput>): Lead | null {
    const assignments: string[] = [];
    const params: SqlValue[] = [];

    const columns: Array<[keyof LeadInput, string, (v: unknown) => SqlValue]> = [
      ["company", "company", (v) => String(v).trim()],
      ["contactName", "contact_name", (v) => blankToNull(v as string | null)],
      ["email", "email", (v) => normaliseEmail(String(v))],
      ["website", "website", (v) => normaliseWebsite(v as string | null)],
      ["niche", "niche", (v) => blankToNull(v as string | null)],
      ["notes", "notes", (v) => blankToNull(v as string | null)],
    ];

    for (const [key, column, coerce] of columns) {
      if (patch[key] !== undefined) {
        assignments.push(`${column} = ?`);
        params.push(coerce(patch[key]));
      }
    }

    if (assignments.length === 0) return this.get(id);

    assignments.push("updated_at = ?");
    params.push(nowIso(), id);

    this.db
      .prepare(`UPDATE leads SET ${assignments.join(", ")} WHERE id = ?`)
      .run(...params);

    return this.get(id);
  }

  remove(id: number): boolean {
    const result = this.db.prepare("DELETE FROM leads WHERE id = ?").run(id);
    return Number(result.changes) > 0;
  }

  /** Distinct niches present in the data, for the dashboard filter. */
  niches(): string[] {
    const rows = this.db
      .prepare(
        "SELECT DISTINCT niche FROM leads WHERE niche IS NOT NULL AND niche <> '' ORDER BY niche",
      )
      .all();
    return rows.map((row) => text((row as Row)["niche"]));
  }

  private writeStatus(id: number, status: LeadStatus): void {
    this.db
      .prepare("UPDATE leads SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, nowIso(), id);
  }
}

function buildFilter(filter: LeadFilter): { clause: string; params: SqlValue[] } {
  const conditions: string[] = [];
  const params: SqlValue[] = [];

  if (filter.status) {
    conditions.push("status = ?");
    params.push(filter.status);
  }
  if (filter.niche) {
    conditions.push("niche = ?");
    params.push(filter.niche);
  }
  if (filter.addedSince) {
    conditions.push("created_at >= ?");
    params.push(filter.addedSince);
  }
  if (filter.search) {
    // The ESCAPE clause binds to each LIKE individually — one at the end of
    // the WHERE is a syntax error, not a shorthand.
    conditions.push(
      "(company LIKE ? ESCAPE '\\' COLLATE NOCASE" +
        " OR contact_name LIKE ? ESCAPE '\\' COLLATE NOCASE" +
        " OR email LIKE ? ESCAPE '\\' COLLATE NOCASE)",
    );
    // LIKE wildcards in operator input would otherwise silently widen the
    // search; escaping them keeps `%` a literal percent sign.
    const term = `%${escapeLike(filter.search)}%`;
    params.push(term, term, term);
  }

  const clause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  return { clause, params };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * The only validation that runs on import.
 *
 * It is deliberately shallow: a syntactic check that the address could be
 * deliverable and that we know who we are writing to. Anything stricter
 * rejects real addresses, and the operator is reviewing every draft anyway.
 */
export function validateLead(input: LeadInput): string | null {
  if (!input.company || !input.company.trim()) return "missing company";
  if (!input.email || !input.email.trim()) return "missing email";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email.trim())) {
    return `not an email address: ${input.email.trim()}`;
  }
  return null;
}

export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Bare domains are common in exports; a URL without a scheme cannot be fetched. */
export function normaliseWebsite(website: string | null | undefined): string | null {
  const value = blankToNull(website);
  if (value === null) return null;
  if (/^https?:\/\//i.test(value)) return value;
  return `https://${value.replace(/^\/+/, "")}`;
}

function blankToNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function mapLead(row: Row): Lead {
  return {
    id: integer(row["id"]),
    company: text(row["company"]),
    contactName: optionalText(row["contact_name"]),
    email: text(row["email"]),
    website: optionalText(row["website"]),
    niche: optionalText(row["niche"]),
    notes: optionalText(row["notes"]),
    status: text(row["status"]) as Lead["status"],
    createdAt: text(row["created_at"]),
    updatedAt: text(row["updated_at"]),
  };
}

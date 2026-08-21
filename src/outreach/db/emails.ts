/**
 * Email persistence and the queries the pipeline stages ask of it.
 *
 * Two invariants live here rather than in the callers:
 *
 *   - Engagement timestamps are write-once. Providers resend webhooks and
 *     deliver them out of order; "first open" is a fact, "most recent
 *     re-delivery of the first open" is noise.
 *   - Only a `draft` can be rewritten. Once an email is approved, queued, or
 *     sent, its text is the historical record of what a real person received.
 */

import type { DatabaseSync } from "node:sqlite";

import type {
  DraftParts,
  EmailDraft,
  EmailKind,
  EmailStatus,
  Lead,
} from "../domain/types.js";
import {
  fromSqlBool,
  integer,
  nowIso,
  optionalText,
  text,
  toSqlBool,
  type Row,
  type SqlValue,
} from "./database.js";
import { mapLead } from "./leads.js";

export interface EmailFilter {
  status?: EmailStatus;
  kind?: EmailKind;
  leadId?: number;
  niche?: string;
  limit?: number;
  offset?: number;
}

/** An email together with the lead it belongs to — what every screen and sender needs. */
export interface EmailWithLead {
  email: EmailDraft;
  lead: Lead;
}

/** A lead that has gone quiet long enough to be worth one more touch. */
export interface FollowUpCandidate {
  lead: Lead;
  previous: EmailDraft;
  nextKind: EmailKind;
}

export type EngagementKind = "opened" | "clicked" | "replied";

const ENGAGEMENT_COLUMNS: Record<EngagementKind, string> = {
  opened: "opened_at",
  clicked: "clicked_at",
  replied: "replied_at",
};

/** Statuses whose text is frozen. */
const IMMUTABLE: ReadonlySet<EmailStatus> = new Set<EmailStatus>([
  "queued",
  "sent",
]);

export class EmailRepository {
  constructor(private readonly db: DatabaseSync) {}

  /**
   * Stores a freshly generated email.
   *
   * Regenerating over an existing *draft* is normal — the operator did not
   * like the first attempt, or the research improved — so that overwrites in
   * place. Regenerating over anything further along is refused: the schema's
   * unique index would reject it anyway, and a clear error beats a constraint
   * violation surfacing three layers up.
   */
  create(
    leadId: number,
    kind: EmailKind,
    parts: DraftParts,
    body: string,
  ): EmailDraft {
    const existing = this.forLeadAndKind(leadId, kind);

    if (existing && existing.status !== "draft" && existing.status !== "discarded") {
      throw new Error(
        `Lead ${leadId} already has a ${kind} email with status "${existing.status}"; refusing to overwrite it.`,
      );
    }

    if (existing && existing.status === "draft") {
      this.db
        .prepare(
          `UPDATE emails
              SET subject = ?, opening = ?, pitch = ?, cta = ?, basis = ?, body = ?,
                  edited = 0, created_at = ?
            WHERE id = ?`,
        )
        .run(
          parts.subject,
          parts.opening,
          parts.pitch,
          parts.cta,
          parts.basis,
          body,
          nowIso(),
          existing.id,
        );
      return this.require(existing.id);
    }

    const result = this.db
      .prepare(
        `INSERT INTO emails (lead_id, kind, subject, opening, pitch, cta, basis, body, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?)`,
      )
      .run(
        leadId,
        kind,
        parts.subject,
        parts.opening,
        parts.pitch,
        parts.cta,
        parts.basis,
        body,
        nowIso(),
      );

    return this.require(Number(result.lastInsertRowid));
  }

  get(id: number): EmailDraft | null {
    const row = this.db.prepare("SELECT * FROM emails WHERE id = ?").get(id);
    return row ? mapEmail(row as Row) : null;
  }

  require(id: number): EmailDraft {
    const email = this.get(id);
    if (!email) throw new Error(`No email ${id}.`);
    return email;
  }

  forLeadAndKind(leadId: number, kind: EmailKind): EmailDraft | null {
    const row = this.db
      .prepare(
        "SELECT * FROM emails WHERE lead_id = ? AND kind = ? ORDER BY id DESC LIMIT 1",
      )
      .get(leadId, kind);
    return row ? mapEmail(row as Row) : null;
  }

  listForLead(leadId: number): EmailDraft[] {
    const rows = this.db
      .prepare("SELECT * FROM emails WHERE lead_id = ? ORDER BY id")
      .all(leadId);
    return rows.map((row) => mapEmail(row as Row));
  }

  list(filter: EmailFilter = {}): EmailWithLead[] {
    const conditions: string[] = [];
    const params: SqlValue[] = [];

    if (filter.status) {
      conditions.push("e.status = ?");
      params.push(filter.status);
    }
    if (filter.kind) {
      conditions.push("e.kind = ?");
      params.push(filter.kind);
    }
    if (filter.leadId !== undefined) {
      conditions.push("e.lead_id = ?");
      params.push(filter.leadId);
    }
    if (filter.niche) {
      conditions.push("l.niche = ?");
      params.push(filter.niche);
    }

    const clause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT e.*, l.id AS l_id, l.company, l.contact_name, l.email AS l_email,
                l.website, l.niche, l.notes, l.status AS l_status,
                l.created_at AS l_created_at, l.updated_at AS l_updated_at
           FROM emails e
           JOIN leads l ON l.id = e.lead_id
           ${clause}
          ORDER BY e.created_at ASC, e.id ASC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, filter.limit ?? 200, filter.offset ?? 0);

    return rows.map((row) => splitJoinedRow(row as Row));
  }

  countByStatus(status: EmailStatus): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM emails WHERE status = ?")
      .get(status) as Row;
    return integer(row["n"]);
  }

  /** Approving is the gate the sender checks; nothing else grants permission to send. */
  approve(id: number): EmailDraft {
    const email = this.require(id);
    if (email.status !== "draft") {
      throw new Error(`Email ${id} is "${email.status}", not a draft.`);
    }
    this.db
      .prepare("UPDATE emails SET status = 'approved', approved_at = ? WHERE id = ?")
      .run(nowIso(), id);
    return this.require(id);
  }

  /** Un-approves an email that has not gone out yet. The stop button. */
  unapprove(id: number): EmailDraft {
    const email = this.require(id);
    if (email.status !== "approved") {
      throw new Error(`Email ${id} is "${email.status}", not approved.`);
    }
    this.db
      .prepare("UPDATE emails SET status = 'draft', approved_at = NULL WHERE id = ?")
      .run(id);
    return this.require(id);
  }

  discard(id: number): EmailDraft {
    const email = this.require(id);
    if (IMMUTABLE.has(email.status)) {
      throw new Error(`Email ${id} is already "${email.status}" and cannot be discarded.`);
    }
    this.db
      .prepare("UPDATE emails SET status = 'discarded' WHERE id = ?")
      .run(id);
    return this.require(id);
  }

  /**
   * Applies an operator edit.
   *
   * Editing an approved email drops it back to `draft`: the approval attached
   * to text that no longer exists, and re-approving is one click. Silently
   * keeping the approval would mean a human signed off on something nobody
   * read.
   */
  edit(id: number, patch: { subject?: string; body?: string }): EmailDraft {
    const email = this.require(id);
    if (IMMUTABLE.has(email.status)) {
      throw new Error(`Email ${id} is "${email.status}" and can no longer be edited.`);
    }

    const subject = patch.subject?.trim() ?? email.subject;
    const body = patch.body ?? email.body;
    if (!subject) throw new Error("Subject cannot be empty.");
    if (!body.trim()) throw new Error("Body cannot be empty.");

    const changed = subject !== email.subject || body !== email.body;

    this.db
      .prepare(
        `UPDATE emails
            SET subject = ?, body = ?, edited = ?, status = 'draft', approved_at = NULL
          WHERE id = ?`,
      )
      .run(subject, body, toSqlBool(email.edited || changed), id);

    return this.require(id);
  }

  markQueued(id: number): void {
    this.db.prepare("UPDATE emails SET status = 'queued' WHERE id = ?").run(id);
  }

  markSent(id: number, providerMessageId: string | null): EmailDraft {
    this.db
      .prepare(
        `UPDATE emails
            SET status = 'sent', sent_at = ?, provider_message_id = ?, failure_reason = NULL
          WHERE id = ?`,
      )
      .run(nowIso(), providerMessageId, id);
    return this.require(id);
  }

  /**
   * Records a send failure and returns the email to `approved`.
   *
   * Back to approved, not to draft: the human sign-off is still valid — the
   * network was not — so a retry does not need a second review.
   */
  markFailed(id: number, reason: string): EmailDraft {
    this.db
      .prepare("UPDATE emails SET status = 'approved', failure_reason = ? WHERE id = ?")
      .run(reason.slice(0, 500), id);
    return this.require(id);
  }

  /**
   * Records a permanent rejection.
   *
   * `failed` is terminal in a way `approved`-with-a-reason is not: a mailbox
   * that does not exist will not start existing on the next run, so the email
   * leaves the send queue entirely rather than being retried every day until
   * someone notices.
   */
  markPermanentlyFailed(id: number, reason: string): EmailDraft {
    this.db
      .prepare("UPDATE emails SET status = 'failed', failure_reason = ? WHERE id = ?")
      .run(reason.slice(0, 500), id);
    return this.require(id);
  }

  /** Write-once engagement stamp. Returns true only when this was the first one. */
  recordEngagement(id: number, kind: EngagementKind, at: string = nowIso()): boolean {
    const column = ENGAGEMENT_COLUMNS[kind];
    const result = this.db
      .prepare(`UPDATE emails SET ${column} = ? WHERE id = ? AND ${column} IS NULL`)
      .run(at, id);
    return Number(result.changes) > 0;
  }

  byProviderMessageId(providerMessageId: string): EmailDraft | null {
    const row = this.db
      .prepare("SELECT * FROM emails WHERE provider_message_id = ?")
      .get(providerMessageId);
    return row ? mapEmail(row as Row) : null;
  }

  /** How many went out since `sinceIso`. The daily limit is enforced against this. */
  countSentSince(sinceIso: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM emails WHERE sent_at IS NOT NULL AND sent_at >= ?",
      )
      .get(sinceIso) as Row;
    return integer(row["n"]);
  }

  countEngagedSince(kind: EngagementKind, sinceIso: string): number {
    const column = ENGAGEMENT_COLUMNS[kind];
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM emails WHERE ${column} IS NOT NULL AND ${column} >= ?`,
      )
      .get(sinceIso) as Row;
    return integer(row["n"]);
  }

  countEngaged(kind: EngagementKind): number {
    const column = ENGAGEMENT_COLUMNS[kind];
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM emails WHERE ${column} IS NOT NULL`)
      .get() as Row;
    return integer(row["n"]);
  }

  /**
   * Approved emails in the order they were approved, oldest first.
   *
   * Oldest-first matters: an operator who approves 40 and has a limit of 20
   * expects yesterday's batch to go before today's, not a random half of both.
   */
  readyToSend(limit: number): EmailWithLead[] {
    const rows = this.db
      .prepare(
        `SELECT e.*, l.id AS l_id, l.company, l.contact_name, l.email AS l_email,
                l.website, l.niche, l.notes, l.status AS l_status,
                l.created_at AS l_created_at, l.updated_at AS l_updated_at
           FROM emails e
           JOIN leads l ON l.id = e.lead_id
          WHERE e.status = 'approved'
            AND l.status NOT IN ('closed', 'discarded')
          ORDER BY e.approved_at ASC, e.id ASC
          LIMIT ?`,
      )
      .all(Math.max(0, limit));

    return rows.map((row) => splitJoinedRow(row as Row));
  }

  /**
   * Leads whose last email has gone unanswered past the cutoff.
   *
   * The `NOT EXISTS` clause is what caps the sequence: a lead only appears
   * while the next email in the chain does not exist yet, so a queued or even
   * discarded follow-up removes it from the list. Discarded counts on purpose —
   * discarding a follow-up is the operator saying "not this one", and it should
   * not reappear the next time the scan runs.
   */
  followUpCandidates(options: {
    sentBefore: string;
    requireOpen: boolean;
    maxFollowUps: number;
  }): FollowUpCandidate[] {
    if (options.maxFollowUps <= 0) return [];

    const kinds: EmailKind[] = ["initial"];
    if (options.maxFollowUps >= 2) kinds.push("followup_1");

    const candidates: FollowUpCandidate[] = [];

    for (const kind of kinds) {
      const nextKind: EmailKind = kind === "initial" ? "followup_1" : "followup_2";

      const rows = this.db
        .prepare(
          `SELECT e.*, l.id AS l_id, l.company, l.contact_name, l.email AS l_email,
                  l.website, l.niche, l.notes, l.status AS l_status,
                  l.created_at AS l_created_at, l.updated_at AS l_updated_at
             FROM emails e
             JOIN leads l ON l.id = e.lead_id
            WHERE e.kind = ?
              AND e.status = 'sent'
              AND e.sent_at IS NOT NULL
              AND e.sent_at <= ?
              AND e.replied_at IS NULL
              AND (? = 0 OR e.opened_at IS NOT NULL)
              AND l.status NOT IN ('replied', 'closed', 'discarded')
              AND NOT EXISTS (
                SELECT 1 FROM emails n WHERE n.lead_id = e.lead_id AND n.kind = ?
              )
              AND NOT EXISTS (
                SELECT 1 FROM emails r WHERE r.lead_id = e.lead_id AND r.replied_at IS NOT NULL
              )
            ORDER BY e.sent_at ASC`,
        )
        .all(
          kind,
          options.sentBefore,
          toSqlBool(options.requireOpen),
          nextKind,
        );

      for (const row of rows) {
        const { email, lead } = splitJoinedRow(row as Row);
        candidates.push({ lead, previous: email, nextKind });
      }
    }

    return candidates;
  }

  /**
   * Leads that have had their full follow-up run and stayed silent.
   *
   * These are what `closed` means: the sequence is exhausted, not abandoned.
   */
  exhaustedLeads(options: { maxFollowUps: number; sentBefore: string }): Lead[] {
    const finalKind: EmailKind =
      options.maxFollowUps >= 2
        ? "followup_2"
        : options.maxFollowUps === 1
          ? "followup_1"
          : "initial";

    const rows = this.db
      .prepare(
        `SELECT l.*
           FROM leads l
           JOIN emails e ON e.lead_id = l.id AND e.kind = ?
          WHERE e.status = 'sent'
            AND e.sent_at <= ?
            AND e.replied_at IS NULL
            AND l.status NOT IN ('replied', 'closed', 'discarded')`,
      )
      .all(finalKind, options.sentBefore);

    return rows.map((row) => mapLead(row as Row));
  }
}

export function mapEmail(row: Row): EmailDraft {
  return {
    id: integer(row["id"]),
    leadId: integer(row["lead_id"]),
    kind: text(row["kind"]) as EmailKind,
    subject: text(row["subject"]),
    opening: text(row["opening"]),
    pitch: text(row["pitch"]),
    cta: text(row["cta"]),
    basis: text(row["basis"]),
    body: text(row["body"]),
    status: text(row["status"]) as EmailStatus,
    edited: fromSqlBool(row["edited"] ?? 0),
    providerMessageId: optionalText(row["provider_message_id"]),
    failureReason: optionalText(row["failure_reason"]),
    createdAt: text(row["created_at"]),
    approvedAt: optionalText(row["approved_at"]),
    sentAt: optionalText(row["sent_at"]),
    openedAt: optionalText(row["opened_at"]),
    clickedAt: optionalText(row["clicked_at"]),
    repliedAt: optionalText(row["replied_at"]),
  };
}

/**
 * Splits one joined row back into its two entities.
 *
 * The join aliases lead columns with an `l_` prefix where they would collide
 * (`id`, `email`, `status`, the timestamps) and leaves the rest alone, so this
 * rebuilds a lead-shaped row before handing it to the normal mapper.
 */
function splitJoinedRow(row: Row): EmailWithLead {
  const leadRow: Row = {
    id: row["l_id"] ?? null,
    company: row["company"] ?? null,
    contact_name: row["contact_name"] ?? null,
    email: row["l_email"] ?? null,
    website: row["website"] ?? null,
    niche: row["niche"] ?? null,
    notes: row["notes"] ?? null,
    status: row["l_status"] ?? null,
    created_at: row["l_created_at"] ?? null,
    updated_at: row["l_updated_at"] ?? null,
  };

  return { email: mapEmail(row), lead: mapLead(leadRow) };
}

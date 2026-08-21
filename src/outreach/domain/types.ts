/**
 * Core domain types for the outreach pipeline.
 *
 * These describe the *product* — what a lead is, what stage it has reached,
 * what an email draft contains — and are deliberately independent of the model
 * provider, the sending provider, and the storage engine. Adapters convert to
 * and from these at their own boundaries.
 */

/**
 * Where a lead sits in the pipeline.
 *
 * The order below is the order of progress, and `statusRank` in `status.ts`
 * depends on it. `discarded` is terminal-by-choice, `closed` is terminal-by-
 * exhaustion (two follow-ups sent, nothing came back).
 */
export type LeadStatus =
  | "new"
  | "researched"
  | "drafted"
  | "approved"
  | "sent"
  | "opened"
  | "replied"
  | "closed"
  | "discarded";

/** A prospect. Email addresses come from the operator — this system never scrapes them. */
export interface Lead {
  id: number;
  company: string;
  contactName: string | null;
  email: string;
  website: string | null;
  niche: string | null;
  /** Anything the operator knows that the website will not say. Fed to the model verbatim. */
  notes: string | null;
  status: LeadStatus;
  createdAt: string;
  updatedAt: string;
}

/** Fields the operator supplies when adding a lead by form or CSV. */
export interface LeadInput {
  company: string;
  contactName?: string | null;
  email: string;
  website?: string | null;
  niche?: string | null;
  notes?: string | null;
}

/** Where a research record came from, for auditability. */
export type ResearchSource = "website" | "perplexity" | "manual";

/**
 * What we learned about a lead before writing to them.
 *
 * `raw` is kept verbatim and shown in the dashboard: the operator has to be
 * able to see what the model was working from, because a personalised opening
 * built on a hallucinated fact is worse than no personalisation at all.
 */
export interface Research {
  id: number;
  leadId: number;
  source: ResearchSource;
  /** Full extracted text, capped at ingest time. */
  raw: string;
  /** Model-free summary the generator actually consumes, when one was produced. */
  summary: string | null;
  /** Null when the fetch failed; `raw` then holds the error detail. */
  fetchedUrl: string | null;
  ok: boolean;
  createdAt: string;
}

/** First touch or one of at most two follow-ups. */
export type EmailKind = "initial" | "followup_1" | "followup_2";

/**
 * Lifecycle of a single email.
 *
 * `draft` and `approved` are the human-in-the-loop gate: nothing leaves the
 * system without passing through `approved`, and `queue.ts` enforces that as a
 * hard precondition rather than a convention.
 */
export type EmailStatus =
  | "draft"
  | "approved"
  | "discarded"
  | "queued"
  | "sent"
  | "failed";

/**
 * One generated email.
 *
 * The body is stored assembled *and* in its three parts. The parts are what
 * the model is asked to produce and what quality checks run against; the
 * assembled body is what gets sent and what the operator edits. Once an
 * operator edits the body the parts stop being authoritative — `edited` records
 * that, so nobody re-derives a body from stale parts.
 */
export interface EmailDraft {
  id: number;
  leadId: number;
  kind: EmailKind;
  subject: string;
  /** The personalised first line. The part that decides whether the rest is read. */
  opening: string;
  /** The offer, adapted from the template. */
  pitch: string;
  /** A single question. Never a hard sell. */
  cta: string;
  /**
   * The researched fact the opening rests on, in the model's own words.
   *
   * Never sent. It exists so the reviewer can check the claim against the
   * stored research in one glance — the single most valuable thing to verify
   * before an email goes to a stranger.
   */
  basis: string;
  body: string;
  status: EmailStatus;
  /** True once a human changed the subject or body by hand. */
  edited: boolean;
  /** Provider-side identifier, once the sender accepted it. */
  providerMessageId: string | null;
  failureReason: string | null;
  createdAt: string;
  approvedAt: string | null;
  sentAt: string | null;
  openedAt: string | null;
  clickedAt: string | null;
  repliedAt: string | null;
}

/** The model-authored parts, before assembly. */
export interface DraftParts {
  subject: string;
  opening: string;
  pitch: string;
  cta: string;
  /** Not part of the email; kept for the reviewer. */
  basis: string;
}

/** Who the emails are from, and what they can credibly claim. */
export interface SenderProfile {
  name: string;
  /** One line: what you do. Appears in the sign-off and shapes the pitch. */
  headline: string;
  email: string;
  /** Optional link the CTA can point at. */
  link: string | null;
  /**
   * Concrete, checkable achievements. The generator is instructed to use these
   * and nothing else as evidence, which is the main defence against a model
   * inventing credentials on your behalf.
   */
  proofPoints: string[];
  /**
   * Your CV, pasted or loaded from a file. The model picks the parts relevant
   * to each niche instead of you maintaining one profile per vertical.
   */
  cvText: string | null;
}

/** Operator-tunable settings, editable from the dashboard without a deploy. */
export interface Settings {
  senderProfile: SenderProfile;
  /** The core pitch, constant across every email, personalised around. */
  offerTemplate: string;
  /** Who you are targeting right now. Steers research and tone. */
  targetNiche: string;
  /** Hard ceiling on sends per calendar day, regardless of how many are approved. */
  dailySendLimit: number;
  /** Minimum gap between two sends, in seconds. Deliverability, not politeness. */
  sendSpacingSeconds: number;
  /** Days after send before a follow-up becomes eligible. */
  followUpDelayDays: number;
  /** When true, only leads that opened get a follow-up. */
  followUpRequiresOpen: boolean;
  /** Maximum follow-ups per lead. Capped at 2 by the type system below. */
  maxFollowUps: 0 | 1 | 2;
}

/** An append-only record of everything that happened to a lead. */
export interface Event {
  id: number;
  leadId: number | null;
  emailId: number | null;
  kind: string;
  detail: string | null;
  createdAt: string;
}

/** Dashboard header numbers. */
export interface Stats {
  totalLeads: number;
  sentThisWeek: number;
  sentTotal: number;
  opened: number;
  replied: number;
  openRate: number;
  replyRate: number;
  awaitingReview: number;
  approvedNotSent: number;
  sentToday: number;
  remainingToday: number;
}

/** Token accounting for one generation, summed across retries. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

/** Operational facts about how a draft was produced, kept for cost reporting. */
export interface GenerationMetadata {
  model: string;
  attempts: number;
  latencyMs: number;
  usage: TokenUsage;
  /** Checks that failed on earlier attempts and were fed back into the retry. */
  correctedViolations: string[];
}

/**
 * Core domain types.
 *
 * These describe the *product* contract — what a support agent sends in and
 * what the UI renders back — and are deliberately independent of the model
 * provider. The provider-shaped types live in `model.ts`.
 */

/** An inbound customer message, plus whatever thread context we already have. */
export interface CustomerMessage {
  /** Display name used to address the customer in the draft. */
  customerName: string;
  subject: string;
  body: string;
  /** Earlier agent replies in this thread, oldest first. */
  previousReplies?: string[];
  /** Lifetime order value in cents, when the CRM knows it. Used for routing, not for pricing. */
  customerValueCents?: number;
}

/** Register the draft is written in. */
export type Tone = "formal" | "friendly" | "empathetic";

/**
 * How much the model trusts its own draft. This gates the UI: `low` drafts are
 * shown collapsed with a warning rather than pre-filled into the reply box.
 */
export type Confidence = "high" | "medium" | "low";

/**
 * Why a thread needs a human. `model_judgment` is the only value the model can
 * produce on its own; the rest are asserted by deterministic code (see
 * `escalation.ts`) and cannot be argued away by the model.
 */
export type EscalationReason =
  | "model_judgment"
  | "legal_threat"
  | "account_security"
  | "high_value_dispute"
  | "low_confidence"
  | "generation_failed";

/** The part of the result the model is responsible for producing. */
export interface ReplyDraft {
  draft: string;
  tone: Tone;
  confidence: Confidence;
  /** The model's own escalation call. Policy may override it upward, never downward. */
  escalate: boolean;
  /** One sentence explaining the approach, shown to the agent for auditability. */
  reasoning: string;
}

/** Token accounting for one suggestion, summed across retries. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
}

/** Operational facts about how the suggestion was produced. */
export interface SuggestionMetadata {
  model: string;
  /** Number of model calls made, including the successful one. */
  attempts: number;
  latencyMs: number;
  usage: TokenUsage;
  /**
   * True when every attempt failed and the caller is holding a safe
   * placeholder rather than a real draft.
   */
  degraded: boolean;
}

/** What `ReplySuggester.suggest()` hands back. */
export interface ReplySuggestion extends ReplyDraft {
  /** Post-policy decision. Always `true` if any deterministic rule fired. */
  escalate: boolean;
  /** Every reason that contributed to `escalate`, deduplicated. */
  escalationReasons: EscalationReason[];
  meta: SuggestionMetadata;
}

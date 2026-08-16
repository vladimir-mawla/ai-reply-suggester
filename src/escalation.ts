/**
 * Escalation policy.
 *
 * The model is asked to make an escalation call, and it is good at the fuzzy
 * cases — a customer who is quietly furious, a request that is technically in
 * policy but obviously wrong to auto-answer. What it must not do is *lower*
 * the bar on the cases the business has already decided about.
 *
 * So escalation is computed twice. Deterministic rules run over the raw
 * message text here, and the final decision is the union of those rules and
 * the model's own call. The model can escalate a thread the rules missed; it
 * cannot de-escalate one the rules caught.
 */

import type {
  Confidence,
  CustomerMessage,
  EscalationReason,
  ReplyDraft,
} from "./types.js";
import { DEFAULT_CONFIG } from "./config.js";

/** Lawyers, regulators, and formal complaints. */
const LEGAL_THREAT =
  /\b(lawyer|attorney|solicitor|legal action|legal counsel|lawsuit|sue you|suing|litigation|small claims|court|subpoena|class action|attorney general|consumer protection)\b/i;

/** Anything touching account access or unauthorised activity. */
const ACCOUNT_SECURITY =
  /\b(hacked|compromised|unauthorized|unauthorised|someone (?:else )?(?:has |got )?(?:access|logged)|identity theft|phishing|two[- ]factor|2fa|reset my password|can'?t log ?in|locked out|stolen card)\b/i;

/**
 * Signals that money is in *dispute*, as opposed to merely discussed. Split
 * across several patterns because customers phrase this two ways: with the
 * vocabulary of billing, or with plain "I want my money back".
 */
const DISPUTE_CONTEXT: readonly RegExp[] = [
  /\b(refund|chargeback|charge[sd]?|dispute|billed|billing|overcharg\w*|reimburse|invoice|payment)\b/i,
  /\b(?:money|funds|it|them|that)\s+back\b/i,
  /\b(?:want|get|give|send)\s+(?:me\s+)?(?:my\s+)?\$?[\d,]+(?:\.\d{1,2})?\s+back\b/i,
];

/** `$1,234.56`, `1234 dollars`, `USD 99`. Captures the numeric part only. */
const MONEY =
  /(?:\$|\bUSD\s*)\s?([\d,]+(?:\.\d{1,2})?)|\b([\d,]+(?:\.\d{1,2})?)\s*(?:dollars|usd)\b/gi;

export interface EscalationPolicyOptions {
  /** Dispute amount at or above which a human must review. */
  disputeEscalationCents?: number;
}

/**
 * Runs the deterministic rules over a message and returns every reason that
 * fired. Pure and synchronous — it is the part of the decision that must be
 * reproducible and testable without a model in the loop.
 */
export function detectEscalationTriggers(
  message: CustomerMessage,
  options: EscalationPolicyOptions = {},
): EscalationReason[] {
  const threshold =
    options.disputeEscalationCents ?? DEFAULT_CONFIG.disputeEscalationCents;

  // Only the customer's own words are scanned. Previous agent replies are
  // excluded on purpose: an agent who wrote "let me check with our legal team"
  // should not permanently pin the thread to escalated.
  const text = `${message.subject}\n${message.body}`;
  const reasons: EscalationReason[] = [];

  if (LEGAL_THREAT.test(text)) {
    reasons.push("legal_threat");
  }
  if (ACCOUNT_SECURITY.test(text)) {
    reasons.push("account_security");
  }
  if (hasDisputeContext(text) && largestAmountCents(text) >= threshold) {
    reasons.push("high_value_dispute");
  }

  return reasons;
}

function hasDisputeContext(text: string): boolean {
  return DISPUTE_CONTEXT.some((pattern) => pattern.test(text));
}

/**
 * Combines the deterministic reasons with the model's own judgment.
 *
 * `low` confidence is treated as an escalation reason in its own right: a
 * draft the model does not trust is not a draft we should be one click away
 * from sending.
 */
export function applyEscalationPolicy(
  draft: ReplyDraft,
  deterministicReasons: readonly EscalationReason[],
): { escalate: boolean; escalationReasons: EscalationReason[] } {
  const reasons = new Set<EscalationReason>(deterministicReasons);

  if (draft.escalate) {
    reasons.add("model_judgment");
  }
  if (isLowConfidence(draft.confidence)) {
    reasons.add("low_confidence");
  }

  return { escalate: reasons.size > 0, escalationReasons: [...reasons] };
}

function isLowConfidence(confidence: Confidence): boolean {
  return confidence === "low";
}

/**
 * Largest monetary amount mentioned anywhere in the text, in cents.
 *
 * Taking the largest rather than the first is deliberate: "I was charged $9.99
 * but the total came to $250" should be treated as a $250 dispute. Returns 0
 * when no amount is present.
 */
function largestAmountCents(text: string): number {
  let largest = 0;

  for (const match of text.matchAll(MONEY)) {
    const raw = match[1] ?? match[2];
    if (raw === undefined) continue;

    const amount = Number(raw.replace(/,/g, ""));
    if (!Number.isFinite(amount)) continue;

    largest = Math.max(largest, Math.round(amount * 100));
  }

  return largest;
}

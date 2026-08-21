/**
 * Deterministic quality gates.
 *
 * The generator is asked politely for a specific opening; these checks are
 * what make it true. They run before a draft is ever stored, and a failure is
 * retried with the violations quoted back into the prompt — so the model gets
 * a corrected brief rather than another roll of the dice.
 *
 * The design principle is the same one the reply suggester uses for
 * escalation: anything a rule can decide should not be left to the model's
 * judgement. A model asked "was that opening generic?" will say no.
 *
 * These are gates, not taste. They reject text that is *checkably* wrong —
 * a template placeholder that survived, a fact that appears nowhere in the
 * research, a call to action that is a demand. Whether the email is any good
 * is the operator's call at the review step.
 */

import type { DraftParts } from "../domain/types.js";
import type { OutreachDraft } from "./schema.js";

export interface QualityContext {
  /** Everything the opening is allowed to be grounded in. */
  researchCorpus: string;
  company: string;
  contactName: string | null;
  senderName: string;
}

/**
 * Openings that announce the email is a template.
 *
 * Every one of these is a phrase a recipient has read a hundred times this
 * month. Their presence is not a style opinion — it is evidence the model
 * fell back on a form letter instead of using the research.
 */
export const BANNED_OPENERS: readonly string[] = [
  "i hope this email finds you well",
  "i hope this finds you well",
  "hope you're doing well",
  "hope you are doing well",
  "hope this email finds you",
  "i trust this email finds you",
  "i came across your website",
  "i came across your company",
  "i stumbled upon",
  "i was browsing",
  "i've been following your",
  "i have been following your",
  "allow me to introduce",
  "let me introduce myself",
  "my name is",
  "i wanted to reach out",
  "i'm reaching out to",
  "i am reaching out to",
  "just reaching out",
  "quick question",
  "to whom it may concern",
  "dear sir or madam",
];

/** Words that route an email to the spam folder regardless of what it says. */
export const SPAM_TRIGGERS: readonly string[] = [
  "act now",
  "limited time",
  "100% free",
  "risk free",
  "no obligation",
  "money back guarantee",
  "click here",
  "buy now",
  "special promotion",
  "cash bonus",
  "guaranteed results",
];

/** Asks that turn a first email into a demand. */
export const HARD_SELL_CTAS: readonly string[] = [
  "book a call",
  "schedule a call",
  "schedule a demo",
  "book a demo",
  "hop on a call",
  "jump on a call",
  "15 minutes on your calendar",
  "30 minutes on your calendar",
  "find a time",
  "grab a slot",
  "sign up",
];

/** Anything shaped like an unfilled merge field. */
const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /\[[^\]\n]{2,40}\]/,
  /\{\{[^}\n]{1,40}\}\}/,
  /<[a-z_]{2,20}>/i,
  /\bTODO\b/,
  /\bXYZ\b/,
  /\byour name\b/i,
  /\bcompany name\b/i,
  /\binsert [a-z ]{2,20}\b/i,
];

export const LIMITS = {
  subjectChars: 65,
  openingWords: 45,
  pitchWords: 90,
  ctaWords: 30,
  totalWords: 200,
  /** Fraction of the basis's content words that must appear in the research. */
  basisGroundingRatio: 0.5,
  /** Below this many content words, a basis is too vague to verify. */
  basisMinContentWords: 3,
} as const;

/**
 * Every failed check, phrased as an instruction the model can act on.
 *
 * An empty array means the draft may be stored for review. It does not mean
 * the draft is good.
 */
export function checkDraft(draft: OutreachDraft, context: QualityContext): string[] {
  const violations: string[] = [];
  const subject = draft.subject.trim();
  const opening = draft.opening.trim();
  const pitch = draft.pitch.trim();
  const cta = draft.cta.trim();

  if (!subject) violations.push("The subject line is empty.");
  if (!opening) violations.push("The opening line is empty.");
  if (!pitch) violations.push("The pitch is empty.");
  if (!cta) violations.push("The call to action is empty.");
  if (violations.length > 0) return violations;

  if (subject.length > LIMITS.subjectChars) {
    violations.push(
      `The subject is ${subject.length} characters; keep it under ${LIMITS.subjectChars} so it is not truncated in the inbox.`,
    );
  }
  if (subject === subject.toUpperCase() && /[A-Z]{4,}/.test(subject)) {
    violations.push("The subject is in capitals. Write it in sentence case.");
  }
  if (subject.includes("!")) {
    violations.push("Remove the exclamation mark from the subject.");
  }
  if (/^(re|fwd):/i.test(subject)) {
    violations.push(
      'The subject fakes a reply with "Re:" or "Fwd:". Never do that on a first email.',
    );
  }

  const openingLower = opening.toLowerCase();
  for (const phrase of BANNED_OPENERS) {
    if (openingLower.includes(phrase)) {
      violations.push(
        `The opening contains "${phrase}", which is exactly what a mass-mailed email says. Open with the specific detail instead.`,
      );
    }
  }

  if (countWords(opening) > LIMITS.openingWords) {
    violations.push(
      `The opening is ${countWords(opening)} words; keep it under ${LIMITS.openingWords}.`,
    );
  }
  if (countWords(pitch) > LIMITS.pitchWords) {
    violations.push(`The pitch is ${countWords(pitch)} words; keep it under ${LIMITS.pitchWords}.`);
  }
  if (countWords(cta) > LIMITS.ctaWords) {
    violations.push(`The call to action is ${countWords(cta)} words; keep it under ${LIMITS.ctaWords}.`);
  }

  const total = countWords(`${opening} ${pitch} ${cta}`);
  if (total > LIMITS.totalWords) {
    violations.push(
      `The email is ${total} words. Cut it under ${LIMITS.totalWords} — a cold email that needs scrolling does not get read.`,
    );
  }

  if (!cta.endsWith("?")) {
    violations.push("The call to action must be a single question ending in a question mark.");
  }
  const ctaLower = cta.toLowerCase();
  for (const phrase of HARD_SELL_CTAS) {
    if (ctaLower.includes(phrase)) {
      violations.push(
        `The call to action asks to "${phrase}". Ask a question they can answer in one line instead.`,
      );
    }
  }

  const wholeEmail = `${subject}\n${opening}\n${pitch}\n${cta}`;
  const wholeLower = wholeEmail.toLowerCase();

  for (const trigger of SPAM_TRIGGERS) {
    if (wholeLower.includes(trigger)) {
      violations.push(`Remove "${trigger}" — it is a spam-filter trigger phrase.`);
    }
  }

  for (const pattern of PLACEHOLDER_PATTERNS) {
    const match = pattern.exec(wholeEmail);
    if (match) {
      violations.push(
        `"${match[0]}" looks like an unfilled placeholder. Write the real text or leave it out.`,
      );
    }
  }

  // The model writing the sender's own name into the body means it is drafting
  // a sign-off. Assembly owns the sign-off, and two of them is a tell.
  if (context.senderName && opening.includes(context.senderName)) {
    violations.push(
      `The opening introduces the sender by name. Assembly adds the sign-off; the opening is about them, not about us.`,
    );
  }

  violations.push(...checkGrounding(draft, context));

  return violations;
}

/**
 * Checks that the opening's stated basis actually appears in the research.
 *
 * This is the one check that guards against the failure that matters most:
 * an opening built on a plausible invention. A recipient who reads a confident
 * sentence about a hotel they do not own is gone, and no amount of review
 * catches it if the reviewer is skimming twenty drafts.
 *
 * Matching is by word prefix rather than exact token, so a paraphrase
 * ("expanding" against "expansion") still counts. That is deliberately
 * permissive: this is a hallucination detector, not a plagiarism detector, and
 * a false rejection costs a retry while a false pass costs a prospect.
 */
export function checkGrounding(draft: OutreachDraft, context: QualityContext): string[] {
  const basis = draft.basis.trim();
  if (!basis) {
    return ["State, in `basis`, the specific researched fact the opening rests on."];
  }

  const corpus = new Set(
    contentWords(
      `${context.researchCorpus} ${context.company} ${context.contactName ?? ""}`,
    ).map(stem),
  );
  if (corpus.size === 0) return [];

  const basisWords = contentWords(basis);
  if (basisWords.length < LIMITS.basisMinContentWords) {
    return [
      "The stated basis is too vague to check. Name the actual detail you used, in the words the source used.",
    ];
  }

  const grounded = basisWords.filter((word) => corpus.has(stem(word)));
  const ratio = grounded.length / basisWords.length;

  if (ratio < LIMITS.basisGroundingRatio) {
    return [
      `The opening's stated basis does not appear in the research provided (only ${grounded.length} of ${basisWords.length} significant words match). Use a detail that is actually in the research, or say less.`,
    ];
  }

  return [];
}

/** Turns the model's parts into the shape the store keeps, trimmed. */
export function toParts(draft: OutreachDraft): DraftParts {
  return {
    subject: draft.subject.trim(),
    opening: draft.opening.trim(),
    pitch: draft.pitch.trim(),
    cta: draft.cta.trim(),
    basis: draft.basis.trim(),
  };
}

export function countWords(value: string): number {
  const matches = value.match(/[\p{L}\p{N}''-]+/gu);
  return matches ? matches.length : 0;
}

/**
 * Words worth matching on: no stop words, nothing under four characters.
 *
 * Short words are the ones that match by accident — "the", "and", "our" appear
 * in every corpus, so counting them would ground any sentence at all.
 */
const STOP_WORDS = new Set([
  "about", "after", "again", "against", "their", "there", "these", "those",
  "which", "while", "with", "would", "your", "yours", "have", "has", "had",
  "they", "them", "this", "that", "from", "into", "over", "under", "been",
  "being", "were", "will", "when", "what", "where", "than", "then", "some",
  "such", "only", "just", "also", "more", "most", "much", "very", "like",
  "each", "other", "does", "doing", "done", "make", "makes", "made", "using",
  "used", "uses", "based", "recently", "company", "business", "website",
  "page", "site", "team", "work", "works", "working",
]);

export function contentWords(value: string): string[] {
  const matches = value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return matches.filter((word) => word.length >= 4 && !STOP_WORDS.has(word));
}

/**
 * Crude prefix stem. Five characters is long enough that distinct words rarely
 * collide and short enough that inflections converge.
 */
function stem(word: string): string {
  return word.slice(0, 5);
}

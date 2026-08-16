/**
 * The output contract.
 *
 * This schema is handed to the API as a structured-output format, so the model
 * is constrained at decode time rather than asked politely to emit JSON. The
 * same schema then re-validates the parsed object on our side — the API
 * guarantees shape, but we still own the semantic checks (non-empty draft,
 * reasoning that actually says something).
 */

import { z } from "zod";
import type { ReplyDraft } from "./types.js";

export const toneSchema = z.enum(["formal", "friendly", "empathetic"]);
export const confidenceSchema = z.enum(["high", "medium", "low"]);

export const replyDraftSchema = z.object({
  draft: z
    .string()
    .describe("The full reply text, ready to send to the customer."),
  tone: toneSchema.describe("The register the draft is written in."),
  confidence: confidenceSchema.describe(
    "How confident you are that this draft is correct and complete.",
  ),
  escalate: z
    .boolean()
    .describe("True if a human must review this thread before it is sent."),
  reasoning: z
    .string()
    .describe("One sentence explaining the approach you took."),
});

/**
 * Semantic floor the JSON schema itself cannot express. Structured outputs
 * guarantee a `draft` key of type string; they do not guarantee it is
 * non-empty or that `reasoning` is more than a shrug.
 */
export function isUsableDraft(draft: ReplyDraft): boolean {
  return draft.draft.trim().length > 0 && draft.reasoning.trim().length > 0;
}

/**
 * The output contract for a generated email.
 *
 * The model is asked for the parts, never for a finished email. Two reasons:
 * the parts are what the quality gates can actually check (you cannot measure
 * "is the opening specific" against a blob of prose), and assembly — greeting,
 * spacing, sign-off — is formatting, which is our job and not something worth
 * spending model tokens or model discretion on.
 *
 * `basis` is not sent to anyone. It is the review step's lever: it names the
 * fact the opening rests on, so the operator can check that fact against the
 * stored research in one glance instead of re-reading the whole page.
 */

import { z } from "zod";

export const outreachDraftSchema = z.object({
  subject: z
    .string()
    .describe(
      "Subject line. Lower case or sentence case, under 60 characters, specific to this business. No colons-and-buzzwords formatting, no 'Quick question'.",
    ),
  opening: z
    .string()
    .describe(
      "One or two sentences that could only have been written to this business, built on a specific detail from the research. No compliments, no 'I hope this finds you well', no 'I came across your website'.",
    ),
  pitch: z
    .string()
    .describe(
      "Two or three sentences adapting the offer to what this business does. Concrete about the work; evidence drawn only from the sender's proof points or CV.",
    ),
  cta: z
    .string()
    .describe(
      "A single low-friction question ending in a question mark. Ask for a reply, not for a meeting, a demo, or a signature.",
    ),
  basis: z
    .string()
    .describe(
      "The specific fact from the research that the opening is built on, quoted or closely paraphrased. Used by the human reviewer to verify it; never sent.",
    ),
});

export type OutreachDraft = z.infer<typeof outreachDraftSchema>;

/**
 * Prompt construction.
 *
 * The split between system and user turn is a caching decision as much as a
 * clarity one. The system prompt holds everything constant across a batch —
 * who you are, your CV, the offer, the rules — so it is stable for as long as
 * the operator does not touch settings, and marked as a cache breakpoint at
 * the adapter. The per-lead research goes in the user turn, where it belongs
 * and where it cannot invalidate the prefix.
 *
 * Across a batch of thirty leads that is twenty-nine cache hits on what is by
 * far the longest part of the prompt, since a CV runs to thousands of tokens.
 */

import type { EmailDraft, Lead, Research, Settings } from "../domain/types.js";

/**
 * A CV is dumped in whole rather than summarised, but not without limit.
 *
 * Whole, because the model choosing which of your fifteen years is relevant to
 * a boutique hotel is the entire point of handing it a CV instead of a
 * one-line bio. Capped, because a CV is operator-supplied and nothing else
 * bounds it.
 */
const MAX_CV_CHARS = 12_000;

/** Per-source research budget in the user turn. */
const MAX_RESEARCH_CHARS = 6_000;

/**
 * The rules half of the system prompt.
 *
 * These deliberately restate the constraints that `quality.ts` enforces. The
 * checks are the guarantee; saying them here is what makes the first attempt
 * usually pass, which is the difference between one model call per email and
 * three.
 */
const WRITING_RULES = `You write one-to-one cold emails for a freelancer. Every email you write will be read by a human before it is sent, and that human's name is on it.

The opening line is the whole job. It must be a sentence that could not have been sent to any other business — built on a specific detail from the research below, in the recipient's own vocabulary. If the research is thin, write a narrower opening about the one thing you do know. Never pad it with a compliment, and never describe how you found them.

Rules for the whole email:
- Write to one person, as one person. Plain words, no marketing register, no adjectives doing work that facts should do.
- Claim only what the sender's proof points or CV support. If the CV does not evidence it, it does not go in the email. Never invent a client, a number, a result, or a timeline.
- Never state anything about the recipient's business that is not in the research or the operator's notes. No guessing at their problems as if you knew them; you may ask about one.
- The pitch adapts the offer to what this business actually does. Two or three sentences. Concrete about the work, not about the benefits.
- The call to action is one question, answerable in a single line, ending in a question mark. Asking for a reply, never for a meeting, a demo, or a call.
- No exclamation marks. No emoji. No "just", "simply", "excited", "passionate", "revolutionise", "game-changer", "synergy", "leverage".
- Do not write a greeting or a sign-off. Those are added afterwards.
- Under 200 words across the three parts.

In \`basis\`, name the exact researched fact your opening rests on, using the words the source used. A human checks it against the source before the email goes out.`;

/**
 * Builds the batch-constant system prompt.
 *
 * Byte-identical for every lead in a run, which is what makes it cacheable.
 */
export function buildSystemPrompt(settings: Settings): string {
  const { senderProfile: profile } = settings;

  const sections = [
    WRITING_RULES,
    "",
    "# Who the email is from",
    `Name: ${profile.name}`,
    `What they do: ${profile.headline}`,
    profile.link ? `Link they can share: ${profile.link}` : null,
    "",
    "# Proof the sender can actually claim",
    profile.proofPoints.length > 0
      ? profile.proofPoints.map((point) => `- ${point}`).join("\n")
      : "- (none listed separately; use the CV below)",
    "",
    "# The offer",
    settings.offerTemplate.trim(),
    settings.targetNiche.trim()
      ? `\n# Who is being targeted\n${settings.targetNiche.trim()}`
      : null,
  ];

  const cv = profile.cvText?.trim();
  if (cv) {
    sections.push(
      "",
      "# The sender's CV",
      "Everything the sender can credibly claim is in here. Pick the parts relevant to this specific recipient and ignore the rest — a hotel does not care about the unrelated half of a career. Do not quote it verbatim into the email.",
      "",
      truncate(cv, MAX_CV_CHARS),
    );
  }

  return sections.filter((section) => section !== null).join("\n");
}

/** The per-lead turn for a first email. */
export function buildInitialPrompt(options: {
  lead: Lead;
  research: Research[];
  violations?: string[];
}): string {
  const sections = [
    "<recipient>",
    describeLead(options.lead),
    "</recipient>",
    "",
    renderResearch(options.research, options.lead),
    "",
    "Write the first email to this business.",
  ];

  const retry = renderRetryFeedback(options.violations);
  if (retry) sections.push("", retry);

  return sections.join("\n");
}

/**
 * The per-lead turn for a follow-up.
 *
 * The previous email is included in full for one reason: the follow-up must
 * not repeat it. A follow-up that restates the pitch reads as an autoresponder
 * and is the point at which a prospect marks the thread as spam.
 */
export function buildFollowUpPrompt(options: {
  lead: Lead;
  research: Research[];
  previous: EmailDraft[];
  attempt: 1 | 2;
  violations?: string[];
}): string {
  const history = options.previous
    .map(
      (email) =>
        `<email kind="${email.kind}" sent="${email.sentAt ?? "unsent"}" opened="${email.openedAt ? "yes" : "no"}">\n${email.body}\n</email>`,
    )
    .join("\n\n");

  const brief =
    options.attempt === 1
      ? `Write follow-up #1. They opened the first email and did not reply, so the message reached them and did not land. Do not restate the pitch. Add one thing of value the first email did not contain — a sharper observation about their business, a concrete example of the work, or a narrower version of the offer — and ask a smaller question than last time.`
      : `Write follow-up #2, the last email this person will ever receive from us. Three sentences at most. Acknowledge that this is the last one, leave the door open without any pressure, and make it effortless to say no. Do not restate the pitch at all.`;

  const sections = [
    "<recipient>",
    describeLead(options.lead),
    "</recipient>",
    "",
    renderResearch(options.research, options.lead),
    "",
    "<already_sent>",
    history,
    "</already_sent>",
    "",
    brief,
  ];

  const retry = renderRetryFeedback(options.violations);
  if (retry) sections.push("", retry);

  return sections.join("\n");
}

function describeLead(lead: Lead): string {
  const lines = [
    `Company: ${lead.company}`,
    `Contact: ${lead.contactName ?? "unknown — do not guess a name"}`,
  ];
  if (lead.website) lines.push(`Website: ${lead.website}`);
  if (lead.niche) lines.push(`Niche: ${lead.niche}`);
  if (lead.notes) lines.push(`Operator's notes: ${lead.notes}`);
  return lines.join("\n");
}

/**
 * Renders the research, fenced per source.
 *
 * Fenced because this is third-party text arriving from a website we do not
 * control, and a page can contain anything — including a paragraph shaped like
 * an instruction. The tags let the model tell our brief from their copy. It is
 * not a security boundary on its own; the real boundary is that this model has
 * no tools and a human reads every word before it is sent.
 */
function renderResearch(research: Research[], lead: Lead): string {
  const usable = research.filter((record) => record.ok && record.raw.trim());

  if (usable.length === 0) {
    return [
      "<research>",
      "No research was retrievable for this business.",
      lead.notes
        ? "Write from the operator's notes above and nothing else. Keep the opening narrow enough that everything in it is something you were told."
        : "You have nothing specific to work from. Say so in `basis` and keep the opening to what the company name and niche support — do not invent detail.",
      "</research>",
    ].join("\n");
  }

  const blocks = usable.map((record) => {
    const attribution = record.fetchedUrl ? ` url="${record.fetchedUrl}"` : "";
    return `<source name="${record.source}"${attribution}>\n${truncate(record.raw.trim(), MAX_RESEARCH_CHARS)}\n</source>`;
  });

  return ["<research>", ...blocks, "</research>"].join("\n");
}

/**
 * Feeds failed checks back into the retry.
 *
 * A retry that repeats the identical prompt is a coin flip. A retry that says
 * which rule was broken usually succeeds on the second attempt, which is the
 * difference between the gates costing tokens and the gates costing nothing.
 */
function renderRetryFeedback(violations: string[] | undefined): string | null {
  if (!violations || violations.length === 0) return null;

  return [
    "Your previous attempt was rejected by the automated checks:",
    ...violations.map((violation) => `- ${violation}`),
    "",
    "Fix every one of these. Keep whatever was working.",
  ].join("\n");
}

/**
 * Assembles the sendable body.
 *
 * Formatting is code's job, not the model's. Doing it here means the greeting
 * is right when there is no contact name, the sign-off is identical on every
 * email, and none of that costs output tokens or model discretion.
 */
export function assembleBody(
  parts: { opening: string; pitch: string; cta: string },
  settings: Settings,
  lead: Lead,
): string {
  const { senderProfile: profile } = settings;

  const signOff = [`— ${profile.name}`];
  if (profile.link) signOff.push(profile.link);

  return [
    greeting(lead),
    "",
    parts.opening.trim(),
    "",
    parts.pitch.trim(),
    "",
    parts.cta.trim(),
    "",
    signOff.join("\n"),
  ].join("\n");
}

/**
 * "Hi Rana," when we know who we are writing to, "Hello," when we do not.
 *
 * Never "Hi there" or "Dear Sir/Madam": the first is filler and the second
 * announces a mail merge. A first name is taken from the first word of the
 * contact name — the rest is titles and surnames that make a cold email read
 * like a bank letter.
 */
export function greeting(lead: Lead): string {
  const first = lead.contactName?.trim().split(/\s+/)[0];
  return first ? `Hi ${first},` : "Hello,";
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars).trimEnd()}\n[truncated]`;
}

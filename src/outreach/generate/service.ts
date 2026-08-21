/**
 * The generation stage.
 *
 * One model call per email in the good case; up to `maxAttempts` when the
 * deterministic checks reject a draft. The loop is what makes the checks
 * affordable: each rejection is fed back into the next prompt, so attempt two
 * is a corrected brief rather than a second guess.
 *
 * Nothing here sends anything. Every path ends at a row with status `draft`.
 */

import { withRetry } from "../../retry.js";
import { type OutreachConfig, DEFAULT_OUTREACH_CONFIG } from "../config.js";
import { describeUnfilledSettings } from "../db/settings.js";
import type { Store } from "../db/store.js";
import type {
  EmailDraft,
  EmailKind,
  GenerationMetadata,
  Lead,
  Research,
  Settings,
  TokenUsage,
} from "../domain/types.js";
import {
  ConfigurationError,
  DraftQualityError,
  GenerationFailedError,
} from "../errors.js";
import { hasMaterial } from "../research/service.js";
import { isRetryableError, type OutreachModel } from "./model.js";
import {
  assembleBody,
  buildFollowUpPrompt,
  buildInitialPrompt,
  buildSystemPrompt,
} from "./prompt.js";
import { checkDraft, toParts, type QualityContext } from "./quality.js";

export interface DraftServiceOptions {
  config?: Pick<OutreachConfig, "maxAttempts" | "baseDelayMs" | "maxDelayMs">;
  /** Progress callback so the CLI can report per-lead outcomes as they land. */
  onProgress?: (progress: { lead: Lead; ok: boolean; detail: string }) => void;
}

export interface DraftOutcome {
  email: EmailDraft;
  meta: GenerationMetadata;
}

export interface BatchSummary {
  attempted: number;
  drafted: number;
  failed: number;
  failures: Array<{ lead: Lead; reason: string }>;
  usage: TokenUsage;
}

export class DraftService {
  private readonly config: Pick<OutreachConfig, "maxAttempts" | "baseDelayMs" | "maxDelayMs">;
  private readonly onProgress: DraftServiceOptions["onProgress"];

  constructor(
    private readonly store: Store,
    private readonly model: OutreachModel,
    options: DraftServiceOptions = {},
  ) {
    this.config = options.config ?? DEFAULT_OUTREACH_CONFIG;
    this.onProgress = options.onProgress;
  }

  /** Writes the first email to a lead. */
  async draftInitial(lead: Lead): Promise<DraftOutcome> {
    const settings = this.requireUsableSettings();
    const research = this.store.research.latestPerSource(lead.id);

    if (!hasMaterial(research, lead)) {
      throw new ConfigurationError(
        `${lead.company} has no usable research and no notes. Run research first, or add what you know to the lead's notes.`,
      );
    }

    const existing = this.store.emails.forLeadAndKind(lead.id, "initial");
    if (existing && existing.status !== "draft" && existing.status !== "discarded") {
      throw new ConfigurationError(
        `${lead.company} already has a first email with status "${existing.status}".`,
      );
    }

    return await this.generate({
      lead,
      settings,
      research,
      kind: "initial",
      buildUserPrompt: (violations) =>
        buildInitialPrompt({ lead, research, ...(violations ? { violations } : {}) }),
    });
  }

  /**
   * Writes follow-up 1 or 2.
   *
   * The kind is derived from what has already been sent rather than passed in,
   * so there is no way for a caller to ask for follow-up 2 before follow-up 1.
   */
  async draftFollowUp(lead: Lead, kind: EmailKind): Promise<DraftOutcome> {
    if (kind === "initial") {
      throw new ConfigurationError("draftFollowUp was asked for an initial email.");
    }

    const settings = this.requireUsableSettings();
    const research = this.store.research.latestPerSource(lead.id);

    const previous = this.store.emails
      .listForLead(lead.id)
      .filter((email) => email.status === "sent");

    if (previous.length === 0) {
      throw new ConfigurationError(
        `${lead.company} has not been sent anything yet, so there is nothing to follow up on.`,
      );
    }

    // A reply ends the sequence, whatever the scan that queued this thought.
    if (previous.some((email) => email.repliedAt !== null)) {
      throw new ConfigurationError(
        `${lead.company} has already replied. Follow-ups stop at the first reply.`,
      );
    }

    const attempt = kind === "followup_1" ? 1 : 2;

    return await this.generate({
      lead,
      settings,
      research,
      kind,
      buildUserPrompt: (violations) =>
        buildFollowUpPrompt({
          lead,
          research,
          previous,
          attempt,
          ...(violations ? { violations } : {}),
        }),
    });
  }

  /**
   * Drafts first emails for every lead that is ready for one.
   *
   * Ready means: has material, has no initial email yet, and has not been
   * discarded or closed. Failures do not stop the batch — one dead website
   * should not cost the other twenty-nine drafts.
   */
  async draftPending(limit = 25): Promise<BatchSummary> {
    const candidates = this.store.leads
      .list({ limit: 500 })
      .filter((lead) => lead.status !== "discarded" && lead.status !== "closed")
      .filter((lead) => {
        const existing = this.store.emails.forLeadAndKind(lead.id, "initial");
        return !existing || existing.status === "draft";
      })
      .filter((lead) => hasMaterial(this.store.research.latestPerSource(lead.id), lead))
      .slice(0, limit);

    return await this.draftMany(candidates);
  }

  async draftMany(leads: Lead[]): Promise<BatchSummary> {
    const summary: BatchSummary = {
      attempted: leads.length,
      drafted: 0,
      failed: 0,
      failures: [],
      usage: emptyUsage(),
    };

    // Sequential on purpose. Parallel generation would race the rate limiter
    // and, more importantly, race the prompt cache: the first call has to land
    // before the rest can hit the cached prefix.
    for (const lead of leads) {
      try {
        const outcome = await this.draftInitial(lead);
        summary.drafted += 1;
        addUsage(summary.usage, outcome.meta.usage);
        this.onProgress?.({
          lead,
          ok: true,
          detail: `"${outcome.email.subject}" (${outcome.meta.attempts} attempt${outcome.meta.attempts === 1 ? "" : "s"})`,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        summary.failed += 1;
        summary.failures.push({ lead, reason });
        this.store.events.add({ leadId: lead.id, kind: "draft_failed", detail: reason });
        this.onProgress?.({ lead, ok: false, detail: reason });
      }
    }

    return summary;
  }

  /**
   * The attempt loop shared by first emails and follow-ups.
   *
   * `violations` is carried across attempts in the closure rather than passed
   * through the retry helper: the helper's contract is "run this again", and
   * what changes between runs is our business, not its.
   */
  private async generate(options: {
    lead: Lead;
    settings: Settings;
    research: Research[];
    kind: EmailKind;
    buildUserPrompt: (violations: string[] | undefined) => string;
  }): Promise<DraftOutcome> {
    const { lead, settings, research, kind } = options;

    const system = buildSystemPrompt(settings);
    const context = qualityContext(lead, research, settings);

    const usage = emptyUsage();
    const correctedViolations: string[] = [];
    let violations: string[] | undefined;
    let attempts = 0;
    let servingModel = "";
    const startedAt = Date.now();

    const parts = await withRetry(
      async () => {
        attempts += 1;

        const result = await this.model.generate({
          system,
          user: options.buildUserPrompt(violations),
        });

        servingModel = result.model;
        addUsage(usage, result.usage);

        const failed = checkDraft(result.draft, context);
        if (failed.length > 0) {
          violations = failed;
          correctedViolations.push(...failed);
          throw new DraftQualityError(
            `Draft for ${lead.company} failed ${failed.length} quality check${failed.length === 1 ? "" : "s"}.`,
            failed,
          );
        }

        return toParts(result.draft);
      },
      {
        maxAttempts: this.config.maxAttempts,
        baseDelayMs: this.config.baseDelayMs,
        maxDelayMs: this.config.maxDelayMs,
        // A quality failure is retryable and costs nothing to wait on, but the
        // backoff still applies: if the API is the thing struggling, the
        // quality failures are a symptom of it.
        isRetryable: (error) =>
          error instanceof DraftQualityError || isRetryableError(error),
      },
    ).catch((error: unknown) => {
      if (error instanceof DraftQualityError) {
        throw new GenerationFailedError(
          `Could not write an acceptable email for ${lead.company} in ${attempts} attempts. Last problems: ${error.violations.join(" ")}`,
          attempts,
          { cause: error },
        );
      }
      throw error;
    });

    const body = assembleBody(parts, settings, lead);
    const email = this.store.emails.create(lead.id, kind, parts, body);

    this.store.leads.advance(lead.id, "drafted");
    this.store.events.add({
      leadId: lead.id,
      emailId: email.id,
      kind: "drafted",
      detail: `${kind}: "${parts.subject}" in ${attempts} attempt${attempts === 1 ? "" : "s"}`,
    });

    return {
      email,
      meta: {
        model: servingModel,
        attempts,
        latencyMs: Date.now() - startedAt,
        usage,
        correctedViolations,
      },
    };
  }

  /**
   * Refuses to generate while the profile is still a placeholder.
   *
   * A hard stop, not a warning. The failure mode this prevents — twenty drafts
   * signed "Your Name", approved in a batch by an operator skimming openings —
   * is exactly the kind that a warning does not prevent.
   */
  private requireUsableSettings(): Settings {
    const settings = this.store.settings.get();
    const problems = describeUnfilledSettings(settings);

    if (problems.length > 0) {
      throw new ConfigurationError(
        `Finish the setup before generating: ${problems.join("; ")}. Edit them in the dashboard or with \`outreach settings\`.`,
      );
    }

    return settings;
  }
}

/** Everything the grounding check is allowed to treat as known-true about a lead. */
export function qualityContext(
  lead: Lead,
  research: Research[],
  settings: Settings,
): QualityContext {
  const corpus = [
    ...research.filter((record) => record.ok).map((record) => record.raw),
    lead.notes ?? "",
    lead.company,
    lead.niche ?? "",
  ].join("\n");

  return {
    researchCorpus: corpus,
    company: lead.company,
    contactName: lead.contactName,
    senderName: settings.senderProfile.name,
  };
}

function emptyUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  };
}

function addUsage(total: TokenUsage, delta: TokenUsage): void {
  total.inputTokens += delta.inputTokens;
  total.outputTokens += delta.outputTokens;
  total.cacheReadInputTokens += delta.cacheReadInputTokens;
  total.cacheCreationInputTokens += delta.cacheCreationInputTokens;
}

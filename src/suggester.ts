/**
 * The orchestrator: prompt → generate → retry → policy → result.
 *
 * The design goal is that this class never hands a support agent something
 * that looks like a working draft when it isn't. Every failure path ends in
 * either a validated draft or an explicitly degraded one flagged for a human.
 */

import { DEFAULT_CONFIG, type SuggesterConfig } from "./config.js";
import { GenerationFailedError } from "./errors.js";
import {
  applyEscalationPolicy,
  detectEscalationTriggers,
} from "./escalation.js";
import {
  AnthropicReplyModel,
  isRetryableError,
  type ModelResult,
  type ReplyModel,
} from "./model.js";
import { buildUserPrompt } from "./prompt.js";
import { redactExcerpt } from "./redact.js";
import { withRetry, type RetryInfo } from "./retry.js";
import type { CustomerMessage, ReplySuggestion } from "./types.js";

export interface ReplySuggesterOptions {
  /** Overrides merged over `DEFAULT_CONFIG`. */
  config?: Partial<SuggesterConfig>;
  /** Injectable provider. Defaults to the Anthropic adapter. */
  model?: ReplyModel;
  /** Called on every retry. Receives already-redacted text. */
  onRetry?: (info: RetryInfo) => void;
  /** Injectable clock, for deterministic latency assertions in tests. */
  now?: () => number;
}

export class ReplySuggester {
  private readonly config: SuggesterConfig;
  private readonly model: ReplyModel;
  private readonly onRetry: (info: RetryInfo) => void;
  private readonly now: () => number;

  constructor(options: ReplySuggesterOptions = {}) {
    this.config = { ...DEFAULT_CONFIG, ...options.config };
    this.model =
      options.model ??
      new AnthropicReplyModel({
        config: {
          model: this.config.model,
          effort: this.config.effort,
          maxTokens: this.config.maxTokens,
        },
      });
    this.onRetry = options.onRetry ?? logRetry;
    this.now = options.now ?? Date.now;
  }

  /**
   * Produces a reviewed, policy-checked draft for one customer message.
   *
   * Never throws for model-side failures: an inbox tool that throws on a bad
   * generation just moves the outage into the agent's workflow. Exhausted
   * retries produce a degraded suggestion instead — empty draft, low
   * confidence, escalated — which the UI renders as "hand this to a human"
   * rather than as a reply.
   */
  async suggest(message: CustomerMessage): Promise<ReplySuggestion> {
    const startedAt = this.now();
    const userPrompt = buildUserPrompt(message);

    const deterministicReasons = detectEscalationTriggers(message, {
      disputeEscalationCents: this.config.disputeEscalationCents,
    });

    let attempts = 0;

    try {
      const result = await withRetry<ModelResult>(
        async (attempt) => {
          attempts = attempt;
          return this.model.generate(userPrompt);
        },
        {
          maxAttempts: this.config.maxAttempts,
          baseDelayMs: this.config.baseDelayMs,
          maxDelayMs: this.config.maxDelayMs,
          isRetryable: isRetryableError,
          onRetry: this.onRetry,
        },
      );

      const policy = applyEscalationPolicy(result.draft, deterministicReasons);

      return {
        ...result.draft,
        escalate: policy.escalate,
        escalationReasons: policy.escalationReasons,
        meta: {
          model: result.model,
          attempts,
          latencyMs: this.now() - startedAt,
          usage: result.usage,
          degraded: false,
        },
      };
    } catch (error) {
      // Surfaced for logging/alerting, then deliberately swallowed — the
      // caller gets a usable object, and the cause is preserved on the error
      // we pass to the hook rather than being lost.
      this.onRetry({ attempt: attempts, delayMs: 0, error });

      return degradedSuggestion({
        deterministicReasons,
        model: this.config.model,
        attempts,
        latencyMs: this.now() - startedAt,
        cause: new GenerationFailedError(
          `Failed to draft a reply after ${attempts} attempt(s).`,
          attempts,
          { cause: error },
        ),
      });
    }
  }
}

interface DegradedSuggestionInput {
  deterministicReasons: ReturnType<typeof detectEscalationTriggers>;
  model: string;
  attempts: number;
  latencyMs: number;
  cause: GenerationFailedError;
}

/**
 * The safe placeholder returned when generation fails.
 *
 * `draft` is empty on purpose. Filling it with an apology template would look
 * sendable, and a support agent skimming a queue would send it.
 */
function degradedSuggestion(input: DegradedSuggestionInput): ReplySuggestion {
  const reasons = new Set(input.deterministicReasons);
  reasons.add("generation_failed");
  reasons.add("low_confidence");

  return {
    draft: "",
    tone: "empathetic",
    confidence: "low",
    escalate: true,
    escalationReasons: [...reasons],
    reasoning: `No draft was produced: ${input.cause.message} Route this thread to a human.`,
    meta: {
      model: input.model,
      attempts: input.attempts,
      latencyMs: input.latencyMs,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 },
      degraded: true,
    },
  };
}

function logRetry(info: RetryInfo): void {
  const detail =
    info.error instanceof Error ? redactExcerpt(info.error.message) : "unknown error";
  console.warn(
    `[reply-suggester] attempt ${info.attempt} failed (${detail}); retrying in ${info.delayMs}ms`,
  );
}

/**
 * The boundary between the pipeline and the model provider.
 *
 * `OutreachModel` is a port: one method, provider-agnostic types. The
 * generation service — prompts, quality gates, retry, persistence — is
 * testable against a plain fake with no network and no key, which is what lets
 * the pipeline tests assert on the gates rather than on the weather.
 *
 * The system prompt is passed in rather than owned here, because unlike the
 * reply suggester's, it varies with operator settings. The adapter still marks
 * it as the cache breakpoint: within a batch it does not change.
 */

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";

import { DEFAULT_OUTREACH_CONFIG, type OutreachConfig } from "../config.js";
import {
  DraftValidationError,
  RefusalError,
  TruncatedResponseError,
} from "../errors.js";
import type { TokenUsage } from "../domain/types.js";
import { outreachDraftSchema, type OutreachDraft } from "./schema.js";

export interface ModelDraftResult {
  draft: OutreachDraft;
  /** Model that actually served the request, as reported by the API. */
  model: string;
  usage: TokenUsage;
}

export interface DraftPrompt {
  system: string;
  user: string;
}

export interface OutreachModel {
  generate(prompt: DraftPrompt): Promise<ModelDraftResult>;
}

export interface AnthropicOutreachModelOptions {
  client?: Anthropic;
  config?: Pick<OutreachConfig, "model" | "effort" | "maxTokens">;
}

export class AnthropicOutreachModel implements OutreachModel {
  private readonly client: Anthropic;
  private readonly config: Pick<OutreachConfig, "model" | "effort" | "maxTokens">;

  constructor(options: AnthropicOutreachModelOptions = {}) {
    this.client =
      options.client ??
      // maxRetries: 0 hands retry policy to the service. Leaving the SDK's own
      // retries on would multiply them silently — and worse, an SDK-level retry
      // cannot carry the corrected brief that makes our retries worth making.
      new Anthropic({ maxRetries: 0 });

    this.config = options.config ?? {
      model: DEFAULT_OUTREACH_CONFIG.model,
      effort: DEFAULT_OUTREACH_CONFIG.effort,
      maxTokens: DEFAULT_OUTREACH_CONFIG.maxTokens,
    };
  }

  async generate(prompt: DraftPrompt): Promise<ModelDraftResult> {
    const response = await this.client.messages.parse({
      model: this.config.model,
      max_tokens: this.config.maxTokens,
      system: [
        {
          type: "text",
          text: prompt.system,
          // The breakpoint that makes a batch cheap: sender profile, CV, offer
          // and rules are identical across every lead in a run.
          cache_control: { type: "ephemeral" },
        },
      ],
      output_config: {
        effort: this.config.effort,
        // Constrains decoding to the schema, so there is no fence-stripping or
        // JSON repair anywhere below this line.
        format: zodOutputFormat(outreachDraftSchema),
      },
      messages: [{ role: "user", content: prompt.user }],
    });

    if (response.stop_reason === "refusal") {
      throw new RefusalError(
        "The model declined to write this email.",
        response.stop_details?.category ?? null,
      );
    }

    if (response.stop_reason === "max_tokens") {
      throw new TruncatedResponseError(
        `Response hit the ${this.config.maxTokens}-token ceiling before completing.`,
      );
    }

    const draft = response.parsed_output;
    if (draft === null || draft === undefined) {
      throw new DraftValidationError(
        "Model response did not validate against the email schema.",
      );
    }

    return {
      draft,
      model: response.model,
      usage: {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        cacheReadInputTokens: response.usage.cache_read_input_tokens ?? 0,
        cacheCreationInputTokens: response.usage.cache_creation_input_tokens ?? 0,
      },
    };
  }
}

/**
 * Whether another attempt is worth making.
 *
 * Retryable: transient transport and server failures, and generations that
 * failed validation, quality checks, or ran out of room — all of which vary
 * between attempts. Not retryable: anything caused by the request itself (bad
 * key, bad request, no permission), a refusal the model will repeat, or a
 * configuration problem only the operator can fix.
 */
export function isRetryableError(error: unknown): boolean {
  if (error instanceof DraftValidationError || error instanceof TruncatedResponseError) {
    return true;
  }
  if (error instanceof RefusalError) return false;

  if (
    error instanceof Anthropic.RateLimitError ||
    error instanceof Anthropic.InternalServerError ||
    error instanceof Anthropic.APIConnectionError
  ) {
    return true;
  }
  return false;
}

/**
 * The boundary between this library and the model provider.
 *
 * `ReplyModel` is a port: one method, provider-agnostic types. Everything
 * above it — escalation policy, retry, degradation — is testable with a plain
 * fake and no network. `AnthropicReplyModel` is the only file that knows the
 * Anthropic SDK exists.
 */

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";

import { DEFAULT_CONFIG, type SuggesterConfig } from "./config.js";
import {
  RefusalError,
  SchemaValidationError,
  TruncatedResponseError,
} from "./errors.js";
import { isUsableDraft, replyDraftSchema } from "./schema.js";
import { SYSTEM_PROMPT } from "./prompt.js";
import type { ReplyDraft, TokenUsage } from "./types.js";

/** One successful generation. */
export interface ModelResult {
  draft: ReplyDraft;
  /** Model that actually served the request, as reported by the API. */
  model: string;
  usage: TokenUsage;
}

/** The single capability the suggester needs from a provider. */
export interface ReplyModel {
  generate(userPrompt: string): Promise<ModelResult>;
}

export interface AnthropicReplyModelOptions {
  /** Pre-configured client. One is constructed from the environment if omitted. */
  client?: Anthropic;
  config?: Pick<SuggesterConfig, "model" | "effort" | "maxTokens">;
}

export class AnthropicReplyModel implements ReplyModel {
  private readonly client: Anthropic;
  private readonly config: Pick<SuggesterConfig, "model" | "effort" | "maxTokens">;

  constructor(options: AnthropicReplyModelOptions = {}) {
    this.client =
      options.client ??
      // maxRetries: 0 hands retry policy to `withRetry`. Leaving the SDK's own
      // retries on would silently multiply them — three of ours around two of
      // its own is nine calls, not three, and the backoff windows would not
      // compose the way either layer intends.
      new Anthropic({ maxRetries: 0 });

    this.config = options.config ?? {
      model: DEFAULT_CONFIG.model,
      effort: DEFAULT_CONFIG.effort,
      maxTokens: DEFAULT_CONFIG.maxTokens,
    };
  }

  async generate(userPrompt: string): Promise<ModelResult> {
    const response = await this.client.messages.parse({
      model: this.config.model,
      max_tokens: this.config.maxTokens,
      system: [
        {
          type: "text",
          text: SYSTEM_PROMPT,
          // The system prompt is byte-identical on every call, so it is the
          // natural cache breakpoint. This only pays off once the prefix
          // clears the model's minimum cacheable length — it is free to leave
          // in place either way, and it starts working the moment the prompt
          // grows past that floor.
          cache_control: { type: "ephemeral" },
        },
      ],
      output_config: {
        effort: this.config.effort,
        // Constrains decoding to the schema. The model cannot emit prose,
        // markdown fences, or a differently-shaped object — which is why there
        // is no fence-stripping or hand-rolled JSON repair anywhere below.
        format: zodOutputFormat(replyDraftSchema, "reply_draft"),
      },
      messages: [{ role: "user", content: userPrompt }],
    });

    // Safety classifiers declined. Not a bug and not retryable — route it.
    if (response.stop_reason === "refusal") {
      throw new RefusalError(
        "The model declined to draft a reply for this message.",
        response.stop_details?.category ?? null,
      );
    }

    // Ran out of room mid-generation. The parsed object, if any, is untrustworthy.
    if (response.stop_reason === "max_tokens") {
      throw new TruncatedResponseError(
        `Response hit the ${this.config.maxTokens}-token ceiling before completing.`,
      );
    }

    const draft = response.parsed_output;
    if (draft === null || draft === undefined) {
      throw new SchemaValidationError(
        "Model response did not validate against the reply schema.",
      );
    }
    if (!isUsableDraft(draft)) {
      throw new SchemaValidationError(
        "Model returned a schema-valid but empty draft.",
      );
    }

    return {
      draft,
      model: response.model,
      usage: {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        cacheReadInputTokens: response.usage.cache_read_input_tokens ?? 0,
      },
    };
  }
}

/**
 * Whether another attempt is worth making.
 *
 * Retryable: transient transport and server failures, plus generations that
 * failed validation or ran out of room — both vary between attempts.
 * Not retryable: anything caused by the request itself (bad key, bad request,
 * no permission) or by a decision the model will make identically again.
 */
export function isRetryableError(error: unknown): boolean {
  if (
    error instanceof SchemaValidationError ||
    error instanceof TruncatedResponseError
  ) {
    return true;
  }
  if (error instanceof RefusalError) {
    return false;
  }
  if (
    error instanceof Anthropic.RateLimitError ||
    error instanceof Anthropic.InternalServerError ||
    error instanceof Anthropic.APIConnectionError
  ) {
    return true;
  }
  return false;
}

/** Public API. */

export { ReplySuggester, type ReplySuggesterOptions } from "./suggester.js";

export {
  AnthropicReplyModel,
  isRetryableError,
  type AnthropicReplyModelOptions,
  type ModelResult,
  type ReplyModel,
} from "./model.js";

export {
  applyEscalationPolicy,
  detectEscalationTriggers,
  type EscalationPolicyOptions,
} from "./escalation.js";

export {
  DEFAULT_CONFIG,
  configFromEnv,
  type Effort,
  type SuggesterConfig,
} from "./config.js";

export { SYSTEM_PROMPT, buildUserPrompt } from "./prompt.js";
export { isUsableDraft, replyDraftSchema } from "./schema.js";
export { backoffDelayMs, withRetry, type RetryInfo, type RetryOptions } from "./retry.js";
export { redact, redactExcerpt } from "./redact.js";

export {
  GenerationFailedError,
  RefusalError,
  ReplySuggesterError,
  SchemaValidationError,
  TruncatedResponseError,
} from "./errors.js";

export type {
  Confidence,
  CustomerMessage,
  EscalationReason,
  ReplyDraft,
  ReplySuggestion,
  SuggestionMetadata,
  TokenUsage,
  Tone,
} from "./types.js";

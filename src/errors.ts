/**
 * Error taxonomy.
 *
 * The only thing the retry loop needs from an error is "would running this
 * again plausibly succeed?". Each class below answers that once, so the retry
 * policy never has to string-match on messages.
 */

/** Base class so callers can `catch` everything this library throws. */
export class ReplySuggesterError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/**
 * The model returned something that did not satisfy the output schema.
 *
 * Retryable: generation is non-deterministic, so the next attempt may well
 * produce a conforming object. This is the case the whole structured-output
 * contract exists to catch — a malformed response never reaches the agent.
 */
export class SchemaValidationError extends ReplySuggesterError {}

/**
 * The response was cut off by `max_tokens` before the model finished.
 *
 * Retryable: thinking length varies between attempts, so a retry can fit.
 */
export class TruncatedResponseError extends ReplySuggesterError {}

/**
 * Anthropic's safety classifiers declined the request.
 *
 * Not retryable — an identical request gets an identical decision. For a
 * support inbox this is a routing signal, not an outage: the thread goes to a
 * human.
 */
export class RefusalError extends ReplySuggesterError {
  constructor(
    message: string,
    /** Category from `stop_details`, when the API supplied one. */
    readonly category: string | null = null,
  ) {
    super(message);
  }
}

/** Every attempt failed. Carries the last underlying error for logging. */
export class GenerationFailedError extends ReplySuggesterError {
  constructor(
    message: string,
    readonly attempts: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

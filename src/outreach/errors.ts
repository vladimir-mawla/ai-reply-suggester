/**
 * Error taxonomy for the outreach pipeline.
 *
 * As in the reply suggester, the retry loop should never have to string-match
 * on a message: each class answers "is another attempt worth making?" once,
 * where the failure is raised.
 *
 * These are separate from the reply suggester's errors on purpose. The two
 * products share a repository and a house style, not a failure model — a
 * refusal here means "do not write this email", which is a different decision
 * from "route this ticket to a human".
 */

export class OutreachError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/**
 * The model produced an email that failed a deterministic quality check —
 * a generic opening, an invented placeholder, a pitch three times too long.
 *
 * Retryable: generation varies between attempts, and the failed checks are fed
 * back into the next prompt, so the second attempt is better informed rather
 * than merely luckier.
 */
export class DraftQualityError extends OutreachError {
  constructor(
    message: string,
    /** Every check that failed, in the wording the retry prompt will quote. */
    readonly violations: string[],
  ) {
    super(message);
  }
}

/** The model's output did not satisfy the schema. Retryable for the same reason. */
export class DraftValidationError extends OutreachError {}

/** The response hit the token ceiling mid-generation. Retryable — length varies. */
export class TruncatedResponseError extends OutreachError {}

/**
 * Safety classifiers declined.
 *
 * Not retryable, and worth reading as a signal: if the model will not write
 * this email, sending it by hand is unlikely to be a better idea.
 */
export class RefusalError extends OutreachError {
  constructor(
    message: string,
    readonly category: string | null = null,
  ) {
    super(message);
  }
}

/** Every attempt failed. Carries the last cause for logging. */
export class GenerationFailedError extends OutreachError {
  constructor(
    message: string,
    readonly attempts: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/**
 * The operator has not finished setting the system up — no API key, an unfilled
 * sender profile, no research for this lead.
 *
 * Never retryable, and never a stack trace in the CLI: the message is the
 * instruction for what to go and do.
 */
export class ConfigurationError extends OutreachError {}

/** The sending provider rejected or could not accept the message. */
export class SendFailedError extends OutreachError {
  constructor(
    message: string,
    /** False for a permanent rejection — a bad address, a suspended account. */
    readonly retryable: boolean,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

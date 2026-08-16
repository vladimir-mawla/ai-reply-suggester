/**
 * Retry with exponential backoff and full jitter.
 *
 * LLM APIs fail transiently — rate limits, overloads, connection resets — and
 * on top of that a structurally invalid generation is itself a retryable
 * event. Both classes flow through here.
 *
 * Jitter matters more than it looks. Without it, a fleet of workers that all
 * hit a 429 at the same moment retries at the same moment, and the retry storm
 * is worse than the original spike. Full jitter (a uniform draw over the whole
 * backoff window rather than a fixed delay) spreads them out.
 */

export interface RetryOptions {
  /** Total attempts, including the first. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Decides whether a given failure is worth another attempt. */
  isRetryable: (error: unknown) => boolean;
  /** Observability hook, called before each backoff sleep. */
  onRetry?: (info: RetryInfo) => void;
  /** Injectable for tests; defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable for tests; defaults to `Math.random`. */
  random?: () => number;
}

export interface RetryInfo {
  /** 1-based index of the attempt that just failed. */
  attempt: number;
  delayMs: number;
  error: unknown;
}

/**
 * Runs `operation` until it succeeds, the error is judged non-retryable, or
 * attempts are exhausted. The last error is rethrown in every failure case, so
 * the caller always sees the real cause rather than a generic wrapper.
 */
export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const {
    maxAttempts,
    baseDelayMs,
    maxDelayMs,
    isRetryable,
    onRetry,
    sleep = defaultSleep,
    random = Math.random,
  } = options;

  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;

      const isLastAttempt = attempt === maxAttempts;
      if (isLastAttempt || !isRetryable(error)) {
        throw error;
      }

      const delayMs = backoffDelayMs(attempt, baseDelayMs, maxDelayMs, random);
      onRetry?.({ attempt, delayMs, error });
      await sleep(delayMs);
    }
  }

  // Unreachable while maxAttempts >= 1; kept so the contract holds if it is 0.
  throw lastError;
}

/** Full jitter: a uniform draw from [0, min(cap, base * 2^(attempt-1))]. */
export function backoffDelayMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number = Math.random,
): number {
  const exponential = baseDelayMs * 2 ** (attempt - 1);
  return Math.round(random() * Math.min(maxDelayMs, exponential));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

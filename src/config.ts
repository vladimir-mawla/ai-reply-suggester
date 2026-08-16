/**
 * Tunable defaults, in one place so they can be reviewed without reading the
 * call sites. Everything here is overridable per-instance; the environment
 * variables exist so ops can change behaviour without a deploy.
 */

/** Reasoning depth. Higher costs more tokens and latency. */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface SuggesterConfig {
  model: string;
  effort: Effort;
  /**
   * Hard ceiling on thinking + response tokens. Drafting a support reply needs
   * a few hundred output tokens; the rest is headroom for adaptive thinking so
   * responses are not truncated mid-sentence.
   */
  maxTokens: number;
  /** Total model calls per suggestion, including the first. */
  maxAttempts: number;
  /** First backoff step, in ms. Doubles per attempt, with full jitter. */
  baseDelayMs: number;
  /** Upper bound on a single backoff step, in ms. */
  maxDelayMs: number;
  /**
   * Billing disputes at or above this amount go to a human. Denominated in
   * cents to keep the comparison in integers.
   */
  disputeEscalationCents: number;
}

export const DEFAULT_CONFIG: SuggesterConfig = {
  model: "claude-opus-5",
  // `medium` is the cost/quality sweet spot for a bounded drafting task. The
  // model is not exploring a codebase; it is writing five sentences against a
  // fixed rule set.
  effort: "medium",
  maxTokens: 4096,
  maxAttempts: 3,
  baseDelayMs: 200,
  maxDelayMs: 5_000,
  disputeEscalationCents: 100_00,
};

/** Reads the subset of config that ops is allowed to override at runtime. */
export function configFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Partial<SuggesterConfig> {
  const overrides: Partial<SuggesterConfig> = {};

  if (env["REPLY_SUGGESTER_MODEL"]) {
    overrides.model = env["REPLY_SUGGESTER_MODEL"];
  }
  if (isEffort(env["REPLY_SUGGESTER_EFFORT"])) {
    overrides.effort = env["REPLY_SUGGESTER_EFFORT"];
  }

  const attempts = Number(env["REPLY_SUGGESTER_MAX_ATTEMPTS"]);
  if (Number.isInteger(attempts) && attempts > 0) {
    overrides.maxAttempts = attempts;
  }

  return overrides;
}

const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

function isEffort(value: string | undefined): value is Effort {
  return value !== undefined && (EFFORT_LEVELS as readonly string[]).includes(value);
}

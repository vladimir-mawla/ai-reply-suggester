/**
 * Tunable defaults for the outreach pipeline, in one place.
 *
 * The environment variables exist so the operator can change behaviour without
 * editing code; the settings *table* exists for the things that are part of the
 * campaign rather than the runtime (limits, templates, the profile). The split
 * is: if changing it changes the emails, it belongs in settings; if it changes
 * how the machine runs, it belongs here.
 */

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface OutreachConfig {
  /** Where the SQLite file lives. */
  databasePath: string;
  model: string;
  effort: Effort;
  maxTokens: number;
  /** Model calls per email, including the first. Retries carry the failed checks forward. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Leads researched concurrently. */
  researchConcurrency: number;
  /** Port the dashboard listens on. */
  port: number;
}

export const DEFAULT_OUTREACH_CONFIG: OutreachConfig = {
  databasePath: "data/outreach.db",
  model: "claude-opus-5",
  // Drafting five sentences against a fixed rule set is a bounded writing task,
  // not an exploration. `medium` is the cost/quality sweet spot; the deterministic
  // gates catch what a deeper budget would have caught, for far less money.
  effort: "medium",
  maxTokens: 4096,
  // Three, because the second attempt gets told what it broke and usually
  // fixes it; a third is for the case where it broke something else instead.
  maxAttempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
  researchConcurrency: 3,
  port: 4321,
};

const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): OutreachConfig {
  const config = { ...DEFAULT_OUTREACH_CONFIG };

  if (env["OUTREACH_DB"]) config.databasePath = env["OUTREACH_DB"];
  if (env["OUTREACH_MODEL"]) config.model = env["OUTREACH_MODEL"];
  if (isEffort(env["OUTREACH_EFFORT"])) config.effort = env["OUTREACH_EFFORT"];

  const attempts = Number(env["OUTREACH_MAX_ATTEMPTS"]);
  if (Number.isInteger(attempts) && attempts > 0) config.maxAttempts = attempts;

  const concurrency = Number(env["OUTREACH_RESEARCH_CONCURRENCY"]);
  if (Number.isInteger(concurrency) && concurrency > 0) {
    config.researchConcurrency = concurrency;
  }

  const port = Number(env["OUTREACH_PORT"]);
  if (Number.isInteger(port) && port > 0 && port < 65_536) config.port = port;

  return config;
}

function isEffort(value: string | undefined): value is Effort {
  return value !== undefined && (EFFORT_LEVELS as readonly string[]).includes(value);
}

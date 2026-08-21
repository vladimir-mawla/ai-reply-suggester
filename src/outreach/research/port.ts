/**
 * The research boundary.
 *
 * A provider answers one question: what can be learned about this lead without
 * contacting them? Everything above this interface — persistence, status
 * transitions, the generator — works against the port, so the pipeline is
 * fully testable with a fake and no network.
 *
 * Providers do not throw for the ordinary failure. A site that 404s, times
 * out, or blocks us is an expected outcome that the operator needs to see in
 * the dashboard, so it comes back as `ok: false` with the reason in `raw`.
 * Exceptions are reserved for programming errors.
 */

import type { Lead, ResearchSource } from "../domain/types.js";

export interface ResearchResult {
  source: ResearchSource;
  ok: boolean;
  /** Extracted text on success; the failure reason on failure. */
  raw: string;
  /** The URL actually read, after redirects. Null when nothing was fetched. */
  fetchedUrl: string | null;
}

export interface ResearchProvider {
  /** Stable identifier, used in logs and to skip providers that cannot run. */
  readonly source: ResearchSource;
  /** False when the provider is missing configuration (an API key, a website URL). */
  canResearch(lead: Lead): boolean;
  research(lead: Lead): Promise<ResearchResult>;
}

/** Shared failure constructor so every provider reports failures identically. */
export function researchFailure(
  source: ResearchSource,
  reason: string,
  fetchedUrl: string | null = null,
): ResearchResult {
  return { source, ok: false, raw: reason, fetchedUrl };
}

/**
 * The subset of `fetch` the providers use.
 *
 * Declared structurally rather than as `typeof fetch` so a test can supply a
 * three-line stub without implementing the full WHATWG signature.
 */
export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    redirect?: "follow";
  },
) => Promise<Response>;

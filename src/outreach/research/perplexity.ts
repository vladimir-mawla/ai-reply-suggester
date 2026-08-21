/**
 * Perplexity research.
 *
 * Optional and complementary: the website provider says what a company claims
 * about itself, Perplexity says what the web has said about them lately —
 * funding, openings, awards, coverage. The second kind is what makes an
 * opening line feel timely rather than merely specific.
 *
 * The request is shaped to suppress the model's instinct to write an essay.
 * We want retrievable facts with sources attached, because every one of them
 * may end up in an email to a real person who knows whether it is true.
 */

import {
  researchFailure,
  type FetchLike,
  type ResearchProvider,
  type ResearchResult,
} from "./port.js";
import type { Lead } from "../domain/types.js";

const API_URL = "https://api.perplexity.ai/chat/completions";

export interface PerplexityOptions {
  apiKey: string;
  /** Perplexity's search-grounded model. Override if the account has a different tier. */
  model?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  maxChars?: number;
}

const SYSTEM_PROMPT = `You are a research assistant preparing notes for a one-to-one business email.

Report only what you can source. Cover, when available: what the business does and who it serves, its size or scale, how it positions itself, anything announced in the last 12 months, and any operational detail a supplier would find relevant.

Rules:
- Facts only. No advice, no sales angles, no speculation about their needs.
- If you cannot find the business, say exactly that and stop. Do not describe a similarly named one.
- Mark anything uncertain as uncertain.
- Plain prose, under 250 words, no preamble.`;

export class PerplexityResearchProvider implements ResearchProvider {
  readonly source = "perplexity" as const;

  private readonly apiKey: string;
  private readonly model: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxChars: number;

  constructor(options: PerplexityOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model ?? "sonar";
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxChars = options.maxChars ?? 4_000;
  }

  /** Built from the environment, or null when no key is configured. */
  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    overrides: Partial<PerplexityOptions> = {},
  ): PerplexityResearchProvider | null {
    const apiKey = env["PERPLEXITY_API_KEY"];
    if (!apiKey) return null;

    const model = overrides.model ?? env["PERPLEXITY_MODEL"];
    return new PerplexityResearchProvider({
      apiKey,
      ...(model ? { model } : {}),
      ...(overrides.fetchImpl ? { fetchImpl: overrides.fetchImpl } : {}),
    });
  }

  canResearch(lead: Lead): boolean {
    // A company name alone is enough to search on; unlike the website
    // provider, this one does not need a URL.
    return Boolean(this.apiKey && lead.company.trim());
  }

  async research(lead: Lead): Promise<ResearchResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(API_URL, {
        signal: controller.signal,
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: buildQuery(lead) },
          ],
        }),
      });

      if (!response.ok) {
        const detail = await safeBody(response);
        return researchFailure(
          "perplexity",
          `Perplexity responded ${response.status}${detail ? `: ${detail}` : ""}`,
        );
      }

      const payload = (await response.json()) as PerplexityResponse;
      const content = payload?.choices?.[0]?.message?.content?.trim() ?? "";

      if (!content) {
        return researchFailure("perplexity", "Perplexity returned an empty answer.");
      }

      const citations = collectCitations(payload);
      const raw = [content, citations.length ? `\nSources:\n${citations.join("\n")}` : ""]
        .join("")
        .slice(0, this.maxChars);

      return { source: "perplexity", ok: true, raw, fetchedUrl: null };
    } catch (error) {
      const reason =
        error instanceof Error && error.name === "AbortError"
          ? `Perplexity did not respond within ${this.timeoutMs}ms`
          : `Perplexity request failed: ${error instanceof Error ? error.message : String(error)}`;
      return researchFailure("perplexity", reason);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Identifying details first — a company name alone matches the wrong company. */
export function buildQuery(lead: Lead): string {
  const parts = [`Research this business: ${lead.company}.`];
  if (lead.website) parts.push(`Their website is ${lead.website}.`);
  if (lead.niche) parts.push(`They operate in: ${lead.niche}.`);
  if (lead.notes) parts.push(`Known context: ${lead.notes}`);
  parts.push(
    "What do they do, how do they describe themselves, how large are they, and what have they announced recently?",
  );
  return parts.join(" ");
}

interface PerplexityResponse {
  choices?: Array<{ message?: { content?: string } }>;
  /** Older responses return bare URL strings. */
  citations?: string[];
  /** Newer ones return objects. Both shapes are handled rather than pinned. */
  search_results?: Array<{ url?: string; title?: string }>;
}

function collectCitations(payload: PerplexityResponse): string[] {
  const urls = new Set<string>();

  for (const citation of payload.citations ?? []) {
    if (typeof citation === "string" && citation.trim()) urls.add(citation.trim());
  }
  for (const result of payload.search_results ?? []) {
    if (result?.url) urls.add(result.title ? `${result.title} — ${result.url}` : result.url);
  }

  return [...urls].slice(0, 10);
}

async function safeBody(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 300);
  } catch {
    return "";
  }
}

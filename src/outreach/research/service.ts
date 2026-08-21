/**
 * The research stage.
 *
 * Runs every configured provider against a lead, stores each result — success
 * or failure — and moves the lead forward when there is enough material to
 * write from. Providers run in parallel per lead but leads are processed with
 * a small concurrency cap: the bottleneck is other people's servers, and
 * hammering thirty sites at once from one IP is how a research bot gets
 * blocked.
 */

import type { Store } from "../db/store.js";
import type { Lead, Research } from "../domain/types.js";
import type { ResearchProvider, ResearchResult } from "./port.js";

export interface ResearchServiceOptions {
  /** Leads researched at the same time. Kept low on purpose. */
  concurrency?: number;
  /** Progress callback, so the CLI can print a line per lead. */
  onProgress?: (progress: { lead: Lead; usable: boolean; detail: string }) => void;
}

export interface LeadResearchOutcome {
  lead: Lead;
  results: ResearchResult[];
  /** True when at least one provider produced something worth writing from. */
  usable: boolean;
  /** One line summarising what each provider returned, for logs and job output. */
  detail: string;
}

export interface ResearchRunSummary {
  attempted: number;
  succeeded: number;
  failed: number;
  outcomes: LeadResearchOutcome[];
}

export class ResearchService {
  private readonly concurrency: number;
  private readonly onProgress: ResearchServiceOptions["onProgress"];

  constructor(
    private readonly store: Store,
    private readonly providers: ResearchProvider[],
    options: ResearchServiceOptions = {},
  ) {
    this.concurrency = Math.max(1, options.concurrency ?? 3);
    this.onProgress = options.onProgress;
  }

  async researchLead(lead: Lead): Promise<LeadResearchOutcome> {
    const applicable = this.providers.filter((provider) => provider.canResearch(lead));

    if (applicable.length === 0) {
      const detail =
        this.providers.length === 0
          ? "No research providers are configured."
          : "No provider can research this lead — it has no website, and Perplexity is not configured.";

      this.store.research.add({
        leadId: lead.id,
        source: "website",
        raw: detail,
        fetchedUrl: null,
        ok: false,
      });
      this.store.events.add({ leadId: lead.id, kind: "research_skipped", detail });

      return { lead, results: [], usable: false, detail };
    }

    const results = await Promise.all(
      applicable.map(async (provider) => {
        try {
          return await provider.research(lead);
        } catch (error) {
          // A provider that throws is a bug in that provider, not a reason to
          // abandon the lead — the other provider's result is still worth
          // keeping, so it degrades to a stored failure like any other.
          return {
            source: provider.source,
            ok: false,
            raw: `Provider threw: ${error instanceof Error ? error.message : String(error)}`,
            fetchedUrl: null,
          } satisfies ResearchResult;
        }
      }),
    );

    for (const result of results) {
      this.store.research.add({
        leadId: lead.id,
        source: result.source,
        raw: result.raw,
        fetchedUrl: result.fetchedUrl,
        ok: result.ok,
      });
    }

    const usable = results.some((result) => result.ok);
    if (usable) {
      this.store.leads.advance(lead.id, "researched");
    }

    const detail = results
      .map((result) => `${result.source}: ${result.ok ? "ok" : result.raw.slice(0, 120)}`)
      .join(" | ");

    this.store.events.add({
      leadId: lead.id,
      kind: usable ? "researched" : "research_failed",
      detail,
    });
    this.onProgress?.({ lead, usable, detail });

    return { lead, results, usable, detail };
  }

  /**
   * Researches leads that have not been researched successfully yet.
   *
   * Selection is by absence of usable research rather than by status, so a
   * lead whose site was down on Monday is picked up again on Tuesday without
   * the operator having to find and reset it.
   */
  async researchPending(limit = 50): Promise<ResearchRunSummary> {
    const candidates = this.store.leads
      .list({ limit: Math.max(limit * 4, limit) })
      .filter((lead) => lead.status !== "discarded" && lead.status !== "closed")
      .filter((lead) => this.store.research.latestUsable(lead.id) === null)
      .slice(0, limit);

    return await this.researchMany(candidates);
  }

  async researchMany(leads: Lead[]): Promise<ResearchRunSummary> {
    const outcomes = await mapWithConcurrency(leads, this.concurrency, (lead) =>
      this.researchLead(lead),
    );

    return {
      attempted: outcomes.length,
      succeeded: outcomes.filter((outcome) => outcome.usable).length,
      failed: outcomes.filter((outcome) => !outcome.usable).length,
      outcomes,
    };
  }
}

/**
 * Everything known about a lead, newest per source.
 *
 * Shared with the generator so both stages agree on what "researched" means.
 */
export function materialFor(store: Store, lead: Lead): Research[] {
  return store.research.latestPerSource(lead.id);
}

/**
 * Whether there is enough to write a personalised email.
 *
 * Operator notes count. A lead whose site is a JavaScript shell but who the
 * operator met at a conference is perfectly writable — refusing to draft it
 * because an HTTP fetch failed would be pedantry.
 */
export function hasMaterial(research: Research[], lead: Lead): boolean {
  if (research.some((record) => record.ok && record.raw.trim().length > 0)) return true;
  return Boolean(lead.notes && lead.notes.trim().length > 0);
}

/**
 * Runs `worker` over `items`, at most `limit` at a time, preserving order.
 *
 * A pool of workers pulling from a shared cursor rather than fixed batches:
 * batching would idle the whole pool waiting for one slow site to time out.
 */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index] as T, index);
    }
  });

  await Promise.all(runners);
  return results;
}

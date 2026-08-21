/**
 * Website research.
 *
 * Reads a lead's own site and turns it into a few thousand characters of
 * plain text. This is the default provider because it is free, needs no API
 * key, and is the most honest source available: whatever a company says about
 * itself on its homepage is, by definition, what it wants to be known for.
 *
 * Three limits keep it safe to point at arbitrary URLs — a byte cap enforced
 * while streaming, a per-request timeout, and a page count. Without the first
 * one a misconfigured lead pointing at a large file would pull it entirely
 * into memory before anything noticed.
 */

import { extractPage, findInterestingLinks } from "./html.js";
import {
  researchFailure,
  type FetchLike,
  type ResearchProvider,
  type ResearchResult,
} from "./port.js";
import type { Lead } from "../domain/types.js";


export interface WebsiteResearchOptions {
  fetchImpl?: FetchLike;
  /** Per-request timeout. */
  timeoutMs?: number;
  /** Hard stop on bytes read per page, enforced mid-stream. */
  maxBytes?: number;
  /** Characters of extracted text kept per lead, across all pages. */
  maxChars?: number;
  /** Extra same-origin pages to read beyond the homepage. */
  maxSubPages?: number;
  userAgent?: string;
}

const DEFAULTS = {
  timeoutMs: 12_000,
  maxBytes: 400 * 1024,
  maxChars: 6_000,
  maxSubPages: 2,
  // Identifies the tool honestly and gives an operator a string to allowlist.
  // Pretending to be a browser is what gets a scraper blocked, and it is not
  // the relationship we want with a prospect's site.
  userAgent:
    "OutreachResearchBot/1.0 (+cold-outreach research; contact via the email in the message)",
} as const;

export class WebsiteResearchProvider implements ResearchProvider {
  readonly source = "website" as const;

  private readonly fetchImpl: FetchLike;
  private readonly options: Required<Omit<WebsiteResearchOptions, "fetchImpl">>;

  constructor(options: WebsiteResearchOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.options = {
      timeoutMs: options.timeoutMs ?? DEFAULTS.timeoutMs,
      maxBytes: options.maxBytes ?? DEFAULTS.maxBytes,
      maxChars: options.maxChars ?? DEFAULTS.maxChars,
      maxSubPages: options.maxSubPages ?? DEFAULTS.maxSubPages,
      userAgent: options.userAgent ?? DEFAULTS.userAgent,
    };
  }

  canResearch(lead: Lead): boolean {
    return Boolean(lead.website && lead.website.trim());
  }

  async research(lead: Lead): Promise<ResearchResult> {
    const homepage = lead.website?.trim();
    if (!homepage) {
      return researchFailure("website", "No website on file for this lead.");
    }

    const home = await this.readPage(homepage);
    if (!home.ok) {
      return researchFailure("website", home.reason, homepage);
    }

    const sections: string[] = [renderSection(home.url, home.page)];

    const links = findInterestingLinks(home.html, home.url, this.options.maxSubPages);
    for (const link of links) {
      const sub = await this.readPage(link);
      // A sub-page that fails is not worth reporting: the homepage already
      // succeeded, and the operator gains nothing from "/about 404'd".
      if (sub.ok) sections.push(renderSection(sub.url, sub.page));
    }

    const raw = truncate(sections.join("\n\n---\n\n"), this.options.maxChars);

    // A page that renders entirely client-side leaves us with a title and
    // nothing else. Calling that a success would send the generator into a
    // personalised opening with no material, so it is a failure with a
    // diagnosis the operator can act on.
    if (countWords(raw) < 40) {
      return researchFailure(
        "website",
        `Fetched ${home.url} but extracted almost no text (${countWords(raw)} words). The site is probably rendered by JavaScript — add what you know to the lead's notes instead.`,
        home.url,
      );
    }

    return { source: "website", ok: true, raw, fetchedUrl: home.url };
  }

  private async readPage(
    url: string,
  ): Promise<
    | { ok: true; url: string; html: string; page: ReturnType<typeof extractPage> }
    | { ok: false; reason: string }
  > {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        signal: controller.signal,
        headers: {
          "user-agent": this.options.userAgent,
          accept: "text/html,application/xhtml+xml",
        },
        redirect: "follow",
      });

      if (!response.ok) {
        return {
          ok: false,
          reason: `${url} responded ${response.status} ${response.statusText}`.trim(),
        };
      }

      const contentType = response.headers.get("content-type") ?? "";
      if (contentType && !/text\/html|text\/plain|application\/xhtml/i.test(contentType)) {
        return { ok: false, reason: `${url} is ${contentType}, not a web page` };
      }

      const html = await this.readCapped(response);
      return {
        ok: true,
        url: response.url || url,
        html,
        page: extractPage(html),
      };
    } catch (error) {
      const reason =
        error instanceof Error && error.name === "AbortError"
          ? `${url} did not respond within ${this.options.timeoutMs}ms`
          : `Could not fetch ${url}: ${error instanceof Error ? error.message : String(error)}`;
      return { ok: false, reason };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Reads the body, stopping at the byte cap.
   *
   * `response.text()` would buffer whatever the server sends; the cap has to
   * be applied while reading or it is not a cap. Truncating mid-document is
   * fine here — the extractor tolerates unclosed tags, and the first few
   * hundred kilobytes of a page contain everything a reader would see.
   */
  private async readCapped(response: Response): Promise<string> {
    if (!response.body) return await response.text();

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const chunks: string[] = [];
    let bytes = 0;

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;

        // Trim the chunk to what is left of the budget before decoding.
        // Checking the total after appending a whole chunk is not a cap at
        // all: one 1MB chunk would sail straight past it.
        const remaining = this.options.maxBytes - bytes;
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;

        bytes += slice.byteLength;
        chunks.push(decoder.decode(slice, { stream: true }));

        if (bytes >= this.options.maxBytes) break;
      }
    } finally {
      // Releases the socket even when we stopped early at the cap.
      await reader.cancel().catch(() => {});
    }

    chunks.push(decoder.decode());
    return chunks.join("");
  }
}

function renderSection(url: string, page: ReturnType<typeof extractPage>): string {
  const lines = [`URL: ${url}`];
  if (page.title) lines.push(`Page title: ${page.title}`);
  if (page.description) lines.push(`Meta description: ${page.description}`);
  lines.push("", page.text);
  return lines.join("\n");
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars).trimEnd()}\n\n[truncated at ${maxChars} characters]`;
}

function countWords(value: string): number {
  const matches = value.match(/\S+/g);
  return matches ? matches.length : 0;
}

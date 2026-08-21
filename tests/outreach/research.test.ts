import { describe, expect, it, vi } from "vitest";

import { extractPage, findInterestingLinks, htmlToText } from "../../src/outreach/research/html.js";
import { WebsiteResearchProvider } from "../../src/outreach/research/website.js";
import type { FetchLike } from "../../src/outreach/research/port.js";
import type { Lead } from "../../src/outreach/domain/types.js";
import { htmlResponse } from "./helpers.js";

function lead(overrides: Partial<Lead> = {}): Lead {
  return {
    id: 1,
    company: "Beit Zeitoun",
    contactName: "Rana",
    email: "rana@example.com",
    website: "https://beitzeitoun.example",
    niche: "hotels",
    notes: null,
    status: "new",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const PAGE = `<!doctype html>
<html><head>
  <title>Beit Zeitoun — a house, not a hotel</title>
  <meta name="description" content="Fourteen rooms in Gemmayzeh, Beirut." />
  <style>body { color: red }</style>
  <script>window.analytics = { track() {} }</script>
</head><body>
  <nav><a href="/about">About</a><a href="/contact">Contact</a></nav>
  <h1>Beit&nbsp;Zeitoun</h1>
  <p>Breakfast is served in the courtyard every morning from seven.</p>
  <p>Reservations are taken over WhatsApp &mdash; we reply within a day.</p>
  <p>Our fourteen rooms were restored over three years by local craftspeople using original stone.</p>
  <p>Long stays for remote workers are available at a monthly rate on request.</p>
</body></html>`;

describe("htmlToText", () => {
  it("drops scripts and styles entirely", () => {
    const text = htmlToText(PAGE);
    expect(text).not.toContain("analytics");
    expect(text).not.toContain("color: red");
  });

  it("decodes entities", () => {
    expect(htmlToText("<p>Beit&nbsp;Zeitoun &mdash; &amp; co &#x2014; &#8212;</p>")).toBe(
      "Beit Zeitoun — & co — —",
    );
  });

  it("leaves an unknown entity alone rather than mangling it", () => {
    expect(htmlToText("<p>&notarealentity;</p>")).toContain("&notarealentity;");
  });

  it("treats an unclosed script as running to the end of the document", () => {
    expect(htmlToText("<p>keep</p><script>var x = '<p>drop</p>';")).toBe("keep");
  });

  it("collapses a nav item repeated for mobile and desktop", () => {
    expect(htmlToText("<li>Rooms</li><li>Rooms</li><li>Rates</li>")).toBe("Rooms\nRates");
  });
});

describe("extractPage", () => {
  it("pulls the title and the meta description", () => {
    const page = extractPage(PAGE);
    expect(page.title).toBe("Beit Zeitoun — a house, not a hotel");
    expect(page.description).toBe("Fourteen rooms in Gemmayzeh, Beirut.");
  });
});

describe("findInterestingLinks", () => {
  it("follows pages that describe the business and ignores the rest", () => {
    const links = findInterestingLinks(PAGE, "https://beitzeitoun.example/", 3);
    expect(links).toEqual(["https://beitzeitoun.example/about"]);
  });

  it("never leaves the origin", () => {
    const html = '<a href="https://directory.example/about-beit">About us</a>';
    expect(findInterestingLinks(html, "https://beitzeitoun.example/", 3)).toEqual([]);
  });
});

describe("WebsiteResearchProvider", () => {
  it("returns the homepage text plus one interesting sub-page", async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      htmlResponse(url.includes("/about") ? `<p>${"restored townhouse ".repeat(20)}</p>` : PAGE, 200, url),
    ) as unknown as FetchLike;

    const result = await new WebsiteResearchProvider({ fetchImpl }).research(lead());

    expect(result.ok).toBe(true);
    expect(result.raw).toContain("courtyard");
    expect(result.raw).toContain("restored townhouse");
    expect(result.fetchedUrl).toBe("https://beitzeitoun.example");
  });

  it("reports an HTTP error as a failure the operator can read", async () => {
    const fetchImpl = vi.fn(async () => new Response("nope", { status: 403 })) as unknown as FetchLike;

    const result = await new WebsiteResearchProvider({ fetchImpl }).research(lead());
    expect(result.ok).toBe(false);
    expect(result.raw).toContain("403");
  });

  it("refuses a response that is not a web page", async () => {
    const fetchImpl = vi.fn(
      async () => new Response("%PDF-1.4", { headers: { "content-type": "application/pdf" } }),
    ) as unknown as FetchLike;

    const result = await new WebsiteResearchProvider({ fetchImpl }).research(lead());
    expect(result.raw).toContain("application/pdf");
  });

  it("diagnoses a JavaScript-rendered page instead of calling it a success", async () => {
    const fetchImpl = vi.fn(async () =>
      htmlResponse('<div id="root"></div><script>renderApp()</script>'),
    ) as unknown as FetchLike;

    const result = await new WebsiteResearchProvider({ fetchImpl }).research(lead());
    expect(result.ok).toBe(false);
    expect(result.raw).toMatch(/rendered by JavaScript/);
  });

  it("gives up on a lead with no website rather than guessing one", async () => {
    const provider = new WebsiteResearchProvider();
    expect(provider.canResearch(lead({ website: null }))).toBe(false);

    const result = await provider.research(lead({ website: null }));
    expect(result.ok).toBe(false);
  });

  it("stops reading at the byte cap", async () => {
    const huge = `<p>${"data ".repeat(200_000)}</p>`;
    const fetchImpl = vi.fn(async () => htmlResponse(huge)) as unknown as FetchLike;

    const result = await new WebsiteResearchProvider({
      fetchImpl,
      maxBytes: 2_000,
      maxChars: 100_000,
      maxSubPages: 0,
    }).research(lead());

    expect(result.ok).toBe(true);
    // The cap is on bytes read, so the extracted text lands well under the
    // char budget rather than at it.
    expect(result.raw.length).toBeLessThan(5_000);
  });
});

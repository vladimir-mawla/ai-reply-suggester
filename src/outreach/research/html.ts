/**
 * HTML to text.
 *
 * Deliberately a regex pipeline and not a DOM parser. The input is arbitrary
 * marketing HTML read for gist, not a document to be traversed: nothing here
 * needs correct tree semantics, and the alternative is a parser dependency
 * carried for one function. What matters is that the output is stable, bounded,
 * and free of the boilerplate that would otherwise fill the model's context —
 * nav menus, cookie banners, script payloads.
 *
 * The extraction is intentionally lossy in one direction only: it may drop
 * text, never invent it.
 */

/** Elements whose contents are markup or noise, never prose. */
const STRIPPED_ELEMENTS = [
  "script",
  "style",
  "noscript",
  "svg",
  "template",
  "iframe",
  "head",
];

/**
 * Elements whose content is code, so an unclosed tag means "the rest of this
 * document is code" rather than "this tag was a typo".
 *
 * Only these two get the eat-to-end treatment. Applying it to `head` would be
 * a disaster on the many real pages that never close it — a browser implicitly
 * closes `head` at `<body>`, and this pipeline is not a browser.
 */
const CODE_ELEMENTS = ["script", "style"];

/** Tags that imply a line break once the markup is gone. */
const BLOCK_ELEMENTS =
  /<\/?(?:p|div|section|article|header|footer|main|aside|nav|h[1-6]|li|ul|ol|table|tr|br|hr|blockquote|figcaption)\b[^>]*>/gi;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
};

export interface ExtractedPage {
  title: string | null;
  description: string | null;
  text: string;
}

/** Pulls the parts of a page worth showing a model, each already trimmed. */
export function extractPage(html: string): ExtractedPage {
  return {
    title: extractTitle(html),
    description: extractMetaDescription(html),
    text: htmlToText(html),
  };
}

export function htmlToText(html: string): string {
  let output = html.replace(/<!--[\s\S]*?-->/g, " ");

  for (const element of STRIPPED_ELEMENTS) {
    // Self-closing form first, then non-greedy up to the matching close tag.
    output = output.replace(new RegExp(`<${element}\\b[^>]*\\/>`, "gi"), " ");
    output = output.replace(
      new RegExp(`<${element}\\b[^>]*>[\\s\\S]*?<\\/${element}>`, "gi"),
      " ",
    );
  }

  for (const element of CODE_ELEMENTS) {
    // Whatever is left is an unclosed tag: everything after it is code.
    output = output.replace(new RegExp(`<${element}\\b[^>]*>[\\s\\S]*$`, "i"), " ");
  }

  // Any stray opening tag of a stripped element that survived (an unclosed
  // <svg>, say) is dropped as a tag; its contents are left alone.
  for (const element of STRIPPED_ELEMENTS) {
    output = output.replace(new RegExp(`<\\/?${element}\\b[^>]*>`, "gi"), " ");
  }

  output = output.replace(BLOCK_ELEMENTS, "\n");
  output = output.replace(/<[^>]+>/g, " ");
  output = decodeEntities(output);

  return output
    .split("\n")
    .map((line) => line.replace(/[ \t ]+/g, " ").trim())
    .filter((line) => line.length > 0)
    // Two consecutive identical lines is almost always a nav item repeated in
    // a mobile and a desktop menu.
    .filter((line, index, lines) => line !== lines[index - 1])
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractTitle(html: string): string | null {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match?.[1]) return null;
  const title = decodeEntities(match[1]).replace(/\s+/g, " ").trim();
  return title.length > 0 ? title : null;
}

/** Meta description, then OpenGraph description. Both are hand-written summaries. */
export function extractMetaDescription(html: string): string | null {
  const patterns = [
    /<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i,
    /<meta[^>]+content=["']([^"']*)["'][^>]*name=["']description["']/i,
    /<meta[^>]+property=["']og:description["'][^>]*content=["']([^"']*)["']/i,
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (match?.[1]) {
      const value = decodeEntities(match[1]).replace(/\s+/g, " ").trim();
      if (value.length > 0) return value;
    }
  }
  return null;
}

/**
 * Same-origin links whose URL or anchor text suggests a page that describes
 * the business rather than one that transacts with it.
 *
 * The homepage is a slogan; `/about` is where a company explains what it
 * actually does, which is what a personalised opening needs.
 */
export function findInterestingLinks(
  html: string,
  baseUrl: string,
  limit: number,
): string[] {
  const interesting =
    /about|services|what-we-do|our-story|team|solutions|properties|rooms|portfolio|case-stud|pricing/i;

  const found = new Set<string>();
  const base = safeUrl(baseUrl);
  if (!base) return [];

  const anchor = /<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;

  while ((match = anchor.exec(html)) !== null) {
    const href = match[1];
    if (!href) continue;
    if (/^(?:mailto:|tel:|javascript:|data:)/i.test(href)) continue;

    const anchorText = htmlToText(match[2] ?? "");
    if (!interesting.test(href) && !interesting.test(anchorText)) continue;

    const resolved = safeUrl(href, base);
    if (!resolved) continue;
    // Off-site "about us" links point at a parent brand or a directory
    // listing, not at this business.
    if (resolved.host !== base.host) continue;
    if (resolved.pathname === base.pathname) continue;

    resolved.hash = "";
    found.add(resolved.toString());
    if (found.size >= limit) break;
  }

  return [...found];
}

function safeUrl(value: string, base?: URL): URL | null {
  try {
    return base ? new URL(value, base) : new URL(value);
  } catch {
    return null;
  }
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      safeFromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) =>
      safeFromCodePoint(Number.parseInt(dec, 10)),
    )
    .replace(/&([a-z]+);/gi, (whole, name: string) => {
      return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
    });
}

/** An out-of-range code point in hand-written HTML is a typo, not a character. */
function safeFromCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return "";
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

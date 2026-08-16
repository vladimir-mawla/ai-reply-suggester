/**
 * Demo runner: `npm run demo`.
 *
 * Walks a handful of fixtures that each exercise a different path — a clean
 * draft, a deterministic escalation the model would probably have missed, and
 * a legal threat — and prints what a support agent's UI would receive.
 */

import { configFromEnv } from "./config.js";
import { ReplySuggester } from "./suggester.js";
import type { CustomerMessage, ReplySuggestion } from "./types.js";

const FIXTURES: Array<{ label: string; message: CustomerMessage }> = [
  {
    label: "Straightforward complaint",
    message: {
      customerName: "Sarah",
      subject: "My order never arrived",
      body: "I ordered 3 weeks ago and still nothing. This is unacceptable.",
    },
  },
  {
    label: "Billing dispute over the escalation threshold",
    message: {
      customerName: "Marcus",
      subject: "Charged twice for the same order",
      body: "You billed me $340.00 twice for order #88213. I want the duplicate charge refunded today or I'm calling my bank.",
      previousReplies: [
        "Hi Marcus — thanks for reaching out, I'm looking into this now.",
      ],
    },
  },
  {
    label: "Legal threat",
    message: {
      customerName: "Priya",
      subject: "Final notice",
      body: "The stickers arrived damaged and nobody has replied in a week. My attorney will be in touch.",
    },
  },
];

async function main(): Promise<void> {
  if (!process.env["ANTHROPIC_API_KEY"]) {
    console.error(
      "ANTHROPIC_API_KEY is not set. Copy .env.example to .env and fill it in,\n" +
        "or export the key in your shell before running the demo.",
    );
    process.exitCode = 1;
    return;
  }

  const suggester = new ReplySuggester({ config: configFromEnv() });

  for (const fixture of FIXTURES) {
    console.log(`\n${"=".repeat(72)}`);
    console.log(`${fixture.label}: "${fixture.message.subject}"`);
    console.log("=".repeat(72));

    const suggestion = await suggester.suggest(fixture.message);
    printSuggestion(suggestion);
  }
}

function printSuggestion(suggestion: ReplySuggestion): void {
  console.log(`\n${suggestion.draft || "(no draft — degraded)"}\n`);
  console.log(`tone:       ${suggestion.tone}`);
  console.log(`confidence: ${suggestion.confidence}`);
  console.log(
    `escalate:   ${suggestion.escalate}` +
      (suggestion.escalationReasons.length > 0
        ? ` (${suggestion.escalationReasons.join(", ")})`
        : ""),
  );
  console.log(`reasoning:  ${suggestion.reasoning}`);
  console.log(
    `meta:       ${suggestion.meta.attempts} attempt(s), ${suggestion.meta.latencyMs}ms, ` +
      `${suggestion.meta.usage.inputTokens} in / ${suggestion.meta.usage.outputTokens} out` +
      (suggestion.meta.degraded ? ", DEGRADED" : ""),
  );
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

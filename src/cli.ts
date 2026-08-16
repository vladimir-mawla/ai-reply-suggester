/**
 * Demo runner: `npm run demo`.
 *
 * Walks a handful of fixtures that each exercise a different path — a clean
 * draft, a deterministic escalation the model would probably have missed, and
 * a legal threat — and prints what a support agent's UI would receive.
 */

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { configFromEnv } from "./config.js";
import { ReplySuggester } from "./suggester.js";
import type { CustomerMessage, ReplySuggestion } from "./types.js";

/**
 * Loads `.env` into `process.env` if one exists next to package.json.
 *
 * Node does not read `.env` on its own — it has to be asked. This lives in the
 * demo runner rather than in the library because a library should never mutate
 * `process.env` behind its caller's back; an application embedding
 * `ReplySuggester` owns its own configuration loading.
 *
 * The path is resolved relative to this module, not the working directory, so
 * the demo behaves the same regardless of where it is invoked from.
 */
function loadDotEnv(): void {
  const envPath = fileURLToPath(new URL("../.env", import.meta.url));
  if (!existsSync(envPath)) return;

  try {
    process.loadEnvFile(envPath);
  } catch (error) {
    // A malformed .env should say so plainly rather than surface later as a
    // confusing "key is not set".
    console.warn(
      `Could not parse ${envPath}: ${error instanceof Error ? error.message : error}`,
    );
  }
}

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
  loadDotEnv();

  if (!process.env["ANTHROPIC_API_KEY"]) {
    console.error(
      "ANTHROPIC_API_KEY is not set.\n\n" +
        "Either create a .env file in the project root containing:\n" +
        "  ANTHROPIC_API_KEY=sk-ant-...\n" +
        "(copy .env.example as a starting point), or export the key in your shell.",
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

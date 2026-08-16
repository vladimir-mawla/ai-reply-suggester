import { describe, expect, it, vi } from "vitest";

import { RefusalError, SchemaValidationError } from "../src/errors.js";
import type { ModelResult, ReplyModel } from "../src/model.js";
import { ReplySuggester } from "../src/suggester.js";
import type { CustomerMessage, ReplyDraft } from "../src/types.js";

const CLEAN_MESSAGE: CustomerMessage = {
  customerName: "Sarah",
  subject: "My order never arrived",
  body: "I ordered 3 weeks ago and still nothing. This is unacceptable.",
};

function modelResult(draft: Partial<ReplyDraft> = {}): ModelResult {
  return {
    draft: {
      draft: "Hi Sarah — I'm sorry your order hasn't arrived.",
      tone: "empathetic",
      confidence: "high",
      escalate: false,
      reasoning: "Apologised and offered a reshipment.",
      ...draft,
    },
    model: "claude-opus-5",
    usage: { inputTokens: 400, outputTokens: 120, cacheReadInputTokens: 0 },
  };
}

/** A `ReplyModel` driven by a queue of scripted outcomes. */
function fakeModel(outcomes: Array<ModelResult | Error>): ReplyModel {
  const queue = [...outcomes];
  return {
    generate: vi.fn(async () => {
      const next = queue.shift();
      if (next === undefined) throw new Error("fake model ran out of outcomes");
      if (next instanceof Error) throw next;
      return next;
    }),
  };
}

/** Zero backoff and a silent retry hook keep the suite fast and quiet. */
function suggester(model: ReplyModel, maxAttempts = 3): ReplySuggester {
  return new ReplySuggester({
    model,
    onRetry: () => {},
    config: { maxAttempts, baseDelayMs: 0, maxDelayMs: 0 },
  });
}

describe("ReplySuggester.suggest", () => {
  it("returns a validated draft on the first attempt", async () => {
    const suggestion = await suggester(fakeModel([modelResult()])).suggest(
      CLEAN_MESSAGE,
    );

    expect(suggestion.draft).toContain("Sarah");
    expect(suggestion.escalate).toBe(false);
    expect(suggestion.escalationReasons).toEqual([]);
    expect(suggestion.meta).toMatchObject({
      model: "claude-opus-5",
      attempts: 1,
      degraded: false,
    });
  });

  it("retries a malformed generation and reports the attempt count", async () => {
    const model = fakeModel([
      new SchemaValidationError("bad shape"),
      modelResult(),
    ]);

    const suggestion = await suggester(model).suggest(CLEAN_MESSAGE);

    expect(suggestion.meta.attempts).toBe(2);
    expect(suggestion.meta.degraded).toBe(false);
    expect(model.generate).toHaveBeenCalledTimes(2);
  });

  it("degrades instead of throwing once retries are exhausted", async () => {
    const model = fakeModel([
      new SchemaValidationError("bad shape"),
      new SchemaValidationError("bad shape"),
      new SchemaValidationError("bad shape"),
    ]);

    const suggestion = await suggester(model).suggest(CLEAN_MESSAGE);

    expect(suggestion.meta.degraded).toBe(true);
    expect(suggestion.meta.attempts).toBe(3);
    expect(suggestion.draft).toBe("");
    expect(suggestion.confidence).toBe("low");
    expect(suggestion.escalate).toBe(true);
    expect(suggestion.escalationReasons).toContain("generation_failed");
  });

  it("does not retry a refusal", async () => {
    const model = fakeModel([new RefusalError("declined", "cyber")]);

    const suggestion = await suggester(model).suggest(CLEAN_MESSAGE);

    expect(model.generate).toHaveBeenCalledTimes(1);
    expect(suggestion.meta.degraded).toBe(true);
    expect(suggestion.escalate).toBe(true);
  });

  it("overrides the model when a deterministic rule fires", async () => {
    // The model is confident and says no escalation; the message names a lawyer.
    const model = fakeModel([modelResult({ escalate: false, confidence: "high" })]);

    const suggestion = await suggester(model).suggest({
      ...CLEAN_MESSAGE,
      body: "Nobody has replied in a week. My attorney will be in touch.",
    });

    expect(suggestion.escalate).toBe(true);
    expect(suggestion.escalationReasons).toContain("legal_threat");
  });

  it("keeps deterministic reasons on the degraded path", async () => {
    const model = fakeModel([new RefusalError("declined")]);

    const suggestion = await suggester(model).suggest({
      ...CLEAN_MESSAGE,
      body: "My account was hacked and I want my $500 back.",
    });

    expect(suggestion.escalationReasons).toEqual(
      expect.arrayContaining([
        "account_security",
        "high_value_dispute",
        "generation_failed",
      ]),
    );
  });

  it("reports latency from the injected clock", async () => {
    const times = [1_000, 1_450];
    const suggestion = await new ReplySuggester({
      model: fakeModel([modelResult()]),
      onRetry: () => {},
      config: { baseDelayMs: 0, maxDelayMs: 0 },
      now: () => times.shift() ?? 1_450,
    }).suggest(CLEAN_MESSAGE);

    expect(suggestion.meta.latencyMs).toBe(450);
  });
});

import { describe, expect, it } from "vitest";

import {
  applyEscalationPolicy,
  detectEscalationTriggers,
} from "../src/escalation.js";
import type { CustomerMessage, ReplyDraft } from "../src/types.js";

function message(overrides: Partial<CustomerMessage> = {}): CustomerMessage {
  return {
    customerName: "Sarah",
    subject: "My order never arrived",
    body: "I ordered 3 weeks ago and still nothing.",
    ...overrides,
  };
}

function draft(overrides: Partial<ReplyDraft> = {}): ReplyDraft {
  return {
    draft: "Hi Sarah — I'm sorry about the delay.",
    tone: "empathetic",
    confidence: "high",
    escalate: false,
    reasoning: "Apologised and offered a reshipment.",
    ...overrides,
  };
}

describe("detectEscalationTriggers", () => {
  it("returns no reasons for an ordinary complaint", () => {
    expect(detectEscalationTriggers(message())).toEqual([]);
  });

  it.each([
    ["My attorney will be in touch.", "legal_threat"],
    ["I am filing in small claims court.", "legal_threat"],
    ["Someone else logged into my account.", "account_security"],
    ["My account was hacked last night.", "account_security"],
  ])("flags %j as %s", (body, expected) => {
    expect(detectEscalationTriggers(message({ body }))).toContain(expected);
  });

  it("flags a dispute at or above the threshold", () => {
    const reasons = detectEscalationTriggers(
      message({ body: "You charged me $340.00 twice. I want a refund." }),
    );
    expect(reasons).toContain("high_value_dispute");
  });

  it("recognises a refund demand phrased without billing vocabulary", () => {
    const reasons = detectEscalationTriggers(
      message({ body: "My account was hacked and I want my $500 back." }),
    );
    expect(reasons).toContain("high_value_dispute");
  });

  it("leaves a small dispute alone", () => {
    const reasons = detectEscalationTriggers(
      message({ body: "I was charged $12.50 for shipping. Can I get a refund?" }),
    );
    expect(reasons).not.toContain("high_value_dispute");
  });

  it("uses the largest amount mentioned, not the first", () => {
    const reasons = detectEscalationTriggers(
      message({ body: "I was charged $9.99 but the refund should be $250." }),
    );
    expect(reasons).toContain("high_value_dispute");
  });

  it("ignores large amounts with no dispute context", () => {
    const reasons = detectEscalationTriggers(
      message({ body: "I'd like to place a $5,000 order for company swag." }),
    );
    expect(reasons).toEqual([]);
  });

  it("respects a custom threshold", () => {
    const body = "Please refund the $50 charge.";
    expect(
      detectEscalationTriggers(message({ body }), {
        disputeEscalationCents: 25_00,
      }),
    ).toContain("high_value_dispute");
  });

  it("does not escalate on wording from previous agent replies", () => {
    const reasons = detectEscalationTriggers(
      message({ previousReplies: ["I'll check with our legal counsel."] }),
    );
    expect(reasons).toEqual([]);
  });
});

describe("applyEscalationPolicy", () => {
  it("escalates when only the model asks for it", () => {
    const result = applyEscalationPolicy(draft({ escalate: true }), []);
    expect(result).toEqual({
      escalate: true,
      escalationReasons: ["model_judgment"],
    });
  });

  it("escalates on low confidence even when the model says no", () => {
    const result = applyEscalationPolicy(
      draft({ escalate: false, confidence: "low" }),
      [],
    );
    expect(result.escalate).toBe(true);
    expect(result.escalationReasons).toEqual(["low_confidence"]);
  });

  it("cannot be talked down by the model", () => {
    const result = applyEscalationPolicy(draft({ escalate: false }), [
      "legal_threat",
    ]);
    expect(result.escalate).toBe(true);
    expect(result.escalationReasons).toEqual(["legal_threat"]);
  });

  it("merges and deduplicates reasons", () => {
    const result = applyEscalationPolicy(
      draft({ escalate: true, confidence: "low" }),
      ["legal_threat", "account_security"],
    );
    expect(new Set(result.escalationReasons)).toEqual(
      new Set([
        "legal_threat",
        "account_security",
        "model_judgment",
        "low_confidence",
      ]),
    );
  });

  it("does not escalate a confident, clean thread", () => {
    expect(applyEscalationPolicy(draft(), [])).toEqual({
      escalate: false,
      escalationReasons: [],
    });
  });
});

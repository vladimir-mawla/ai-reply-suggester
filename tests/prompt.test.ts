import { describe, expect, it } from "vitest";

import { SYSTEM_PROMPT, buildUserPrompt } from "../src/prompt.js";
import { redact, redactExcerpt } from "../src/redact.js";
import { isUsableDraft } from "../src/schema.js";
import type { ReplyDraft } from "../src/types.js";

describe("buildUserPrompt", () => {
  const base = {
    customerName: "Sarah",
    subject: "My order never arrived",
    body: "I ordered 3 weeks ago and still nothing.",
  };

  it("includes the customer, subject, and body", () => {
    const prompt = buildUserPrompt(base);
    expect(prompt).toContain("<customer_name>Sarah</customer_name>");
    expect(prompt).toContain("<subject>My order never arrived</subject>");
    expect(prompt).toContain("I ordered 3 weeks ago");
  });

  it("omits the thread block when there are no previous replies", () => {
    expect(buildUserPrompt(base)).not.toContain("previous_agent_replies");
    expect(buildUserPrompt({ ...base, previousReplies: [] })).not.toContain(
      "previous_agent_replies",
    );
  });

  it("numbers previous replies oldest first", () => {
    const prompt = buildUserPrompt({
      ...base,
      previousReplies: ["First reply.", "Second reply."],
    });
    expect(prompt).toContain('<reply index="1">\nFirst reply.\n</reply>');
    expect(prompt).toContain('<reply index="2">\nSecond reply.\n</reply>');
  });

  it("keeps volatile content out of the cached system prefix", () => {
    // The system prompt must never absorb per-request data, or the cached
    // prefix is invalidated on every call.
    expect(SYSTEM_PROMPT).not.toContain("Sarah");
    expect(buildUserPrompt(base)).toContain("Sarah");
  });
});

describe("redact", () => {
  it("masks emails, phone numbers, and long digit runs", () => {
    expect(redact("write to sarah@example.com")).toBe("write to [email]");
    expect(redact("call +1 (555) 010-9999")).toBe("call [phone]");
    expect(redact("card 4111111111111111")).toBe("card [number]");
  });

  it("leaves ordinary text and small numbers alone", () => {
    expect(redact("order 8821 is 3 weeks late")).toBe("order 8821 is 3 weeks late");
  });

  it("collapses whitespace and truncates excerpts", () => {
    expect(redactExcerpt("a\n\n  b", 10)).toBe("a b");
    expect(redactExcerpt("x".repeat(50), 10)).toHaveLength(10);
  });
});

describe("isUsableDraft", () => {
  const draft: ReplyDraft = {
    draft: "Hi Sarah.",
    tone: "friendly",
    confidence: "high",
    escalate: false,
    reasoning: "Answered directly.",
  };

  it("accepts a populated draft", () => {
    expect(isUsableDraft(draft)).toBe(true);
  });

  it("rejects schema-valid but empty output", () => {
    expect(isUsableDraft({ ...draft, draft: "   " })).toBe(false);
    expect(isUsableDraft({ ...draft, reasoning: "" })).toBe(false);
  });
});

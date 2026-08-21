import { describe, expect, it } from "vitest";

import { checkDraft, type QualityContext } from "../../src/outreach/generate/quality.js";
import type { OutreachDraft } from "../../src/outreach/generate/schema.js";
import { goodDraft } from "./helpers.js";

const RESEARCH =
  "Beit Zeitoun is a 14-room townhouse hotel in Gemmayzeh. Breakfast is served in the courtyard. Reservations are taken over WhatsApp; there is no booking engine.";

function context(overrides: Partial<QualityContext> = {}): QualityContext {
  return {
    researchCorpus: RESEARCH,
    company: "Beit Zeitoun",
    contactName: "Rana",
    senderName: "Vlad",
    ...overrides,
  };
}

function check(overrides: Partial<OutreachDraft> = {}, ctx = context()): string[] {
  return checkDraft(goodDraft(overrides), ctx);
}

describe("checkDraft", () => {
  it("passes a specific, grounded draft", () => {
    expect(check()).toEqual([]);
  });

  it("rejects the openings that announce a mail merge", () => {
    for (const phrase of [
      "I hope this email finds you well.",
      "I came across your website and liked what I saw.",
      "My name is Vlad and I build automations.",
      "Just reaching out about your booking flow.",
    ]) {
      expect(check({ opening: phrase }).join(" ")).toMatch(/mass-mailed/);
    }
  });

  it("requires the call to action to be a question", () => {
    expect(check({ cta: "Let me know if you are interested." }).join(" ")).toMatch(
      /question mark/,
    );
  });

  it("rejects a call to action that asks for a meeting", () => {
    expect(check({ cta: "Can we book a call this week?" }).join(" ")).toMatch(/book a call/);
  });

  it("catches a surviving merge field", () => {
    expect(check({ pitch: "I helped [CLIENT] cut their admin time." }).join(" ")).toMatch(
      /placeholder/,
    );
  });

  it("catches spam trigger phrases anywhere in the email", () => {
    expect(check({ subject: "act now on your bookings" }).join(" ")).toMatch(/spam-filter/);
  });

  it("rejects a subject that shouts or fakes a reply", () => {
    expect(check({ subject: "RE: your booking system" }).join(" ")).toMatch(/fakes a reply/);
    expect(check({ subject: "URGENT BOOKING SYSTEM NOTICE" }).join(" ")).toMatch(/capitals/);
  });

  it("holds each part to its own length limit", () => {
    const long = "word ".repeat(120).trim();
    expect(check({ pitch: long }).join(" ")).toMatch(/pitch is \d+ words/);
  });

  it("stops the sender introducing themselves in the opening", () => {
    expect(
      check({ opening: "Vlad here — your courtyard breakfast caught my eye." }).join(" "),
    ).toMatch(/introduces the sender/);
  });
});

describe("grounding", () => {
  it("rejects a basis that does not appear in the research", () => {
    const violations = check({
      basis: "their recent Series B funding round led by Sequoia Capital",
    });
    expect(violations.join(" ")).toMatch(/does not appear in the research/);
  });

  it("accepts a paraphrase of something that is in the research", () => {
    expect(check({ basis: "reservations arriving through WhatsApp, no booking engine" })).toEqual(
      [],
    );
  });

  it("rejects a basis too vague to check", () => {
    expect(check({ basis: "their site" }).join(" ")).toMatch(/too vague/);
  });

  it("says so when the basis is missing entirely", () => {
    expect(check({ basis: "" }).join(" ")).toMatch(/State, in `basis`/);
  });

  it("does not fail grounding when there is no research to ground against", () => {
    const violations = check(
      { basis: "anything at all here really" },
      context({ researchCorpus: "", company: "", contactName: null }),
    );
    expect(violations).toEqual([]);
  });
});

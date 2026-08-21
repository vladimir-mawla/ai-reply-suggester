import { describe, expect, it } from "vitest";

import type { Store } from "../../src/outreach/db/store.js";
import { ConfigurationError, GenerationFailedError } from "../../src/outreach/errors.js";
import { buildSystemPrompt, greeting } from "../../src/outreach/generate/prompt.js";
import { DraftService } from "../../src/outreach/generate/service.js";
import { FakeModel, goodDraft, readyStore } from "./helpers.js";

const RESEARCH =
  "Beit Zeitoun is a 14-room townhouse hotel in Gemmayzeh. Breakfast is served in the courtyard. Reservations are taken over WhatsApp; there is no booking engine.";

function leadWithResearch(store: Store) {
  const { lead } = store.leads.add({
    company: "Beit Zeitoun",
    contactName: "Rana Haddad",
    email: "rana@example.com",
    website: "https://beitzeitoun.example",
    niche: "boutique hotels",
  });
  store.research.add({
    leadId: lead.id,
    source: "website",
    raw: RESEARCH,
    fetchedUrl: "https://beitzeitoun.example",
    ok: true,
  });
  // What the research service does after a successful fetch.
  store.leads.advance(lead.id, "researched");
  return lead;
}

const fastRetries = { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 };

describe("DraftService", () => {
  it("stores a draft, assembles the body, and moves the lead to drafted", async () => {
    const store = readyStore();
    const lead = leadWithResearch(store);
    const service = new DraftService(store, new FakeModel([goodDraft()]), { config: fastRetries });

    const { email, meta } = await service.draftInitial(lead);

    expect(meta.attempts).toBe(1);
    expect(email.status).toBe("draft");
    expect(email.body).toContain("Hi Rana,");
    expect(email.body).toContain("courtyard");
    expect(email.body.trimEnd().endsWith("— Vlad")).toBe(true);
    expect(store.leads.get(lead.id)?.status).toBe("drafted");
  });

  it("retries a draft that fails a check, quoting the failure into the next prompt", async () => {
    const store = readyStore();
    const lead = leadWithResearch(store);

    const model = new FakeModel([
      goodDraft({ opening: "I hope this email finds you well, and that business is good." }),
      goodDraft(),
    ]);
    const service = new DraftService(store, model, { config: fastRetries });

    const { meta } = await service.draftInitial(lead);

    expect(meta.attempts).toBe(2);
    expect(meta.correctedViolations.join(" ")).toMatch(/mass-mailed/);
    // The second prompt has to carry the correction, or the retry is a coin flip.
    expect(model.prompts[1]?.user).toMatch(/previous attempt was rejected/);
    expect(model.prompts[1]?.user).toMatch(/mass-mailed/);
  });

  it("keeps the system prompt byte-identical across attempts, so the cache holds", async () => {
    const store = readyStore();
    const lead = leadWithResearch(store);

    const model = new FakeModel([goodDraft({ cta: "Let me know." }), goodDraft()]);
    await new DraftService(store, model, { config: fastRetries }).draftInitial(lead);

    expect(model.prompts[0]?.system).toBe(model.prompts[1]?.system);
  });

  it("gives up after the attempt budget and stores nothing", async () => {
    const store = readyStore();
    const lead = leadWithResearch(store);

    const ungrounded = goodDraft({ basis: "their Series B funding round led by Sequoia" });
    const service = new DraftService(store, new FakeModel([ungrounded]), { config: fastRetries });

    await expect(service.draftInitial(lead)).rejects.toBeInstanceOf(GenerationFailedError);
    expect(store.emails.listForLead(lead.id)).toHaveLength(0);
    expect(store.leads.get(lead.id)?.status).toBe("researched");
  });

  it("refuses to write anything while the sender profile is a placeholder", async () => {
    const store = readyStore();
    store.settings.save({
      senderProfile: { ...store.settings.get().senderProfile, name: "Your Name" },
    });
    const lead = leadWithResearch(store);

    await expect(
      new DraftService(store, new FakeModel([goodDraft()])).draftInitial(lead),
    ).rejects.toBeInstanceOf(ConfigurationError);
  });

  it("refuses a lead with neither research nor notes", async () => {
    const store = readyStore();
    const { lead } = store.leads.add({ company: "Unknown", email: "who@example.com" });

    await expect(
      new DraftService(store, new FakeModel([goodDraft()])).draftInitial(lead),
    ).rejects.toThrow(/no usable research and no notes/);
  });

  it("writes from operator notes when the website could not be read", async () => {
    const store = readyStore();
    const { lead } = store.leads.add({
      company: "Cedar Ridge",
      email: "sam@example.com",
      notes: "Three mountain guesthouses in the Chouf; confirmations sent by hand.",
    });
    store.research.add({
      leadId: lead.id,
      source: "website",
      raw: "cedar.example responded 403",
      fetchedUrl: null,
      ok: false,
    });

    const draft = goodDraft({
      opening: "Three guesthouses in the Chouf and confirmations still going out by hand.",
      basis: "three mountain guesthouses in the Chouf, confirmations sent by hand",
    });

    const { email } = await new DraftService(store, new FakeModel([draft]), {
      config: fastRetries,
    }).draftInitial(lead);

    expect(email.status).toBe("draft");
  });

  it("does not overwrite an email that has already been approved", async () => {
    const store = readyStore();
    const lead = leadWithResearch(store);
    const service = new DraftService(store, new FakeModel([goodDraft()]), { config: fastRetries });

    const { email } = await service.draftInitial(lead);
    store.emails.approve(email.id);

    await expect(service.draftInitial(lead)).rejects.toBeInstanceOf(ConfigurationError);
  });

  it("refuses a follow-up for a lead who has already replied", async () => {
    const store = readyStore();
    const lead = leadWithResearch(store);
    const service = new DraftService(store, new FakeModel([goodDraft()]), { config: fastRetries });

    const { email } = await service.draftInitial(lead);
    store.emails.approve(email.id);
    store.emails.markSent(email.id, "p-1");
    store.emails.recordEngagement(email.id, "replied");

    await expect(service.draftFollowUp(lead, "followup_1")).rejects.toThrow(/already replied/);
  });
});

describe("prompt assembly", () => {
  it("greets by first name, and neutrally when there is no name", () => {
    const store = readyStore();
    const { lead } = store.leads.add({
      company: "Beit",
      contactName: "Rana Haddad",
      email: "a@example.com",
    });
    expect(greeting(lead)).toBe("Hi Rana,");
    expect(greeting({ ...lead, contactName: null })).toBe("Hello,");
  });

  it("puts the CV in the system prompt, where it can be cached", () => {
    const store = readyStore();
    store.settings.save({
      senderProfile: { ...store.settings.get().senderProfile, cvText: "SENTINEL CV CONTENT" },
    });

    expect(buildSystemPrompt(store.settings.get())).toContain("SENTINEL CV CONTENT");
  });
});

import { describe, expect, it } from "vitest";

import type { Store } from "../../src/outreach/db/store.js";
import { EngagementService } from "../../src/outreach/engagement.js";
import { FollowUpService } from "../../src/outreach/followup.js";
import { DraftService } from "../../src/outreach/generate/service.js";
import type { EmailKind } from "../../src/outreach/domain/types.js";
import { FakeModel, FakeNotifier, daysAgoIso, goodDraft, readyStore } from "./helpers.js";

const PARTS = { subject: "s", opening: "o", pitch: "p", cta: "c?", basis: "b" };

/** A lead with research and one email of `kind`, sent `daysAgo` days ago. */
function sentLead(
  store: Store,
  options: { kind?: EmailKind; daysAgo: number; opened: boolean; company?: string },
) {
  const company = options.company ?? "Beit Zeitoun";
  const { lead } = store.leads.add({
    company,
    contactName: "Rana",
    email: `${company.replace(/\W/g, "").toLowerCase()}@example.com`,
  });

  store.research.add({
    leadId: lead.id,
    source: "website",
    raw: "Breakfast is served in the courtyard. Reservations are taken over WhatsApp.",
    fetchedUrl: null,
    ok: true,
  });

  const email = store.emails.create(lead.id, options.kind ?? "initial", PARTS, "body");
  store.emails.approve(email.id);
  store.emails.markSent(email.id, `p-${email.id}`);

  const sentAt = daysAgoIso(options.daysAgo);
  store.db.prepare("UPDATE emails SET sent_at = ? WHERE id = ?").run(sentAt, email.id);
  if (options.opened) store.emails.recordEngagement(email.id, "opened", sentAt);
  store.leads.advance(lead.id, options.opened ? "opened" : "sent");

  return { lead, email: store.emails.require(email.id) };
}

function services(store: Store) {
  const notifier = new FakeNotifier();
  const drafts = new DraftService(store, new FakeModel([goodDraft()]), {
    config: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
  });
  return {
    notifier,
    drafts,
    followUps: new FollowUpService(store, drafts, notifier),
    engagement: new EngagementService(store, notifier),
  };
}

describe("FollowUpService", () => {
  it("waits out the delay before anything is due", async () => {
    const store = readyStore();
    sentLead(store, { daysAgo: 1, opened: true });

    const summary = await services(store).followUps.draftDue();
    expect(summary.due).toBe(0);
  });

  it("drafts a follow-up once the delay has passed and they opened it", async () => {
    const store = readyStore();
    const { lead } = sentLead(store, { daysAgo: 4, opened: true });

    const summary = await services(store).followUps.draftDue();

    expect(summary.drafted).toBe(1);
    const followUp = store.emails.forLeadAndKind(lead.id, "followup_1");
    // Drafted, never sent: a follow-up goes through the same review gate.
    expect(followUp?.status).toBe("draft");
  });

  it("leaves unopened emails alone while the setting says to", async () => {
    const store = readyStore();
    sentLead(store, { daysAgo: 4, opened: false });

    expect((await services(store).followUps.draftDue()).due).toBe(0);
  });

  it("follows up regardless of opens when the operator turns that off", async () => {
    const store = readyStore();
    store.settings.save({ followUpRequiresOpen: false });
    sentLead(store, { daysAgo: 4, opened: false });

    expect((await services(store).followUps.draftDue()).drafted).toBe(1);
  });

  it("never writes a third follow-up", async () => {
    const store = readyStore();
    const { lead } = sentLead(store, { kind: "followup_2", daysAgo: 9, opened: true });

    const summary = await services(store).followUps.draftDue();

    expect(summary.due).toBe(0);
    expect(store.emails.listForLead(lead.id)).toHaveLength(1);
  });

  it("closes a lead that went through the whole sequence in silence", async () => {
    const store = readyStore();
    const { lead } = sentLead(store, { kind: "followup_2", daysAgo: 9, opened: true });

    const summary = await services(store).followUps.draftDue();

    expect(summary.closed).toBe(1);
    expect(store.leads.get(lead.id)?.status).toBe("closed");
  });

  it("does not re-offer a lead whose follow-up the operator discarded", async () => {
    const store = readyStore();
    const { lead } = sentLead(store, { daysAgo: 4, opened: true });
    const { followUps } = services(store);

    await followUps.draftDue();
    const drafted = store.emails.forLeadAndKind(lead.id, "followup_1");
    store.emails.discard(drafted!.id);

    expect((await followUps.draftDue()).due).toBe(0);
  });

  it("respects a maxFollowUps of zero", async () => {
    const store = readyStore();
    store.settings.save({ maxFollowUps: 0 });
    sentLead(store, { daysAgo: 4, opened: true });

    expect((await services(store).followUps.draftDue()).due).toBe(0);
  });
});

describe("EngagementService", () => {
  it("records a reply, notifies a human, and does not answer it", async () => {
    const store = readyStore();
    const { lead, email } = sentLead(store, { daysAgo: 4, opened: true });
    const { engagement, notifier } = services(store);

    const outcome = await engagement.record({
      kind: "replied",
      providerMessageId: email.providerMessageId,
      email: null,
      occurredAt: new Date().toISOString(),
      detail: "Interesting — what would this cost?",
    });

    expect(outcome.firstTime).toBe(true);
    expect(store.leads.get(lead.id)?.status).toBe("replied");
    expect(notifier.notifications[0]?.kind).toBe("reply");
    expect(notifier.notifications[0]?.body).toContain("will not");
    // Nothing was queued in response: replies are a human's job.
    expect(store.emails.list({ status: "draft" })).toHaveLength(0);
  });

  it("cancels an approved follow-up the moment the lead replies", async () => {
    const store = readyStore();
    const { lead, email } = sentLead(store, { daysAgo: 4, opened: true });
    const { engagement, followUps } = services(store);

    await followUps.draftDue();
    const followUp = store.emails.forLeadAndKind(lead.id, "followup_1")!;
    store.emails.approve(followUp.id);

    const outcome = await engagement.record({
      kind: "replied",
      providerMessageId: email.providerMessageId,
      email: null,
      occurredAt: new Date().toISOString(),
    });

    expect(outcome.cancelled).toBe(1);
    expect(store.emails.get(followUp.id)?.status).toBe("discarded");
  });

  it("matches an event by recipient address when the provider sends no id", async () => {
    const store = readyStore();
    const { lead } = sentLead(store, { daysAgo: 4, opened: false });

    const outcome = await services(store).engagement.record({
      kind: "replied",
      providerMessageId: null,
      email: lead.email.toUpperCase(),
      occurredAt: new Date().toISOString(),
    });

    expect(outcome.matched).toBe(true);
  });

  it("ignores a re-delivered webhook rather than notifying twice", async () => {
    const store = readyStore();
    const { email } = sentLead(store, { daysAgo: 4, opened: true });
    const { engagement, notifier } = services(store);

    const event = {
      kind: "replied" as const,
      providerMessageId: email.providerMessageId,
      email: null,
      occurredAt: new Date().toISOString(),
    };

    await engagement.record(event);
    await engagement.record(event);

    expect(notifier.notifications).toHaveLength(1);
  });

  it("closes a lead whose address bounced", async () => {
    const store = readyStore();
    const { lead, email } = sentLead(store, { daysAgo: 1, opened: false });

    await services(store).engagement.record({
      kind: "bounced",
      providerMessageId: email.providerMessageId,
      email: null,
      occurredAt: new Date().toISOString(),
    });

    expect(store.leads.get(lead.id)?.status).toBe("closed");
  });

  it("records an unmatched event without inventing a lead for it", async () => {
    const store = readyStore();

    const outcome = await services(store).engagement.record({
      kind: "opened",
      providerMessageId: "unknown-id",
      email: "stranger@example.com",
      occurredAt: new Date().toISOString(),
    });

    expect(outcome.matched).toBe(false);
    expect(store.leads.count()).toBe(0);
  });
});

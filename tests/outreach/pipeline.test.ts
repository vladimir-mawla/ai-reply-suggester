import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { EngagementService } from "../../src/outreach/engagement.js";
import { DraftService } from "../../src/outreach/generate/service.js";
import { importCsv } from "../../src/outreach/csv.js";
import type { Lead } from "../../src/outreach/domain/types.js";
import type { ResearchProvider, ResearchResult } from "../../src/outreach/research/port.js";
import { ResearchService } from "../../src/outreach/research/service.js";
import { DryRunSender } from "../../src/outreach/send/dryRun.js";
import { SendQueue } from "../../src/outreach/send/queue.js";
import { FakeModel, FakeNotifier, goodDraft, readyStore } from "./helpers.js";

/** Stands in for the website scraper: canned research, no network. */
class StubResearch implements ResearchProvider {
  readonly source = "website" as const;
  canResearch(lead: Lead): boolean {
    return lead.website !== null;
  }
  async research(lead: Lead): Promise<ResearchResult> {
    return {
      source: "website",
      ok: true,
      raw: `${lead.company} serves breakfast in the courtyard and takes reservations over WhatsApp.`,
      fetchedUrl: lead.website,
    };
  }
}

let outbox: string | null = null;

afterEach(() => {
  if (outbox) rmSync(outbox, { recursive: true, force: true });
  outbox = null;
});

describe("the whole pipeline", () => {
  it("carries a CSV row through research, drafting, review, sending and a reply", async () => {
    const store = readyStore();
    store.settings.save({ dailySendLimit: 5, sendSpacingSeconds: 0 });
    outbox = mkdtempSync(join(tmpdir(), "outreach-test-"));

    // 1. Import.
    const parsed = importCsv(
      "Business Name,Work Email,Contact Person,Website\nBeit Zeitoun,rana@example.com,Rana Haddad,beitzeitoun.example\n",
    );
    expect(store.leads.addMany(parsed.leads).inserted).toBe(1);
    const lead = store.leads.byEmail("rana@example.com")!;

    // 2. Research.
    const research = new ResearchService(store, [new StubResearch()]);
    expect((await research.researchPending()).succeeded).toBe(1);
    expect(store.leads.get(lead.id)?.status).toBe("researched");

    // 3. Draft.
    const drafts = new DraftService(store, new FakeModel([goodDraft()]), {
      config: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
    });
    expect((await drafts.draftPending()).drafted).toBe(1);

    const draft = store.emails.forLeadAndKind(lead.id, "initial")!;
    expect(draft.status).toBe("draft");

    // 4. Nothing sends before a human approves it.
    const sender = new DryRunSender({ outboxDir: outbox, fromAddress: "vlad@example.com" });
    const queue = new SendQueue(store, sender, { sleep: async () => {} });

    expect((await queue.run()).stoppedBecause).toBe("nothing-approved");
    expect(readdirSync(outbox)).toHaveLength(0);

    // 5. Review and approve.
    store.emails.edit(draft.id, { subject: "your courtyard breakfast" });
    store.emails.approve(draft.id);

    // 6. Send.
    const sendSummary = await queue.run();
    expect(sendSummary.sent).toBe(1);
    expect(store.leads.get(lead.id)?.status).toBe("sent");

    const files = readdirSync(outbox);
    expect(files).toHaveLength(1);
    const message = readFileSync(join(outbox, files[0] as string), "utf8");
    expect(message).toContain("To: Rana Haddad <rana@example.com>");
    expect(message).toContain("Subject: your courtyard breakfast");
    expect(message).toContain("Hi Rana,");

    // 7. They reply.
    const notifier = new FakeNotifier();
    const outcome = await new EngagementService(store, notifier).record({
      kind: "replied",
      providerMessageId: store.emails.get(draft.id)?.providerMessageId ?? null,
      email: null,
      occurredAt: new Date().toISOString(),
      detail: "What would this cost?",
    });

    expect(outcome.firstTime).toBe(true);
    expect(store.leads.get(lead.id)?.status).toBe("replied");
    expect(notifier.notifications).toHaveLength(1);

    // 8. Nothing further is queued: the human takes over here.
    expect(store.emails.list({ status: "draft" })).toHaveLength(0);
    expect(store.emails.list({ status: "approved" })).toHaveLength(0);
  });

  it("encodes a non-ASCII name in the message headers", async () => {
    const store = readyStore();
    store.settings.save({ sendSpacingSeconds: 0 });
    outbox = mkdtempSync(join(tmpdir(), "outreach-test-"));

    const { lead } = store.leads.add({
      company: "Hôtel Béroé",
      contactName: "Zoë Nasr",
      email: "zoe@example.com",
    });
    const email = store.emails.create(
      lead.id,
      "initial",
      { subject: "café service", opening: "o", pitch: "p", cta: "c?", basis: "b" },
      "Hi Zoë,\n\nbody",
    );
    store.emails.approve(email.id);

    await new SendQueue(store, new DryRunSender({ outboxDir: outbox }), {
      sleep: async () => {},
    }).run();

    const files = readdirSync(outbox);
    const message = readFileSync(join(outbox, files[0] as string), "utf8");

    expect(message).toContain("=?UTF-8?B?");
    // The body is 8-bit UTF-8, so it stays readable as written.
    expect(message).toContain("Hi Zoë,");
  });

  it("keeps a research failure visible instead of silently skipping the lead", async () => {
    const store = readyStore();
    store.leads.add({ company: "No Site", email: "nosite@example.com" });

    const summary = await new ResearchService(store, [new StubResearch()]).researchPending();

    expect(summary.failed).toBe(1);
    const lead = store.leads.byEmail("nosite@example.com")!;
    expect(store.research.latest(lead.id)?.ok).toBe(false);
    expect(store.research.latest(lead.id)?.raw).toMatch(/No provider can research/);
  });
});

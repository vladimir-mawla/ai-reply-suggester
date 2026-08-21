import { describe, expect, it, vi } from "vitest";

import type { Store } from "../../src/outreach/db/store.js";
import { SendFailedError } from "../../src/outreach/errors.js";
import { SendQueue } from "../../src/outreach/send/queue.js";
import { FakeSender, readyStore } from "./helpers.js";

const PARTS = { subject: "s", opening: "o", pitch: "p", cta: "c?", basis: "b" };

/** Adds `count` leads, each with an approved first email. */
function approvedEmails(store: Store, count: number): number[] {
  return Array.from({ length: count }, (_, index) => {
    const { lead } = store.leads.add({
      company: `Company ${index}`,
      email: `lead${index}@example.com`,
    });
    const email = store.emails.create(lead.id, "initial", PARTS, `body ${index}`);
    store.emails.approve(email.id);
    return email.id;
  });
}

const noSleep = async (): Promise<void> => {};

describe("SendQueue", () => {
  it("stops at the daily limit and stays stopped on a second run", async () => {
    const store = readyStore();
    store.settings.save({ dailySendLimit: 3, sendSpacingSeconds: 0 });
    approvedEmails(store, 10);

    const sender = new FakeSender();
    const queue = new SendQueue(store, sender, { sleep: noSleep });

    const first = await queue.run();
    expect(first.sent).toBe(3);

    // The limit is per day, not per run — running again must send nothing.
    const second = await queue.run();
    expect(second.sent).toBe(0);
    expect(second.stoppedBecause).toBe("daily-limit-reached");
    expect(sender.sent).toHaveLength(3);
  });

  it("cannot be widened past the daily limit by a bigger --limit", async () => {
    const store = readyStore();
    store.settings.save({ dailySendLimit: 2, sendSpacingSeconds: 0 });
    approvedEmails(store, 10);

    const queue = new SendQueue(store, new FakeSender(), { sleep: noSleep });
    const summary = await queue.run({ limit: 50 });

    expect(summary.sent).toBe(2);
  });

  it("never sends a draft that was not approved", async () => {
    const store = readyStore();
    store.settings.save({ sendSpacingSeconds: 0 });

    const { lead } = store.leads.add({ company: "Unapproved", email: "no@example.com" });
    store.emails.create(lead.id, "initial", PARTS, "body");

    const sender = new FakeSender();
    const summary = await new SendQueue(store, sender, { sleep: noSleep }).run();

    expect(summary.stoppedBecause).toBe("nothing-approved");
    expect(sender.sent).toHaveLength(0);
  });

  it("re-checks approval between sends, so un-approving mid-run works", async () => {
    const store = readyStore();
    store.settings.save({ dailySendLimit: 10, sendSpacingSeconds: 60 });
    const ids = approvedEmails(store, 3);

    const sender = new FakeSender();
    // The operator un-approves the third email during the gap after the first.
    const sleep = vi.fn(async () => {
      store.emails.unapprove(ids[2] as number);
    });

    const summary = await new SendQueue(store, sender, { sleep }).run();

    expect(summary.sent).toBe(2);
    expect(sender.sent.map((message) => message.emailId)).toEqual([ids[0], ids[1]]);
  });

  it("spaces sends without pausing before the first one", async () => {
    const store = readyStore();
    store.settings.save({ dailySendLimit: 10, sendSpacingSeconds: 30 });
    approvedEmails(store, 3);

    const sleep = vi.fn(async () => {});
    await new SendQueue(store, new FakeSender(), { sleep }).run();

    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(30_000);
  });

  it("returns a retryable failure to approved, and a permanent one to failed", async () => {
    const store = readyStore();
    store.settings.save({ dailySendLimit: 10, sendSpacingSeconds: 0 });
    const [transient, permanent] = approvedEmails(store, 2) as [number, number];

    const sender = new FakeSender(false, (message) =>
      message.emailId === transient
        ? new SendFailedError("provider had a moment", true)
        : new SendFailedError("mailbox does not exist", false),
    );

    const summary = await new SendQueue(store, sender, { sleep: noSleep }).run();

    expect(summary.failed).toBe(2);
    // Still approved: the human sign-off is valid, the network was not.
    expect(store.emails.get(transient)?.status).toBe("approved");
    expect(store.emails.get(permanent)?.status).toBe("failed");
  });

  it("abandons the run after three consecutive failures", async () => {
    const store = readyStore();
    store.settings.save({ dailySendLimit: 20, sendSpacingSeconds: 0 });
    approvedEmails(store, 10);

    const sender = new FakeSender(false, () => new SendFailedError("provider down", true));
    const summary = await new SendQueue(store, sender, { sleep: noSleep }).run();

    expect(summary.failed).toBe(3);
    expect(summary.stoppedBecause).toBe("too-many-failures");
  });

  it("moves the lead forward and records the send", async () => {
    const store = readyStore();
    store.settings.save({ dailySendLimit: 5, sendSpacingSeconds: 0 });
    const [id] = approvedEmails(store, 1) as [number];

    await new SendQueue(store, new FakeSender(), { sleep: noSleep }).run();

    const email = store.emails.get(id);
    expect(email?.status).toBe("sent");
    expect(email?.sentAt).not.toBeNull();
    expect(email?.providerMessageId).toBe(`fake-${id}`);
    expect(store.leads.get(email!.leadId)?.status).toBe("sent");
  });

  it("skips leads the operator has closed or discarded", async () => {
    const store = readyStore();
    store.settings.save({ dailySendLimit: 5, sendSpacingSeconds: 0 });
    const [id] = approvedEmails(store, 1) as [number];
    store.leads.setStatus(store.emails.get(id)!.leadId, "discarded");

    const sender = new FakeSender();
    await new SendQueue(store, sender, { sleep: noSleep }).run();

    expect(sender.sent).toHaveLength(0);
  });
});

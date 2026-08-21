import { describe, expect, it } from "vitest";

import { Store } from "../../src/outreach/db/store.js";
import { advanceStatus } from "../../src/outreach/domain/status.js";
import { readyStore } from "./helpers.js";

describe("leads", () => {
  it("treats addresses as case-insensitive and reports the duplicate", () => {
    const store = Store.memory();
    store.leads.add({ company: "Beit", email: "GM@Beit.example" });

    const second = store.leads.add({ company: "Beit again", email: "gm@beit.example" });

    expect(second.duplicate).toBe(true);
    expect(store.leads.count()).toBe(1);
    // The first record wins; a re-import must not rewrite what is there.
    expect(second.lead.company).toBe("Beit");
  });

  it("adds a scheme to a bare domain so the site can actually be fetched", () => {
    const store = Store.memory();
    const { lead } = store.leads.add({
      company: "Cedar",
      email: "a@cedar.example",
      website: "cedar.example",
    });
    expect(lead.website).toBe("https://cedar.example");
  });

  it("leaves an existing scheme alone", () => {
    const store = Store.memory();
    const { lead } = store.leads.add({
      company: "Cedar",
      email: "b@cedar.example",
      website: "http://cedar.example/about",
    });
    expect(lead.website).toBe("http://cedar.example/about");
  });

  it("reports invalid rows on import without aborting the batch", () => {
    const store = Store.memory();
    const summary = store.leads.addMany([
      { company: "Good", email: "good@x.example" },
      { company: "Bad", email: "not-an-email" },
      { company: "", email: "nameless@x.example" },
    ]);

    expect(summary.inserted).toBe(1);
    expect(summary.invalid).toHaveLength(2);
    expect(summary.invalid[0]?.reason).toContain("not an email");
  });

  it("does not let LIKE wildcards in a search widen the results", () => {
    const store = Store.memory();
    store.leads.add({ company: "Beit", email: "a@x.example" });

    expect(store.leads.list({ search: "%" })).toHaveLength(0);
    expect(store.leads.list({ search: "Bei" })).toHaveLength(1);
  });
});

describe("status", () => {
  it("never moves a lead backwards on a late event", () => {
    expect(advanceStatus("replied", "opened")).toBe("replied");
    expect(advanceStatus("sent", "opened")).toBe("opened");
  });

  it("keeps terminal states terminal", () => {
    expect(advanceStatus("discarded", "replied")).toBe("discarded");
    expect(advanceStatus("closed", "opened")).toBe("closed");
  });

  it("applies the same rule through the repository", () => {
    const store = Store.memory();
    const { lead } = store.leads.add({ company: "Beit", email: "a@x.example" });

    store.leads.advance(lead.id, "replied");
    expect(store.leads.advance(lead.id, "opened")).toBe("replied");
  });

  it("lets an operator reopen a lead they discarded", () => {
    const store = Store.memory();
    const { lead } = store.leads.add({ company: "Beit", email: "a@x.example" });

    store.leads.setStatus(lead.id, "discarded");
    store.leads.setStatus(lead.id, "new");

    expect(store.leads.get(lead.id)?.status).toBe("new");
  });
});

describe("emails", () => {
  const parts = {
    subject: "s",
    opening: "o",
    pitch: "p",
    cta: "c?",
    basis: "b",
  };

  it("overwrites a draft on regeneration but refuses to overwrite an approved email", () => {
    const store = Store.memory();
    const { lead } = store.leads.add({ company: "Beit", email: "a@x.example" });

    const first = store.emails.create(lead.id, "initial", parts, "body one");
    const second = store.emails.create(lead.id, "initial", { ...parts, subject: "s2" }, "body two");
    expect(second.id).toBe(first.id);
    expect(second.subject).toBe("s2");

    store.emails.approve(second.id);
    expect(() => store.emails.create(lead.id, "initial", parts, "body three")).toThrow(/approved/);
  });

  it("clears approval when the text is edited", () => {
    const store = Store.memory();
    const { lead } = store.leads.add({ company: "Beit", email: "a@x.example" });
    const email = store.emails.create(lead.id, "initial", parts, "body");

    store.emails.approve(email.id);
    const edited = store.emails.edit(email.id, { body: "different body" });

    expect(edited.status).toBe("draft");
    expect(edited.approvedAt).toBeNull();
    expect(edited.edited).toBe(true);
  });

  it("freezes a sent email", () => {
    const store = Store.memory();
    const { lead } = store.leads.add({ company: "Beit", email: "a@x.example" });
    const email = store.emails.create(lead.id, "initial", parts, "body");

    store.emails.approve(email.id);
    store.emails.markSent(email.id, "provider-1");

    expect(() => store.emails.edit(email.id, { body: "rewrite history" })).toThrow(/no longer/);
    expect(() => store.emails.discard(email.id)).toThrow(/already/);
  });

  it("stamps engagement once and only once", () => {
    const store = Store.memory();
    const { lead } = store.leads.add({ company: "Beit", email: "a@x.example" });
    const email = store.emails.create(lead.id, "initial", parts, "body");
    store.emails.approve(email.id);
    store.emails.markSent(email.id, "provider-1");

    expect(store.emails.recordEngagement(email.id, "opened", "2026-01-01T00:00:00.000Z")).toBe(true);
    expect(store.emails.recordEngagement(email.id, "opened", "2026-01-02T00:00:00.000Z")).toBe(false);
    expect(store.emails.get(email.id)?.openedAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("returns approved emails oldest-approved first", () => {
    const store = readyStore();
    const ids = ["a", "b", "c"].map((key) => {
      const { lead } = store.leads.add({ company: key, email: `${key}@x.example` });
      return store.emails.create(lead.id, "initial", parts, "body").id;
    });

    // Approve out of creation order, with distinct timestamps — a batch
    // approved in the same millisecond falls back to id order, which says
    // nothing about whether the ORDER BY is right.
    const order = [ids[1], ids[2], ids[0]] as number[];
    order.forEach((id, index) => {
      store.emails.approve(id);
      store.db
        .prepare("UPDATE emails SET approved_at = ? WHERE id = ?")
        .run(`2026-01-0${index + 1}T00:00:00.000Z`, id);
    });

    expect(store.emails.readyToSend(10).map((row) => row.email.id)).toEqual([
      ids[1],
      ids[2],
      ids[0],
    ]);
  });
});

import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { buildPipeline } from "../../src/outreach/app.js";
import { createDashboardServer } from "../../src/outreach/server/server.js";
import { normaliseEventKind } from "../../src/outreach/server/server.js";
import { readyStore } from "./helpers.js";

let running: Server | null = null;

/** Starts the dashboard on an ephemeral port against an in-memory store. */
async function start(options: { token?: string } = {}) {
  const store = readyStore();
  const pipeline = buildPipeline({ store, env: {} });
  const server = createDashboardServer({ pipeline, token: options.token });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  running = server;

  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  const call = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (options.token) headers.set("x-outreach-token", options.token);
    if (init.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const response = await fetch(`${base}${path}`, { ...init, headers });
    return { status: response.status, body: await response.json().catch(() => null) };
  };

  return { store, pipeline, base, call };
}

afterEach(async () => {
  if (running) await new Promise<void>((resolve) => running!.close(() => resolve()));
  running = null;
});

describe("dashboard API", () => {
  it("serves the review page", async () => {
    const { base } = await start();
    const response = await fetch(base);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toContain("<title>Outreach</title>");
  });

  it("refuses every API route without the token, and accepts it with", async () => {
    const { base, call } = await start({ token: "s3cret" });

    expect((await fetch(`${base}/api/stats`)).status).toBe(401);
    expect((await call("/api/stats")).status).toBe(200);
  });

  it("adds a lead and reports a duplicate rather than creating a second", async () => {
    const { call } = await start();

    const first = await call("/api/leads", {
      method: "POST",
      body: JSON.stringify({ company: "Beit", email: "rana@example.com" }),
    });
    const second = await call("/api/leads", {
      method: "POST",
      body: JSON.stringify({ company: "Beit again", email: "RANA@example.com" }),
    });

    expect(first.status).toBe(201);
    expect(second.body).toMatchObject({ duplicate: true });
  });

  it("imports a CSV posted as text", async () => {
    const { call } = await start();

    const result = await call("/api/leads/import?niche=hotels", {
      method: "POST",
      headers: { "content-type": "text/csv" },
      body: "company,email\nBeit Zeitoun,rana@example.com\nCedar,sam@example.com\n",
    });

    expect(result.body).toMatchObject({ inserted: 2, skipped: 0 });
  });

  it("approves a batch and reports the ones it could not", async () => {
    const { store, call } = await start();

    const ids = ["a", "b"].map((key) => {
      const { lead } = store.leads.add({ company: key, email: `${key}@example.com` });
      return store.emails.create(
        lead.id,
        "initial",
        { subject: "s", opening: "o", pitch: "p", cta: "c?", basis: "b" },
        "body",
      ).id;
    });

    const result = await call("/api/emails/approve", {
      method: "POST",
      body: JSON.stringify({ ids: [...ids, 9_999] }),
    });

    expect(result.body).toMatchObject({ approved: 2 });
    expect((result.body as { failed: unknown[] }).failed).toHaveLength(1);
    expect(store.emails.get(ids[0] as number)?.status).toBe("approved");
  });

  it("will not let the UI claim a lead was sent", async () => {
    const { store, call } = await start();
    const { lead } = store.leads.add({ company: "Beit", email: "rana@example.com" });

    const result = await call(`/api/leads/${lead.id}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "sent" }),
    });

    expect(result.status).toBe(400);
    expect(store.leads.get(lead.id)?.status).toBe("new");
  });

  it("saves settings and hands them back normalised", async () => {
    const { call } = await start();

    const result = await call("/api/settings", {
      method: "PUT",
      // Over the ceiling on purpose: it should be clamped, not stored.
      body: JSON.stringify({ dailySendLimit: 5_000, maxFollowUps: 9 }),
    });

    expect(result.body).toMatchObject({ dailySendLimit: 200, maxFollowUps: 2 });
  });

  it("accepts a provider webhook and matches it to the email", async () => {
    const { store, base } = await start();

    const { lead } = store.leads.add({ company: "Beit", email: "rana@example.com" });
    const email = store.emails.create(
      lead.id,
      "initial",
      { subject: "s", opening: "o", pitch: "p", cta: "c?", basis: "b" },
      "body",
    );
    store.emails.approve(email.id);
    store.emails.markSent(email.id, "provider-42");

    const response = await fetch(`${base}/api/webhooks/engagement`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event_type: "email_opened", message_id: "provider-42" }),
    });

    expect(response.status).toBe(202);
    expect(store.emails.get(email.id)?.openedAt).not.toBeNull();
  });

  it("acknowledges an event it does not understand instead of making the provider retry", async () => {
    const { base } = await start();

    const response = await fetch(`${base}/api/webhooks/engagement`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event_type: "campaign_paused" }),
    });

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ ignored: true });
  });

  it("runs an action as a background job", async () => {
    const { call } = await start();

    const started = await call("/api/actions/research", {
      method: "POST",
      body: JSON.stringify({ limit: 5 }),
    });
    expect(started.status).toBe(202);

    const id = (started.body as { id: string }).id;
    let job = (await call(`/api/jobs/${id}`)).body as { state: string };
    for (let attempt = 0; attempt < 40 && job.state === "running"; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      job = (await call(`/api/jobs/${id}`)).body as { state: string };
    }

    expect(job.state).toBe("done");
  });
});

describe("normaliseEventKind", () => {
  it("maps the vocabulary providers actually use", () => {
    expect(normaliseEventKind("email_opened")).toBe("opened");
    expect(normaliseEventKind("LEAD_REPLIED")).toBe("replied");
    expect(normaliseEventKind("link_clicked")).toBe("clicked");
    expect(normaliseEventKind("hard_bounce")).toBe("bounced");
    expect(normaliseEventKind("campaign_started")).toBeNull();
  });
});

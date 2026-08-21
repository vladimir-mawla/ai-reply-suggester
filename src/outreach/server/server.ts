/**
 * The dashboard server.
 *
 * `node:http` and no framework: the whole API is twenty-odd routes over a
 * store that already enforces the rules, and a router is fifteen lines. The
 * dependency would buy nothing this file does not already have.
 *
 * It binds to 127.0.0.1 by default and that default is load-bearing. This
 * server can spend money, and it holds a list of real people's email addresses
 * — it is a local tool, not a service. Exposing it means opting in and setting
 * a token.
 */

import { readFile } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";

import type { Pipeline } from "../app.js";
import { importCsv } from "../csv.js";
import { isOperatorSettable, isLeadStatus } from "../domain/status.js";
import type { EmailStatus, LeadStatus } from "../domain/types.js";
import { ConfigurationError } from "../errors.js";
import type { EngagementEventKind } from "../send/port.js";
import { JobRunner } from "./jobs.js";

export interface ServerOptions {
  pipeline: Pipeline;
  /** Required in the `x-outreach-token` header when set. */
  token?: string | undefined;
  /** Shared secret a provider must present on the engagement webhook. */
  webhookSecret?: string | undefined;
}

/** Bodies larger than this are refused unread. A lead CSV is kilobytes; a CV is not megabytes. */
const MAX_BODY_BYTES = 5 * 1024 * 1024;

type Handler = (
  context: RouteContext,
) => Promise<JsonResponse | void> | JsonResponse | void;

interface RouteContext {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  params: string[];
  body: () => Promise<unknown>;
  text: () => Promise<string>;
}

interface JsonResponse {
  status?: number;
  json: unknown;
}

export function createDashboardServer(options: ServerOptions): Server {
  const { pipeline } = options;
  const jobs = new JobRunner();
  const routes = buildRoutes(pipeline, jobs);

  return createHttpServer((request, response) => {
    void handle(request, response, routes, options).catch((error: unknown) => {
      // Last-resort guard: a handler that throws must not take the process
      // down while a send run is in flight.
      respondJson(response, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });
}

interface Route {
  method: string;
  pattern: RegExp;
  handler: Handler;
  /** Routes that authenticate themselves (the provider webhook). */
  skipToken?: boolean;
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  routes: Route[],
  options: ServerOptions,
): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const method = request.method ?? "GET";

  for (const route of routes) {
    if (route.method !== method) continue;
    const match = route.pattern.exec(url.pathname);
    if (!match) continue;

    if (!route.skipToken && !isAuthorised(request, url, options.token)) {
      respondJson(response, 401, { error: "Missing or invalid token." });
      return;
    }

    const context: RouteContext = {
      request,
      response,
      url,
      params: match.slice(1),
      body: async () => JSON.parse((await readBody(request)) || "null"),
      text: () => readBody(request),
    };

    try {
      const result = await route.handler(context);
      if (result) respondJson(response, result.status ?? 200, result.json);
      return;
    } catch (error) {
      respondJson(response, statusForError(error), {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
  }

  respondJson(response, 404, { error: `No route for ${method} ${url.pathname}` });
}

function buildRoutes(pipeline: Pipeline, jobs: JobRunner): Route[] {
  const { store } = pipeline;

  return [
    {
      method: "GET",
      pattern: /^\/$/,
      handler: async ({ response }) => {
        const html = await readFile(
          fileURLToPath(new URL("./static/index.html", import.meta.url)),
          "utf8",
        );
        response.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          // The page holds prospect data; no shared cache should keep it.
          "cache-control": "no-store",
        });
        response.end(html);
      },
    },

    {
      method: "GET",
      pattern: /^\/api\/status$/,
      handler: () => ({ json: { wiring: pipeline.wiring, jobs: jobs.list() } }),
    },

    {
      method: "GET",
      pattern: /^\/api\/stats$/,
      handler: () => ({ json: store.stats() }),
    },

    {
      method: "GET",
      pattern: /^\/api\/niches$/,
      handler: () => ({ json: store.leads.niches() }),
    },

    // ---- Leads -----------------------------------------------------------

    {
      method: "GET",
      pattern: /^\/api\/leads$/,
      handler: ({ url }) => {
        const status = url.searchParams.get("status");
        const niche = url.searchParams.get("niche");
        const search = url.searchParams.get("search");
        const addedSince = url.searchParams.get("addedSince");

        const leads = store.leads.list({
          ...(status && isLeadStatus(status) ? { status } : {}),
          ...(niche ? { niche } : {}),
          ...(search ? { search } : {}),
          ...(addedSince ? { addedSince } : {}),
          limit: Number(url.searchParams.get("limit") ?? 200),
        });

        return {
          json: leads.map((lead) => ({
            ...lead,
            emails: store.emails.listForLead(lead.id).map(summariseEmail),
            hasResearch: store.research.latestUsable(lead.id) !== null,
          })),
        };
      },
    },

    {
      method: "GET",
      pattern: /^\/api\/leads\/(\d+)$/,
      handler: ({ params }) => {
        const id = Number(params[0]);
        const lead = store.leads.get(id);
        if (!lead) return { status: 404, json: { error: `No lead ${id}.` } };

        return {
          json: {
            lead,
            research: store.research.listForLead(id),
            emails: store.emails.listForLead(id),
            events: store.events.listForLead(id),
          },
        };
      },
    },

    {
      method: "POST",
      pattern: /^\/api\/leads$/,
      handler: async ({ body }) => {
        const input = (await body()) as Record<string, string>;
        const { lead, duplicate } = store.leads.add({
          company: String(input["company"] ?? ""),
          email: String(input["email"] ?? ""),
          contactName: input["contactName"] ?? null,
          website: input["website"] ?? null,
          niche: input["niche"] ?? null,
          notes: input["notes"] ?? null,
        });
        return { status: duplicate ? 200 : 201, json: { lead, duplicate } };
      },
    },

    {
      method: "PATCH",
      pattern: /^\/api\/leads\/(\d+)$/,
      handler: async ({ params, body }) => {
        const id = Number(params[0]);
        const patch = (await body()) as Record<string, unknown>;

        if (typeof patch["status"] === "string") {
          const status = patch["status"];
          // Only decisions, never observations: the UI cannot mark a lead
          // "sent" or "opened", because those are facts about what happened.
          if (!isOperatorSettable(status)) {
            return {
              status: 400,
              json: { error: `"${status}" is not a status you can set by hand.` },
            };
          }
          store.leads.setStatus(id, status as LeadStatus);
        }

        const lead = store.leads.update(id, patch as never);
        return lead ? { json: lead } : { status: 404, json: { error: `No lead ${id}.` } };
      },
    },

    {
      method: "DELETE",
      pattern: /^\/api\/leads\/(\d+)$/,
      handler: ({ params }) => ({ json: { deleted: store.leads.remove(Number(params[0])) } }),
    },

    {
      method: "POST",
      pattern: /^\/api\/leads\/import$/,
      handler: async ({ text, url }) => {
        const csv = await text();
        const defaultNiche = url.searchParams.get("niche") ?? undefined;
        const parsed = importCsv(csv, defaultNiche);
        const summary = store.leads.addMany(parsed.leads);

        store.events.add({
          kind: "import",
          detail: `${summary.inserted} imported, ${summary.skipped} already known, ${summary.invalid.length + parsed.skipped.length} rejected`,
        });

        return {
          json: {
            ...summary,
            ignoredColumns: parsed.ignoredColumns,
            skippedRows: parsed.skipped,
          },
        };
      },
    },

    // ---- Emails ----------------------------------------------------------

    {
      method: "GET",
      pattern: /^\/api\/emails$/,
      handler: ({ url }) => {
        const status = url.searchParams.get("status");
        const niche = url.searchParams.get("niche");

        return {
          json: store.emails.list({
            ...(status ? { status: status as EmailStatus } : {}),
            ...(niche ? { niche } : {}),
            limit: Number(url.searchParams.get("limit") ?? 100),
          }),
        };
      },
    },

    {
      method: "PATCH",
      pattern: /^\/api\/emails\/(\d+)$/,
      handler: async ({ params, body }) => {
        const patch = (await body()) as { subject?: string; body?: string };
        return {
          json: store.emails.edit(Number(params[0]), {
            ...(patch.subject !== undefined ? { subject: patch.subject } : {}),
            ...(patch.body !== undefined ? { body: patch.body } : {}),
          }),
        };
      },
    },

    {
      method: "POST",
      pattern: /^\/api\/emails\/(\d+)\/(approve|unapprove|discard)$/,
      handler: ({ params }) => {
        const id = Number(params[0]);
        const action = params[1];

        const email =
          action === "approve"
            ? store.emails.approve(id)
            : action === "unapprove"
              ? store.emails.unapprove(id)
              : store.emails.discard(id);

        if (action === "approve") store.leads.advance(email.leadId, "approved");
        store.events.add({ leadId: email.leadId, emailId: id, kind: `${action}d` });

        return { json: email };
      },
    },

    /**
     * Batch approval — the review step the product is built around.
     *
     * Partial success is reported rather than rolled back: if one of twenty
     * was discarded in another tab, the other nineteen approvals are still
     * what the operator meant.
     */
    {
      method: "POST",
      pattern: /^\/api\/emails\/approve$/,
      handler: async ({ body }) => {
        const { ids } = (await body()) as { ids?: number[] };
        const approved: number[] = [];
        const failed: Array<{ id: number; reason: string }> = [];

        for (const id of ids ?? []) {
          try {
            const email = store.emails.approve(id);
            store.leads.advance(email.leadId, "approved");
            store.events.add({ leadId: email.leadId, emailId: id, kind: "approved" });
            approved.push(id);
          } catch (error) {
            failed.push({
              id,
              reason: error instanceof Error ? error.message : String(error),
            });
          }
        }

        return { json: { approved: approved.length, failed } };
      },
    },

    // ---- Settings --------------------------------------------------------

    {
      method: "GET",
      pattern: /^\/api\/settings$/,
      handler: () => ({ json: store.settings.get() }),
    },

    {
      method: "PUT",
      pattern: /^\/api\/settings$/,
      handler: async ({ body }) => {
        const patch = (await body()) as Record<string, unknown>;
        return { json: store.settings.save(patch) };
      },
    },

    // ---- Pipeline actions ------------------------------------------------

    {
      method: "POST",
      pattern: /^\/api\/actions\/(research|draft|send|followup)$/,
      handler: async ({ params, body }) => {
        const action = params[0] as "research" | "draft" | "send" | "followup";
        const input = ((await body()) ?? {}) as { limit?: number };

        const job = jobs.start(action, async (log) => {
          switch (action) {
            case "research": {
              const summary = await pipeline.research.researchPending(input.limit ?? 25);
              for (const outcome of summary.outcomes) {
                log(`${outcome.usable ? "ok " : "no "} ${outcome.lead.company}: ${outcome.detail}`);
              }
              return summary;
            }
            case "draft": {
              const summary = await pipeline.drafts.draftPending(input.limit ?? 25);
              for (const failure of summary.failures) {
                log(`failed ${failure.lead.company}: ${failure.reason}`);
              }
              log(`${summary.drafted} drafted, ${summary.failed} failed.`);
              return summary;
            }
            case "send": {
              const summary = await pipeline.queue.run({
                ...(input.limit !== undefined ? { limit: input.limit } : {}),
              });
              log(
                `${summary.sent} sent, ${summary.failed} failed, ${summary.allowance.remaining} were allowed today.`,
              );
              return summary;
            }
            case "followup": {
              const summary = await pipeline.followUps.draftDue({
                ...(input.limit !== undefined ? { limit: input.limit } : {}),
              });
              log(`${summary.drafted} follow-ups drafted, ${summary.closed} leads closed.`);
              return summary;
            }
          }
        });

        if (!job) {
          return { status: 409, json: { error: `A ${action} run is already in progress.` } };
        }
        return { status: 202, json: job };
      },
    },

    {
      method: "GET",
      pattern: /^\/api\/jobs\/([\w-]+)$/,
      handler: ({ params }) => {
        const job = jobs.get(params[0] ?? "");
        return job ? { json: job } : { status: 404, json: { error: "No such job." } };
      },
    },

    /**
     * Operator-recorded engagement.
     *
     * Exists because the most common setup — a personal mailbox, replies
     * arriving where you already read email — has no webhook at all. Marking
     * a reply by hand has to be a first-class path, not a workaround.
     */
    {
      method: "POST",
      pattern: /^\/api\/leads\/(\d+)\/engagement$/,
      handler: async ({ params, body }) => {
        const leadId = Number(params[0]);
        const lead = store.leads.get(leadId);
        if (!lead) return { status: 404, json: { error: `No lead ${leadId}.` } };

        const input = (await body()) as { kind?: string; detail?: string };
        const kind = input.kind as EngagementEventKind;
        if (!["opened", "clicked", "replied", "bounced"].includes(kind)) {
          return { status: 400, json: { error: `Unknown engagement kind "${input.kind}".` } };
        }

        const outcome = await pipeline.engagement.record({
          kind,
          providerMessageId: null,
          email: lead.email,
          occurredAt: new Date().toISOString(),
          ...(input.detail ? { detail: input.detail } : {}),
        });

        return { json: outcome };
      },
    },

    /**
     * Provider webhook.
     *
     * Authenticated by its own shared secret rather than the dashboard token:
     * the provider is not a browser session, and handing an external service
     * the token that also grants "send everything approved" would be a poor
     * trade.
     */
    {
      method: "POST",
      pattern: /^\/api\/webhooks\/engagement$/,
      skipToken: true,
      handler: async ({ body, url, request }) => {
        const secret = process.env["OUTREACH_WEBHOOK_INBOUND_SECRET"];
        if (secret) {
          const presented =
            header(request, "x-outreach-secret") ?? url.searchParams.get("secret") ?? "";
          if (!safeEquals(presented, secret)) {
            return { status: 401, json: { error: "Bad webhook secret." } };
          }
        }

        const payload = (await body()) as Record<string, unknown>;
        const kind = normaliseEventKind(String(payload["event_type"] ?? payload["kind"] ?? ""));
        if (!kind) {
          return { status: 202, json: { ignored: true, reason: "Unrecognised event type." } };
        }

        const outcome = await pipeline.engagement.record({
          kind,
          providerMessageId: stringOrNull(
            payload["message_id"] ?? payload["providerMessageId"] ?? payload["id"],
          ),
          email: stringOrNull(payload["lead_email"] ?? payload["email"] ?? payload["to"]),
          occurredAt: stringOrNull(payload["timestamp"]) ?? new Date().toISOString(),
          ...(stringOrNull(payload["reply_text"] ?? payload["text"])
            ? { detail: String(payload["reply_text"] ?? payload["text"]) }
            : {}),
        });

        // 202 even when nothing matched: a provider that gets a 4xx will retry
        // forever, and an event for a lead we deleted is not their problem.
        return { status: 202, json: { matched: outcome.matched } };
      },
    },
  ];
}

/** Maps the vocabulary of several providers onto our four event kinds. */
export function normaliseEventKind(raw: string): EngagementEventKind | null {
  const value = raw.toLowerCase();
  if (value.includes("reply") || value.includes("replied")) return "replied";
  if (value.includes("bounce")) return "bounced";
  if (value.includes("click")) return "clicked";
  if (value.includes("open")) return "opened";
  return null;
}

function summariseEmail(email: {
  id: number;
  kind: string;
  status: string;
  subject: string;
  sentAt: string | null;
  openedAt: string | null;
  repliedAt: string | null;
}): unknown {
  return {
    id: email.id,
    kind: email.kind,
    status: email.status,
    subject: email.subject,
    sentAt: email.sentAt,
    openedAt: email.openedAt,
    repliedAt: email.repliedAt,
  };
}

function isAuthorised(
  request: IncomingMessage,
  url: URL,
  token: string | undefined,
): boolean {
  if (!token) return true;
  const presented = header(request, "x-outreach-token") ?? url.searchParams.get("token") ?? "";
  return safeEquals(presented, token);
}

function header(request: IncomingMessage, name: string): string | null {
  const value = request.headers[name];
  return typeof value === "string" ? value : null;
}

/** Constant-time compare, so a token cannot be guessed a character at a time. */
function safeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function statusForError(error: unknown): number {
  if (error instanceof ConfigurationError) return 400;
  if (error instanceof SyntaxError) return 400;
  // Repository preconditions ("already sent", "not a draft") are conflicts,
  // not server faults — the client asked for something the state disallows.
  if (error instanceof Error && /already|cannot|not a draft|no longer/i.test(error.message)) {
    return 409;
  }
  return 500;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function respondJson(response: ServerResponse, status: number, json: unknown): void {
  const payload = JSON.stringify(json ?? null);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(payload);
}

/** Reads the body with a hard cap, destroying the connection if it is exceeded. */
function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;

    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error(`Request body exceeded ${MAX_BODY_BYTES} bytes.`));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

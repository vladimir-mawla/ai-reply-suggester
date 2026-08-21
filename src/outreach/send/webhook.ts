/**
 * Send by HTTP POST to a URL you control.
 *
 * The universal adapter. Point it at Make, n8n, Zapier, a Lambda, or a
 * three-line script in front of Lemlist, Smartlead, Resend, or an SMTP relay,
 * and this system does not need to know which one you picked. That matters
 * more than it sounds: sending providers change their APIs, and a campaign
 * that has to stop for a week because a vendor renamed a field is a campaign
 * that loses its rhythm.
 *
 * The payload is stable, documented, and the same for every destination.
 */

import { createHmac } from "node:crypto";

import { SendFailedError } from "../errors.js";
import type { FetchLike } from "../research/port.js";
import type { EmailSender, OutgoingEmail, SendResult } from "./port.js";

export interface WebhookSenderOptions {
  url: string;
  /** Sent as `Authorization` when present. Include the scheme, e.g. `Bearer abc`. */
  authorization?: string;
  /**
   * Signs the body as `X-Outreach-Signature: sha256=<hex>`.
   *
   * Worth setting: the receiving endpoint is a URL that will send email to
   * whoever the body names, so it should be able to prove a request came from
   * here.
   */
  signingSecret?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export class WebhookSender implements EmailSender {
  readonly name: string;
  readonly live = true;

  private readonly options: WebhookSenderOptions;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: WebhookSenderOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.name = `webhook (${safeHost(options.url)})`;
  }

  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    overrides: Partial<WebhookSenderOptions> = {},
  ): WebhookSender | null {
    const url = env["OUTREACH_WEBHOOK_URL"];
    if (!url) return null;

    const authorization = env["OUTREACH_WEBHOOK_AUTHORIZATION"];
    const signingSecret = env["OUTREACH_WEBHOOK_SECRET"];

    return new WebhookSender({
      url,
      ...(authorization ? { authorization } : {}),
      ...(signingSecret ? { signingSecret } : {}),
      ...overrides,
    });
  }

  async send(message: OutgoingEmail): Promise<SendResult> {
    const body = JSON.stringify({
      to: message.to,
      to_name: message.toName,
      company: message.company,
      subject: message.subject,
      body: message.body,
      lead_id: message.leadId,
      email_id: message.emailId,
      kind: message.kind,
    });

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.options.authorization) headers["authorization"] = this.options.authorization;
    if (this.options.signingSecret) {
      headers["x-outreach-signature"] = `sha256=${createHmac("sha256", this.options.signingSecret)
        .update(body)
        .digest("hex")}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(this.options.url, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
      });

      if (!response.ok) {
        const detail = await safeText(response);
        throw new SendFailedError(
          `Webhook responded ${response.status}${detail ? `: ${detail}` : ""}`,
          // 4xx means the request was wrong and will be wrong again; 5xx and
          // 429 mean the far side is having a moment.
          response.status >= 500 || response.status === 429,
        );
      }

      // The endpoint may return an id; it is under no obligation to.
      const payload = await safeJson(response);
      const id =
        pickString(payload, "message_id") ??
        pickString(payload, "id") ??
        pickString(payload, "providerMessageId");

      return { providerMessageId: id, detail: `POSTed to ${safeHost(this.options.url)}` };
    } catch (error) {
      if (error instanceof SendFailedError) throw error;

      if (error instanceof Error && error.name === "AbortError") {
        throw new SendFailedError(`Webhook did not respond within ${this.timeoutMs}ms`, true, {
          cause: error,
        });
      }
      throw new SendFailedError(
        `Webhook request failed: ${error instanceof Error ? error.message : String(error)}`,
        true,
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

function pickString(payload: unknown, key: string): string | null {
  if (payload && typeof payload === "object" && key in payload) {
    const value = (payload as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim()) return value;
    if (typeof value === "number") return String(value);
  }
  return null;
}

async function safeJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 300);
  } catch {
    return "";
  }
}

/** Logs and dashboards show the host, never the full URL — it may carry a token. */
function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid url";
  }
}

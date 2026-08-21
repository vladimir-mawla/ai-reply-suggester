/**
 * Instantly.ai.
 *
 * Instantly is campaign-shaped, not message-shaped: you do not hand it a
 * finished email, you add a lead to a campaign and it sends on the campaign's
 * own warmed schedule. The standard way to send AI-written copy through it is
 * therefore to keep the *campaign* template as a single variable — typically
 * `{{personalization}}` — and put the whole generated body in the lead's
 * personalization field. That is what this adapter does.
 *
 * Two consequences the operator has to know about:
 *
 *   1. Instantly's own daily limits and sending window apply on top of ours.
 *      A lead accepted here is queued there, not delivered — `sent_at` in this
 *      database means "handed over", and the reply/open truth comes back by
 *      webhook.
 *   2. The campaign must exist and its template must be the variable. A
 *      campaign whose template is real copy will send that copy instead, and
 *      nothing here can detect it.
 *
 * The endpoint and field names are configurable because they belong to a
 * vendor: when they change, this is a config edit, not a code change.
 */

import { SendFailedError } from "../errors.js";
import type { FetchLike } from "../research/port.js";
import type { EmailSender, OutgoingEmail, SendResult } from "./port.js";

export interface InstantlySenderOptions {
  apiKey: string;
  /** The campaign leads are added to. Its template must be the personalization variable. */
  campaignId: string;
  baseUrl?: string;
  /** Path appended to `baseUrl` for lead creation. */
  leadsPath?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

const DEFAULT_BASE_URL = "https://api.instantly.ai/api/v2";
const DEFAULT_LEADS_PATH = "/leads";

export class InstantlySender implements EmailSender {
  readonly name = "instantly.ai";
  readonly live = true;

  private readonly options: Required<Omit<InstantlySenderOptions, "fetchImpl">>;
  private readonly fetchImpl: FetchLike;

  constructor(options: InstantlySenderOptions) {
    this.options = {
      apiKey: options.apiKey,
      campaignId: options.campaignId,
      baseUrl: (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, ""),
      leadsPath: options.leadsPath ?? DEFAULT_LEADS_PATH,
      timeoutMs: options.timeoutMs ?? 20_000,
    };
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    overrides: Partial<InstantlySenderOptions> = {},
  ): InstantlySender | null {
    const apiKey = env["INSTANTLY_API_KEY"];
    const campaignId = env["INSTANTLY_CAMPAIGN_ID"];
    if (!apiKey || !campaignId) return null;

    const baseUrl = env["INSTANTLY_BASE_URL"];
    return new InstantlySender({
      apiKey,
      campaignId,
      ...(baseUrl ? { baseUrl } : {}),
      ...overrides,
    });
  }

  async send(message: OutgoingEmail): Promise<SendResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs);

    try {
      const response = await this.fetchImpl(`${this.options.baseUrl}${this.options.leadsPath}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.options.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          campaign: this.options.campaignId,
          email: message.to,
          first_name: firstName(message.toName),
          company_name: message.company,
          personalization: message.body,
          // Subject travels as a custom variable so the campaign template can
          // reference it. Both spellings are sent because Instantly has used
          // both shapes; the unused one is ignored.
          custom_variables: {
            subject: message.subject,
            outreach_email_id: String(message.emailId),
            outreach_kind: message.kind,
          },
          subject: message.subject,
          skip_if_in_campaign: true,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const detail = await safeText(response);
        throw new SendFailedError(
          `Instantly responded ${response.status}${detail ? `: ${detail}` : ""}`,
          response.status >= 500 || response.status === 429,
        );
      }

      const payload = (await safeJson(response)) as { id?: string; lead_id?: string } | null;
      const id = payload?.id ?? payload?.lead_id ?? null;

      return {
        providerMessageId: id,
        detail: `queued in Instantly campaign ${this.options.campaignId}`,
      };
    } catch (error) {
      if (error instanceof SendFailedError) throw error;

      if (error instanceof Error && error.name === "AbortError") {
        throw new SendFailedError(
          `Instantly did not respond within ${this.options.timeoutMs}ms`,
          true,
          { cause: error },
        );
      }
      throw new SendFailedError(
        `Instantly request failed: ${error instanceof Error ? error.message : String(error)}`,
        true,
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

function firstName(fullName: string | null): string {
  return fullName?.trim().split(/\s+/)[0] ?? "";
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

/**
 * Slack, via an incoming webhook.
 *
 * A webhook rather than a bot token because this needs to post to exactly one
 * channel and nothing else. The URL is the credential, so it is never logged.
 */

import type { FetchLike } from "../research/port.js";
import type { Notification, Notifier } from "./port.js";

export interface SlackNotifierOptions {
  webhookUrl: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  /** Where delivery failures are reported. Silence would defeat the purpose. */
  warn?: (message: string) => void;
}

const EMOJI: Record<Notification["kind"], string> = {
  reply: ":envelope_with_arrow:",
  send_failure: ":warning:",
  drafts_ready: ":memo:",
};

export class SlackNotifier implements Notifier {
  readonly name = "slack";

  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly warn: (message: string) => void;

  constructor(private readonly options: SlackNotifierOptions) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.warn = options.warn ?? console.warn;
  }

  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    overrides: Partial<SlackNotifierOptions> = {},
  ): SlackNotifier | null {
    const webhookUrl = env["SLACK_WEBHOOK_URL"];
    if (!webhookUrl) return null;
    return new SlackNotifier({ webhookUrl, ...overrides });
  }

  async notify(notification: Notification): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(this.options.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: `${EMOJI[notification.kind]} *${notification.title}*\n${notification.body}`,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        this.warn(`Slack notification failed: ${response.status} ${response.statusText}`);
        return false;
      }
      return true;
    } catch (error) {
      // Swallowed by contract: the caller has already recorded the thing being
      // notified about, and losing that to a Slack outage would be absurd.
      this.warn(
        `Slack notification failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

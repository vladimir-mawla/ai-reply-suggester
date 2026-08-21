/**
 * The sending boundary.
 *
 * Deliberately narrow: hand over one addressed message, get back a provider
 * identifier or an error. Everything that makes sending *safe* — the approval
 * check, the daily limit, the spacing — lives above this line in `queue.ts`,
 * so those guarantees hold no matter which provider is plugged in and cannot
 * be lost by writing a new adapter.
 *
 * Engagement flows the other way and is optional. Providers that report opens
 * and replies do so by webhook, which the dashboard receives; `fetchEvents`
 * exists for the ones that only offer polling.
 */

import type { EmailKind } from "../domain/types.js";

export interface OutgoingEmail {
  to: string;
  toName: string | null;
  subject: string;
  /** Plain text. The senders that need HTML escape it themselves. */
  body: string;
  /** Carried through so a provider can echo it back on a webhook. */
  leadId: number;
  emailId: number;
  kind: EmailKind;
  company: string;
}

export interface SendResult {
  /** Provider-side id, when the provider returns one. Used to match webhooks back. */
  providerMessageId: string | null;
  /** Anything worth writing to the audit log. */
  detail?: string;
}

export type EngagementEventKind = "opened" | "clicked" | "replied" | "bounced";

export interface EngagementEvent {
  kind: EngagementEventKind;
  /** Matched against `emails.provider_message_id`. */
  providerMessageId: string | null;
  /** Fallback match when the provider does not echo ids. */
  email: string | null;
  occurredAt: string;
  detail?: string;
}

export interface EmailSender {
  /** Shown in logs and the dashboard so the operator knows what is actually wired up. */
  readonly name: string;
  /** True when the provider is fully configured and a send would be a real send. */
  readonly live: boolean;
  send(message: OutgoingEmail): Promise<SendResult>;
  /** Optional polling path for providers without webhooks. */
  fetchEvents?(since: string): Promise<EngagementEvent[]>;
}

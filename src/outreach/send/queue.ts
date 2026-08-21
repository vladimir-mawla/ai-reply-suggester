/**
 * The send queue.
 *
 * This is the file that decides whether a stranger receives an email, so every
 * rule the product promises is enforced here rather than in a caller:
 *
 *   - Only `approved` emails are ever eligible. Approval is re-checked
 *     immediately before each send, not once at the top of the run: a batch
 *     with spacing takes hours, and an operator who un-approves something at
 *     minute forty expects that to work.
 *   - The daily limit is a ceiling on sends per calendar day, not per run.
 *     Running the command twice does not send twice the limit.
 *   - Sends are spaced. A day's allowance arriving as one burst is the single
 *     most reliable way to be classified as bulk mail.
 *   - A run that is failing stops. Three consecutive failures means the
 *     provider is down, and continuing turns one outage into forty rejected
 *     addresses.
 */

import { startOfDay, type Store } from "../db/store.js";
import type { EmailDraft, Lead } from "../domain/types.js";
import { SendFailedError } from "../errors.js";
import type { EmailSender } from "./port.js";

export interface SendQueueOptions {
  /** Injectable for tests; defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Consecutive failures that abort the run. */
  failureLimit?: number;
  onProgress?: (progress: SendProgress) => void;
}

export interface SendProgress {
  lead: Lead;
  email: EmailDraft;
  ok: boolean;
  detail: string;
  /** 1-based position within this run. */
  index: number;
  total: number;
}

export interface Allowance {
  dailyLimit: number;
  sentToday: number;
  remaining: number;
}

export interface SendRunSummary {
  /** How many this run was permitted to attempt, after limits. */
  allowed: number;
  sent: number;
  failed: number;
  allowance: Allowance;
  /** Set when the run stopped for a reason the operator should see. */
  stoppedBecause: "daily-limit-reached" | "nothing-approved" | "too-many-failures" | null;
  failures: Array<{ lead: Lead; email: EmailDraft; reason: string }>;
}

export class SendQueue {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly failureLimit: number;
  private readonly onProgress: SendQueueOptions["onProgress"];

  constructor(
    private readonly store: Store,
    private readonly sender: EmailSender,
    options: SendQueueOptions = {},
  ) {
    this.sleep = options.sleep ?? defaultSleep;
    this.failureLimit = options.failureLimit ?? 3;
    this.onProgress = options.onProgress;
  }

  /** What today still permits, independent of how many emails are approved. */
  allowance(now: Date = new Date()): Allowance {
    const { dailySendLimit } = this.store.settings.get();
    const sentToday = this.store.emails.countSentSince(startOfDay(now).toISOString());

    return {
      dailyLimit: dailySendLimit,
      sentToday,
      remaining: Math.max(0, dailySendLimit - sentToday),
    };
  }

  /**
   * Sends up to today's remaining allowance.
   *
   * `limit` narrows the run further; it can never widen it past the daily
   * limit. That asymmetry is the point — the operator can send fewer than the
   * settings allow with a flag, and more only by changing the setting.
   */
  async run(options: { limit?: number; now?: Date } = {}): Promise<SendRunSummary> {
    const now = options.now ?? new Date();
    const settings = this.store.settings.get();
    const allowance = this.allowance(now);

    const cap =
      options.limit !== undefined
        ? Math.min(allowance.remaining, Math.max(0, options.limit))
        : allowance.remaining;

    const summary: SendRunSummary = {
      allowed: cap,
      sent: 0,
      failed: 0,
      allowance,
      stoppedBecause: null,
      failures: [],
    };

    if (cap === 0) {
      summary.stoppedBecause = "daily-limit-reached";
      return summary;
    }

    const batch = this.store.emails.readyToSend(cap);
    if (batch.length === 0) {
      summary.stoppedBecause = "nothing-approved";
      return summary;
    }

    let consecutiveFailures = 0;

    for (const [index, { email, lead }] of batch.entries()) {
      // Re-read rather than trust the batch snapshot. Between the query and
      // this line the operator may have un-approved or discarded it, and a
      // spaced run gives them hours in which to do so.
      const current = this.store.emails.get(email.id);
      if (!current || current.status !== "approved") continue;

      if (index > 0 && settings.sendSpacingSeconds > 0) {
        await this.sleep(settings.sendSpacingSeconds * 1000);
      }

      this.store.emails.markQueued(current.id);

      try {
        const result = await this.sender.send({
          to: lead.email,
          toName: lead.contactName,
          subject: current.subject,
          body: current.body,
          leadId: lead.id,
          emailId: current.id,
          kind: current.kind,
          company: lead.company,
        });

        const sent = this.store.emails.markSent(current.id, result.providerMessageId);
        this.store.leads.advance(lead.id, "sent");
        this.store.events.add({
          leadId: lead.id,
          emailId: sent.id,
          kind: "sent",
          detail: `${this.sender.name}${result.detail ? ` — ${result.detail}` : ""}`,
        });

        summary.sent += 1;
        consecutiveFailures = 0;
        this.onProgress?.({
          lead,
          email: sent,
          ok: true,
          detail: result.detail ?? "sent",
          index: index + 1,
          total: batch.length,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const permanent = error instanceof SendFailedError && !error.retryable;

        const failed = permanent
          ? this.store.emails.markPermanentlyFailed(current.id, reason)
          : this.store.emails.markFailed(current.id, reason);

        this.store.events.add({
          leadId: lead.id,
          emailId: failed.id,
          kind: permanent ? "send_failed_permanent" : "send_failed",
          detail: reason,
        });

        summary.failed += 1;
        summary.failures.push({ lead, email: failed, reason });
        consecutiveFailures += 1;

        this.onProgress?.({
          lead,
          email: failed,
          ok: false,
          detail: reason,
          index: index + 1,
          total: batch.length,
        });

        if (consecutiveFailures >= this.failureLimit) {
          summary.stoppedBecause = "too-many-failures";
          break;
        }
      }
    }

    return summary;
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Engagement ingestion.
 *
 * Everything the outside world tells us about an email we sent — opened,
 * clicked, replied, bounced — arrives here, whether by provider webhook, by
 * polling, or by the operator clicking "mark as replied" in the dashboard.
 * One entry point means one place where the consequences are decided.
 *
 * The consequence that matters is the reply. A reply does three things at
 * once: it stamps the email, it stops every scheduled follow-up for that lead
 * (including ones already drafted and approved), and it tells a human. The
 * middle one is the easiest to get wrong and the most expensive: a follow-up
 * that lands after someone has already answered you is worse than no
 * follow-up at all.
 */

import type { Store } from "./db/store.js";
import type { EmailDraft, Lead } from "./domain/types.js";
import type { Notifier } from "./notify/port.js";
import type { EmailSender, EngagementEvent } from "./send/port.js";

export interface RecordOutcome {
  /** False when no email in the database matches the event. */
  matched: boolean;
  /** True when this was the first event of its kind for that email. */
  firstTime: boolean;
  email: EmailDraft | null;
  lead: Lead | null;
  /** Follow-ups that were cancelled because the lead replied. */
  cancelled: number;
}

export interface SyncSummary {
  fetched: number;
  matched: number;
  unmatched: number;
  replies: number;
}

export class EngagementService {
  constructor(
    private readonly store: Store,
    private readonly notifier: Notifier,
  ) {}

  async record(event: EngagementEvent): Promise<RecordOutcome> {
    const email = this.matchEmail(event);

    if (!email) {
      this.store.events.add({
        kind: "engagement_unmatched",
        detail: `${event.kind} for ${event.providerMessageId ?? event.email ?? "unknown"}`,
      });
      return { matched: false, firstTime: false, email: null, lead: null, cancelled: 0 };
    }

    const lead = this.store.leads.get(email.leadId);
    if (!lead) {
      return { matched: false, firstTime: false, email: null, lead: null, cancelled: 0 };
    }

    if (event.kind === "bounced") {
      return this.recordBounce(email, lead, event);
    }

    const firstTime = this.store.emails.recordEngagement(
      email.id,
      event.kind,
      event.occurredAt,
    );

    // Not an early return: a re-delivered webhook should still leave the lead
    // status correct if an earlier crash left it behind.
    this.store.leads.advance(lead.id, event.kind === "replied" ? "replied" : "opened");

    if (firstTime) {
      this.store.events.add({
        leadId: lead.id,
        emailId: email.id,
        kind: event.kind,
        detail: event.detail ?? null,
      });
    }

    let cancelled = 0;
    if (event.kind === "replied") {
      cancelled = this.cancelPendingFollowUps(lead);
      if (firstTime) await this.notifyOfReply(lead, email, event, cancelled);
    }

    return { matched: true, firstTime, email: this.store.emails.get(email.id), lead, cancelled };
  }

  /**
   * Pulls events from a provider that offers polling rather than webhooks.
   *
   * Idempotent by construction: `recordEngagement` is write-once, so
   * re-fetching an overlapping window is harmless and the caller can use a
   * generous `since`.
   */
  async syncFromProvider(sender: EmailSender, since: string): Promise<SyncSummary> {
    const summary: SyncSummary = { fetched: 0, matched: 0, unmatched: 0, replies: 0 };
    if (!sender.fetchEvents) return summary;

    const events = await sender.fetchEvents(since);
    summary.fetched = events.length;

    for (const event of events) {
      const outcome = await this.record(event);
      if (outcome.matched) summary.matched += 1;
      else summary.unmatched += 1;
      if (event.kind === "replied" && outcome.firstTime) summary.replies += 1;
    }

    return summary;
  }

  /**
   * Provider id first, recipient address second.
   *
   * The address fallback exists because half of the plausible integrations —
   * an IMAP watcher, a Zapier rule on the operator's inbox — know who replied
   * and nothing else. It resolves to the most recent email actually sent to
   * that address, which is the one a human would mean.
   */
  private matchEmail(event: EngagementEvent): EmailDraft | null {
    if (event.providerMessageId) {
      const byId = this.store.emails.byProviderMessageId(event.providerMessageId);
      if (byId) return byId;
    }

    if (event.email) {
      const lead = this.store.leads.byEmail(event.email);
      if (lead) {
        const sent = this.store.emails
          .listForLead(lead.id)
          .filter((email) => email.sentAt !== null);
        return sent.at(-1) ?? null;
      }
    }

    return null;
  }

  /**
   * Discards every unsent email for a lead who has replied.
   *
   * Approved ones included. The approval was for a scheduled follow-up to
   * someone who had not answered; that email no longer exists as an idea.
   */
  private cancelPendingFollowUps(lead: Lead): number {
    const pending = this.store.emails
      .listForLead(lead.id)
      .filter((email) => email.status === "draft" || email.status === "approved");

    for (const email of pending) {
      this.store.emails.discard(email.id);
      this.store.events.add({
        leadId: lead.id,
        emailId: email.id,
        kind: "followup_cancelled",
        detail: "The lead replied, so the queued follow-up was discarded.",
      });
    }

    return pending.length;
  }

  private async recordBounce(
    email: EmailDraft,
    lead: Lead,
    event: EngagementEvent,
  ): Promise<RecordOutcome> {
    // A bounce is the end of the line for this address. Closing the lead stops
    // the follow-up scan from generating two more emails to a mailbox that has
    // already told us it does not exist.
    this.store.leads.setStatus(lead.id, "closed");
    this.store.events.add({
      leadId: lead.id,
      emailId: email.id,
      kind: "bounced",
      detail: event.detail ?? "The provider reported a bounce.",
    });
    const cancelled = this.cancelPendingFollowUps(lead);

    return { matched: true, firstTime: true, email, lead, cancelled };
  }

  private async notifyOfReply(
    lead: Lead,
    email: EmailDraft,
    event: EngagementEvent,
    cancelled: number,
  ): Promise<void> {
    const lines = [
      `${lead.contactName ?? "Someone"} at ${lead.company} replied to "${email.subject}".`,
      `Their address: ${lead.email}`,
    ];
    if (event.detail) lines.push("", event.detail.slice(0, 1_000));
    if (cancelled > 0) {
      lines.push("", `${cancelled} queued follow-up${cancelled === 1 ? "" : "s"} cancelled.`);
    }
    lines.push("", "Reply to them yourself — this system will not.");

    await this.notifier.notify({
      kind: "reply",
      title: `Reply from ${lead.company}`,
      body: lines.join("\n"),
      leadId: lead.id,
    });
  }
}

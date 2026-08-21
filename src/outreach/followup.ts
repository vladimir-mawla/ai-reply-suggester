/**
 * Follow-ups.
 *
 * The rule the product promises is "at most two, then stop", and it is
 * enforced in three independent places rather than one: the settings cap, the
 * `NOT EXISTS` clauses in `followUpCandidates`, and the unique index on
 * `(lead_id, kind)`. Three, because this is the failure that damages a sender
 * reputation and a personal one — the same prospect receiving a fourth
 * unanswered email is how a domain ends up blocked and a name remembered.
 *
 * Follow-ups are drafted, never sent. They go through the same review queue as
 * first emails, for the same reason.
 */

import type { Store } from "./db/store.js";
import { daysAgo } from "./db/store.js";
import type { DraftService } from "./generate/service.js";
import type { Lead } from "./domain/types.js";
import type { Notifier } from "./notify/port.js";

export interface FollowUpSummary {
  /** Leads that were due a follow-up. */
  due: number;
  drafted: number;
  failed: number;
  /** Leads whose sequence ran out and were closed. */
  closed: number;
  failures: Array<{ lead: Lead; reason: string }>;
}

export class FollowUpService {
  constructor(
    private readonly store: Store,
    private readonly drafts: DraftService,
    private readonly notifier?: Notifier,
  ) {}

  /**
   * Drafts every follow-up that has come due.
   *
   * Order matters: close the exhausted leads *first*. Otherwise a lead whose
   * second follow-up went unanswered is briefly a candidate for a third in the
   * same run, and only the schema stops it.
   */
  async draftDue(options: { now?: Date; limit?: number } = {}): Promise<FollowUpSummary> {
    const now = options.now ?? new Date();
    const settings = this.store.settings.get();
    const cutoff = daysAgo(now, settings.followUpDelayDays).toISOString();

    const summary: FollowUpSummary = {
      due: 0,
      drafted: 0,
      failed: 0,
      closed: this.closeExhausted({ now }),
      failures: [],
    };

    if (settings.maxFollowUps === 0) return summary;

    const candidates = this.store.emails
      .followUpCandidates({
        sentBefore: cutoff,
        requireOpen: settings.followUpRequiresOpen,
        maxFollowUps: settings.maxFollowUps,
      })
      .slice(0, options.limit ?? 50);

    summary.due = candidates.length;

    for (const candidate of candidates) {
      try {
        await this.drafts.draftFollowUp(candidate.lead, candidate.nextKind);
        summary.drafted += 1;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        summary.failed += 1;
        summary.failures.push({ lead: candidate.lead, reason });
        this.store.events.add({
          leadId: candidate.lead.id,
          kind: "followup_draft_failed",
          detail: reason,
        });
      }
    }

    if (summary.drafted > 0 && this.notifier) {
      await this.notifier.notify({
        kind: "drafts_ready",
        title: `${summary.drafted} follow-up${summary.drafted === 1 ? "" : "s"} ready for review`,
        body: "They are waiting in the dashboard. Nothing sends until you approve it.",
      });
    }

    return summary;
  }

  /**
   * Closes leads that have had the full sequence and stayed silent.
   *
   * `closed` is a real outcome, not a tidying-up: it is what keeps the
   * dashboard's reply rate honest and stops the same names circulating through
   * every scan forever.
   */
  closeExhausted(options: { now?: Date } = {}): number {
    const now = options.now ?? new Date();
    const settings = this.store.settings.get();
    const cutoff = daysAgo(now, settings.followUpDelayDays).toISOString();

    const exhausted = this.store.emails.exhaustedLeads({
      maxFollowUps: settings.maxFollowUps,
      sentBefore: cutoff,
    });

    for (const lead of exhausted) {
      this.store.leads.setStatus(lead.id, "closed");
      this.store.events.add({
        leadId: lead.id,
        kind: "closed",
        detail: `No reply after the full sequence (${settings.maxFollowUps} follow-up${settings.maxFollowUps === 1 ? "" : "s"}).`,
      });
    }

    return exhausted.length;
  }
}

/**
 * The storage facade.
 *
 * Services take a `Store` rather than a `DatabaseSync` so that no pipeline
 * stage ever writes SQL — the repositories own every query, which is what
 * makes the invariants in them (write-once engagement, frozen sent text,
 * approval gating) actually hold system-wide instead of by convention.
 */

import type { DatabaseSync } from "node:sqlite";

import type { Stats } from "../domain/types.js";
import { openDatabase } from "./database.js";
import { EmailRepository } from "./emails.js";
import { EventRepository } from "./events.js";
import { LeadRepository } from "./leads.js";
import { ResearchRepository } from "./research.js";
import { SettingsRepository } from "./settings.js";

export class Store {
  readonly leads: LeadRepository;
  readonly research: ResearchRepository;
  readonly emails: EmailRepository;
  readonly settings: SettingsRepository;
  readonly events: EventRepository;

  constructor(readonly db: DatabaseSync) {
    this.leads = new LeadRepository(db);
    this.research = new ResearchRepository(db);
    this.emails = new EmailRepository(db);
    this.settings = new SettingsRepository(db);
    this.events = new EventRepository(db);
  }

  static open(path: string): Store {
    return new Store(openDatabase({ path }));
  }

  /** In-memory store for tests. Same schema, same code paths, no file. */
  static memory(): Store {
    return Store.open(":memory:");
  }

  close(): void {
    this.db.close();
  }

  /**
   * Header numbers for the dashboard.
   *
   * Rates are computed against sends, not against leads: a 40% open rate means
   * 40% of the emails that went out were opened. Dividing by total leads would
   * make the number drift downwards every time a lead is imported, which reads
   * as the campaign getting worse when nothing has changed.
   */
  stats(now: Date = new Date()): Stats {
    const settings = this.settings.get();
    const sentTotal = this.emails.countSentSince("");
    const sentToday = this.emails.countSentSince(startOfDay(now).toISOString());
    const opened = this.emails.countEngaged("opened");
    const replied = this.emails.countEngaged("replied");

    return {
      totalLeads: this.leads.count(),
      sentThisWeek: this.emails.countSentSince(daysAgo(now, 7).toISOString()),
      sentTotal,
      opened,
      replied,
      openRate: rate(opened, sentTotal),
      replyRate: rate(replied, sentTotal),
      awaitingReview: this.emails.countByStatus("draft"),
      approvedNotSent: this.emails.countByStatus("approved"),
      sentToday,
      remainingToday: Math.max(0, settings.dailySendLimit - sentToday),
    };
  }
}

/**
 * Midnight local time.
 *
 * Local, not UTC: "today's sends" has to line up with the operator's day or
 * the limit resets in the middle of their afternoon. The cost is that the
 * boundary moves if the machine's timezone changes, which for a single-
 * operator tool is the right trade.
 */
export function startOfDay(now: Date = new Date()): Date {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return start;
}

export function daysAgo(now: Date, days: number): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

/** Fraction in [0, 1], rounded to three places. Zero sends is 0, not NaN. */
function rate(part: number, whole: number): number {
  if (whole <= 0) return 0;
  return Math.round((part / whole) * 1000) / 1000;
}

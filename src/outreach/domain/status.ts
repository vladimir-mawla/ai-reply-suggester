/**
 * Lead status rules.
 *
 * Status is derived from what has actually happened, never set by hand from
 * the UI. Two rules make that safe:
 *
 *   1. Progress is monotonic. A lead that has replied does not fall back to
 *      "sent" because a late open event arrived out of order — providers
 *      deliver engagement webhooks unordered, and without this the dashboard
 *      would flicker backwards.
 *   2. Terminal states are sticky. `discarded` and `closed` are only left by
 *      an explicit operator action, so a stray provider event cannot revive a
 *      lead the operator has finished with.
 */

import type { LeadStatus } from "./types.js";

/** Pipeline order. Index doubles as the monotonic rank. */
export const LEAD_STATUS_ORDER: readonly LeadStatus[] = [
  "new",
  "researched",
  "drafted",
  "approved",
  "sent",
  "opened",
  "replied",
  "closed",
] as const;

/** States that only an operator action can move a lead out of. */
const TERMINAL: ReadonlySet<LeadStatus> = new Set<LeadStatus>([
  "closed",
  "discarded",
]);

/**
 * Position in the pipeline. `discarded` sits outside the ordering entirely —
 * it is not "less far along" than `new`, it is off the board — so it gets -1
 * and is handled by the terminal check before rank is ever consulted.
 */
export function statusRank(status: LeadStatus): number {
  const index = LEAD_STATUS_ORDER.indexOf(status);
  return index === -1 ? -1 : index;
}

/**
 * The status a lead should hold after an event that implies `next`.
 *
 * Returns the current status unchanged when the event is stale or the lead is
 * finished, which lets callers write `update(advanceStatus(current, "opened"))`
 * without branching on either case.
 */
export function advanceStatus(current: LeadStatus, next: LeadStatus): LeadStatus {
  if (TERMINAL.has(current)) return current;
  return statusRank(next) > statusRank(current) ? next : current;
}

/**
 * Statuses an operator may set directly.
 *
 * Everything else is a consequence of a pipeline action: you cannot mark a
 * lead "sent" in the UI, you send it. These three are decisions, not
 * observations, so they are the only ones exposed.
 */
export const OPERATOR_SETTABLE: readonly LeadStatus[] = [
  "new",
  "closed",
  "discarded",
] as const;

export function isOperatorSettable(status: string): status is LeadStatus {
  return (OPERATOR_SETTABLE as readonly string[]).includes(status);
}

export function isLeadStatus(value: string): value is LeadStatus {
  return (
    (LEAD_STATUS_ORDER as readonly string[]).includes(value) ||
    value === "discarded"
  );
}

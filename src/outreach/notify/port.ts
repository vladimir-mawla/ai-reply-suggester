/**
 * Notifications.
 *
 * The system deliberately does not act on replies — it tells a human and gets
 * out of the way. That makes this port the handover point of the whole
 * product, and it is why `notify` never throws: a failed Slack post must not
 * roll back the fact that a reply was recorded. The reply is in the database
 * either way; the notification is a convenience on top of it.
 */

export type NotificationKind = "reply" | "send_failure" | "drafts_ready";

export interface Notification {
  kind: NotificationKind;
  /** One line, suitable for a phone lock screen. */
  title: string;
  /** Detail. May be several lines. */
  body: string;
  leadId?: number;
}

export interface Notifier {
  readonly name: string;
  /** Never throws. Returns false when the notification could not be delivered. */
  notify(notification: Notification): Promise<boolean>;
}

/** Fans out to every configured channel; one failure does not stop the others. */
export class MultiNotifier implements Notifier {
  readonly name: string;

  constructor(private readonly notifiers: Notifier[]) {
    this.name = notifiers.map((notifier) => notifier.name).join(" + ") || "none";
  }

  async notify(notification: Notification): Promise<boolean> {
    const results = await Promise.all(
      this.notifiers.map((notifier) => notifier.notify(notification)),
    );
    return results.every(Boolean);
  }
}

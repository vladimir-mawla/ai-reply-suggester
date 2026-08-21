/**
 * Prints notifications to the terminal.
 *
 * The fallback when nothing else is configured, and the right default: a
 * notification nobody receives is worse than no notification, because the
 * operator believes they are covered.
 */

import type { Notification, Notifier } from "./port.js";

const PREFIX: Record<Notification["kind"], string> = {
  reply: "REPLY",
  send_failure: "SEND FAILED",
  drafts_ready: "DRAFTS READY",
};

export class ConsoleNotifier implements Notifier {
  readonly name = "console";

  constructor(private readonly write: (line: string) => void = console.log) {}

  async notify(notification: Notification): Promise<boolean> {
    this.write(
      `\n[${PREFIX[notification.kind]}] ${notification.title}\n${notification.body}\n`,
    );
    return true;
  }
}

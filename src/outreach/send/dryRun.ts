/**
 * The sender that does not send.
 *
 * This is the default, and the default matters: an outreach tool whose
 * out-of-the-box behaviour is to email strangers is one bad `--limit` away
 * from an incident. Wiring a real provider is a deliberate act.
 *
 * It writes each message to disk as an `.eml` file, which is not decoration —
 * `.eml` opens in any mail client, so the operator can see exactly what a
 * recipient would see, including how the line breaks land.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { EmailSender, OutgoingEmail, SendResult } from "./port.js";

export interface DryRunSenderOptions {
  /** Directory for the `.eml` files. Created on first send. */
  outboxDir?: string;
  fromAddress?: string;
  fromName?: string;
  /** Injectable for tests. */
  now?: () => Date;
}

export class DryRunSender implements EmailSender {
  readonly name = "dry-run (writes .eml files, sends nothing)";
  readonly live = false;

  private readonly outboxDir: string;
  private readonly fromAddress: string;
  private readonly fromName: string;
  private readonly now: () => Date;
  private counter = 0;

  constructor(options: DryRunSenderOptions = {}) {
    this.outboxDir = options.outboxDir ?? "data/outbox";
    this.fromAddress = options.fromAddress ?? "you@example.com";
    this.fromName = options.fromName ?? "Outreach";
    this.now = options.now ?? (() => new Date());
  }

  async send(message: OutgoingEmail): Promise<SendResult> {
    mkdirSync(this.outboxDir, { recursive: true });

    const id = `dryrun-${this.now().getTime()}-${++this.counter}`;
    const file = join(
      this.outboxDir,
      `${String(message.emailId).padStart(5, "0")}-${slug(message.company)}-${message.kind}.eml`,
    );

    writeFileSync(file, this.renderEml(message, id), "utf8");

    return { providerMessageId: id, detail: `written to ${file}` };
  }

  /**
   * A minimal but valid RFC 5322 message.
   *
   * Headers are ASCII-encoded where they have to be: a company name with an
   * accent in the To display name is common in this niche and would otherwise
   * produce a file that renders as mojibake in exactly the review step this
   * sender exists for.
   */
  private renderEml(message: OutgoingEmail, id: string): string {
    const headers = [
      `Date: ${this.now().toUTCString()}`,
      `Message-ID: <${id}@outreach.local>`,
      `From: ${encodeHeaderWord(this.fromName)} <${this.fromAddress}>`,
      `To: ${message.toName ? `${encodeHeaderWord(message.toName)} ` : ""}<${message.to}>`,
      `Subject: ${encodeHeaderWord(message.subject)}`,
      "MIME-Version: 1.0",
      'Content-Type: text/plain; charset="utf-8"',
      "Content-Transfer-Encoding: 8bit",
      "X-Outreach-Lead-Id: " + String(message.leadId),
      "X-Outreach-Email-Kind: " + message.kind,
    ];

    return `${headers.join("\r\n")}\r\n\r\n${message.body.replace(/\r?\n/g, "\r\n")}\r\n`;
  }
}

/** RFC 2047 encoded-word, applied only when the value is not plain ASCII. */
function encodeHeaderWord(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "lead"
  );
}

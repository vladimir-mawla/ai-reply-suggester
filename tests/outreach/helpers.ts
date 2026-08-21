/**
 * Test doubles.
 *
 * Every one of these is deliberately dumb: the point of the ports is that the
 * pipeline can be exercised end to end with no network, no key, and no clock,
 * so the tests assert on the rules rather than on the weather.
 */

import { Store } from "../../src/outreach/db/store.js";
import type { DraftPrompt, ModelDraftResult, OutreachModel } from "../../src/outreach/generate/model.js";
import type { OutreachDraft } from "../../src/outreach/generate/schema.js";
import type { Notification, Notifier } from "../../src/outreach/notify/port.js";
import type { EmailSender, OutgoingEmail, SendResult } from "../../src/outreach/send/port.js";
import type { Settings } from "../../src/outreach/domain/types.js";

/** A store with a complete sender profile, so generation is not blocked by setup. */
export function readyStore(overrides: Partial<Settings> = {}): Store {
  const store = Store.memory();

  store.settings.save({
    senderProfile: {
      name: "Vlad",
      headline: "Freelance developer building websites and automations for small teams.",
      email: "vlad@example.com",
      link: null,
      proofPoints: ["Built a rate-management workflow for a hotel group."],
      cvText: null,
    },
    offerTemplate: "I automate the repetitive parts of running a small operation.",
    targetNiche: "boutique hotels",
    ...overrides,
  });

  return store;
}

/** A draft that passes every quality gate, given research mentioning "courtyard". */
export function goodDraft(overrides: Partial<OutreachDraft> = {}): OutreachDraft {
  return {
    subject: "your courtyard breakfast service",
    opening:
      "You run breakfast in the courtyard and take reservations over WhatsApp, which means someone is retyping every booking by hand.",
    pitch:
      "I build small automations that move bookings from WhatsApp into whatever you already use, so nobody retypes anything. I did the same for a hotel group's rate updates.",
    cta: "Is the retyping actually costing you time, or have you already solved it?",
    basis: "breakfast in the courtyard, reservations taken over WhatsApp",
    ...overrides,
  };
}

/**
 * Returns a queued sequence of drafts or errors, one per call.
 *
 * A queue rather than a fixed value because the interesting tests are about
 * what happens on the *second* attempt.
 */
export class FakeModel implements OutreachModel {
  readonly prompts: DraftPrompt[] = [];
  private readonly queue: Array<OutreachDraft | Error>;
  private last: OutreachDraft | Error | undefined;

  constructor(queue: Array<OutreachDraft | Error>) {
    this.queue = [...queue];
  }

  async generate(prompt: DraftPrompt): Promise<ModelDraftResult> {
    this.prompts.push(prompt);

    // Once the queue runs dry the last response repeats, so a test about
    // exhausting the attempt budget only has to state the failure once.
    const next = this.queue.shift() ?? this.last;
    if (!next) throw new Error("FakeModel was given no responses.");
    this.last = next;

    if (next instanceof Error) throw next;

    return {
      draft: next,
      model: "fake-model",
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    };
  }
}

/** Records what it was asked to send; fails on the addresses it is told to. */
export class FakeSender implements EmailSender {
  readonly name = "fake";
  readonly sent: OutgoingEmail[] = [];

  constructor(
    readonly live = false,
    private readonly failFor: (message: OutgoingEmail) => Error | null = () => null,
  ) {}

  async send(message: OutgoingEmail): Promise<SendResult> {
    const failure = this.failFor(message);
    if (failure) throw failure;

    this.sent.push(message);
    return { providerMessageId: `fake-${message.emailId}` };
  }
}

export class FakeNotifier implements Notifier {
  readonly name = "fake";
  readonly notifications: Notification[] = [];

  async notify(notification: Notification): Promise<boolean> {
    this.notifications.push(notification);
    return true;
  }
}

/** Builds a minimal `Response` for the fetch doubles. */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function htmlResponse(html: string, status = 200, url = "https://example.com/"): Response {
  const response = new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
  // `Response.url` is read-only and empty for constructed responses; the
  // provider reads it to record what it actually fetched.
  Object.defineProperty(response, "url", { value: url });
  return response;
}

/** Days in the past, as an ISO string. */
export function daysAgoIso(days: number, from: Date = new Date()): string {
  return new Date(from.getTime() - days * 86_400_000).toISOString();
}

/**
 * Composition root.
 *
 * Every adapter choice — which model, which sender, which notifier — is made
 * exactly once, here, from the environment. The CLI and the dashboard both
 * build their world with this function, so a command and a button that claim
 * to do the same thing provably do.
 *
 * Missing configuration degrades rather than crashes. A dashboard that will
 * not start because no API key is set is useless for reviewing drafts, and
 * reviewing drafts is most of what the dashboard is for. Anything that
 * genuinely needs the missing key fails at the moment it is used, with a
 * message naming the variable to set.
 */

import { configFromEnv, type OutreachConfig } from "./config.js";
import { Store } from "./db/store.js";
import { EngagementService } from "./engagement.js";
import { ConfigurationError } from "./errors.js";
import { FollowUpService } from "./followup.js";
import {
  AnthropicOutreachModel,
  type DraftPrompt,
  type ModelDraftResult,
  type OutreachModel,
} from "./generate/model.js";
import { DraftService } from "./generate/service.js";
import { ConsoleNotifier } from "./notify/console.js";
import { MultiNotifier, type Notifier } from "./notify/port.js";
import { SlackNotifier } from "./notify/slack.js";
import { PerplexityResearchProvider } from "./research/perplexity.js";
import type { ResearchProvider } from "./research/port.js";
import { ResearchService } from "./research/service.js";
import { WebsiteResearchProvider } from "./research/website.js";
import { DryRunSender } from "./send/dryRun.js";
import { InstantlySender } from "./send/instantly.js";
import type { EmailSender } from "./send/port.js";
import { SendQueue } from "./send/queue.js";
import { WebhookSender } from "./send/webhook.js";

export interface Pipeline {
  config: OutreachConfig;
  store: Store;
  sender: EmailSender;
  notifier: Notifier;
  research: ResearchService;
  drafts: DraftService;
  queue: SendQueue;
  engagement: EngagementService;
  followUps: FollowUpService;
  /** Human-readable description of what is actually wired up, for `status`. */
  wiring: Wiring;
}

export interface Wiring {
  databasePath: string;
  model: string;
  modelReady: boolean;
  researchProviders: string[];
  sender: string;
  senderIsLive: boolean;
  notifier: string;
}

export interface BuildOptions {
  env?: NodeJS.ProcessEnv;
  config?: Partial<OutreachConfig>;
  /** Pre-built store, for tests and for the in-memory `--demo` mode. */
  store?: Store;
}

export function buildPipeline(options: BuildOptions = {}): Pipeline {
  const env = options.env ?? process.env;
  const config = { ...configFromEnv(env), ...options.config };

  const store = options.store ?? Store.open(config.databasePath);

  const providers: ResearchProvider[] = [new WebsiteResearchProvider()];
  const perplexity = PerplexityResearchProvider.fromEnv(env);
  if (perplexity) providers.push(perplexity);

  const modelReady = Boolean(env["ANTHROPIC_API_KEY"]);
  const model: OutreachModel = modelReady
    ? new AnthropicOutreachModel({
        config: { model: config.model, effort: config.effort, maxTokens: config.maxTokens },
      })
    : new UnconfiguredModel();

  const sender = selectSender(env, store);
  const notifier = selectNotifier(env);

  const research = new ResearchService(store, providers, {
    concurrency: config.researchConcurrency,
  });

  const drafts = new DraftService(store, model, {
    config: {
      maxAttempts: config.maxAttempts,
      baseDelayMs: config.baseDelayMs,
      maxDelayMs: config.maxDelayMs,
    },
  });

  const queue = new SendQueue(store, sender);
  const engagement = new EngagementService(store, notifier);
  const followUps = new FollowUpService(store, drafts, notifier);

  return {
    config,
    store,
    sender,
    notifier,
    research,
    drafts,
    queue,
    engagement,
    followUps,
    wiring: {
      databasePath: config.databasePath,
      model: config.model,
      modelReady,
      researchProviders: providers.map((provider) => provider.source),
      sender: sender.name,
      senderIsLive: sender.live,
      notifier: notifier.name,
    },
  };
}

/**
 * Sender precedence: a real provider if one is configured, otherwise the one
 * that writes files.
 *
 * Dry-run last and dry-run by default. Configuring a live sender is an
 * explicit act — two environment variables — and until then the worst a
 * mistake can do is fill a directory.
 */
function selectSender(env: NodeJS.ProcessEnv, store: Store): EmailSender {
  const instantly = InstantlySender.fromEnv(env);
  if (instantly) return instantly;

  const webhook = WebhookSender.fromEnv(env);
  if (webhook) return webhook;

  const profile = store.settings.get().senderProfile;
  return new DryRunSender({
    outboxDir: env["OUTREACH_OUTBOX"] ?? "data/outbox",
    fromAddress: profile.email,
    fromName: profile.name,
  });
}

function selectNotifier(env: NodeJS.ProcessEnv): Notifier {
  const slack = SlackNotifier.fromEnv(env);
  // Console stays on even with Slack configured: when a run is happening in a
  // terminal, the operator is looking at the terminal.
  return slack ? new MultiNotifier([slack, new ConsoleNotifier()]) : new ConsoleNotifier();
}

/**
 * Stands in for the model when no API key is set.
 *
 * Fails at the point of use with the fix in the message, rather than at
 * startup with a stack trace — the dashboard, the importer, and the review
 * queue all work perfectly well without a key.
 */
class UnconfiguredModel implements OutreachModel {
  async generate(_prompt: DraftPrompt): Promise<ModelDraftResult> {
    throw new ConfigurationError(
      "ANTHROPIC_API_KEY is not set, so no emails can be generated. Add it to .env (get one at https://console.anthropic.com/settings/keys).",
    );
  }
}

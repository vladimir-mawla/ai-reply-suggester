/**
 * The command line.
 *
 * Every stage of the pipeline is a command, and every command is safe to run
 * twice: research skips leads that already have some, drafting skips leads
 * that already have a draft, sending is bounded by a per-day counter rather
 * than a per-run one. That property is what makes this usable from cron
 * without a scheduler.
 *
 * The one command that can do something irreversible — `send` — asks first
 * unless told not to.
 */

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { buildPipeline, type Pipeline } from "./app.js";
import { importCsv } from "./csv.js";
import { describeUnfilledSettings } from "./db/settings.js";
import { daysAgo } from "./db/store.js";
import type { Settings } from "./domain/types.js";
import { seedDummyLeads } from "./seed.js";
import { createDashboardServer } from "./server/server.js";

/**
 * Loads `.env` from the package root if one exists.
 *
 * Lives in the entry point, never in the library: an application embedding
 * these services owns its own configuration loading, and a library that
 * mutates `process.env` behind its caller's back is a bad neighbour.
 */
function loadDotEnv(): void {
  const envPath = fileURLToPath(new URL("../../.env", import.meta.url));
  if (!existsSync(envPath)) return;

  try {
    process.loadEnvFile(envPath);
  } catch (error) {
    console.warn(
      `Could not parse ${envPath}: ${error instanceof Error ? error.message : error}`,
    );
  }
}

interface Args {
  command: string;
  positional: string[];
  flags: Map<string, string | true>;
}

function parseArgs(argv: string[]): Args {
  const [command = "help", ...rest] = argv;
  const positional: string[] = [];
  const flags = new Map<string, string | true>();

  for (let index = 0; index < rest.length; index++) {
    const token = rest[index] as string;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }

    const [name, inlineValue] = token.slice(2).split("=", 2);
    if (!name) continue;

    if (inlineValue !== undefined) {
      flags.set(name, inlineValue);
      continue;
    }

    const next = rest[index + 1];
    // `--yes` style flags take no value; `--limit 20` takes the next token.
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(name, next);
      index++;
    } else {
      flags.set(name, true);
    }
  }

  return { command, positional, flags };
}

function numberFlag(args: Args, name: string, fallback: number): number {
  const raw = args.flags.get(name);
  if (typeof raw !== "string") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const HELP = `outreach — research, draft, review and send cold emails

  setup
    init                      Create the database and print what to do next
    settings                  Show current settings and anything still unfilled
    cv <file>                 Load a .txt or .md CV into the sender profile
    seed                      Add 10 dummy leads with research, for a dry run

  leads
    import <file.csv>         Import leads   [--niche <name>]
    add                       Add one lead   --company --email [--name --website --niche --notes]
    leads                     List leads     [--status <s>] [--niche <n>] [--limit <n>]

  pipeline
    research                  Research leads that have none      [--limit <n>]
    draft                     Write first emails for researched leads [--limit <n>]
    review                    Print drafts awaiting review       [--limit <n>]
    approve                   Approve drafts    --id <n> | --all
    send                      Send approved emails, up to today's limit [--limit <n>] [--yes]
    followup                  Draft follow-ups that have come due [--limit <n>]
    sync                      Pull engagement events from the sending provider [--days <n>]

  dashboard
    serve                     Start the review dashboard [--port <n>] [--host <h>]

  status                      Show what is wired up and where the campaign stands
`;

async function main(): Promise<void> {
  loadDotEnv();

  const args = parseArgs(process.argv.slice(2));
  if (args.command === "help" || args.flags.has("help")) {
    console.log(HELP);
    return;
  }

  const pipeline = buildPipeline();

  try {
    await run(args, pipeline);
  } finally {
    // `serve` never reaches here; every other command should release the file.
    if (args.command !== "serve") pipeline.store.close();
  }
}

async function run(args: Args, pipeline: Pipeline): Promise<void> {
  const { store } = pipeline;

  switch (args.command) {
    case "init": {
      const problems = describeUnfilledSettings(store.settings.get());
      console.log(`Database ready at ${pipeline.config.databasePath}\n`);
      console.log(
        problems.length === 0
          ? "Settings look complete. Import leads with `outreach import leads.csv`."
          : `Before generating anything, fill these in:\n${problems.map((line) => `  - ${line}`).join("\n")}\n\nOpen the dashboard with \`outreach serve\`, or load a CV with \`outreach cv path/to/cv.txt\`.`,
      );
      return;
    }

    case "status": {
      const stats = store.stats();
      const allowance = pipeline.queue.allowance();
      const problems = describeUnfilledSettings(store.settings.get());

      console.log("Wiring");
      console.log(`  database   ${pipeline.wiring.databasePath}`);
      console.log(
        `  model      ${pipeline.wiring.model}${pipeline.wiring.modelReady ? "" : "  (ANTHROPIC_API_KEY is not set)"}`,
      );
      console.log(`  research   ${pipeline.wiring.researchProviders.join(", ")}`);
      console.log(
        `  sending    ${pipeline.wiring.sender}${pipeline.wiring.senderIsLive ? "  ** LIVE **" : ""}`,
      );
      console.log(`  notify     ${pipeline.wiring.notifier}`);

      console.log("\nCampaign");
      console.log(`  leads              ${stats.totalLeads}`);
      console.log(`  awaiting review    ${stats.awaitingReview}`);
      console.log(`  approved, unsent   ${stats.approvedNotSent}`);
      console.log(`  sent this week     ${stats.sentThisWeek}`);
      console.log(`  open rate          ${(stats.openRate * 100).toFixed(0)}%`);
      console.log(`  reply rate         ${(stats.replyRate * 100).toFixed(0)}%`);
      console.log(
        `  today              ${allowance.sentToday} sent, ${allowance.remaining} of ${allowance.dailyLimit} left`,
      );

      if (problems.length > 0) {
        console.log(`\nUnfinished setup:\n${problems.map((line) => `  - ${line}`).join("\n")}`);
      }
      return;
    }

    case "settings": {
      const settings = store.settings.get();
      console.log(JSON.stringify(redactCv(settings), null, 2));

      const problems = describeUnfilledSettings(settings);
      if (problems.length > 0) {
        console.log(`\nStill unfilled:\n${problems.map((line) => `  - ${line}`).join("\n")}`);
      }
      console.log("\nEdit these in the dashboard: `outreach serve`.");
      return;
    }

    case "cv": {
      const path = args.positional[0];
      if (!path) throw new Error("Usage: outreach cv <file.txt|file.md>");

      // Plain text only, deliberately. Parsing a PDF or a .docx well needs a
      // dependency, and parsing one badly produces a CV full of ligature
      // artefacts that the model then quotes back into an email.
      if (/\.(pdf|docx?|pages)$/i.test(path)) {
        throw new Error(
          `${path} is not plain text. Export it as .txt or .md first — "Save as → Plain text" in any word processor, or \`pdftotext cv.pdf cv.txt\`.`,
        );
      }

      const cvText = readFileSync(path, "utf8").trim();
      if (!cvText) throw new Error(`${path} is empty.`);

      const settings = store.settings.get();
      store.settings.save({ senderProfile: { ...settings.senderProfile, cvText } });

      console.log(
        `Loaded ${cvText.length.toLocaleString()} characters from ${path} into the sender profile.`,
      );
      console.log(
        "The model will pick the parts relevant to each recipient. Add two or three headline proof points in the dashboard as well — those are what it is allowed to state as evidence.",
      );
      return;
    }

    case "seed": {
      const summary = seedDummyLeads(store);
      console.log(
        `${summary.inserted} dummy leads added${summary.skipped ? `, ${summary.skipped} already present` : ""}.`,
      );
      console.log(
        "They are @example.com addresses with research already written. Run `outreach draft` next.",
      );
      return;
    }

    case "import": {
      const path = args.positional[0];
      if (!path) throw new Error("Usage: outreach import <file.csv> [--niche <name>]");

      const niche = args.flags.get("niche");
      const parsed = importCsv(
        readFileSync(path, "utf8"),
        typeof niche === "string" ? niche : undefined,
      );
      const summary = store.leads.addMany(parsed.leads);

      console.log(`${summary.inserted} imported, ${summary.skipped} already on the list.`);
      for (const row of [...parsed.skipped, ...summary.invalid]) {
        console.log(`  row ${row.row}: ${row.reason}`);
      }
      if (parsed.ignoredColumns.length > 0) {
        console.log(`  columns ignored: ${parsed.ignoredColumns.join(", ")}`);
      }
      return;
    }

    case "add": {
      const company = args.flags.get("company");
      const email = args.flags.get("email");
      if (typeof company !== "string" || typeof email !== "string") {
        throw new Error("Usage: outreach add --company <name> --email <address> [--name …]");
      }

      const { lead, duplicate } = store.leads.add({
        company,
        email,
        contactName: stringFlag(args, "name"),
        website: stringFlag(args, "website"),
        niche: stringFlag(args, "niche"),
        notes: stringFlag(args, "notes"),
      });

      console.log(
        duplicate
          ? `${lead.email} is already on the list as ${lead.company} (#${lead.id}).`
          : `Added ${lead.company} (#${lead.id}).`,
      );
      return;
    }

    case "leads": {
      const status = stringFlag(args, "status");
      const niche = stringFlag(args, "niche");
      const leads = store.leads.list({
        ...(status ? { status: status as never } : {}),
        ...(niche ? { niche } : {}),
        limit: numberFlag(args, "limit", 50),
      });

      if (leads.length === 0) {
        console.log("No leads match.");
        return;
      }
      for (const lead of leads) {
        console.log(
          `#${String(lead.id).padEnd(4)} ${lead.status.padEnd(11)} ${lead.company.slice(0, 34).padEnd(35)} ${lead.email}`,
        );
      }
      return;
    }

    case "research": {
      const limit = numberFlag(args, "limit", 25);
      console.log(`Researching up to ${limit} leads…\n`);

      const service = pipeline.research;
      const summary = await service.researchPending(limit);

      for (const outcome of summary.outcomes) {
        console.log(`${outcome.usable ? "  ok  " : "  --  "}${outcome.lead.company}: ${outcome.detail}`);
      }
      console.log(`\n${summary.succeeded} researched, ${summary.failed} failed.`);
      return;
    }

    case "draft": {
      const limit = numberFlag(args, "limit", 25);
      console.log(`Drafting up to ${limit} emails…\n`);

      const summary = await pipeline.drafts.draftPending(limit);
      for (const failure of summary.failures) {
        console.log(`  --  ${failure.lead.company}: ${failure.reason}`);
      }
      console.log(`\n${summary.drafted} drafted, ${summary.failed} failed.`);
      console.log(
        `Tokens: ${summary.usage.inputTokens.toLocaleString()} in (${summary.usage.cacheReadInputTokens.toLocaleString()} from cache), ${summary.usage.outputTokens.toLocaleString()} out.`,
      );
      console.log("\nReview them with `outreach review`, or in the dashboard.");
      return;
    }

    case "review": {
      const drafts = pipeline.store.emails.list({
        status: "draft",
        limit: numberFlag(args, "limit", 20),
      });

      if (drafts.length === 0) {
        console.log("Nothing awaiting review.");
        return;
      }

      for (const { email, lead } of drafts) {
        console.log("─".repeat(72));
        console.log(`#${email.id}  ${lead.company}  <${lead.email}>  [${email.kind}]`);
        console.log(`Subject: ${email.subject}`);
        console.log(`Basis:   ${email.basis}`);
        console.log();
        console.log(email.body);
        console.log();
      }
      console.log("─".repeat(72));
      console.log(
        `${drafts.length} awaiting review. Approve with \`outreach approve --id <n>\` or \`--all\`.`,
      );
      return;
    }

    case "approve": {
      const id = numberFlag(args, "id", 0);
      const all = args.flags.has("all");
      if (!id && !all) throw new Error("Usage: outreach approve --id <n> | --all");

      const targets = all
        ? store.emails.list({ status: "draft", limit: 500 }).map((row) => row.email)
        : [store.emails.require(id)];

      let approved = 0;
      for (const email of targets) {
        try {
          store.emails.approve(email.id);
          store.leads.advance(email.leadId, "approved");
          store.events.add({ leadId: email.leadId, emailId: email.id, kind: "approved" });
          approved += 1;
        } catch (error) {
          console.log(`  #${email.id}: ${error instanceof Error ? error.message : error}`);
        }
      }

      console.log(`${approved} approved. Send them with \`outreach send\`.`);
      return;
    }

    case "send": {
      const allowance = pipeline.queue.allowance();
      const requested = numberFlag(args, "limit", allowance.remaining);
      const count = Math.min(requested, allowance.remaining, store.stats().approvedNotSent);

      if (count <= 0) {
        console.log(
          allowance.remaining === 0
            ? `Today's limit of ${allowance.dailyLimit} is used up (${allowance.sentToday} sent).`
            : "Nothing is approved. Approve some drafts first.",
        );
        return;
      }

      const spacing = store.settings.get().sendSpacingSeconds;
      console.log(
        `About to send ${count} email${count === 1 ? "" : "s"} via ${pipeline.sender.name}, ${spacing}s apart.`,
      );

      if (pipeline.sender.live && !args.flags.has("yes")) {
        const confirmed = await confirm("This sends real email. Continue? [y/N] ");
        if (!confirmed) {
          console.log("Nothing sent.");
          return;
        }
      }

      const summary = await pipeline.queue.run({ limit: count });
      for (const failure of summary.failures) {
        console.log(`  --  ${failure.lead.company}: ${failure.reason}`);
      }
      console.log(
        `\n${summary.sent} sent, ${summary.failed} failed.${summary.stoppedBecause ? ` Stopped: ${summary.stoppedBecause}.` : ""}`,
      );
      return;
    }

    case "followup": {
      const summary = await pipeline.followUps.draftDue({ limit: numberFlag(args, "limit", 50) });
      for (const failure of summary.failures) {
        console.log(`  --  ${failure.lead.company}: ${failure.reason}`);
      }
      console.log(
        `${summary.due} due, ${summary.drafted} drafted, ${summary.failed} failed, ${summary.closed} leads closed.`,
      );
      if (summary.drafted > 0) console.log("They need approving like any other draft.");
      return;
    }

    case "sync": {
      if (!pipeline.sender.fetchEvents) {
        console.log(
          `${pipeline.sender.name} does not support polling. Point its webhook at POST /api/webhooks/engagement instead, or mark replies by hand in the dashboard.`,
        );
        return;
      }

      const since = daysAgo(new Date(), numberFlag(args, "days", 7)).toISOString();
      const summary = await pipeline.engagement.syncFromProvider(pipeline.sender, since);
      console.log(
        `${summary.fetched} events, ${summary.matched} matched, ${summary.unmatched} unmatched, ${summary.replies} new replies.`,
      );
      return;
    }

    case "serve": {
      const port = numberFlag(args, "port", pipeline.config.port);
      // Loopback by default: this server can spend money and holds real
      // people's addresses. Binding elsewhere is an explicit choice, and the
      // token below is what makes it a defensible one.
      const host = stringFlag(args, "host") ?? "127.0.0.1";
      const token = process.env["OUTREACH_DASHBOARD_TOKEN"];

      const server = createDashboardServer({ pipeline, token });
      server.listen(port, host, () => {
        console.log(`Dashboard on http://${host}:${port}`);
        if (host !== "127.0.0.1" && host !== "localhost" && !token) {
          console.warn(
            "WARNING: bound to a non-local address with no OUTREACH_DASHBOARD_TOKEN set. Anyone who can reach this port can send email as you.",
          );
        }
      });

      const shutdown = (): void => {
        server.close(() => {
          pipeline.store.close();
          process.exit(0);
        });
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      return;
    }

    default:
      console.log(`Unknown command "${args.command}".\n\n${HELP}`);
      process.exitCode = 1;
  }
}

function stringFlag(args: Args, name: string): string | null {
  const value = args.flags.get(name);
  return typeof value === "string" ? value : null;
}

/** The CV is thousands of lines and would bury everything else. */
function redactCv(settings: Settings): unknown {
  const cv = settings.senderProfile.cvText;
  return {
    ...settings,
    senderProfile: {
      ...settings.senderProfile,
      cvText: cv ? `[${cv.length.toLocaleString()} characters loaded]` : null,
    },
  };
}

function confirm(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    process.stdout.write(question);
    process.stdin.setEncoding("utf8");
    process.stdin.once("data", (data) => {
      process.stdin.pause();
      resolve(/^y(es)?$/i.test(String(data).trim()));
    });
  });
}

main().catch((error: unknown) => {
  console.error(`\n${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

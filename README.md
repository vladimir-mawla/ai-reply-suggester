# Outreach

A semi-automated cold email system. It researches a prospect, writes an email
grounded in what it found, and holds that email in a review queue until you
approve it. Then it sends — spaced out, under a daily ceiling, and never twice
to the same person.

It is built for one person doing their own outreach: a freelancer with a CV, a
niche, and a list of companies. You paste your CV in once; the model picks the
parts of it that matter to each recipient, so you do not maintain one pitch per
vertical.

The interesting part is not the automation. It is the set of things the system
refuses to do:

- **It will not send anything you have not read.** Approval is a database state
  that the send queue checks immediately before every send, not a habit.
- **It will not write an opening line it cannot source.** Every draft names the
  researched fact it is built on, and that claim is checked against the stored
  research before the draft is ever shown to you.
- **It will not exceed the daily limit**, however many emails are approved, and
  however many times you run the command.
- **It will not send a third follow-up**, and it cancels a queued follow-up the
  moment someone replies.
- **It will not reply for you.** A reply notifies a human and stops.

---

## Quick start

Requires Node 22.5 or newer. No native dependencies — it uses `node:sqlite`.

```bash
npm install
cp .env.example .env          # add your ANTHROPIC_API_KEY
npm run outreach -- init
```

Tell it who you are. The CV goes in whole; it is only ever sent to the model,
never to a recipient.

```bash
npm run outreach -- cv ~/cv.md      # .txt or .md
npm run dashboard                    # then fill in the Settings tab
```

In **Settings**, fill in your name, your email, one line on what you do, and
two or three **proof points** — the concrete, checkable claims the model is
allowed to use as evidence. It will not invent others, and it will not generate
anything at all until these are filled in.

Now do a full dry run against ten fake hotels:

```bash
npm run outreach -- seed      # 10 dummy leads, research already written
npm run outreach -- draft     # writes 10 emails
npm run outreach -- review    # read them in the terminal
npm run outreach -- approve --all
npm run outreach -- send      # writes .eml files to data/outbox — sends nothing
```

Open one of the files in `data/outbox`. That is exactly what a recipient would
see. Nothing was delivered: the addresses are `@example.com`, and no sending
provider is configured yet.

## The real workflow

```bash
npm run outreach -- import leads.csv --niche "boutique hotels"
npm run outreach -- research --limit 30    # reads their websites
npm run outreach -- draft --limit 30       # one model call each, usually
npm run dashboard                          # review, edit, approve in batches
npm run outreach -- send --limit 20        # spaced out, capped by settings
```

Then, every couple of days:

```bash
npm run outreach -- followup   # drafts follow-ups that have come due
npm run outreach -- send
```

Any column names close to `company`, `email`, `contact`, `website`, `niche` and
`notes` are matched on import — only `email` is required. Addresses you already
have are skipped, never duplicated.

### Your CSV has no email addresses

That is deliberate: this system does not scrape them. Get them from Apollo's
free tier, a directory, or the hotel's own contact page, and put them in the
file yourself.

---

## The pipeline

Every stage is safe to run twice. Research skips leads that already have some,
drafting skips leads that already have a draft, and sending is bounded by a
per-day counter rather than a per-run one — which is what makes all of this
usable from `cron` without a scheduler.

**1. Research.** Fetches the lead's website — homepage plus up to two pages that
look like they describe the business — and strips it to text. With
`PERPLEXITY_API_KEY` set, it also asks Perplexity what has been said about them
recently. Everything it finds is stored per lead, including failures, so you
can see what the model was working from before you trust the email.

**2. Generation.** One Claude call per email, with your CV, proof points, offer
and rules in the system prompt (identical across the batch, so it is cached) and
the research in the user turn. The model returns four parts — subject, opening,
pitch, call to action — plus a fifth field, `basis`, naming the researched fact
the opening rests on.

**3. Quality gates.** Before a draft is stored it is checked, deterministically:
no "I hope this email finds you well", no surviving `[merge fields]`, no spam
trigger phrases, no faked `Re:`, a call to action that is a question rather than
a demand for a meeting, and length limits per part. Most importantly, the
`basis` is checked against the research corpus — a draft built on a fact that
appears nowhere in what was actually found is rejected. A rejected draft is
retried with the failures quoted back into the prompt, so the second attempt is
a corrected brief rather than another roll of the dice.

**4. Review.** The dashboard lists drafts with the lead beside them. Approve in
batches, edit and re-approve, or discard. Editing an approved email drops it
back to draft, because the approval attached to text that no longer exists.

**5. Sending.** Approved emails go out oldest-approved-first, spaced by
`sendSpacingSeconds`, until the daily limit is reached. Approval is re-checked
before each send, so un-approving something mid-run works. Three consecutive
failures abort the run rather than burning through forty addresses against a
provider that is down.

**6. Follow-ups.** After `followUpDelayDays` with no reply — by default only for
people who opened — a follow-up is drafted and put in the same review queue.
Never more than two. After the last one goes unanswered the lead is closed.

**7. Replies.** A reply stamps the email, stops every scheduled follow-up for
that lead including ones already approved, and notifies you. Nothing is sent in
response.

---

## Sending

By default nothing is delivered: emails are written to `data/outbox` as `.eml`
files. Configuring a live sender is an explicit act.

### Option A — POST to a URL you control (recommended)

Set `OUTREACH_WEBHOOK_URL` and each approved email arrives at your endpoint as:

```json
{
  "to": "rana@example.com",
  "to_name": "Rana Haddad",
  "company": "Beit Zeitoun",
  "subject": "your courtyard breakfast service",
  "body": "Hi Rana,\n\n…",
  "lead_id": 12,
  "email_id": 34,
  "kind": "initial"
}
```

Point it at Make, n8n, a small Lambda, an SMTP relay, Lemlist, Smartlead —
anything. Set `OUTREACH_WEBHOOK_SECRET` and the body is signed as
`x-outreach-signature: sha256=…`, which is worth doing for an endpoint whose
job is to send email to whoever the body names. Return `{"message_id": "…"}` and
that id is stored, so engagement webhooks can be matched back to the email.

### Option B — Instantly.ai

Set `INSTANTLY_API_KEY` and `INSTANTLY_CAMPAIGN_ID`. Instantly is
campaign-shaped rather than message-shaped: it does not accept a finished email,
it accepts a lead added to a campaign that sends on its own warmed schedule. The
adapter therefore adds each lead with the generated body in its
`personalization` field, which is the standard way to send AI-written copy
through it.

**Two things this requires of you.** The campaign must already exist, and its
template must be the personalization variable — a campaign whose template is
real copy will send that copy instead, and nothing here can detect it. And
Instantly's own limits and sending window apply on top of ours, so `sent_at` in
this database means *handed over*, not *delivered*.

The endpoint and base URL are configurable (`INSTANTLY_BASE_URL`) because they
belong to a vendor. Check the request shape in
[`src/outreach/send/instantly.ts`](src/outreach/send/instantly.ts) against
Instantly's current docs before you turn this on — it was written without
access to them.

### Tracking opens and replies

Providers that support webhooks should POST to
`/api/webhooks/engagement`, guarded by `OUTREACH_WEBHOOK_INBOUND_SECRET`:

```json
{ "event_type": "email_opened", "message_id": "…", "email": "rana@example.com" }
```

`event_type` is matched loosely — anything containing `open`, `click`, `reply`
or `bounce` is understood.

If you are sending from a personal mailbox with no webhooks at all, that is a
first-class path too: open the lead in the dashboard and click **They replied**.
It does everything the webhook would, including cancelling queued follow-ups.

---

## Settings

Two kinds of configuration, split by a simple rule: if changing it changes the
emails, it lives in the database and is editable in the dashboard. If it changes
how the machine runs, it is an environment variable.

**In the dashboard** (Settings tab): your name, email, headline, link, proof
points, and CV; the offer template; the target niche; the daily send limit
(default 20, capped at 200); seconds between sends (default 360); days before a
follow-up (default 3); maximum follow-ups (default 2); and whether follow-ups
require an open.

**In `.env`**: API keys, the sending provider, the Slack webhook, the database
path, the model and effort, retry attempts, research concurrency, and the
dashboard port. See [`.env.example`](.env.example).

Start the daily limit at 20 and leave it there for a few weeks. A new sending
domain that opens at 100/day gets filtered; one that ramps from 20 does not.

## The dashboard

```bash
npm run dashboard          # http://127.0.0.1:4321
```

Stats, a review queue with batch approval, a lead table with filters and a
detail view showing the raw research and full history, a CSV importer, and the
settings form. The pipeline buttons run in the background so a research pass
over thirty sites does not hold a request open.

It binds to loopback by default and that default is load-bearing: this server
can spend money and holds real people's addresses. If you bind it anywhere else,
set `OUTREACH_DASHBOARD_TOKEN` — it will warn you if you do not.

---

## Design decisions

### The model is asked for parts, not for an email

Assembly — the greeting, the spacing, the sign-off — is formatting, and
formatting is code's job. Asking for parts means the greeting is right when
there is no contact name, the sign-off is identical every time, and none of it
costs output tokens or model discretion. It also makes the parts checkable:
you cannot measure "is this opening specific" against a blob of prose.

### Grounding is checked, not requested

The prompt asks for a specific opening. The check is what makes it true. Every
draft must state the researched fact it rests on, and at least half of that
statement's significant words must appear in the research actually collected for
that lead. Matching is by five-character prefix, so a paraphrase still passes —
this is a hallucination detector, not a plagiarism detector, and a false
rejection costs one retry while a false pass costs a prospect.

This is the same principle the [reply suggester](docs/reply-suggester.md) uses
for escalation: anything a rule can decide should not be left to the model's
judgement. A model asked "was that opening generic?" will say no.

### Rejections are fed back into the retry

A retry that repeats the identical prompt is a coin flip. Each failed check is
quoted into the next attempt, so attempt two is better informed rather than
merely luckier — which is what makes three attempts enough and makes the gates
cost almost nothing in practice.

### The CV goes in the system prompt

Not because it is instructions, but because it is the longest constant part of
the prompt. Sender profile, proof points, offer and rules are byte-identical for
every lead in a batch, so they sit behind one cache breakpoint; the per-lead
research goes in the user turn where it cannot invalidate the prefix. Across
thirty leads that is twenty-nine cache hits on thousands of tokens.

### Engagement timestamps are write-once

Providers re-deliver webhooks and deliver them out of order. "First open" is a
fact; "most recent re-delivery of the first open" is noise. The same reasoning
makes lead status monotonic — a late open event cannot drag a lead that has
already replied back to `opened`.

### Every provider is a port

Research, sending, and notification are one-method interfaces. The rules that
matter — approval, the daily limit, spacing, the follow-up cap — live above
those interfaces, so writing a new sending adapter cannot lose them. It also
means the whole pipeline is tested end to end with no network, no API key, and
no clock.

### The dry-run sender writes `.eml`

Not a log line and not JSON. `.eml` opens in any mail client, so you can see
exactly what a recipient sees, including how the line breaks land and whether
an accented name survived the headers.

---

## Layout

```
src/outreach/
  app.ts             composition root — every adapter choice, made once
  cli.ts             the commands
  csv.ts             import, with forgiving header matching
  config.ts          runtime defaults and env overrides
  errors.ts          error taxonomy: what is worth retrying
  engagement.ts      opens, clicks, replies, bounces, and what they cancel
  followup.ts        the at-most-two rule
  seed.ts            ten dummy leads with research, for a dry run
  domain/            types and the lead status rules
  db/                schema and repositories — every query lives here
  research/          port, website scraper, Perplexity, orchestration
  generate/          schema, prompts, quality gates, generation service
  send/              port, dry-run, webhook, Instantly, and the queue
  notify/            port, console, Slack
  server/            dashboard API, background jobs, and the page itself
tests/outreach/      143 tests, no network, no key
```

## What it does not do

- It does not find or scrape email addresses.
- It does not send anything you have not approved.
- It does not reply to replies.
- It does not send more than the daily limit, whatever you approve.
- It does not verify deliverability, warm a domain, or manage DNS. Use a real
  sending provider for that; this system decides *what* to send and *when*.

## Also in this repository

[**Reply suggester**](docs/reply-suggester.md) — a separate library that drafts
customer-support replies with a deterministic escalation policy. It shares this
repo's retry helper and its house style, and nothing else.

## License

MIT — see [LICENSE](LICENSE).

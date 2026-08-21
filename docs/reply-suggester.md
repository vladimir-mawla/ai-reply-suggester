# Reply suggester

An AI-powered reply suggester for a customer support inbox. Give it a customer
message; it returns a validated draft reply, a tone, a confidence level, and a
decision about whether a human needs to look at the thread before anything is
sent.

It is written in TypeScript against the Anthropic API, and it is small on
purpose. The interesting part isn't the size — it's the set of guarantees it
makes about what a support agent can be shown.

```ts
import { ReplySuggester } from "ai-reply-suggester";

const suggester = new ReplySuggester();

const suggestion = await suggester.suggest({
  customerName: "Sarah",
  subject: "My order never arrived",
  body: "I ordered 3 weeks ago and still nothing. This is unacceptable.",
});

console.log(suggestion.draft);             // ready-to-send reply text
console.log(suggestion.tone);              // "empathetic"
console.log(suggestion.confidence);        // "high" | "medium" | "low"
console.log(suggestion.escalate);          // true → route to a human
console.log(suggestion.escalationReasons); // ["legal_threat", ...]
console.log(suggestion.meta);              // model, attempts, latency, tokens
```

## Running it

Requires Node 22.5 or newer (the outreach system in the same repo uses `node:sqlite`).

```bash
npm install
cp .env.example .env   # add your ANTHROPIC_API_KEY
npm run demo
```

> This document covers the reply-suggester library only. The cold-email
> outreach system that shares this repository is documented in the
> [main README](../README.md).

The demo reads `.env` from the project root via Node's built-in
`process.loadEnvFile` — no `dotenv` dependency. That loading happens in the demo
runner, not in the library: `ReplySuggester` never touches `process.env` on its
own, so an application embedding it keeps control of its own configuration. If
you'd rather not use a file, export `ANTHROPIC_API_KEY` in your shell instead.

The demo walks three fixtures — a plain complaint, a billing dispute over the
escalation threshold, and a legal threat — and prints what the agent's UI would
receive for each.

```bash
npm test        # 42 tests, no API key needed, no network calls
npm run typecheck
npm run build
```

## Design decisions

### The model cannot return prose

The output shape is declared as a Zod schema and passed to the API as a
structured-output format, so the model is constrained at decode time. There is
no "please respond in this exact JSON format" instruction, no markdown-fence
stripping, and no hand-rolled JSON repair — the class of bug those workarounds
exist to paper over cannot occur.

Structured outputs guarantee *shape*, not *substance*, so the same schema is
re-validated on our side and backed by a semantic floor: a response with an
empty `draft` is schema-valid and useless, so `isUsableDraft` rejects it and the
request is retried. A malformed generation triggers a retry rather than
surfacing garbage to the agent.

### Escalation is computed twice, and the model can only ratchet it up

This is the part I find most interesting. Deciding "should a human see this?"
is a judgment call, and the model is genuinely good at the fuzzy end of it — a
customer who is quietly furious, a request that is technically in policy but
obviously wrong to auto-answer.

What it must not do is *lower* the bar on cases the business has already decided
about. So escalation is computed in two places:

- **Deterministic rules** (`src/escalation.ts`) run over the raw message text.
  Legal threats, account-security language, and billing disputes at or above a
  configurable threshold each set a flag. These are pure functions, unit-tested,
  and reproducible without a model in the loop.
- **The model's own call**, constrained by an explicit rule set in the system
  prompt rather than open-ended judgment.

The final decision is the **union**. The model can escalate a thread the rules
missed; it cannot de-escalate one the rules caught. `escalationReasons` records
every rule that fired, so a reviewer can see *why* — `model_judgment` is one
value among several, not the whole answer.

Low confidence is itself an escalation reason. A draft the model doesn't trust
is not a draft anyone should be one click away from sending.

### Failure degrades into a routing decision, not an exception

`suggest()` never throws for a model-side failure. An inbox tool that throws on
a bad generation has just moved the outage into the agent's workflow.

When every attempt fails, the caller gets a **degraded suggestion**: empty
`draft`, `confidence: "low"`, `escalate: true`, `meta.degraded: true`, and
`generation_failed` in the reasons. The draft is empty deliberately — filling it
with an apology template would look sendable, and an agent skimming a queue
would send it. Any deterministic escalation reasons detected before the failure
survive onto this path, because those never depended on the model in the first
place.

### Retries know what is worth retrying

Exponential backoff with **full jitter** — a uniform draw over the whole backoff
window rather than a fixed delay. Without jitter, a fleet of workers that all
hit a 429 at the same instant retries at the same instant, and the retry storm
is worse than the original spike.

Retryability is a property of the error type, decided once, never string-matched
from a message:

| Outcome | Retry? | Why |
| --- | --- | --- |
| Schema validation failure | yes | Generation is non-deterministic; the next attempt may conform |
| `stop_reason: "max_tokens"` | yes | Reasoning length varies between attempts |
| Rate limit / 5xx / connection error | yes | Transient by definition |
| `stop_reason: "refusal"` | **no** | An identical request gets an identical decision — route it to a human |
| 400 / 401 / 403 / 404 | **no** | The request itself is wrong; retrying wastes budget |

The SDK client is constructed with `maxRetries: 0`. Leaving the SDK's own
retries on would silently multiply them — three of ours wrapped around two of
its own is nine calls, not three — and the two backoff windows would not compose
the way either layer intends. One retry policy, one place.

### The provider lives behind a one-method port

`ReplyModel` has a single method and provider-agnostic types.
`AnthropicReplyModel` is the only file that imports the Anthropic SDK.
Everything above it — escalation policy, retry, degradation, metadata — is
tested against a scripted fake, which is why the suite needs no API key, makes
no network calls, and runs in under a second.

### Smaller things that matter in production

- **The system prompt is a frozen module constant.** Prompt caching is a prefix
  match, so anything that varies per request (customer name, thread history)
  lives in the user turn instead. A cache breakpoint sits on the system block; it
  starts paying off once the prefix clears the model's minimum cacheable length,
  and costs nothing before then. A unit test asserts that per-request data never
  leaks into the cached prefix.
- **Customer text is fenced in labelled tags.** Not a security boundary on its
  own — the real boundary is that this model has no tools and its output is
  reviewed by a human — but it measurably reduces confusion on messages that
  contain instruction-like text.
- **Logs are redacted at the source.** Retry logging is exactly the code path
  that ends up shipping raw message bodies to a log aggregator, so emails, phone
  numbers, and long digit runs are masked before anything is written.
- **`effort: "medium"` by default.** The model isn't exploring a codebase; it's
  writing five sentences against a fixed rule set. `maxTokens` is set well above
  what a reply needs so adaptive reasoning has headroom and responses aren't
  truncated mid-sentence.

## Configuration

Defaults live in `src/config.ts` and can be overridden per instance or, for the
subset ops should be able to change without a deploy, by environment variable:

| Option | Default | Env var |
| --- | --- | --- |
| `model` | `claude-opus-5` | `REPLY_SUGGESTER_MODEL` |
| `effort` | `medium` | `REPLY_SUGGESTER_EFFORT` |
| `maxAttempts` | `3` | `REPLY_SUGGESTER_MAX_ATTEMPTS` |
| `maxTokens` | `4096` | — |
| `baseDelayMs` / `maxDelayMs` | `200` / `5000` | — |
| `disputeEscalationCents` | `10000` ($100) | — |

```ts
const suggester = new ReplySuggester({
  config: { effort: "low", disputeEscalationCents: 25_00 },
  onRetry: (info) => metrics.increment("reply_suggester.retry", info.attempt),
});
```

## Layout

```
src/
  types.ts        Domain types — product contract, provider-independent
  config.ts       Defaults and environment overrides
  schema.ts       Output contract (Zod) + semantic floor
  prompt.ts       Frozen system prompt, per-request user turn
  escalation.ts   Deterministic rules + policy union
  retry.ts        Backoff with full jitter
  model.ts        ReplyModel port + Anthropic adapter + retryability
  suggester.ts    Orchestration and graceful degradation
  redact.ts       PII masking for logs
  cli.ts          Demo runner
tests/            Unit tests, no network
```

## What this is not

It doesn't send email, store threads, or manage a queue — it produces one
suggestion for one message and hands back enough metadata for the surrounding
system to decide what to do with it. The escalation rules are English-language
heuristics tuned for an e-commerce inbox; a real deployment would tune the
vocabulary against its own ticket history and reconcile the thresholds with the
refund policy they encode.

## License

MIT

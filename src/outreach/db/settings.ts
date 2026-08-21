/**
 * Settings.
 *
 * Stored as JSON under one key per top-level field, so the dashboard can save
 * a single setting without read-modify-writing the whole blob and clobbering a
 * change made in another tab.
 *
 * `get()` always returns a complete, valid `Settings`: stored values are
 * merged over the defaults and then validated, so a hand-edited row or a
 * setting added in a later version can never leave the pipeline holding an
 * undefined limit. A stored value that fails validation is dropped in favour
 * of the default rather than throwing — a bad `dailySendLimit` should not take
 * the dashboard down.
 */

import type { DatabaseSync } from "node:sqlite";

import type { SenderProfile, Settings } from "../domain/types.js";
import { nowIso, text, type Row } from "./database.js";

/**
 * Placeholders, not example data.
 *
 * They are written to be obviously unfilled, and `describeUnfilledSettings`
 * below refuses generation while they are still in place. The alternative —
 * plausible-looking defaults — risks an email going out signed with someone
 * else's name.
 */
export const PLACEHOLDER_NAME = "Your Name";
export const PLACEHOLDER_EMAIL = "you@example.com";

export const DEFAULT_SETTINGS: Settings = {
  senderProfile: {
    name: PLACEHOLDER_NAME,
    headline:
      "Freelance developer building websites and internal automations for small operating businesses.",
    email: PLACEHOLDER_EMAIL,
    link: null,
    proofPoints: [],
    cvText: null,
  },
  offerTemplate:
    "I build the software that removes repetitive work from small operating teams — websites that actually convert, and automations that connect the tools you already pay for so nobody is retyping data between them. Most engagements start as a single narrow workflow, shipped in two to three weeks.",
  targetNiche: "",
  // 20 is a deliverability floor, not a target. A new sending domain that
  // opens at 100/day gets filtered; one that ramps from 20 does not.
  dailySendLimit: 20,
  // ~6 minutes between sends. Enough that a day's batch is not one burst.
  sendSpacingSeconds: 360,
  followUpDelayDays: 3,
  followUpRequiresOpen: true,
  maxFollowUps: 2,
};

/** Keys the dashboard may write. Anything else in a PATCH body is ignored. */
const SETTING_KEYS = [
  "senderProfile",
  "offerTemplate",
  "targetNiche",
  "dailySendLimit",
  "sendSpacingSeconds",
  "followUpDelayDays",
  "followUpRequiresOpen",
  "maxFollowUps",
] as const;

type SettingKey = (typeof SETTING_KEYS)[number];

export class SettingsRepository {
  constructor(private readonly db: DatabaseSync) {}

  get(): Settings {
    const rows = this.db.prepare("SELECT key, value FROM settings").all() as Row[];
    const stored = new Map<string, unknown>();

    for (const row of rows) {
      const key = text(row["key"]);
      try {
        stored.set(key, JSON.parse(text(row["value"])));
      } catch {
        // Unparseable row: fall through to the default for that key.
      }
    }

    return normaliseSettings(Object.fromEntries(stored));
  }

  /** Writes only the keys present in `patch`. Unknown keys are ignored, not an error. */
  save(patch: Partial<Settings>): Settings {
    const merged = normaliseSettings({ ...this.get(), ...patch });
    const statement = this.db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    );

    for (const key of SETTING_KEYS) {
      if (!(key in patch)) continue;
      statement.run(key, JSON.stringify(merged[key]), nowIso());
    }

    return this.get();
  }
}

/** Merges partial, possibly hand-edited input over the defaults and clamps every number. */
export function normaliseSettings(input: Record<string, unknown>): Settings {
  const profile = normaliseProfile(input["senderProfile"]);

  return {
    senderProfile: profile,
    offerTemplate: stringOr(input["offerTemplate"], DEFAULT_SETTINGS.offerTemplate),
    targetNiche: stringOr(input["targetNiche"], DEFAULT_SETTINGS.targetNiche),
    // The upper bound is not arbitrary: past ~200/day from one mailbox you are
    // in bulk-sender territory and need infrastructure this tool does not
    // manage. Refusing to store a bigger number is safer than honouring it.
    dailySendLimit: intInRange(input["dailySendLimit"], 0, 200, DEFAULT_SETTINGS.dailySendLimit),
    sendSpacingSeconds: intInRange(
      input["sendSpacingSeconds"],
      0,
      86_400,
      DEFAULT_SETTINGS.sendSpacingSeconds,
    ),
    followUpDelayDays: intInRange(input["followUpDelayDays"], 1, 60, DEFAULT_SETTINGS.followUpDelayDays),
    followUpRequiresOpen:
      typeof input["followUpRequiresOpen"] === "boolean"
        ? input["followUpRequiresOpen"]
        : DEFAULT_SETTINGS.followUpRequiresOpen,
    maxFollowUps: intInRange(input["maxFollowUps"], 0, 2, DEFAULT_SETTINGS.maxFollowUps) as 0 | 1 | 2,
  };
}

function normaliseProfile(value: unknown): SenderProfile {
  const raw = (value ?? {}) as Record<string, unknown>;
  const fallback = DEFAULT_SETTINGS.senderProfile;

  const proofPoints = Array.isArray(raw["proofPoints"])
    ? raw["proofPoints"]
        .filter((point): point is string => typeof point === "string")
        .map((point) => point.trim())
        .filter((point) => point.length > 0)
    : fallback.proofPoints;

  return {
    name: stringOr(raw["name"], fallback.name),
    headline: stringOr(raw["headline"], fallback.headline),
    email: stringOr(raw["email"], fallback.email),
    link: nullableString(raw["link"]),
    proofPoints,
    cvText: nullableString(raw["cvText"]),
  };
}

/**
 * Everything still holding a placeholder, as human-readable phrases.
 *
 * The generator calls this and refuses to run while it is non-empty. That is a
 * deliberate hard stop rather than a warning: an email signed "Your Name" that
 * reaches a prospect costs more than a blocked batch.
 */
export function describeUnfilledSettings(settings: Settings): string[] {
  const problems: string[] = [];
  const { senderProfile } = settings;

  if (!senderProfile.name.trim() || senderProfile.name === PLACEHOLDER_NAME) {
    problems.push("sender name is still the placeholder");
  }
  if (!senderProfile.email.trim() || senderProfile.email === PLACEHOLDER_EMAIL) {
    problems.push("sender email is still the placeholder");
  }
  if (!senderProfile.headline.trim()) {
    problems.push("sender headline is empty");
  }
  if (!settings.offerTemplate.trim()) {
    problems.push("offer template is empty");
  }
  if (senderProfile.proofPoints.length === 0 && !senderProfile.cvText?.trim()) {
    problems.push(
      "no proof points and no CV — the model has no evidence to write from and will not invent any",
    );
  }

  return problems;
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function nullableString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function intInRange(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

/**
 * Log redaction.
 *
 * Support messages are dense with personal data, and retry logging is exactly
 * the code path that ends up shipping raw message bodies to a log aggregator.
 * Everything this library logs goes through here first.
 */

const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
// Deliberately loose: over-redacting a log line costs nothing.
const PHONE = /\+?\d[\d\s().-]{7,}\d/g;
const LONG_DIGIT_RUN = /\b\d{9,}\b/g;

/** Replaces emails, phone numbers, and long digit runs with placeholders. */
export function redact(text: string): string {
  return text
    .replace(EMAIL, "[email]")
    .replace(LONG_DIGIT_RUN, "[number]")
    .replace(PHONE, "[phone]");
}

/** Redacts and truncates, for log lines that only need a recognisable excerpt. */
export function redactExcerpt(text: string, maxLength = 120): string {
  const clean = redact(text).replace(/\s+/g, " ").trim();
  return clean.length <= maxLength ? clean : `${clean.slice(0, maxLength - 1)}…`;
}

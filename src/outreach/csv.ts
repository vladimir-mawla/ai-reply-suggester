/**
 * CSV import.
 *
 * Hand-rolled rather than a dependency, because the requirement is narrow and
 * the failure mode of getting it wrong is loud: a lead list with a quoted
 * company name containing a comma. That case, escaped quotes, CRLF endings,
 * and a UTF-8 BOM are the four things real exports actually contain, and they
 * are all handled here.
 *
 * Header matching is deliberately forgiving. The operator's list comes from
 * Apollo, a hotel directory, or a spreadsheet a colleague made, and none of
 * them agree on whether the column is "Company", "Business Name", or
 * "Organization". Rejecting a file over a header name is a bad trade when the
 * alternative is a synonym table.
 */

import type { LeadInput } from "./domain/types.js";

/** Parses CSV text into rows of raw strings. The first row is the header. */
export function parseCsv(input: string): string[][] {
  // A BOM would otherwise become part of the first header name, silently
  // breaking the match on the most important column.
  const text = input.replace(/^﻿/, "");

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;

  for (let index = 0; index < text.length; index++) {
    const char = text[index];

    if (quoted) {
      if (char === '"') {
        // A doubled quote inside a quoted field is a literal quote.
        if (text[index + 1] === '"') {
          field += '"';
          index++;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      // Swallow the LF of a CRLF pair so it does not open an empty row.
      if (char === "\r" && text[index + 1] === "\n") index++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }

  // A file that does not end in a newline still has a last row.
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((entry) => entry.some((value) => value.trim().length > 0));
}

/** Header synonyms, in priority order. First match wins. */
const COLUMN_SYNONYMS: Record<keyof LeadInput, string[]> = {
  company: ["company", "companyname", "business", "businessname", "organization", "organisation", "account", "hotel", "hotelname"],
  email: ["email", "emailaddress", "contactemail", "workemail", "primaryemail", "mail"],
  contactName: [
    "contactname", "contactperson", "contact", "name", "fullname", "firstname",
    "person", "pointofcontact", "owner", "gm", "generalmanager", "manager",
  ],
  website: ["website", "url", "site", "domain", "companywebsite", "web", "homepage"],
  niche: ["niche", "industry", "sector", "vertical", "category", "segment", "type"],
  notes: ["notes", "note", "context", "comment", "comments", "description", "detail", "details"],
};

export interface CsvImportResult {
  leads: LeadInput[];
  /** Header names that matched nothing. Reported so a typo is visible. */
  ignoredColumns: string[];
  /** Rows that could not be turned into a lead at all. */
  skipped: Array<{ row: number; reason: string }>;
}

/**
 * Maps parsed rows onto leads.
 *
 * Validation of the resulting leads happens in the repository — one place, so
 * a lead added through the dashboard form is held to the same standard as one
 * imported from a file.
 */
export function csvToLeads(rows: string[][], defaultNiche?: string): CsvImportResult {
  const [header, ...body] = rows;
  const result: CsvImportResult = { leads: [], ignoredColumns: [], skipped: [] };

  if (!header) return result;

  const normalisedHeader = header.map(normaliseHeader);
  const indexes = new Map<keyof LeadInput, number>();

  for (const [field, synonyms] of Object.entries(COLUMN_SYNONYMS) as Array<
    [keyof LeadInput, string[]]
  >) {
    for (const synonym of synonyms) {
      const index = normalisedHeader.indexOf(synonym);
      if (index !== -1) {
        indexes.set(field, index);
        break;
      }
    }
  }

  const used = new Set(indexes.values());
  result.ignoredColumns = header.filter(
    (name, index) => !used.has(index) && name.trim().length > 0,
  );

  if (!indexes.has("email")) {
    result.skipped.push({
      row: 1,
      reason: `No email column found. Columns seen: ${header.join(", ")}`,
    });
    return result;
  }

  body.forEach((row, offset) => {
    const value = (field: keyof LeadInput): string | null => {
      const index = indexes.get(field);
      if (index === undefined) return null;
      const cell = row[index]?.trim();
      return cell && cell.length > 0 ? cell : null;
    };

    const email = value("email");
    if (!email) {
      result.skipped.push({ row: offset + 2, reason: "no email in this row" });
      return;
    }

    // A row with an address but no company name is still worth importing; the
    // domain is a better guess than dropping the lead on the floor.
    const company = value("company") ?? companyFromEmail(email);

    result.leads.push({
      company,
      email,
      contactName: value("contactName"),
      website: value("website"),
      niche: value("niche") ?? defaultNiche ?? null,
      notes: value("notes"),
    });
  });

  return result;
}

/** Convenience wrapper: text in, leads out. */
export function importCsv(text: string, defaultNiche?: string): CsvImportResult {
  return csvToLeads(parseCsv(text), defaultNiche);
}

function normaliseHeader(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** `gm@beit-hotel.com` becomes `Beit Hotel` — a placeholder the operator can fix. */
function companyFromEmail(email: string): string {
  const domain = email.split("@")[1] ?? email;
  const label = domain.split(".")[0] ?? domain;
  return label
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

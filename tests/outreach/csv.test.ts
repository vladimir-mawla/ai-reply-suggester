import { describe, expect, it } from "vitest";

import { csvToLeads, importCsv, parseCsv } from "../../src/outreach/csv.js";

describe("parseCsv", () => {
  it("keeps commas inside quoted fields", () => {
    const rows = parseCsv('company,email\n"Beit Zeitoun, Beirut",rana@example.com\n');
    expect(rows[1]).toEqual(["Beit Zeitoun, Beirut", "rana@example.com"]);
  });

  it("unescapes doubled quotes", () => {
    const rows = parseCsv('name\n"The ""Old"" House"\n');
    expect(rows[1]?.[0]).toBe('The "Old" House');
  });

  it("handles CRLF line endings and a trailing row without a newline", () => {
    const rows = parseCsv("a,b\r\n1,2\r\n3,4");
    expect(rows).toEqual([
      ["a", "b"],
      ["1", "2"],
      ["3", "4"],
    ]);
  });

  it("strips a UTF-8 BOM so the first header still matches", () => {
    const rows = parseCsv("﻿email\nrana@example.com\n");
    expect(rows[0]?.[0]).toBe("email");
  });

  it("drops blank lines", () => {
    expect(parseCsv("a\n\n\nb\n")).toEqual([["a"], ["b"]]);
  });
});

describe("csvToLeads", () => {
  it("matches header synonyms case- and punctuation-insensitively", () => {
    const result = csvToLeads(
      parseCsv(
        "Business Name,Work Email,Contact Person,Web Site,Industry\nCedar Ridge,sam@cedar.example,Samir Khoury,cedar.example,hotels\n",
      ),
    );

    expect(result.leads[0]).toMatchObject({
      company: "Cedar Ridge",
      email: "sam@cedar.example",
      contactName: "Samir Khoury",
      website: "cedar.example",
      niche: "hotels",
    });
  });

  it("falls back to the email domain when there is no company column", () => {
    const result = importCsv("email\ngm@beit-zeitoun.example\n");
    expect(result.leads[0]?.company).toBe("Beit Zeitoun");
  });

  it("applies a default niche only to rows that do not carry one", () => {
    const result = importCsv("email,niche\na@x.example,spas\nb@y.example,\n", "hotels");
    expect(result.leads.map((lead) => lead.niche)).toEqual(["spas", "hotels"]);
  });

  it("reports the columns it ignored, so a typo is visible", () => {
    const result = importCsv("email,linkedln_url\na@x.example,foo\n");
    expect(result.ignoredColumns).toEqual(["linkedln_url"]);
  });

  it("refuses a file with no email column and says which columns it saw", () => {
    const result = importCsv("company,phone\nCedar,123\n");
    expect(result.leads).toHaveLength(0);
    expect(result.skipped[0]?.reason).toContain("company, phone");
  });

  it("skips rows with a blank email and numbers them as the spreadsheet does", () => {
    const result = importCsv("company,email\nA,a@x.example\nB,\n");
    expect(result.leads).toHaveLength(1);
    expect(result.skipped[0]?.row).toBe(3);
  });
});

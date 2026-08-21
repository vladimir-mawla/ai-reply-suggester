/**
 * Ten dummy leads, with their research already filled in.
 *
 * The point of a dummy batch is to exercise drafting, review, and sending
 * without emailing anybody — so the addresses are all `@example.com`, which
 * RFC 2606 reserves precisely so that nothing can be delivered to them.
 *
 * The research is written in rather than fetched. Pointing the scraper at ten
 * invented domains would fail ten times and teach nothing; what the operator
 * actually needs to see on day one is what a good draft looks like when the
 * research is good, so they can recognise a bad one later.
 */

import type { Store } from "./db/store.js";

interface SeedLead {
  company: string;
  contactName: string;
  email: string;
  website: string;
  niche: string;
  notes: string;
  research: string;
}

const SEED_LEADS: SeedLead[] = [
  {
    company: "Beit Zeitoun",
    contactName: "Rana Haddad",
    email: "rana@beitzeitoun.example.com",
    website: "https://beitzeitoun.example.com",
    niche: "boutique hotels",
    notes: "Met their F&B manager at a trade show; they run everything on spreadsheets.",
    research:
      "Beit Zeitoun is a 14-room restored townhouse hotel in Gemmayzeh, Beirut, open since 2018. The site describes 'a house, not a hotel' and lists a rooftop breakfast, a courtyard bar, and long-stay rates for remote workers. Booking is by WhatsApp or an enquiry form — there is no online booking engine. A news page announced a second property in Batroun opening next spring.",
  },
  {
    company: "Cedar Ridge Retreats",
    contactName: "Samir Khoury",
    email: "samir@cedarridge.example.com",
    website: "https://cedarridge.example.com",
    niche: "boutique hotels",
    notes: "",
    research:
      "Cedar Ridge Retreats operates three mountain guesthouses in the Chouf, 8 to 22 rooms each. The site emphasises hiking packages and a shuttle from Beirut. Rates are published as a static PDF updated seasonally. The contact page lists a single mobile number for all three properties, and the FAQ says reservation confirmations are sent manually within 24 hours.",
  },
  {
    company: "Marsa Bay Hotel Group",
    contactName: "Lina Farah",
    email: "lina@marsabay.example.com",
    website: "https://marsabay.example.com",
    niche: "hotel management",
    notes: "Manage 6 properties across UAE and Jordan.",
    research:
      "Marsa Bay manages six independent properties across Dubai, Sharjah and Aqaba on management contracts. Their site pitches owners on 'revenue management, distribution, and brand'. A careers page lists two open revenue-analyst roles, and a case study claims a 19% ADR lift at an Aqaba property after re-pricing. Distribution is described as 'across 40+ channels'.",
  },
  {
    company: "Nile House Collection",
    contactName: "Omar Said",
    email: "omar@nilehouse.example.com",
    website: "https://nilehouse.example.com",
    niche: "boutique hotels",
    notes: "",
    research:
      "Nile House Collection runs two Cairo guesthouses and a Luxor dahabiya. The site is bilingual Arabic/English and lists group itineraries for tour operators. Their blog posts twice a month about Egyptology walks. Enquiries go through a Google Form. A banner advertises a new 9-room property in Aswan taking bookings from October.",
  },
  {
    company: "Petra Stone Lodges",
    contactName: "Dana Nasser",
    email: "dana@petrastone.example.com",
    website: "https://petrastone.example.com",
    niche: "boutique hotels",
    notes: "Very seasonal — most revenue in two months.",
    research:
      "Petra Stone Lodges is an 11-room lodge in Wadi Musa with an attached restaurant. The homepage leads with a stargazing terrace and Bedouin dinner. They list partnerships with four inbound tour operators. Reviews quoted on the site mention slow email replies during peak season. Rates vary by month in a table maintained by hand.",
  },
  {
    company: "Souk Lane Apartments",
    contactName: "Karim Aoun",
    email: "karim@souklane.example.com",
    website: "https://souklane.example.com",
    niche: "serviced apartments",
    notes: "",
    research:
      "Souk Lane operates 26 serviced apartments across two Beirut buildings, marketed to relocating professionals and medical tourists. The site lists monthly and weekly rates and a 'concierge on WhatsApp' promise. A blog post from two months ago announced they had taken over management of a third building. Check-in instructions are described as emailed individually the day before arrival.",
  },
  {
    company: "Gulf Coast Hospitality",
    contactName: "Yousef Al Marri",
    email: "yousef@gulfcoasthosp.example.com",
    website: "https://gulfcoasthosp.example.com",
    niche: "hotel management",
    notes: "",
    research:
      "Gulf Coast Hospitality is an asset manager with four hotels in Ras Al Khaimah and Fujairah, three of them independent and one franchised. Their owner-facing page promises monthly reporting packs and a 'single dashboard'. A press release describes taking on a 120-key property in Fujairah, with a stated aim of consolidating four separate PMS instances.",
  },
  {
    company: "Amman Old Town Suites",
    contactName: "Hala Barakat",
    email: "hala@ammanoldtown.example.com",
    website: "https://ammanoldtown.example.com",
    niche: "boutique hotels",
    notes: "",
    research:
      "Amman Old Town Suites is a 19-suite property near the Roman Theatre, family-run since 2011. The site advertises airport transfers, a cooking class, and corporate long-stay rates. Their booking page redirects to a single OTA. An 'updates' section mentions a refurbishment finishing this quarter and a new rooftop restaurant.",
  },
  {
    company: "Levant Stay",
    contactName: "Maya Chidiac",
    email: "maya@levantstay.example.com",
    website: "https://levantstay.example.com",
    niche: "hotel management",
    notes: "Referral from a former colleague.",
    research:
      "Levant Stay provides back-office services — reservations, revenue, and guest messaging — to independent hotels in Lebanon and Cyprus, currently naming nine client properties. Their pricing page charges per room per month. A recent post describes hiring two reservations agents to cover night shifts and calls guest-message response time their 'main quality metric'.",
  },
  {
    company: "Red Sea Boutique Hotels",
    contactName: "Tarek Fahmy",
    email: "tarek@redseaboutique.example.com",
    website: "https://redseaboutique.example.com",
    niche: "boutique hotels",
    notes: "",
    research:
      "Red Sea Boutique Hotels runs two dive-focused properties in Dahab and El Gouna, 16 and 30 rooms. The site sells dive packages bundled with accommodation and lists course schedules per week. Package bookings are described as 'confirmed by our team by email'. A notice says the El Gouna property closes for three weeks in August for maintenance.",
  },
];

export interface SeedSummary {
  inserted: number;
  skipped: number;
}

/**
 * Idempotent: re-seeding an already-seeded database adds nothing, so the
 * command is safe to run twice while finding your feet.
 */
export function seedDummyLeads(store: Store): SeedSummary {
  const summary: SeedSummary = { inserted: 0, skipped: 0 };

  for (const seed of SEED_LEADS) {
    const { lead, duplicate } = store.leads.add({
      company: seed.company,
      contactName: seed.contactName,
      email: seed.email,
      website: seed.website,
      niche: seed.niche,
      notes: seed.notes || null,
    });

    if (duplicate) {
      summary.skipped += 1;
      continue;
    }

    store.research.add({
      leadId: lead.id,
      source: "manual",
      raw: seed.research,
      fetchedUrl: seed.website,
      ok: true,
    });
    store.leads.advance(lead.id, "researched");
    store.events.add({
      leadId: lead.id,
      kind: "seeded",
      detail: "Dummy lead with pre-written research.",
    });

    summary.inserted += 1;
  }

  return summary;
}

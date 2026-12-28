/**
 * Country-level location data, shared by the pre-filter, the relocation heuristic, and
 * the phone-country combobox heuristic — user request (2026-07-28): "we will also need
 * a filter for country, like lets say someone is using this for US and someone is using
 * this for India."
 *
 * Before this, "United States" was the only wildcard `profile.preferences.locations`
 * understood, hardcoded in three separate places (prefilter.ts, choice.ts's relocation
 * heuristic, choice.ts's phone-country heuristic) — a second country meant editing all
 * three. This is the one table all three now read from; adding a country later is one
 * new entry here, not three separate edits.
 *
 * Deliberately a short, curated list — not a full ISO-3166 country database. Add an
 * entry when a real user actually needs that country, the same "curated, not crawled"
 * principle the company registry already follows.
 */

export interface CountryProfile {
  /** Canonical name — this is what gets stored in `profile.preferences.locations` and what `choice.ts` returns as a `ChoicePlan.desired` value. */
  name: string;
  /** Other phrasings that mean "this country, as a wildcard" in a user's stated preferences. */
  aliases: string[];
  /**
   * Positive evidence a posting's `locationRaw` is actually in this country — the
   * country's own name/abbreviation plus its major states/cities. Matching requires
   * *this* kind of positive evidence, not just the absence of a different country's name
   * — see prefilter.ts's `passesLocationFilter` for why an absence-based check let a
   * real non-US posting through undetected.
   */
  indicator: RegExp;
  /**
   * Country calling code(s), digits only, no "+". Used by `countryForPhone` to answer a
   * "Country" phone-selector combobox from the profile's phone number. Longest match
   * wins where codes could otherwise nest, though none of the seeded countries collide.
   */
  callingCodes: string[];
  /**
   * ISO 3166-1 alpha-2, uppercase. Not decoration — several ATS list APIs speak this and
   * nothing else, so it's what lets the country preference be pushed *server-side* before
   * a single posting is transferred: SmartRecruiters takes `?country=in`, and Lever tags
   * every posting with a bare `"country": "GB"`. Workday is the exception and matches on
   * `name`/`aliases` instead, because its facet values are spelled out in full.
   */
  iso2: string;
}

export const COUNTRY_PROFILES: CountryProfile[] = [
  {
    name: 'United States',
    // "united states of america" is here for the ATS side, not the user side: Workday
    // country facets are matched by exact descriptor (see workday.ts), and Salesforce's
    // board spells it out in full where NVIDIA's says "United States".
    aliases: ['united states', 'united states of america', 'anywhere in the us', 'anywhere in the u.s.', 'usa', 'us', 'u.s.', 'u.s.a.'],
    indicator:
      /\b(US|U\.S\.|USA|United States)\b|\b(AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)\b|\b(Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming)\b/,
    callingCodes: ['1'],
    iso2: 'US',
  },
  {
    name: 'India',
    aliases: ['india', 'anywhere in india', 'bharat'],
    // No bare 2-letter code ("IN") on purpose — that collides with Indiana's postal
    // abbreviation and with the word "in" itself; the full country name plus its major
    // tech-hiring cities is unambiguous enough without one.
    indicator:
      /\bIndia\b|\b(Bangalore|Bengaluru|Mumbai|Delhi|New Delhi|Gurgaon|Gurugram|Hyderabad|Pune|Chennai|Noida|Kolkata|Ahmedabad|Chandigarh|Jaipur|Kochi|Cochin|Coimbatore|Thiruvananthapuram|Trivandrum|Indore|Nagpur|Vadodara|Surat|Mohali)\b/i,
    callingCodes: ['91'],
    iso2: 'IN',
  },
];

/** Which of the user's stated location preferences are country-level wildcards, resolved to their full profile. */
export function resolveWildcardCountries(locations: string[]): CountryProfile[] {
  const lower = locations.map((l) => l.trim().toLowerCase());
  return COUNTRY_PROFILES.filter((c) => c.aliases.some((a) => lower.includes(a)));
}

/**
 * Country name for a phone number, by its leading calling code — e.g. `+1 (555)
 * 123-4567` -> "United States", `+91 98765 43210` -> "India". Returns null for a number
 * that doesn't start with a known code, rather than guessing; the caller (choice.ts)
 * already treats null as "don't answer" for the same reason.
 */
export function countryForPhone(phone: string): string | null {
  const digits = phone.replace(/[^\d]/g, '');
  if (!digits) return null;
  // Longest code first so a country whose code is a prefix of another's can't shadow it
  // (none of the seeded entries actually collide, but this keeps future additions safe).
  const byCodeLengthDesc = [...COUNTRY_PROFILES].sort(
    (a, b) => Math.max(...b.callingCodes.map((c) => c.length)) - Math.max(...a.callingCodes.map((c) => c.length)),
  );
  for (const country of byCodeLengthDesc) {
    if (country.callingCodes.some((code) => digits.startsWith(code))) return country.name;
  }
  return null;
}

/**
 * Location preference as a weight, not a filter.
 *
 * An off-list city must never drop a posting — it must only lose ground to an equally good
 * on-list one. That is a multiplier, and the floor is deliberately high (0.70, not 0.3): a
 * 95-fit role in an unlisted city still outranks a 65-fit role in a first-choice one.
 *
 * Kept generic rather than hard-coded to India — `CITY_TIERS` is data, and the US profile
 * this project also serves can supply its own without touching the scorer.
 */

/** Weight applied to the role score. Tier 3 is "anywhere else", never zero. */
export const TIER_WEIGHTS: Record<number, number> = {
  1: 1.0,
  2: 0.92,
  3: 0.7,
};

/**
 * Remote sits just under tier 2. It is genuinely good — it removes the problem entirely —
 * but Indian "remote" postings are frequently hybrid-in-practice with an unstated base
 * city, so it would be wrong to rank it above a named first-choice city.
 */
const REMOTE_WEIGHT = 0.9;

/**
 * Unstated location. Deliberately *above* the tier-3 floor: a posting that simply didn't
 * put a city in the text it gave us is not evidence of a bad location, and the pre-fetch
 * country filter has already established it is in the right country. Penalising silence
 * as though it were Chennai would bury postings for a formatting choice.
 */
const UNKNOWN_WEIGHT = 0.85;

/**
 * Lowercase city name → tier. Aliases are listed explicitly rather than normalized by
 * rule because the pairs are historical renames with no shared stem (Bombay/Mumbai,
 * Gurgaon/Gurugram), and a stemmer would match neither.
 */
export const CITY_TIERS: Record<string, number> = {
  // Tier 1 — stated first preference.
  bangalore: 1,
  bengaluru: 1,
  blr: 1,
  hyderabad: 1,
  secunderabad: 1,
  hyd: 1,

  // Tier 2 — stated second preference.
  pune: 2,
  gurgaon: 2,
  gurugram: 2,
  mumbai: 2,
  bombay: 2,
  navi_mumbai: 2,
  thane: 2,
  noida: 2,
  'greater noida': 2,
  // NCR umbrella terms resolve to tier 2 because two of the four second-choice cities
  // (Gurgaon, Noida) *are* NCR — a posting saying "Delhi NCR" is very likely one of them.
  // Plain "New Delhi" is not on the user's list and is left to tier 3 below.
  ncr: 2,
  'delhi ncr': 2,
  'national capital region': 2,
};

export interface LocationVerdict {
  tier: number;
  weight: number;
  /** The city that decided it, for the UI to show. */
  matched: string | null;
  remote: boolean;
}

/**
 * Scores a posting's location from whatever text the ATS gave us plus any cities the
 * feature extraction found.
 *
 * Takes the best (lowest-numbered) tier across every city mentioned, because a posting
 * listing "Bangalore, Chennai, Pune" is an opportunity in Bangalore — the presence of
 * other offices is not a penalty, and taking the worst or the first would make the score
 * depend on the order the ATS happened to list offices in.
 */
export function scoreLocation(locationRaw: string, extractedCities: string[] = []): LocationVerdict {
  const haystack = locationRaw.toLowerCase();
  const remote = /\bremote\b|\bwork from home\b|\bwfh\b|\banywhere\b/.test(haystack);

  let bestTier = Number.POSITIVE_INFINITY;
  let matched: string | null = null;

  const consider = (name: string, tier: number): void => {
    if (tier < bestTier) {
      bestTier = tier;
      matched = name;
    }
  };

  for (const [city, tier] of Object.entries(CITY_TIERS)) {
    // Word-boundary match so "pune" doesn't fire inside "Puneet" and "blr" doesn't fire
    // inside a URL slug.
    const needle = city.replace(/_/g, ' ');
    if (new RegExp(`\\b${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(haystack)) {
      consider(needle, tier);
    }
  }
  for (const city of extractedCities) {
    const tier = CITY_TIERS[city.toLowerCase().trim()];
    if (tier !== undefined) consider(city, tier);
  }

  if (bestTier !== Number.POSITIVE_INFINITY) {
    return { tier: bestTier, weight: TIER_WEIGHTS[bestTier] ?? TIER_WEIGHTS[3]!, matched, remote };
  }
  if (remote) return { tier: 3, weight: REMOTE_WEIGHT, matched: 'remote', remote: true };

  const stated = haystack.trim().length > 0 && !/^(india|in)$/.test(haystack.trim());
  return stated
    ? { tier: 3, weight: TIER_WEIGHTS[3]!, matched: null, remote: false }
    : { tier: 3, weight: UNKNOWN_WEIGHT, matched: null, remote: false };
}

/** Human-readable tier label for the UI. */
export function tierLabel(tier: number, matched: string | null, remote: boolean): string {
  if (matched && matched !== 'remote') {
    const name = matched.charAt(0).toUpperCase() + matched.slice(1);
    return tier === 1 ? `${name} — first choice` : tier === 2 ? `${name} — second choice` : name;
  }
  if (remote) return 'Remote';
  return matched === null ? 'Other location' : matched;
}

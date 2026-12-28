/**
 * Cheap, deterministic filtering over the full job corpus — location, title/role, and
 * seniority — before any LLM call touches a single posting. Per MVP.md §4: a full
 * registry sweep is ~4.7M input tokens; cutting thousands of postings down to a few
 * dozen candidates here is the single most important cost decision in the system, not
 * an optimization to skip.
 *
 * Deliberately lenient, not the final relevance judgment. This only needs to rule out
 * postings that are unambiguously the wrong role or place — a false negative here loses
 * a real opportunity for good, so when a signal is genuinely unclear, this lets the
 * posting through and leaves the actual judgment call to the scoring step (Phase 4's
 * LLM call), which has real context to reason with instead of a keyword list.
 *
 * Runs in two places (2026-07-31), not one. Originally this only ever saw a full `Job`,
 * because Greenhouse and Ashby hand over an entire board — descriptions included — in a
 * single request, so there was nothing to save by filtering earlier. Workday does not:
 * its list endpoint returns a title and a path, and the description costs one extra
 * request *per posting*, which for a single company is thousands of requests against a
 * free public API for postings that are mostly in the wrong country to begin with. So
 * these same checks now also run against a `JobStub` — whatever a list endpoint gives up
 * before the detail fetch — as a **pre-fetch** filter. Same functions, same leniency,
 * same country table; the only difference is how much of the posting exists yet.
 */

import type { JobCategory } from '../discovery/category.ts';
import { classifyCategory } from '../discovery/category.ts';
import type { Job } from '../discovery/types.ts';
import type { Profile } from '../profile/schema.ts';
import { resolveWildcardCountries } from './countries.ts';

/**
 * The least a posting can be and still be filterable — what an ATS list endpoint hands
 * over before you pay for the full record. `Job` satisfies this structurally, so every
 * existing caller passing a whole posting keeps working unchanged.
 */
export interface JobStub {
  title: string;
  locationRaw: string;
  /** Absent on list endpoints that don't report one; the checks below cope either way. */
  departments?: string[];
}

/**
 * Does this posting's location plausibly match the user's stated location preferences?
 *
 * For a country-level wildcard preference ("United States", "India", ...) this requires
 * **positive** evidence the posting is actually in one of the user's wanted countries,
 * not merely the absence of some *other*, differently-named country. An absence-based
 * rule is not a hypothetical risk: a real "Software Engineer, Argentina" posting once
 * passed this filter, scored, and was **actually submitted** to Ramp, because a
 * hand-maintained blocklist of "known foreign places" didn't happen to include
 * Argentina. A blocklist of every country in the world can never be complete, and every
 * omission costs a wrong application to a real company — this checks the country the
 * user actually wants instead.
 *
 * Generalized (2026-07-28) from US-only to any country in `countries.ts`'s table, per
 * explicit request: this project now applies to postings from more than one country,
 * not just the US.
 *
 * Still deliberately lenient in the ambiguous direction: a multi-office posting listing
 * any wanted-country option passes, and a bare "Remote" with no place named at all
 * passes, since the scoring step has the full description to judge with. What doesn't
 * pass is a location that names somewhere, and that somewhere shows no sign of being in
 * any country the user actually wants.
 *
 * That bare-"Remote" leniency is the one piece the user can turn off, via
 * `preferences.remoteOk` (2026-07-29 — MVP.md §9.3, "if remote can be a problem, in the
 * UI we can have a toggle of show remote or not"). It is scoped precisely to the
 * ambiguous case: `remoteOk: false` drops postings that say remote and name *no place at
 * all*, because those are as likely to be remote-within-some-other-country as
 * remote-anywhere. It does not drop "Remote — New York", which names a wanted place and
 * is simply a remote job the user can hold. `null` (never asked) keeps the old lenient
 * behaviour, so this can't quietly start filtering for an existing profile.
 */
export function passesLocationFilter(job: JobStub, profile: Profile): boolean {
  const locations = profile.preferences.locations;
  if (locations.length === 0) return true; // no stated preference — don't filter on it

  const wantedCountries = resolveWildcardCountries(locations);
  if (wantedCountries.length > 0) {
    const raw = job.locationRaw.trim();
    if (!raw) return true; // nothing stated — leave the judgment to scoring
    // A wanted-country option anywhere in a multi-office string is enough, even
    // alongside others the user didn't ask for.
    if (wantedCountries.some((c) => c.indicator.test(raw))) return true;
    // "Remote" only earns the benefit of the doubt when it names *no place at all*.
    // Stripping the remote-ish words and separators leaves whatever place was actually
    // specified: bare "Remote" leaves nothing (genuinely ambiguous — let it through),
    // whereas "Remote (Buenos Aires, Argentina)" leaves "Buenos Aires Argentina", which
    // is a named place wearing the word Remote — the exact string that slipped the real
    // Argentina posting through the old absence-based check.
    const withoutRemoteWords = raw
      .replace(/\b(remote|remote[\s-]*friendly|hybrid|onsite|on[\s-]site|anywhere|distributed|flexible|multiple locations|various)\b/gi, ' ')
      .replace(/[()\-–—,;/|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (withoutRemoteWords.length === 0) return profile.preferences.remoteOk !== false;
    // Names a place, and nothing about it looks like any country the user wants.
    return false;
  }
  return locations.some((l) => job.locationRaw.toLowerCase().includes(l.toLowerCase()));
}

const SENIORITY_QUALIFIER = /\b(senior|sr\.?|staff|principal|lead|junior|jr\.?|entry[\s-]?level|intern(ship)?|associate|new grad(uate)?)\b/gi;
const STOP_WORDS = new Set(['and', 'the', 'of', 'for', 'to', 'in', 'a', 'an']);

/**
 * What a user *types* as a target role versus how a job board *spells* the same role.
 * Added 2026-08-01 after a user with `["Software Engineer", "ML engineer", "AI engineer"]`
 * asked, reasonably, whether the first of those was quietly excluding the other two.
 *
 * It wasn't — "AI Engineer" and "Machine Learning Engineer" both pass — but the check
 * below is literal word matching, and measuring it against the real corpus turned up 99
 * AI/ML postings it was dropping anyway, all for the same reason: nobody writes "ML" in a
 * job title. Anthropic's ML roles are "Research Scientist, Interpretability"; Figma's is
 * "AI Applied Scientist"; Roblox's is "Machine Learning Scientist". A user cannot be
 * expected to type every spelling of their own field, so the spellings live here.
 *
 * `scientist` and `developer` are synonyms for `engineer` rather than free-standing
 * keywords, so they only ever contribute *one* of the two matches the check requires:
 * "Research Scientist, Life Sciences" still needs a second signal it doesn't have, while
 * "Machine Learning Scientist" has one. That pairing requirement is what keeps this from
 * turning "scientist" into a wildcard.
 *
 * Deliberately not here: `engineering`. It reads like the obvious sibling of `engineer`,
 * but the only titles it adds are "Engineering Manager, ..." and "Manager, Software
 * Engineering - ...", which are people-management roles, not the IC roles this is
 * matching for. The word-boundary miss that excludes them today is doing useful work.
 */
const ROLE_SYNONYMS: Record<string, string[]> = {
  ai: ['artificial intelligence', 'machine learning', 'deep learning', 'generative ai', 'genai', 'llm'],
  ml: ['machine learning', 'deep learning', 'mlops', 'ai'],
  engineer: ['developer', 'scientist'],
};

/**
 * Falls back to the core role keywords from recent work history when the user hasn't
 * stated target roles explicitly — "Senior Research Engineer" contributes "research"
 * and "engineer", stripped of the seniority qualifier so it matches postings at any
 * level with the same core role (the seniority filter below handles the level itself).
 */
function roleKeywords(profile: Profile): string[] {
  if (profile.preferences.targetRoles.length > 0) {
    return profile.preferences.targetRoles.flatMap((r) => r.toLowerCase().split(/\s+/));
  }
  const words = new Set<string>();
  for (const entry of profile.workHistory) {
    const stripped = entry.title.replace(SENIORITY_QUALIFIER, ' ');
    for (const word of stripped.toLowerCase().split(/[\s,/]+/)) {
      if (word.length > 2 && !STOP_WORDS.has(word)) words.add(word);
    }
  }
  return [...words];
}

/**
 * Does this posting's title share meaningful vocabulary with the user's target/inferred
 * role? Requires at least two matching keywords (or all of them, if there's only one),
 * not just one — confirmed by testing against the real corpus that a single generic
 * word like "engineer" alone matches Finance Engineer, IT Support Engineer, and People
 * Research Scientist roles just as readily as an actual software engineering one. Two
 * co-occurring keywords ("software" + "engineer", "research" + "engineer") is a much
 * more specific signal without needing a domain-specific stopword list.
 *
 * Each keyword also matches any of its `ROLE_SYNONYMS` — see there for why, and for what
 * was deliberately left out.
 */
export function passesTitleFilter(job: JobStub, profile: Profile): boolean {
  const keywords = roleKeywords(profile);
  if (keywords.length === 0) return true; // nothing to compare against — don't filter on it
  const title = job.title.toLowerCase();
  const matches = keywords.filter((word) =>
    [word, ...(ROLE_SYNONYMS[word] ?? [])].some((spelling) => new RegExp(`\\b${spelling}\\b`, 'i').test(title)),
  ).length;
  return matches >= Math.min(2, keywords.length);
}

/**
 * Excludes only the clear extremes — leadership/executive titles and intern/new-grad
 * titles — relative to the user's stated years of experience. Companies use "Senior"
 * and "Staff" too inconsistently to filter on those alone; the scoring step is where a
 * closer call belongs.
 */
export function passesSeniorityFilter(job: JobStub, profile: Profile): boolean {
  const years = profile.yearsOfExperience;
  if (years === null) return true; // no stated experience — don't filter on it
  const title = job.title.toLowerCase();

  const isExecutive = /\b(vp|vice president|head of|chief|co-?founder|director)\b/.test(title);
  if (isExecutive && years < 10) return false;

  const isEntryLevel = /\b(intern(ship)?|new grad(uate)?)\b/.test(title);
  if (isEntryLevel && years >= 2) return false;

  return true;
}

/** Cuts the full corpus down to plausible candidates. See module header for why this stays lenient. */
export function preFilter(jobs: Job[], profile: Profile): Job[] {
  return jobs.filter(
    (job) => passesLocationFilter(job, profile) && passesTitleFilter(job, profile) && passesSeniorityFilter(job, profile),
  );
}

/**
 * Is this posting *obviously* not the kind of role the user is after — marketing, sales,
 * HR, finance, product management — judged from title/department alone, with no API call?
 * User request (2026-07-31): "exclude stuff like marketing, hr, product manager while
 * fetching if user preferences say stuff like software engineer ... We dont need to
 * relevance score, just exclude obviously unrelated roles."
 *
 * Exclusion, not selection, and that distinction is the whole design. Requiring a posting
 * to classify *into* `software_engineering` would drop "Member of Technical Staff" and
 * NVIDIA's entire 44-posting Research family, both of which land in `other` — the
 * classifier's deliberate landing spot for anything it isn't sure about (see
 * category.ts). So `other` always passes here; only a confident classification into a
 * bucket the user didn't ask for is grounds to drop something before it's ever fetched.
 *
 * Nothing about this is software-specific: `wanted` comes from the caller, so a user
 * looking for finance roles gets engineering postings excluded by the identical rule.
 *
 * Also used on ATS *facet* values, not just postings — Workday's "Job Category" facet
 * names ("Engineering", "Marketing", "Human Resources") go through here as a bare
 * `departments` entry, which is how the exclusion gets pushed server-side.
 */
export function passesCategoryFilter(stub: JobStub, wanted: JobCategory[]): boolean {
  if (wanted.length === 0) return true; // caller stated no preference — don't filter on it
  const category = classifyCategory({ departments: stub.departments ?? [], title: stub.title });
  return category === 'other' || wanted.includes(category);
}

/**
 * The pre-fetch gate, run by an adapter against a list-endpoint stub before it spends a
 * request on the full posting. Deliberately *not* the same set of checks as `preFilter`:
 * the title-keyword check is missing on purpose, because a stub is judged on a title
 * alone and `passesTitleFilter`'s two-keyword rule is tuned to reject rather than to be
 * the only thing standing between a real posting and never being fetched at all. Country
 * and category are the two the user actually asked for, and both are cheap and certain.
 *
 * `trustLocation` is for the case where the ATS already applied the country filter
 * server-side. Workday returns `"4 Locations"` as the location text for a multi-office
 * posting, which names no place and would sail through, but its `externalPath` names only
 * *one* of those offices — so re-checking a server-filtered result client-side can only
 * lose postings the ATS already confirmed are in the right country. When the server did
 * the filtering, believe it.
 */
export function passesStubFilter(
  stub: JobStub,
  profile: Profile,
  wanted: JobCategory[],
  options: { trustLocation?: boolean } = {},
): boolean {
  if (!passesCategoryFilter(stub, wanted)) return false;
  if (!passesSeniorityFilter(stub, profile)) return false;
  return options.trustLocation === true || passesLocationFilter(stub, profile);
}

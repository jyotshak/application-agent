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
 */

import type { Job } from '../discovery/types.ts';
import type { Profile } from '../profile/schema.ts';
import { resolveWildcardCountries } from './countries.ts';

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
export function passesLocationFilter(job: Job, profile: Profile): boolean {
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
 */
export function passesTitleFilter(job: Job, profile: Profile): boolean {
  const keywords = roleKeywords(profile);
  if (keywords.length === 0) return true; // nothing to compare against — don't filter on it
  const title = job.title.toLowerCase();
  const matches = keywords.filter((word) => new RegExp(`\\b${word}\\b`, 'i').test(title)).length;
  return matches >= Math.min(2, keywords.length);
}

/**
 * Excludes only the clear extremes — leadership/executive titles and intern/new-grad
 * titles — relative to the user's stated years of experience. Companies use "Senior"
 * and "Staff" too inconsistently to filter on those alone; the scoring step is where a
 * closer call belongs.
 */
export function passesSeniorityFilter(job: Job, profile: Profile): boolean {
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

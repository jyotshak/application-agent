/**
 * Probe for the profile-aware ATS adapters — Workday, Lever and SmartRecruiters. Verifies
 * that each registered board resolves, and shows exactly how much the pre-fetch filter is
 * saving.
 *
 *   npm run probe:workday                              # filter by the stored profile's country
 *   npm run probe:lever -- --country India             # override, no profile needed
 *   npm run probe:smartrecruiters -- --country "United States" --max 40
 *   npm run probe:workday -- --no-filter               # every posting, for comparison (slow!)
 *
 * Read-only — hits public endpoints, submits nothing, needs no API key.
 *
 * One script for all three rather than one each, because there is nothing
 * platform-specific left at this level: every adapter is an `AtsAdapter` taking the same
 * `FetchOptions`, so the only thing that varies is which one gets looked up. That is the
 * point of the interface. Greenhouse and Ashby keep their own probes because they predate
 * `FetchOptions` and take no profile at all — see below.
 *
 * `--country` exists because the filtering has to be provably country-agnostic, not
 * US-shaped with India bolted on (user request, 2026-07-28: "someone is using this for US
 * and someone is using this for India"). Running the same board under both and comparing
 * the counts is the check that it actually is. It accepts anything `COUNTRY_PROFILES` in
 * relevance/countries.ts recognizes, including the aliases.
 *
 * Unlike the Greenhouse and Ashby probes, this one takes a profile at all: those fetch a
 * whole board in one request and write a corpus that is the same for every user, whereas
 * a Workday or SmartRecruiters sweep is one request per posting and has to be narrowed
 * before it starts. That makes those corpora profile-shaped — see MVP.md §9.10.
 */

import 'dotenv/config';
import { parseArgs } from 'node:util';
import { ALL_CATEGORIES, DEFAULT_APPLY_CATEGORIES } from '../discovery/category.ts';
import { writeCorpusByCategory } from '../discovery/corpus.ts';
import { sleep } from '../discovery/http.ts';
import { leverAdapter } from '../discovery/lever.ts';
import { smartRecruitersAdapter } from '../discovery/smartrecruiters.ts';
import { workdayAdapter } from '../discovery/workday.ts';
import { AtsFetchError, type AtsAdapter, type AtsPlatform, type Job } from '../discovery/types.ts';
import { defaultStore } from '../profile/store.ts';
import type { Profile } from '../profile/schema.ts';
import { COUNTRY_PROFILES } from '../relevance/countries.ts';
import { entriesFor } from '../registry/companies.ts';

/** Courtesy gap between companies. Do not lower — see http.ts. */
const DELAY_BETWEEN_COMPANIES_MS = 800;

/**
 * The adapters this probe can drive. Greenhouse and Ashby are deliberately absent: they
 * ignore `FetchOptions` entirely and have their own probes, which write a corpus that is
 * the same for every user.
 */
const ADAPTERS: Partial<Record<AtsPlatform, AtsAdapter>> = {
  workday: workdayAdapter,
  lever: leverAdapter,
  smartrecruiters: smartRecruitersAdapter,
};

/**
 * A profile carrying nothing but a country preference, for `--country`. Everything else
 * is left at its default so the run exercises only the location and category filters —
 * no work history means no inferred role keywords, and a null `yearsOfExperience` means
 * the seniority check abstains rather than guessing.
 */
function countryOnlyProfile(country: string): Profile {
  const match = COUNTRY_PROFILES.find(
    (c) => c.name.toLowerCase() === country.toLowerCase() || c.aliases.includes(country.toLowerCase()),
  );
  if (!match) {
    const known = COUNTRY_PROFILES.map((c) => c.name).join(', ');
    throw new Error(`Unknown country "${country}". Known: ${known}. Add one in src/relevance/countries.ts.`);
  }
  const store = defaultStore();
  const base = store.getProfile('default');
  store.close();
  return {
    ...(base ?? ({} as Profile)),
    preferences: { locations: [match.name], remoteOk: null, targetRoles: [] },
    workHistory: [],
    yearsOfExperience: null,
  } as Profile;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      platform: { type: 'string' },
      user: { type: 'string', default: 'default' },
      country: { type: 'string' },
      max: { type: 'string' },
      'no-filter': { type: 'boolean', default: false },
    },
  });

  const requested = values.platform ?? '';
  if (!Object.hasOwn(ADAPTERS, requested)) {
    throw new Error(`--platform must be one of: ${Object.keys(ADAPTERS).join(', ')} (got "${requested}")`);
  }
  const platform = requested as AtsPlatform;
  const adapter = ADAPTERS[platform] as AtsAdapter;

  let profile: Profile | undefined;
  if (values['no-filter']) {
    console.log('Running UNFILTERED — every posting on every board. This is the comparison case, not the normal one.\n');
  } else if (values.country) {
    profile = countryOnlyProfile(values.country);
    console.log(`Filtering to: ${values.country} (country only — no role keywords, no seniority)\n`);
  } else {
    const store = defaultStore();
    profile = store.getProfile(values.user) ?? undefined;
    store.close();
    if (!profile) throw new Error(`No profile for user "${values.user}" — run \`npm run intake\`, or pass --country.`);
    const where = profile.preferences.locations.join(', ') || '(no stated location)';
    console.log(`Filtering to profile "${values.user}": ${where}\n`);
  }

  const entries = entriesFor(platform);
  console.log(`Probing ${entries.length} ${platform} boards\n`);

  const allJobs: Job[] = [];
  const ok: string[] = [];
  const failed: { company: string; where: string; reason: string }[] = [];
  const allWarnings: string[] = [];
  let totalSkipped = 0;
  let totalAdvertised = 0;

  for (const entry of entries) {
    const board = entry.workday;
    const where = board ? `${board.tenant}.${board.datacenter}/${board.board}` : entry.slug;
    try {
      const result = await adapter.fetchJobs(entry, {
        ...(profile ? { profile } : {}),
        categories: DEFAULT_APPLY_CATEGORIES,
        ...(values.max ? { maxPostings: Number(values.max) } : {}),
      });
      allJobs.push(...result.jobs);
      allWarnings.push(...result.warnings);
      totalSkipped += result.skippedByFilter ?? 0;
      totalAdvertised += result.total ?? 0;
      ok.push(entry.companyName);

      // The number that matters: how many the board offered once the server-side filter
      // had narrowed it, versus how many were actually worth fetching in full. A zero
      // here is a reason to re-check the slug, not to trust it — every one of these
      // platforms answers an unknown company with an empty board rather than a 404.
      console.log(
        `  OK    ${entry.companyName.padEnd(16)} ${String(result.jobs.length).padStart(4)} fetched` +
          `  ${String(result.skippedByFilter ?? 0).padStart(4)} skipped` +
          `  (board offered ${result.total ?? '?'})`,
      );
      const sample = result.jobs[0];
      if (sample) console.log(`        e.g. "${sample.title}" — ${sample.locationRaw || 'location not stated'}`);
    } catch (error) {
      const reason = error instanceof AtsFetchError ? error.message : (error as Error).message;
      failed.push({ company: entry.companyName, where, reason });
      console.log(`  FAIL  ${entry.companyName.padEnd(16)} ${reason}`);
    }

    await sleep(DELAY_BETWEEN_COMPANIES_MS);
  }

  console.log(`\n${'-'.repeat(70)}`);
  console.log(`Boards resolved  : ${ok.length}/${entries.length}`);
  console.log(`Jobs fetched     : ${allJobs.length}`);
  console.log(`Skipped pre-fetch: ${totalSkipped} (never downloaded, never stored)`);
  console.log(`Detail requests  : ${allJobs.length} — one per fetched posting, ${totalSkipped} avoided`);
  if (totalAdvertised > 0) console.log(`Boards advertised: ${totalAdvertised} postings after the server-side filter`);

  if (failed.length > 0) {
    console.log(`\nFailed boards — fix or remove in src/registry/companies.ts:`);
    for (const f of failed) console.log(`  ${f.company.padEnd(16)} ${f.where}\n    ${f.reason}`);
  }

  if (allWarnings.length > 0) {
    console.log(`\nWarnings (${allWarnings.length}):`);
    for (const w of allWarnings.slice(0, 10)) console.log(`  ${w}`);
    if (allWarnings.length > 10) console.log(`  ... and ${allWarnings.length - 10} more`);
  }

  // Written under the profile that was used to narrow the fetch, since these three
  // platforms' corpora are country-filtered before download and so differ per user (see
  // corpus.ts). `--country` runs are deliberately *not* scoped to a user: they're a
  // comparison tool, and writing an India-narrowed corpus into the stored profile's own
  // directory would quietly replace that profile's real one.
  const corpusUser = values['no-filter'] || values.country ? undefined : values.user;
  const counts = await writeCorpusByCategory(platform, allJobs, corpusUser);
  const where = corpusUser ? `data/${platform}/users/${corpusUser}/` : `data/${platform}/`;
  console.log(`\nWrote ${allJobs.length} jobs to ${where} by category:`);
  for (const category of ALL_CATEGORIES) console.log(`  ${category.padEnd(22)} ${counts[category]}`);
  if (allJobs.some((j) => j.applyMode === 'account_required')) {
    console.log('\nThese are account_required — the apply loop opens the tab and fills nothing.');
  }
}

main().catch((error: unknown) => {
  console.error('\nProbe failed:', error);
  process.exitCode = 1;
});

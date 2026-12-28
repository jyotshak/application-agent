/**
 * Periodic corpus refresh — user request (2026-07-28): "the backend should also
 * periodically recheck if posting still exists and remove them if not in the background
 * while server is running... every few days."
 *
 * Implemented as a full re-fetch-and-overwrite per platform, not a surgical diff against
 * what's on disk — this is exactly what `probe-greenhouse.ts`/`probe-ashby.ts` already do
 * by hand, factored out so the server can call the same thing on a timer. A posting no
 * longer returned by the ATS is simply absent from the fresh write (removed); a newly
 * opened one is included (added) — one pass gets both, correctly, with no separate
 * add/remove bookkeeping to keep in sync.
 *
 * No LLM calls, no API cost — these are the same public, unauthenticated ATS board
 * endpoints the initial discovery probes already use. See http.ts for why the
 * courtesy delay between companies is non-negotiable.
 */

import { ashbyAdapter } from './ashby.ts';
import { writeCorpusByCategory } from './corpus.ts';
import { greenhouseAdapter } from './greenhouse.ts';
import { leverAdapter } from './lever.ts';
import { smartRecruitersAdapter } from './smartrecruiters.ts';
import { workdayAdapter } from './workday.ts';
import { sleep } from './http.ts';
import { entriesFor } from '../registry/companies.ts';
import { AtsFetchError, type AtsAdapter, type AtsPlatform, type Job } from './types.ts';
import { DEFAULT_APPLY_CATEGORIES, type JobCategory } from './category.ts';
import type { Profile } from '../profile/schema.ts';

/** Matches the discovery probes' own delay — do not lower, see http.ts. */
const DELAY_BETWEEN_COMPANIES_MS = 400;

/**
 * Partial, not total, because `AtsPlatform` includes `workable`, which is declared for a
 * future adapter and has none yet. `ALL_REFRESHABLE_PLATFORMS` is derived from these keys
 * rather than written out separately, so adding an adapter here is the only edit needed
 * to bring it into the refresh — and a declared-but-unbuilt platform can't be swept.
 */
const ADAPTERS: Partial<Record<AtsPlatform, AtsAdapter>> = {
  greenhouse: greenhouseAdapter,
  ashby: ashbyAdapter,
  workday: workdayAdapter,
  lever: leverAdapter,
  smartrecruiters: smartRecruitersAdapter,
};

/**
 * The platforms whose corpus depends on *who is asking*. Greenhouse and Ashby hand over a
 * whole board — descriptions included — in one request, so their corpus is identical for
 * every user and can be refreshed with nobody in particular in mind. These three cannot:
 * their list endpoints cost one extra request per posting, so the country and category
 * filters have to run *before* the fetch (MVP.md §9.10), which makes what lands on disk
 * profile-shaped. Refreshing them without a profile would mean fetching every posting from
 * every company worldwide — tens of thousands of requests against free public APIs — so
 * they are skipped instead. Skipping is the safe default; guessing a country is not.
 */
const PROFILE_AWARE_PLATFORMS: AtsPlatform[] = ['workday', 'lever', 'smartrecruiters'];

export const ALL_REFRESHABLE_PLATFORMS = Object.keys(ADAPTERS) as AtsPlatform[];

export interface RefreshResult {
  platform: AtsPlatform;
  companiesTried: number;
  companiesOk: number;
  companiesFailed: { company: string; slug: string; reason: string }[];
  totalJobs: number;
  /** Postings the pre-fetch filter dropped before their description was ever downloaded. */
  skippedByFilter: number;
  counts: Record<JobCategory, number>;
  /** Set when the platform needed a profile and none was given — nothing was fetched or overwritten. */
  skipped?: string;
}

export interface RefreshOptions {
  /** Required for the profile-aware platforms; ignored by Greenhouse and Ashby. */
  profile?: Profile;
  categories?: JobCategory[];
  /** Called before each company is fetched, for progress reporting over SSE. */
  onCompany?: (progress: {
    platform: AtsPlatform;
    company: string;
    index: number;
    total: number;
    jobsSoFar: number;
  }) => void | Promise<void>;
}

/** Re-fetches every registered company on one platform and overwrites that platform's category files. */
export async function refreshPlatform(platform: AtsPlatform, options: RefreshOptions = {}): Promise<RefreshResult> {
  const { profile, categories = DEFAULT_APPLY_CATEGORIES, onCompany } = options;
  const entries = entriesFor(platform);
  const empty = {
    platform,
    companiesTried: entries.length,
    companiesOk: 0,
    companiesFailed: [],
    totalJobs: 0,
    skippedByFilter: 0,
    counts: {} as Record<JobCategory, number>,
  };

  if (!profile && PROFILE_AWARE_PLATFORMS.includes(platform)) {
    return { ...empty, companiesTried: 0, skipped: 'needs a profile to filter by country before fetching' };
  }

  const adapter = ADAPTERS[platform];
  if (!adapter) return { ...empty, companiesTried: 0, skipped: 'no adapter built for this platform yet' };
  const allJobs: Job[] = [];
  const failed: RefreshResult['companiesFailed'] = [];
  let skippedByFilter = 0;

  for (const [index, entry] of entries.entries()) {
    await onCompany?.({ platform, company: entry.companyName, index, total: entries.length, jobsSoFar: allJobs.length });
    try {
      const result = await adapter.fetchJobs(entry, {
        ...(profile ? { profile } : {}),
        categories,
      });
      allJobs.push(...result.jobs);
      skippedByFilter += result.skippedByFilter ?? 0;
    } catch (error) {
      const reason =
        error instanceof AtsFetchError && error.status === 404
          ? 'no board at that slug (renamed, or moved ATS)'
          : (error as Error).message;
      failed.push({ company: entry.companyName, slug: entry.slug, reason });
    }
    await sleep(DELAY_BETWEEN_COMPANIES_MS);
  }

  // A refresh overwrites, on purpose — that's how postings that no longer exist get
  // pruned. But "overwrite with whatever came back" is only safe when most of it came
  // back. On 2026-08-01 Workday entered its weekly maintenance window mid-sweep and 23 of
  // 26 boards failed; the write went ahead anyway and replaced the corpus with the three
  // that happened to answer. Nothing was corrupt, nothing errored — the corpus just
  // silently shrank by 90%, and the next scoring run would have quietly had almost nothing
  // to work with. A platform-wide outage is not evidence that a company stopped hiring, so
  // keep what's on disk and let the next run try again.
  const mostBoardsFailed = failed.length > 0 && failed.length * 2 >= entries.length;
  if (mostBoardsFailed) {
    return {
      platform,
      companiesTried: entries.length,
      companiesOk: entries.length - failed.length,
      companiesFailed: failed,
      totalJobs: 0,
      skippedByFilter,
      counts: {} as Record<JobCategory, number>,
      skipped: `${failed.length} of ${entries.length} boards failed — kept the existing corpus rather than overwriting it with a partial fetch`,
    };
  }

  // Scoped to the profile that asked, for the three platforms whose result depends on it —
  // otherwise a second user's fetch silently replaces the first's. See corpus.ts.
  const counts = await writeCorpusByCategory(platform, allJobs, profile?.userId);
  return {
    platform,
    companiesTried: entries.length,
    companiesOk: entries.length - failed.length,
    companiesFailed: failed,
    totalJobs: allJobs.length,
    skippedByFilter,
    counts,
  };
}

export async function refreshAllPlatforms(options: RefreshOptions = {}): Promise<RefreshResult[]> {
  const results: RefreshResult[] = [];
  for (const platform of ALL_REFRESHABLE_PLATFORMS) {
    results.push(await refreshPlatform(platform, options));
  }
  return results;
}

/**
 * Starts the periodic background refresh inside the long-lived API server process — the
 * only place with somewhere continuous to run it (CLI scripts are one-shot). Does not
 * run immediately on startup: the corpus is either already fresh (a probe script was
 * just run) or about to be filled by one, and firing a refresh at the exact moment the
 * server comes up needlessly competes with whatever else is happening then. First run
 * fires after one full interval, then repeats.
 *
 * `intervalMs` deliberately has no upper-bound guard against Node's ~24.8-day max
 * `setTimeout` delay — the default (3 days) and any sane override for "every few days"
 * are both far under that ceiling.
 *
 * `resolveProfile` is how the profile-aware platforms get refreshed at all — without it
 * they're skipped, per `PROFILE_AWARE_PLATFORMS`. It's a callback rather than a `Profile`
 * so a long-lived server picks up profile edits (a changed country) on the next run
 * instead of holding whatever was true at startup.
 */
export function scheduleCorpusRefresh(
  intervalMs = 3 * 24 * 60 * 60 * 1000,
  resolveProfile?: () => Profile | null,
): NodeJS.Timeout {
  const run = async (): Promise<void> => {
    const startedAt = Date.now();
    console.log('[corpus-refresh] starting background refresh...');
    try {
      const profile = resolveProfile?.() ?? undefined;
      const results = await refreshAllPlatforms(profile ? { profile } : {});
      for (const r of results) {
        if (r.skipped) {
          console.log(`[corpus-refresh] ${r.platform}: skipped — ${r.skipped}`);
          continue;
        }
        const failedNote = r.companiesFailed.length > 0 ? `, ${r.companiesFailed.length} board(s) failed` : '';
        console.log(`[corpus-refresh] ${r.platform}: ${r.totalJobs} jobs across ${r.companiesOk}/${r.companiesTried} companies${failedNote}`);
        for (const f of r.companiesFailed) console.log(`[corpus-refresh]   FAIL ${f.company} (${f.slug}): ${f.reason}`);
      }
      console.log(`[corpus-refresh] done in ${Math.round((Date.now() - startedAt) / 1000)}s`);
    } catch (error) {
      // A failed refresh must not crash the API server or stop future attempts —
      // whatever's already on disk keeps serving until the next scheduled try.
      console.error('[corpus-refresh] failed:', error);
    }
  };
  return setInterval(run, intervalMs);
}

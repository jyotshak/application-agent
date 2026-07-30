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
import { sleep } from './http.ts';
import { entriesFor } from '../registry/companies.ts';
import { AtsFetchError, type AtsAdapter, type AtsPlatform, type Job } from './types.ts';
import type { JobCategory } from './category.ts';

/** Matches the discovery probes' own delay — do not lower, see http.ts. */
const DELAY_BETWEEN_COMPANIES_MS = 400;

const ADAPTERS: Record<'greenhouse' | 'ashby', AtsAdapter> = {
  greenhouse: greenhouseAdapter,
  ashby: ashbyAdapter,
};

export interface RefreshResult {
  platform: AtsPlatform;
  companiesTried: number;
  companiesOk: number;
  companiesFailed: { company: string; slug: string; reason: string }[];
  totalJobs: number;
  counts: Record<JobCategory, number>;
}

/** Re-fetches every registered company on one platform and overwrites that platform's category files. */
export async function refreshPlatform(platform: 'greenhouse' | 'ashby'): Promise<RefreshResult> {
  const adapter = ADAPTERS[platform];
  const entries = entriesFor(platform);
  const allJobs: Job[] = [];
  const failed: RefreshResult['companiesFailed'] = [];

  for (const entry of entries) {
    try {
      const result = await adapter.fetchJobs(entry);
      allJobs.push(...result.jobs);
    } catch (error) {
      const reason =
        error instanceof AtsFetchError && error.status === 404
          ? 'no board at that slug (renamed, or moved ATS)'
          : (error as Error).message;
      failed.push({ company: entry.companyName, slug: entry.slug, reason });
    }
    await sleep(DELAY_BETWEEN_COMPANIES_MS);
  }

  const counts = await writeCorpusByCategory(platform, allJobs);
  return {
    platform,
    companiesTried: entries.length,
    companiesOk: entries.length - failed.length,
    companiesFailed: failed,
    totalJobs: allJobs.length,
    counts,
  };
}

export async function refreshAllPlatforms(): Promise<RefreshResult[]> {
  return [await refreshPlatform('greenhouse'), await refreshPlatform('ashby')];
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
 */
export function scheduleCorpusRefresh(intervalMs = 3 * 24 * 60 * 60 * 1000): NodeJS.Timeout {
  const run = async (): Promise<void> => {
    const startedAt = Date.now();
    console.log('[corpus-refresh] starting background refresh...');
    try {
      const results = await refreshAllPlatforms();
      for (const r of results) {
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

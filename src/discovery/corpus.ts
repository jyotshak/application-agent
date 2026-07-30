/**
 * Loads and merges the per-platform, per-category corpus files each probe script writes
 * (`data/{platform}/{category}.json`) into one list. New adapters register their
 * platform here — nothing downstream (`score-candidates.ts`, `apply-once.ts`) should
 * need to know how many ATS platforms or categories exist.
 *
 * Split by category (2026-07-28, user request): storing every department together made
 * it impossible to work with "software roles" as a corpus of its own, separate from
 * sales/marketing/finance postings pulled from the same companies. See `category.ts` for
 * the classification and `ALL_CATEGORIES` for the full set.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { ALL_CATEGORIES, DEFAULT_APPLY_CATEGORIES, type JobCategory } from './category.ts';
import type { AtsPlatform, Job } from './types.ts';

const ALL_PLATFORMS: AtsPlatform[] = ['greenhouse', 'ashby'];

export function corpusPath(platform: AtsPlatform, category: JobCategory): string {
  return `data/${platform}/${category}.json`;
}

/**
 * Which platforms the apply pipeline targets when a caller doesn't say otherwise — reads
 * `APPLY_PLATFORMS` (comma-separated, e.g. `ashby` or `greenhouse,ashby`): flip it in
 * `.env`, restart, no code change needed. Unset, empty, or containing something
 * unrecognized falls back to every known platform — an invalid override should widen
 * scope, not silently narrow it.
 */
function defaultApplyPlatforms(): AtsPlatform[] {
  const raw = process.env['APPLY_PLATFORMS']?.trim();
  if (!raw) return ALL_PLATFORMS;
  const requested = raw.split(',').map((p) => p.trim().toLowerCase());
  const valid = requested.filter((p): p is AtsPlatform => (ALL_PLATFORMS as string[]).includes(p));
  return valid.length > 0 ? valid : ALL_PLATFORMS;
}

export interface LoadCorpusOptions {
  /**
   * Which categories to include. Defaults to `DEFAULT_APPLY_CATEGORIES`
   * (`['software_engineering']`) — per explicit instruction, the apply pipeline only
   * ever targets software roles unless a caller asks for more. `devops_sre` and
   * `qa_testing` postings are still fetched and stored on disk either way; they're just
   * excluded from this default so they never reach relevance scoring or the apply loop
   * without being asked for.
   */
  categories?: JobCategory[];
  /** Which ATS platforms to include. Defaults to `defaultApplyPlatforms()` (env-driven, normally both). */
  platforms?: AtsPlatform[];
}

/** Reads every corpus file that exists; a category/platform combination not yet probed is skipped, not fatal. */
export async function loadCorpus(options: LoadCorpusOptions = {}): Promise<Job[]> {
  const categories = options.categories ?? DEFAULT_APPLY_CATEGORIES;
  const platforms = options.platforms ?? defaultApplyPlatforms();
  const jobs: Job[] = [];
  for (const platform of platforms) {
    for (const category of categories) {
      try {
        jobs.push(...(JSON.parse(await readFile(corpusPath(platform, category), 'utf8')) as Job[]));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  return jobs;
}

/**
 * Every category file across every platform, including ones a caller wouldn't normally
 * load — used by the refresh/prune job and admin tooling, not the apply pipeline.
 * Explicitly ignores `APPLY_PLATFORMS`: a temporary "Ashby only" apply-side toggle must
 * not also stop the Greenhouse corpus from being refreshed/pruned in the background.
 */
export async function loadFullCorpus(): Promise<Job[]> {
  return loadCorpus({ categories: ALL_CATEGORIES, platforms: ALL_PLATFORMS });
}

/**
 * Splits a platform's freshly-fetched jobs by their already-assigned `category` and
 * writes one file per category — always all of `ALL_CATEGORIES`, even ones with zero
 * jobs this run, so the file layout stays a stable, predictable shape rather than a
 * probe-script-dependent set of whichever categories happened to have postings. Shared
 * by `probe-greenhouse.ts`, `probe-ashby.ts`, and the background refresh job so all three
 * write the corpus the exact same way.
 *
 * Strips `raw` before writing — it roughly triples file size and nothing downstream may
 * read it (see `Job`'s own doc comment).
 */
export async function writeCorpusByCategory(platform: AtsPlatform, jobs: Job[]): Promise<Record<JobCategory, number>> {
  const byCategory = new Map<JobCategory, Job[]>(ALL_CATEGORIES.map((c) => [c, []]));
  for (const job of jobs) {
    byCategory.get(job.category)?.push(job);
  }

  await mkdir(`data/${platform}`, { recursive: true });
  const counts = {} as Record<JobCategory, number>;
  for (const category of ALL_CATEGORIES) {
    const list = byCategory.get(category) ?? [];
    counts[category] = list.length;
    await writeFile(
      corpusPath(platform, category),
      JSON.stringify(
        list.map(({ raw: _raw, ...job }) => job),
        null,
        2,
      ),
      'utf8',
    );
  }
  return counts;
}

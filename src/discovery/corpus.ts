/**
 * Loads and merges the per-platform, per-category corpus files each probe script writes
 * (`data/{platform}/{category}.json`) into one list. New adapters register their
 * platform here — nothing downstream (`match.ts`, `apply-once.ts`) should
 * need to know how many ATS platforms or categories exist.
 *
 * Split by category (2026-07-28, user request): storing every department together made
 * it impossible to work with "software roles" as a corpus of its own, separate from
 * sales/marketing/finance postings pulled from the same companies. See `category.ts` for
 * the classification and `ALL_CATEGORIES` for the full set.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ALL_CATEGORIES, DEFAULT_APPLY_CATEGORIES, type JobCategory } from './category.ts';
import type { AtsPlatform, Job } from './types.ts';

const ALL_PLATFORMS: AtsPlatform[] = ['greenhouse', 'ashby', 'workday', 'lever', 'smartrecruiters'];

/**
 * Platforms whose stored corpus depends on *whose* it is.
 *
 * Greenhouse and Ashby hand over a complete board in one request, so what lands on disk is
 * identical no matter who asked, and one shared copy is correct. These three filter by
 * country *before* fetching (MVP.md §9.10) — that's the whole point, it's what stops a
 * Workday sweep pulling thousands of postings from the wrong continent — which means their
 * output is shaped by the requesting profile and two users cannot share one copy.
 *
 * They did share one until 2026-08-01, and it broke the moment a second real profile
 * existed: with a US `default` user and an `india` user, whichever fetched last overwrote
 * the other's postings. The damage was silent rather than loud — `GET /candidates` joins
 * each user's cached scores against the corpus and drops anything it can't find, so the
 * other user's candidate list simply emptied, with no error anywhere.
 */
const PROFILE_SHAPED_PLATFORMS: AtsPlatform[] = ['workday', 'lever', 'smartrecruiters'];

export function isProfileShaped(platform: AtsPlatform): boolean {
  return PROFILE_SHAPED_PLATFORMS.includes(platform);
}

/**
 * Where one platform's postings for one category live.
 *
 * `userId` is required for the profile-shaped platforms and ignored by the rest. Passing
 * none for a profile-shaped platform is not an error here — it yields the legacy shared
 * path, which is what the pre-2026-08-01 corpus on disk still uses and what
 * `loadCorpus` falls back to when a user hasn't fetched their own yet.
 */
export function corpusPath(platform: AtsPlatform, category: JobCategory, userId?: string): string {
  if (userId && isProfileShaped(platform)) return `data/${platform}/users/${userId}/${category}.json`;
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
  /**
   * Whose corpus to read for the profile-shaped platforms. Every caller that has a user
   * should pass it; omitting it falls back to the legacy shared files, which for a
   * multi-profile install means reading whatever the *other* user last fetched.
   */
  userId?: string;
}

async function readCorpusFile(path: string): Promise<Job[] | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as Job[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Reads every corpus file that exists; a category/platform combination not yet probed is skipped, not fatal. */
export async function loadCorpus(options: LoadCorpusOptions = {}): Promise<Job[]> {
  const categories = options.categories ?? DEFAULT_APPLY_CATEGORIES;
  const platforms = options.platforms ?? defaultApplyPlatforms();
  const jobs: Job[] = [];
  for (const platform of platforms) {
    for (const category of categories) {
      const own = options.userId ? await readCorpusFile(corpusPath(platform, category, options.userId)) : null;
      // Falling back to the shared file is the transition path for a profile-shaped
      // platform this user hasn't fetched yet: better to show them the corpus that exists
      // than an empty list. Once they run a fetch, their own file wins from then on.
      jobs.push(...(own ?? (await readCorpusFile(corpusPath(platform, category))) ?? []));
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
 *
 * `userId` scopes the write for the profile-shaped platforms. Omitting it on one of those
 * overwrites the shared legacy file, which is what every user reads until they've fetched
 * their own — so it's right for the one-user probe scripts and wrong for anything serving
 * a specific person.
 */
export async function writeCorpusByCategory(
  platform: AtsPlatform,
  jobs: Job[],
  userId?: string,
): Promise<Record<JobCategory, number>> {
  const byCategory = new Map<JobCategory, Job[]>(ALL_CATEGORIES.map((c) => [c, []]));
  for (const job of jobs) {
    byCategory.get(job.category)?.push(job);
  }

  const counts = {} as Record<JobCategory, number>;
  for (const category of ALL_CATEGORIES) {
    const path = corpusPath(platform, category, userId);
    await mkdir(dirname(path), { recursive: true });
    const list = byCategory.get(category) ?? [];
    counts[category] = list.length;
    await writeFile(
      path,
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

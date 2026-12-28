/**
 * The matching sweep: corpus → features → scores, for both tracks in one pass.
 *
 * Shaped around the one expensive step. Extraction is ~1-2s of local GPU per posting and
 * everything else is arithmetic, so the pipeline is organised to run extraction as few
 * times as possible: once per posting ever (cached in `job_features`), never once per
 * track, and never at all for postings the deterministic pre-filter already ruled out.
 *
 * Scoring itself is then free and instant, which has a pleasant consequence — retuning
 * the weights in `score.ts` and re-ranking the whole corpus costs no GPU at all. Only
 * genuinely new postings ever pay.
 */

import { loadCorpus } from '../discovery/corpus.ts';
import type { JobCategory } from '../discovery/category.ts';
import type { Job } from '../discovery/types.ts';
import { embedMany, ensureModelsAvailable } from '../llm/ollama.ts';
import type { ProfileStore } from '../profile/store.ts';
import type { Profile } from '../profile/schema.ts';
import { passesStubFilter, passesTitleFilter } from '../relevance/prefilter.ts';
import { extractJobFeatures, jobDocumentText, EXTRACTOR_CACHE_KEY } from './extract.ts';
import { buildMatchProfile } from './profile.ts';
import { scoreForTrack } from './score.ts';
import { ALL_TRACKS, JobFeaturesSchema, type JobFeatures, type MatchProfile, type Track } from './types.ts';

/**
 * How many extractions run at once. Ollama serialises requests per model by default
 * (`OLLAMA_NUM_PARALLEL`), so raising this past a small number buys nothing and risks
 * evicting the embedding model from VRAM mid-sweep. Two keeps the GPU busy while one
 * request is being tokenised.
 */
const EXTRACT_CONCURRENCY = 2;

/** Embedding batch size — one HTTP round trip per batch rather than per posting. */
const EMBED_BATCH = 32;

/**
 * Wider than the apply pipeline's `software_engineering` default. The ML/AI track's best
 * postings are routinely filed under `other` by the department classifier — "Applied
 * Scientist", "Research Engineer" and most LLM-product titles have no engineering
 * department tree to classify from — so restricting to the default would have hidden
 * exactly the half of this refactor the user cares most about. `devops_sre` is in because
 * ML-platform and infrastructure roles land there.
 *
 * The cost of the wider net is extraction time on postings that will score badly, which
 * the title and location pre-filters below absorb before any GPU is spent.
 */
const MATCH_CATEGORIES: JobCategory[] = ['software_engineering', 'devops_sre', 'other'];

export interface SweepProgress {
  phase: 'profiles' | 'filtering' | 'extracting' | 'scoring' | 'done';
  done: number;
  total: number;
  message?: string;
}

export interface SweepResult {
  corpusSize: number;
  passedPreFilter: number;
  extractedNow: number;
  reusedFromCache: number;
  /** Deferred by `maxExtractions`, not yet extracted. Distinct from `reusedFromCache`. */
  deferred: number;
  failed: number;
  scoredPerTrack: Record<Track, number>;
  elapsedMs: number;
}

export interface SweepOptions {
  profile: Profile;
  userId: string;
  /** Rebuild the track profiles from the resume PDFs even if stored ones exist. */
  rebuildProfiles?: boolean;
  /** Cap extraction work, for a quick look rather than a full sweep. */
  maxExtractions?: number;
  onProgress?: (progress: SweepProgress) => void | Promise<void>;
}

/** Loads stored track profiles, building any that are missing or explicitly stale. */
export async function resolveMatchProfiles(
  store: ProfileStore,
  userId: string,
  rebuild = false,
): Promise<Record<Track, MatchProfile>> {
  const profiles = {} as Record<Track, MatchProfile>;
  for (const track of ALL_TRACKS) {
    const stored = rebuild ? null : (store.getMatchProfile(userId, track) as MatchProfile | null);
    const profile = stored ?? (await buildMatchProfile(track));
    if (!stored) store.saveMatchProfile(userId, track, profile);
    profiles[track] = profile;
  }
  return profiles;
}

/** Runs `tasks` with bounded concurrency, preserving input order in the results. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = Array.from({ length: items.length }) as R[];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function runMatchingSweep(store: ProfileStore, options: SweepOptions): Promise<SweepResult> {
  const startedAt = Date.now();
  const { profile, userId, onProgress } = options;
  await ensureModelsAvailable();

  await onProgress?.({ phase: 'profiles', done: 0, total: 2, message: 'Building track profiles from resumes' });
  const matchProfiles = await resolveMatchProfiles(store, userId, options.rebuildProfiles);

  const corpus = await loadCorpus({ categories: MATCH_CATEGORIES, userId });

  await onProgress?.({ phase: 'filtering', done: 0, total: corpus.length });
  const candidates = corpus.filter(
    (job) => passesStubFilter(job, profile, MATCH_CATEGORIES) && passesTitleFilter(job, profile),
  );

  // Cached features first, so a re-run after adding one company extracts one company.
  const cached = store.getManyJobFeatures(candidates.map((j) => j.id));
  const needExtraction = candidates.filter((job) => cached.get(job.id)?.model !== EXTRACTOR_CACHE_KEY);
  const toExtract = options.maxExtractions ? needExtraction.slice(0, options.maxExtractions) : needExtraction;

  let done = 0;
  let failed = 0;
  const freshlyExtracted: { job: Job; features: JobFeatures }[] = [];

  await mapLimit(toExtract, EXTRACT_CONCURRENCY, async (job) => {
    try {
      const features = await extractJobFeatures(job);
      freshlyExtracted.push({ job, features });
    } catch {
      // One posting whose description defeats the extractor must not end a sweep of
      // thousands. It simply has no features and is skipped this run; the next run
      // retries it, since nothing was written.
      failed++;
    }
    done++;
    if (done % 5 === 0 || done === toExtract.length) {
      await onProgress?.({ phase: 'extracting', done, total: toExtract.length, message: job.companyName });
    }
  });

  // Embed in batches and persist alongside the features, so the pair is always written
  // together and a crash cannot leave features with a missing vector.
  for (let i = 0; i < freshlyExtracted.length; i += EMBED_BATCH) {
    const batch = freshlyExtracted.slice(i, i + EMBED_BATCH);
    const vectors = await embedMany(batch.map((b) => jobDocumentText(b.features, b.job)));
    batch.forEach((item, index) => {
      store.saveJobFeatures(item.job.id, item.features, vectors[index]!, EXTRACTOR_CACHE_KEY);
    });
  }

  // Re-read so cached and fresh are handled by one code path below.
  const allFeatures = store.getManyJobFeatures(candidates.map((j) => j.id));

  await onProgress?.({ phase: 'scoring', done: 0, total: candidates.length });
  const scoredPerTrack = { dev: 0, ai_ml: 0 } as Record<Track, number>;
  for (const track of ALL_TRACKS) {
    store.clearTrackScores(userId, track);
    for (const job of candidates) {
      const record = allFeatures.get(job.id);
      if (!record) continue;
      const parsed = JobFeaturesSchema.safeParse(record.features);
      if (!parsed.success) continue;
      store.saveTrackScore(userId, scoreForTrack(matchProfiles[track], job, parsed.data, record.embedding));
      scoredPerTrack[track]++;
    }
  }

  await onProgress?.({ phase: 'done', done: candidates.length, total: candidates.length });
  return {
    corpusSize: corpus.length,
    passedPreFilter: candidates.length,
    extractedNow: freshlyExtracted.length,
    // Genuinely served from cache, not merely "didn't extract" — a `--max` run skipping
    // 162 postings it has never seen must not report them as reused.
    reusedFromCache: candidates.length - needExtraction.length,
    deferred: needExtraction.length - toExtract.length,
    failed,
    scoredPerTrack,
    elapsedMs: Date.now() - startedAt,
  };
}

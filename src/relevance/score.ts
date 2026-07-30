/**
 * Relevance scoring — MVP.md §4. One Haiku call per pre-filtered candidate (never per
 * the full registry — see `prefilter.ts` and §4's cost model), returning a 0-100 score
 * and a one-line rationale via structured output. Every score is cached
 * (`ProfileStore.saveJobScore`/`getJobScore`) so re-running the candidate list never
 * re-scores a job already scored for that user.
 *
 * Company feedback (§1: "feedback adjusts scores; it never hard-removes") is folded
 * into the prompt as a soft nudge, not a filter — the model is explicitly told not to
 * let it override an otherwise strong or weak fit.
 */

import type Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import { loadCorpus } from '../discovery/corpus.ts';
import type { Job } from '../discovery/types.ts';
import type { CompanyFeedback, Profile } from '../profile/schema.ts';
import type { ProfileStore } from '../profile/store.ts';
import { preFilter } from './prefilter.ts';

/** Cheap, per-candidate classification-shaped task — Haiku, per MVP.md §3.4's model split. */
const SCORE_MODEL = 'claude-haiku-4-5';

const ScoreSchema = z.object({
  score: z.number().int().min(0).max(100),
  /** One line, shown to the user — the specific overlap or gap that drove the score, not a paragraph. */
  rationale: z.string(),
});

const SCORE_SYSTEM_PROMPT = `You score how well a job posting matches a candidate, from 0 to 100, based on genuine fit between their actual background and the role's stated requirements — technical skills, seniority level, and domain overlap. Score conservatively: reserve 80+ for a close, clear match; most postings should land lower. Give one concise, specific rationale sentence citing the actual overlap or gap that drove the score — not generic praise.

If the candidate has given feedback about specific companies (provided below, if any), let it nudge the score up or down somewhat, but never let it override an otherwise strong or weak fit — a company they said they're more interested in should only score higher among otherwise-similar-fit roles, not regardless of actual fit. If no feedback is given for this posting's company, ignore feedback entirely.`;

function summarizeProfile(profile: Profile): string {
  const workHistory = profile.workHistory
    .map((w) => `- ${w.title} at ${w.company} (${w.startDate ?? '?'}–${w.endDate ?? 'present'}): ${w.highlights.join(' ')}`)
    .join('\n');
  const education = profile.education.map((e) => `- ${e.degree ?? ''} ${e.field ?? ''}, ${e.school}`.trim()).join('\n');
  return `Years of experience: ${profile.yearsOfExperience ?? 'not stated'}
Work history:
${workHistory}

Education:
${education}`;
}

function summarizeFeedback(feedback: CompanyFeedback[], job: Job): string {
  const relevant = feedback.filter((f) => f.companySlug === job.companySlug);
  if (relevant.length === 0) return 'No feedback on record for this company.';
  return relevant.map((f) => `- ${f.sentiment === 'more' ? 'More interested in' : 'Less interested in'} ${f.companyName}${f.note ? `: ${f.note}` : ''}`).join('\n');
}

export interface ScoredJob {
  job: Job;
  score: number;
  rationale: string;
  /** True if this came from a fresh Haiku call this run, false if reused from cache. */
  freshlyScored: boolean;
}

/**
 * Scores one candidate, checking the cache first. `store` and `client` are passed in
 * rather than constructed here so callers control lifecycle (one store/client shared
 * across a whole scoring run, not one per job).
 */
export async function scoreJob(
  client: Anthropic,
  store: ProfileStore,
  job: Job,
  profile: Profile,
  feedback: CompanyFeedback[],
): Promise<ScoredJob> {
  const cached = store.getJobScore(profile.userId, job.id);
  if (cached) {
    return { job, score: cached.score, rationale: cached.rationale, freshlyScored: false };
  }

  const prompt = `Job: ${job.title} at ${job.companyName}
Location: ${job.locationRaw || 'not stated'}
Description:
${job.description.slice(0, 6_000)}

Candidate profile:
${summarizeProfile(profile)}

Company feedback:
${summarizeFeedback(feedback, job)}`;

  const response = await client.messages.parse({
    model: SCORE_MODEL,
    max_tokens: 300,
    system: SCORE_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: prompt }],
    output_config: { format: zodOutputFormat(ScoreSchema) },
  });

  const result = response.parsed_output ?? { score: 0, rationale: 'Scoring failed — model response did not parse.' };
  store.saveJobScore({ userId: profile.userId, jobId: job.id, score: result.score, rationale: result.rationale });
  return { job, score: result.score, rationale: result.rationale, freshlyScored: true };
}

/**
 * Scores every candidate in order, reusing cached scores where they exist.
 *
 * `onScored`, when given, fires once per candidate right after it's scored (cached or
 * fresh) — the API server's SSE candidates-refresh stream (MVP.md §5 Phase 6) uses this
 * to emit progress one job at a time instead of waiting for the whole batch.
 */
export async function scoreCandidates(
  client: Anthropic,
  store: ProfileStore,
  candidates: Job[],
  profile: Profile,
  onScored?: (scored: ScoredJob, index: number, total: number) => void,
): Promise<ScoredJob[]> {
  const feedback = store.listCompanyFeedback(profile.userId);
  const results: ScoredJob[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const job = candidates[i];
    if (!job) continue;
    const scored = await scoreJob(client, store, job, profile, feedback);
    results.push(scored);
    onScored?.(scored, i, candidates.length);
  }
  return results;
}

/**
 * Fisher-Yates shuffle, non-mutating. Two separate uses:
 *
 * 1. `refreshCandidates` shuffles the *uncached* candidates before taking `limit` of them
 *    to score — the pre-filtered pool is in corpus order, and the corpus lists every
 *    company's postings clustered together (e.g. all ~87 pre-filtered Anthropic postings
 *    come before the first from any other company). Without shuffling, `uncached.slice(0,
 *    limit)` marches straight through one company's cluster for refresh after refresh
 *    before ever reaching another company — this was the actual cause of live applies
 *    only ever hitting Anthropic, not the apply-order (see prior `diversifyByCompany`,
 *    removed — it only reordered whatever had *already* been scored, which was moot when
 *    scoring itself never sampled past the first company).
 * 2. The dashboard's "Go" flow shuffles the final ranked (score ≥ threshold) list before
 *    applying, so repeated live testing samples across companies/ATSs instead of working
 *    top-down through whichever company scored highest — the point being to surface where
 *    the apply automation works and where it doesn't, not to optimize apply order by score.
 */
export function shuffle<T>(items: T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const a = result[i] as T;
    const b = result[j] as T;
    result[i] = b;
    result[j] = a;
  }
  return result;
}

export interface RefreshCandidatesResult {
  corpusSize: number;
  preFilteredCount: number;
  /** Pre-filtered postings dropped because this user already has a `prepared`/`submitted` receipt for them. */
  alreadyAppliedCount: number;
  /** Pre-filtered postings dropped because the user dismissed them — see `dismissCandidate`. */
  dismissedCount: number;
  alreadyCachedCount: number;
  freshlyScoredCount: number;
  ranked: ScoredJob[];
}

/**
 * The full corpus → pre-filter → score → rank pipeline, as one importable call — the
 * same steps `src/scripts/score-candidates.ts` runs, extracted so the API server's
 * candidates-refresh route (MVP.md §5 Phase 6) doesn't duplicate the orchestration.
 *
 * `limit` caps how many *uncached* candidates get a fresh Haiku call this run (default
 * 15, same conservative default as the CLI — see that script's header for why an entire
 * pre-filtered list is never scored sight-unseen). Already-cached candidates are always
 * included at no extra cost.
 *
 * Postings the user has already applied to or dismissed are removed before scoring — see
 * the inline note below. `preFilteredCount` still reports the pre-filter's own output so
 * that number keeps meaning "postings matching location/title/seniority";
 * `alreadyAppliedCount`/`dismissedCount` are how many of those were then dropped, and why.
 */
export async function refreshCandidates(
  client: Anthropic,
  store: ProfileStore,
  profile: Profile,
  options: { limit?: number; threshold?: number; onScored?: (scored: ScoredJob, index: number, total: number) => void } = {},
): Promise<RefreshCandidatesResult> {
  const { limit = 15, threshold = 70, onScored } = options;

  const jobs = await loadCorpus();
  const preFiltered = preFilter(jobs, profile);

  // A posting this user already has a filled tab for is not a candidate — `prepareOneJob`
  // would refuse it anyway (same `hasApplied` check), but leaving it in the ranked list
  // made "Go" report N candidates and then no-op on most of them. Dropping it here also
  // frees the scoring slots it was occupying, so a refresh spends its Haiku budget on
  // postings that can actually be prepared. Only `prepared`/`submitted` receipts count — a
  // failed or dry-run attempt leaves the job a candidate, per `hasApplied`'s own contract.
  //
  // A dismissed posting is dropped the same way, for the same reason: re-scoring or
  // re-surfacing something the user already said "not this one" to would just spend
  // Haiku budget on a result nobody's going to act on.
  const dismissed = store.listDismissedJobIds(profile.userId);
  const alreadyAppliedCount = preFiltered.filter((j) => store.hasApplied(profile.userId, j.id)).length;
  const dismissedCount = preFiltered.filter((j) => !store.hasApplied(profile.userId, j.id) && dismissed.has(j.id)).length;
  const candidates = preFiltered.filter((j) => !store.hasApplied(profile.userId, j.id) && !dismissed.has(j.id));

  const alreadyCached = candidates.filter((j) => store.getJobScore(profile.userId, j.id) !== null);
  const uncached = candidates.filter((j) => store.getJobScore(profile.userId, j.id) === null);
  // Shuffled before slicing — see `shuffle`'s doc comment for why corpus order alone
  // would otherwise sample the same company's cluster refresh after refresh.
  const toScoreNow = [...alreadyCached, ...shuffle(uncached).slice(0, limit)];

  const scored = await scoreCandidates(client, store, toScoreNow, profile, onScored);
  const ranked = scored.filter((s) => s.score >= threshold).sort((a, b) => b.score - a.score);

  return {
    corpusSize: jobs.length,
    preFilteredCount: preFiltered.length,
    alreadyAppliedCount,
    dismissedCount,
    alreadyCachedCount: alreadyCached.length,
    freshlyScoredCount: scored.filter((s) => s.freshlyScored).length,
    ranked,
  };
}

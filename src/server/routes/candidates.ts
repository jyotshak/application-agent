/**
 * Relevance candidates — MVP.md §4 / docs/APP.md §3 ("home dashboard reads profile
 * completeness + quota... live progress via SSE").
 *
 * `GET /` is free — it only reads what's already cached in `job_scores`, joined against
 * the corpus for display. `POST /refresh` is the one route in this file that runs
 * the local model (one call per not-yet-cached candidate, capped by `limit`) and streams
 * one SSE event per candidate as it's scored, via `refreshCandidates`'s `onScored` hook.
 */

import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { refreshCandidates, shuffle } from '../../relevance/score.ts';
import { loadCorpus } from '../../discovery/corpus.ts';
import type { AppEnv } from '../types.ts';

const RefreshSchema = z.object({
  limit: z.number().int().min(0).max(100).default(15),
  threshold: z.number().int().min(0).max(100).default(70),
});

export const candidateRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const store = c.get('store');
    const user = c.get('user');
    const scores = store.listJobScores(user.id);
    // Scoped to this user: the Workday/Lever/SmartRecruiters corpora are filtered by
    // country before they're fetched, so they differ per profile. See corpus.ts.
    const jobs = await loadCorpus({ userId: user.id });
    const byId = new Map(jobs.map((j) => [j.id, j]));
    // A dismissed candidate stays out of the list until restored — that's the whole point
    // of dismissing one. It stays in `job_scores` (the cache) so restoring it is free.
    const dismissed = store.listDismissedJobIds(user.id);

    const candidates = scores
      .filter((s) => !dismissed.has(s.jobId))
      .map((s) => ({ score: s.score, rationale: s.rationale, scoredAt: s.scoredAt, job: byId.get(s.jobId) ?? null }))
      .filter((c): c is typeof c & { job: NonNullable<(typeof c)['job']> } => c.job !== null);
    return c.json(candidates);
  })
  .post('/:jobId/dismiss', (c) => {
    const store = c.get('store');
    const user = c.get('user');
    store.dismissCandidate(user.id, c.req.param('jobId'));
    return c.json({ ok: true });
  })
  .post('/:jobId/restore', (c) => {
    const store = c.get('store');
    const user = c.get('user');
    store.restoreCandidate(user.id, c.req.param('jobId'));
    return c.json({ ok: true });
  })
  .post('/:jobId/mark-applied', (c) => {
    const store = c.get('store');
    const user = c.get('user');
    const ok = store.markJobApplied(user.id, c.req.param('jobId'));
    if (!ok) return c.json({ error: 'No prepared tab on record for this posting — nothing to mark applied.' }, 400);
    return c.json({ ok: true });
  })
  .post('/refresh', async (c) => {
    const store = c.get('store');
    const user = c.get('user');
    const profile = store.getProfile(user.id);
    if (!profile) return c.json({ error: 'No profile yet — start intake first.' }, 404);

    const parsed = RefreshSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'Invalid refresh options', details: parsed.error.issues }, 400);
    const { limit, threshold } = parsed.data;

    return streamSSE(c, async (stream) => {
      const result = await refreshCandidates(store, profile, {
        limit,
        threshold,
        onScored: async (scored, index, total) => {
          await stream.writeSSE({
            event: 'scored',
            data: JSON.stringify({
              index,
              total,
              freshlyScored: scored.freshlyScored,
              score: scored.score,
              rationale: scored.rationale,
              job: { id: scored.job.id, companyName: scored.job.companyName, title: scored.job.title },
            }),
          });
        },
      });
      // Shuffled for the order the dashboard actually applies in — surfaces which
      // companies'/ATSs' postings the apply automation handles vs. fails on, instead of
      // always working top-down from whichever company scored highest. `GET /candidates`
      // (the cached, informational list) deliberately stays pure score order — this
      // reordering is specific to "what should Go apply to next."
      const applyOrder = shuffle(result.ranked);
      await stream.writeSSE({
        event: 'done',
        data: JSON.stringify({
          corpusSize: result.corpusSize,
          preFilteredCount: result.preFilteredCount,
          alreadyAppliedCount: result.alreadyAppliedCount,
          dismissedCount: result.dismissedCount,
          alreadyCachedCount: result.alreadyCachedCount,
          freshlyScoredCount: result.freshlyScoredCount,
          ranked: applyOrder.map((r) => ({ jobId: r.job.id, companyName: r.job.companyName, title: r.job.title, score: r.score, rationale: r.rationale, applyUrl: r.job.applyUrl })),
        }),
      });
    });
  });

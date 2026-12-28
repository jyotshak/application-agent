/**
 * The two-track job board — one ranked list per track, which is what the user asked the
 * UI to be (2026-12-28): "two tabs in the UI for dev (systems/backend/fullstack) and
 * another for ML/AI."
 *
 * `GET /:track` is free and instant: `track_scores` already holds the verdict, joined
 * against the corpus only for display. `POST /refresh` runs the sweep, which is the only
 * expensive call here — local GPU rather than API budget now, but still minutes rather
 * than milliseconds, so it streams progress over SSE exactly as the old refresh did.
 */

import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { loadCorpus } from '../../discovery/corpus.ts';
import { runMatchingSweep } from '../../matching/pipeline.ts';
import { ALL_TRACKS, TRACK_LABELS, type Track, type TrackScore } from '../../matching/types.ts';
import type { AppEnv } from '../types.ts';

/** Matches `MATCH_CATEGORIES` in the pipeline — the board must read what the sweep wrote. */
const BOARD_CATEGORIES = ['software_engineering', 'devops_sre', 'other'] as const;

const RefreshSchema = z.object({
  rebuildProfiles: z.boolean().default(false),
  /** Cap extraction for a quick look. Omitted means "everything not already cached". */
  maxExtractions: z.number().int().min(1).max(5_000).optional(),
});

function isTrack(value: string): value is Track {
  return (ALL_TRACKS as string[]).includes(value);
}

export const trackRoutes = new Hono<AppEnv>()
  .get('/', (c) =>
    c.json(ALL_TRACKS.map((track) => ({ id: track, label: TRACK_LABELS[track] }))),
  )
  .get('/:track', async (c) => {
    const store = c.get('store');
    const user = c.get('user');
    const track = c.req.param('track');
    if (!isTrack(track)) return c.json({ error: `Unknown track "${track}".` }, 404);

    const limit = Number(c.req.query('limit') ?? 100);
    const rows = store.listTrackScores(user.id, track, Number.isFinite(limit) ? limit : 100);
    const jobs = await loadCorpus({ categories: [...BOARD_CATEGORIES], userId: user.id });
    const byId = new Map(jobs.map((j) => [j.id, j]));
    const dismissed = store.listDismissedJobIds(user.id);

    const board = rows
      .filter((row) => !dismissed.has(row.jobId))
      .map((row) => ({ verdict: row.data as TrackScore, job: byId.get(row.jobId) ?? null }))
      // A score whose posting has since left the corpus is dropped rather than rendered
      // with a blank title: the sweep writes scores for what it saw, and a later fetch
      // that prunes a filled role must not leave a ghost row on the board.
      .filter((row): row is typeof row & { job: NonNullable<(typeof row)['job']> } => row.job !== null)
      .map(({ verdict, job }) => ({
        score: verdict.score,
        roleScore: verdict.roleScore,
        components: verdict.components,
        locationTier: verdict.locationTier,
        locationWeight: verdict.locationWeight,
        matchedSkills: verdict.matchedSkills,
        missingSkills: verdict.missingSkills,
        rationale: verdict.rationale,
        job: {
          id: job.id,
          platform: job.platform,
          companySlug: job.companySlug,
          companyName: job.companyName,
          title: job.title,
          locationRaw: job.locationRaw,
          applyUrl: job.applyUrl,
        },
      }));

    return c.json({ track, label: TRACK_LABELS[track], count: board.length, board });
  })
  .get('/:track/profile', (c) => {
    const store = c.get('store');
    const user = c.get('user');
    const track = c.req.param('track');
    if (!isTrack(track)) return c.json({ error: `Unknown track "${track}".` }, 404);

    const profile = store.getMatchProfile(user.id, track) as
      | { embedding?: number[]; sources: string[]; builtAt: string }
      | null;
    if (!profile) return c.json({ error: 'No match profile built yet — run a refresh.' }, 404);
    // The embedding is several hundred floats the UI can do nothing with, and it
    // dominates the response. Everything else is exactly what the user should be able to
    // inspect: this is the "what am I being matched against" screen.
    const { embedding: _embedding, ...rest } = profile;
    return c.json(rest);
  })
  .post('/refresh', async (c) => {
    const store = c.get('store');
    const user = c.get('user');
    const profile = store.getProfile(user.id);
    if (!profile) return c.json({ error: 'No profile yet — start intake first.' }, 404);

    const parsed = RefreshSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'Invalid refresh options', details: parsed.error.issues }, 400);

    return streamSSE(c, async (stream) => {
      try {
        const result = await runMatchingSweep(store, {
          profile,
          userId: user.id,
          rebuildProfiles: parsed.data.rebuildProfiles,
          ...(parsed.data.maxExtractions ? { maxExtractions: parsed.data.maxExtractions } : {}),
          onProgress: async (progress) => {
            await stream.writeSSE({ event: 'progress', data: JSON.stringify(progress) });
          },
        });
        await stream.writeSSE({ event: 'done', data: JSON.stringify(result) });
      } catch (error) {
        // Ollama being down is the expected failure here and it must reach the UI as a
        // readable sentence, not a dead stream the browser reports as a network error.
        await stream.writeSSE({
          event: 'failed',
          data: JSON.stringify({ message: error instanceof Error ? error.message : String(error) }),
        });
      }
    });
  });

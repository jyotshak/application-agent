/**
 * Corpus refresh — re-fetching every registered company's open postings from the ATS
 * boards themselves, as opposed to `POST /candidates/refresh`, which only *scores* what
 * is already on disk.
 *
 * These two were conflated until 2026-08-01: the Candidates tab's only button was labelled
 * "Fetch & score candidates" but never fetched anything, so adding companies to the
 * registry had no effect anywhere in the UI until someone ran a probe script by hand. That
 * is the gap this route closes.
 *
 * Kept a separate route, and a separate button, rather than folded into the scoring
 * refresh, because the two have opposite cost profiles and neither should be able to
 * trigger the other by accident:
 *
 *   this route     — no API spend at all, but minutes of requests against free public ATS
 *                    endpoints, one per registered company (plus one per posting on the
 *                    platforms that need a detail fetch)
 *   /candidates/refresh — seconds, but one local model call per newly-seen posting
 *
 * See [[feedback-api-cost-caution]]. Progress streams as SSE because a full sweep across
 * every platform is long enough that a silent spinner would look like a hang.
 */

import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { ALL_REFRESHABLE_PLATFORMS, refreshPlatform } from '../../discovery/refresh.ts';
import type { AppEnv } from '../types.ts';

export const corpusRoutes = new Hono<AppEnv>().post('/refresh', async (c) => {
  const store = c.get('store');
  const user = c.get('user');
  const profile = store.getProfile(user.id);
  // The profile is not optional here even though Greenhouse and Ashby ignore it: without
  // one, the three platforms that filter by country before fetching would be skipped
  // entirely and the sweep would quietly cover less than the user asked for.
  if (!profile) return c.json({ error: 'No profile yet — start intake first.' }, 404);

  return streamSSE(c, async (stream) => {
    let totalJobs = 0;
    let totalSkipped = 0;

    for (const platform of ALL_REFRESHABLE_PLATFORMS) {
      const result = await refreshPlatform(platform, {
        profile,
        onCompany: async (progress) => {
          await stream.writeSSE({ event: 'company', data: JSON.stringify(progress) });
        },
      });
      totalJobs += result.totalJobs;
      totalSkipped += result.skippedByFilter;
      await stream.writeSSE({
        event: 'platform',
        data: JSON.stringify({
          platform: result.platform,
          totalJobs: result.totalJobs,
          skippedByFilter: result.skippedByFilter,
          companiesOk: result.companiesOk,
          companiesTried: result.companiesTried,
          // Named, not just counted — a board that has silently stopped resolving is the
          // main thing a refresh is supposed to surface, and a bare number hides which.
          companiesFailed: result.companiesFailed,
          softwareEngineering: result.counts['software_engineering'] ?? 0,
          skipped: result.skipped ?? null,
        }),
      });
    }

    await stream.writeSSE({ event: 'done', data: JSON.stringify({ totalJobs, totalSkipped }) });
  });
});

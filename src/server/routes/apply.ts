/**
 * The prepare loop over HTTP — docs/APP.md §3 (dashboard "press go", live SSE progress).
 * Streams `ApplyEvent`s from `prepareOneJob` (src/scripts/apply-once.ts) as they occur, one
 * job after another, same sequential model the CLI uses.
 *
 * Nothing here submits an application, and there is no flag that makes it. Each posting is
 * filled into a tab in the shared visible browser (src/apply/session.ts) and left there for
 * the user; the old `live` request flag and its `SUBMIT_MODE` counterpart are gone along
 * with the submit click they used to gate. See apply-once.ts's header for why.
 *
 * No quota check (removed 2026-07-29) — see `Smart Autofill` in Settings for the actual
 * cost control: it decides whether an unresolvable field spends a model call at all, which
 * is the real lever, not a count of how many jobs got a tab opened.
 */

import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { loadJob, prepareOneJob } from '../../scripts/apply-once.ts';
import type { AppEnv } from '../types.ts';

const ApplySchema = z.object({
  jobIds: z.array(z.string().min(1)).min(1).max(25),
});

export const applyRoutes = new Hono<AppEnv>().post('/', async (c) => {
  const store = c.get('store');
  const user = c.get('user');
  const profile = store.getProfile(user.id);
  if (!profile) return c.json({ error: 'No profile yet — start intake first.' }, 404);

  const parsed = ApplySchema.safeParse(await c.req.json());
  if (!parsed.success) return c.json({ error: 'Invalid apply request', details: parsed.error.issues }, 400);
  const { jobIds } = parsed.data;

  return streamSSE(c, async (stream) => {
    let tabIndex = 0;
    for (const jobId of jobIds) {
      let job;
      try {
        job = await loadJob(jobId, user.id);
      } catch (error) {
        await stream.writeSSE({ event: 'error', data: JSON.stringify({ jobId, message: (error as Error).message }) });
        continue;
      }

      try {
        const result = await prepareOneJob(job, store, {
          userId: user.id,
          tabIndex,
          onEvent: async (event) => {
            await stream.writeSSE({ event: event.type, data: JSON.stringify(event) });
          },
        });
        if (result.status === 'prepared') tabIndex++;
      } catch (error) {
        await stream.writeSSE({ event: 'error', data: JSON.stringify({ jobId, message: (error as Error).message }) });
      }
    }
    await stream.writeSSE({ event: 'batch_done', data: '{}' });
  });
});

/**
 * Escalation queue — docs/APP.md §5. "Batch, not a drip": the app lists every open
 * question at once, not one interrupt at a time. Each item can optionally fold its
 * resolution into the answer bank ("save this as a standard answer"), so the exact same
 * literal question never escalates twice — `normalizeQuestion` (schema.ts) is what makes
 * that matching work, same mechanism `findSimilarAnswer` already uses in the apply loop.
 */

import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types.ts';

const ResolveSchema = z.object({
  resolution: z.string().min(1),
  /** Docs/APP.md §5's "save this as a standard answer" checkbox. */
  saveAsAnswer: z.boolean().default(false),
  tags: z.array(z.string()).default([]),
});

export const escalationRoutes = new Hono<AppEnv>()
  .get('/', (c) => {
    const store = c.get('store');
    const user = c.get('user');
    return c.json(store.listOpenEscalations(user.id));
  })
  .post('/:id/resolve', async (c) => {
    const store = c.get('store');
    const user = c.get('user');
    const parsed = ResolveSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: 'Invalid resolution', details: parsed.error.issues }, 400);
    const { resolution, saveAsAnswer, tags } = parsed.data;

    const escalation = store.listOpenEscalations(user.id).find((e) => e.id === c.req.param('id'));
    if (!escalation) return c.json({ error: 'No open escalation with that id.' }, 404);

    store.resolveEscalation(escalation.id, resolution, 'resolved');
    if (saveAsAnswer) {
      store.addAnswer({ userId: user.id, question: escalation.question, answer: resolution, tags, source: 'escalation' });
    }
    return c.json({ ...escalation, status: 'resolved', resolution });
  })
  .post('/:id/skip', (c) => {
    const store = c.get('store');
    const user = c.get('user');
    const escalation = store.listOpenEscalations(user.id).find((e) => e.id === c.req.param('id'));
    if (!escalation) return c.json({ error: 'No open escalation with that id.' }, 404);

    store.resolveEscalation(escalation.id, null, 'skipped');
    return c.json({ ...escalation, status: 'skipped' });
  });

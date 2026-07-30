/**
 * Company feedback — docs/APP.md §4 ("not like this" / "more like this"). Soft signal
 * only, per MVP.md §1: this never removes a company or role type outright, it just
 * nudges future scoring (see `src/relevance/score.ts`'s prompt).
 */

import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types.ts';

const FeedbackSchema = z.object({
  companySlug: z.string().min(1),
  companyName: z.string().min(1),
  sentiment: z.enum(['more', 'less']),
  note: z.string().nullable().optional(),
});

export const feedbackRoutes = new Hono<AppEnv>()
  .get('/', (c) => {
    const store = c.get('store');
    const user = c.get('user');
    return c.json(store.listCompanyFeedback(user.id));
  })
  .post('/', async (c) => {
    const store = c.get('store');
    const user = c.get('user');
    const parsed = FeedbackSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: 'Invalid feedback', details: parsed.error.issues }, 400);

    const entry = store.addCompanyFeedback({ userId: user.id, ...parsed.data, note: parsed.data.note ?? null });
    return c.json(entry, 201);
  });

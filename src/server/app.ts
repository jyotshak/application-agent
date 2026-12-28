/**
 * The API server — MVP.md §5 Phase 6. REST + SSE over the same profile/scoring/apply
 * logic the CLI scripts already use; nothing here re-implements Phase 1-5's actual work,
 * it's a thin HTTP surface over it, per §3.1's architecture diagram.
 *
 * Every route below `requireAuth` is scoped to `c.get('user').id` — there is no
 * cross-user access anywhere in this file; each route module reads `c.get('user')` itself
 * rather than trusting a userId from the request body/query.
 */

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { requireAuth } from './auth.ts';
import type { AppEnv } from './types.ts';
import type { ProfileStore } from '../profile/store.ts';
import { profileRoutes } from './routes/profile.ts';
import { intakeRoutes } from './routes/intake.ts';
import { candidateRoutes } from './routes/candidates.ts';
import { applyRoutes } from './routes/apply.ts';
import { escalationRoutes } from './routes/escalations.ts';
import { feedbackRoutes } from './routes/feedback.ts';
import { receiptRoutes } from './routes/receipts.ts';
import { answerRoutes } from './routes/answers.ts';
import { corpusRoutes } from './routes/corpus.ts';
import { trackRoutes } from './routes/tracks.ts';

export function createApp(store: ProfileStore) {
  const app = new Hono<AppEnv>();

  // Self-hosted for a handful of known clients (Phase 7's Expo app, on web/native) — no
  // third-party embedding to defend against, so permissive CORS is the right call here,
  // not a real security trade-off. Without this, the browser blocks every request from
  // the Expo web target's own origin at the preflight (OPTIONS) stage before it ever
  // reaches a route — confirmed against a real `expo start --web` client.
  app.use('*', cors({ allowHeaders: ['Authorization', 'Content-Type'] }));

  app.use('*', async (c, next) => {
    c.set('store', store);
    await next();
  });

  app.get('/health', (c) => c.json({ ok: true }));

  app.use('/me/*', requireAuth);
  app.use('/profile/*', requireAuth);
  app.use('/intake/*', requireAuth);
  app.use('/candidates/*', requireAuth);
  app.use('/apply/*', requireAuth);
  app.use('/escalations/*', requireAuth);
  app.use('/feedback/*', requireAuth);
  app.use('/receipts/*', requireAuth);
  app.use('/answers/*', requireAuth);
  app.use('/corpus/*', requireAuth);
  app.use('/tracks/*', requireAuth);

  app.get('/me', (c) => {
    const user = c.get('user');
    return c.json({ id: user.id, email: user.email });
  });

  app.route('/profile', profileRoutes);
  app.route('/intake', intakeRoutes);
  app.route('/candidates', candidateRoutes);
  app.route('/tracks', trackRoutes);
  app.route('/apply', applyRoutes);
  app.route('/escalations', escalationRoutes);
  app.route('/feedback', feedbackRoutes);
  app.route('/receipts', receiptRoutes);
  app.route('/answers', answerRoutes);
  app.route('/corpus', corpusRoutes);

  app.notFound((c) => c.json({ error: 'Not found' }, 404));
  app.onError((err, c) => {
    console.error(err);
    return c.json({ error: 'Internal server error' }, 500);
  });

  return app;
}

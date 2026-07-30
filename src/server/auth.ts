/**
 * Bearer-token auth — MVP.md §5 Phase 6.
 *
 * No self-serve signup: for "me, then a couple of friends," users are provisioned by
 * `npm run create-user`, which prints a raw token exactly once (`ProfileStore.createUser`
 * only ever persists its SHA-256 hash). The Expo app (Phase 7) stores that token and sends
 * it as `Authorization: Bearer <token>` on every request.
 *
 * Written as a plain Hono middleware rather than the built-in `hono/bearer-auth` because
 * that middleware's `verifyToken` only returns a boolean — it has no way to hand the
 * resolved `User` back to the route handler, and every route here needs `user.id` to scope
 * its query.
 */

import type { Context, Next } from 'hono';
import type { AppEnv } from './types.ts';

export async function requireAuth(c: Context<AppEnv>, next: Next): Promise<Response | void> {
  const header = c.req.header('Authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match?.[1]) {
    return c.json({ error: 'Missing or malformed Authorization header — expected "Bearer <token>".' }, 401);
  }

  const user = c.get('store').getUserByToken(match[1]);
  if (!user) {
    return c.json({ error: 'Invalid or revoked token.' }, 401);
  }

  c.set('user', user);
  await next();
}

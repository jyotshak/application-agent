/** Read-only receipts list — docs/APP.md §4 (Results list). */

import { Hono } from 'hono';
import type { AppEnv } from '../types.ts';

export const receiptRoutes = new Hono<AppEnv>().get('/', (c) => {
  const store = c.get('store');
  const user = c.get('user');
  return c.json(store.listReceipts(user.id));
});

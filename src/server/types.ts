/**
 * Shared Hono environment type — every route handler sees `c.get('user')` and
 * `c.get('store')` typed, rather than re-asserting `unknown` in each route file.
 */

import type { ProfileStore } from '../profile/store.ts';
import type { User } from '../profile/schema.ts';

export interface AppEnv {
  Variables: {
    user: User;
    store: ProfileStore;
  };
}

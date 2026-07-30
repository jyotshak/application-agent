/**
 * Provisions a user for the API server — MVP.md §5 Phase 6. No self-serve signup: "me,
 * then a couple of friends" (docs/APP.md §1) means users are created by whoever runs the
 * server, by hand, one at a time.
 *
 * Prints the raw bearer token exactly once — only its hash is ever stored (see
 * `ProfileStore.createUser`). Losing it means running this again for a new token; there
 * is no recovery flow.
 *
 *   npm run create-user -- --email you@example.com
 *   npm run create-user -- --email you@example.com --id default   # attach to the CLI's existing profile
 *   npm run create-user -- --id default --rotate                  # lost the token; issue a new one for the same profile
 *
 * No --quota flag — quota was removed 2026-07-29 (MVP.md §5/§8): a volume control with no
 * one to protect against for a single person running their own profiles side by side.
 */

import 'dotenv/config';
import { parseArgs } from 'node:util';
import { defaultStore } from '../profile/store.ts';
import { emptyProfile } from '../profile/schema.ts';

function main(): void {
  const { values } = parseArgs({
    options: {
      email: { type: 'string' },
      id: { type: 'string' },
      // Reissue mode: the token was lost, but the user id (and its profile, receipts,
      // answer bank) still exists and must not be touched — only the credential changes.
      rotate: { type: 'boolean', default: false },
    },
  });

  const store = defaultStore();

  if (values.rotate) {
    if (!values.id) throw new Error('Usage: npm run create-user -- --id <existing-id> --rotate');
    const token = store.reissueToken(values.id);
    console.log(`Reissued token for user "${values.id}". The old token no longer works.`);
    console.log(`\nBearer token (shown once — store it now):\n\n  ${token}\n`);
    console.log(`Use it as: Authorization: Bearer ${token}`);
    store.close();
    return;
  }

  if (!values.email) throw new Error('Usage: npm run create-user -- --email you@example.com [--id default]');

  const { user, token } = store.createUser(values.email, values.id);
  // Only seed an empty profile for a genuinely new id — --id default is meant to attach a
  // token to the profile the CLI (npm run intake) already built, not overwrite it.
  if (!store.getProfile(user.id)) store.saveProfile(emptyProfile(user.id));

  console.log(`Created user ${user.email} (id ${user.id}).`);
  console.log(`\nBearer token (shown once — store it now):\n\n  ${token}\n`);
  console.log(`Use it as: Authorization: Bearer ${token}`);

  store.close();
}

main();

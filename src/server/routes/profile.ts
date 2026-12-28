/**
 * Profile CRUD — docs/APP.md §6 (Settings: "edit profile fields... none of these screens
 * reintroduce a tracker"). Reading and editing are just wrappers over Phase 2's existing
 * `ProfileStore`; the conversational path (`GET/POST /intake/*`) is the other way into the
 * same data, for onboarding rather than editing afterward.
 */

import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types.ts';

/**
 * Copies only the patch's actually-present keys onto `base`. Needed because zod's
 * `.partial()` infers each field as `T | undefined` (an explicit union), which
 * `exactOptionalPropertyTypes` treats as distinct from — and incompatible with — the
 * plain `T | null` fields on `Profile` itself; a bare `{ ...base, ...patch }` spread
 * doesn't type-check even though every value actually present at runtime is valid.
 */
type LoosePartial<T> = { [K in keyof T]?: T[K] | undefined };

function mergeDefined<T extends Record<string, unknown>>(base: T, patch: LoosePartial<T>): T {
  const result = { ...base };
  for (const key of Object.keys(patch) as (keyof T)[]) {
    const value = patch[key];
    if (value !== undefined) result[key] = value;
  }
  return result;
}

const ProfilePatchSchema = z
  .object({
    firstName: z.string().nullable(),
    lastName: z.string().nullable(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    links: z.object({ linkedin: z.string().nullable(), github: z.string().nullable(), website: z.string().nullable() }).partial(),
    currentLocation: z.string().nullable(),
    workAuthorization: z
      .object({ authorized: z.boolean().nullable(), authorizedCountries: z.array(z.string()), needsSponsorship: z.boolean().nullable() })
      .partial(),
    yearsOfExperience: z.number().int().min(0).max(60).nullable(),
    eeo: z
      .object({
        gender: z.string().nullable(),
        race: z.string().nullable(),
        raceDetail: z.string().nullable(),
        veteranStatus: z.string().nullable(),
        disabilityStatus: z.string().nullable(),
        sexualOrientation: z.string().nullable(),
      })
      .partial(),
    salaryExpectation: z.string().nullable(),
    willingToRelocate: z.boolean().nullable(),
    securityClearance: z.object({ hasClearance: z.boolean().nullable(), details: z.string().nullable() }).partial(),
    noticePeriod: z.string().nullable(),
    preferences: z.object({ locations: z.array(z.string()), remoteOk: z.boolean().nullable(), targetRoles: z.array(z.string()) }).partial(),
    freeTextTier: z.enum(['full_auto', 'hold_big', 'hold_all']),
  })
  .partial();

export const profileRoutes = new Hono<AppEnv>()
  .get('/', (c) => {
    const store = c.get('store');
    const user = c.get('user');
    const profile = store.getProfile(user.id);
    if (!profile) return c.json({ error: 'No profile yet — start intake first.' }, 404);
    return c.json(profile);
  })
  .patch('/', async (c) => {
    const store = c.get('store');
    const user = c.get('user');
    const profile = store.getProfile(user.id);
    if (!profile) return c.json({ error: 'No profile yet — start intake first.' }, 404);

    const parsed = ProfilePatchSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: 'Invalid profile patch', details: parsed.error.issues }, 400);
    const patch = parsed.data;

    const updated = mergeDefined(profile, {
      ...patch,
      links: patch.links ? mergeDefined(profile.links, patch.links) : profile.links,
      workAuthorization: patch.workAuthorization ? mergeDefined(profile.workAuthorization, patch.workAuthorization) : profile.workAuthorization,
      eeo: patch.eeo ? mergeDefined(profile.eeo, patch.eeo) : profile.eeo,
      securityClearance: patch.securityClearance ? mergeDefined(profile.securityClearance, patch.securityClearance) : profile.securityClearance,
      preferences: patch.preferences ? mergeDefined(profile.preferences, patch.preferences) : profile.preferences,
    });
    store.saveProfile(updated);
    return c.json(updated);
  });

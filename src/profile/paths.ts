/**
 * Every filesystem path that belongs to one profile — MVP.md §9.2.
 *
 * The database was always multi-profile: one bearer token resolves to a `user_id`, and
 * every table carries it. The *filesystem* was not. Four paths were fixed strings shared by
 * whoever ran next, and the dangerous one was the browser profile directory: two profiles
 * pointed at one Edge profile, so cookies and remembered ATS sessions crossed between them.
 * Greenhouse does remember you between applications, which is normally the point (§9.2
 * reason 2 for the persistent profile) — but across two identities it means the India
 * profile can arrive at a form already logged in as the US one.
 *
 * Centralized here rather than fixed inline at each call site so that "what does one profile
 * own?" has a single answer — which is also what the open-source prep needs, since deleting
 * a profile has to mean deleting a known set of things.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';

/** Root for real PII. Not `data/`, which holds regenerable corpus — see `store.ts`. */
const DATA_ROOT = 'personal_data';

/**
 * A user id reduced to one safe path segment.
 *
 * Ids come from `create-user --id` — from whoever runs the server, not a signup form. That
 * makes this low-risk, not a reason to skip it: interpolating an id straight into a path
 * means `--id ../../..` decides where a resume gets written, and the previous code did
 * exactly that.
 *
 * A sanitized id also gets a hash of the original appended, so two ids that clean up to the
 * same string still get separate directories. That matters more than it looks: a collision
 * here is precisely the shared-browser-profile bug this module exists to prevent, and it
 * would be invisible.
 */
export function userSlug(userId: string): string {
  if (/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(userId)) return userId;

  const cleaned = userId.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^[^a-zA-Z0-9]+/, '');
  const digest = createHash('sha256').update(userId).digest('hex').slice(0, 8);
  return `${cleaned || 'user'}-${digest}`;
}

/** Everything one profile owns, under one directory. */
export function userDataDir(userId: string): string {
  return join(DATA_ROOT, 'profiles', userSlug(userId));
}

/**
 * Prepared-application artifacts: the full-page screenshot and the field-by-field report.
 *
 * Receipts already written to the flat `personal_data/apply-once/` are deliberately left
 * where they are. Each receipt row stores its own `screenshot_path` and no code reads the
 * directory itself, so old paths stay valid while new ones land here — the split costs
 * nothing and beats rewriting 133 rows of a real application history.
 */
export function applyOutputDir(userId: string): string {
  return join(userDataDir(userId), 'apply-once');
}

/** Human-readable dump of the last scoring run. Write-only; the scores live in `job_scores`. */
export function scoredCandidatesPath(userId: string): string {
  return join(userDataDir(userId), 'scored-candidates.json');
}

/**
 * Where an uploaded resume lands. `extension` comes from the uploaded filename, so it is
 * client-controlled and gets clamped to a plain alphanumeric suffix.
 */
export function resumePath(userId: string, extension: string): string {
  const ext = /^\.[a-zA-Z0-9]{1,8}$/.test(extension) ? extension.toLowerCase() : '.pdf';
  return join(userDataDir(userId), `resume${ext}`);
}

/**
 * The persistent browser profile — the one that must not be shared.
 *
 * Kept out of the repo folder on purpose: this accumulates hundreds of MB of cache plus live
 * session cookies, and the repo lives under OneDrive on the machine this was built for, where
 * a continuously-rewritten Chrome profile means permanent sync churn and file-lock conflicts.
 * Falls back to the repo-local path only where no local app-data directory is exposed.
 */
export function browserProfileDir(userId: string): string {
  const local = process.env['LOCALAPPDATA'];
  return local
    ? join(local, 'application-agent', 'browser-profiles', userSlug(userId))
    : join(userDataDir(userId), 'browser-profile');
}

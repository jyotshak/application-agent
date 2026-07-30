/**
 * The one browser window the user actually watches.
 *
 * Every posting in a batch gets a tab in this single, long-lived, visible browser rather
 * than its own throwaway headless instance. That's a deliberate reversal of the original
 * design, where the per-job apply function launched and closed its own browser, for three
 * reasons:
 *
 *  1. **The human does the submitting.** Tabs have to still be there when the batch ends,
 *     so the browser cannot be owned by — and torn down with — any single job.
 *  2. **Continuity.** A persistent profile directory means cookies, ATS logins, and
 *     "we remember you" state survive across runs, so a form the user already
 *     authenticated to once doesn't re-challenge on the next batch.
 *  3. **Cost.** One browser start per batch instead of one per posting.
 *
 * Deliberately absent: any launch flag or script that hides the fact this is automated
 * (`--disable-blink-features=AutomationControlled` and friends). Bot detection is not an
 * obstacle here any more — nothing is auto-submitted, so there is nothing for it to block,
 * and defeating it would be both off-limits and a good way to get a real applicant flagged.
 */

import { mkdir } from 'node:fs/promises';
import { chromium, type BrowserContext } from 'playwright';
import { browserProfileDir } from '../profile/paths.ts';
import { installEvaluateShim } from './browser.ts';

/**
 * Launch preferences, in order. Edge leads because it is the browser this user actually
 * works in; Chrome is the fallback for a machine without it.
 *
 * Playwright's own bundled Chromium comes *last*, which is the reverse of the usual advice.
 * That is not taste — on the machine this runs on the bundled build cannot start headed at
 * all: `chrome.exe` dies with `spawn UNKNOWN`, which the Windows event log expands to
 * "Activation context generation failed ... Dependent Assembly 151.0.7922.34 could not be
 * found" (a side-by-side manifest problem that survives a `playwright install --force`).
 * The headless shell is a separate binary and is unaffected, which is why this never
 * surfaced until the browser had to be visible. An installed Edge or Chrome has no such
 * problem. Kept as a last resort so this still works where neither is installed.
 */
const CHANNELS: (string | undefined)[] = ['msedge', 'chrome', undefined];

/**
 * One window per profile, not one window total.
 *
 * Keyed by `userId` because the two things this session carries are both per-identity: the
 * tabs a specific person is about to submit, and the persistent cookie jar behind them. A
 * single shared window would put the India profile's tabs alongside the US profile's, in a
 * browser logged into whichever one got there first.
 */
const sessions = new Map<string, BrowserContext>();

/**
 * The window this user is looking at, launching it if this is their first batch or if they
 * closed the last one. Reused across calls on purpose: "open another tab in the browser
 * that's already up" is the entire point, and a second window would scatter a batch across
 * two places.
 */
export async function openSession(userId: string): Promise<BrowserContext> {
  const existing = sessions.get(userId);
  if (existing) return existing;

  const profileDir = browserProfileDir(userId);
  await mkdir(profileDir, { recursive: true });

  // A dedicated profile directory, never the user's real Chrome profile. Two reasons:
  // Chrome refuses to attach to a profile another running instance already holds (so this
  // would fail whenever they have Chrome open), and automating a browser that owns their
  // personal logged-in session is a much bigger blast radius than this needs.
  const failures: string[] = [];
  for (const channel of CHANNELS) {
    try {
      const context = await chromium.launchPersistentContext(profileDir, {
        ...(channel ? { channel } : {}),
        headless: false,
        // `null` (rather than a fixed 1280x720) lets pages use the real window size, so the
        // user sees the form the way they would in their own browser instead of a
        // letterboxed automation viewport.
        viewport: null,
        args: ['--start-maximized'],
      });
      await installEvaluateShim(context);

      // Closing the window (or the last tab) kills the context. Dropping the reference here
      // is what lets the next batch transparently launch a fresh one instead of throwing
      // "Target page, context or browser has been closed" on every job.
      context.on('close', () => {
        // Compare before deleting: this user may already have relaunched, and a late close
        // event from the old window must not evict the new one.
        if (sessions.get(userId) === context) sessions.delete(userId);
      });

      sessions.set(userId, context);
      return context;
    } catch (error) {
      failures.push(`${channel ?? 'bundled chromium'}: ${(error as Error).message.split('\n')[0]}`);
    }
  }

  // Worth failing loudly and specifically rather than falling back to headless: a headless
  // window would "work" while silently removing the one step this design depends on, which
  // is the user seeing the form and submitting it themselves.
  throw new Error(
    `Could not open a visible browser window. Tried:\n  ${failures.join('\n  ')}\n` +
      'Install Google Chrome or Microsoft Edge, or run `npx playwright install --force chromium`.',
  );
}

/** True when this user's window is up — used to word the "your tabs are open" summary honestly. */
export function sessionIsOpen(userId: string): boolean {
  return sessions.has(userId);
}

/**
 * Only for process shutdown and tests. Normal batches never call this: the tabs staying
 * open after the run finishes is the feature, not a leak.
 *
 * Omit `userId` to close every window — that's the shutdown case. Closing one user's window
 * on the way out must not leave another's orphaned.
 */
export async function closeSession(userId?: string): Promise<void> {
  const targets = userId === undefined ? [...sessions.values()] : [sessions.get(userId)];
  if (userId === undefined) sessions.clear();
  else sessions.delete(userId);
  await Promise.all(targets.map((context) => context?.close().catch(() => undefined)));
}

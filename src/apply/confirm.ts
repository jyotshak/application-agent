/**
 * Noticing — never causing — a submission.
 *
 * Nothing in this codebase clicks submit; the user does, in a tab we left open. That leaves
 * one question a receipt should answer: did they actually go through with it? This module
 * answers it by watching the page the user is working in and reacting to what it becomes.
 *
 * The rule this exists to enforce, learned expensively: **a receipt may only say
 * `submitted` on positive evidence.** An earlier version of this project treated "the
 * submit click didn't throw" as success and recorded 26 applications that Ashby's invisible
 * reCAPTCHA had silently rejected. Absence of evidence must leave the receipt at
 * `prepared` — true, visible, correctable — rather than promoting it to a claim nobody
 * checked.
 *
 * ## Why this takes a baseline instead of just looking at the page
 *
 * The first version of *this* module reproduced the very bug it was written to prevent,
 * within an hour, on the first real run. It asked `page.getByRole('button', {name: /submit
 * application/i})` — but Greenhouse forms are sometimes served in an iframe (MongoDB does
 * this; see `resolveFormRoot`), so on the top-level page that button is never visible. It
 * also compared against the *configured* apply URL, which the site had already normalized
 * on load. Both "signals" were therefore true the moment the form finished loading, and the
 * watcher declared a submission on its first poll, seconds after filling.
 *
 * The lesson generalized: **a signal you cannot show works is not evidence.** So the two
 * negative-space signals here (the submit button is gone; the URL moved) are only trusted
 * relative to a baseline captured while the filled form was demonstrably on screen. If the
 * submit control was never visible to us in the first place, its "disappearance" proves
 * nothing and is ignored entirely.
 */

import type { Page } from 'playwright';
import type { FormRoot } from './form.ts';

/**
 * Matches the confirmation copy both supported ATSes render in place of the form. Kept
 * broad: a false negative just leaves an accurate `prepared` receipt, while a false
 * positive is the exact failure mode this module exists to prevent.
 */
const CONFIRMED_RE = /thank you|application (has been )?(received|submitted)|we('| ha)ve received/i;

const SUBMIT_BUTTON = /submit application/i;

export interface SubmissionEvidence {
  confirmed: boolean;
  reason: string;
  checks: Record<string, unknown>;
}

/**
 * What the filled form looked like before the user touched it — the reference point every
 * later observation is judged against. Captured after filling finishes, while the form is
 * known to be on screen and complete.
 */
export interface WatchBaseline {
  /** The URL as it actually settled, which is not necessarily the URL we navigated to. */
  url: string;
  /**
   * Whether we could actually see the submit control at baseline. When false, this tab
   * gives us no usable "the form went away" signal and only confirmation *text* can
   * confirm a submission — see this module's header.
   */
  submitButtonVisible: boolean;
}

async function submitButtonVisible(root: FormRoot): Promise<boolean> {
  return root.getByRole('button', { name: SUBMIT_BUTTON }).first().isVisible().catch(() => false);
}

/** Read from `root`, not `page` — for an iframe-embedded form the text that matters is the frame's. */
async function rootText(root: FormRoot): Promise<string> {
  return root.evaluate(() => document.body.innerText).catch(() => '');
}

export async function captureBaseline(page: Page, root: FormRoot): Promise<WatchBaseline> {
  return { url: page.url(), submitButtonVisible: await submitButtonVisible(root) };
}

/**
 * One cheap, read-only look at the tab. No clicking, no network calls of our own, safe to
 * call on a loop while the user is typing in the same form.
 */
export async function pageEvidence(page: Page, root: FormRoot, baseline: WatchBaseline): Promise<SubmissionEvidence> {
  const url = page.url();
  const text = await rootText(root);
  const urlChanged = url !== baseline.url;
  const textConfirms = CONFIRMED_RE.test(text);
  const submitPresent = await submitButtonVisible(root);

  const checks: Record<string, unknown> = {
    urlChanged,
    textConfirms,
    submitStillPresent: submitPresent,
    submitButtonVisibleAtBaseline: baseline.submitButtonVisible,
    baselineUrl: baseline.url,
    finalUrl: url,
  };

  // Strongest signal, and the only one usable when we never had eyes on the submit control:
  // the form's own copy says it went through. Still requires the form to be gone, so that a
  // stray "thank you for your interest" in a job description can't trigger it.
  if (textConfirms && !submitPresent) {
    return { confirmed: true, reason: 'the form was replaced by a confirmation message', checks };
  }

  // Negative space: the form we were looking at is gone and the page moved. Only meaningful
  // if we could see that form in the first place.
  if (baseline.submitButtonVisible && !submitPresent && urlChanged) {
    return { confirmed: true, reason: 'the filled form was replaced and the page navigated away', checks };
  }

  return {
    confirmed: false,
    reason: baseline.submitButtonVisible ? 'the form is still on screen' : 'no confirmation message has appeared',
    checks,
  };
}

/**
 * Polls a prepared tab in the background until the user submits it, closes it, or the
 * window goes away. Resolves with the evidence on success and `null` on every other
 * outcome — an unresolved tab is a normal, expected ending, not an error.
 *
 * Fire-and-forget by design: the batch does not wait on these, so a user who reviews their
 * tabs an hour later still gets accurate receipts, and one who never opens them costs
 * nothing but a timer. Callers should attach a `.catch()` and otherwise ignore the promise.
 */
export async function watchForSubmission(
  page: Page,
  root: FormRoot,
  baseline: WatchBaseline,
  options: { pollMs?: number; timeoutMs?: number } = {},
): Promise<SubmissionEvidence | null> {
  const pollMs = options.pollMs ?? 5_000;
  // Long enough that "I'll get to these tonight" still works; short enough that a forgotten
  // tab doesn't poll for the lifetime of the server.
  const deadline = Date.now() + (options.timeoutMs ?? 4 * 60 * 60_000);

  while (Date.now() < deadline) {
    if (page.isClosed()) return null;
    const evidence = await pageEvidence(page, root, baseline).catch(() => null);
    if (evidence?.confirmed) return evidence;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return null;
}

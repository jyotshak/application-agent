/**
 * Browser-side plumbing shared by the probes and the apply loop.
 */

import type { BrowserContext } from 'playwright';

/**
 * Identity definition of esbuild's `__name` helper, injected into every page.
 *
 * Why this is necessary: `tsx` compiles TypeScript with esbuild's `keepNames` option,
 * which rewrites named functions as `__name(fn, "fn")` so stack traces stay readable.
 * Playwright implements `page.evaluate(fn)` by serializing the function's *source* and
 * re-parsing it inside the browser — where `__name` does not exist, because it's a
 * helper esbuild defines in the Node module. Every `evaluate` call then dies with
 * "ReferenceError: __name is not defined".
 *
 * Passed as a raw string on purpose: a function argument here would itself be compiled
 * by esbuild and could end up wrapped in the very helper it's meant to define.
 *
 * Remove this only when the project stops running TypeScript through esbuild.
 */
const EVALUATE_SHIM = 'globalThis.__name = globalThis.__name || function (f) { return f; };';

/** Makes `page.evaluate` usable under tsx. Call once per browser context. */
export async function installEvaluateShim(context: BrowserContext): Promise<void> {
  await context.addInitScript({ content: EVALUATE_SHIM });
}

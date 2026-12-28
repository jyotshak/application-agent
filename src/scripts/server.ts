/**
 * API server entrypoint — MVP.md §5 Phase 6.
 *
 * Self-hosted, per the product's actual deployment plan for now: run this locally (or on
 * a small VPS) behind a free tunnel (ngrok/Cloudflare Tunnel), no separate infrastructure
 * to stand up. Auth is bearer-token, provisioned via `npm run create-user` — there is no
 * self-serve signup.
 *
 *   npm run server                 # listens on PORT (default 8787)
 *   PORT=3000 npm run server
 */

import 'dotenv/config';
import { serve } from '@hono/node-server';
import { createApp } from '../server/app.ts';
import { defaultStore } from '../profile/store.ts';
import { scheduleCorpusRefresh } from '../discovery/refresh.ts';

const port = Number(process.env['PORT'] ?? 8787);
const store = defaultStore();
const app = createApp(store);

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`API server listening on http://localhost:${info.port}`);
  // No SUBMIT_MODE banner any more: there is no submit path to gate. This process fills
  // forms into tabs in a visible browser window and stops there — see apply-once.ts.
  console.log('Applications are filled into browser tabs and left for you to submit. Nothing is sent automatically.');
});

// Background corpus refresh — re-fetches every registered company and prunes postings
// that no longer exist, no LLM cost (same public ATS APIs discovery already uses). Runs
// only while this process is alive; a restart just resets the countdown, which is fine
// for an "every few days" cadence. Override via CORPUS_REFRESH_INTERVAL_HOURS (default 72).
//
// The profile callback is what lets Workday/Lever/SmartRecruiters be refreshed at all —
// those filter by country *before* fetching, so without a profile they're skipped rather
// than swept worldwide. `default` is this deployment's single user (see create-user.ts);
// it is read fresh on each run so a changed country takes effect without a restart.
const refreshIntervalHours = Number(process.env['CORPUS_REFRESH_INTERVAL_HOURS'] ?? 72);
const refreshTimer = scheduleCorpusRefresh(refreshIntervalHours * 60 * 60 * 1000, () => store.getProfile('default'));
console.log(`Corpus refresh scheduled every ${refreshIntervalHours}h.`);

process.on('SIGINT', () => {
  clearInterval(refreshTimer);
  store.close();
  process.exit(0);
});

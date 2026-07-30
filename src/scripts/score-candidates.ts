/**
 * Phase 4 CLI: pre-filter the corpus, score what's left, print the top candidates.
 *
 * Spends real API budget — one Haiku call per candidate not already cached (see
 * src/relevance/score.ts). Every score is cached forever per (user, job), so re-running
 * this against the same candidate list costs nothing the second time. A first run
 * against a large pre-filtered set can still be a real, non-trivial spend — use --limit
 * to cap how many *new* (uncached) candidates get scored in one run rather than scoring
 * an entire pre-filtered list sight-unseen. See [[feedback-api-cost-caution]] in memory.
 *
 *   npm run score -- --limit 15          # score up to 15 new candidates, cheap first look
 *   npm run score -- --threshold 75      # only print candidates scoring >= 75 (default 70)
 *   npm run score -- --top 5             # only the 5 highest-scoring, sorted desc
 */

import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import Anthropic from '@anthropic-ai/sdk';
import { refreshCandidates } from '../relevance/score.ts';
import { defaultStore } from '../profile/store.ts';
import { scoredCandidatesPath } from '../profile/paths.ts';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      limit: { type: 'string', default: '15' },
      threshold: { type: 'string', default: '70' },
      top: { type: 'string' },
      // Scoring is per-profile: it reads that profile's country, roles and feedback, and
      // drops what that profile already applied to. Without this the CLI could only ever
      // score for `default`, which makes a second profile unusable outside the web client.
      user: { type: 'string', default: 'default' },
    },
  });

  const limit = Number(values.limit);
  const threshold = Number(values.threshold);
  if (!Number.isInteger(limit) || limit < 0) throw new Error(`--limit must be a non-negative integer, got "${values.limit}"`);
  if (!Number.isInteger(threshold) || threshold < 0 || threshold > 100) throw new Error(`--threshold must be 0-100, got "${values.threshold}"`);

  const userId = values.user;
  const store = defaultStore();
  const profile = store.getProfile(userId);
  if (!profile) throw new Error(`No profile found for user "${userId}" — run \`npm run intake\` first.`);

  const client = new Anthropic();
  const result = await refreshCandidates(client, store, profile, { limit, threshold });

  const applicable = result.preFilteredCount - result.alreadyAppliedCount - result.dismissedCount;
  const notYetScored = applicable - result.alreadyCachedCount;
  console.log(`Corpus: ${result.corpusSize} postings`);
  console.log(`After pre-filter (location/title/seniority): ${result.preFilteredCount}`);
  console.log(`Already applied to (dropped): ${result.alreadyAppliedCount}`);
  console.log(`Dismissed (dropped): ${result.dismissedCount} — ${applicable} still applicable`);
  console.log(`Already scored (free, cached): ${result.alreadyCachedCount}`);
  console.log(`Not yet scored: ${notYetScored}${notYetScored > limit ? ` — capping this run to ${limit} new Haiku calls via --limit` : ''}\n`);
  console.log(`Scored ${result.alreadyCachedCount + result.freshlyScoredCount} candidate(s) this run (${result.freshlyScoredCount} new Haiku call(s), ${result.alreadyCachedCount} from cache).\n`);

  let ranked = result.ranked;
  if (values.top) {
    const topN = Number(values.top);
    if (!Number.isInteger(topN) || topN < 1) throw new Error(`--top must be a positive integer, got "${values.top}"`);
    ranked = ranked.slice(0, topN);
  }

  console.log(`${ranked.length} candidate(s) scoring >= ${threshold}:\n`);
  for (const r of ranked) {
    console.log(`  ${r.score}  ${r.job.companyName} — ${r.job.title}`);
    console.log(`       ${r.rationale}`);
    console.log(`       job id: ${r.job.id.split(':').pop()}  |  ${r.job.applyUrl}`);
  }

  const outputPath = scoredCandidatesPath(userId);
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(
    outputPath,
    JSON.stringify(
      ranked.map((r) => ({ jobId: r.job.id, company: r.job.companyName, title: r.job.title, score: r.score, rationale: r.rationale, applyUrl: r.job.applyUrl })),
      null,
      2,
    ),
    'utf8',
  );
  console.log(`\nWrote ${ranked.length} ranked candidate(s) to ${outputPath}`);
  // Carry `--user` into the suggested command: applying these as `default` would open the
  // wrong profile's browser window and file the receipts against the wrong identity.
  const userFlag = userId === 'default' ? '' : ` --user ${userId}`;
  console.log(`\nTo apply to these: npm run apply:once --${userFlag} --job ${ranked.map((r) => r.job.id.split(':').pop()).join(',')}`);

  store.close();
}

main().catch((error: unknown) => {
  console.error(`\nFailed: ${(error as Error).message}`);
  process.exitCode = 1;
});

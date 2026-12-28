/**
 * Runs the two-track matching sweep and prints the board.
 *
 *   npm run match                          # sweep with the stored profiles
 *   npm run match -- --user india
 *   npm run match -- --rebuild-profiles    # re-read the resume PDFs
 *   npm run match -- --max 50              # cap extraction, for a quick look
 *   npm run match -- --track ai_ml --top 30
 *
 * Entirely local: Ollama on 127.0.0.1 for extraction and embeddings, SQLite on disk for
 * everything else. No network egress, no API key, no per-call cost.
 */

import 'dotenv/config';
import { parseArgs } from 'node:util';
import { loadCorpus } from '../discovery/corpus.ts';
import { runMatchingSweep } from '../matching/pipeline.ts';
import { ALL_TRACKS, TRACK_LABELS, type Track, type TrackScore } from '../matching/types.ts';
import { defaultStore } from '../profile/store.ts';

function bar(score: number): string {
  const filled = Math.round(score / 5);
  return `${'#'.repeat(filled)}${'.'.repeat(20 - filled)}`;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      user: { type: 'string', default: 'india' },
      track: { type: 'string' },
      top: { type: 'string', default: '25' },
      max: { type: 'string' },
      'rebuild-profiles': { type: 'boolean', default: false },
      'scores-only': { type: 'boolean', default: false },
    },
  });

  const store = defaultStore();
  const profile = store.getProfile(values.user);
  if (!profile) throw new Error(`No profile for user "${values.user}". Run \`npm run intake\` first.`);

  if (!values['scores-only']) {
    console.log(`Sweeping for "${values.user}" — local models only, nothing leaves this machine.\n`);
    const result = await runMatchingSweep(store, {
      profile,
      userId: values.user,
      rebuildProfiles: values['rebuild-profiles'],
      ...(values.max ? { maxExtractions: Number(values.max) } : {}),
      onProgress: async (p) => {
        if (p.phase === 'extracting') {
          process.stdout.write(`\r  extracting ${p.done}/${p.total}  ${(p.message ?? '').slice(0, 30).padEnd(30)}`);
        } else if (p.phase !== 'done') {
          process.stdout.write(`\r  ${p.phase}${p.message ? `: ${p.message}` : ''}`.padEnd(70));
        }
      },
    });

    console.log(`\n\n${'-'.repeat(72)}`);
    console.log(`Corpus              ${result.corpusSize}`);
    console.log(`Passed pre-filter   ${result.passedPreFilter}`);
    console.log(`Extracted this run  ${result.extractedNow}   (cached ${result.reusedFromCache}, deferred ${result.deferred}, failed ${result.failed})`);
    console.log(`Scored              dev=${result.scoredPerTrack.dev}  ai_ml=${result.scoredPerTrack.ai_ml}`);
    console.log(`Elapsed             ${Math.round(result.elapsedMs / 1000)}s`);
  }

  // Join against the corpus for titles — track_scores stores the verdict, not the posting.
  const corpus = await loadCorpus({ categories: ['software_engineering', 'devops_sre', 'other'], userId: values.user });
  const byId = new Map(corpus.map((job) => [job.id, job]));

  const tracks = values.track ? [values.track as Track] : ALL_TRACKS;
  for (const track of tracks) {
    console.log(`\n${'='.repeat(72)}\n${TRACK_LABELS[track]}\n${'='.repeat(72)}`);
    const rows = store.listTrackScores(values.user, track, Number(values.top));
    if (rows.length === 0) {
      console.log('  (nothing scored yet)');
      continue;
    }
    for (const row of rows) {
      const job = byId.get(row.jobId);
      const verdict = row.data as TrackScore;
      console.log(
        `\n${String(verdict.score).padStart(3)} ${bar(verdict.score)}  ${job?.title ?? '(unknown title)'} — ${job?.companyName ?? '?'}`,
      );
      console.log(
        `    role ${verdict.roleScore} x loc ${verdict.locationWeight}  |  skills ${verdict.components.skillFit}  family ${verdict.components.roleFamilyFit}  semantic ${verdict.components.semanticFit}  seniority ${verdict.components.seniorityFit}`,
      );
      console.log(`    ${verdict.rationale}`);
    }
  }
  store.close();
}

main().catch((error: unknown) => {
  console.error('\nMatch failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

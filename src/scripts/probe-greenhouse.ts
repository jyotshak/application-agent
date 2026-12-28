/**
 * Phase 0 probe: does the Greenhouse discovery layer actually work?
 *
 * Walks the seed registry, fetches each company's board, and reports which slugs
 * resolve. Read-only — hits public endpoints, submits nothing, needs no API key.
 *
 *   npm run probe:greenhouse
 *
 * Writes the normalized corpus to data/greenhouse/{category}.json (one file per role
 * category, see category.ts) for downstream phases to develop against without
 * re-fetching.
 */

import { ALL_CATEGORIES } from '../discovery/category.ts';
import { writeCorpusByCategory } from '../discovery/corpus.ts';
import { greenhouseAdapter } from '../discovery/greenhouse.ts';
import { sleep } from '../discovery/http.ts';
import { entriesFor } from '../registry/companies.ts';
import { AtsFetchError, type Job } from '../discovery/types.ts';

/** Courtesy gap between companies. Do not lower — see http.ts. */
const DELAY_BETWEEN_COMPANIES_MS = 400;

async function main(): Promise<void> {
  const entries = entriesFor('greenhouse');
  console.log(`Probing ${entries.length} Greenhouse boards\n`);

  const allJobs: Job[] = [];
  const ok: string[] = [];
  const failed: { company: string; slug: string; reason: string }[] = [];
  const allWarnings: string[] = [];

  for (const entry of entries) {
    const label = `${entry.companyName} (${entry.slug})`;
    try {
      const result = await greenhouseAdapter.fetchJobs(entry);
      allJobs.push(...result.jobs);
      allWarnings.push(...result.warnings);
      ok.push(entry.slug);

      const sample = result.jobs[0];
      console.log(`  OK    ${label.padEnd(34)} ${String(result.jobs.length).padStart(4)} jobs`);
      if (sample) {
        const where = sample.locationRaw || 'location not stated';
        console.log(`        e.g. "${sample.title}" — ${where}`);
      }
    } catch (error) {
      const reason =
        error instanceof AtsFetchError && error.status === 404
          ? 'no board at that slug'
          : (error as Error).message;
      failed.push({ company: entry.companyName, slug: entry.slug, reason });
      console.log(`  FAIL  ${label.padEnd(34)} ${reason}`);
    }

    await sleep(DELAY_BETWEEN_COMPANIES_MS);
  }

  console.log(`\n${'-'.repeat(64)}`);
  console.log(`Boards resolved : ${ok.length}/${entries.length}`);
  console.log(`Jobs collected  : ${allJobs.length}`);

  if (allJobs.length > 0) {
    const withDescription = allJobs.filter((j) => j.description.length > 0).length;
    const avgChars = Math.round(
      allJobs.reduce((sum, j) => sum + j.description.length, 0) / allJobs.length,
    );
    console.log(`With description: ${withDescription}/${allJobs.length} (avg ${avgChars} chars)`);
    // Rough proxy for relevance-scoring cost: ~4 chars/token.
    console.log(`Est. tokens/job : ~${Math.round(avgChars / 4)}`);
  }

  if (failed.length > 0) {
    console.log(`\nFailed slugs — fix or remove in src/registry/companies.ts:`);
    for (const f of failed) console.log(`  ${f.slug.padEnd(20)} ${f.reason}`);
  }

  if (allWarnings.length > 0) {
    console.log(`\nWarnings (${allWarnings.length}):`);
    for (const w of allWarnings.slice(0, 10)) console.log(`  ${w}`);
    if (allWarnings.length > 10) console.log(`  ... and ${allWarnings.length - 10} more`);
  }

  const counts = await writeCorpusByCategory('greenhouse', allJobs);
  console.log(`\nWrote ${allJobs.length} jobs to data/greenhouse/ by category:`);
  for (const category of ALL_CATEGORIES) console.log(`  ${category.padEnd(22)} ${counts[category]}`);
}

main().catch((error: unknown) => {
  console.error('\nProbe failed:', error);
  process.exitCode = 1;
});

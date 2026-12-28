/**
 * Does every company in the registry still have a live board?
 *
 *   npm run verify:registry
 *
 * One cheap list request per entry — no descriptions, no corpus written, no API spend.
 * Read-only.
 *
 * This exists because registry entries rot silently. A company changes ATS and its old
 * slug starts 404ing; nothing downstream complains, because `refreshPlatform` catches the
 * error per company and carries on, so the only symptom is that one company's postings
 * quietly stop appearing. The first run of this script found exactly that: Fireworks AI
 * had moved from Greenhouse to Ashby some time after 2026-07-28, and the entry had been
 * dead ever since.
 *
 * Three outcomes, and the middle one is the interesting one:
 *
 * - **errored** — the board no longer resolves. Find the new slug, or drop the entry.
 * - **empty** — it resolves and advertises nothing. Ambiguous by construction:
 *   SmartRecruiters and Lever answer an unknown company with an empty board rather than a
 *   404, so "genuinely nothing open" and "wrong slug" are the same observation here. Worth
 *   a look, not an automatic removal.
 * - **live** — postings advertised. Nothing to do.
 *
 * The count reported is what the board *advertises*, before any country or category
 * filtering. It is not what would be fetched and stored — see MVP.md §9.10.
 */

import { ALL_REGISTRY } from '../registry/companies.ts';
import { getJson, postJson, sleep } from '../discovery/http.ts';

/** Between every request. See discovery/http.ts — these are free endpoints run by other people. */
const DELAY_MS = 120;

interface Result {
  name: string;
  platform: string;
  where: string;
  /** Postings advertised, or null if the board didn't resolve at all. */
  count: number | null;
  note: string;
}

async function checkOne(entry: (typeof ALL_REGISTRY)[number]): Promise<Result> {
  let count: number | null = null;
  let note = '';
  let where = entry.slug;

  try {
    if (entry.platform === 'greenhouse') {
      const data = await getJson<{ jobs?: unknown[] }>(`https://boards-api.greenhouse.io/v1/boards/${entry.slug}/jobs`);
      count = data.jobs?.length ?? 0;
    } else if (entry.platform === 'ashby') {
      const data = await getJson<{ jobs?: unknown[] }>(`https://api.ashbyhq.com/posting-api/job-board/${entry.slug}`);
      count = data.jobs?.length ?? 0;
    } else if (entry.platform === 'lever') {
      const data = await getJson<unknown[]>(`https://api.lever.co/v0/postings/${entry.slug}?mode=json`);
      count = Array.isArray(data) ? data.length : 0;
    } else if (entry.platform === 'smartrecruiters') {
      const data = await getJson<{ totalFound?: number }>(
        `https://api.smartrecruiters.com/v1/companies/${entry.slug}/postings?limit=1`,
      );
      count = data.totalFound ?? 0;
    } else if (entry.platform === 'workday' && entry.workday) {
      const board = entry.workday;
      where = `${board.tenant}.${board.datacenter}/${board.board}`;
      const data = await postJson<{ total?: number }>(
        `https://${board.tenant}.${board.datacenter}.myworkdayjobs.com/wday/cxs/${board.tenant}/${board.board}/jobs`,
        { limit: 1, offset: 0, appliedFacets: {}, searchText: '' },
        { maxRetries: 1 },
      );
      count = data.total ?? 0;
    } else {
      note = 'no check implemented for this platform';
    }
  } catch (error) {
    note = (error as Error).message.slice(0, 80);
  }

  return { name: entry.companyName, platform: entry.platform, where, count, note };
}

async function main(): Promise<void> {
  console.log(`Checking ${ALL_REGISTRY.length} registry entries...\n`);

  const results: Result[] = [];
  for (const entry of ALL_REGISTRY) {
    results.push(await checkOne(entry));
    await sleep(DELAY_MS);
  }

  const errored = results.filter((r) => r.count === null);
  const empty = results.filter((r) => r.count === 0);
  const live = results.filter((r) => (r.count ?? 0) > 0);

  console.log(`live (>0 postings) : ${live.length}`);
  console.log(`empty (0 postings) : ${empty.length}`);
  console.log(`errored            : ${errored.length}`);
  console.log(`postings advertised: ${live.reduce((sum, r) => sum + (r.count ?? 0), 0)}`);

  if (errored.length > 0) {
    console.log(`\nERRORED — no longer resolves. Find the new slug, or remove the entry:`);
    for (const r of errored) console.log(`  ${r.name.padEnd(24)} ${r.platform.padEnd(16)} ${r.where}\n      ${r.note}`);
  }
  if (empty.length > 0) {
    console.log(`\nEMPTY — resolves but advertises nothing. Could be a real board with nothing open:`);
    for (const r of empty) console.log(`  ${r.name.padEnd(24)} ${r.platform.padEnd(16)} ${r.where}`);
  }

  console.log(`\nLargest boards:`);
  for (const r of [...live].sort((a, b) => (b.count ?? 0) - (a.count ?? 0)).slice(0, 15)) {
    console.log(`  ${String(r.count).padStart(5)}  ${r.name.padEnd(24)} ${r.platform}`);
  }

  // Non-zero exit so this can gate a commit or a scheduled job without anyone reading it.
  if (errored.length > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error('\nverify-registry failed:', error);
  process.exitCode = 1;
});

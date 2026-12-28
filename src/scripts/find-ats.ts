/**
 * Which ATS is this company on? — the curation tool behind `src/registry/companies.ts`.
 *
 *   npm run find:ats                          # the candidate list in tools/ats-discovery/
 *   npm run find:ats -- --names "Uber,Snap"   # ad-hoc
 *   npm run find:ats -- --file my-list.txt
 *   npm run find:ats -- --skip-known          # only names not already in the registry
 *
 * Read-only, unauthenticated, submits nothing. Writes its findings to
 * `data/ats-discovery.json` and prints paste-ready registry lines.
 *
 * This exists because a registry entry can never be guessed. Every one of these platforms
 * answers an unknown company with either a 404 or — worse — a 200 with an empty board, so
 * "no jobs found" and "wrong slug" are the same observation. Nothing goes into the
 * registry that this script (or a probe) hasn't printed a live job count for. That is the
 * whole "curated, not crawled" rule from companies.ts, mechanized: this script *finds*
 * candidates, a human still decides what to keep.
 *
 * Slug guessing is a heuristic and is expected to miss. Real registry slugs include
 * `doordashusa`, `boxinc`, `remotecom`, `temporaltechnologies`, `gleanwork`, `BoschGroup`
 * and `Ubisoft2` — none derivable from the company name. A miss here means "not found by
 * guessing", never "not on this platform"; the fix is to look up the company's real
 * careers URL by hand and add it.
 *
 * ## How Workday is found, since it needs three opaque values, not one slug
 *
 * A Workday board is `{ tenant, datacenter, board }` and only the tenant resembles the
 * company name. The other two are discoverable because the API's error codes happen to
 * separate the two unknowns cleanly (verified live, 2026-07-31):
 *
 *   wrong tenant *or* wrong datacenter -> 422
 *   right tenant + datacenter, wrong board -> 404 "not found: Job_Posting_Site_ID=X"
 *   all three right -> 200
 *
 * So a 404 is the useful signal, not the failure it looks like: it proves the tenant and
 * datacenter are right and only the site name is wrong. Sweep `wd1`..`wd12` with one
 * throwaway board name to pin the datacenter down, then try real board names against just
 * that one. Twelve-plus-a-few requests per company instead of the twelve times a few a
 * blind product of both would cost.
 */

import { parseArgs } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getJson, postJson, sleep, HttpError } from '../discovery/http.ts';
import { ALL_REGISTRY } from '../registry/companies.ts';
import type { AtsPlatform } from '../discovery/types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const DEFAULT_LIST = resolve(REPO_ROOT, 'tools/ats-discovery/candidates.txt');
const OUTPUT_PATH = resolve(REPO_ROOT, 'data/ats-discovery.json');

/** Between every single request, on every platform. See discovery/http.ts — not negotiable. */
const DELAY_MS = 150;

/**
 * Workday datacenter shards. `wd1`–`wd12` are the ones in public use; the sweep is cheap
 * enough (one request each, and it stops at the first non-422) that guessing wrong costs
 * a second rather than a missed company.
 */
const WORKDAY_DATACENTERS = ['wd1', 'wd5', 'wd3', 'wd2', 'wd10', 'wd12', 'wd101', 'wd103', 'wd4', 'wd6', 'wd8', 'wd11'];

/**
 * Generic site names seen in the wild, most common first. Case matters — Workday matches
 * `Job_Posting_Site_ID` exactly, which is why `Ext` and `ext` are both here.
 */
const WORKDAY_GENERIC_BOARDS = [
  'External',
  'ExternalCareerSite',
  'External_Career_Site',
  'externalcareersite',
  'Careers',
  'careers',
  'Ext',
  'ext',
  'External_Careers',
  'ExternalCareers',
  'jobs',
  'Jobs',
  'apply',
  'external',
  'external_experienced',
  'External_Site',
  'Global_Careers',
  'GlobalCareers',
  'CAREERS',
  'Search',
];

/**
 * The other half of the site names: the ones built from the company's own name. Roughly a
 * third of the tenants found by this script name their board after themselves rather than
 * something generic — `cisco.wd5/Cisco_Careers`, `crowdstrike.wd5/crowdstrikecareers`,
 * `sailpoint.wd1/SailPoint`, `nvidia.wd5/NVIDIAExternalCareerSite`. All three of those
 * tenants were found by the datacenter sweep and then given up on, purely because the
 * generic list above didn't contain their name.
 */
function workdayNamedBoards(name: string): string[] {
  const pascalName = pascal(name);
  const compactName = compact(name);
  return [
    pascalName,
    `${pascalName}Careers`,
    `${pascalName}_Careers`,
    `${compactName}careers`,
    `${pascalName}ExternalCareerSite`,
    `${pascalName}_External_Career_Site`,
    `${compactName}jobs`,
  ];
}

interface Hit {
  platform: AtsPlatform;
  slug: string;
  jobCount: number;
  workday?: { tenant: string; datacenter: string; board: string };
}

interface Candidate {
  name: string;
  /** Carried through to the emitted registry line, from the `# --- ` heading above it. */
  tags: string[];
}

interface Finding {
  companyName: string;
  tags?: string[];
  platform: AtsPlatform | null;
  slug: string | null;
  jobCount: number;
  workday?: { tenant: string; datacenter: string; board: string };
  /** Every board that answered, when more than one did — see `findOne` for why that matters. */
  alternates?: Hit[];
  /** Only set when nothing was found — what was tried, so the same guesses aren't repeated. */
  tried?: string;
}

/**
 * Below this, a hit is treated as suspicious rather than authoritative and the (much more
 * expensive) Workday sweep runs anyway. Uber is the case that motivated it: a
 * SmartRecruiters board under the exact slug `Uber` answers with a single posting, which
 * is not Uber's real careers board but looks like a clean hit. A big company's real board
 * has dozens of openings; a handful means something else is going on and the answer is
 * probably on another platform.
 */
const SUSPICIOUSLY_FEW_JOBS = 25;

/** `Palo Alto Networks` -> `paloaltonetworks`. */
function compact(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** `Palo Alto Networks` -> `PaloAltoNetworks` — SmartRecruiters' house style. */
function pascal(name: string): string {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');
}

/**
 * Slug guesses per platform, in the order they're tried. Deliberately short: each extra
 * variant is a request against every company that *isn't* on that platform, and the tail
 * of the distribution is where slugs stop being derivable at all (see the module header).
 */
function slugGuesses(name: string, platform: AtsPlatform): string[] {
  const base = compact(name);
  const hyphen = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const unique = (values: string[]): string[] => [...new Set(values.filter(Boolean))];

  switch (platform) {
    case 'greenhouse':
      return unique([base, hyphen, `${base}inc`, `${base}careers`]);
    case 'ashby':
    case 'lever':
      return unique([base, hyphen]);
    case 'smartrecruiters':
      return unique([pascal(name), name.replace(/[^A-Za-z0-9]+/g, ''), base]);
    default:
      return unique([base]);
  }
}

/** Greenhouse: 404 on an unknown board, so an empty-but-real board is distinguishable. */
async function tryGreenhouse(slug: string): Promise<number | null> {
  try {
    const data = await getJson<{ jobs?: unknown[] }>(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`);
    return data.jobs?.length ?? 0;
  } catch {
    return null;
  }
}

async function tryAshby(slug: string): Promise<number | null> {
  try {
    const data = await getJson<{ jobs?: unknown[] }>(`https://api.ashbyhq.com/posting-api/job-board/${slug}`);
    return data.jobs?.length ?? 0;
  } catch {
    return null;
  }
}

async function tryLever(slug: string): Promise<number | null> {
  try {
    const data = await getJson<unknown[]>(`https://api.lever.co/v0/postings/${slug}?mode=json`);
    return Array.isArray(data) ? data.length : null;
  } catch {
    return null;
  }
}

/**
 * SmartRecruiters answers an unknown company `200 {"totalFound": 0}`, so unlike the
 * others there is no error to catch — a zero count is treated as "not this slug". The
 * cost is that a real company with nothing currently open looks identical, which is
 * exactly the Bosch/Ubisoft trap in companies.ts and why a human confirms these.
 */
async function trySmartRecruiters(slug: string): Promise<number | null> {
  try {
    const data = await getJson<{ totalFound?: number }>(
      `https://api.smartrecruiters.com/v1/companies/${slug}/postings?limit=1`,
    );
    const found = data.totalFound ?? 0;
    return found > 0 ? found : null;
  } catch {
    return null;
  }
}

function workdayUrl(tenant: string, datacenter: string, board: string): string {
  return `https://${tenant}.${datacenter}.myworkdayjobs.com/wday/cxs/${tenant}/${board}/jobs`;
}

/** One list call. Returns the posting total on success, `'wrong-board'` on the informative 404, or null. */
async function tryWorkdayBoard(
  tenant: string,
  datacenter: string,
  board: string,
): Promise<number | 'wrong-board' | null> {
  try {
    const data = await postJson<{ total?: number }>(
      workdayUrl(tenant, datacenter, board),
      { limit: 1, offset: 0, appliedFacets: {}, searchText: '' },
      { maxRetries: 1 },
    );
    return data.total ?? 0;
  } catch (error) {
    // The one error worth acting on: tenant and datacenter are right, only the site name
    // is wrong. Anything else (422 = wrong tenant or datacenter, network) is a dead end.
    if (error instanceof HttpError && error.status === 404) return 'wrong-board';
    return null;
  }
}

async function tryWorkday(name: string): Promise<Finding['workday'] & { jobCount: number } | null> {
  const tenant = compact(name);
  // Phase 1: pin the datacenter. The board name here is a throwaway — a 404 means "this
  // shard hosts this tenant", which is all we're asking.
  //
  // The one place in this script that fans out, and the exception is narrow on purpose:
  // these twelve requests go to twelve *different* hostnames, so no single server sees
  // more than one of them. Everything else here queues against a shared API host
  // (`boards-api.greenhouse.io` and friends) and stays strictly sequential behind
  // `DELAY_MS`. Sequential, this phase alone was most of the runtime for every company
  // that turned out not to be on Workday at all — which is most of them.
  const probes = await Promise.all(WORKDAY_DATACENTERS.map((dc) => tryWorkdayBoard(tenant, dc, '__probe__')));
  await sleep(DELAY_MS);
  const datacenter = WORKDAY_DATACENTERS.find((_, i) => probes[i] === 'wrong-board') ?? null;
  if (!datacenter) return null;

  // Phase 2: the site name, against the one shard now known to be right.
  for (const board of [...WORKDAY_GENERIC_BOARDS, ...workdayNamedBoards(name)]) {
    const result = await tryWorkdayBoard(tenant, datacenter, board);
    await sleep(DELAY_MS);
    if (typeof result === 'number' && result > 0) return { tenant, datacenter, board, jobCount: result };
  }
  // Tenant exists but no guessed site name fit — worth reporting, since finding the real
  // one is now a single lookup of the company's careers URL rather than a search.
  return { tenant, datacenter, board: '', jobCount: 0 };
}

/**
 * Every board that answers for one company, biggest first.
 *
 * All four cheap platforms are always tried, rather than stopping at the first hit: a
 * company can have a real board on one platform and an abandoned or unrelated one on
 * another, and the only way to tell them apart is to see both counts side by side. The
 * Workday sweep is the exception — it costs an order of magnitude more requests than the
 * rest combined, so it only runs when the cheap platforms produced nothing convincing.
 */
async function findOne(name: string): Promise<Finding> {
  const simple: [AtsPlatform, (slug: string) => Promise<number | null>][] = [
    ['greenhouse', tryGreenhouse],
    ['ashby', tryAshby],
    ['lever', tryLever],
    ['smartrecruiters', trySmartRecruiters],
  ];

  const tried: string[] = [];
  const hits: Hit[] = [];
  for (const [platform, probe] of simple) {
    for (const slug of slugGuesses(name, platform)) {
      tried.push(`${platform}:${slug}`);
      const count = await probe(slug);
      await sleep(DELAY_MS);
      // A real board with zero open roles is still a real board — keep it and let the
      // human decide, rather than silently discarding a correct slug. Move on to the next
      // platform, though: further slug variants for one that already answered are noise.
      if (count !== null) {
        hits.push({ platform, slug, jobCount: count });
        break;
      }
    }
  }

  const best = hits.reduce<Hit | null>((a, b) => (a === null || b.jobCount > a.jobCount ? b : a), null);
  if (best === null || best.jobCount < SUSPICIOUSLY_FEW_JOBS) {
    const workday = await tryWorkday(name);
    if (workday?.board) {
      hits.push({
        platform: 'workday',
        slug: workday.tenant,
        jobCount: workday.jobCount,
        workday: { tenant: workday.tenant, datacenter: workday.datacenter, board: workday.board },
      });
    } else if (workday) {
      tried.push(`workday tenant "${workday.tenant}" is on ${workday.datacenter} but no site name matched`);
    }
  }

  const ranked = hits.sort((a, b) => b.jobCount - a.jobCount);
  const winner = ranked[0];
  if (!winner) return { companyName: name, platform: null, slug: null, jobCount: 0, tried: tried.join(', ') };
  return {
    companyName: name,
    platform: winner.platform,
    slug: winner.slug,
    jobCount: winner.jobCount,
    ...(winner.workday ? { workday: winner.workday } : {}),
    ...(ranked.length > 1 ? { alternates: ranked.slice(1) } : {}),
  };
}

/** One paste-ready `RegistryEntry` literal, matching the formatting already in companies.ts. */
function registryLine(f: Finding): string {
  const workday = f.workday
    ? `, workday: { tenant: '${f.workday.tenant}', datacenter: '${f.workday.datacenter}', board: '${f.workday.board}' }`
    : '';
  const tags = (f.tags ?? []).map((t) => `'${t}'`).join(', ');
  return `  { companyName: '${f.companyName.replace(/'/g, "\\'")}', platform: '${f.platform}', slug: '${f.slug}', tags: [${tags}], bigCo: true${workday} },`;
}

/**
 * Reads the candidate list, carrying each `# --- Heading` down onto the names beneath it
 * as tags. The headings are already how that file is organized ("Security", "Fintech and
 * payments"), so the grouping a human did while writing the list becomes the `tags` on the
 * registry entry, instead of being discarded and retyped two hundred times.
 */
function parseCandidates(text: string): Candidate[] {
  const candidates: Candidate[] = [];
  let tags: string[] = [];
  for (const line of text.split('\n')) {
    const heading = /^#\s*---\s*(.+?)\s*$/.exec(line);
    if (heading) {
      tags = (heading[1] ?? '')
        .toLowerCase()
        .split(/\s+and\s+|,\s*/)
        .map((tag) => tag.trim().replace(/\s+/g, '-'))
        .filter(Boolean);
      continue;
    }
    const name = line.replace(/#.*$/, '').trim();
    if (name) candidates.push({ name, tags });
  }
  return candidates;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      names: { type: 'string' },
      file: { type: 'string' },
      'skip-known': { type: 'boolean', default: false },
    },
  });

  let candidates: Candidate[];
  if (values.names) {
    candidates = values.names.split(',').map((n) => ({ name: n.trim(), tags: [] })).filter((c) => c.name);
  } else {
    const path = values.file ? resolve(process.cwd(), values.file) : DEFAULT_LIST;
    candidates = parseCandidates(await readFile(path, 'utf8'));
  }

  if (values['skip-known']) {
    const known = new Set(ALL_REGISTRY.map((e) => e.companyName.toLowerCase()));
    const before = candidates.length;
    candidates = candidates.filter((c) => !known.has(c.name.toLowerCase()));
    console.log(`Skipping ${before - candidates.length} already in the registry.\n`);
  }

  console.log(`Probing ${candidates.length} companies across greenhouse, ashby, lever, smartrecruiters, workday\n`);

  const findings: Finding[] = [];
  for (const [index, candidate] of candidates.entries()) {
    const finding = { ...(await findOne(candidate.name)), tags: candidate.tags };
    findings.push(finding);
    const position = `${String(index + 1).padStart(3)}/${candidates.length}`;
    if (finding.platform) {
      const where = finding.workday
        ? `${finding.workday.tenant}.${finding.workday.datacenter}/${finding.workday.board}`
        : finding.slug;
      const alternates = finding.alternates?.map((a) => `${a.platform}:${a.slug}=${a.jobCount}`).join(' ') ?? '';
      console.log(
        `${position}  ${finding.companyName.padEnd(24)} ${finding.platform.padEnd(16)} ${String(finding.jobCount).padStart(5)} jobs   ${where}` +
          (alternates ? `   [also ${alternates}]` : ''),
      );
    } else {
      console.log(`${position}  ${finding.companyName.padEnd(24)} —`);
    }
  }

  const found = findings.filter((f) => f.platform !== null);
  console.log(`\n${'-'.repeat(72)}`);
  console.log(`Found: ${found.length}/${findings.length}`);
  for (const platform of ['greenhouse', 'ashby', 'lever', 'smartrecruiters', 'workday'] as const) {
    const forPlatform = found.filter((f) => f.platform === platform);
    if (forPlatform.length === 0) continue;
    console.log(`\n// ${platform} — ${forPlatform.length} found, verified live ${new Date().toISOString().slice(0, 10)}`);
    for (const f of forPlatform.sort((a, b) => a.companyName.localeCompare(b.companyName))) console.log(registryLine(f));
  }

  const missing = findings.filter((f) => f.platform === null);
  if (missing.length > 0) {
    console.log(`\nNot found by guessing (${missing.length}) — either not on these five, or a non-derivable slug:`);
    console.log(missing.map((f) => f.companyName).join(', '));
  }

  await mkdir(dirname(OUTPUT_PATH), { recursive: true });
  await writeFile(OUTPUT_PATH, JSON.stringify(findings, null, 2), 'utf8');
  console.log(`\nFull findings: ${OUTPUT_PATH}`);
}

main().catch((error: unknown) => {
  console.error('\nfind-ats failed:', error);
  process.exitCode = 1;
});

/**
 * Phase 0 probe: can an ATS apply form be reached and filled from this machine's IP?
 *
 * This is the product-killing unknown. ATS platforms sit behind Cloudflare; headless
 * browsers from datacenter ranges get challenged or silently dropped. Answer it before
 * building anything on top. See docs/MVP.md §5 Phase 0.
 *
 * THIS SCRIPT NEVER SUBMITS. It loads a real posting, enumerates the form, fills the
 * name/email/phone-shaped fields with obviously synthetic values, screenshots the
 * result, and stops. No submit control is ever clicked, unconditionally — keep it that
 * way, or the probe stops being safe to run casually.
 *
 *   npx playwright install chromium     # once
 *   npm run probe:submit -- --label local
 *   npm run probe:submit -- --label vps          # same command on a cheap VPS
 *   npm run probe:submit -- --headed --count 1   # watch it work
 *
 * The two runs must probe the *same* postings for the comparison to mean anything, so
 * selection is deterministic — no sampling, no shuffling.
 */

import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium, type Browser, type LaunchOptions, type Page } from 'playwright';
import { installEvaluateShim } from '../apply/browser.ts';
import {
  classifyField,
  fillTextFields,
  introspectForm,
  resolveFormRoot,
  type FieldKind,
  type FillAttempt,
} from '../apply/form.ts';
import { loadFullCorpus } from '../discovery/corpus.ts';
import { sleep } from '../discovery/http.ts';
import type { Job } from '../discovery/types.ts';

const OUTPUT_DIR = 'data/probe-submit';

/** Courtesy gap between postings. Same reasoning as the discovery probe — see http.ts. */
const DELAY_BETWEEN_JOBS_MS = 2_000;

const NAV_TIMEOUT_MS = 45_000;

/**
 * Synthetic values only. `example.invalid` is a reserved TLD that cannot receive mail and
 * 555-0100 is a fictional number, so nothing here can reach a real person even if a
 * future edit to this script accidentally submits.
 */
const TEST_VALUES: Partial<Record<FieldKind, string>> = {
  first_name: 'Probe',
  last_name: 'Test',
  full_name: 'Probe Test',
  email: 'probe.test@example.invalid',
  phone: '+1 555 0100',
  location: 'Remote',
  linkedin: 'https://www.linkedin.com/in/example',
  website: 'https://example.invalid',
  // Deliberately not a real cover letter: if this ever reaches a human, it should read
  // as a test, not as an application.
  cover_letter: 'Phase 0 probe — automated dry run, not an application.',
};

const CHALLENGE_SELECTORS = [
  'iframe[src*="challenges.cloudflare.com"]',
  'iframe[src*="recaptcha"]',
  'iframe[src*="hcaptcha"]',
  '#cf-challenge-running',
  '#challenge-form',
  '.g-recaptcha',
  '[data-sitekey]',
];

const CHALLENGE_TEXT = [
  /just a moment/i,
  /verify you are (a )?human/i,
  /checking your browser/i,
  /attention required/i,
  /access denied/i,
  /unusual traffic/i,
  /enable javascript and cookies/i,
];

type Verdict = 'ok' | 'challenged' | 'no-form' | 'error';

interface JobProbe {
  jobId: string;
  company: string;
  title: string;
  applyUrl: string;
  finalUrl: string | null;
  httpStatus: number | null;
  loadMs: number;
  /** True when the form lives in an embedded Greenhouse iframe rather than inline. */
  inIframe: boolean;
  challenge: { detected: boolean; evidence: string[] };
  formCount: number;
  customControls: number;
  fieldCount: number;
  /** Per-kind tally — the shape Phase 3's field mapping has to cover. */
  kinds: Record<string, number>;
  attempts: {
    name: string;
    label: string;
    type: string;
    required: boolean;
    kind: FieldKind;
    action: FillAttempt['action'];
    detail: string;
  }[];
  screenshot: string | null;
  /**
   * Approximate, from Content-Length headers — chunked responses report nothing, so this
   * undercounts. Still the first real number for the proxy-bandwidth question
   * (docs/MVP.md §8, item 2).
   */
  network: { requests: number; approxKb: number };
  verdict: Verdict;
  error: string | null;
}

interface ProbeReport {
  label: string;
  ranAt: string;
  egressIp: string | null;
  userAgent: string | null;
  headless: boolean;
  proxyConfigured: boolean;
  jobs: JobProbe[];
}

function parseCliArgs(): {
  count: number;
  company: string | null;
  job: string | null;
  label: string;
  headed: boolean;
  skipIp: boolean;
} {
  const { values } = parseArgs({
    options: {
      count: { type: 'string', default: '3' },
      company: { type: 'string' },
      job: { type: 'string' },
      label: { type: 'string', default: 'local' },
      headed: { type: 'boolean', default: false },
      'skip-ip': { type: 'boolean', default: false },
    },
  });

  const count = Number(values.count);
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`--count must be a positive integer, got "${values.count}"`);
  }

  return {
    count,
    company: values.company ?? null,
    job: values.job ?? null,
    label: values.label ?? 'local',
    headed: values.headed === true,
    skipIp: values['skip-ip'] === true,
  };
}

async function loadGreenhouseCorpus(): Promise<Job[]> {
  // This Phase 0 probe's original scope was Greenhouse only — kept that way rather than
  // widened to Ashby, since it's a one-off IP/challenge diagnostic, not part of the live
  // pipeline (that's `loadCorpus` in discovery/corpus.ts).
  const jobs = (await loadFullCorpus()).filter((j) => j.platform === 'greenhouse');
  if (jobs.length === 0) throw new Error('No Greenhouse postings found. Run `npm run probe:greenhouse` first.');
  return jobs;
}

/**
 * Deterministic selection: one posting per company, companies in alphabetical order.
 *
 * Spreading across companies matters more than volume — bot protection is configured
 * per board, so three companies tell you more than three roles at one company. And the
 * ordering must be stable so the VPS run probes exactly the same postings.
 */
function pickJobs(jobs: Job[], count: number, company: string | null, job: string | null): Job[] {
  if (job !== null) {
    const matches = jobs.filter((j) => j.id === job || j.id.endsWith(`:${job}`));
    if (matches.length === 0) throw new Error(`No posting in the corpus matches --job "${job}"`);
    return matches.slice(0, 1);
  }

  const pool = company === null ? jobs : jobs.filter((j) => j.companySlug === company);
  if (pool.length === 0) throw new Error(`No postings in the corpus for --company "${company}"`);
  if (company !== null) return pool.slice(0, count);

  const byCompany = new Map<string, Job[]>();
  for (const j of pool) {
    const list = byCompany.get(j.companySlug);
    if (list) list.push(j);
    else byCompany.set(j.companySlug, [j]);
  }

  const slugs = [...byCompany.keys()].sort();
  const picked: Job[] = [];
  for (let round = 0; picked.length < count && round < 50; round++) {
    for (const slug of slugs) {
      const candidate = byCompany.get(slug)?.[round];
      if (candidate) picked.push(candidate);
      if (picked.length === count) break;
    }
  }
  return picked;
}

function buildLaunchOptions(headless: boolean): LaunchOptions {
  const options: LaunchOptions = { headless };

  const server = process.env['PROXY_SERVER'];
  if (server) {
    const username = process.env['PROXY_USERNAME'];
    const password = process.env['PROXY_PASSWORD'];
    options.proxy = username
      ? { server, username, password: password ?? '' }
      : { server };
  }

  return options;
}

/**
 * Reads the egress IP *through the browser*, not with Node's fetch.
 *
 * They differ: PROXY_SERVER applies to the browser only. Asking Node would report this
 * machine's IP and quietly convince you the proxy was working when it wasn't.
 */
async function probeEgressIp(browser: Browser): Promise<string | null> {
  const context = await browser.newContext();
  try {
    await installEvaluateShim(context);
    const page = await context.newPage();
    await page.goto('https://api.ipify.org?format=json', { timeout: 15_000 });
    const body = await page.evaluate(() => document.body.textContent ?? '');
    return (JSON.parse(body) as { ip?: string }).ip ?? null;
  } catch {
    return null;
  } finally {
    await context.close();
  }
}

async function detectChallenge(page: Page): Promise<{ detected: boolean; evidence: string[] }> {
  const evidence: string[] = [];

  const { title, text } = await page.evaluate(() => ({
    title: document.title,
    text: (document.body?.innerText ?? '').slice(0, 4_000),
  }));

  for (const pattern of CHALLENGE_TEXT) {
    if (pattern.test(title)) evidence.push(`title matches ${pattern.source}`);
    else if (pattern.test(text)) evidence.push(`body text matches ${pattern.source}`);
  }

  for (const selector of CHALLENGE_SELECTORS) {
    if ((await page.locator(selector).count()) > 0) evidence.push(`element present: ${selector}`);
  }

  return { detected: evidence.length > 0, evidence };
}

async function probeOne(browser: Browser, job: Job): Promise<JobProbe> {
  const safeName = job.id.replace(/[^a-z0-9._-]/gi, '-');
  const screenshotPath = `${OUTPUT_DIR}/${safeName}.png`;

  const probe: JobProbe = {
    jobId: job.id,
    company: job.companyName,
    title: job.title,
    applyUrl: job.applyUrl,
    finalUrl: null,
    httpStatus: null,
    loadMs: 0,
    inIframe: false,
    challenge: { detected: false, evidence: [] },
    formCount: 0,
    customControls: 0,
    fieldCount: 0,
    kinds: {},
    attempts: [],
    screenshot: null,
    network: { requests: 0, approxKb: 0 },
    verdict: 'error',
    error: null,
  };

  // Fresh context per posting: no cookie or session carry-over, so each board is
  // judged on its own.
  const context = await browser.newContext({
    viewport: { width: 1_280, height: 900 },
    locale: 'en-US',
  });

  try {
    await installEvaluateShim(context);
    const page = await context.newPage();

    let bytes = 0;
    page.on('response', (response) => {
      probe.network.requests += 1;
      const length = Number(response.headers()['content-length']);
      if (Number.isFinite(length) && length > 0) bytes += length;
    });

    const started = Date.now();
    const response = await page.goto(job.applyUrl, {
      timeout: NAV_TIMEOUT_MS,
      waitUntil: 'domcontentloaded',
    });
    probe.loadMs = Date.now() - started;
    probe.httpStatus = response?.status() ?? null;
    probe.finalUrl = page.url();

    // Greenhouse's form is React-rendered; DOMContentLoaded fires before the inputs exist.
    await page
      .locator('input, select, textarea')
      .first()
      .waitFor({ state: 'attached', timeout: 15_000 })
      .catch(() => undefined);

    probe.challenge = await detectChallenge(page);

    const { root, inIframe } = resolveFormRoot(page);
    probe.inIframe = inIframe;

    const snapshot = await introspectForm(root);
    probe.formCount = snapshot.formCount;
    probe.customControls = snapshot.customControls;
    probe.fieldCount = snapshot.fields.length;

    for (const field of snapshot.fields) {
      const kind = classifyField(field);
      probe.kinds[kind] = (probe.kinds[kind] ?? 0) + 1;
    }

    const attempts = await fillTextFields(root, snapshot.fields, TEST_VALUES);
    probe.attempts = attempts.map((a) => ({
      name: a.field.name || a.field.id,
      label: a.field.label,
      type: a.field.type,
      required: a.field.required,
      kind: a.kind,
      action: a.action,
      detail: a.detail,
    }));

    await page.screenshot({ path: screenshotPath, fullPage: true });
    probe.screenshot = screenshotPath;
    probe.network.approxKb = Math.round(bytes / 1024);

    probe.verdict = probe.challenge.detected
      ? 'challenged'
      : snapshot.fields.length === 0
        ? 'no-form'
        : 'ok';
  } catch (error) {
    probe.error = (error as Error).message.split('\n')[0] ?? String(error);
    probe.verdict = 'error';
  } finally {
    await context.close();
  }

  return probe;
}

function printJob(probe: JobProbe): void {
  const marks: Record<Verdict, string> = {
    ok: 'OK   ',
    challenged: 'BLOCK',
    'no-form': 'EMPTY',
    error: 'ERROR',
  };
  console.log(`  ${marks[probe.verdict]} ${probe.company} — ${probe.title}`);
  console.log(`        ${probe.applyUrl}`);

  if (probe.error) {
    console.log(`        ${probe.error}`);
    return;
  }

  const filled = probe.attempts.filter((a) => a.action === 'filled').length;
  const failed = probe.attempts.filter((a) => a.action === 'failed').length;
  const skipped = probe.attempts.filter((a) => a.action === 'skipped').length;

  console.log(
    `        HTTP ${probe.httpStatus ?? '?'} in ${probe.loadMs}ms · ` +
      `${probe.fieldCount} fields · ${filled} filled, ${skipped} skipped, ${failed} failed · ` +
      `~${probe.network.approxKb}KB over ${probe.network.requests} requests`,
  );

  if (probe.inIframe) console.log(`        form is in an embedded iframe`);
  if (probe.customControls > 0) {
    console.log(`        ${probe.customControls} ARIA widgets — not fillable via fill()`);
  }
  for (const line of probe.challenge.evidence) console.log(`        challenge: ${line}`);

  const required = probe.attempts.filter((a) => a.required && a.action !== 'filled');
  for (const field of required.slice(0, 6)) {
    console.log(`        needs input: "${field.label || field.name}" (${field.kind}) — ${field.detail}`);
  }
  if (required.length > 6) console.log(`        ... and ${required.length - 6} more required fields`);
}

function printVerdict(report: ProbeReport): void {
  const counts = { ok: 0, challenged: 0, 'no-form': 0, error: 0 };
  for (const job of report.jobs) counts[job.verdict] += 1;

  console.log(`\n${'-'.repeat(72)}`);
  console.log(`Label       : ${report.label}`);
  console.log(`Egress IP   : ${report.egressIp ?? 'unknown'}${report.proxyConfigured ? ' (via proxy)' : ''}`);
  console.log(`User agent  : ${report.userAgent ?? 'unknown'}`);
  console.log(
    `Verdicts    : ${counts.ok} ok · ${counts.challenged} challenged · ` +
      `${counts['no-form']} no-form · ${counts.error} error`,
  );

  const reachable = report.jobs.filter((j) => j.verdict === 'ok');
  if (reachable.length > 0) {
    const avgKb = Math.round(
      reachable.reduce((sum, j) => sum + j.network.approxKb, 0) / reachable.length,
    );
    console.log(`Bandwidth   : ~${avgKb}KB per form load (undercounts; headers only)`);
  }

  if (report.userAgent?.includes('Headless') === true) {
    console.log(
      `\nNote: the UA advertises "Headless". If boards blocked this run, that string is the\n` +
        `first thing to rule out before concluding datacenter IPs are the problem.`,
    );
  }

  console.log('');
  if (counts.ok === report.jobs.length) {
    console.log(`All forms reachable and fillable from this IP.`);
    console.log(`Next: run the identical command on a datacenter VPS with --label vps and compare.`);
    console.log(`If the VPS matches, Phase 0 clears with no proxy needed for the MVP.`);
  } else if (counts.challenged > 0) {
    console.log(`Bot protection triggered on ${counts.challenged} board(s).`);
    console.log(`Do not build on top of this until you know whether a residential proxy fixes it.`);
    console.log(`Price the proxy before continuing — docs/MVP.md §4 and §8 item 2.`);
  } else {
    console.log(`No challenge detected, but forms did not render as expected.`);
    console.log(`Check the screenshots in ${OUTPUT_DIR}/ before drawing any conclusion —`);
    console.log(`an empty form is more often a selector or timing problem than a block.`);
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs();

  const jobs = pickJobs(await loadGreenhouseCorpus(), args.count, args.company, args.job);
  const headless = args.headed ? false : process.env['HEADLESS'] !== 'false';

  console.log(`Probing ${jobs.length} apply form(s), ${headless ? 'headless' : 'headed'}`);
  console.log(`Dry run — no form will be submitted\n`);

  await mkdir(OUTPUT_DIR, { recursive: true });
  const browser = await chromium.launch(buildLaunchOptions(headless));

  const report: ProbeReport = {
    label: args.label,
    ranAt: new Date().toISOString(),
    egressIp: args.skipIp ? null : await probeEgressIp(browser),
    userAgent: null,
    headless,
    proxyConfigured: Boolean(process.env['PROXY_SERVER']),
    jobs: [],
  };

  try {
    const context = await browser.newContext();
    await installEvaluateShim(context);
    const page = await context.newPage();
    report.userAgent = await page.evaluate(() => navigator.userAgent);
    await context.close();

    for (const [index, job] of jobs.entries()) {
      report.jobs.push(await probeOne(browser, job));
      printJob(report.jobs[report.jobs.length - 1]!);
      if (index < jobs.length - 1) await sleep(DELAY_BETWEEN_JOBS_MS);
    }
  } finally {
    await browser.close();
  }

  const reportPath = `${OUTPUT_DIR}/report-${args.label}.json`;
  await writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8');

  printVerdict(report);
  console.log(`\nReport     : ${reportPath}`);
  console.log(`Screenshots: ${OUTPUT_DIR}/`);
}

main().catch((error: unknown) => {
  console.error(`\nProbe failed: ${(error as Error).message}`);
  process.exitCode = 1;
});

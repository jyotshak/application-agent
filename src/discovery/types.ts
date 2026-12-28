/**
 * ATS-agnostic job shape.
 *
 * Every ATS adapter (Greenhouse, Lever, Ashby, ...) normalizes into `Job` so that
 * relevance scoring and the apply loop never branch on which ATS a posting came from.
 * Adapter-specific payloads stay in `raw` for debugging only — downstream code must
 * not read `raw`.
 */

import type { JobCategory } from './category.ts';
import type { Profile } from '../profile/schema.ts';

export type AtsPlatform =
  | 'greenhouse'
  | 'lever'
  | 'ashby'
  | 'workable'
  | 'smartrecruiters'
  | 'workday';

/**
 * How a posting can be applied to.
 * - `unattended`: form accepts an application with just an email. Greenhouse, Lever, Ashby.
 * - `account_required`: requires creating a per-company account (Workday-style).
 *   These are NEVER auto-applied — they queue for the user. See docs/MVP.md.
 */
export type ApplyMode = 'unattended' | 'account_required';

export interface Job {
  /** Stable ID, unique per platform. Format: `${platform}:${companySlug}:${platformJobId}` */
  id: string;
  platform: AtsPlatform;
  /** The company's slug on that ATS, e.g. "figma" in boards.greenhouse.io/figma */
  companySlug: string;
  /** Human-readable company name, from the registry (ATS APIs often omit it). */
  companyName: string;

  title: string;
  /** Raw location string as the ATS reports it, e.g. "San Francisco, CA; Remote - US" */
  locationRaw: string;
  /** Plain-text job description, HTML stripped and entities decoded. Fed to the model. */
  description: string;
  /** The public posting URL a human would visit. */
  url: string;
  /** The URL the apply form lives at (often the same as `url`). */
  applyUrl: string;

  departments: string[];
  offices: string[];
  /**
   * Assigned once, at fetch time, by `classifyCategory` (category.ts) — not recomputed
   * on every load. Persisted so a change to the classifier only takes effect on the next
   * refresh, not retroactively on data already written; see `refresh.ts` for how that
   * refresh happens.
   */
  category: JobCategory;
  applyMode: ApplyMode;
  /** ISO 8601. When the ATS last modified the posting. */
  updatedAt: string | null;
  /** When we fetched it. ISO 8601. */
  fetchedAt: string;

  /** Untouched adapter response. Debugging only — do not read downstream. */
  raw?: unknown;
}

/** A company in the registry, mapping a display name to its ATS location. */
export interface RegistryEntry {
  companyName: string;
  platform: AtsPlatform;
  /** The company's identifier on that platform. */
  slug: string;
  /** Freeform tags for filtering, e.g. ["fintech", "series-b"]. */
  tags?: string[];
  /**
   * A manually-curated tag, not a computed metric (MVP.md §6.5) — recognizable/notable
   * enough that a free-text answer to it plausibly gets real scrutiny, per the product
   * decision that mass-applying to a random startup doesn't warrant the same treatment.
   * Drives the free-text hold-for-review tiering; has no effect on anything else.
   */
  bigCo: boolean;
  /**
   * Workday only. Its boards aren't addressable by a single slug: a posting lives at
   * `{tenant}.{datacenter}.myworkdayjobs.com/wday/cxs/{tenant}/{board}/jobs`, where the
   * datacenter is an opaque `wd1`–`wd12` shard the company was assigned and `board` is a
   * per-company site name ("NVIDIAExternalCareerSite", "External_Career_Site"). None of
   * the three is derivable from the company name, so all three are curated here and
   * verified by `npm run probe:workday`, the same as any other slug.
   */
  workday?: { tenant: string; datacenter: string; board: string };
}

export interface FetchJobsResult {
  jobs: Job[];
  /** Total the ATS claims it has, when it reports one. */
  total: number | null;
  /** Non-fatal problems, e.g. individual postings that failed to normalize. */
  warnings: string[];
  /**
   * How many postings the adapter declined to fetch in full because they failed the
   * pre-fetch filter. Zero for adapters that hand over a whole board in one request and
   * have nothing to save by filtering early.
   */
  skippedByFilter?: number;
}

/**
 * Narrows a fetch *before* the postings are downloaded and written to the corpus, rather
 * than filtering them afterwards — user request (2026-07-31): "we dont need to fetch
 * 1000s of postings from a single company because obviously most of them will not be in
 * the selected country in the first place ... we should atleast have the country filter
 * before fetching and storing".
 *
 * Optional, and every adapter must work without it: Greenhouse and Ashby return a full
 * board (descriptions included) in a single request, so there is nothing to save by
 * narrowing, and the corpus they write stays profile-independent. It's the high-volume,
 * detail-fetch-per-posting platforms — Workday above all — where an unfiltered sweep is
 * thousands of requests to a free public API for postings on the wrong continent.
 *
 * Where an adapter can push a constraint to the ATS itself it must, rather than fetching
 * and discarding locally; that's the difference between not storing the data and not
 * transferring it. See `workday.ts` for what that looks like in practice.
 */
export interface FetchOptions {
  /** Whose preferences narrow the fetch. Country comes from `preferences.locations`. */
  profile?: Profile;
  /** Role categories worth fetching. Anything confidently outside them is skipped. */
  categories?: JobCategory[];
  /**
   * Hard ceiling on postings fetched per company, after filtering — a backstop against a
   * board that is genuinely enormous even once narrowed, so one company can't monopolize
   * a sweep. Adapters report hitting it as a warning rather than failing.
   */
  maxPostings?: number;
}

/** Every ATS adapter implements this. */
export interface AtsAdapter {
  readonly platform: AtsPlatform;
  /**
   * Fetch open postings for one company. Throws `AtsFetchError` on failure.
   * `options` narrows the fetch before anything is downloaded; omitting it fetches the
   * whole board, which is what the Greenhouse and Ashby probes have always done.
   */
  fetchJobs(entry: RegistryEntry, options?: FetchOptions): Promise<FetchJobsResult>;
}

export class AtsFetchError extends Error {
  constructor(
    message: string,
    readonly platform: AtsPlatform,
    readonly slug: string,
    readonly status?: number,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'AtsFetchError';
  }
}

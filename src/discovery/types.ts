/**
 * ATS-agnostic job shape.
 *
 * Every ATS adapter (Greenhouse, Lever, Ashby, ...) normalizes into `Job` so that
 * relevance scoring and the apply loop never branch on which ATS a posting came from.
 * Adapter-specific payloads stay in `raw` for debugging only — downstream code must
 * not read `raw`.
 */

import type { JobCategory } from './category.ts';

export type AtsPlatform =
  | 'greenhouse'
  | 'lever'
  | 'ashby'
  | 'workable'
  | 'smartrecruiters';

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
}

export interface FetchJobsResult {
  jobs: Job[];
  /** Total the ATS claims it has, when it reports one. */
  total: number | null;
  /** Non-fatal problems, e.g. individual postings that failed to normalize. */
  warnings: string[];
}

/** Every ATS adapter implements this. */
export interface AtsAdapter {
  readonly platform: AtsPlatform;
  /** Fetch all open postings for one company. Throws `AtsFetchError` on failure. */
  fetchJobs(entry: RegistryEntry): Promise<FetchJobsResult>;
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

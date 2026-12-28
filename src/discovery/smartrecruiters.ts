/**
 * SmartRecruiters job board adapter.
 *
 * Uses the public, unauthenticated Posting API:
 *   GET https://api.smartrecruiters.com/v1/companies/{slug}/postings?limit=100&offset=N
 *   GET https://api.smartrecruiters.com/v1/companies/{slug}/postings/{id}
 *
 * No API key, no scraping, no bot detection — verified live against Bosch (4,719
 * postings), Avery Dennison (429) and Ubisoft (279) on 2026-07-31.
 *
 * ## The country filter is a query parameter here
 *
 * Bosch alone posts 4,719 roles worldwide. `?country=in` cuts that to 556 and
 * `?country=us` to 273 — server-side, before a single posting crosses the wire, which is
 * the cheapest possible place for that filter to live. The parameter takes ISO 3166-1
 * alpha-2 codes, which is what `CountryProfile.iso2` exists to supply; several wanted
 * countries mean one paged sweep each, since the parameter is single-valued.
 *
 * Like Workday, the list response has no description, so each surviving posting costs one
 * more request. Unlike Workday, the list response *does* carry a structured `function`
 * ("Marketing", "Engineering") and a full location, so the category and location checks
 * both run on real fields rather than on a path segment.
 *
 * ## Unknown slugs answer 200, not 404
 *
 * `GET /companies/Bosch/postings` returns `{"totalFound": 0}` — a perfectly successful
 * response for a company that does not exist under that name (the real one is
 * `BoschGroup`). Six of ten guessed slugs failed this way during the initial probe. A
 * zero count here means "unverified slug" far more often than it means "no open roles",
 * which is why `probe:smartrecruiters` prints the count for every board and why nothing
 * reaches the registry without one.
 */

import { classifyCategory, DEFAULT_APPLY_CATEGORIES } from './category.ts';
import { htmlToText, truncate } from './html.ts';
import { getJson, HttpError, sleep } from './http.ts';
import { passesStubFilter } from '../relevance/prefilter.ts';
import { resolveWildcardCountries } from '../relevance/countries.ts';
import {
  AtsFetchError,
  type AtsAdapter,
  type FetchJobsResult,
  type FetchOptions,
  type Job,
  type RegistryEntry,
} from './types.ts';

const API_BASE = 'https://api.smartrecruiters.com/v1/companies';

/** Cap description length so downstream prompt sizes stay predictable. Matches greenhouse.ts. */
const MAX_DESCRIPTION_CHARS = 12_000;

/** The API's own maximum. Verified: `limit=100` returns 100. */
const PAGE_SIZE = 100;

/** Same backstop as Workday's, and for the same reason — see workday.ts. */
const DEFAULT_MAX_POSTINGS = 120;

/** Courtesy gap between per-posting detail fetches. Do not lower — see http.ts. */
const DELAY_BETWEEN_DETAILS_MS = 250;

interface SmartRecruitersLocation {
  city?: string;
  region?: string;
  /** ISO 3166-1 alpha-2, lowercase. */
  country?: string;
  remote?: boolean;
  fullLocation?: string;
}

interface SmartRecruitersListItem {
  id?: string;
  name?: string;
  location?: SmartRecruitersLocation;
  department?: { label?: string };
  function?: { id?: string; label?: string };
  experienceLevel?: { label?: string };
  releasedDate?: string;
}

interface SmartRecruitersListResponse {
  totalFound?: number;
  offset?: number;
  limit?: number;
  content?: SmartRecruitersListItem[];
}

interface SmartRecruitersSection {
  title?: string;
  text?: string;
}

interface SmartRecruitersDetail {
  id?: string;
  name?: string;
  postingUrl?: string;
  applyUrl?: string;
  releasedDate?: string;
  location?: SmartRecruitersLocation;
  department?: { label?: string };
  function?: { label?: string };
  jobAd?: {
    sections?: {
      companyDescription?: SmartRecruitersSection;
      jobDescription?: SmartRecruitersSection;
      qualifications?: SmartRecruitersSection;
      additionalInformation?: SmartRecruitersSection;
    };
  };
}

/** "Bengaluru, KA, India", falling back to whatever parts are present. */
function locationOf(location: SmartRecruitersLocation | undefined): string {
  if (!location) return '';
  const full = location.fullLocation?.trim();
  if (full) return full;
  return [location.city, location.region, location.country?.toUpperCase()]
    .map((p) => p?.trim())
    .filter(Boolean)
    .join(', ');
}

export class SmartRecruitersAdapter implements AtsAdapter {
  readonly platform = 'smartrecruiters' as const;

  async fetchJobs(entry: RegistryEntry, options: FetchOptions = {}): Promise<FetchJobsResult> {
    const categories = options.categories ?? DEFAULT_APPLY_CATEGORIES;
    const maxPostings = options.maxPostings ?? DEFAULT_MAX_POSTINGS;
    const profile = options.profile;
    const countries = profile ? resolveWildcardCountries(profile.preferences.locations) : [];

    const warnings: string[] = [];
    const jobs: Job[] = [];
    let skippedByFilter = 0;
    let total = 0;

    // One sweep per wanted country, because `?country=` is single-valued. No stated
    // country means one unfiltered sweep, which is what an unconfigured probe does.
    const countryCodes: (string | null)[] = countries.length > 0 ? countries.map((c) => c.iso2.toLowerCase()) : [null];
    const seen = new Set<string>();

    for (const code of countryCodes) {
      let offset = 0;
      for (;;) {
        const query = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
        if (code) query.set('country', code);
        const url = `${API_BASE}/${encodeURIComponent(entry.slug)}/postings?${query.toString()}`;

        let page: SmartRecruitersListResponse;
        try {
          page = await getJson<SmartRecruitersListResponse>(url);
        } catch (error) {
          if (offset === 0 && jobs.length === 0) throw this.fetchError(entry, error);
          warnings.push(`${entry.companyName}: page at offset ${offset} failed (${(error as Error).message}) — returning what was fetched`);
          break;
        }

        if (offset === 0) total += page.totalFound ?? 0;
        const content = page.content ?? [];
        if (content.length === 0) break;

        for (const item of content) {
          if (!item.id || seen.has(item.id)) continue;
          seen.add(item.id);

          const title = item.name?.trim();
          if (!title) {
            warnings.push(`${entry.companyName}: posting ${item.id} has no title, skipped`);
            continue;
          }

          // `function.label` is the structured role family — the same signal Workday's
          // job-family facet carries, and the reason an obviously-unrelated posting costs
          // zero detail requests here.
          const departments = [item.department?.label, item.function?.label]
            .map((d) => d?.trim())
            .filter((d): d is string => Boolean(d));

          if (
            profile &&
            !passesStubFilter({ title, locationRaw: locationOf(item.location), departments }, profile, categories, {
              // The API already applied the country constraint for this sweep.
              trustLocation: code !== null,
            })
          ) {
            skippedByFilter++;
            continue;
          }

          if (jobs.length >= maxPostings) {
            warnings.push(`${entry.companyName}: stopped at the ${maxPostings}-posting cap — raise maxPostings to fetch the rest`);
            return { jobs, total, warnings, skippedByFilter };
          }

          const job = await this.fetchDetail(entry, item, title, departments);
          if (typeof job === 'string') warnings.push(`${entry.companyName}: posting ${item.id} — ${job}`);
          else jobs.push(job);

          await sleep(DELAY_BETWEEN_DETAILS_MS);
        }

        offset += PAGE_SIZE;
        if (page.totalFound !== undefined && offset >= page.totalFound) break;
      }
    }

    return { jobs, total, warnings, skippedByFilter };
  }

  /** One posting in full, or a string describing why it couldn't be normalized. */
  private async fetchDetail(
    entry: RegistryEntry,
    item: SmartRecruitersListItem,
    title: string,
    departments: string[],
  ): Promise<Job | string> {
    let detail: SmartRecruitersDetail;
    try {
      detail = await getJson<SmartRecruitersDetail>(`${API_BASE}/${encodeURIComponent(entry.slug)}/postings/${item.id}`);
    } catch (error) {
      return `detail fetch failed (${(error as Error).message})`;
    }

    // The company boilerplate is deliberately left out: it is identical across every
    // posting at a company and would dominate the description without saying anything
    // about the role.
    const sections = detail.jobAd?.sections ?? {};
    const description = truncate(
      htmlToText(
        [sections.jobDescription?.text, sections.qualifications?.text, sections.additionalInformation?.text]
          .filter(Boolean)
          .join('\n\n'),
      ),
      MAX_DESCRIPTION_CHARS,
    );

    const locationRaw = locationOf(detail.location ?? item.location);
    const url = detail.postingUrl?.trim() || `https://jobs.smartrecruiters.com/${entry.slug}/${item.id}`;

    return {
      id: `smartrecruiters:${entry.slug}:${item.id}`,
      platform: this.platform,
      companySlug: entry.slug,
      companyName: entry.companyName,
      title: detail.name?.trim() || title,
      locationRaw,
      description,
      url,
      applyUrl: detail.applyUrl?.trim() || url,
      departments,
      offices: locationRaw ? [locationRaw] : [],
      category: classifyCategory({ departments, title: detail.name?.trim() || title }),
      // SmartRecruiters hosts a single-page form that accepts an application without an
      // account, the same shape as Greenhouse and Ashby.
      applyMode: 'unattended',
      updatedAt: detail.releasedDate ?? item.releasedDate ?? null,
      fetchedAt: new Date().toISOString(),
      raw: detail,
    };
  }

  private fetchError(entry: RegistryEntry, error: unknown): AtsFetchError {
    const status = error instanceof HttpError ? error.status : undefined;
    const detail =
      status === 404
        ? `no SmartRecruiters company at slug "${entry.slug}"`
        : (error as Error).message;
    return new AtsFetchError(`SmartRecruiters fetch failed for ${entry.companyName}: ${detail}`, this.platform, entry.slug, status, error);
  }
}

export const smartRecruitersAdapter = new SmartRecruitersAdapter();

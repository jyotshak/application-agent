/**
 * Lever job board adapter.
 *
 * Uses the public, unauthenticated postings API:
 *   https://api.lever.co/v0/postings/{slug}?mode=json
 *
 * No API key, no scraping, no bot detection — verified live against Palantir (302
 * postings), Binance (294), Spotify (105), Tala and Kavak on 2026-07-31.
 *
 * The friendliest of the three ATSes added that day: one request returns the entire
 * board *with* `descriptionPlain` already stripped of HTML, exactly like Ashby. There is
 * no detail fetch and therefore no N+1 problem, so `FetchOptions` here narrows what gets
 * **stored**, not what gets transferred — see the note on `fetchJobs`.
 *
 * Watch out for the silent-empty failure mode: an unknown slug 404s (good), but a slug
 * belonging to a company with no open roles returns `200` and `[]`, which is
 * indistinguishable from a board that has been emptied. `kraken` did exactly that during
 * the slug hunt. A zero count is a reason to re-check the slug, not to trust it.
 */

import { classifyCategory, DEFAULT_APPLY_CATEGORIES } from './category.ts';
import { truncate } from './html.ts';
import { getJson, HttpError } from './http.ts';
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

const API_BASE = 'https://api.lever.co/v0/postings';

/** Cap description length so downstream prompt sizes stay predictable. Matches greenhouse.ts. */
const MAX_DESCRIPTION_CHARS = 12_000;

interface LeverCategories {
  commitment?: string;
  location?: string;
  team?: string;
  department?: string;
  allLocations?: string[];
}

interface LeverPosting {
  id?: string;
  /** Lever calls the title `text`. */
  text?: string;
  categories?: LeverCategories;
  /** ISO 3166-1 alpha-2, e.g. "GB". The primary office only. */
  country?: string;
  workplaceType?: string;
  createdAt?: number;
  descriptionPlain?: string;
  additionalPlain?: string;
  hostedUrl?: string;
  applyUrl?: string;
}

export class LeverAdapter implements AtsAdapter {
  readonly platform = 'lever' as const;

  /**
   * `options.profile` narrows what is written to the corpus, not what is downloaded —
   * the whole board arrives in a single request either way, so unlike Workday there is
   * nothing to save by filtering earlier. It is still worth doing: it keeps the corpus
   * from filling with postings on other continents that the scoring-time pre-filter would
   * only throw away again. Omit it and the full board is returned, unchanged.
   */
  async fetchJobs(entry: RegistryEntry, options: FetchOptions = {}): Promise<FetchJobsResult> {
    const url = `${API_BASE}/${encodeURIComponent(entry.slug)}?mode=json`;
    const categories = options.categories ?? DEFAULT_APPLY_CATEGORIES;
    const profile = options.profile;
    const wantedCountries = profile ? resolveWildcardCountries(profile.preferences.locations) : [];

    let payload: LeverPosting[];
    try {
      payload = await getJson<LeverPosting[]>(url);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : undefined;
      const detail =
        status === 404
          ? `no Lever board at slug "${entry.slug}" (wrong slug, or the company moved ATS)`
          : (error as Error).message;
      throw new AtsFetchError(`Lever fetch failed for ${entry.companyName}: ${detail}`, this.platform, entry.slug, status, error);
    }

    const warnings: string[] = [];
    const jobs: Job[] = [];
    const fetchedAt = new Date().toISOString();
    let skippedByFilter = 0;

    for (const raw of payload) {
      if (!raw.id) {
        warnings.push(`${entry.companyName}: posting with no id, skipped`);
        continue;
      }
      const title = raw.text?.trim();
      if (!title) {
        warnings.push(`${entry.companyName}: posting ${raw.id} has no title, skipped`);
        continue;
      }

      // `allLocations` over `location`: a posting open in several offices names only one
      // in `location`, and it isn't reliably the one the user cares about — the same trap
      // documented at length in workday.ts.
      const allLocations = raw.categories?.allLocations ?? [];
      const locationRaw = allLocations.length > 0 ? allLocations.join('; ') : (raw.categories?.location?.trim() ?? '');
      const departments = [raw.categories?.team, raw.categories?.department]
        .map((d) => d?.trim())
        .filter((d): d is string => Boolean(d));

      if (profile && !passesStubFilter({ title, locationRaw, departments }, profile, categories)) {
        skippedByFilter++;
        continue;
      }

      // Lever's own `country` is ISO-2 and covers the case where a location string names a
      // city this project's country table doesn't list. Only ever used to *admit* a
      // posting the location check already passed — never to reject one, since it reports
      // a single primary office for a posting that may be open in several countries.
      if (profile && wantedCountries.length > 0 && !locationRaw && raw.country) {
        if (!wantedCountries.some((c) => c.iso2.toLowerCase() === raw.country?.toLowerCase())) {
          skippedByFilter++;
          continue;
        }
      }

      const description = raw.descriptionPlain
        ? truncate([raw.descriptionPlain, raw.additionalPlain].filter(Boolean).join('\n\n'), MAX_DESCRIPTION_CHARS)
        : '';
      if (!description) warnings.push(`${entry.companyName}: posting ${raw.id} ("${title}") has no description`);

      const hosted = raw.hostedUrl?.trim() || `https://jobs.lever.co/${entry.slug}/${raw.id}`;

      jobs.push({
        id: `lever:${entry.slug}:${raw.id}`,
        platform: this.platform,
        companySlug: entry.slug,
        companyName: entry.companyName,
        title,
        locationRaw,
        description,
        url: hosted,
        applyUrl: raw.applyUrl?.trim() || `${hosted}/apply`,
        departments,
        offices: allLocations,
        category: classifyCategory({ departments, title }),
        // Lever's hosted form takes an application with just a name, email and resume —
        // the same single-page shape Greenhouse and Ashby use.
        applyMode: 'unattended',
        updatedAt: raw.createdAt ? new Date(raw.createdAt).toISOString() : null,
        fetchedAt,
        raw,
      });
    }

    return { jobs, total: payload.length, warnings, skippedByFilter };
  }
}

export const leverAdapter = new LeverAdapter();

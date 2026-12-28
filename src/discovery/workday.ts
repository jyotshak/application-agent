/**
 * Workday job board adapter — discovery only.
 *
 * Uses the public, unauthenticated career-site API that every Workday tenant serves:
 *   POST https://{tenant}.{dc}.myworkdayjobs.com/wday/cxs/{tenant}/{board}/jobs
 *   GET  https://{tenant}.{dc}.myworkdayjobs.com/wday/cxs/{tenant}/{board}{externalPath}
 *
 * No API key, no scraping, no bot detection — verified live against NVIDIA, Salesforce
 * and Adobe on 2026-07-31. This is what closes the big-company gap documented in MVP.md
 * §9.9: the companies missing from the corpus were never on bespoke career pages, they
 * were on other multi-tenant ATSes, and Workday is by far the largest of them.
 *
 * ## Why this one can't just fetch the board
 *
 * Greenhouse and Ashby hand over an entire board, descriptions included, in one request.
 * Workday's list response gives a title, a path, and a location *summary* that is often
 * the literal string "4 Locations" — the description costs one more request per posting.
 * NVIDIA alone posts 2,000 roles, so an unfiltered sweep is 2,000 requests to a free
 * public endpoint, for a corpus that is mostly the wrong country and the wrong role.
 * That collides directly with the good-citizen rule in http.ts's header.
 *
 * So the filter runs *before* the fetch, in three stages, cheapest first:
 *
 *  1. **Server-side, via facets.** The list response advertises a `locationHierarchy1`
 *     facet whose values are spelled-out country names, and a `jobFamilyGroup` facet
 *     whose values are role families ("Engineering", "Marketing", "Human Resources").
 *     Both are matched by *descriptor* — the ids are per-tenant GUIDs and mean nothing
 *     across companies — and sent back as `appliedFacets`, so the ATS does the filtering
 *     and the wrong postings are never transferred at all. Measured on NVIDIA: 2,000
 *     postings become 187 for an India-based software candidate.
 *  2. **Client-side, on the stub.** Whatever the facets couldn't express, judged from
 *     title and path (see `stubLocation`). Free — the stub is already in hand.
 *  3. **Detail fetch, survivors only.** One request each, with a courtesy delay.
 *
 * Nothing here is US- or India-specific: stage 1 matches facet descriptors against
 * `COUNTRY_PROFILES` in relevance/countries.ts, so adding a country there is all it takes.
 *
 * ## Discovery only, deliberately
 *
 * Every posting is `applyMode: 'account_required'`. Workday makes applicants create a
 * per-company account and walks them through a multi-page wizard — per explicit user
 * instruction (2026-07-31): "most of the big companies have their own flow, so we dont
 * need auto input for them as it would add further complications ... for now just showing
 * them and apply to open tab is enough." `prepareOneJob` honours that by opening the tab
 * and filling nothing.
 */

import { classifyCategory, DEFAULT_APPLY_CATEGORIES, type JobCategory } from './category.ts';
import { htmlToText, truncate } from './html.ts';
import { getJson, HttpError, postJson, sleep } from './http.ts';
import { passesCategoryFilter, passesStubFilter } from '../relevance/prefilter.ts';
import { resolveWildcardCountries, type CountryProfile } from '../relevance/countries.ts';
import {
  AtsFetchError,
  type AtsAdapter,
  type FetchJobsResult,
  type FetchOptions,
  type Job,
  type RegistryEntry,
} from './types.ts';

/** Cap description length so downstream prompt sizes stay predictable. Matches greenhouse.ts. */
const MAX_DESCRIPTION_CHARS = 12_000;

/**
 * Workday's own page size. Not a tuning knob: anything above 20 is rejected with a 400
 * (verified — 50 and 100 both fail), so this is the ceiling the API imposes.
 */
const PAGE_SIZE = 20;

/**
 * Postings fetched in full per company when the caller doesn't say otherwise. A backstop,
 * not the primary control — stages 1 and 2 above are what actually keep the number sane.
 * This exists so that a board which is still enormous *after* filtering can't quietly
 * turn into a four-figure request count; hitting it is reported as a warning.
 */
const DEFAULT_MAX_POSTINGS = 120;

/** Courtesy gap between per-posting detail fetches. Do not lower — see http.ts. */
const DELAY_BETWEEN_DETAILS_MS = 250;

interface WorkdayFacetValue {
  id?: string;
  descriptor?: string;
  count?: number;
}

interface WorkdayFacet {
  facetParameter?: string;
  descriptor?: string;
  values?: (WorkdayFacetValue & { facetParameter?: string; values?: WorkdayFacetValue[] })[];
}

interface WorkdayStub {
  title?: string;
  /** e.g. "/job/India-Bengaluru/SOC-Design-Engineer_JR2022433" — appended to the API base for the detail fetch. */
  externalPath?: string;
  /** Either a real location ("India, Bengaluru") or a useless summary ("4 Locations"). */
  locationsText?: string;
  postedOn?: string;
  bulletFields?: string[];
}

interface WorkdayListResponse {
  total?: number;
  jobPostings?: WorkdayStub[];
  facets?: WorkdayFacet[];
}

interface WorkdayDetailResponse {
  jobPostingInfo?: {
    id?: string;
    title?: string;
    jobDescription?: string;
    /** The *primary* office only. A multi-country requisition names one here — see `additionalLocations`. */
    location?: string;
    /** The other offices the same requisition is open in. Absent for single-location postings. */
    additionalLocations?: string[];
    postedOn?: string;
    startDate?: string;
    timeType?: string;
    jobReqId?: string;
    country?: { descriptor?: string; id?: string };
    externalUrl?: string;
    canApply?: boolean;
    posted?: boolean;
  };
}

function apiBase(entry: RegistryEntry): string {
  const board = entry.workday;
  if (!board) {
    throw new AtsFetchError(
      `${entry.companyName} is registered as Workday but has no { tenant, datacenter, board } — a Workday board isn't addressable by slug alone, see RegistryEntry.workday`,
      'workday',
      entry.slug,
    );
  }
  return `https://${board.tenant}.${board.datacenter}.myworkdayjobs.com/wday/cxs/${board.tenant}/${board.board}`;
}

/**
 * Flattens the facet list. Workday nests the location facets one level deeper than the
 * rest, inside a `locationMainGroup` wrapper whose own `values` are themselves facets —
 * so a naive scan of the top level finds `jobFamilyGroup` but never `locationHierarchy1`.
 */
function flattenFacets(facets: WorkdayFacet[]): WorkdayFacet[] {
  const flat: WorkdayFacet[] = [];
  for (const facet of facets) {
    const isGroup = (facet.values ?? []).some((v) => v.facetParameter);
    if (isGroup) flat.push(...((facet.values ?? []) as WorkdayFacet[]));
    else flat.push(facet);
  }
  return flat;
}

/**
 * Facet ids for the countries the user wants — found by looking for a facet whose values
 * *are* country names, not by looking for a facet with a known name.
 *
 * There is no standard parameter for this. Across six live boards the country facet was
 * called `locationHierarchy1` (NVIDIA), `locationCountry` (Adobe, Autodesk),
 * `Location_Country` (eBay, HP), and — at Salesforce — a bespoke reporting field named
 * `CF_-_REC_-_LRV_-_Job_Posting_Anchor_-_Country_from_Job_Posting_Location_Extended`.
 * Matching on the parameter name would have worked for exactly one company. The *values*,
 * on the other hand, are consistently spelled-out country names, so that's what's matched.
 *
 * Equality, never substring: PayPal's `locations` facet holds "Bangalore, Karnataka,
 * India", and treating that as a country facet would apply a city-level filter while
 * believing it had applied a country-level one. The facet with the most exact matches
 * wins, so a genuine country facet beats an incidental one.
 */
function countryFacetIds(facets: WorkdayFacet[], countries: CountryProfile[]): { parameter: string; ids: string[] } | null {
  if (countries.length === 0) return null;
  const wanted = new Set(countries.flatMap((c) => [c.name.toLowerCase(), ...c.aliases]));

  let best: { parameter: string; ids: string[] } | null = null;
  for (const facet of facets) {
    if (!facet.facetParameter) continue;
    const ids = (facet.values ?? [])
      .filter((v) => v.id && v.descriptor && wanted.has(v.descriptor.trim().toLowerCase()))
      .map((v) => v.id as string);
    if (ids.length > 0 && (best === null || ids.length > best.ids.length)) {
      best = { parameter: facet.facetParameter, ids };
    }
  }
  return best;
}

/**
 * Facet ids for every job family that *isn't* confidently the wrong kind of role.
 *
 * Returns `null` — meaning "send no family facet at all" — when nothing would be excluded
 * or when everything would be. Sending a facet listing all families is a no-op that just
 * makes the request depend on the list being complete, and sending one that excludes
 * every family would return an empty board because a tenant happened to name its
 * families in a way the classifier doesn't recognize. Neither is worth the risk of
 * silently fetching nothing.
 */
function jobFamilyFacetIds(facets: WorkdayFacet[], categories: JobCategory[]): string[] | null {
  const facet = facets.find((f) => f.facetParameter === 'jobFamilyGroup');
  if (!facet) return null;
  const all = (facet.values ?? []).filter((v) => v.id && v.descriptor);
  // A family name is a role label and nothing else — no location, no seniority — so the
  // category check is the only one of the pre-fetch checks that can say anything about it.
  const kept = all.filter((v) =>
    passesCategoryFilter({ title: '', locationRaw: '', departments: [v.descriptor as string] }, categories),
  );
  if (kept.length === 0 || kept.length === all.length) return null;
  return kept.map((v) => v.id as string);
}

/**
 * A usable location string for a stub whose `locationsText` is a summary like
 * "4 Locations". `externalPath` always encodes one real office — "/job/India-Bengaluru/…",
 * "/job/US-CA-Santa-Clara/…" — which is enough for the lenient country check, and is the
 * only location signal available before the detail fetch.
 */
function stubLocation(stub: WorkdayStub): string {
  const text = stub.locationsText?.trim() ?? '';
  if (text && !/^\d+\s+locations?$/i.test(text)) return text;
  const segment = stub.externalPath?.split('/')[2] ?? '';
  return segment.replace(/-/g, ' ').trim();
}

export class WorkdayAdapter implements AtsAdapter {
  readonly platform = 'workday' as const;

  async fetchJobs(entry: RegistryEntry, options: FetchOptions = {}): Promise<FetchJobsResult> {
    const base = apiBase(entry);
    const categories = options.categories ?? DEFAULT_APPLY_CATEGORIES;
    const maxPostings = options.maxPostings ?? DEFAULT_MAX_POSTINGS;
    const profile = options.profile;
    const countries = profile ? resolveWildcardCountries(profile.preferences.locations) : [];

    const warnings: string[] = [];
    const jobs: Job[] = [];
    let skippedByFilter = 0;

    // One cheap request to read the facets before committing to a paging strategy. Its
    // results are reused as page 1, so this costs nothing beyond the request itself.
    let first: WorkdayListResponse;
    try {
      first = await this.list(base, {}, 0);
    } catch (error) {
      throw this.fetchError(entry, error);
    }

    const facets = flattenFacets(first.facets ?? []);
    const countryFacet = countryFacetIds(facets, countries);
    const familyIds = jobFamilyFacetIds(facets, categories);
    const appliedFacets: Record<string, string[]> = {};
    if (countryFacet) appliedFacets[countryFacet.parameter] = countryFacet.ids;
    if (familyIds) appliedFacets['jobFamilyGroup'] = familyIds;

    if (countries.length > 0 && !countryFacet) {
      // Worth surfacing rather than silently falling back: it means either the board has
      // no postings in the user's country at all, or it names that country differently
      // from `COUNTRY_PROFILES` — and the two look identical from here. The client-side
      // stub check below still runs, so nothing wrong gets stored either way.
      warnings.push(
        `${entry.companyName}: no Workday facet names ${countries.map((c) => c.name).join('/')} — falling back to filtering stubs locally`,
      );
    }

    const serverFiltered = Object.keys(appliedFacets).length > 0;
    let page = first;
    if (serverFiltered) {
      try {
        page = await this.list(base, appliedFacets, 0);
      } catch (error) {
        throw this.fetchError(entry, error);
      }
    }
    const total = page.total ?? null;

    let offset = 0;
    while (page.jobPostings && page.jobPostings.length > 0) {
      for (const stub of page.jobPostings) {
        const title = stub.title?.trim();
        if (!title || !stub.externalPath) {
          warnings.push(`${entry.companyName}: list entry with no title or path, skipped`);
          continue;
        }

        if (
          profile &&
          !passesStubFilter({ title, locationRaw: stubLocation(stub) }, profile, categories, {
            // The ATS already applied the country constraint; re-deriving one office from
            // `externalPath` can only lose multi-office postings it already approved.
            trustLocation: countryFacet !== null,
          })
        ) {
          skippedByFilter++;
          continue;
        }

        if (jobs.length >= maxPostings) {
          warnings.push(
            `${entry.companyName}: stopped at the ${maxPostings}-posting cap — raise maxPostings to fetch the rest`,
          );
          return { jobs, total, warnings, skippedByFilter };
        }

        const job = await this.fetchDetail(entry, base, stub, title, countries, countryFacet !== null);
        if (job === 'wrong_country') skippedByFilter++;
        else if (typeof job === 'string') warnings.push(`${entry.companyName}: ${stub.externalPath} — ${job}`);
        else jobs.push(job);

        await sleep(DELAY_BETWEEN_DETAILS_MS);
      }

      offset += PAGE_SIZE;
      if (total !== null && offset >= total) break;
      try {
        page = await this.list(base, appliedFacets, offset);
      } catch (error) {
        // A page failing mid-sweep shouldn't discard the postings already collected.
        warnings.push(`${entry.companyName}: page at offset ${offset} failed (${(error as Error).message}) — returning what was fetched`);
        break;
      }
    }

    return { jobs, total, warnings, skippedByFilter };
  }

  private async list(base: string, appliedFacets: Record<string, string[]>, offset: number): Promise<WorkdayListResponse> {
    return postJson<WorkdayListResponse>(`${base}/jobs`, {
      appliedFacets,
      limit: PAGE_SIZE,
      offset,
      searchText: '',
    });
  }

  /**
   * One posting in full. Returns the `Job`, the sentinel `'wrong_country'`, or a string
   * describing why it couldn't be normalized — the caller turns the last into a warning
   * rather than failing the whole company over one bad posting.
   */
  private async fetchDetail(
    entry: RegistryEntry,
    base: string,
    stub: WorkdayStub,
    title: string,
    countries: CountryProfile[],
    serverFilteredByCountry: boolean,
  ): Promise<Job | 'wrong_country' | string> {
    let payload: WorkdayDetailResponse;
    try {
      payload = await getJson<WorkdayDetailResponse>(`${base}${stub.externalPath}`);
    } catch (error) {
      return `detail fetch failed (${(error as Error).message})`;
    }

    const info = payload.jobPostingInfo;
    if (!info) return 'detail response had no jobPostingInfo';

    const reqId = info.jobReqId?.trim() || stub.bulletFields?.[0]?.trim();
    if (!reqId) return 'posting has no jobReqId — no stable id available';

    // Workday has no per-posting department in this API, so the category is classified
    // from the title alone. Coarser than Greenhouse/Ashby, where a real department tree
    // is available; acceptable because the job-family facet has already excluded whole
    // unwanted families upstream.

    // Every office, not just the primary one, joined the way `Job.locationRaw` documents.
    // This is not cosmetic. A multi-country requisition reports a single `location`, and
    // it is frequently not the one the user's country facet matched on: HP's "ITC Data and
    // Reporting Expert" is returned by the India facet, is genuinely open in Bengaluru,
    // and says `location: "Tlaquepaque, Jalisco, Mexico"`. Storing only that would make
    // the scoring-time `preFilter` throw away the very posting the ATS just confirmed was
    // in the right country — fetched, stored, then silently dropped downstream.
    const offices = [info.location?.trim(), ...(info.additionalLocations ?? []).map((l) => l.trim())].filter(
      (l): l is string => Boolean(l),
    );
    const locationRaw = offices.join('; ') || stubLocation(stub);

    // Last line of defence, and free: this is the first point at which every office the
    // requisition names is known, rather than the one guessed from a path segment. Only
    // consulted when the ATS *didn't* filter server-side (PayPal's board publishes no
    // country facet) — a posting the facet already approved is in the right country by
    // definition, and re-judging it here could only overturn the ATS's own answer.
    if (!serverFilteredByCountry && countries.length > 0 && locationRaw) {
      const stated = info.country?.descriptor ?? '';
      const matches = countries.some(
        (c) => c.indicator.test(locationRaw) || c.name.toLowerCase() === stated.toLowerCase() || c.indicator.test(stated),
      );
      if (!matches) return 'wrong_country';
    }
    const url = info.externalUrl?.trim() || `${base.replace('/wday/cxs', '').replace(`/${entry.workday?.tenant}/`, '/')}${stub.externalPath}`;

    return {
      id: `workday:${entry.slug}:${reqId}`,
      platform: this.platform,
      companySlug: entry.slug,
      companyName: entry.companyName,
      title: info.title?.trim() || title,
      locationRaw,
      description: info.jobDescription ? truncate(htmlToText(info.jobDescription), MAX_DESCRIPTION_CHARS) : '',
      url,
      // Same page — but see the header: nothing auto-fills this one.
      applyUrl: url,
      departments: [],
      offices,
      category: classifyCategory({ departments: [], title: info.title?.trim() || title }),
      applyMode: 'account_required',
      updatedAt: info.startDate ?? null,
      fetchedAt: new Date().toISOString(),
      raw: payload,
    };
  }

  private fetchError(entry: RegistryEntry, error: unknown): AtsFetchError {
    if (error instanceof AtsFetchError) return error;
    const status = error instanceof HttpError ? error.status : undefined;
    const detail =
      status === 404
        ? `no Workday board at ${entry.workday?.tenant}.${entry.workday?.datacenter}/${entry.workday?.board} (wrong tenant, datacenter shard, or site name)`
        : (error as Error).message;
    return new AtsFetchError(`Workday fetch failed for ${entry.companyName}: ${detail}`, this.platform, entry.slug, status, error);
  }
}

export const workdayAdapter = new WorkdayAdapter();

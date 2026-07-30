/**
 * Ashby job board adapter.
 *
 * Uses the public, unauthenticated Job Board API:
 *   https://api.ashbyhq.com/posting-api/job-board/{slug}
 *
 * No API key, no scraping, no bot detection — verified against live boards (Notion,
 * Linear, Ramp, Vanta) on 2026-07-27. Unlike Greenhouse, Ashby returns `descriptionPlain`
 * directly, so no HTML stripping is needed.
 */

import { classifyCategory } from './category.ts';
import { truncate } from './html.ts';
import { getJson, HttpError } from './http.ts';
import {
  AtsFetchError,
  type AtsAdapter,
  type FetchJobsResult,
  type Job,
  type RegistryEntry,
} from './types.ts';

const API_BASE = 'https://api.ashbyhq.com/posting-api/job-board';

/** Cap description length so downstream prompt sizes stay predictable. Matches greenhouse.ts. */
const MAX_DESCRIPTION_CHARS = 12_000;

interface AshbySecondaryLocation {
  location?: string;
}

interface AshbyJob {
  id?: string;
  title?: string;
  department?: string;
  team?: string;
  location?: string;
  secondaryLocations?: AshbySecondaryLocation[];
  publishedAt?: string;
  isListed?: boolean;
  jobUrl?: string;
  applyUrl?: string;
  descriptionPlain?: string;
}

interface AshbyJobBoardResponse {
  jobs?: AshbyJob[];
}

export class AshbyAdapter implements AtsAdapter {
  readonly platform = 'ashby' as const;

  async fetchJobs(entry: RegistryEntry): Promise<FetchJobsResult> {
    const url = `${API_BASE}/${encodeURIComponent(entry.slug)}`;

    let payload: AshbyJobBoardResponse;
    try {
      payload = await getJson<AshbyJobBoardResponse>(url);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : undefined;
      const detail =
        status === 404
          ? `no Ashby board at slug "${entry.slug}" (wrong slug, or the company moved ATS)`
          : (error as Error).message;
      throw new AtsFetchError(
        `Ashby fetch failed for ${entry.companyName}: ${detail}`,
        this.platform,
        entry.slug,
        status,
        error,
      );
    }

    const warnings: string[] = [];
    const jobs: Job[] = [];
    const fetchedAt = new Date().toISOString();

    for (const raw of payload.jobs ?? []) {
      // Without an id there's no stable key and no apply URL — skip rather than
      // fabricate one, and surface it so a broken board is visible.
      if (!raw.id) {
        warnings.push(`${entry.companyName}: posting with no id, skipped`);
        continue;
      }

      // The board API can list postings not meant to be public-facing; skip them.
      if (raw.isListed === false) continue;

      const title = raw.title?.trim();
      if (!title) {
        warnings.push(`${entry.companyName}: posting ${raw.id} has no title, skipped`);
        continue;
      }

      const applyUrl = raw.applyUrl?.trim() || raw.jobUrl?.trim() || '';
      const url = raw.jobUrl?.trim() || applyUrl;
      if (!url) {
        warnings.push(`${entry.companyName}: posting ${raw.id} ("${title}") has no URL, skipped`);
        continue;
      }

      const description = raw.descriptionPlain ? truncate(raw.descriptionPlain.trim(), MAX_DESCRIPTION_CHARS) : '';
      if (!description) {
        // Not fatal, but relevance scoring will be poor — worth knowing about.
        warnings.push(`${entry.companyName}: posting ${raw.id} ("${title}") has no description`);
      }

      const locations = [raw.location, ...(raw.secondaryLocations ?? []).map((l) => l.location)]
        .map((l) => l?.trim())
        .filter((l): l is string => Boolean(l));

      const departments = [raw.department, raw.team]
        .map((d) => d?.trim())
        .filter((d): d is string => Boolean(d));

      jobs.push({
        id: `ashby:${entry.slug}:${raw.id}`,
        platform: this.platform,
        companySlug: entry.slug,
        companyName: entry.companyName,
        title,
        locationRaw: locations.join('; '),
        description,
        url,
        applyUrl,
        departments,
        offices: locations,
        category: classifyCategory({ departments, title }),
        applyMode: 'unattended',
        updatedAt: raw.publishedAt ?? null,
        fetchedAt,
        raw,
      });
    }

    return { jobs, total: null, warnings };
  }
}

export const ashbyAdapter = new AshbyAdapter();

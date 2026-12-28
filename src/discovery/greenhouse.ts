/**
 * Greenhouse job board adapter.
 *
 * Uses the public, unauthenticated Job Board API:
 *   https://boards-api.greenhouse.io/v1/boards/{slug}/jobs?content=true
 *
 * No API key, no scraping, no bot detection. `content=true` returns the full job
 * description inline, which avoids an extra request per posting.
 *
 * Greenhouse returns `content` as entity-escaped HTML — `htmlToText` handles that.
 */

import { classifyCategory } from './category.ts';
import { htmlToText, truncate } from './html.ts';
import { getJson, HttpError } from './http.ts';
import {
  AtsFetchError,
  type AtsAdapter,
  type FetchJobsResult,
  type Job,
  type RegistryEntry,
} from './types.ts';

const API_BASE = 'https://boards-api.greenhouse.io/v1/boards';

/** Cap description length so downstream prompt sizes stay predictable. */
const MAX_DESCRIPTION_CHARS = 12_000;

interface GreenhouseDepartment {
  id?: number;
  name?: string;
}

interface GreenhouseOffice {
  id?: number;
  name?: string;
  location?: string;
}

interface GreenhouseJob {
  id?: number;
  internal_job_id?: number;
  title?: string;
  updated_at?: string;
  requisition_id?: string | null;
  location?: { name?: string } | null;
  absolute_url?: string;
  content?: string;
  departments?: GreenhouseDepartment[];
  offices?: GreenhouseOffice[];
  metadata?: unknown;
}

interface GreenhouseJobsResponse {
  jobs?: GreenhouseJob[];
  meta?: { total?: number };
}

export class GreenhouseAdapter implements AtsAdapter {
  readonly platform = 'greenhouse' as const;

  async fetchJobs(entry: RegistryEntry): Promise<FetchJobsResult> {
    const url = `${API_BASE}/${encodeURIComponent(entry.slug)}/jobs?content=true`;

    let payload: GreenhouseJobsResponse;
    try {
      payload = await getJson<GreenhouseJobsResponse>(url);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : undefined;
      const detail =
        status === 404
          ? `no Greenhouse board at slug "${entry.slug}" (wrong slug, or the company moved ATS)`
          : (error as Error).message;
      throw new AtsFetchError(
        `Greenhouse fetch failed for ${entry.companyName}: ${detail}`,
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
      if (raw.id === undefined || raw.id === null) {
        warnings.push(`${entry.companyName}: posting with no id, skipped`);
        continue;
      }

      const title = raw.title?.trim();
      if (!title) {
        warnings.push(`${entry.companyName}: posting ${raw.id} has no title, skipped`);
        continue;
      }

      const url = raw.absolute_url?.trim() || `https://boards.greenhouse.io/${entry.slug}/jobs/${raw.id}`;
      const description = raw.content ? truncate(htmlToText(raw.content), MAX_DESCRIPTION_CHARS) : '';

      if (!description) {
        // Not fatal, but relevance scoring will be poor — worth knowing about.
        warnings.push(`${entry.companyName}: posting ${raw.id} ("${title}") has no description`);
      }

      const departments = (raw.departments ?? [])
        .map((d) => d.name?.trim())
        .filter((n): n is string => Boolean(n));

      jobs.push({
        id: `greenhouse:${entry.slug}:${raw.id}`,
        platform: this.platform,
        companySlug: entry.slug,
        companyName: entry.companyName,
        title,
        locationRaw: raw.location?.name?.trim() ?? '',
        description,
        url,
        // Greenhouse serves the apply form on the posting page itself.
        applyUrl: url,
        departments,
        offices: (raw.offices ?? [])
          .map((o) => o.name?.trim())
          .filter((n): n is string => Boolean(n)),
        category: classifyCategory({ departments, title }),
        applyMode: 'unattended',
        updatedAt: raw.updated_at ?? null,
        fetchedAt,
        raw,
      });
    }

    return { jobs, total: payload.meta?.total ?? null, warnings };
  }
}

export const greenhouseAdapter = new GreenhouseAdapter();

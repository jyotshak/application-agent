/**
 * Polite HTTP for public ATS APIs: identifies itself, times out, retries transient
 * failures with backoff, and honours `Retry-After`.
 *
 * These are free public endpoints run by companies that owe us nothing. Being a good
 * citizen here is what keeps the discovery layer viable — do not remove the delay or
 * the User-Agent.
 */

export const USER_AGENT =
  'application-agent/0.1 (job discovery; +https://github.com/jyotshak/application-agent)';

export interface GetJsonOptions {
  timeoutMs?: number;
  maxRetries?: number;
  /** Retries only. The first attempt is immediate. */
  baseDelayMs?: number;
}

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly url: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * GET a URL and parse JSON.
 *
 * Throws `HttpError` for non-2xx responses that are not worth retrying (e.g. 404 for
 * an unknown company slug) and after retries are exhausted for those that are.
 */
export async function getJson<T>(url: string, options: GetJsonOptions = {}): Promise<T> {
  return requestJson<T>('GET', url, undefined, options);
}

/**
 * POST a JSON body and parse the JSON response, with the same timeout, backoff and
 * `Retry-After` handling as `getJson`.
 *
 * Exists because not every public job-board API is a GET: Workday's takes its paging,
 * search text and facet selections in a POST body, and that body is exactly how the
 * country filter gets pushed server-side instead of being applied after the fact. The
 * verb differs; the good-citizen behaviour in this module's header does not.
 */
export async function postJson<T>(url: string, body: unknown, options: GetJsonOptions = {}): Promise<T> {
  return requestJson<T>('POST', url, body, options);
}

async function requestJson<T>(
  method: 'GET' | 'POST',
  url: string,
  body: unknown,
  options: GetJsonOptions = {},
): Promise<T> {
  const { timeoutMs = 15_000, maxRetries = 3, baseDelayMs = 500 } = options;

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      // Exponential backoff with jitter, so parallel workers don't retry in lockstep.
      const delay = baseDelayMs * 2 ** (attempt - 1) * (0.5 + Math.random());
      await sleep(delay);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        method,
        headers: {
          Accept: 'application/json',
          'User-Agent': USER_AGENT,
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
        redirect: 'follow',
      });

      if (!response.ok) {
        const error = new HttpError(`${method} ${url} -> ${response.status}`, response.status, url);
        if (!RETRYABLE_STATUS.has(response.status) || attempt === maxRetries) throw error;

        // Prefer the server's own guidance when it gives us one.
        const retryAfter = Number(response.headers.get('retry-after'));
        if (Number.isFinite(retryAfter) && retryAfter > 0) {
          await sleep(Math.min(retryAfter * 1000, 30_000));
        }
        lastError = error;
        continue;
      }

      // A 2xx is not a promise of JSON. Workday redirects its whole tenant to
      // `community.workday.com/maintenance-page` during its weekly service window, and
      // since we follow redirects that arrives here as a perfectly successful HTML page —
      // which `response.json()` then reports as `Unexpected token '<'`. That error names
      // neither the site nor the cause, and it turned a routine maintenance window into 23
      // identical unexplained adapter failures. Check the content type and say what
      // actually happened.
      const contentType = response.headers.get('content-type') ?? '';
      if (!contentType.includes('json')) {
        const landedOn = response.url && response.url !== url ? ` (redirected to ${response.url})` : '';
        const maintenance = /maintenance/i.test(response.url) ? ' — the ATS is in a scheduled maintenance window' : '';
        throw new HttpError(
          `${method} ${url} returned ${contentType || 'an unknown content type'}, not JSON${landedOn}${maintenance}`,
          response.status,
          url,
        );
      }

      return (await response.json()) as T;
    } catch (error) {
      // A non-retryable HttpError from above must propagate, not be swallowed as transient.
      if (error instanceof HttpError && !RETRYABLE_STATUS.has(error.status)) throw error;
      lastError = error;
      if (attempt === maxRetries) break;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`${method} ${url} failed: ${String(lastError)}`);
}

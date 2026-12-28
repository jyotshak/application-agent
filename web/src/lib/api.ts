/**
 * Typed client for the API server (src/server/). Ported from the retired Expo client
 * (Phase 7) — the response shapes and the SSE event unions are unchanged, since the server
 * didn't move. Three things had to change for the browser:
 *
 * 1. **The browser's native `fetch`, not `expo/fetch`.** That import only existed because
 *    React Native's built-in fetch doesn't expose a real `ReadableStream` on
 *    `response.body`, which the two SSE endpoints require. On the web it always has.
 * 2. **`import.meta.env.VITE_API_URL`**, not `process.env.EXPO_PUBLIC_API_URL`.
 * 3. **`intakeResume` takes a real `File`.** React Native's FormData accepted a
 *    `{uri, name, type}` object that is not a real `Blob`; a browser needs the actual File
 *    from an `<input type="file">`.
 */

import { readSSE } from './sse.ts';

const API_URL = import.meta.env['VITE_API_URL'] ?? 'http://localhost:8787';

export class ApiError extends Error {
  // Written out longhand rather than as constructor parameter properties: the Vite
  // scaffold sets `erasableSyntaxOnly`, which rejects any TypeScript that emits runtime
  // code, and parameter properties do.
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

/**
 * The 404 that means "this user has no profile row yet" — `GET /profile` returns one for
 * a token that has never run intake. Worth a named check rather than an inline
 * `status === 404`, because at that endpoint the 404 isn't a failure: it's the normal
 * first-run state, and the caller's correct response is to show onboarding.
 */
export function isMissingProfile(cause: unknown): boolean {
  return cause instanceof ApiError && cause.status === 404;
}

// ---- Response shapes (mirrors src/server/routes/* on the backend) ----

export interface Me {
  id: string;
  email: string;
}

export interface Profile {
  userId: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string | null;
  links: { linkedin: string | null; github: string | null; website: string | null };
  currentLocation: string | null;
  workAuthorization: { authorized: boolean | null; authorizedCountries: string[]; needsSponsorship: boolean | null };
  yearsOfExperience: number | null;
  education: { school: string; degree: string | null; field: string | null; graduationYear: number | null }[];
  workHistory: { company: string; title: string; startDate: string | null; endDate: string | null; highlights: string[] }[];
  eeo: {
    gender: string | null;
    race: string | null;
    raceDetail: string | null;
    veteranStatus: string | null;
    disabilityStatus: string | null;
    sexualOrientation: string | null;
  };
  salaryExpectation: string | null;
  willingToRelocate: boolean | null;
  securityClearance: { hasClearance: boolean | null; details: string | null };
  noticePeriod: string | null;
  preferences: { locations: string[]; remoteOk: boolean | null; targetRoles: string[] };
  resume: { filePath: string | null; fileName: string | null; uploadedAt: string | null };
  intakeCompletedAt: string | null;
  freeTextTier: 'full_auto' | 'hold_big' | 'hold_all';
  createdAt: string;
  updatedAt: string;
}

export interface IntakeStep {
  kind: 'slot' | 'seed' | 'done';
  id: string;
  label: string;
  question: string;
  /**
   * A fixed choice list to render as buttons instead of a text box, or null for free
   * text. Not cosmetic for `work_country`: the value only filters postings if it exactly
   * matches a name in the backend's country table, and a button can't produce one that
   * doesn't. Sending the button's own text as the reply is correct — the backend still
   * runs it through extraction either way.
   */
  options: string[] | null;
}

export interface IntakeAnswerResult {
  understood: boolean;
  clarification: string | null;
  next: IntakeStep;
}

export interface Candidate {
  score: number;
  rationale: string;
  scoredAt: string;
  job: { id: string; platform: string; companySlug: string; companyName: string; title: string; locationRaw: string; applyUrl: string };
}

export interface Receipt {
  id: string;
  jobId: string;
  companyName: string;
  jobTitle: string;
  applyUrl: string;
  /** `prepared` = a filled tab was opened for you. `submitted` is only ever set after you submitted it yourself. */
  status: 'prepared' | 'submitted' | 'dry_run' | 'escalated' | 'failed' | 'skipped';
  fields: { label: string; kind: string; action: 'filled' | 'skipped' | 'failed' | 'held'; detail: string }[];
  screenshotPath: string | null;
  failureReason: string | null;
  createdAt: string;
}

export interface Escalation {
  id: string;
  jobId: string;
  companyName: string;
  jobTitle: string;
  question: string;
  reason: string;
  status: 'open' | 'resolved' | 'skipped';
  resolution: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface CompanyFeedback {
  id: string;
  companySlug: string;
  companyName: string;
  sentiment: 'more' | 'less';
  note: string | null;
  createdAt: string;
}

export interface AnswerBankEntry {
  id: string;
  question: string;
  answer: string;
  tags: string[];
  source: 'intake' | 'escalation';
  /**
   * How this answer may be reused for a *different*, differently-worded question later —
   * see `AnswerBankEntrySchema` on the backend. Surfaced in the UI because it's the
   * difference between a wrong answer sitting still and a wrong answer spreading:
   * `generic_reusable` + `autoReuse` is what would have carried the fabricated
   * `Preferred Name → "Alex"` entry into every subsequent application.
   * `null` on entries predating the field; treated as `company_specific`.
   */
  category: 'factual' | 'generic_reusable' | 'company_specific' | null;
  /** Retrieval key for `factual` entries, e.g. `"visa_status"`. Null otherwise. */
  topic: string | null;
  /** Only meaningful for `generic_reusable` — whether it's applied without asking again. */
  autoReuse: boolean;
  createdAt: string;
  updatedAt: string;
}

/** A field left empty in a prepared tab — the user's checklist for that posting. */
export interface Gap {
  label: string;
  required: boolean;
  detail: string;
}

/** One event from the `POST /apply` SSE stream — mirrors `ApplyEvent` in apply-once.ts, plus the wrapper-level ones this client adds. */
export type ApplyEvent =
  | { type: 'started'; jobId: string; companyName: string; jobTitle: string; applyUrl: string; tabIndex: number }
  | { type: 'field'; jobId: string; label: string; kind: string; required: boolean; action: 'filled' | 'skipped' | 'failed' | 'held'; detail: string }
  | { type: 'summary'; jobId: string; filled: number; skipped: number; failed: number; held: number }
  | { type: 'result'; jobId: string; status: 'prepared' | 'failed' | 'skipped_duplicate'; message: string; gaps: Gap[] }
  | { type: 'error'; jobId: string; message: string }
  | { type: 'batch_done' };

export interface ScoredEvent {
  index: number;
  total: number;
  freshlyScored: boolean;
  score: number;
  rationale: string;
  job: { id: string; companyName: string; title: string };
}

export interface RefreshDoneEvent {
  corpusSize: number;
  preFilteredCount: number;
  /** Pre-filtered postings dropped because they were already applied to — never in `ranked`. */
  alreadyAppliedCount: number;
  /** Pre-filtered postings dropped because they were dismissed — never in `ranked`. */
  dismissedCount: number;
  alreadyCachedCount: number;
  freshlyScoredCount: number;
  ranked: { jobId: string; companyName: string; title: string; score: number; rationale: string; applyUrl: string }[];
}

/** One company being fetched from its ATS, streamed by `POST /corpus/refresh`. */
export interface CorpusCompanyEvent {
  platform: string;
  company: string;
  index: number;
  total: number;
  jobsSoFar: number;
}

/** One platform finished sweeping. `skipped` is non-null when nothing was fetched and why. */
export interface CorpusPlatformEvent {
  platform: string;
  totalJobs: number;
  skippedByFilter: number;
  companiesOk: number;
  companiesTried: number;
  companiesFailed: { company: string; slug: string; reason: string }[];
  softwareEngineering: number;
  skipped: string | null;
}

export interface CorpusDoneEvent {
  totalJobs: number;
  totalSkipped: number;
}

/**
 * Largest batch `POST /apply` accepts — mirrors `ApplySchema`'s `.max(25)` in
 * src/server/routes/apply.ts. Sending more is a 400, not a partial apply, so callers must
 * slice before sending; the leftovers stay candidates and come back on the next Go.
 */
export const MAX_APPLY_BATCH = 25;

// ---- Two-track job board ----

export type Track = 'dev' | 'ai_ml';

export interface TrackBoardRow {
  score: number;
  /** Before the location multiplier — "how good a role is this, ignoring where". */
  roleScore: number;
  components: { skillFit: number; roleFamilyFit: number; semanticFit: number; seniorityFit: number };
  locationTier: number;
  locationWeight: number;
  matchedSkills: string[];
  missingSkills: string[];
  rationale: string;
  job: { id: string; platform: string; companySlug: string; companyName: string; title: string; locationRaw: string; applyUrl: string };
}

export interface TrackBoard {
  track: Track;
  label: string;
  count: number;
  board: TrackBoardRow[];
}

/** What the resumes were distilled into — the "what am I being matched against" view. */
export interface MatchProfileView {
  track: Track;
  sources: string[];
  targetTitles: string[];
  coreSkills: string[];
  secondarySkills: string[];
  domains: string[];
  roleFamilies: string[];
  seniority: string;
  yearsOfExperience: number | null;
  summaryText: string;
  builtAt: string;
}

export interface SweepProgressEvent {
  phase: 'profiles' | 'filtering' | 'extracting' | 'scoring' | 'done';
  done: number;
  total: number;
  message?: string;
}

export interface SweepDoneEvent {
  corpusSize: number;
  passedPreFilter: number;
  extractedNow: number;
  reusedFromCache: number;
  deferred: number;
  failed: number;
  scoredPerTrack: Record<Track, number>;
  elapsedMs: number;
}


// ---- Client ----

let authToken: string | null = null;
/** Called at boot and on every token change (see `lib/auth.tsx`). */
export function setAuthToken(token: string | null): void {
  authToken = token;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (authToken) headers.set('Authorization', `Bearer ${authToken}`);
  if (init.body && !(init.body instanceof FormData)) headers.set('Content-Type', 'application/json');

  const response = await fetch(`${API_URL}${path}`, { ...init, headers });
  if (response.status === 204) return undefined as T;

  const isJson = response.headers.get('content-type')?.includes('application/json');
  const body = isJson ? await response.json() : await response.text();
  if (!response.ok) {
    const message =
      typeof body === 'object' && body && 'error' in body ? String((body as { error: unknown }).error) : `Request failed (${response.status})`;
    throw new ApiError(message, response.status, body);
  }
  return body as T;
}

async function requestSSE(path: string, body: unknown, onFrame: (event: string, data: string) => void): Promise<void> {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (authToken) headers.set('Authorization', `Bearer ${authToken}`);

  const response = await fetch(`${API_URL}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!response.ok || !response.body) {
    const text = await response.text().catch(() => '');
    throw new ApiError(`Request failed (${response.status})`, response.status, text);
  }
  await readSSE(response.body, (frame) => onFrame(frame.event, frame.data));
}

export const api = {
  me: () => request<Me>('/me'),

  getProfile: () => request<Profile>('/profile'),
  patchProfile: (patch: Partial<Profile>) => request<Profile>('/profile', { method: 'PATCH', body: JSON.stringify(patch) }),

  intakeNext: () => request<IntakeStep>('/intake/next'),
  intakeAnswer: (stepId: string, reply: string) =>
    request<IntakeAnswerResult>('/intake/answer', { method: 'POST', body: JSON.stringify({ stepId, reply }) }),
  intakeResume: (file: File) => {
    const form = new FormData();
    form.append('resume', file);
    return request<{ profile: Profile; extract: unknown }>('/intake/resume', { method: 'POST', body: form });
  },

  /**
   * Re-fetches every registered company's postings from the ATS boards themselves. Spends
   * no API budget but takes minutes — one request per company, plus one per posting on the
   * platforms that need a detail fetch. Distinct from `refreshCandidates`, which only
   * scores what this has already written to disk.
   */
  refreshCorpus: (
    onEvent: (event: 'company' | 'platform' | 'done', data: CorpusCompanyEvent | CorpusPlatformEvent | CorpusDoneEvent) => void,
  ) =>
    requestSSE('/corpus/refresh', {}, (event, data) =>
      onEvent(event as 'company' | 'platform' | 'done', JSON.parse(data)),
    ),

  getTrackBoard: (track: Track, limit = 100) => request<TrackBoard>(`/tracks/${track}?limit=${limit}`),
  getMatchProfile: (track: Track) => request<MatchProfileView>(`/tracks/${track}/profile`),
  /**
   * Runs the local sweep. Minutes rather than milliseconds on a cold corpus — GPU time
   * now, not API spend, but it still streams so the UI can show where it has got to.
   * A `failed` frame carries a readable message (Ollama being down is the common one)
   * rather than dropping the stream and surfacing as a bare network error.
   */
  refreshTracks: (
    options: { rebuildProfiles?: boolean; maxExtractions?: number },
    onEvent: (event: 'progress' | 'done' | 'failed', data: SweepProgressEvent | SweepDoneEvent | { message: string }) => void,
  ) => requestSSE('/tracks/refresh', options, (event, data) => onEvent(event as 'progress' | 'done' | 'failed', JSON.parse(data))),

  getCandidates: () => request<Candidate[]>('/candidates'),
  refreshCandidates: (
    options: { limit: number; threshold: number },
    onEvent: (event: 'scored' | 'done', data: ScoredEvent | RefreshDoneEvent) => void,
  ) => requestSSE('/candidates/refresh', options, (event, data) => onEvent(event as 'scored' | 'done', JSON.parse(data))),
  /** "Not interested" — the candidate stays out of `getCandidates` and future refreshes until `restoreCandidate`. */
  dismissCandidate: (jobId: string) => request<{ ok: true }>(`/candidates/${encodeURIComponent(jobId)}/dismiss`, { method: 'POST' }),
  restoreCandidate: (jobId: string) => request<{ ok: true }>(`/candidates/${encodeURIComponent(jobId)}/restore`, { method: 'POST' }),
  /** Manual override for when confirm.ts's automatic watcher misses a real submission. */
  markApplied: (jobId: string) => request<{ ok: true }>(`/candidates/${encodeURIComponent(jobId)}/mark-applied`, { method: 'POST' }),

  /** Fills each posting into a tab in the shared browser window. Never submits — that's the user's click. */
  apply: (jobIds: string[], onEvent: (event: ApplyEvent) => void) =>
    requestSSE('/apply', { jobIds }, (event, data) => {
      if (event === 'batch_done') onEvent({ type: 'batch_done' });
      else onEvent(JSON.parse(data));
    }),

  getReceipts: () => request<Receipt[]>('/receipts'),

  getEscalations: () => request<Escalation[]>('/escalations'),
  resolveEscalation: (id: string, resolution: string, saveAsAnswer: boolean, tags: string[] = []) =>
    request<Escalation>(`/escalations/${id}/resolve`, { method: 'POST', body: JSON.stringify({ resolution, saveAsAnswer, tags }) }),
  skipEscalation: (id: string) => request<Escalation>(`/escalations/${id}/skip`, { method: 'POST' }),

  getFeedback: () => request<CompanyFeedback[]>('/feedback'),
  addFeedback: (entry: { companySlug: string; companyName: string; sentiment: 'more' | 'less'; note?: string | null }) =>
    request<CompanyFeedback>('/feedback', { method: 'POST', body: JSON.stringify(entry) }),

  getAnswers: () => request<AnswerBankEntry[]>('/answers'),
  /** Creates a bucket. `answer` omitted means an empty one — a question awaiting an answer, never a generated one. */
  createAnswer: (entry: { question: string; answer?: string; tags?: string[] }) =>
    request<AnswerBankEntry>('/answers', { method: 'POST', body: JSON.stringify(entry) }),
  updateAnswer: (id: string, changes: Partial<Pick<AnswerBankEntry, 'question' | 'answer' | 'tags'>>) =>
    request<AnswerBankEntry>(`/answers/${id}`, { method: 'PATCH', body: JSON.stringify(changes) }),
  deleteAnswer: (id: string) => request<void>(`/answers/${id}`, { method: 'DELETE' }),
};

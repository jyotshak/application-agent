/**
 * The candidate profile and answer bank — the durable state intake produces and the
 * apply loop (Phase 3) consumes.
 *
 * Every field that MVP.md §2.2 calls a "factual gate" (work authorization, years of
 * experience, degrees, salary, relocation, clearance) is modeled as nullable rather than
 * given a default. `null` means "not yet told to us" and must route to the escalation
 * queue — it must never be silently treated as "no" or "0". Only `intake.ts` and the
 * user themselves may populate these; nothing else in the codebase should invent a value
 * for them. Notice period isn't named in §2.2 but is the same kind of claim (ATS forms
 * ask it directly) and gets the same treatment.
 *
 * Nullable, not optional, throughout: this project runs with
 * `exactOptionalPropertyTypes`, where an optional field (`x?: string`) forbids even
 * writing `x: undefined` explicitly. These fields are frequently and legitimately unset,
 * so `T | null` is the right shape, not a workaround.
 */

import { z } from 'zod';

/** The only acceptable default for EEO fields per MVP.md §2.3 — never a guessed demographic. */
export const EEO_DECLINE = 'decline_to_self_identify' as const;

export const EducationSchema = z.object({
  school: z.string(),
  degree: z.string().nullable(),
  field: z.string().nullable(),
  /** As stated (resume or user), not validated against the calendar. */
  graduationYear: z.number().int().nullable(),
});
export type Education = z.infer<typeof EducationSchema>;

export const WorkHistoryEntrySchema = z.object({
  company: z.string(),
  title: z.string(),
  /** Free-form as the source stated it ("Jun 2021", "2021"), not parsed to a real date. */
  startDate: z.string().nullable(),
  /** `null` means current/ongoing. */
  endDate: z.string().nullable(),
  /**
   * Bounded (2026-12-28) because this schema is now also a generation grammar: an
   * unbounded array lets a locally-served model emit bullets until it hits the token cap,
   * since the grammar always permits one more. Twelve is far past any real resume.
   */
  highlights: z.array(z.string()).max(12),
});
export type WorkHistoryEntry = z.infer<typeof WorkHistoryEntrySchema>;

export const ProfileSchema = z.object({
  userId: z.string().min(1),

  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),

  links: z.object({
    linkedin: z.string().nullable(),
    github: z.string().nullable(),
    website: z.string().nullable(),
  }),

  /** Free text as the user gave it ("Austin, TX" / "Remote, US") — not geocoded. */
  currentLocation: z.string().nullable(),

  /** Factual gate. Only ever set by explicit user statement — see module comment. */
  workAuthorization: z.object({
    /**
     * The direct Yes/No answer to "are you authorized to work in [country]?" — kept
     * distinct from `authorizedCountries` (which names *where*) because a form can ask
     * the boolean without ever getting a country name, and vice versa; collapsing them
     * into one field made the boolean unrecoverable from stored data alone.
     */
    authorized: z.boolean().nullable(),
    authorizedCountries: z.array(z.string()),
    needsSponsorship: z.boolean().nullable(),
  }),

  /**
   * Factual gate. Deliberately not derived from `workHistory` date arithmetic — ATS
   * forms usually ask "years of experience in X", which a date sum can't answer anyway,
   * and MVP.md §2.2 requires this come only from an explicit user statement.
   */
  yearsOfExperience: z.number().int().min(0).max(60).nullable(),

  /** From resume extraction and/or intake — both are "what the user's own document says". */
  education: z.array(EducationSchema),
  workHistory: z.array(WorkHistoryEntrySchema),

  /**
   * `null` means "not yet asked" — distinct from `EEO_DECLINE`, which means "asked, and
   * either the user declined or didn't clearly state a preference" (§2.3 requires that
   * be the default outcome, not a guess). Keeping these states distinct is what lets
   * `intake.ts` skip re-asking once a value — including a decline — is on record.
   */
  eeo: z.object({
    gender: z.string().nullable(),
    race: z.string().nullable(),
    /**
     * A finer regional breakdown than `race`, e.g. "South Asian" where `race` is "Asian".
     * Exists because some forms' EEO blocks split race into regional sub-categories
     * (found on a real Discord posting: East/South/Southeast Asian as distinct options)
     * and picking the wrong one would misrepresent the user — this is only ever set from
     * an explicit statement, same as every other EEO field. `null` unless a form has
     * actually needed the distinction.
     */
    raceDetail: z.string().nullable(),
    veteranStatus: z.string().nullable(),
    disabilityStatus: z.string().nullable(),
    /** Some Greenhouse EEO blocks ask this alongside the other four. Same null/decline/explicit pattern. */
    sexualOrientation: z.string().nullable(),
  }),

  /** Factual gate. Free text, not a number — ranges, "flexible", and currency all vary. */
  salaryExpectation: z.string().nullable(),

  /** Factual gate. Distinct from `preferences.locations`, which is a soft "where I'd like". */
  willingToRelocate: z.boolean().nullable(),

  /** Factual gate. `details` holds level/type ("Secret", "TS/SCI") when `hasClearance` is true. */
  securityClearance: z.object({
    hasClearance: z.boolean().nullable(),
    details: z.string().nullable(),
  }),

  /** Factual gate. Free text ("2 weeks", "immediately available") — ATS forms rarely want a number. */
  noticePeriod: z.string().nullable(),

  /** Feeds Phase 4's pre-filter. Not itself a factual gate — soft preference, not a claim. */
  preferences: z.object({
    /**
     * Ordered, most-preferred first — the order is meaningful, not incidental. A broad
     * entry like "United States" or "India" acts as a country-level wildcard (see
     * `src/relevance/countries.ts` for the recognized set): per the user's own
     * instruction, a relocation question about any specific place should resolve "yes"
     * if that place is covered by the wildcard, without asking per-application. When a
     * form offers a ranked choice among specific named options, walk this list in order
     * and use the first entry that matches one. See `planForChoiceField` in
     * `src/apply/choice.ts` for the actual resolution logic — this is a soft preference,
     * so deriving an answer from it is a legitimate automation, not the kind of guess
     * §2.2 forbids for factual gates.
     */
    locations: z.array(z.string()),
    remoteOk: z.boolean().nullable(),
    targetRoles: z.array(z.string()),
  }),

  /**
   * Pointer to the original file on disk. Phase 3 uploads this file as-is — no parsed
   * version of it is authoritative for submission, only for extraction into the fields
   * above.
   */
  resume: z.object({
    filePath: z.string().nullable(),
    fileName: z.string().nullable(),
    uploadedAt: z.string().nullable(),
  }),

  /** `null` until every required slot has a value or was explicitly skipped. */
  intakeCompletedAt: z.string().nullable(),

  /**
   * How aggressively free-text screening questions get auto-answered — MVP.md §6.5.
   *  - `full_auto`: compose and fill everything, any company (today's default behavior).
   *  - `hold_big`: postings from `bigCo`-tagged companies get held for review instead of
   *    auto-applying; everything else stays full-auto.
   *  - `hold_all`: the same hold-for-review treatment, no company-size exception.
   * No app exists yet to expose this as a real toggle (Phase 7) — set directly on the
   * profile for now. Held items surface as escalations (see `apply-once.ts`); there is
   * deliberately no separate queue table yet, since escalations already model "needs
   * the user's attention before this can go out," which is exactly what a hold is.
   */
  freeTextTier: z.enum(['full_auto', 'hold_big', 'hold_all']),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Profile = z.infer<typeof ProfileSchema>;

export function emptyProfile(userId: string): Profile {
  const now = new Date().toISOString();
  return {
    userId,
    firstName: null,
    lastName: null,
    email: null,
    phone: null,
    links: { linkedin: null, github: null, website: null },
    currentLocation: null,
    workAuthorization: { authorized: null, authorizedCountries: [], needsSponsorship: null },
    yearsOfExperience: null,
    education: [],
    workHistory: [],
    eeo: {
      gender: null,
      race: null,
      raceDetail: null,
      veteranStatus: null,
      disabilityStatus: null,
      sexualOrientation: null,
    },
    salaryExpectation: null,
    willingToRelocate: null,
    securityClearance: { hasClearance: null, details: null },
    noticePeriod: null,
    preferences: { locations: [], remoteOk: null, targetRoles: [] },
    resume: { filePath: null, fileName: null, uploadedAt: null },
    intakeCompletedAt: null,
    freeTextTier: 'full_auto',
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Loads a possibly-older saved profile forward to the current `ProfileSchema`.
 *
 * There's no migration system yet (see `store.ts`'s header comment on why the profile
 * is a JSON blob) — this is the practical consequence: a record saved before a field
 * like `eeo.sexualOrientation` existed simply doesn't have that key, and a plain
 * `ProfileSchema.parse` on it throws instead of treating the gap as "not yet asked."
 * Merging onto `emptyProfile`'s defaults, one nested object at a time, is what makes
 * adding a field to the schema safe to do without a manual data fix every time.
 */
export function hydrateProfile(raw: unknown, userId: string): Profile {
  const defaults = emptyProfile(userId);
  if (typeof raw !== 'object' || raw === null) return defaults;
  const saved = raw as Record<string, unknown>;

  const mergeObject = <T extends Record<string, unknown>>(defaultValue: T, key: string): T => {
    const savedValue = saved[key];
    return typeof savedValue === 'object' && savedValue !== null
      ? { ...defaultValue, ...(savedValue as Partial<T>) }
      : defaultValue;
  };

  return ProfileSchema.parse({
    ...defaults,
    ...saved,
    links: mergeObject(defaults.links, 'links'),
    workAuthorization: mergeObject(defaults.workAuthorization, 'workAuthorization'),
    eeo: mergeObject(defaults.eeo, 'eeo'),
    securityClearance: mergeObject(defaults.securityClearance, 'securityClearance'),
    preferences: mergeObject(defaults.preferences, 'preferences'),
    resume: mergeObject(defaults.resume, 'resume'),
  });
}

/**
 * Reusable Q&A pairs extracted during intake, reused across applications so genuinely
 * novel questions — not every screening question — reach the escalation queue.
 * See MVP.md §6.1: this bank, not the apply loop, is the core IP.
 */
export const AnswerBankEntrySchema = z.object({
  id: z.string(),
  userId: z.string().min(1),
  /** As originally asked (intake prompt or the exact ATS form question). */
  question: z.string(),
  /** Lowercased, punctuation-stripped — see `normalizeQuestion`. Used for duplicate matching. */
  questionNormalized: z.string(),
  answer: z.string(),
  tags: z.array(z.string()),
  source: z.enum(['intake', 'escalation']),
  /**
   * How this answer may be reused for a *different*, differently-worded question later.
   * `null` for anything predating this field (Phase 2 intake entries) — treated as
   * `company_specific` (never auto-reused) until re-classified, the safe default.
   *  - `factual`: keyed by `topic`, reused verbatim regardless of wording — a visa/
   *    sponsorship/salary/clearance/notice-period statement is the same fact no matter
   *    how the question phrases it, and must never be re-composed or reworded.
   *  - `generic_reusable`: about the user, not any employer (a proud project, an
   *    interesting fact). Reused via near-duplicate embedding match, but only once
   *    `autoReuse` is true — see MVP.md §6.5.
   *  - `company_specific`: the answer depends on the actual employer/posting. Never
   *    reused across questions, always composed fresh.
   */
  category: z.enum(['factual', 'generic_reusable', 'company_specific']).nullable(),
  /** Only set when `category` is `factual` — e.g. `"visa_status"`. Retrieval key instead of question text. */
  topic: z.string().nullable(),
  /**
   * Only set when `category` is `generic_reusable` — a precomputed sentence embedding
   * (see `src/apply/freetext.ts`) for near-duplicate matching against future questions.
   * Local-model output, not from the Anthropic API.
   */
  embedding: z.array(z.number()).nullable(),
  /** Only meaningful for `generic_reusable` — whether to auto-apply without asking again. */
  autoReuse: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AnswerBankEntry = z.infer<typeof AnswerBankEntrySchema>;

/**
 * Cheap normalization for **exact/near-exact** duplicate detection — lowercase, strip
 * punctuation, collapse whitespace. This alone cannot recognize that "What's your visa
 * status?" and "Please describe your work authorization" are the same underlying
 * question — that's what `category`/`topic` (factual) and embedding-based near-duplicate
 * matching (generic_reusable) in `src/apply/freetext.ts` are for. Confirmed by testing
 * (2026-07-27) that raw embedding similarity does *not* reliably separate all three
 * categories on its own — see that file's header for the empirical finding and why the
 * design below it is keyword-first, embeddings for near-duplicates only, not embeddings
 * as a general-purpose 3-way classifier.
 */
export function normalizeQuestion(question: string): string {
  return question
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * One retrievable unit of the candidate's own background — one work-history highlight or
 * one education entry — with a precomputed embedding, for the RAG-style retrieval step in
 * `composeFreeTextAnswer` (`src/apply/freetext.ts`). Cached per user rather than
 * recomputed per compose call: `contentHash` is a hash of the `workHistory`/`education`
 * the chunks were built from, so a profile edit invalidates the cache but re-answering the
 * same or a different question doesn't.
 */
export const ProfileChunkSchema = z.object({
  id: z.string(),
  userId: z.string().min(1),
  /** What kind of profile fact this is — `'work_highlight'` or `'education'` today. */
  source: z.string(),
  /** The retrievable text itself, e.g. "Senior Engineer at Acme (2022–present): shipped X." */
  text: z.string(),
  /** Local-model sentence embedding, same model/shape as `AnswerBankEntry.embedding`. */
  embedding: z.array(z.number()),
  contentHash: z.string(),
  createdAt: z.string(),
});
export type ProfileChunk = z.infer<typeof ProfileChunkSchema>;

/**
 * One row per application attempt — the record that makes the automation debuggable and
 * lets the user verify what was sent in their name. A receipt, not a CRM: see MVP.md §6.4.
 */
export const ReceiptFieldSchema = z.object({
  label: z.string(),
  kind: z.string(),
  /** `held` = a free-text field withheld from auto-composition per the freeTextTier setting (§6.5). */
  action: z.enum(['filled', 'skipped', 'failed', 'held']),
  detail: z.string(),
});
export type ReceiptField = z.infer<typeof ReceiptFieldSchema>;

export const ReceiptSchema = z.object({
  id: z.string(),
  userId: z.string().min(1),
  jobId: z.string(),
  companyName: z.string(),
  jobTitle: z.string(),
  applyUrl: z.string(),
  /**
   * `prepared` is the normal terminal status now: the form was filled and left open in a
   * tab for the user to finish and submit themselves. `submitted` is no longer something
   * this system does — it is only ever set later, by the passive watcher in
   * src/apply/confirm.ts, once the *user's* submission is visibly confirmed on the page.
   *
   * Both block a re-apply (see `hasApplied`): a posting the user has already been handed a
   * filled tab for should not come back around as a fresh candidate.
   */
  status: z.enum(['prepared', 'submitted', 'dry_run', 'escalated', 'failed', 'skipped']),
  fields: z.array(ReceiptFieldSchema),
  screenshotPath: z.string().nullable(),
  failureReason: z.string().nullable(),
  createdAt: z.string(),
});
export type Receipt = z.infer<typeof ReceiptSchema>;

/**
 * Anything the agent could not answer truthfully for a specific application — a factual
 * gate the profile doesn't cover, a genuinely novel free-text question, an unmapped
 * required field. Per MVP.md §6.3: resolved in a batch, and the resolution folds back
 * into the answer bank so the same question never escalates twice.
 */
export const EscalationSchema = z.object({
  id: z.string(),
  userId: z.string().min(1),
  jobId: z.string(),
  companyName: z.string(),
  jobTitle: z.string(),
  /** The literal field label/question that couldn't be answered. */
  question: z.string(),
  /** Which category of unanswerable this is, for the user's context when resolving it. */
  reason: z.string(),
  status: z.enum(['open', 'resolved', 'skipped']),
  /** The user's answer once resolved — also written to the answer bank by the caller. */
  resolution: z.string().nullable(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
});
export type Escalation = z.infer<typeof EscalationSchema>;

/**
 * A cached relevance score for one (user, job) pair — MVP.md §4. Caching is the point:
 * a full registry sweep is ~4.7M input tokens, so a score, once computed, is reused
 * rather than recomputed every time the candidate list is rebuilt.
 */
export const JobScoreSchema = z.object({
  id: z.string(),
  userId: z.string().min(1),
  jobId: z.string(),
  score: z.number().int().min(0).max(100),
  /** One line — why, not a paragraph. Shown to the user, not just logged. */
  rationale: z.string(),
  scoredAt: z.string(),
});
export type JobScore = z.infer<typeof JobScoreSchema>;

/**
 * A soft relevance signal from the user ("not companies like X" / "more like Y") — never
 * a hard filter (§1, §4). Scoring folds this in as context; it never removes a company
 * or role type outright.
 */
export const CompanyFeedbackSchema = z.object({
  id: z.string(),
  userId: z.string().min(1),
  companySlug: z.string(),
  companyName: z.string(),
  sentiment: z.enum(['more', 'less']),
  /** Why, in the user's own words, if they gave a reason — shown back to them, informs scoring context. */
  note: z.string().nullable(),
  createdAt: z.string(),
});
export type CompanyFeedback = z.infer<typeof CompanyFeedbackSchema>;

/**
 * A provisioned user of the API server (Phase 6) — MVP.md §3.4/§8. There is no self-serve
 * signup: for "me, then a couple of friends" (MVP.md §5 Phase 6), users are created by the
 * `create-user` script, which prints a raw bearer token exactly once. Only `tokenHash`
 * (SHA-256 of that token) is ever persisted — the raw token cannot be recovered from the
 * database, matching how GitHub/Stripe-style API keys are stored.
 *
 * `id` is the same value as `Profile.userId` — a user and their profile share one id, so
 * every existing `userId`-keyed table (profiles, answer_bank, receipts, ...) needs no
 * change to become user-scoped under real auth.
 *
 * No quota field (removed 2026-07-29; MVP.md §5/§8 documented it as a deliberate keeper
 * even without billing, but for a single person running two of their own profiles side by
 * side it was just friction with no one to protect against). Auth is by `tokenHash`, not
 * `email` — two profiles can legitimately share one real email address.
 */
export const UserSchema = z.object({
  id: z.string().min(1),
  email: z.string().email(),
  tokenHash: z.string().min(1),
  createdAt: z.string(),
});
export type User = z.infer<typeof UserSchema>;

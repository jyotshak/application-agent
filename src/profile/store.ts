/**
 * Local storage for profiles and the answer bank.
 *
 * Uses `node:sqlite` (stable in Node 24, zero native dependencies) rather than the
 * Postgres sketched in early planning. For "first user is me, then a couple of
 * friends" there is no multi-instance write contention to justify a server database,
 * and every row already carries `user_id`, so migrating to Postgres later is a
 * pg_dump-shaped problem, not a schema rewrite. Revisit only when Phase 6 (API server)
 * needs concurrent writers.
 *
 * The profile is stored as a single JSON blob validated against `ProfileSchema` on both
 * read and write, rather than exploded into columns — the schema is still settling and
 * a blob avoids a migration for every field added. The answer bank gets real columns
 * because it's queried by more than just `userId` (see `findSimilarAnswer`).
 */

import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  AnswerBankEntrySchema,
  CompanyFeedbackSchema,
  EscalationSchema,
  JobScoreSchema,
  ProfileChunkSchema,
  ProfileSchema,
  ReceiptSchema,
  UserSchema,
  hydrateProfile,
  normalizeQuestion,
  type AnswerBankEntry,
  type CompanyFeedback,
  type Escalation,
  type JobScore,
  type Profile,
  type ProfileChunk,
  type Receipt,
  type User,
} from './schema.ts';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS profiles (
    user_id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS answer_bank (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    question TEXT NOT NULL,
    question_normalized TEXT NOT NULL,
    answer TEXT NOT NULL,
    tags TEXT NOT NULL,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_answer_bank_user_question
    ON answer_bank (user_id, question_normalized);

  CREATE TABLE IF NOT EXISTS receipts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    company_name TEXT NOT NULL,
    job_title TEXT NOT NULL,
    apply_url TEXT NOT NULL,
    status TEXT NOT NULL,
    fields TEXT NOT NULL,
    screenshot_path TEXT,
    failure_reason TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_receipts_user_job ON receipts (user_id, job_id);

  CREATE TABLE IF NOT EXISTS escalations (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    company_name TEXT NOT NULL,
    job_title TEXT NOT NULL,
    question TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL,
    resolution TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_escalations_user_status ON escalations (user_id, status);

  CREATE TABLE IF NOT EXISTS job_scores (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    score INTEGER NOT NULL,
    rationale TEXT NOT NULL,
    scored_at TEXT NOT NULL,
    UNIQUE(user_id, job_id)
  );

  CREATE TABLE IF NOT EXISTS company_feedback (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    company_slug TEXT NOT NULL,
    company_name TEXT NOT NULL,
    sentiment TEXT NOT NULL,
    note TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_company_feedback_user ON company_feedback (user_id);

  CREATE TABLE IF NOT EXISTS profile_chunks (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    source TEXT NOT NULL,
    text TEXT NOT NULL,
    embedding TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_profile_chunks_user ON profile_chunks (user_id);

  CREATE TABLE IF NOT EXISTS dismissed_candidates (
    user_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    dismissed_at TEXT NOT NULL,
    PRIMARY KEY (user_id, job_id)
  );

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  );

  -- Two-track matching (2026-12-28). Keyed by job_id alone, with no user_id: a posting's
  -- extracted features describe the posting, not the reader, so one extraction serves
  -- both tracks and every user. That is the whole reason the expensive step is
  -- affordable -- re-extracting per track would double the GPU time for identical output.
  CREATE TABLE IF NOT EXISTS job_features (
    job_id TEXT PRIMARY KEY,
    features TEXT NOT NULL,
    embedding TEXT NOT NULL,
    -- Which local model produced this, so a model swap can invalidate its own output
    -- instead of silently mixing two models' vectors in one similarity comparison.
    model TEXT NOT NULL,
    extracted_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS match_profiles (
    track TEXT NOT NULL,
    user_id TEXT NOT NULL,
    data TEXT NOT NULL,
    built_at TEXT NOT NULL,
    PRIMARY KEY (user_id, track)
  );

  CREATE TABLE IF NOT EXISTS track_scores (
    user_id TEXT NOT NULL,
    track TEXT NOT NULL,
    job_id TEXT NOT NULL,
    score INTEGER NOT NULL,
    role_score INTEGER NOT NULL,
    data TEXT NOT NULL,
    scored_at TEXT NOT NULL,
    PRIMARY KEY (user_id, track, job_id)
  );

  CREATE INDEX IF NOT EXISTS idx_track_scores_rank ON track_scores (user_id, track, score DESC);
`;

/**
 * Adds a column if it isn't already there. `answer_bank` predates `category`/`topic`/
 * `embedding`/`auto_reuse` (added for the free-text tiering design, MVP.md §6.5) and a
 * real database already exists with the old shape — `CREATE TABLE IF NOT EXISTS` alone
 * only helps a brand-new file, so an already-populated one needs an actual migration.
 * `ALTER TABLE ADD COLUMN` isn't safely repeatable on its own (errors if the column
 * exists), so check first via `PRAGMA table_info` rather than try/catch-and-ignore.
 */
function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!columns.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/**
 * One-time rebuild of `users` (2026-07-29): drops the quota_* columns (quota removed
 * entirely — a volume control with no one to protect against for a single person running
 * their own profiles) and removes the UNIQUE constraint on `email` (two profiles can
 * legitimately share one real address; auth was never keyed on it — `token_hash` is).
 * SQLite can't ALTER away a column-level UNIQUE or a NOT NULL constraint in place, so this
 * uses the standard new-table/copy/drop/rename pattern instead of `ensureColumn`'s simple
 * ADD COLUMN. Guarded by the presence of `quota_monthly` so it runs at most once.
 */
function migrateUsersTable(db: DatabaseSync): void {
  const columns = db.prepare(`PRAGMA table_info(users)`).all() as { name: string }[];
  if (!columns.some((c) => c.name === 'quota_monthly')) return;

  db.exec(`
    CREATE TABLE users_new (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );
    INSERT INTO users_new (id, email, token_hash, created_at)
      SELECT id, email, token_hash, created_at FROM users;
    DROP TABLE users;
    ALTER TABLE users_new RENAME TO users;
  `);
}

export class ProfileStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
    ensureColumn(this.db, 'answer_bank', 'category', 'TEXT');
    ensureColumn(this.db, 'answer_bank', 'topic', 'TEXT');
    ensureColumn(this.db, 'answer_bank', 'embedding', 'TEXT');
    ensureColumn(this.db, 'answer_bank', 'auto_reuse', 'INTEGER NOT NULL DEFAULT 0');
    migrateUsersTable(this.db);
  }

  close(): void {
    this.db.close();
  }

  getProfile(userId: string): Profile | null {
    const row = this.db
      .prepare('SELECT data FROM profiles WHERE user_id = ?')
      .get(userId) as { data: string } | undefined;
    if (!row) return null;
    return hydrateProfile(JSON.parse(row.data), userId);
  }

  saveProfile(profile: Profile): void {
    const validated = ProfileSchema.parse({ ...profile, updatedAt: new Date().toISOString() });
    this.db
      .prepare(
        `INSERT INTO profiles (user_id, data, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(validated.userId, JSON.stringify(validated), validated.updatedAt);
  }

  /**
   * Appends a new entry. Callers that want dedup should check `findSimilarAnswer` first.
   * `category`/`topic`/`embedding`/`autoReuse` default to null/false so existing callers
   * (Phase 2 intake) don't need updating — an entry with `category: null` is simply not
   * yet classified, handled as `company_specific` (never auto-reused) until it is.
   */
  addAnswer(
    entry: Omit<AnswerBankEntry, 'id' | 'questionNormalized' | 'createdAt' | 'updatedAt' | 'category' | 'topic' | 'embedding' | 'autoReuse'> &
      Partial<Pick<AnswerBankEntry, 'category' | 'topic' | 'embedding' | 'autoReuse'>>,
  ): AnswerBankEntry {
    const now = new Date().toISOString();
    const full = AnswerBankEntrySchema.parse({
      ...entry,
      category: entry.category ?? null,
      topic: entry.topic ?? null,
      embedding: entry.embedding ?? null,
      autoReuse: entry.autoReuse ?? false,
      id: randomUUID(),
      questionNormalized: normalizeQuestion(entry.question),
      createdAt: now,
      updatedAt: now,
    });
    this.db
      .prepare(
        `INSERT INTO answer_bank
           (id, user_id, question, question_normalized, answer, tags, source, category, topic, embedding, auto_reuse, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        full.id,
        full.userId,
        full.question,
        full.questionNormalized,
        full.answer,
        JSON.stringify(full.tags),
        full.source,
        full.category,
        full.topic,
        full.embedding ? JSON.stringify(full.embedding) : null,
        full.autoReuse ? 1 : 0,
        full.createdAt,
        full.updatedAt,
      );
    return full;
  }

  listAnswers(userId: string): AnswerBankEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM answer_bank WHERE user_id = ? ORDER BY created_at ASC')
      .all(userId) as Record<string, unknown>[];
    return rows.map((row) => rowToAnswer(row));
  }

  /**
   * Settings-screen edit (docs/APP.md §6: "manage individual answer-bank entries — edit
   * or delete one"). Re-derives `questionNormalized` if the question text changed, and
   * clears a now-stale `embedding` in that same case — a wrong-but-present embedding is
   * worse than none (an absent one just skips near-duplicate matching for this entry; a
   * stale one could wrongly match or fail to match).
   *
   * Keyed on the *question*, not the answer, because the question is what's embedded:
   * `freetext.ts` stores `embed(field.label)`, and both readers (`findNearDuplicateGenericAnswer`,
   * `retrieveRelevantChunks`) compare it against an incoming question. This condition was
   * inverted until 2026-08-14 — editing an answer discarded a perfectly valid vector while
   * editing a question kept one describing the old wording, so a reworded entry went on
   * matching the question it no longer asks.
   *
   * Clearing alone would be a one-way door: `listReusableGenericAnswers` requires a
   * non-null embedding, so a cleared entry drops out of near-duplicate matching for good.
   * The caller re-embeds — see `setAnswerEmbedding` and the PATCH route.
   */
  updateAnswer(id: string, userId: string, changes: { question?: string | undefined; answer?: string | undefined; tags?: string[] | undefined }): AnswerBankEntry | null {
    const existing = this.db
      .prepare('SELECT * FROM answer_bank WHERE id = ? AND user_id = ?')
      .get(id, userId) as Record<string, unknown> | undefined;
    if (!existing) return null;

    const current = rowToAnswer(existing);
    const questionChanged = changes.question !== undefined && changes.question !== current.question;
    const full = AnswerBankEntrySchema.parse({
      ...current,
      question: changes.question ?? current.question,
      questionNormalized: normalizeQuestion(changes.question ?? current.question),
      answer: changes.answer ?? current.answer,
      tags: changes.tags ?? current.tags,
      embedding: questionChanged ? null : current.embedding,
      updatedAt: new Date().toISOString(),
    });
    this.db
      .prepare(
        `UPDATE answer_bank SET question = ?, question_normalized = ?, answer = ?, tags = ?, embedding = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      )
      .run(full.question, full.questionNormalized, full.answer, JSON.stringify(full.tags), full.embedding ? JSON.stringify(full.embedding) : null, full.updatedAt, id, userId);
    return full;
  }

  /**
   * Writes just the question vector, leaving `updatedAt` alone — recomputing a derived
   * field is not a user edit, and bumping the timestamp would reorder `findSimilarAnswer`'s
   * most-recent-wins tiebreak on nothing the user did.
   *
   * Separate from `updateAnswer` because embedding is async (a local model call) and this
   * store is deliberately synchronous throughout — `node:sqlite` is a sync API and every
   * other method here returns a value, not a promise. The caller embeds, then hands the
   * finished vector over.
   */
  setAnswerEmbedding(id: string, userId: string, embedding: number[]): void {
    this.db
      .prepare('UPDATE answer_bank SET embedding = ? WHERE id = ? AND user_id = ?')
      .run(JSON.stringify(embedding), id, userId);
  }

  /**
   * Repair query for `backfill-answer-embeddings.ts`: `generic_reusable` entries that
   * should carry a question vector but don't. Scoped across users by default (a null
   * `userId` means every user) because the damage it repairs wasn't user-specific.
   *
   * Deliberately not filtered on `auto_reuse`: an entry the user has switched off today
   * can be switched back on tomorrow, and it should already have its vector when that
   * happens rather than needing another backfill run.
   */
  listAnswersMissingEmbedding(userId?: string): AnswerBankEntry[] {
    const rows = (
      userId
        ? this.db
            .prepare(`SELECT * FROM answer_bank WHERE user_id = ? AND category = 'generic_reusable' AND embedding IS NULL ORDER BY created_at ASC`)
            .all(userId)
        : this.db
            .prepare(`SELECT * FROM answer_bank WHERE category = 'generic_reusable' AND embedding IS NULL ORDER BY user_id, created_at ASC`)
            .all()
    ) as Record<string, unknown>[];
    return rows.map((row) => rowToAnswer(row));
  }

  /** Returns true iff a row was actually deleted — lets the route 404 on an unknown/foreign id. */
  deleteAnswer(id: string, userId: string): boolean {
    const result = this.db.prepare('DELETE FROM answer_bank WHERE id = ? AND user_id = ?').run(id, userId);
    return result.changes > 0;
  }

  /** Exact-match on normalized question text. See `normalizeQuestion` for what this misses. */
  findSimilarAnswer(userId: string, question: string): AnswerBankEntry | null {
    const normalized = normalizeQuestion(question);
    const row = this.db
      .prepare(
        'SELECT * FROM answer_bank WHERE user_id = ? AND question_normalized = ? ORDER BY updated_at DESC LIMIT 1',
      )
      .get(userId, normalized) as Record<string, unknown> | undefined;
    return row ? rowToAnswer(row) : null;
  }

  /** Factual-bucket retrieval: one verbatim answer per topic (e.g. "visa_status"), reused regardless of question wording. */
  findAnswerByTopic(userId: string, topic: string): AnswerBankEntry | null {
    const row = this.db
      .prepare(
        `SELECT * FROM answer_bank WHERE user_id = ? AND category = 'factual' AND topic = ? ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(userId, topic) as Record<string, unknown> | undefined;
    return row ? rowToAnswer(row) : null;
  }

  /** Candidates for near-duplicate embedding matching — only entries with a stored embedding are useful for that. */
  listReusableGenericAnswers(userId: string): AnswerBankEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM answer_bank WHERE user_id = ? AND category = 'generic_reusable' AND auto_reuse = 1 AND embedding IS NOT NULL`,
      )
      .all(userId) as Record<string, unknown>[];
    return rows.map((row) => rowToAnswer(row));
  }

  /** The content hash shared by this user's cached chunks, or `null` if none are cached yet — either case means "needs a rebuild" to the caller. */
  getProfileChunksHash(userId: string): string | null {
    const row = this.db
      .prepare('SELECT content_hash FROM profile_chunks WHERE user_id = ? LIMIT 1')
      .get(userId) as { content_hash: string } | undefined;
    return row?.content_hash ?? null;
  }

  listProfileChunks(userId: string): ProfileChunk[] {
    const rows = this.db.prepare('SELECT * FROM profile_chunks WHERE user_id = ?').all(userId) as Record<string, unknown>[];
    return rows.map((row) => rowToProfileChunk(row));
  }

  /**
   * Replaces all cached chunks for a user in one go — regeneration is all-or-nothing since
   * they're always rebuilt together from the same profile snapshot (`contentHash`).
   */
  replaceProfileChunks(userId: string, contentHash: string, chunks: { source: string; text: string; embedding: number[] }[]): void {
    this.db.prepare('DELETE FROM profile_chunks WHERE user_id = ?').run(userId);
    const now = new Date().toISOString();
    const insert = this.db.prepare(
      `INSERT INTO profile_chunks (id, user_id, source, text, embedding, content_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const chunk of chunks) {
      insert.run(randomUUID(), userId, chunk.source, chunk.text, JSON.stringify(chunk.embedding), contentHash, now);
    }
  }

  addReceipt(receipt: Omit<Receipt, 'id' | 'createdAt'>): Receipt {
    const full = ReceiptSchema.parse({ ...receipt, id: randomUUID(), createdAt: new Date().toISOString() });
    this.db
      .prepare(
        `INSERT INTO receipts
           (id, user_id, job_id, company_name, job_title, apply_url, status, fields, screenshot_path, failure_reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        full.id,
        full.userId,
        full.jobId,
        full.companyName,
        full.jobTitle,
        full.applyUrl,
        full.status,
        JSON.stringify(full.fields),
        full.screenshotPath,
        full.failureReason,
        full.createdAt,
      );
    return full;
  }

  listReceipts(userId: string): Receipt[] {
    const rows = this.db
      .prepare('SELECT * FROM receipts WHERE user_id = ? ORDER BY created_at DESC')
      .all(userId) as Record<string, unknown>[];
    return rows.map((row) => rowToReceipt(row));
  }

  /**
   * Idempotency check per MVP.md §5 Phase 3. `prepared` counts alongside `submitted`
   * because a prepared posting has already been handed to the user as a filled, open tab —
   * re-preparing it would open a second tab for a form they may be part-way through, and
   * would burn a second round of scoring/compose calls on it.
   *
   * A prior `failed`, `escalated`, or `dry_run` attempt still must not block a retry: the
   * whole point of the escalation queue is that a fixed answer lets that job come back.
   */
  hasApplied(userId: string, jobId: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 FROM receipts WHERE user_id = ? AND job_id = ? AND status IN ('submitted', 'prepared') LIMIT 1`)
      .get(userId, jobId);
    return row !== undefined;
  }

  /**
   * "Not interested, stop showing me this" — distinct from `hasApplied`: a dismissal has
   * no receipt behind it, and an applied job is never dismissed (there'd be nothing left
   * to dismiss it *from*). Both are consulted together wherever a candidate pool is built
   * (`refreshCandidates`, `GET /candidates`) so a dismissed posting doesn't reappear on
   * the next refresh — MVP.md §9.4's "needs a new state so `hasApplied` keeps it out of
   * future scoring runs."
   */
  dismissCandidate(userId: string, jobId: string): void {
    this.db
      .prepare(`INSERT OR IGNORE INTO dismissed_candidates (user_id, job_id, dismissed_at) VALUES (?, ?, ?)`)
      .run(userId, jobId, new Date().toISOString());
  }

  /** Undoes a dismissal — the candidate reappears on the next `GET /candidates` or refresh. */
  restoreCandidate(userId: string, jobId: string): void {
    this.db.prepare(`DELETE FROM dismissed_candidates WHERE user_id = ? AND job_id = ?`).run(userId, jobId);
  }

  listDismissedJobIds(userId: string): Set<string> {
    const rows = this.db.prepare(`SELECT job_id FROM dismissed_candidates WHERE user_id = ?`).all(userId) as { job_id: string }[];
    return new Set(rows.map((r) => r.job_id));
  }

  /**
   * Promotes a `prepared` receipt once the user's own submission is confirmed on the page
   * (src/apply/confirm.ts). Scoped to `prepared` rows on purpose — this must never be able
   * to rewrite the history of a receipt that was recorded some other way.
   */
  markReceiptSubmitted(id: string, screenshotPath: string | null): void {
    this.db
      .prepare(`UPDATE receipts SET status = 'submitted', screenshot_path = COALESCE(?, screenshot_path) WHERE id = ? AND status = 'prepared'`)
      .run(screenshotPath, id);
  }

  /**
   * Manual override for the case `confirm.ts`'s watcher misses — some ATS confirmation
   * screens don't hide the submit control, change the URL, or render text this project's
   * (deliberately conservative) heuristics recognize as a confirmation. This is the same
   * trust level as the watcher's own signal: the user telling us directly that they
   * submitted, rather than us inferring it from the page. Promotes the most recent
   * `prepared` receipt for this job; returns false if there isn't one — nothing to mark.
   */
  markJobApplied(userId: string, jobId: string): boolean {
    const row = this.db
      .prepare(`SELECT id FROM receipts WHERE user_id = ? AND job_id = ? AND status = 'prepared' ORDER BY created_at DESC LIMIT 1`)
      .get(userId, jobId) as { id: string } | undefined;
    if (!row) return false;
    this.markReceiptSubmitted(row.id, null);
    return true;
  }

  addEscalation(escalation: Omit<Escalation, 'id' | 'status' | 'resolution' | 'createdAt' | 'resolvedAt'>): Escalation {
    const full = EscalationSchema.parse({
      ...escalation,
      id: randomUUID(),
      status: 'open',
      resolution: null,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    });
    this.db
      .prepare(
        `INSERT INTO escalations
           (id, user_id, job_id, company_name, job_title, question, reason, status, resolution, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(full.id, full.userId, full.jobId, full.companyName, full.jobTitle, full.question, full.reason, full.status, full.resolution, full.createdAt, full.resolvedAt);
    return full;
  }

  listOpenEscalations(userId: string): Escalation[] {
    const rows = this.db
      .prepare(`SELECT * FROM escalations WHERE user_id = ? AND status = 'open' ORDER BY created_at ASC`)
      .all(userId) as Record<string, unknown>[];
    return rows.map((row) => rowToEscalation(row));
  }

  /** Marks resolved (or skipped) — folding the answer into the answer bank is the caller's job. */
  resolveEscalation(id: string, resolution: string | null, status: 'resolved' | 'skipped' = 'resolved'): void {
    this.db
      .prepare(`UPDATE escalations SET status = ?, resolution = ?, resolved_at = ? WHERE id = ?`)
      .run(status, resolution, new Date().toISOString(), id);
  }

  getJobScore(userId: string, jobId: string): JobScore | null {
    const row = this.db
      .prepare('SELECT * FROM job_scores WHERE user_id = ? AND job_id = ?')
      .get(userId, jobId) as Record<string, unknown> | undefined;
    return row ? rowToJobScore(row) : null;
  }

  /** Every cached score for a user, highest first — the `GET /candidates` route joins these against the corpus for display, at no API cost. */
  listJobScores(userId: string): JobScore[] {
    const rows = this.db
      .prepare('SELECT * FROM job_scores WHERE user_id = ? ORDER BY score DESC')
      .all(userId) as Record<string, unknown>[];
    return rows.map((row) => rowToJobScore(row));
  }

  /** Upsert — re-scoring the same (user, job) pair updates in place rather than duplicating. */
  saveJobScore(entry: Omit<JobScore, 'id' | 'scoredAt'>): JobScore {
    const existing = this.getJobScore(entry.userId, entry.jobId);
    const full = JobScoreSchema.parse({
      ...entry,
      id: existing?.id ?? randomUUID(),
      scoredAt: new Date().toISOString(),
    });
    this.db
      .prepare(
        `INSERT INTO job_scores (id, user_id, job_id, score, rationale, scored_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, job_id) DO UPDATE SET score = excluded.score, rationale = excluded.rationale, scored_at = excluded.scored_at`,
      )
      .run(full.id, full.userId, full.jobId, full.score, full.rationale, full.scoredAt);
    return full;
  }

  // --- Two-track matching (2026-12-28) ------------------------------------------------

  /**
   * Cached posting features and their embedding. `model` is stored and checked by the
   * caller so a change of local model invalidates its own output: two models' vectors are
   * not comparable, and a silent mix would quietly corrupt every similarity score rather
   * than failing in a way anyone would notice.
   */
  getJobFeatures(jobId: string): { features: unknown; embedding: number[]; model: string } | null {
    const row = this.db.prepare('SELECT * FROM job_features WHERE job_id = ?').get(jobId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      features: JSON.parse(row['features'] as string),
      embedding: JSON.parse(row['embedding'] as string),
      model: row['model'] as string,
    };
  }

  /** Bulk read for a scoring sweep — one query instead of one per posting. */
  getManyJobFeatures(jobIds: string[]): Map<string, { features: unknown; embedding: number[]; model: string }> {
    const found = new Map<string, { features: unknown; embedding: number[]; model: string }>();
    if (jobIds.length === 0) return found;
    // Chunked because SQLite's default parameter limit is 999 and a corpus sweep passes
    // thousands of ids.
    for (let i = 0; i < jobIds.length; i += 500) {
      const chunk = jobIds.slice(i, i + 500);
      const rows = this.db
        .prepare(`SELECT * FROM job_features WHERE job_id IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk) as Record<string, unknown>[];
      for (const row of rows) {
        found.set(row['job_id'] as string, {
          features: JSON.parse(row['features'] as string),
          embedding: JSON.parse(row['embedding'] as string),
          model: row['model'] as string,
        });
      }
    }
    return found;
  }

  saveJobFeatures(jobId: string, features: unknown, embedding: number[], model: string): void {
    this.db
      .prepare(
        `INSERT INTO job_features (job_id, features, embedding, model, extracted_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET features = excluded.features, embedding = excluded.embedding,
           model = excluded.model, extracted_at = excluded.extracted_at`,
      )
      .run(jobId, JSON.stringify(features), JSON.stringify(embedding), model, new Date().toISOString());
  }

  countJobFeatures(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM job_features').get() as { n: number };
    return row.n;
  }

  getMatchProfile(userId: string, track: string): unknown | null {
    const row = this.db.prepare('SELECT data FROM match_profiles WHERE user_id = ? AND track = ?').get(userId, track) as
      | { data: string }
      | undefined;
    return row ? JSON.parse(row.data) : null;
  }

  saveMatchProfile(userId: string, track: string, profile: { builtAt: string }): void {
    this.db
      .prepare(
        `INSERT INTO match_profiles (track, user_id, data, built_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, track) DO UPDATE SET data = excluded.data, built_at = excluded.built_at`,
      )
      .run(track, userId, JSON.stringify(profile), profile.builtAt);
  }

  /** Ranked, already ordered by the index — the job board's read path. */
  listTrackScores(userId: string, track: string, limit = 200): { jobId: string; score: number; data: unknown }[] {
    const rows = this.db
      .prepare('SELECT job_id, score, data FROM track_scores WHERE user_id = ? AND track = ? ORDER BY score DESC LIMIT ?')
      .all(userId, track, limit) as Record<string, unknown>[];
    return rows.map((row) => ({
      jobId: row['job_id'] as string,
      score: row['score'] as number,
      data: JSON.parse(row['data'] as string),
    }));
  }

  saveTrackScore(userId: string, score: { track: string; jobId: string; score: number; roleScore: number }): void {
    this.db
      .prepare(
        `INSERT INTO track_scores (user_id, track, job_id, score, role_score, data, scored_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, track, job_id) DO UPDATE SET score = excluded.score, role_score = excluded.role_score,
           data = excluded.data, scored_at = excluded.scored_at`,
      )
      .run(userId, score.track, score.jobId, score.score, score.roleScore, JSON.stringify(score), new Date().toISOString());
  }

  /**
   * Clears a track's scores before a re-score. Scores are cheap to recompute (pure
   * arithmetic over cached features, no GPU), so a stale row surviving a weight change
   * would be a bug with no upside.
   */
  clearTrackScores(userId: string, track: string): void {
    this.db.prepare('DELETE FROM track_scores WHERE user_id = ? AND track = ?').run(userId, track);
  }

  addCompanyFeedback(entry: Omit<CompanyFeedback, 'id' | 'createdAt'>): CompanyFeedback {
    const full = CompanyFeedbackSchema.parse({ ...entry, id: randomUUID(), createdAt: new Date().toISOString() });
    this.db
      .prepare(
        `INSERT INTO company_feedback (id, user_id, company_slug, company_name, sentiment, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(full.id, full.userId, full.companySlug, full.companyName, full.sentiment, full.note, full.createdAt);
    return full;
  }

  listCompanyFeedback(userId: string): CompanyFeedback[] {
    const rows = this.db
      .prepare('SELECT * FROM company_feedback WHERE user_id = ? ORDER BY created_at DESC')
      .all(userId) as Record<string, unknown>[];
    return rows.map((row) => rowToCompanyFeedback(row));
  }

  /**
   * Provisions a new user with a fresh bearer token. The raw token is returned exactly
   * once here and never persisted — only its SHA-256 hash is stored — so losing it means
   * issuing a new one, same as a GitHub PAT. `id` doubles as `Profile.userId`; callers
   * typically also `saveProfile(emptyProfile(id))` right after this so the profile row
   * exists from the start.
   *
   * `id`, when given, attaches the new token to an *existing* userId (e.g. `'default'`,
   * the CLI's own identity) instead of a fresh random one — for linking a token to a
   * profile that already has real data from `npm run intake`, rather than starting over
   * empty. Caller must not blindly `saveProfile(emptyProfile(id))` afterward in that case.
   */
  createUser(email: string, id?: string): { user: User; token: string } {
    const token = randomBytes(32).toString('base64url');
    const full = UserSchema.parse({
      id: id ?? randomUUID(),
      email,
      tokenHash: hashToken(token),
      createdAt: new Date().toISOString(),
    });
    this.db
      .prepare(`INSERT INTO users (id, email, token_hash, created_at) VALUES (?, ?, ?, ?)`)
      .run(full.id, full.email, full.tokenHash, full.createdAt);
    return { user: full, token };
  }

  getUser(id: string): User | null {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? rowToUser(row) : null;
  }

  /**
   * Issues a new token for a user that already exists, invalidating the old one.
   *
   * The only recovery path when a raw token is lost: `createUser` can't help, since `--id
   * default` collides on the `users.id` UNIQUE constraint, and the old token can't be
   * recovered because only its hash was ever stored. This updates just `token_hash` — the
   * profile, receipts, and answer bank rows under this `user_id` are untouched.
   */
  reissueToken(id: string): string {
    const user = this.getUser(id);
    if (!user) throw new Error(`No user with id "${id}" — nothing to reissue a token for.`);
    const token = randomBytes(32).toString('base64url');
    this.db.prepare('UPDATE users SET token_hash = ? WHERE id = ?').run(hashToken(token), id);
    return token;
  }

  /** Corrects a user's account email — the identity shown in the topbar, distinct from `Profile.email` (resume-derived, used on applications). */
  updateUserEmail(id: string, email: string): User {
    const user = this.getUser(id);
    if (!user) throw new Error(`No user with id "${id}".`);
    this.db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, id);
    return { ...user, email };
  }

  /** Auth entry point: hash the bearer token from the request, look up the matching user. */
  getUserByToken(token: string): User | null {
    const row = this.db
      .prepare('SELECT * FROM users WHERE token_hash = ?')
      .get(hashToken(token)) as Record<string, unknown> | undefined;
    return row ? rowToUser(row) : null;
  }
}

function rowToAnswer(row: Record<string, unknown>): AnswerBankEntry {
  return AnswerBankEntrySchema.parse({
    id: row['id'],
    userId: row['user_id'],
    question: row['question'],
    questionNormalized: row['question_normalized'],
    answer: row['answer'],
    tags: JSON.parse(row['tags'] as string),
    source: row['source'],
    category: row['category'] ?? null,
    topic: row['topic'] ?? null,
    embedding: row['embedding'] ? JSON.parse(row['embedding'] as string) : null,
    autoReuse: row['auto_reuse'] === 1,
    createdAt: row['created_at'],
    updatedAt: row['updated_at'],
  });
}

function rowToProfileChunk(row: Record<string, unknown>): ProfileChunk {
  return ProfileChunkSchema.parse({
    id: row['id'],
    userId: row['user_id'],
    source: row['source'],
    text: row['text'],
    embedding: JSON.parse(row['embedding'] as string),
    contentHash: row['content_hash'],
    createdAt: row['created_at'],
  });
}

function rowToReceipt(row: Record<string, unknown>): Receipt {
  return ReceiptSchema.parse({
    id: row['id'],
    userId: row['user_id'],
    jobId: row['job_id'],
    companyName: row['company_name'],
    jobTitle: row['job_title'],
    applyUrl: row['apply_url'],
    status: row['status'],
    fields: JSON.parse(row['fields'] as string),
    screenshotPath: row['screenshot_path'] ?? null,
    failureReason: row['failure_reason'] ?? null,
    createdAt: row['created_at'],
  });
}

function rowToEscalation(row: Record<string, unknown>): Escalation {
  return EscalationSchema.parse({
    id: row['id'],
    userId: row['user_id'],
    jobId: row['job_id'],
    companyName: row['company_name'],
    jobTitle: row['job_title'],
    question: row['question'],
    reason: row['reason'],
    status: row['status'],
    resolution: row['resolution'] ?? null,
    createdAt: row['created_at'],
    resolvedAt: row['resolved_at'] ?? null,
  });
}

function rowToJobScore(row: Record<string, unknown>): JobScore {
  return JobScoreSchema.parse({
    id: row['id'],
    userId: row['user_id'],
    jobId: row['job_id'],
    score: row['score'],
    rationale: row['rationale'],
    scoredAt: row['scored_at'],
  });
}

function rowToCompanyFeedback(row: Record<string, unknown>): CompanyFeedback {
  return CompanyFeedbackSchema.parse({
    id: row['id'],
    userId: row['user_id'],
    companySlug: row['company_slug'],
    companyName: row['company_name'],
    sentiment: row['sentiment'],
    note: row['note'] ?? null,
    createdAt: row['created_at'],
  });
}

function rowToUser(row: Record<string, unknown>): User {
  return UserSchema.parse({
    id: row['id'],
    email: row['email'],
    tokenHash: row['token_hash'],
    createdAt: row['created_at'],
  });
}

/** SHA-256 hex digest — the only form of the bearer token ever persisted. */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

let shared: ProfileStore | null = null;

/**
 * The default store location, shared by the intake and (later) apply-loop scripts.
 * Lives under `personal_data/`, not `data/` — this is real PII, not regenerable corpus
 * or run artifacts, and it belongs next to the resume rather than beside probe output.
 */
export function defaultStore(): ProfileStore {
  if (!shared) shared = new ProfileStore(process.env['DATABASE_PATH'] ?? 'personal_data/app.db');
  return shared;
}

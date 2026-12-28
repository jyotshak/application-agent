/**
 * Candidates: the ranked postings this profile could apply to, with Apply / Dismiss /
 * Applied — MVP.md §9.4: "no receipt → candidate, `prepared` → in flight, `submitted` →
 * Applied. Dismiss needs a new state so `hasApplied` keeps it out of future scoring runs."
 *
 * Four data paths, deliberately different cost: `GET /candidates` and `GET /receipts` (on
 * mount, and after a refresh or an apply) are free — cache reads. "Fetch postings" spends
 * no API budget at all but takes minutes, re-reading every registered company's board over
 * the public ATS APIs. "Score candidates" is the reverse: seconds, but one local model call per
 * not-yet-cached posting — see [[feedback-api-cost-caution]]. "Apply selected" spends
 * nothing itself but opens real browser tabs and, for any genuinely novel field, spends
 * whatever Smart Autofill (Settings) allows — see `prepareOneJob`.
 *
 * Fetching and scoring were one button until 2026-08-01, labelled "Fetch & score" — which
 * only ever scored. Adding a company to the registry did nothing visible in the UI until
 * someone ran a probe script from a terminal. Two buttons, because the costs point in
 * opposite directions and neither should be able to trigger the other by surprise.
 */

import { useEffect, useMemo, useState } from 'react';
import {
  api,
  MAX_APPLY_BATCH,
  type ApplyEvent,
  type Candidate,
  type CorpusCompanyEvent,
  type CorpusDoneEvent,
  type CorpusPlatformEvent,
  type Receipt,
  type ScoredEvent,
} from '../lib/api.ts';

const PAGE_SIZE = 25;
const DEFAULT_MIN_SCORE = 60;

/**
 * How many not-yet-scored postings one click will spend a local model call on. Deliberately
 * conservative and deliberately *visible* — it used to be a hardcoded 15 with nothing in
 * the UI saying so, which reads as "only 15 of your 156 postings were any good" rather
 * than "the other 141 haven't been looked at yet". The server caps it at 100 either way
 * (`RefreshSchema`), so this input can't be used to run up an unbounded bill.
 */
const DEFAULT_SCORE_LIMIT = 15;
const MAX_SCORE_LIMIT = 100;

/** `submitted` beats `prepared` beats anything else — a job can carry more than one receipt across retries (a failed attempt, then a later prepared one). */
function statusByJob(receipts: Receipt[]): Map<string, Receipt['status']> {
  const rank: Record<Receipt['status'], number> = { submitted: 3, prepared: 2, dry_run: 1, escalated: 1, failed: 0, skipped: 0 };
  const byJob = new Map<string, Receipt['status']>();
  for (const r of receipts) {
    const current = byJob.get(r.jobId);
    if (!current || rank[r.status] > rank[current]) byJob.set(r.jobId, r.status);
  }
  return byJob;
}

interface ApplyRowState {
  status: 'preparing' | 'prepared' | 'failed' | 'skipped';
  message: string;
}

export function CandidatesTab() {
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  const [receiptStatus, setReceiptStatus] = useState<Map<string, Receipt['status']>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [minScore, setMinScore] = useState(DEFAULT_MIN_SCORE);
  const [scoreLimit, setScoreLimit] = useState(DEFAULT_SCORE_LIMIT);
  const [companyQuery, setCompanyQuery] = useState('');
  const [hideApplied, setHideApplied] = useState(false);
  const [page, setPage] = useState(0);

  const [refreshing, setRefreshing] = useState(false);
  const [scoreProgress, setScoreProgress] = useState<{ index: number; total: number } | null>(null);
  const [refreshSummary, setRefreshSummary] = useState<string | null>(null);

  const [fetching, setFetching] = useState(false);
  const [fetchProgress, setFetchProgress] = useState<string | null>(null);
  const [fetchSummary, setFetchSummary] = useState<string[] | null>(null);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [applying, setApplying] = useState(false);
  const [applyRows, setApplyRows] = useState<Record<string, ApplyRowState>>({});

  const [dismissing, setDismissing] = useState<Set<string>>(new Set());
  const [marking, setMarking] = useState<Set<string>>(new Set());
  const [recentlyDismissed, setRecentlyDismissed] = useState<{ jobId: string; title: string; companyName: string }[]>([]);

  useEffect(() => {
    void reload();
  }, []);

  async function reload() {
    try {
      const [cands, receipts] = await Promise.all([api.getCandidates(), api.getReceipts()]);
      setCandidates(cands);
      setReceiptStatus(statusByJob(receipts));
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  /**
   * Re-fetches the corpus itself from every registered company's ATS board. Deliberately
   * a separate action from scoring: this one costs nothing but takes minutes, and scoring
   * costs real local model calls but takes seconds — neither should be reachable by clicking
   * the other. Until this existed the only button here was labelled "Fetch & score" and
   * did no fetching, so a company added to the registry never showed up in the UI at all.
   */
  async function fetchCorpus() {
    setFetching(true);
    setError(null);
    setFetchProgress(null);
    setFetchSummary(null);
    const lines: string[] = [];
    try {
      await api.refreshCorpus((event, data) => {
        if (event === 'company') {
          const c = data as CorpusCompanyEvent;
          setFetchProgress(`${c.platform}: ${c.company} (${c.index + 1}/${c.total}) — ${c.jobsSoFar} postings so far`);
        } else if (event === 'platform') {
          const p = data as CorpusPlatformEvent;
          if (p.skipped) {
            lines.push(`${p.platform}: skipped — ${p.skipped}`);
          } else {
            const dropped = p.skippedByFilter > 0 ? `, ${p.skippedByFilter} skipped before download` : '';
            lines.push(
              `${p.platform}: ${p.totalJobs} postings from ${p.companiesOk}/${p.companiesTried} boards (${p.softwareEngineering} software)${dropped}`,
            );
            // A board that has quietly stopped resolving is the single most useful thing
            // a sweep can tell you, so it's named here rather than buried in server logs.
            for (const f of p.companiesFailed) lines.push(`   ${f.company} (${f.slug}) failed: ${f.reason}`);
          }
          setFetchSummary([...lines]);
        } else {
          const d = data as CorpusDoneEvent;
          lines.push(`Done — ${d.totalJobs} postings on disk. Score them to see candidates.`);
          setFetchSummary([...lines]);
        }
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setFetching(false);
      setFetchProgress(null);
    }
  }

  async function refresh() {
    setRefreshing(true);
    setError(null);
    setScoreProgress(null);
    setRefreshSummary(null);
    try {
      await api.refreshCandidates({ limit: scoreLimit, threshold: minScore }, (event, data) => {
        if (event === 'scored') {
          const scored = data as ScoredEvent;
          setScoreProgress({ index: scored.index, total: scored.total });
        } else {
          const done = data as {
            corpusSize: number;
            preFilteredCount: number;
            freshlyScoredCount: number;
            alreadyCachedCount: number;
            alreadyAppliedCount: number;
            dismissedCount: number;
          };
          // Spell out why the number is what it is. "Scored 15 of 156" reads like the
          // other 141 were rejected, when in fact they're simply not scored *yet* — the
          // limit is a spend cap per click, and clicking again picks up where this left
          // off. That was genuinely confusing the first time it came up.
          const remaining =
            done.preFilteredCount -
            done.alreadyAppliedCount -
            done.dismissedCount -
            done.alreadyCachedCount -
            done.freshlyScoredCount;
          setRefreshSummary(
            `Scored ${done.freshlyScoredCount} new posting(s) — capped at ${scoreLimit} per run to control API spend. ` +
              `${done.preFilteredCount} of ${done.corpusSize} corpus postings passed the location/role filter; ` +
              `${done.alreadyCachedCount} were already scored` +
              (done.alreadyAppliedCount > 0 ? `, ${done.alreadyAppliedCount} already applied to` : '') +
              (done.dismissedCount > 0 ? `, ${done.dismissedCount} dismissed` : '') +
              (remaining > 0 ? `. ${remaining} still unscored — run it again for the next ${Math.min(scoreLimit, remaining)}.` : '.'),
          );
        }
      });
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRefreshing(false);
      setScoreProgress(null);
    }
  }

  function rowState(jobId: string): 'applied' | 'in_flight' | 'open' {
    const status = receiptStatus.get(jobId);
    if (status === 'submitted') return 'applied';
    if (status === 'prepared') return 'in_flight';
    return 'open';
  }

  function toggleSelected(jobId: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(jobId)) next.delete(jobId);
      else if (next.size < MAX_APPLY_BATCH) next.add(jobId);
      return next;
    });
  }

  async function applySelected() {
    const jobIds = [...selected];
    if (jobIds.length === 0) return;
    setApplying(true);
    setError(null);
    setApplyRows(Object.fromEntries(jobIds.map((id) => [id, { status: 'preparing', message: 'Opening a tab…' } as ApplyRowState])));
    try {
      await api.apply(jobIds, (event: ApplyEvent) => {
        if (event.type === 'summary') {
          setApplyRows((prev) => ({ ...prev, [event.jobId]: { status: 'preparing', message: `filled ${event.filled}, skipped ${event.skipped}` } }));
        } else if (event.type === 'result') {
          const status = event.status === 'prepared' ? 'prepared' : event.status === 'skipped_duplicate' ? 'skipped' : 'failed';
          setApplyRows((prev) => ({ ...prev, [event.jobId]: { status, message: event.message } }));
        } else if (event.type === 'error') {
          setApplyRows((prev) => ({ ...prev, [event.jobId]: { status: 'failed', message: event.message } }));
        }
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setApplying(false);
      setSelected(new Set());
      await reload();
    }
  }

  async function dismiss(candidate: Candidate) {
    const jobId = candidate.job.id;
    setDismissing((prev) => new Set(prev).add(jobId));
    setError(null);
    try {
      await api.dismissCandidate(jobId);
      setCandidates((prev) => prev?.filter((c) => c.job.id !== jobId) ?? prev);
      setSelected((prev) => {
        if (!prev.has(jobId)) return prev;
        const next = new Set(prev);
        next.delete(jobId);
        return next;
      });
      setRecentlyDismissed((prev) => [{ jobId, title: candidate.job.title, companyName: candidate.job.companyName }, ...prev].slice(0, 5));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDismissing((prev) => {
        const next = new Set(prev);
        next.delete(jobId);
        return next;
      });
    }
  }

  async function undoDismiss(jobId: string) {
    setError(null);
    try {
      await api.restoreCandidate(jobId);
      setRecentlyDismissed((prev) => prev.filter((d) => d.jobId !== jobId));
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  // Fallback for when confirm.ts's automatic watcher misses a real submission — some ATS
  // confirmation screens don't trip the heuristics (the button stays visible, the URL
  // doesn't change, or the confirmation text doesn't match). The user telling us directly
  // is the same trust level as the watcher's own signal.
  async function markApplied(jobId: string) {
    setMarking((prev) => new Set(prev).add(jobId));
    setError(null);
    try {
      await api.markApplied(jobId);
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setMarking((prev) => {
        const next = new Set(prev);
        next.delete(jobId);
        return next;
      });
    }
  }

  // Highest score first — the whole point of "candidates," as distinct from the apply-order
  // shuffle `POST /candidates/refresh` returns, which is about batch composition, not display.
  const filtered = useMemo(() => {
    if (!candidates) return null;
    const query = companyQuery.trim().toLowerCase();
    return [...candidates]
      .filter((c) => c.score >= minScore)
      .filter((c) => query === '' || c.job.companyName.toLowerCase().includes(query))
      // View-only, unlike Dismiss: nothing is written, so unchecking brings them straight
      // back. "Applied" here means a confirmed `submitted` receipt, not a tab still open.
      .filter((c) => !hideApplied || receiptStatus.get(c.job.id) !== 'submitted')
      .sort((a, b) => b.score - a.score);
  }, [candidates, minScore, companyQuery, hideApplied, receiptStatus]);

  const appliedCount = useMemo(
    () => candidates?.filter((c) => c.score >= minScore && receiptStatus.get(c.job.id) === 'submitted').length ?? 0,
    [candidates, minScore, receiptStatus],
  );

  const pageCount = filtered ? Math.max(1, Math.ceil(filtered.length / PAGE_SIZE)) : 1;
  const pageSafe = Math.min(page, pageCount - 1);
  const pageItems = filtered?.slice(pageSafe * PAGE_SIZE, pageSafe * PAGE_SIZE + PAGE_SIZE) ?? null;

  return (
    <div className="stack">
      <div className="panel stack-sm">
        <div className="row">
          <button
            className="btn"
            onClick={() => void fetchCorpus()}
            disabled={fetching || refreshing}
            title="Re-reads every company in the registry from its ATS. Free, but takes several minutes."
          >
            {fetching ? 'Fetching…' : 'Fetch postings'}
          </button>
          <button
            className="btn primary"
            onClick={() => void refresh()}
            disabled={refreshing || fetching}
            title="Rates the postings already on disk against your profile. Runs the local model."
          >
            {refreshing ? 'Scoring…' : 'Score candidates'}
          </button>
          {scoreProgress && (
            <span className="faint">
              Scoring {scoreProgress.index} of {scoreProgress.total}…
            </span>
          )}
          {fetchProgress && <span className="faint">{fetchProgress}</span>}
          <span className="spacer" />
          <label className="row" style={{ gap: '0.4rem' }} title="Hides postings you've already applied to. View-only — it doesn't dismiss them.">
            <input
              type="checkbox"
              style={{ width: 'auto' }}
              checked={hideApplied}
              onChange={(e) => {
                setHideApplied(e.target.checked);
                setPage(0);
              }}
            />
            <span className="faint">Hide applied{appliedCount > 0 ? ` (${appliedCount})` : ''}</span>
          </label>
          <label className="row" style={{ gap: '0.4rem' }}>
            <span className="faint">Company</span>
            <input
              type="text"
              placeholder="Search…"
              value={companyQuery}
              onChange={(e) => {
                setCompanyQuery(e.target.value);
                setPage(0);
              }}
              style={{ width: '10rem' }}
            />
          </label>
          <label className="row" style={{ gap: '0.4rem' }} title={`How many not-yet-scored postings one click will spend a local model call on. Max ${MAX_SCORE_LIMIT}.`}>
            <span className="faint">Score up to</span>
            <input
              type="text"
              inputMode="numeric"
              value={scoreLimit}
              onChange={(e) => {
                const n = Number(e.target.value);
                if (e.target.value === '' || (Number.isInteger(n) && n >= 0 && n <= MAX_SCORE_LIMIT)) {
                  setScoreLimit(e.target.value === '' ? 0 : n);
                }
              }}
              style={{ width: '3.5rem' }}
            />
          </label>
          <label className="row" style={{ gap: '0.4rem' }}>
            <span className="faint">Min score</span>
            <input
              type="text"
              inputMode="numeric"
              value={minScore}
              onChange={(e) => {
                const n = Number(e.target.value);
                if (e.target.value === '' || (Number.isInteger(n) && n >= 0 && n <= 100)) {
                  setMinScore(e.target.value === '' ? 0 : n);
                  setPage(0);
                }
              }}
              style={{ width: '4rem' }}
            />
          </label>
        </div>
        {fetchSummary && (
          <pre className="faint" style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: '0.85em' }}>
            {fetchSummary.join('\n')}
          </pre>
        )}
        {refreshSummary && <p className="faint">{refreshSummary}</p>}
      </div>

      {selected.size > 0 && (
        <div className="panel row">
          <button className="btn primary" onClick={() => void applySelected()} disabled={applying}>
            {applying ? 'Applying…' : `Apply selected (${selected.size})`}
          </button>
          <span className="faint">
            Opens a tab per posting in your browser — nothing submits itself.
            {selected.size >= MAX_APPLY_BATCH ? ` Capped at ${MAX_APPLY_BATCH} per batch.` : ''}
          </span>
        </div>
      )}

      {recentlyDismissed.length > 0 && (
        <div className="panel stack-sm">
          <span className="faint">Recently dismissed</span>
          {recentlyDismissed.map((d) => (
            <div key={d.jobId} className="row" style={{ justifyContent: 'space-between' }}>
              <span className="faint">
                {d.title} · {d.companyName}
              </span>
              <button className="btn quiet" onClick={() => void undoDismiss(d.jobId)}>
                Undo
              </button>
            </div>
          ))}
        </div>
      )}

      {error && (
        <div className="notice error" role="alert">
          {error}
        </div>
      )}

      {!filtered ? (
        <div className="empty">Loading…</div>
      ) : filtered.length === 0 ? (
        <div className="empty">
          {candidates && candidates.length > 0
            ? companyQuery.trim() !== ''
              ? `No candidates scoring ${minScore}+ match "${companyQuery.trim()}".`
              : `No candidates score ${minScore} or above yet. Lower the threshold, or fetch & score more.`
            : 'No candidates scored yet — press "Fetch & score candidates" to start.'}
        </div>
      ) : (
        <div className="stack-sm">
          <span className="faint">
            {filtered.length} candidate{filtered.length === 1 ? '' : 's'} scoring {minScore}+{companyQuery.trim() !== '' ? ` matching "${companyQuery.trim()}"` : ''} (of{' '}
            {candidates?.length ?? 0} scored total)
          </span>
          {pageItems?.map((c) => {
            const jobId = c.job.id;
            const state = rowState(jobId);
            const applyRow = applyRows[jobId];
            return (
              <div key={jobId} className="panel row" style={{ justifyContent: 'space-between' }}>
                <div className="row" style={{ gap: '0.6rem' }}>
                  {state === 'open' && !applyRow && (
                    <input
                      type="checkbox"
                      style={{ width: 'auto' }}
                      checked={selected.has(jobId)}
                      disabled={applying || (!selected.has(jobId) && selected.size >= MAX_APPLY_BATCH)}
                      onChange={() => toggleSelected(jobId)}
                    />
                  )}
                  <div className="stack-sm" style={{ gap: '0.15rem' }}>
                    <div className="row" style={{ gap: '0.5rem' }}>
                      <strong style={{ fontWeight: 550 }}>{c.job.title}</strong>
                      <span className="faint">· {c.job.companyName}</span>
                    </div>
                    <span className="faint">{c.job.locationRaw}</span>
                    {applyRow && (
                      <span className="faint" style={{ color: applyRow.status === 'failed' ? 'var(--danger)' : undefined }}>
                        {applyRow.status === 'preparing' ? applyRow.message : `${applyRow.status}: ${applyRow.message}`}
                      </span>
                    )}
                  </div>
                </div>
                <div className="row" style={{ gap: '0.75rem' }}>
                  <span className="mono" title={c.rationale} style={{ fontWeight: 600, color: c.score >= 80 ? 'var(--accent)' : undefined }}>
                    {c.score}
                  </span>
                  {state === 'applied' && (
                    <span className="faint" style={{ color: 'var(--accent)' }}>
                      Applied
                    </span>
                  )}
                  {state === 'in_flight' && (
                    <>
                      <span className="faint">Tab open</span>
                      <button
                        className="btn quiet"
                        onClick={() => void markApplied(jobId)}
                        disabled={marking.has(jobId)}
                        title="Use this if you already submitted it but it's still showing as open — the automatic check doesn't catch every ATS's confirmation page."
                      >
                        {marking.has(jobId) ? 'Marking…' : 'Mark as applied'}
                      </button>
                    </>
                  )}
                  {/* Dismiss regardless of state — a wrongly-marked "Applied" (e.g. an ATS
                      that blocks a second application and got marked applied just to clear
                      it) needs the same way out of the list as anything else. It only hides
                      the row (dismissed_candidates), it doesn't touch the receipt — a
                      submitted status that's actually wrong needs correcting separately. */}
                  {!applyRow && (
                    <button className="btn quiet" onClick={() => void dismiss(c)} disabled={dismissing.has(jobId) || applying}>
                      {dismissing.has(jobId) ? 'Dismissing…' : 'Dismiss'}
                    </button>
                  )}
                  <a className="btn quiet" href={c.job.applyUrl} target="_blank" rel="noreferrer">
                    View
                  </a>
                </div>
              </div>
            );
          })}

          {pageCount > 1 && (
            <div className="row" style={{ justifyContent: 'center' }}>
              <button className="btn quiet" onClick={() => setPage((p) => Math.max(0, p - 1))} disabled={pageSafe === 0}>
                ← Prev
              </button>
              <span className="faint">
                Page {pageSafe + 1} of {pageCount}
              </span>
              <button className="btn quiet" onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))} disabled={pageSafe >= pageCount - 1}>
                Next →
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

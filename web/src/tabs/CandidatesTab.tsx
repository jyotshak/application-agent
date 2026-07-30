/**
 * Candidates: the ranked postings this profile could apply to, with Apply / Dismiss /
 * Applied — MVP.md §9.4: "no receipt → candidate, `prepared` → in flight, `submitted` →
 * Applied. Dismiss needs a new state so `hasApplied` keeps it out of future scoring runs."
 *
 * Three data paths, deliberately different cost: `GET /candidates` and `GET /receipts` (on
 * mount, and after a refresh or an apply) are free — cache reads. "Fetch & score" spends
 * real API budget (one Haiku call per not-yet-cached posting) — see
 * [[feedback-api-cost-caution]]. "Apply selected" spends nothing itself but opens real
 * browser tabs and, for any genuinely novel field, spends whatever Smart Autofill (Settings)
 * allows — see `prepareOneJob`.
 */

import { useEffect, useMemo, useState } from 'react';
import { api, MAX_APPLY_BATCH, type ApplyEvent, type Candidate, type Receipt, type ScoredEvent } from '../lib/api.ts';

const PAGE_SIZE = 25;
const DEFAULT_MIN_SCORE = 60;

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
  const [page, setPage] = useState(0);

  const [refreshing, setRefreshing] = useState(false);
  const [scoreProgress, setScoreProgress] = useState<{ index: number; total: number } | null>(null);
  const [refreshSummary, setRefreshSummary] = useState<string | null>(null);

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

  async function refresh() {
    setRefreshing(true);
    setError(null);
    setScoreProgress(null);
    setRefreshSummary(null);
    try {
      await api.refreshCandidates({ limit: 15, threshold: minScore }, (event, data) => {
        if (event === 'scored') {
          const scored = data as ScoredEvent;
          setScoreProgress({ index: scored.index, total: scored.total });
        } else {
          const done = data as { corpusSize: number; preFilteredCount: number; freshlyScoredCount: number };
          setRefreshSummary(
            `Scored ${done.freshlyScoredCount} new posting(s) out of ${done.preFilteredCount} that passed the location/title filter (${done.corpusSize} total in the corpus).`,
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
    return [...candidates].filter((c) => c.score >= minScore).sort((a, b) => b.score - a.score);
  }, [candidates, minScore]);

  const pageCount = filtered ? Math.max(1, Math.ceil(filtered.length / PAGE_SIZE)) : 1;
  const pageSafe = Math.min(page, pageCount - 1);
  const pageItems = filtered?.slice(pageSafe * PAGE_SIZE, pageSafe * PAGE_SIZE + PAGE_SIZE) ?? null;

  return (
    <div className="stack">
      <div className="panel stack-sm">
        <div className="row">
          <button className="btn primary" onClick={() => void refresh()} disabled={refreshing}>
            {refreshing ? 'Scoring…' : 'Fetch & score candidates'}
          </button>
          {scoreProgress && (
            <span className="faint">
              Scoring {scoreProgress.index} of {scoreProgress.total}…
            </span>
          )}
          <span className="spacer" />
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
            ? `No candidates score ${minScore} or above yet. Lower the threshold, or fetch & score more.`
            : 'No candidates scored yet — press "Fetch & score candidates" to start.'}
        </div>
      ) : (
        <div className="stack-sm">
          <span className="faint">
            {filtered.length} candidate{filtered.length === 1 ? '' : 's'} scoring {minScore}+ (of {candidates?.length ?? 0} scored total)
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

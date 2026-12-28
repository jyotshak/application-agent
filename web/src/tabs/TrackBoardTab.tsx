/**
 * One track's job board — the curated list the user actually works from.
 *
 * Rendered twice with different `track` props rather than built as one tab with a
 * filter, because the two boards are genuinely different lists: they are scored against
 * different resumes, so the same posting legitimately sits at 82 on one and 44 on the
 * other. A filter would imply one ranking being sliced; these are two rankings.
 *
 * The score breakdown is always visible, not behind a disclosure. The whole reason the
 * matcher decomposes into skills/family/semantic/seniority instead of asking a model for
 * one number is that the user can see *why* something ranked where it did — hiding that
 * would throw away the property the design was built for.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  api,
  MAX_APPLY_BATCH,
  type MatchProfileView,
  type SweepDoneEvent,
  type SweepProgressEvent,
  type Track,
  type TrackBoardRow,
} from '../lib/api.ts';

interface Props {
  track: Track;
}

/** Tier 1/2 are the user's stated first and second choice cities; 3 is everywhere else. */
function locationBadge(row: TrackBoardRow): { text: string; className: string } {
  if (row.locationTier === 1) return { text: row.job.locationRaw || 'First choice', className: 'loc loc-1' };
  if (row.locationTier === 2) return { text: row.job.locationRaw || 'Second choice', className: 'loc loc-2' };
  if (row.locationWeight >= 0.9) return { text: row.job.locationRaw || 'Remote', className: 'loc loc-remote' };
  return { text: row.job.locationRaw || 'Location not stated', className: 'loc loc-3' };
}

function scoreClass(score: number): string {
  if (score >= 75) return 'score score-strong';
  if (score >= 60) return 'score score-ok';
  return 'score score-weak';
}

export function TrackBoardTab({ track }: Props) {
  const [rows, setRows] = useState<TrackBoardRow[]>([]);
  const [matchProfile, setMatchProfile] = useState<MatchProfileView | null>(null);
  const [showProfile, setShowProfile] = useState(false);
  const [loading, setLoading] = useState(true);
  const [sweeping, setSweeping] = useState(false);
  const [progress, setProgress] = useState<SweepProgressEvent | null>(null);
  const [summary, setSummary] = useState<SweepDoneEvent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [minScore, setMinScore] = useState(0);
  /** 0 means no cap. Three keeps a big employer visible without letting it own the page. */
  const [perCompany, setPerCompany] = useState(3);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [applying, setApplying] = useState(false);
  const [applyRows, setApplyRows] = useState<Record<string, { status: string; message: string }>>({});


  const load = useCallback(async () => {
    setLoading(true);
    try {
      const board = await api.getTrackBoard(track);
      setRows(board.board);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
    // A missing match profile is the normal state before the first sweep, not an error
    // worth showing — the board's own empty state already explains what to do.
    try {
      setMatchProfile(await api.getMatchProfile(track));
    } catch {
      setMatchProfile(null);
    }
  }, [track]);

  useEffect(() => {
    void load();
  }, [load]);

  const sweep = useCallback(async () => {
    setSweeping(true);
    setError(null);
    setSummary(null);
    setProgress(null);
    try {
      await api.refreshTracks({}, (event, data) => {
        if (event === 'progress') setProgress(data as SweepProgressEvent);
        else if (event === 'done') setSummary(data as SweepDoneEvent);
        else setError((data as { message: string }).message);
      });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSweeping(false);
      setProgress(null);
    }
  }, [load]);

  const dismiss = useCallback(async (jobId: string) => {
    // Optimistic: dismissing is cheap, reversible from the Candidates tab, and waiting
    // for a round trip to remove a row the user just rejected feels broken.
    setRows((current) => current.filter((r) => r.job.id !== jobId));
    await api.dismissCandidate(jobId).catch(() => void load());
  }, [load]);

  /**
   * Fills each selected posting into its own browser tab and stops. Submission is always
   * the user's click — see MVP.md §2.1; nothing in this project presses submit.
   */
  const applySelected = useCallback(async () => {
    const jobIds = [...selected].slice(0, MAX_APPLY_BATCH);
    if (jobIds.length === 0) return;
    setApplying(true);
    setError(null);
    setApplyRows(Object.fromEntries(jobIds.map((id) => [id, { status: 'preparing', message: 'Opening a tab…' }])));
    try {
      await api.apply(jobIds, (event) => {
        if (event.type === 'summary') {
          setApplyRows((prev) => ({ ...prev, [event.jobId]: { status: 'preparing', message: `filled ${event.filled}, skipped ${event.skipped}` } }));
        } else if (event.type === 'result') {
          setApplyRows((prev) => ({ ...prev, [event.jobId]: { status: event.status, message: event.message } }));
        } else if (event.type === 'error') {
          setApplyRows((prev) => ({ ...prev, [event.jobId]: { status: 'failed', message: event.message } }));
        }
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setApplying(false);
      setSelected(new Set());
    }
  }, [selected]);

  const toggle = useCallback((jobId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(jobId)) next.delete(jobId);
      else next.add(jobId);
      return next;
    });
  }, []);

  const visible = rows.filter((r) => r.score >= minScore);

  /**
   * Collapses repeat openings of the same role at the same company.
   *
   * Rubrik had eight live requisitions titled "Senior AI Engineer - Enterprise Agentic
   * Systems", seven of them in Bangalore. Those are eight real reqs and one opportunity:
   * applying to all seven is pointless and reads badly to the employer. Keeping the
   * highest-scoring one and counting the rest is what a human curating this list would
   * do.
   *
   * Matching is on company plus normalised title, never on description text — two
   * genuinely different roles at one company rarely share a title, and this way nothing
   * is collapsed that a reader would consider distinct.
   */
  const deduped = (() => {
    const best = new Map<string, { row: TrackBoardRow; repeats: number }>();
    const order: string[] = [];
    for (const row of visible) {
      const key = `${row.job.companySlug}::${row.job.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
      const seen = best.get(key);
      if (!seen) {
        best.set(key, { row, repeats: 0 });
        order.push(key);
      } else {
        // `visible` is already in score order, so the first one seen is the best one.
        seen.repeats += 1;
      }
    }
    return order.map((key) => best.get(key)!);
  })();


  /**
   * Keeps one employer from owning the board. The first sweep returned 24 rows of which
   * 20 were a single company — a true ranking, and a useless board: the user cannot
   * diversify where they apply by scrolling past twenty rows of the same employer to
   * reach the next name.
   *
   * This caps *display*, never scoring, and the hidden rows stay one click away. Ranking
   * order within and across companies is untouched, so this hides the 4th-best role at a
   * company, never a better one.
   */
  const capped = (() => {
    if (perCompany === 0) return { shown: deduped, hidden: 0 };
    const seen = new Map<string, number>();
    const shown: typeof deduped = [];
    for (const entry of deduped) {
      const n = seen.get(entry.row.job.companySlug) ?? 0;
      if (n >= perCompany) continue;
      seen.set(entry.row.job.companySlug, n + 1);
      shown.push(entry);
    }
    return { shown, hidden: deduped.length - shown.length };
  })();


  return (
    <div className="track-board">
      <div className="board-controls">
        <button onClick={() => void sweep()} disabled={sweeping}>
          {sweeping ? 'Matching…' : 'Find matches'}
        </button>
        <button onClick={() => void applySelected()} disabled={applying || selected.size === 0}>
          {applying ? 'Filling tabs…' : `Apply to ${selected.size || ''}`.trim()}
        </button>
        <label>
          Min score
          <input
            type="number"
            min={0}
            max={100}
            value={minScore}
            onChange={(e) => setMinScore(Math.max(0, Math.min(100, Number(e.target.value) || 0)))}
          />
        </label>
        <label>
          Per company
          <select value={perCompany} onChange={(e) => setPerCompany(Number(e.target.value))}>
            <option value={2}>2</option>
            <option value={3}>3</option>
            <option value={5}>5</option>
            <option value={0}>no cap</option>
          </select>
        </label>
        {matchProfile && (
          <button className="link-button" onClick={() => setShowProfile((v) => !v)}>
            {showProfile ? 'Hide' : 'What am I matched against?'}
          </button>
        )}
        <span className="muted">
          {loading ? 'Loading…' : `${capped.shown.length} roles from ${rows.length} postings`}
        </span>
      </div>

      {progress && (
        <div className="progress">
          {progress.phase === 'extracting'
            ? `Reading postings ${progress.done}/${progress.total}${progress.message ? ` — ${progress.message}` : ''}`
            : progress.phase === 'profiles'
              ? 'Building your match profile from your resumes…'
              : `${progress.phase}…`}
        </div>
      )}

      {summary && (
        <div className="summary">
          Swept {summary.corpusSize} postings; {summary.passedPreFilter} passed the location and role filters.
          Read {summary.extractedNow} new {summary.extractedNow === 1 ? 'posting' : 'postings'} (
          {summary.reusedFromCache} already known
          {summary.deferred > 0 ? `, ${summary.deferred} left for next run` : ''}
          {summary.failed > 0 ? `, ${summary.failed} unreadable` : ''}) in {Math.round(summary.elapsedMs / 1000)}s.
        </div>
      )}

      {error && <div className="error">{error}</div>}

      {showProfile && matchProfile && (
        <div className="match-profile">
          <p className="muted">
            Built from {matchProfile.sources.map((s) => s.split(/[\\/]/).pop()).join(' + ')} ·{' '}
            {matchProfile.seniority}
            {matchProfile.yearsOfExperience !== null ? `, ${matchProfile.yearsOfExperience} years` : ''}
          </p>
          <p>
            <strong>Core skills</strong> {matchProfile.coreSkills.join(', ')}
          </p>
          <p>
            <strong>Also</strong> <span className="muted">{matchProfile.secondarySkills.join(', ')}</span>
          </p>
          <p>
            <strong>Domains</strong> {matchProfile.domains.join(' · ')}
          </p>
        </div>
      )}

      {!loading && rows.length === 0 && (
        <div className="empty">
          Nothing scored for this track yet. Fetch postings on the Candidates tab, then press
          <strong> Find matches</strong> — everything runs on your own machine, so the first pass takes a few minutes.
        </div>
      )}

      {capped.hidden > 0 && (
        <div className="muted cap-note">
          {capped.hidden} more {capped.hidden === 1 ? 'role is' : 'roles are'} hidden to keep one company from
          filling the board.{' '}
          <button className="link-button" onClick={() => setPerCompany(0)}>
            Show every role
          </button>
        </div>
      )}

      <ul className="board">
        {capped.shown.map(({ row, repeats }) => {
          const badge = locationBadge(row);
          return (
            <li key={row.job.id} className="board-row">
              <input
                type="checkbox"
                className="board-check"
                checked={selected.has(row.job.id)}
                onChange={() => toggle(row.job.id)}
                aria-label={`Select ${row.job.title}`}
              />
              <div className={scoreClass(row.score)}>{row.score}</div>
              <div className="board-main">
                <div className="board-title">
                  <a href={row.job.applyUrl} target="_blank" rel="noreferrer">
                    {row.job.title}
                  </a>
                  <span className="company">{row.job.companyName}</span>
                  {repeats > 0 && (
                    <span className="repeats" title="The same role is open more than once here — apply to one of them.">
                      +{repeats} more {repeats === 1 ? 'opening' : 'openings'}
                    </span>
                  )}
                  <span className={badge.className}>{badge.text}</span>
                </div>

                <div className="board-rationale">{row.rationale}</div>

                <div className="board-skills">
                  {row.matchedSkills.map((s) => (
                    <span key={s} className="chip chip-have">
                      {s}
                    </span>
                  ))}
                  {row.missingSkills.map((s) => (
                    <span key={s} className="chip chip-missing">
                      {s}
                    </span>
                  ))}
                </div>

                <div className="board-breakdown muted">
                  skills {row.components.skillFit} · role fit {row.components.roleFamilyFit} · semantic{' '}
                  {row.components.semanticFit} · seniority {row.components.seniorityFit}
                  {row.locationWeight < 1 && ` · location ×${row.locationWeight} (role alone: ${row.roleScore})`}
                </div>
                {applyRows[row.job.id] && (
                  <div className={`apply-status apply-${applyRows[row.job.id]!.status}`}>
                    {applyRows[row.job.id]!.status === 'prepared'
                      ? 'Tab open and filled — review it, then submit it yourself.'
                      : applyRows[row.job.id]!.message}
                  </div>
                )}
              </div>
              <button className="dismiss" onClick={() => void dismiss(row.job.id)} title="Not interested">
                ✕
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

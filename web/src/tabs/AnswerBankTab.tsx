/**
 * The answer bank, editable in place.
 *
 * This is the closest thing the project has to a core asset (MVP.md §6.1) — every answer
 * here is the user's own vetted words, reused instead of regenerated. So it needs to be
 * directly inspectable and directly fixable: the fabricated `Preferred Name → "Alex"` row
 * was found by the user in a live application and removed with hand-written SQL, because
 * there was no screen like this one.
 *
 * `category` is shown on every row rather than hidden as an implementation detail. It is
 * what decides whether an answer gets reused for *other* questions later, which is the
 * difference between one wrong answer and a wrong answer that spreads.
 */

import { useEffect, useMemo, useState } from 'react';
import { api, type AnswerBankEntry } from '../lib/api.ts';

const CATEGORY_LABEL: Record<string, { text: string; title: string }> = {
  factual: { text: 'fact', title: 'A fact about you, reused verbatim regardless of how a form words the question.' },
  generic_reusable: { text: 'reusable', title: 'About you, not any employer. Reused for similarly-worded questions.' },
  company_specific: { text: 'this company only', title: 'Depends on the employer. Never reused for another posting.' },
};

export function AnswerBankTab() {
  const [entries, setEntries] = useState<AnswerBankEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  useEffect(() => {
    void reload();
  }, []);

  async function reload() {
    try {
      setEntries(await api.getAnswers());
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  const filtered = useMemo(() => {
    if (!entries) return null;
    const q = query.trim().toLowerCase();
    const matching = q
      ? entries.filter((e) => e.question.toLowerCase().includes(q) || e.answer.toLowerCase().includes(q) || e.tags.some((t) => t.toLowerCase().includes(q)))
      : entries;
    // Unanswered first — those are the ones costing you applications right now.
    return [...matching].sort((a, b) => Number(a.answer.trim() !== '') - Number(b.answer.trim() !== ''));
  }, [entries, query]);

  if (error) {
    return (
      <div className="notice error" role="alert">
        {error}
      </div>
    );
  }
  if (!filtered) return <div className="empty">Loading…</div>;

  return (
    <div className="stack">
      <div className="row">
        <input type="search" placeholder="Search questions, answers, tags…" value={query} onChange={(e) => setQuery(e.target.value)} style={{ maxWidth: '22rem' }} />
        <span className="faint">
          {filtered.length} of {entries?.length ?? 0}
        </span>
      </div>

      {filtered.length === 0 ? (
        <div className="empty">{query ? 'Nothing matches that.' : 'No answers yet. They accumulate as you apply.'}</div>
      ) : (
        <div className="stack-sm">
          {filtered.map((entry) => (
            <AnswerRow key={entry.id} entry={entry} onChanged={reload} />
          ))}
        </div>
      )}
    </div>
  );
}

function AnswerRow({ entry, onChanged }: { entry: AnswerBankEntry; onChanged: () => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(entry.answer);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const unanswered = entry.answer.trim() === '';
  const category = entry.category ? CATEGORY_LABEL[entry.category] : null;

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api.updateAnswer(entry.id, { answer: draft });
      await onChanged();
      setEditing(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await api.deleteAnswer(entry.id);
      await onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  }

  return (
    <div className="panel stack-sm">
      <div className="row" style={{ alignItems: 'baseline' }}>
        <strong style={{ fontWeight: 550 }}>{entry.question}</strong>
        <span className="spacer" />
        {category && (
          <span className="faint" title={category.title}>
            {category.text}
          </span>
        )}
        {entry.autoReuse && (
          <span className="faint" title="Applied to matching questions without asking you again.">
            · auto
          </span>
        )}
      </div>

      {editing ? (
        <>
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} disabled={busy} autoFocus />
          <div className="row">
            <button className="btn primary" onClick={save} disabled={busy || draft === entry.answer}>
              {busy ? 'Saving…' : 'Save'}
            </button>
            <button
              className="btn quiet"
              onClick={() => {
                setDraft(entry.answer);
                setEditing(false);
                setError(null);
              }}
              disabled={busy}
            >
              Cancel
            </button>
            {/* Clearing an answer is a real action, not a mistake to block: it turns the
                entry back into an unanswered bucket, which is the right move for an answer
                that's wrong but whose question will keep being asked. Deleting it would
                only mean re-discovering the question on the next application. */}
            {draft.trim() === '' && !unanswered && (
              <span className="faint">Saving this empty puts the question back in "Needs your answer".</span>
            )}
          </div>
        </>
      ) : (
        <>
          <p className={unanswered ? 'faint' : 'dim'} style={{ whiteSpace: 'pre-wrap' }}>
            {unanswered ? 'Not answered yet.' : entry.answer}
          </p>
          <div className="row">
            <button className="btn" onClick={() => setEditing(true)}>
              {unanswered ? 'Answer' : 'Edit'}
            </button>
            {confirmingDelete ? (
              <>
                <span className="faint">Delete for good?</span>
                <button className="btn danger" onClick={remove} disabled={busy}>
                  {busy ? 'Deleting…' : 'Yes, delete'}
                </button>
                <button className="btn quiet" onClick={() => setConfirmingDelete(false)} disabled={busy}>
                  Keep
                </button>
              </>
            ) : (
              <button className="btn quiet" onClick={() => setConfirmingDelete(true)}>
                Delete
              </button>
            )}
            {entry.tags.length > 0 && <span className="faint">{entry.tags.join(' · ')}</span>}
          </div>
        </>
      )}

      {error && (
        <div className="notice error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

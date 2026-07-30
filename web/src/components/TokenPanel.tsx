/**
 * Paste a bearer token to pick which profile the app operates on.
 *
 * Serves two jobs with one component, because they are genuinely the same action: the
 * first-run setup screen (no token stored yet) and the profile switcher in Settings. There
 * is no login/logout by design — see `lib/auth.tsx`.
 */

import { useState, type FormEvent } from 'react';
import { ApiError } from '../lib/api.ts';
import { useAuth } from '../lib/auth.tsx';

export function TokenPanel({ variant }: { variant: 'setup' | 'switch' }) {
  const { me, switchProfile } = useAuth();
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = value.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    try {
      await switchProfile(trimmed);
      setValue('');
    } catch (cause) {
      // A 401 means the token is wrong. Anything else — most often nothing listening on
      // the API port — is worth saying plainly rather than blaming the token.
      setError(
        cause instanceof ApiError
          ? cause.status === 401
            ? 'That token was rejected. Check you copied all of it.'
            : cause.message
          : "Couldn't reach the API server. Is `npm run server` running?",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel stack" onSubmit={submit}>
      {variant === 'setup' ? (
        <>
          <h2>Add your profile token</h2>
          <p className="dim">
            Run <code>npm run create-user</code> in the project directory. It prints a token once — paste it here.
          </p>
        </>
      ) : (
        <>
          <h2>Switch profile</h2>
          <p className="dim">
            Each token is a separate profile with its own resume, answer bank, and country filter. Run{' '}
            <code>npm run create-user</code> again to make another.
          </p>
        </>
      )}

      <label className="field">
        Token
        <input
          type="password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="paste here"
          autoComplete="off"
          spellCheck={false}
        />
      </label>

      {error && (
        <div className="notice error" role="alert">
          {error}
        </div>
      )}

      <div className="row">
        <button className="btn primary" type="submit" disabled={busy || !value.trim()}>
          {busy ? 'Checking…' : variant === 'setup' ? 'Continue' : 'Switch'}
        </button>
        {variant === 'switch' && me && <span className="faint">Currently {me.email}</span>}
      </div>
    </form>
  );
}

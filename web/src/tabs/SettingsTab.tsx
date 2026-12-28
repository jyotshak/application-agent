/**
 * Settings: Smart Autofill, the profile switcher, and where the app is pointed.
 *
 * The show-remote toggle (MVP.md §9.3) belongs here too, but it needs a backing field on
 * the profile that doesn't exist yet — it lands with the candidates tab.
 */

import { useEffect, useState } from 'react';
import { api, type Profile } from '../lib/api.ts';
import { useAuth } from '../lib/auth.tsx';
import { TokenPanel } from '../components/TokenPanel.tsx';

export function SettingsTab() {
  const { me } = useAuth();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api
      .getProfile()
      .then(setProfile)
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, []);

  // Collapsed from three tiers to one on/off (2026-07-29): `hold_big` (hold only at
  // companies you flagged as big) is still a valid stored value and still honored by
  // freetext.ts if it's ever set some other way, it just isn't offered here any more —
  // in practice this was always used as an on/off decision. On = 'full_auto'. Off reuses
  // 'hold_all', which already means "spend nothing on this, leave it for me" for free
  // text; choice.ts's local model fallback for unmapped dropdowns is gated the same way, so
  // off really does mean zero model calls during apply, not just free-text zero calls.
  const smartAutofillOn = profile?.freeTextTier === 'full_auto';

  async function setSmartAutofill(on: boolean) {
    setSaving(true);
    setError(null);
    try {
      setProfile(await api.patchProfile({ freeTextTier: on ? 'full_auto' : 'hold_all' }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="stack">
      <section className="panel stack">
        <h2>Smart Autofill</h2>
        <p className="dim">
          What to do when a field can't be filled from what you've already told me — a new free-text question, or a dropdown
          none of the heuristics recognize.
        </p>
        {error && (
          <div className="notice error" role="alert">
            {error}
          </div>
        )}
        <label className="row" style={{ alignItems: 'flex-start', gap: '0.6rem' }}>
          <input
            type="checkbox"
            style={{ width: 'auto', marginTop: '0.3rem' }}
            checked={smartAutofillOn}
            disabled={!profile || saving}
            onChange={(e) => void setSmartAutofill(e.target.checked)}
          />
          <span>
            <div>{smartAutofillOn ? 'On' : 'Off'}</div>
            <div className="faint">
              {smartAutofillOn
                ? 'Compose new free-text answers and pick unclear dropdown options with AI, spending a model call when needed.'
                : "Never spend on a model call to fill something new — those fields stay blank for you, reusing only what you've already told me."}
            </div>
          </span>
        </label>
      </section>

      <TokenPanel variant="switch" />

      <section className="panel stack-sm">
        <h2>This install</h2>
        <p className="faint">
          API server: <span className="mono">{import.meta.env['VITE_API_URL'] ?? 'http://localhost:8787'}</span>
        </p>
        {me && (
          <p className="faint">
            Profile id: <span className="mono">{me.id}</span>
          </p>
        )}
        <p className="faint">
          Nothing here ever submits an application. Filled tabs open in your browser and wait for you to click Submit.
        </p>
      </section>
    </div>
  );
}

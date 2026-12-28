/**
 * The shell: a token gate, a tab bar, and whichever tab is active.
 *
 * Tabs are plain component state, not a router. None is deep-linked,
 * and the app is a single local page — a routing library would earn nothing here. If tabs
 * ever need to survive a reload or be linkable, that's the moment to add one, not before.
 */

import { useCallback, useEffect, useState } from 'react';
import { useAuth } from './lib/auth.tsx';
import { api, isMissingProfile, type Profile } from './lib/api.ts';
import { TokenPanel } from './components/TokenPanel.tsx';
import { Onboarding } from './onboarding/Onboarding.tsx';
import { AnswerBankTab } from './tabs/AnswerBankTab.tsx';
import { CandidatesTab } from './tabs/CandidatesTab.tsx';
import { TrackBoardTab } from './tabs/TrackBoardTab.tsx';
import { SettingsTab } from './tabs/SettingsTab.tsx';

const TABS = [
  // The two role tracks lead, because finding relevant roles is the point of the app;
  // Candidates stays as the fetch-and-apply surface the tracks feed from.
  { id: 'dev', label: 'Dev roles' },
  { id: 'ai_ml', label: 'ML / AI roles' },
  { id: 'candidates', label: 'Candidates' },
  { id: 'answers', label: 'Answer bank' },
  { id: 'needs-you', label: 'Needs your answer' },
  { id: 'results', label: 'Results' },
  { id: 'settings', label: 'Settings' },
] as const;

type TabId = (typeof TABS)[number]['id'];

export default function App() {
  const { token, me } = useAuth();
  const [tab, setTab] = useState<TabId>('dev');
  const { profile, loading: profileLoading, reload: reloadProfile } = useProfile(token);
  /**
   * Set when the user chooses to get on with it despite unanswered questions. Without
   * this, "skip" isn't really a choice: `intakeCompletedAt` stays null while anything is
   * unanswered, so the gate below would put them straight back into setup. Deliberately
   * not persisted — it's a "not right now", and next session should offer setup again
   * rather than silently forget the gaps.
   */
  const [dismissedSetup, setDismissedSetup] = useState(false);

  // Switching tokens switches profiles, and the new one may not be set up at all — a
  // dismissal earned by one profile must not suppress the other profile's setup.
  useEffect(() => {
    setDismissedSetup(false);
  }, [token]);

  const finishOnboarding = useCallback(() => {
    setDismissedSetup(true);
    void reloadProfile();
  }, [reloadProfile]);

  // `undefined` is the pre-validation state — showing the setup screen here would flash it
  // at every returning user on every reload.
  if (token === undefined) {
    return (
      <div className="app">
        <div className="empty">Loading…</div>
      </div>
    );
  }

  if (token === null) {
    return (
      <div className="app" style={{ maxWidth: '32rem' }}>
        <div className="topbar">
          <span className="wordmark">Application Agent</span>
        </div>
        <TokenPanel variant="setup" />
      </div>
    );
  }

  if (profileLoading) {
    return (
      <div className="app">
        <div className="empty">Loading…</div>
      </div>
    );
  }

  // A brand-new token has no profile row at all; a partly-done one has `intakeCompletedAt`
  // still null. Both mean setup isn't finished. This is also what makes a second profile
  // (the India token) work with no login UI: switching the token switches which profile
  // this reads, and an unonboarded one lands here.
  if (!dismissedSetup && (!profile || !profile.intakeCompletedAt)) {
    return <Onboarding profile={profile} onDone={finishOnboarding} />;
  }

  return (
    <div className="app">
      <div className="topbar">
        <span className="wordmark">Application Agent</span>
        {me && <span className="whoami">{me.email}</span>}
      </div>

      <div className="tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'settings' ? (
        <SettingsTab />
      ) : tab === 'answers' ? (
        <AnswerBankTab />
      ) : tab === 'dev' || tab === 'ai_ml' ? (
        <TrackBoardTab key={tab} track={tab} />
      ) : tab === 'candidates' ? (
        <CandidatesTab />
      ) : (
        <NotBuiltYet label={TABS.find((t) => t.id === tab)!.label} />
      )}
    </div>
  );
}

/**
 * The profile, refetched whenever the token changes — which is the whole multi-profile
 * mechanism: one token, one profile, no login screen (MVP.md §9.2).
 *
 * A 404 is not an error here. `GET /profile` returns one for a user who has never run
 * intake, which is exactly the state onboarding exists to fix, so it resolves to `null`
 * rather than throwing. A real failure (server down) also lands on `null` — the token
 * gate has already proven the server was reachable a moment ago, so the honest reading of
 * a failure at this point is "can't tell", and showing setup is the recoverable choice.
 */
function useProfile(token: string | null | undefined) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    if (!token) {
      setProfile(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      setProfile(await api.getProfile());
    } catch (cause) {
      if (!isMissingProfile(cause)) console.error('Could not load profile:', cause);
      setProfile(null);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { profile, loading, reload };
}

/** Honest placeholder — these tabs are Phase 9 tasks that haven't landed yet (MVP.md §9.4). */
function NotBuiltYet({ label }: { label: string }) {
  return <div className="empty">{label} isn't built yet.</div>;
}

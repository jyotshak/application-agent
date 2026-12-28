/**
 * Which profile is active, and the token that selects it.
 *
 * There is no login/logout — deliberately, per MVP.md §9.2. This runs on your own machine
 * against your own server, so a session concept would be theatre. What the bearer token
 * actually does here is **pick a profile**: `npm run create-user` mints one per profile,
 * every row in the database carries the `user_id` it resolves to, so pasting a different
 * token switches the whole system to a different resume, answer bank, and country filter.
 * The real use case is the user applying in both the US and India from one install.
 *
 * Persisted in `localStorage` because it is the one thing that must survive a reload;
 * everything else (profile, candidates) is re-fetched from the API.
 */

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, ApiError, setAuthToken, type Me } from './api.ts';

const TOKEN_KEY = 'application-agent.token';

interface AuthContextValue {
  /** `undefined` while the first validation is in flight — distinct from `null` (no token stored). */
  token: string | null | undefined;
  /** The active profile, or null if the token hasn't validated yet. */
  me: Me | null;
  /**
   * Switch profiles (or clear with `null`). Throws `ApiError` if the server rejects the
   * token. Deliberately not named `useToken` — that reads as a React hook, and callers
   * invoke it from event handlers where the rules of hooks would forbid one.
   */
  switchProfile: (token: string | null) => Promise<void>;
  refreshMe: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const [me, setMe] = useState<Me | null>(null);

  useEffect(() => {
    const stored = localStorage.getItem(TOKEN_KEY);
    if (!stored) {
      setToken(null);
      return;
    }
    setAuthToken(stored);
    api
      .me()
      .then((profile) => {
        setMe(profile);
        setToken(stored);
      })
      .catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 401) {
          // Genuinely rejected (revoked, or the database was reset) — only now discard it.
          localStorage.removeItem(TOKEN_KEY);
          setAuthToken(null);
          setToken(null);
        } else {
          // Transient: server mid-restart, or nothing listening yet. A raw network failure
          // throws here too and means nothing about the token's validity, so stay on it
          // rather than making the user re-paste. `me` just stays null until a later
          // refreshMe succeeds.
          setToken(stored);
        }
      });
  }, []);

  const switchProfile = async (next: string | null) => {
    if (next === null) {
      localStorage.removeItem(TOKEN_KEY);
      setAuthToken(null);
      setMe(null);
      setToken(null);
      return;
    }
    setAuthToken(next);
    const profile = await api.me(); // throws ApiError if invalid — the caller shows the message
    localStorage.setItem(TOKEN_KEY, next);
    setMe(profile);
    setToken(next);
  };

  const refreshMe = async () => {
    setMe(await api.me());
  };

  return <AuthContext.Provider value={{ token, me, switchProfile, refreshMe }}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}

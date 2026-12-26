import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { Session } from '@supabase/supabase-js';
import {
  authCallbackErrorMessage,
  fetchEmergencyControls,
  fetchMyCreatorPortal,
  fetchMyLedger,
  fetchMyMatches,
  fetchMyProfile,
  fetchMyWallet,
  fetchOpenMatches,
  fetchPublicTerms,
  getSession,
  isBackendReady,
  ledgerToTransactions,
  onAuthChange,
  resendConfirmationEmail,
  signInWithEmail,
  signOutBackend,
  signUpWithEmail,
  sessionHasTwitchIdentity,
  subscribeLedger,
  subscribeMatches,
  subscribeWallet,
  syncTwitchOauthProfile,
  walletToState,
  type AppMatch,
  type BackendLedgerRow,
  type BackendProfile,
  type BackendWallet,
  type LiveCreatorPortal,
  type PublicTerms,
} from '../lib/backend';
import { publishLivePrePlayProfile, publishLiveTerms } from '../lib/prePlayOnboarding';
import type { EmergencyControls, Transaction, WalletState } from '../types';

export type AuthMode = 'signin' | 'signup';

export interface BackendUser {
  id: string;
  email: string | null;
}

export interface BackendContextValue {
  /** True when VITE_SUPABASE_URL + publishable key are present. */
  ready: boolean;
  /** True while the first session/profile/wallet load is in flight. */
  loading: boolean;
  session: Session | null;
  user: BackendUser | null;
  profile: BackendProfile | null;
  wallet: BackendWallet | null;
  /** Wallet mapped onto the existing UI WalletState shape (null until loaded). */
  walletState: WalletState | null;
  ledger: BackendLedgerRow[];
  /** Ledger mapped onto the existing UI Transaction shape. */
  transactions: Transaction[];
  /** Live Content Creator Partner portal for the signed-in account (null until loaded / not a creator). */
  creatorPortal: LiveCreatorPortal | null;
  refreshCreatorPortal: () => Promise<void>;
  /** Live Owner emergency circuit breakers (null until loaded or when Supabase is not configured). */
  emergencyControls: EmergencyControls | null;
  refreshEmergency: () => Promise<void>;
  /** Public active Terms & Skill-Gaming Rules version/content (empty until Owner publishes). */
  terms: PublicTerms | null;
  refreshTerms: () => Promise<void>;
  signedIn: boolean;
  authOpen: boolean;
  authMode: AuthMode;
  openAuth: (mode?: AuthMode) => void;
  closeAuth: () => void;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (email: string, password: string, username: string) => Promise<{ needsConfirmation: boolean }>;
  resendConfirmation: (email: string) => Promise<void>;
  signOut: () => Promise<void>;
  refresh: () => Promise<void>;
  openMatches: AppMatch[];
  myMatches: AppMatch[];
  matchesLoading: boolean;
  refreshMatches: () => Promise<void>;
  /** True while the linked Twitch Auth identity is being verified and saved. */
  twitchSyncing: boolean;
  /** Last Twitch sync error (shown on the Connect with Twitch card with a retry action). */
  twitchSyncError: string | null;
  /** Retry syncing the linked Twitch Auth identity into profiles. */
  retryTwitchSync: () => Promise<void>;
  /** Message when an OAuth callback returned an error (for example a failed Twitch sign-in). */
  authCallbackError: string | null;
  /** Dismiss the OAuth callback error after the player starts a new sign-in attempt. */
  clearAuthCallbackError: () => void;
}

const BackendContext = createContext<BackendContextValue | null>(null);

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}

export function BackendProvider({ children }: { children: ReactNode }) {
  const ready = isBackendReady();
  const [loading, setLoading] = useState(ready);
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<BackendProfile | null>(null);
  const [wallet, setWallet] = useState<BackendWallet | null>(null);
  const [ledger, setLedger] = useState<BackendLedgerRow[]>([]);
  const [creatorPortal, setCreatorPortal] = useState<LiveCreatorPortal | null>(null);
  const [emergencyControls, setEmergencyControls] = useState<EmergencyControls | null>(null);
  const [terms, setTerms] = useState<PublicTerms | null>(null);
  const [openMatches, setOpenMatches] = useState<AppMatch[]>([]);
  const [myMatches, setMyMatches] = useState<AppMatch[]>([]);
  const [matchesLoading, setMatchesLoading] = useState(ready);
  const [initialAuthError] = useState(() => authCallbackErrorMessage());
  const [authOpen, setAuthOpen] = useState(Boolean(initialAuthError));
  const [authMode, setAuthMode] = useState<AuthMode>('signin');
  const [authCallbackError, setAuthCallbackError] = useState<string | null>(initialAuthError);
  const [twitchSyncing, setTwitchSyncing] = useState(false);
  const [twitchSyncError, setTwitchSyncError] = useState<string | null>(null);
  const twitchSyncAttempted = useRef<string | null>(null);

  const userIdRef = useRef<string | null>(null);
  const loadSeq = useRef(0);

  const loadAccount = useCallback(async (userId: string, quiet = false) => {
    const seq = ++loadSeq.current;
    try {
      // The signup trigger creates profile + wallet in the same transaction,
      // but retry once in case the session lands a beat before the row is visible.
      let nextProfile = await fetchMyProfile(userId).catch(() => null);
      if (!nextProfile) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        nextProfile = await fetchMyProfile(userId).catch(() => null);
      }
      const [nextWallet, nextLedger, nextCreatorPortal] = await Promise.all([
        fetchMyWallet(userId).catch(() => null),
        fetchMyLedger(userId).catch(() => [] as BackendLedgerRow[]),
        fetchMyCreatorPortal().catch(() => null),
      ]);
      if (seq !== loadSeq.current) return;
      setProfile(nextProfile);
      setWallet(nextWallet);
      setLedger(nextLedger);
      setCreatorPortal(nextCreatorPortal);
    } catch (error) {
      if (!quiet) console.warn('Account load failed:', messageOf(error));
    }
  }, []);

  const refreshCreatorPortal = useCallback(async () => {
    if (!ready || !userIdRef.current) {
      setCreatorPortal(null);
      return;
    }
    try {
      const portal = await fetchMyCreatorPortal();
      setCreatorPortal(portal);
    } catch {
      // Keep the last loaded portal on a transient network error.
    }
  }, [ready]);

  const refreshEmergency = useCallback(async () => {
    if (!ready) return;
    try {
      setEmergencyControls(await fetchEmergencyControls());
    } catch {
      // Keep the last loaded controls on a transient error; demo mode uses local settings.
    }
  }, [ready]);

  const refreshMatches = useCallback(async () => {
    if (!ready) return;
    try {
      const uid = userIdRef.current;
      const [open, mine] = await Promise.all([
        fetchOpenMatches().catch(() => null),
        uid ? fetchMyMatches(uid).catch(() => null) : Promise.resolve(null),
      ]);
      if (open) setOpenMatches(open);
      if (uid) {
        if (mine) setMyMatches(mine);
      } else {
        setMyMatches([]);
      }
    } finally {
      setMatchesLoading(false);
    }
  }, [ready]);

  const refreshTerms = useCallback(async () => {
    if (!ready) return;
    try {
      const next = await fetchPublicTerms();
      setTerms(next);
      publishLiveTerms({ version: next.version, content: next.content, updatedAt: next.updatedAt });
    } catch {
      // Keep the last loaded terms on a transient network error.
    }
  }, [ready]);

  const refresh = useCallback(async () => {
    const uid = userIdRef.current;
    await Promise.all([
      uid ? loadAccount(uid, true) : Promise.resolve(),
      refreshMatches(),
      refreshEmergency(),
      refreshTerms(),
    ]);
  }, [loadAccount, refreshMatches, refreshEmergency, refreshTerms]);

  useEffect(() => {
    publishLivePrePlayProfile(profile);
  }, [profile]);

  useEffect(() => {
    if (!ready) return undefined;
    void refreshTerms();
    const onTermsUpdated = () => void refreshTerms();
    const onOnboardingUpdated = () => {
      const uid = userIdRef.current;
      if (uid) void loadAccount(uid, true);
      void refreshTerms();
    };
    window.addEventListener('vanta:terms-updated', onTermsUpdated);
    window.addEventListener('vanta:onboarding-updated', onOnboardingUpdated);
    return () => {
      window.removeEventListener('vanta:terms-updated', onTermsUpdated);
      window.removeEventListener('vanta:onboarding-updated', onOnboardingUpdated);
    };
  }, [ready, refreshTerms, loadAccount]);

  // Twitch OAuth return: when the session carries a linked Twitch identity but
  // the profile has no verified twitch_user_id yet, sync it through Twitch Helix.
  const userIdForTwitch = session?.user.id ?? null;
  const hasTwitchIdentity = sessionHasTwitchIdentity(session);
  const profileTwitchLinked = Boolean(profile?.twitch_user_id);
  useEffect(() => {
    if (!ready || !userIdForTwitch || !hasTwitchIdentity || !profile || profileTwitchLinked) return;
    if (twitchSyncAttempted.current === userIdForTwitch) return;
    // The ref above guards against re-runs. Do not put twitchSyncing in the deps
    // or drop results via a cleanup flag: setting twitchSyncing(true) re-renders
    // and would cancel this run before the Edge Function answers.
    twitchSyncAttempted.current = userIdForTwitch;
    const uid = userIdForTwitch;
    setTwitchSyncing(true);
    setTwitchSyncError(null);
    syncTwitchOauthProfile()
      .then(async () => {
        const nextProfile = await fetchMyProfile(uid).catch(() => null);
        if (userIdRef.current !== uid) return;
        if (nextProfile) setProfile(nextProfile);
        setTwitchSyncing(false);
      })
      .catch((error) => {
        if (userIdRef.current !== uid) return;
        setTwitchSyncError(messageOf(error));
        setTwitchSyncing(false);
      });
  }, [ready, userIdForTwitch, hasTwitchIdentity, profile, profileTwitchLinked]);

  const retryTwitchSync = useCallback(async () => {
    const id = userIdRef.current;
    if (!id) return;
    twitchSyncAttempted.current = id;
    setTwitchSyncing(true);
    setTwitchSyncError(null);
    try {
      await syncTwitchOauthProfile();
      const nextProfile = await fetchMyProfile(id).catch(() => null);
      if (nextProfile) setProfile(nextProfile);
    } catch (error) {
      setTwitchSyncError(messageOf(error));
    } finally {
      setTwitchSyncing(false);
    }
  }, []);

  // Emergency circuit breakers are a public read (no sign-in required).
  useEffect(() => {
    if (ready) void refreshEmergency();
  }, [ready, refreshEmergency]);

  // Initial session + auth listener.
  useEffect(() => {
    if (!ready) {
      setLoading(false);
      setMatchesLoading(false);
      return undefined;
    }
    let active = true;
    getSession()
      .then(async (next) => {
        if (!active) return;
        setSession(next);
        userIdRef.current = next?.user.id ?? null;
        if (next?.user.id) await loadAccount(next.user.id);
        await refreshMatches();
        if (active) setLoading(false);
      })
      .catch(() => {
        if (active) setLoading(false);
      });

    const unsubscribe = onAuthChange((next) => {
      if (!active) return;
      const prevId = userIdRef.current;
      const nextId = next?.user.id ?? null;
      userIdRef.current = nextId;
      setSession(next);
      if (nextId) setAuthCallbackError(null);
      if (nextId && nextId !== prevId) {
        // Clear stale account data from a previous user before loading the new one.
        setProfile(null);
        setWallet(null);
        setLedger([]);
        setCreatorPortal(null);
        setMyMatches([]);
        void loadAccount(nextId).then(() => refreshMatches());
      } else if (nextId && nextId === prevId) {
        void loadAccount(nextId, true);
      } else if (!nextId) {
        loadSeq.current += 1;
        twitchSyncAttempted.current = null;
        setProfile(null);
        setWallet(null);
        setLedger([]);
        setCreatorPortal(null);
        setMyMatches([]);
        setTwitchSyncError(null);
        void refreshMatches();
      }
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [ready, loadAccount, refreshMatches]);

  // Realtime: wallet, ledger, matches (RLS scopes rows to the signed-in user) + a slow poll fallback.
  const userId = session?.user.id ?? null;
  useEffect(() => {
    if (!ready) return undefined;
    const unsubs: Array<() => void> = [];
    if (userId) {
      unsubs.push(
        subscribeWallet(userId, () => {
          void loadAccount(userId, true);
        }),
        subscribeLedger(userId, () => {
          void loadAccount(userId, true);
        }),
        subscribeMatches(() => {
          void refreshMatches();
        }),
      );
    }
    const poll = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void refreshMatches();
      void refreshEmergency();
      if (userId) void loadAccount(userId, true);
    }, 20000);
    return () => {
      unsubs.forEach((fn) => fn());
      window.clearInterval(poll);
    };
  }, [ready, userId, loadAccount, refreshMatches, refreshEmergency]);

  // Refresh account when the tab becomes visible again.
  useEffect(() => {
    if (!ready) return undefined;
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [ready, refresh]);

  const openAuth = useCallback((mode: AuthMode = 'signin') => {
    setAuthMode(mode);
    setAuthOpen(true);
  }, []);
  const closeAuth = useCallback(() => {
    setAuthOpen(false);
    setAuthCallbackError(null);
  }, []);
  const clearAuthCallbackError = useCallback(() => setAuthCallbackError(null), []);

  const signIn = useCallback(async (email: string, password: string) => {
    await signInWithEmail(email, password);
  }, []);

  const signUp = useCallback(async (email: string, password: string, username: string) => {
    const result = await signUpWithEmail(email, password, username);
    return { needsConfirmation: result.needsConfirmation };
  }, []);

  const resendConfirmation = useCallback(async (email: string) => {
    await resendConfirmationEmail(email);
  }, []);

  const signOut = useCallback(async () => {
    await signOutBackend();
  }, []);

  const walletState = useMemo(() => walletToState(wallet), [wallet]);
  const transactions = useMemo(() => ledgerToTransactions(ledger), [ledger]);

  const value = useMemo<BackendContextValue>(
    () => ({
      ready,
      loading,
      session,
      user: session?.user ? { id: session.user.id, email: session.user.email ?? null } : null,
      profile,
      wallet,
      walletState,
      ledger,
      transactions,
      creatorPortal,
      refreshCreatorPortal,
      emergencyControls,
      refreshEmergency,
      terms,
      refreshTerms,
      signedIn: Boolean(session?.user),
      authOpen,
      authMode,
      openAuth,
      closeAuth,
      signIn,
      signUp,
      resendConfirmation,
      signOut,
      refresh,
      openMatches,
      myMatches,
      matchesLoading,
      refreshMatches,
      twitchSyncing,
      twitchSyncError,
      retryTwitchSync,
      authCallbackError,
      clearAuthCallbackError,
    }),
    [
      ready,
      loading,
      session,
      profile,
      wallet,
      walletState,
      ledger,
      transactions,
      creatorPortal,
      refreshCreatorPortal,
      emergencyControls,
      refreshEmergency,
      terms,
      refreshTerms,
      authOpen,
      authMode,
      openAuth,
      closeAuth,
      signIn,
      signUp,
      resendConfirmation,
      signOut,
      refresh,
      openMatches,
      myMatches,
      matchesLoading,
      refreshMatches,
      twitchSyncing,
      twitchSyncError,
      retryTwitchSync,
      authCallbackError,
      clearAuthCallbackError,
    ],
  );

  return <BackendContext.Provider value={value}>{children}</BackendContext.Provider>;
}

export function useBackend(): BackendContextValue {
  const ctx = useContext(BackendContext);
  if (!ctx) throw new Error('useBackend must be used inside <BackendProvider>.');
  return ctx;
}

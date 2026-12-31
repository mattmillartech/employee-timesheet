import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  ENV,
  LOCALSTORAGE_AUTH_SESSION_KEY,
  SCOPES,
  SILENT_TOKEN_REFRESH_TIMEOUT_MS,
  TOKEN_EXPIRY_BUFFER_MS,
  TOKEN_PROACTIVE_REFRESH_MS,
} from '@/lib/constants';
import { bindEntryDraftSession, resetEntryDraftStore } from '@/lib/entryDraftStore';
import { fetchUserInfo } from '@/lib/sheetsApi';
import { SESSION_EXPIRED_MESSAGE, translateError } from '@/lib/errorMessages';

export type AuthStatus =
  | 'bootstrapping'
  | 'signed-out'
  | 'signing-in'
  | 'signed-in'
  | 'reauth-required'
  | 'unauthorized'
  | 'error';

export type AuthState = {
  status: AuthStatus;
  email: string | null;
  /** Millisecond epoch at which the current access token expires. */
  expiresAt: number | null;
  error: string | null;
  /** Monotonic generation bumped on sign-in of a different account or sign-out. */
  accountGeneration: number;
};

type AuthContextValue = AuthState & {
  signIn: () => void;
  cancelSignIn: () => void;
  signOut: () => void;
  /** Synchronously reads the current account generation for async fencing. */
  getAccountGeneration: () => number;
  /**
   * Returns a valid access token. If the current one is expired or missing,
   * silently refreshes via GIS `prompt: ''`. Throws if the user is not signed in.
   */
  getToken: (opts?: { forceRefresh?: boolean }) => Promise<string>;
};

type TokenPrompt = '' | 'consent';

type TokenResult = {
  token: string;
  expiresAt: number;
};

type ActiveTokenRequest = {
  id: number;
  clientId: number;
  prompt: TokenPrompt;
  promise: Promise<TokenResult>;
  resolve: (result: TokenResult) => void;
  reject: (err: Error) => void;
  timeoutId: number | null;
};

const AuthContext = createContext<AuthContextValue | null>(null);

type StoredSession = {
  email: string;
  token: string;
  expiresAt: number;
};

function readStoredSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(LOCALSTORAGE_AUTH_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSession>;
    if (
      typeof parsed.email === 'string' &&
      typeof parsed.token === 'string' &&
      typeof parsed.expiresAt === 'number'
    ) {
      return { email: parsed.email, token: parsed.token, expiresAt: parsed.expiresAt };
    }
  } catch {
    // malformed blob — fall through to null
  }
  return null;
}

function writeStoredSession(session: StoredSession): void {
  try {
    localStorage.setItem(LOCALSTORAGE_AUTH_SESSION_KEY, JSON.stringify(session));
  } catch {
    // localStorage might be disabled; silent-fail is fine.
  }
}

function clearStoredSession(): void {
  try {
    localStorage.removeItem(LOCALSTORAGE_AUTH_SESSION_KEY);
  } catch {
    // ignore
  }
}

async function waitForGis(): Promise<NonNullable<Window['google']>> {
  const existing = window.google;
  if (existing?.accounts?.oauth2) return existing;
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 10_000;
    const tick = (): void => {
      if (window.google?.accounts?.oauth2) {
        resolve(window.google);
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error('Google Identity Services failed to load within 10s'));
        return;
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

export function AuthProvider({ children }: { children: ReactNode }): JSX.Element {
  const [state, setState] = useState<AuthState>({
    status: 'bootstrapping',
    email: null,
    expiresAt: null,
    error: null,
    accountGeneration: 0,
  });

  // Persisted across reloads via localStorage (writes happen on every token
  // update + sign-in, cleared on signOut). See writeStoredSession below.
  const tokenRef = useRef<string | null>(null);
  const tokenExpiresAtRef = useRef<number | null>(null);
  const emailRef = useRef<string | null>(null);
  const accountGenerationRef = useRef(0);
  const tokenClientRef = useRef<{ client: GisTokenClient; clientId: number } | null>(null);
  const clientIdRef = useRef(0);
  const requestIdRef = useRef(0);
  // Monotonic identity for interactive sign-in attempts (covering both the GIS
  // consent request and the post-GIS fetchUserInfo verification). Incremented
  // on every new signIn, cancelSignIn, signOut, or unmount so late awaits from
  // superseded attempts can never publish, revoke, clear, or fail newer state.
  const signInAttemptIdRef = useRef(0);
  const activeSignInAttemptRef = useRef<number | null>(null);
  // Tracks the single active GIS token request (its monotonic id, owning
  // clientId, prompt type, settlement callbacks, and optional silent-refresh
  // timeout). Concurrent requests of the same prompt coalesce onto the active
  // promise, while an interactive 'consent' request supersedes any in-flight
  // silent refresh immediately.
  const inFlightRef = useRef<ActiveTokenRequest | null>(null);

  const getAccountGeneration = useCallback((): number => accountGenerationRef.current, []);

  const persistCurrent = useCallback((): void => {
    if (tokenRef.current && tokenExpiresAtRef.current && emailRef.current) {
      writeStoredSession({
        email: emailRef.current,
        token: tokenRef.current,
        expiresAt: tokenExpiresAtRef.current,
      });
    }
  }, []);

  const clearActiveRequest = useCallback((req: ActiveTokenRequest): void => {
    if (req.timeoutId !== null) {
      window.clearTimeout(req.timeoutId);
      req.timeoutId = null;
    }
    if (inFlightRef.current?.id === req.id) {
      inFlightRef.current = null;
    }
  }, []);

  const abandonActiveRequest = useCallback(
    (req: ActiveTokenRequest, err: Error): void => {
      clearActiveRequest(req);
      // Discard the cached GIS client so any late callback/error_callback from
      // this timed-out, cancelled, or superseded request carries an obsolete
      // clientId and cannot settle a newer token request.
      tokenClientRef.current = null;
      req.reject(err);
    },
    [clearActiveRequest],
  );

  const initTokenClient = useCallback(async (): Promise<{
    client: GisTokenClient;
    clientId: number;
  }> => {
    if (tokenClientRef.current) return tokenClientRef.current;
    const google = await waitForGis();
    if (!ENV.googleClientId) {
      throw new Error('VITE_GOOGLE_CLIENT_ID is not set');
    }
    const clientId = ++clientIdRef.current;
    const client = google.accounts.oauth2.initTokenClient({
      client_id: ENV.googleClientId,
      scope: SCOPES,
      callback: (response) => {
        const active = inFlightRef.current;
        if (!active || active.clientId !== clientId) return;
        if (response.error) {
          clearActiveRequest(active);
          active.reject(new Error(response.error));
          // Do NOT set status: 'error' here. The caller (signIn / bootstrap /
          // getToken) decides how this failure affects UI state.
          return;
        }
        const expiresAt = Date.now() + response.expires_in * 1000;
        // For interactive consent, defer updating tokenRef and localStorage
        // until completeSignIn verifies userinfo and allowlist, so queued
        // operations from a prior account can never read a new account's token.
        if (active.prompt === '') {
          tokenRef.current = response.access_token;
          tokenExpiresAtRef.current = expiresAt;
          persistCurrent();
        }
        clearActiveRequest(active);
        active.resolve({ token: response.access_token, expiresAt });
      },
      error_callback: (err) => {
        const active = inFlightRef.current;
        if (!active || active.clientId !== clientId) return;
        clearActiveRequest(active);
        active.reject(new Error(err.message || err.type || 'auth error'));
      },
    });
    const entry = { client, clientId };
    tokenClientRef.current = entry;
    return entry;
  }, [clearActiveRequest, persistCurrent]);

  const requestToken = useCallback(
    (prompt: TokenPrompt): Promise<TokenResult> => {
      if (prompt === '' && activeSignInAttemptRef.current !== null) {
        return Promise.reject(new Error('Interactive sign-in is in progress.'));
      }
      const existing = inFlightRef.current;
      if (existing) {
        // Prompt isolation: never coalesce an interactive consent flow onto a
        // silent refresh that may be stalled, and never coalesce a silent
        // refresh onto an interactive consent flow that may authenticate a
        // different account.
        if (prompt === 'consent' && existing.prompt === '') {
          abandonActiveRequest(
            existing,
            new Error('Silent token refresh superseded by interactive sign-in.'),
          );
        } else if (prompt === '' && existing.prompt === 'consent') {
          return Promise.reject(new Error('Interactive sign-in is in progress.'));
        } else {
          return existing.promise;
        }
      }

      const id = ++requestIdRef.current;
      let resolveFn!: (result: TokenResult) => void;
      let rejectFn!: (err: Error) => void;
      const promise = new Promise<TokenResult>((resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;
      });

      const req: ActiveTokenRequest = {
        id,
        clientId: 0,
        prompt,
        promise,
        resolve: resolveFn,
        reject: rejectFn,
        timeoutId: null,
      };
      inFlightRef.current = req;

      // Apply the bounded timeout only to silent refreshes (`prompt: ''`),
      // never to interactive `prompt: 'consent'` popups.
      if (prompt === '') {
        req.timeoutId = window.setTimeout(() => {
          if (inFlightRef.current?.id !== req.id) return;
          abandonActiveRequest(
            req,
            new Error('Silent token refresh timed out. Please sign in again.'),
          );
        }, SILENT_TOKEN_REFRESH_TIMEOUT_MS);
      }

      void (async () => {
        try {
          const { client, clientId } = await initTokenClient();
          if (inFlightRef.current?.id !== req.id) return;
          req.clientId = clientId;
          // `hint` pre-fills the account so multi-account users don't get an
          // account picker on silent refresh — without it, GIS often prompts
          // even with prompt: '' once the previous access token expires.
          const config: { prompt: TokenPrompt; hint?: string } = { prompt };
          if (emailRef.current) config.hint = emailRef.current;
          client.requestAccessToken(config);
        } catch (err) {
          if (inFlightRef.current?.id !== req.id) return;
          clearActiveRequest(req);
          req.reject(err instanceof Error ? err : new Error(String(err)));
        }
      })();

      return promise;
    },
    [abandonActiveRequest, clearActiveRequest, initTokenClient],
  );

  const completeSignIn = useCallback(
    async (token: string, expiresAt: number, attemptId: number): Promise<void> => {
      if (signInAttemptIdRef.current !== attemptId) return;
      // Verify email allowlist via userinfo.
      const userinfo = await fetchUserInfo(token);
      if (signInAttemptIdRef.current !== attemptId) return;
      activeSignInAttemptRef.current = null;
      const email = (userinfo.email ?? '').toLowerCase();
      // Empty allowlist = any Google account that passed GCP OAuth can sign
      // in; non-empty = strict allowlist match required.
      const hasAllowlist = ENV.allowedGoogleEmails.length > 0;
      const allowed = !hasAllowlist || ENV.allowedGoogleEmails.includes(email);
      if (!allowed) {
        if (window.google) {
          window.google.accounts.oauth2.revoke(token, () => undefined);
        }
        accountGenerationRef.current += 1;
        tokenRef.current = null;
        tokenExpiresAtRef.current = null;
        emailRef.current = null;
        clearStoredSession();
        resetEntryDraftStore();
        setState({
          status: 'unauthorized',
          email,
          expiresAt: null,
          error: null,
          accountGeneration: accountGenerationRef.current,
        });
        return;
      }
      const prevEmail = emailRef.current?.toLowerCase() ?? null;
      if (prevEmail !== email) {
        accountGenerationRef.current += 1;
        resetEntryDraftStore({ userEmail: email });
      } else {
        bindEntryDraftSession({ userEmail: email });
      }
      tokenRef.current = token;
      tokenExpiresAtRef.current = expiresAt;
      emailRef.current = email;
      persistCurrent();
      setState({
        status: 'signed-in',
        email,
        expiresAt,
        error: null,
        accountGeneration: accountGenerationRef.current,
      });
    },
    [persistCurrent],
  );

  const signIn = useCallback((): void => {
    const attemptId = ++signInAttemptIdRef.current;
    activeSignInAttemptRef.current = attemptId;
    const activeEmail = emailRef.current;
    setState((prev) => ({
      status: 'signing-in',
      email: activeEmail,
      expiresAt: null,
      error: null,
      accountGeneration: prev.accountGeneration,
    }));
    void (async () => {
      try {
        const { token, expiresAt } = await requestToken('consent');
        if (signInAttemptIdRef.current !== attemptId) return;
        await completeSignIn(token, expiresAt, attemptId);
      } catch (err) {
        if (signInAttemptIdRef.current !== attemptId) return;
        activeSignInAttemptRef.current = null;
        const message = translateError(err, 'auth');
        setState((prev) => {
          // If cancelSignIn or signOut already left signing-in, keep that state.
          if (prev.status !== 'signing-in') return prev;
          if (emailRef.current) {
            return {
              status: 'reauth-required',
              email: emailRef.current,
              expiresAt: null,
              error: message,
              accountGeneration: prev.accountGeneration,
            };
          }
          return {
            status: 'error',
            email: null,
            expiresAt: null,
            error: message,
            accountGeneration: prev.accountGeneration,
          };
        });
      }
    })();
  }, [requestToken, completeSignIn]);

  const cancelSignIn = useCallback((): void => {
    signInAttemptIdRef.current += 1;
    activeSignInAttemptRef.current = null;
    const active = inFlightRef.current;
    if (active && active.prompt === 'consent') {
      abandonActiveRequest(active, new Error('Sign-in was cancelled.'));
    }
    setState((prev) => {
      if (prev.status !== 'signing-in') return prev;
      if (emailRef.current) {
        return {
          status: 'reauth-required',
          email: emailRef.current,
          expiresAt: null,
          error: 'Sign-in was cancelled. Click Sign in with Google to try again.',
          accountGeneration: prev.accountGeneration,
        };
      }
      return {
        status: 'signed-out',
        email: null,
        expiresAt: null,
        error: 'Sign-in was cancelled. Click Sign in with Google to try again.',
        accountGeneration: prev.accountGeneration,
      };
    });
  }, [abandonActiveRequest]);

  const signOut = useCallback((): void => {
    signInAttemptIdRef.current += 1;
    activeSignInAttemptRef.current = null;
    accountGenerationRef.current += 1;
    if (inFlightRef.current) {
      abandonActiveRequest(inFlightRef.current, new Error('Signed out.'));
    }
    const token = tokenRef.current;
    if (token && window.google) {
      window.google.accounts.oauth2.revoke(token, () => undefined);
    }
    tokenRef.current = null;
    tokenExpiresAtRef.current = null;
    emailRef.current = null;
    clearStoredSession();
    resetEntryDraftStore();
    setState({
      status: 'signed-out',
      email: null,
      expiresAt: null,
      error: null,
      accountGeneration: accountGenerationRef.current,
    });
  }, [abandonActiveRequest]);

  const getToken = useCallback(
    async ({ forceRefresh = false }: { forceRefresh?: boolean } = {}): Promise<string> => {
      const token = tokenRef.current;
      const expiresAt = tokenExpiresAtRef.current;
      const stillValid =
        token !== null && expiresAt !== null && expiresAt - TOKEN_EXPIRY_BUFFER_MS > Date.now();
      if (!forceRefresh && stillValid) return token;
      const startGeneration = accountGenerationRef.current;
      const startSignInAttempt = signInAttemptIdRef.current;
      try {
        const { token: fresh } = await requestToken('');
        if (
          accountGenerationRef.current !== startGeneration ||
          signInAttemptIdRef.current !== startSignInAttempt
        ) {
          throw new Error('Sign-in state changed during silent token refresh.');
        }
        persistCurrent();
        setState((prev) => ({ ...prev, expiresAt: tokenExpiresAtRef.current }));
        return fresh;
      } catch (err) {
        // Silent refresh failed (stale browser Google session, blocked popup,
        // or timeout). If an interactive sign-in or sign-out already superseded
        // this refresh, leave the newer session/sign-in state undisturbed.
        // Otherwise clear the expired token and request in-place
        // re-authentication while keeping the active email and mounted routes
        // intact so unsaved edits survive.
        const isSupersededBySignIn =
          inFlightRef.current?.prompt === 'consent' ||
          activeSignInAttemptRef.current !== null ||
          signInAttemptIdRef.current !== startSignInAttempt ||
          accountGenerationRef.current !== startGeneration;
        if (!isSupersededBySignIn) {
          translateError(err, 'auth');
          tokenRef.current = null;
          tokenExpiresAtRef.current = null;
          clearStoredSession();
          if (!emailRef.current) {
            resetEntryDraftStore();
          }
          setState((prev) => {
            if (prev.status === 'signing-in') return prev;
            if (emailRef.current) {
              return {
                status: 'reauth-required',
                email: emailRef.current,
                expiresAt: null,
                error: 'Your session expired. Sign in with Google to continue.',
                accountGeneration: prev.accountGeneration,
              };
            }
            accountGenerationRef.current += 1;
            return {
              status: 'signed-out',
              email: null,
              expiresAt: null,
              error: SESSION_EXPIRED_MESSAGE,
              accountGeneration: accountGenerationRef.current,
            };
          });
        }
        throw err instanceof Error ? err : new Error(String(err));
      }
    },
    [requestToken, persistCurrent],
  );

  // Bootstrap. Goal: a reload should NEVER bounce the user back to the GIS
  // consent flow if they have a stored session — that flow is long because
  // the OAuth client is unverified, and the maintainer reloads often.
  //
  // Strategy: optimistically restore from localStorage and mark the user
  // signed-in immediately. Skip the userinfo round-trip on bootstrap (the
  // allowlist was already enforced when they signed in originally; the
  // first real Sheets API call still 401s if the token's revoked). If the
  // stored token is past expiry, fire a silent refresh in the background —
  // hint-pre-filled to the cached email so GIS doesn't pop a picker. If
  // the silent refresh fails, the next API call's 401 path or an explicit
  // sign-out is what eventually clears the session, not bootstrap itself.
  useEffect(() => {
    let cancelled = false;
    const stored = readStoredSession();
    if (!stored) {
      resetEntryDraftStore();
      setState({
        status: 'signed-out',
        email: null,
        expiresAt: null,
        error: null,
        accountGeneration: accountGenerationRef.current,
      });
      return;
    }
    const normalizedEmail = stored.email.toLowerCase();
    accountGenerationRef.current += 1;
    tokenRef.current = stored.token;
    tokenExpiresAtRef.current = stored.expiresAt;
    emailRef.current = normalizedEmail;
    bindEntryDraftSession({ userEmail: normalizedEmail });
    setState({
      status: 'signed-in',
      email: normalizedEmail,
      expiresAt: stored.expiresAt,
      error: null,
      accountGeneration: accountGenerationRef.current,
    });
    // If the access token is past its useful life, kick off a silent refresh
    // in the background. We don't block the UI on this — the user is already
    // viewing the app; the new token (or the failure to get one) just shows
    // up on the next API call via getToken's existing refresh path.
    const stillValid = stored.expiresAt - TOKEN_EXPIRY_BUFFER_MS > Date.now();
    if (!stillValid) {
      const startGeneration = accountGenerationRef.current;
      const startSignInAttempt = signInAttemptIdRef.current;
      void (async () => {
        try {
          await requestToken('');
          if (
            cancelled ||
            accountGenerationRef.current !== startGeneration ||
            signInAttemptIdRef.current !== startSignInAttempt
          ) {
            return;
          }
          persistCurrent();
          setState((prev) => ({ ...prev, expiresAt: tokenExpiresAtRef.current }));
        } catch {
          // Silent refresh failed (Google session ended, consent revoked,
          // third-party cookies blocked, etc.). Leave the user "optimistically
          // signed in" — getToken will retry on the next API call and surface
          // a useful error if it really can't refresh. Forcing them out here
          // is the loop the user explicitly asked us to break.
        }
      })();
    }
    return () => {
      cancelled = true;
    };
    // Only on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Proactive refresh while signed in. Keeps the access token comfortably
  // ahead of expiry so the next user action never has to wait on an
  // on-demand refresh — which is what triggers the popup-blocked failure
  // path when the browser's Google session has gone stale. Only runs while
  // the tab is visible: a refresh fired in a backgrounded tab has no user
  // gesture and adds no value vs. waiting until the user actually returns.
  // Failures are swallowed; the call-driven getToken path is the safety
  // net that bounces to LoginPage if a refresh is truly impossible.
  useEffect(() => {
    if (state.status !== 'signed-in') return;
    const expiresAt = state.expiresAt;
    if (expiresAt === null) return;

    let cancelled = false;
    let timer: number | undefined;

    const refresh = async (): Promise<void> => {
      if (cancelled) return;
      const startGeneration = accountGenerationRef.current;
      const startSignInAttempt = signInAttemptIdRef.current;
      try {
        await requestToken('');
        if (
          cancelled ||
          accountGenerationRef.current !== startGeneration ||
          signInAttemptIdRef.current !== startSignInAttempt
        ) {
          return;
        }
        persistCurrent();
        setState((prev) => ({ ...prev, expiresAt: tokenExpiresAtRef.current }));
      } catch {
        // Swallow — call-driven getToken handles the unrecoverable case
        // by bouncing the user to LoginPage with a "Session expired" hint.
      }
    };

    const schedule = (): void => {
      if (timer !== undefined) window.clearTimeout(timer);
      if (document.visibilityState !== 'visible') return;
      const delay = Math.max(0, expiresAt - TOKEN_PROACTIVE_REFRESH_MS - Date.now());
      timer = window.setTimeout(() => {
        void refresh();
      }, delay);
    };

    const onVisibility = (): void => {
      if (document.visibilityState !== 'visible') {
        if (timer !== undefined) window.clearTimeout(timer);
        return;
      }
      // If the token already crossed the proactive window while we were
      // hidden, refresh now; otherwise re-arm the timer for the remainder.
      if (expiresAt - TOKEN_PROACTIVE_REFRESH_MS <= Date.now()) {
        void refresh();
      } else {
        schedule();
      }
    };

    schedule();
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [state.status, state.expiresAt, requestToken, persistCurrent]);

  useEffect(() => {
    return () => {
      signInAttemptIdRef.current += 1;
      activeSignInAttemptRef.current = null;
      if (inFlightRef.current?.timeoutId != null) {
        window.clearTimeout(inFlightRef.current.timeoutId);
      }
    };
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ ...state, signIn, cancelSignIn, signOut, getAccountGeneration, getToken }),
    [state, signIn, cancelSignIn, signOut, getAccountGeneration, getToken],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}

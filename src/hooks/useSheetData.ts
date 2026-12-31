import { useCallback } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import {
  AccountSwitchedError,
  isAccountSwitchedError,
  SheetsApiError,
} from '@/lib/sheetsApi';

export { AccountSwitchedError, isAccountSwitchedError };

/**
 * Returns a runner that calls `op(token)` with a valid access token, and
 * on 401 silently refreshes + retries once. Use this to wrap every
 * Sheets API call in the app so token expiry is invisible to the user.
 *
 * Every runner is fenced to the `accountGeneration` active when it was
 * created so queued, 401-retrying, or late-resolving operations from a prior
 * account can never acquire the new account's token, execute writes, or
 * deliver stale responses.
 */
export function useSheetRunner(): <T>(op: (token: string) => Promise<T>) => Promise<T> {
  const { accountGeneration, getAccountGeneration, getToken } = useAuth();

  return useCallback(
    async <T,>(op: (token: string) => Promise<T>): Promise<T> => {
      const assertSameAccount = (): void => {
        if (getAccountGeneration() !== accountGeneration) {
          throw new AccountSwitchedError();
        }
      };

      assertSameAccount();
      const token = await getToken();
      assertSameAccount();
      try {
        const result = await op(token);
        assertSameAccount();
        return result;
      } catch (err) {
        assertSameAccount();
        if (err instanceof SheetsApiError && err.status === 401) {
          const fresh = await getToken({ forceRefresh: true });
          assertSameAccount();
          const retryResult = await op(fresh);
          assertSameAccount();
          return retryResult;
        }
        throw err;
      }
    },
    [accountGeneration, getAccountGeneration, getToken],
  );
}

import { ApiError } from '../api/client.js';

/**
 * A session lost while a screen is open (fiche 10): a `401` on an
 * authenticated call (the session expired or was revoked) empties the cache
 * and leads to the login screen, once until the next login. A refused code
 * (`invalid_code`, on the login screen itself) is not a lost session.
 */
export function sessionLostHandler(actions: { clear: () => void; toLogin: () => void }): (error: unknown) => void {
  let leaving = false;
  return (error) => {
    if (!(error instanceof ApiError) || error.status !== 401 || error.code === 'invalid_code') return;
    if (leaving) return;
    leaving = true;
    actions.clear();
    actions.toLogin();
    // The next login can lose its session again.
    setTimeout(() => {
      leaving = false;
    }, 1_000);
  };
}

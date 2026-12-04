import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client.js';
import { sessionLostHandler } from './sessionLost.js';

describe('a session lost while a screen is open (fiche 10, T00.7)', () => {
  it('a 401 on an authenticated call empties the cache and leads to the login screen, once', () => {
    const clear = vi.fn();
    const toLogin = vi.fn();
    const onError = sessionLostHandler({ clear, toLogin });
    onError(new ApiError(401, 'unauthenticated'));
    onError(new ApiError(401, 'unauthenticated'));
    expect(clear).toHaveBeenCalledTimes(1);
    expect(toLogin).toHaveBeenCalledTimes(1);
  });

  it('a refused code (invalid_code, the login screen itself) and the other refusals change nothing', () => {
    const clear = vi.fn();
    const toLogin = vi.fn();
    const onError = sessionLostHandler({ clear, toLogin });
    onError(new ApiError(401, 'invalid_code'));
    onError(new ApiError(403, 'forbidden_role'));
    onError(new ApiError(409, 'draft_outdated'));
    onError(new Error('network'));
    expect(clear).not.toHaveBeenCalled();
    expect(toLogin).not.toHaveBeenCalled();
  });
});

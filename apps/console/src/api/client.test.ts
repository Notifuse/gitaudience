import { describe, expect, it } from 'vitest';
import { ApiError, apiErrorOf, errorMessage } from './client.js';

describe('refusals of the api in the console', () => {
  it('reads the code of the catalog from the body, unexpected otherwise', () => {
    expect(apiErrorOf(429, { code: 'rate_limited', message: 'x' }).code).toBe('rate_limited');
    expect(apiErrorOf(500, { code: 'database exploded' }).code).toBe('unexpected');
    expect(apiErrorOf(502, undefined).code).toBe('unexpected');
  });

  it('shows the message of the catalog in the language of the interface, never a text of the answer', () => {
    expect(errorMessage(new ApiError(401, 'invalid_code'), 'fr')).toBe('Code invalide ou expiré.');
    expect(errorMessage(new ApiError(429, 'rate_limited'), 'en')).toBe('Too many requests. Try again later.');
    expect(errorMessage(new ApiError(500, 'unexpected'), 'en')).toBeNull();
    expect(errorMessage(new Error('network'), 'en')).toBeNull();
  });
});

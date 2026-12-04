import type { PersonFact, StoredFact } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client.js';
import { correctionRefusal, initialCorrection } from './correction.js';

const roles: StoredFact = {
  key: 'roles',
  label: 'Roles',
  description: '',
  type: 'multi',
  scope: 'person',
  options: [
    { key: 'cto', label: 'CTO' },
    { key: 'backend', label: 'Backend' },
  ],
};

const value = (key: string, extra: { removed?: boolean; pending?: boolean } = {}) => ({
  value: key,
  display: key,
  removed: extra.removed ?? false,
  pending: extra.pending ?? false,
});

const fact = (values: ReturnType<typeof value>[], state: PersonFact['state'] = 'known'): PersonFact => ({
  key: 'roles',
  label: 'Roles',
  type: 'multi',
  scope: 'person',
  state,
  values,
  origin: 'agent',
});

describe('the window « Corriger » (fiche 20)', () => {
  it('a multi starts from its published options only: a removed option, without a box, is not sent', () => {
    expect(initialCorrection(roles, fact([value('cto'), value('consultant', { removed: true })]))).toEqual(['cto']);
    expect(initialCorrection(roles, fact([value('consultant', { removed: true })]))).toEqual([]);
    expect(initialCorrection(roles, fact([], 'not_searched'))).toEqual([]);
  });

  it('a choice starts from « Inconnu » when its value is a removed option; values « à confirmer » are left out', () => {
    const size: StoredFact = { ...roles, key: 'size', type: 'choice', scope: 'company' };
    expect(initialCorrection(size, { ...fact([value('gone', { removed: true })]), type: 'choice' })).toBe('unknown');
    expect(initialCorrection(size, { ...fact([value('cto', { pending: true })]), type: 'choice' })).toBe('unknown');
    expect(initialCorrection(size, { ...fact([value('backend')]), type: 'choice' })).toBe('backend');
  });

  it('tells a fact removed (field) from a value refused (value) and a company fact without employer', () => {
    expect(correctionRefusal(new ApiError(400, 'validation', null, { path: 'field' }))).toBe('field');
    expect(correctionRefusal(new ApiError(400, 'validation', null, { path: 'value' }))).toBe('value');
    expect(correctionRefusal(new ApiError(400, 'validation', null, { path: 'employer' }))).toBe('employer');
    expect(correctionRefusal(new ApiError(400, 'validation'))).toBe('other');
    expect(correctionRefusal(new ApiError(403, 'forbidden_role'))).toBe('other');
  });
});

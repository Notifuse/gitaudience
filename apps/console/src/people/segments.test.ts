import { describe, expect, it } from 'vitest';
import { segmentReason } from './segments.js';

const labels = {
  facts: [{ key: 'roles', label: 'Rôles' }],
  removedFacts: [{ key: 'budget', label: 'Budget annoncé' }],
  removedOptions: [{ factKey: 'roles', key: 'consultant', label: 'Consultant' }],
  profiles: [{ id: 9, name: 'Consultants indépendants' }],
};

describe('why a saved segment is invalid (fiche 19, E-SGS-1)', () => {
  it('names the removed facts, options, archived profiles and the repositories no longer followed', () => {
    expect(
      segmentReason(
        [
          { kind: 'fact', key: 'budget' },
          { kind: 'option', key: 'roles.consultant' },
          { kind: 'profile', key: '9' },
          { kind: 'repo', key: '4' },
          { kind: 'repo', key: '5' },
        ],
        labels,
      ),
    ).toEqual({
      kind: 'removed',
      items: [
        { kind: 'fact', label: 'Budget annoncé' },
        { kind: 'option', factLabel: 'Rôles', label: 'Consultant' },
        { kind: 'profile', name: 'Consultants indépendants' },
        { kind: 'repo' },
      ],
    });
  });

  it('falls back on the keys; an unreadable segment and a removed address have their own reason', () => {
    expect(segmentReason([{ kind: 'option', key: 'gone.x' }], labels)).toEqual({
      kind: 'removed',
      items: [{ kind: 'option', factLabel: 'gone', label: 'x' }],
    });
    expect(segmentReason([{ kind: 'unreadable', key: '' }], labels)).toEqual({ kind: 'unreadable' });
    expect(
      segmentReason(
        [
          { kind: 'fact', key: 'budget' },
          { kind: 'removed_email', key: '' },
        ],
        labels,
      ),
    ).toEqual({ kind: 'removed_email' });
    expect(segmentReason([], labels)).toBeNull();
  });
});

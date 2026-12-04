import { describe, expect, it } from 'vitest';
import {
  type EnrichEvent,
  enrichStates,
  nextEnrichmentCounted,
  nextEnrichState,
  type PendingReason,
  type PersonState,
  pendingReasons,
  personEventKinds,
  requalifyTarget,
  type Transition,
  type TransitionRow,
} from './lifecycle.js';
import { personEventSchema } from './person-events.js';

// Fixed dates: each one is recognisable in an expected queue_at.
const QUEUED = new Date('2026-01-01T00:00:00.000Z'); // queue_at of the start state
const FIRST = new Date('2025-06-01T00:00:00.000Z'); // first_starred_at
const PROFILE = new Date('2026-11-10T00:00:00.000Z'); // profile_updated_at
const NOW = new Date('2026-11-17T12:00:00.000Z'); // moment of the event
const LOCK_BEFORE_PROFILE = new Date('2026-11-09T00:00:00.000Z'); // the profile changed during the lock (E8)
const LOCK_AFTER_PROFILE = new Date('2026-11-11T00:00:00.000Z'); // the profile did not change during the lock

/** Start states: no row yet (E1), each pending reason, and the other states. */
const starts = [
  'none',
  'pending:new',
  'pending:relaunch',
  'pending:profile_changed',
  'pending:requalify',
  'done',
  'to_review',
  'skipped',
  'error',
] as const;
type Start = (typeof starts)[number];

function startState(start: Start): PersonState | null {
  if (start === 'none') return null;
  if (start.startsWith('pending:')) {
    const reason = start.slice('pending:'.length) as PendingReason; // one of the four reasons listed above
    return { enrichState: 'pending', pendingReason: reason, skipReason: null, queueAt: QUEUED };
  }
  if (start === 'skipped')
    return { enrichState: 'skipped', pendingReason: null, skipReason: 'no_public_info', queueAt: QUEUED };
  return {
    enrichState: start as 'done' | 'to_review' | 'error',
    pendingReason: null,
    skipReason: null,
    queueAt: QUEUED,
  };
}

/**
 * The table of the model §4.3, written by hand, one column per start state
 * (in the order of `starts`):
 * - `X`: absent case, `invalid_transition`;
 * - `=`: accepted, enrich_state unchanged (the other columns of the row apply);
 * - `0`: accepted, unchanged, and nothing written (E11 off target, E19; E2 to E4 do not call applyPersonEvent);
 * - `deleted`: E20;
 * - `<state>[:<reason>][@<queue_at>]`: the arrival state.
 */
const table: ReadonlyArray<readonly [TransitionRow, string, EnrichEvent, readonly string[]]> = [
  [
    'E1',
    'person_created',
    { type: 'person_created', firstStarredAt: FIRST },
    ['pending:new@first', 'X', 'X', 'X', 'X', 'X', 'X', 'X', 'X'],
  ],
  ['E2', 'lock_taken', { type: 'lock_taken' }, ['X', '0', '0', '0', '0', 'X', 'X', 'X', 'X']],
  ['E3', 'lock_expired', { type: 'lock_expired' }, ['X', '0', '0', '0', '0', 'X', 'X', 'X', 'X']],
  ['E4', 'refused', { type: 'refused' }, ['X', '0', '0', '0', '0', 'X', 'X', 'X', 'X']],
  ['E5', 'refused_3', { type: 'refused_3' }, ['X', 'error', 'error', 'error', 'error', 'X', 'X', 'X', 'X']],
  [
    'E6',
    'saved_ok',
    { type: 'saved_ok', profileUpdatedAt: PROFILE, lockCreatedAt: LOCK_AFTER_PROFILE },
    ['X', 'done', 'done', 'done', 'done', 'X', 'X', 'X', 'X'],
  ],
  [
    'E6',
    'saved_ok, profile changed exactly when the lock was taken (strict inequality)',
    { type: 'saved_ok', profileUpdatedAt: PROFILE, lockCreatedAt: PROFILE },
    ['X', 'done', 'done', 'done', 'done', 'X', 'X', 'X', 'X'],
  ],
  [
    'E6',
    'saved_ok, profile never changed',
    { type: 'saved_ok', profileUpdatedAt: null, lockCreatedAt: LOCK_AFTER_PROFILE },
    ['X', 'done', 'done', 'done', 'done', 'X', 'X', 'X', 'X'],
  ],
  [
    'E7',
    'saved_to_review',
    { type: 'saved_to_review', profileUpdatedAt: PROFILE, lockCreatedAt: LOCK_AFTER_PROFILE },
    ['X', 'to_review', 'to_review', 'to_review', 'to_review', 'X', 'X', 'X', 'X'],
  ],
  [
    'E8',
    'saved_ok, profile changed during the lock',
    { type: 'saved_ok', profileUpdatedAt: PROFILE, lockCreatedAt: LOCK_BEFORE_PROFILE },
    ['X', '=', '=', 'pending:profile_changed@profile', 'pending:profile_changed@profile', 'X', 'X', 'X', 'X'],
  ],
  [
    'E8',
    'saved_to_review, profile changed during the lock',
    { type: 'saved_to_review', profileUpdatedAt: PROFILE, lockCreatedAt: LOCK_BEFORE_PROFILE },
    ['X', '=', '=', 'pending:profile_changed@profile', 'pending:profile_changed@profile', 'X', 'X', 'X', 'X'],
  ],
  [
    'E9',
    'skipped',
    { type: 'skipped', reason: 'not_a_person' },
    ['X', ...Array(4).fill('skipped:not_a_person'), 'X', 'X', 'X', 'X'],
  ],
  [
    'E10',
    'profile_changed',
    { type: 'profile_changed', profileUpdatedAt: PROFILE },
    [
      'X',
      '=',
      '=',
      'pending:profile_changed@profile',
      'pending:profile_changed@profile',
      ...Array(4).fill('pending:profile_changed@profile'),
    ],
  ],
  [
    'E11',
    'requalified, a target (current enrichment of an earlier version, or an agent score missing or outdated)',
    { type: 'requalified', currentIsTarget: true, firstStarredAt: FIRST },
    ['X', '0', '0', '0', '0', 'pending:requalify@first', 'pending:requalify@first', '0', 'pending:requalify@first'],
  ],
  [
    'E11',
    'requalified, not a target',
    { type: 'requalified', currentIsTarget: false, firstStarredAt: FIRST },
    ['X', '0', '0', '0', '0', '0', '0', '0', '0'],
  ],
  ['E12', 'review_validated', { type: 'review_validated' }, ['X', '=', '=', '=', '=', 'X', 'done', 'done', 'done']],
  [
    'E13',
    'review_hidden, with a current enrichment',
    { type: 'review_hidden', hasCurrentEnrichment: true },
    ['X', '=', '=', '=', '=', '=', 'done', '=', '='],
  ],
  [
    'E13',
    'review_hidden, without a current enrichment',
    { type: 'review_hidden', hasCurrentEnrichment: false },
    ['X', '=', '=', '=', '=', '=', 'skipped:review_hidden', '=', '='],
  ],
  [
    'E14',
    'relaunched',
    { type: 'relaunched', at: NOW },
    [
      'X',
      '=',
      'pending:relaunch@now',
      'pending:relaunch@now',
      'pending:relaunch@now',
      ...Array(4).fill('pending:relaunch@now'),
    ],
  ],
  ['E15', 'override_set', { type: 'override_set' }, ['X', ...Array(8).fill('=')]],
  ['E15', 'override_removed', { type: 'override_removed' }, ['X', ...Array(8).fill('=')]],
  ['E16', 'suspect_changed', { type: 'suspect_changed' }, ['X', ...Array(8).fill('=')]],
  ['E17', 'audience_changed', { type: 'audience_changed' }, ['X', ...Array(8).fill('=')]],
  ['E18', 'gone', { type: 'gone' }, ['X', ...Array(8).fill('=')]],
  ['E19', 'calibration_drawn', { type: 'calibration_drawn' }, ['X', ...Array(8).fill('0')]],
  ['E20', 'excluded', { type: 'excluded' }, Array(9).fill('deleted')],
  ['E21', 'email_removed', { type: 'email_removed' }, ['X', ...Array(8).fill('=')]],
  [
    'E22',
    'enrichment_trimmed, processed person',
    { type: 'enrichment_trimmed', processed: true, firstStarredAt: FIRST },
    ['X', ...Array(8).fill('pending:new@first')],
  ],
  [
    'E22',
    'enrichment_trimmed, unprocessed person',
    { type: 'enrichment_trimmed', processed: false, firstStarredAt: FIRST },
    ['X', ...Array(8).fill('0')],
  ],
];

const dates: Record<string, Date> = { first: FIRST, profile: PROFILE, now: NOW };

function expectedTransition(row: TransitionRow, start: Start, cell: string): Transition {
  if (cell === 'X') return { outcome: 'invalid_transition' };
  if (cell === 'deleted') return { outcome: 'deleted', row: 'E20' };
  const before = startState(start);
  if (cell === '=' || cell === '0') {
    if (before === null) throw new Error('an unchanged cell needs a start state');
    return { outcome: 'accepted', row, state: before, writes: cell === '=' };
  }
  const [head = '', at] = cell.split('@');
  const [enrichState, reason] = head.split(':');
  const queueAt = at === undefined ? (before?.queueAt ?? QUEUED) : dates[at];
  if (queueAt === undefined) throw new Error(`unknown date ${at}`);
  const state: PersonState = {
    enrichState: enrichState as PersonState['enrichState'], // a state of the table above
    pendingReason: enrichState === 'pending' ? (reason as PendingReason) : null,
    skipReason: enrichState === 'skipped' ? (reason as PersonState['skipReason']) : null,
    queueAt,
  };
  return { outcome: 'accepted', row, state, writes: true };
}

const cases = table.flatMap(([row, label, event, cells]) =>
  starts.map((start, index) => {
    const cell = cells[index];
    if (cell === undefined) throw new Error(`${row} ${label}: missing cell for ${start}`);
    return { row, label, event, start, cell };
  }),
);

describe('nextEnrichState (model §4.3)', () => {
  it('T14.1 the expected table has one cell per start state and covers E1 to E22', () => {
    for (const [row, label, , cells] of table) expect(cells, `${row} ${label}`).toHaveLength(starts.length);
    expect(new Set(table.map(([row]) => row))).toEqual(new Set(Array.from({ length: 22 }, (_, i) => `E${i + 1}`)));
    expect(starts.filter((start) => start.startsWith('pending:'))).toHaveLength(pendingReasons.length);
    expect(new Set(starts.map((start) => start.split(':')[0]))).toEqual(new Set(['none', ...enrichStates]));
  });

  it.each(cases)('T14.1 $row $label from $start → $cell', ({ row, event, start, cell }) => {
    expect(nextEnrichState(startState(start), event)).toEqual(expectedTransition(row, start, cell));
  });

  it('T14.1 E8, E10 and E14 keep the queue date of a reason with a strictly better rank', () => {
    const relaunched = startState('pending:relaunch');
    const kept = nextEnrichState(relaunched, { type: 'profile_changed', profileUpdatedAt: PROFILE });
    expect(kept).toEqual({ outcome: 'accepted', row: 'E10', state: relaunched, writes: true });
    for (const type of ['saved_ok', 'saved_to_review'] as const) {
      const saved = nextEnrichState(relaunched, {
        type,
        profileUpdatedAt: PROFILE,
        lockCreatedAt: LOCK_BEFORE_PROFILE,
      });
      expect(saved).toEqual({ outcome: 'accepted', row: 'E8', state: relaunched, writes: true });
    }
    const fresh = startState('pending:new');
    expect(nextEnrichState(fresh, { type: 'relaunched', at: NOW })).toEqual({
      outcome: 'accepted',
      row: 'E14',
      state: fresh,
      writes: true,
    });
  });
});

describe('the target of E11, v16 (model §4.2, #107)', () => {
  const profiles = [
    { id: 1, currentVersion: 2 },
    { id: 4, currentVersion: 1 },
  ];
  const current = { configVersion: 3, profileVersions: { '1': 2, '4': 1 }, scoredProfileIds: ['1', '4'] };

  it('is a person whose current enrichment is of an earlier configuration version, its scores up to date', () => {
    expect(requalifyTarget(current, 3, profiles)).toBe(false);
    expect(requalifyTarget(current, 4, profiles)).toBe(true);
  });

  it('is a person without an agent score for an active profile (a profile created after), or with an outdated one', () => {
    expect(requalifyTarget({ ...current, profileVersions: { '1': 2 }, scoredProfileIds: ['1'] }, 3, profiles)).toBe(
      true,
    );
    expect(requalifyTarget({ ...current, profileVersions: { '1': 1, '4': 1 } }, 3, profiles)).toBe(true);
    // A profile archived since (not active) never makes a target.
    expect(requalifyTarget({ ...current, profileVersions: { '1': 2, '4': 1, '9': 1 } }, 3, profiles)).toBe(false);
  });

  it('is nobody without a published version, nor a person without a current enrichment', () => {
    expect(requalifyTarget(current, null, profiles)).toBe(false);
    expect(requalifyTarget(null, 3, profiles)).toBe(false);
  });
});

describe('person_events.kind and enrichment_counted, v17 (model §4.3, #118, #120)', () => {
  it('T14.1 has email_removed (E21) and enrichment_trimmed (E22) with empty detail', () => {
    expect(personEventKinds).toContain('email_removed');
    expect(personEventKinds).toContain('enrichment_trimmed');
    expect(personEventSchema.safeParse({ kind: 'enrichment_trimmed', detail: {} }).success).toBe(true);
    expect(personEventSchema.safeParse({ kind: 'enrichment_trimmed', detail: { extra: 1 } }).success).toBe(false);
  });

  it('T14.1 nextEnrichmentCounted flips to true on E5–E9 and E15 override_set, stays true on E10–E14/override_removed/E16–E21, and flips back to false only on E22', () => {
    expect(nextEnrichmentCounted(false, { type: 'person_created', firstStarredAt: FIRST })).toBe(false);
    for (const event of [
      { type: 'refused_3' } as const,
      { type: 'saved_ok', profileUpdatedAt: null, lockCreatedAt: NOW } as const,
      { type: 'saved_to_review', profileUpdatedAt: null, lockCreatedAt: NOW } as const,
      { type: 'skipped', reason: 'no_public_info' } as const,
      { type: 'override_set' } as const,
    ]) {
      expect(nextEnrichmentCounted(false, event), event.type).toBe(true);
      expect(nextEnrichmentCounted(true, event), event.type).toBe(true);
    }
    for (const event of [
      { type: 'profile_changed', profileUpdatedAt: PROFILE } as const,
      { type: 'requalified', currentIsTarget: true, firstStarredAt: FIRST } as const,
      { type: 'review_validated' } as const,
      { type: 'review_hidden', hasCurrentEnrichment: true } as const,
      { type: 'relaunched', at: NOW } as const,
      { type: 'override_removed' } as const,
      { type: 'suspect_changed' } as const,
      { type: 'audience_changed' } as const,
      { type: 'gone' } as const,
      { type: 'calibration_drawn' } as const,
      { type: 'email_removed' } as const,
    ]) {
      expect(nextEnrichmentCounted(false, event), `${event.type}:false`).toBe(false);
      expect(nextEnrichmentCounted(true, event), `${event.type}:true`).toBe(true);
    }
    expect(nextEnrichmentCounted(true, { type: 'enrichment_trimmed', processed: true, firstStarredAt: FIRST })).toBe(
      false,
    );
    expect(nextEnrichmentCounted(false, { type: 'enrichment_trimmed', processed: false, firstStarredAt: FIRST })).toBe(
      false,
    );
  });
});

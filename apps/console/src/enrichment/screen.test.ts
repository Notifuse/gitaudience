import type { ApiTokenView, EnrichmentScreenView } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import {
  agentConnected,
  calibrationCounts,
  calibrationStage,
  type EnrichmentRow,
  pendingDetail,
  pollInterval,
  profileScore,
  profilesOutOfStep,
  progressShares,
  requalification,
  roleValues,
} from './screen.js';

const row = (state: EnrichmentRow['enrichState'], personId = 1): EnrichmentRow => ({
  personId,
  login: `p${personId}`,
  roles: null,
  profile: null,
  confidence: null,
  sources: null,
  enrichState: state,
});

function view(overrides: Partial<EnrichmentScreenView> = {}): EnrichmentScreenView {
  return {
    phase: 'calibration',
    openedAt: null,
    configVersion: 5,
    progress: { audience: 0, enriched: 0, pending: 0, toReview: 0, skipped: 0, error: 0 },
    calibration: { drawn: false, count: 0, people: [] },
    recent: [],
    requalify: { configOutdated: 0, profileMissing: 0, profileOutdated: 0, total: 0 },
    lastRequalification: null,
    ...overrides,
  };
}

const run = (overrides: Partial<NonNullable<EnrichmentScreenView['lastRequalification']>>) => ({
  runId: 7,
  status: 'complete' as const,
  expected: 2,
  done: 2,
  startedAt: '2026-11-22T09:12:00.000Z',
  stopped: null,
  ...overrides,
});

describe('the screen Enrichissement (fiche 14, maquettes V2-Enrichment)', () => {
  it('tells the four stages of the calibration from the phase and the draw', () => {
    expect(calibrationStage(view())).toEqual({ kind: 'notDrawn' });
    const drawn = view({ calibration: { drawn: true, count: 3, people: [row('done'), row('pending'), row('error')] } });
    expect(calibrationStage(drawn)).toEqual({ kind: 'drawn', count: 3, done: 2 });
    expect(calibrationStage({ ...drawn, phase: 'open' })).toEqual({ kind: 'openDrawn', count: 3, done: 2 });
    expect(calibrationStage(view({ phase: 'open' }))).toEqual({ kind: 'openWithout' });
  });

  it('counts the people of the calibration by state; « traitées » are those no longer pending', () => {
    const people = [row('done'), row('done'), row('to_review'), row('skipped'), row('error'), row('pending')];
    expect(calibrationCounts(people)).toEqual({ done: 5, enriched: 2, toReview: 1, skipped: 1, error: 1 });
    expect(calibrationCounts([])).toEqual({ done: 0, enriched: 0, toReview: 0, skipped: 0, error: 0 });
  });

  it('gives the sub-text of « En attente » by the phase (open, drawn, before the draw)', () => {
    expect(pendingDetail(view({ phase: 'open' }))).toEqual({ kind: 'open' });
    expect(pendingDetail(view({ calibration: { drawn: true, count: 50, people: [] } }))).toEqual({
      kind: 'drawn',
      count: 50,
    });
    expect(pendingDetail(view())).toEqual({ kind: 'notDrawn' });
  });

  it('gives the shares of the bar on the audience, and none on an empty audience', () => {
    const shares = progressShares({ audience: 200, enriched: 100, pending: 50, toReview: 20, skipped: 20, error: 10 });
    expect(shares).toEqual({ enriched: 50, pending: 25, toReview: 10, skipped: 10, error: 5 });
    expect(progressShares(view().progress)).toEqual({ enriched: 0, pending: 0, toReview: 0, skipped: 0, error: 0 });
  });

  it('shows the requalification proposed, or « Aucune personne à requalifier », without a pass', () => {
    const total = { configOutdated: 3, profileMissing: 0, profileOutdated: 1, total: 3 };
    expect(requalification(view({ requalify: total }))).toEqual({
      pass: null,
      proposed: true,
      causes: ['configOutdated', 'profileOutdated'],
    });
    expect(requalification(view())).toEqual({ pass: null, proposed: false, causes: [] });
  });

  it('shows a pass running alone, without the total nor « Requalifier »', () => {
    const running = run({ status: 'running', done: 1 });
    expect(
      requalification(
        view({
          requalify: { configOutdated: 3, profileMissing: 0, profileOutdated: 0, total: 3 },
          lastRequalification: running,
        }),
      ),
    ).toEqual({ pass: { kind: 'running', run: running }, proposed: false, causes: [] });
  });

  it('shows a pass stopped « à relancer » or failed above the total, and a pass without target alone', () => {
    const requalify = { configOutdated: 0, profileMissing: 2, profileOutdated: 0, total: 2 };
    const stopped = run({ status: 'incomplete', stopped: 'outdated', done: 1 });
    expect(requalification(view({ requalify, lastRequalification: stopped }))).toEqual({
      pass: { kind: 'stopped', run: stopped },
      proposed: true,
      causes: ['profileMissing'],
    });
    const failed = run({ status: 'failed', done: 1 });
    expect(requalification(view({ requalify, lastRequalification: failed })).pass).toEqual({
      kind: 'failed',
      run: failed,
    });
    const empty = run({ status: 'complete', expected: 0, done: 0 });
    expect(requalification(view({ lastRequalification: empty }))).toEqual({
      pass: { kind: 'empty' },
      proposed: false,
      causes: [],
    });
    // A pass done with people requalified says nothing more: the total of now is shown.
    expect(requalification(view({ requalify, lastRequalification: run({}) })).pass).toBeNull();
    // An incomplete pass that was not stopped by a publication is not « à relancer ».
    expect(requalification(view({ lastRequalification: run({ status: 'incomplete' }) })).pass).toBeNull();
  });

  it('reads the roles of a row: none without an enrichment, unknown, not searched, the option keys', () => {
    expect(roleValues(null)).toEqual({ kind: 'none' });
    expect(roleValues({ state: 'unknown' })).toEqual({ kind: 'unknown' });
    expect(roleValues({ state: 'not_searched' })).toEqual({ kind: 'not_searched' });
    expect(roleValues({ state: 'known', value: ['cto', 'consultant'], removed: true })).toEqual({
      kind: 'values',
      keys: ['cto', 'consultant'],
    });
    expect(roleValues({ state: 'known', value: 'cto' })).toEqual({ kind: 'values', keys: ['cto'] });
  });

  it('calls an agent connected once an "agent" token was used on /mcp', () => {
    const token = (scope: 'agent' | 'read', lastUsedAt: string | null): ApiTokenView => ({
      id: 1,
      name: 'Claude Code',
      prefix: 'ga_live_abc',
      scope,
      createdAt: '2026-11-20T00:00:00.000Z',
      lastUsedAt,
    });
    expect(agentConnected([])).toBe(false);
    expect(agentConnected([token('agent', null), token('read', '2026-11-21T00:00:00.000Z')])).toBe(false);
    expect(agentConnected([token('agent', '2026-11-21T00:00:00.000Z')])).toBe(true);
  });

  it('reads again while the agent or a pass works, and not on a screen at rest', () => {
    expect(pollInterval(view())).toBe(false);
    const calibrating = view({
      calibration: { drawn: true, count: 2, people: [row('done'), row('pending')] },
      progress: { audience: 2, enriched: 1, pending: 1, toReview: 0, skipped: 0, error: 0 },
    });
    expect(pollInterval(calibrating)).toBe(10_000);
    expect(pollInterval(view({ phase: 'open', progress: { ...calibrating.progress } }))).toBe(10_000);
    expect(pollInterval(view({ phase: 'open', lastRequalification: run({ status: 'running' }) }))).toBe(10_000);
    expect(
      pollInterval(
        view({
          phase: 'open',
          progress: { audience: 2, enriched: 2, pending: 0, toReview: 0, skipped: 0, error: 0 },
        }),
      ),
    ).toBe(false);
  });
});

describe('the column « Note : {profil} » (revue du lot 4, point 7)', () => {
  const scored = (profileId: number, personId = 1): EnrichmentRow => ({
    ...row('done', personId),
    profile: { profileId, level: 'high', stale: false },
  });

  it('shows the score only under the profile of the column', () => {
    expect(profileScore(scored(3), { id: 3 })).toEqual({ profileId: 3, level: 'high', stale: false });
    // The first active profile changed between the two reads: the score of profile 3 is not shown under profile 4.
    expect(profileScore(scored(3), { id: 4 })).toBeNull();
    expect(profileScore(row('pending'), { id: 4 })).toBeNull();
    expect(profileScore(scored(3), null)).toBeNull();
  });

  it('tells when a row of the enrichment and the column name two different profiles: both reads are read again', () => {
    const screen = view({ calibration: { drawn: true, count: 2, people: [scored(3, 1), row('pending', 2)] } });
    expect(profilesOutOfStep(screen, { id: 3 })).toBe(false);
    expect(profilesOutOfStep(screen, { id: 4 })).toBe(true);
    // A score while the configuration read has no active profile any more.
    expect(profilesOutOfStep(screen, null)).toBe(true);
    const recent = view({
      recent: [{ ...scored(5, 9), enrichmentId: 1, createdAt: '2026-11-26T10:00:00.000Z', reviewState: 'ok' }],
    });
    expect(profilesOutOfStep(recent, { id: 3 })).toBe(true);
    expect(profilesOutOfStep(view(), { id: 3 })).toBe(false);
  });
});

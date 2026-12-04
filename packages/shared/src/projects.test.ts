import { describe, expect, it } from 'vitest';
import {
  AI_GOAL_COMBINATIONS,
  aiGoals,
  aiGoalsSchema,
  deriveMcpServerName,
  deriveProjectSlug,
  normalizeAiGoals,
  onboardingProgressViewSchema,
  PROJECT_MCP_SERVER_NAME_MAX,
  PROJECT_ONBOARDING_AI_IMPORT_STEP,
  PROJECT_ONBOARDING_DONE,
  PROJECT_ONBOARDING_PUBLISH_FROM_STEP,
  PROJECT_ONBOARDING_PUBLISHED_STEP,
  PROJECT_ONBOARDING_START,
  PROJECT_SLUG_MAX,
  projectDeleteInputSchema,
  projectLeadsToOnboarding,
  projectMcpServerNameChangeSchema,
  projectMcpServerNameSchema,
  projectOnboardingAiImportViewSchema,
  projectOnboardingStepChangeSchema,
  projectSlugSchema,
  RESERVED_PROJECT_SLUGS,
} from './projects.js';

describe('T24.1 deterministic derivation and validation of slug and mcp_server_name (fiche 24, model §2.1)', () => {
  it('T24.1 slug schema: 1..48 lowercase alphanumerics and hyphens, refuses invalid forms and the 6 reserved slugs', () => {
    expect(PROJECT_SLUG_MAX).toBe(48);
    expect(RESERVED_PROJECT_SLUGS).toEqual(['new', 'settings', 'api', 'mcp', 'login', 'health']);

    for (const valid of ['a', '0', 'orbit', 'my-app-2', `a${'b'.repeat(46)}c`]) {
      expect(projectSlugSchema.safeParse(valid).success, valid).toBe(true);
    }
    for (const invalid of [
      '',
      '-a',
      'a-',
      'Orbit',
      'my_app',
      'my.app',
      'my app',
      'a'.repeat(49),
      ...RESERVED_PROJECT_SLUGS,
    ]) {
      expect(projectSlugSchema.safeParse(invalid).success, JSON.stringify(invalid)).toBe(false);
    }
  });

  it('T24.1 deriveProjectSlug normalizes, truncates to 48 chars, resolves collisions via owner-name then -2, -3, and avoids the 6 reserved slugs', () => {
    expect(deriveProjectSlug('OrbitLabs/Orbit')).toBe('orbit');
    expect(deriveProjectSlug('Acme/My_Cool.App--v2')).toBe('my-cool-app-v2');

    // Truncation at 48 characters without a trailing hyphen.
    const longName = `${'a'.repeat(47)}-tail`;
    const derivedLong = deriveProjectSlug(`acme/${longName}`);
    expect(derivedLong).toBe('a'.repeat(47));
    expect(derivedLong.length).toBeLessThanOrEqual(48);
    expect(projectSlugSchema.safeParse(derivedLong).success).toBe(true);

    // Every reserved slug falls back to owner-name.
    for (const reserved of RESERVED_PROJECT_SLUGS) {
      expect(deriveProjectSlug(`acme/${reserved}`)).toBe(`acme-${reserved}`);
    }

    // First collision falls back to owner-name; further collisions append -2, -3.
    expect(deriveProjectSlug('acme/orbit', ['orbit'])).toBe('acme-orbit');
    expect(deriveProjectSlug('acme/orbit', ['orbit', 'acme-orbit'])).toBe('acme-orbit-2');
    expect(deriveProjectSlug('acme/orbit', ['orbit', 'acme-orbit', 'acme-orbit-2'])).toBe('acme-orbit-3');

    // Collision resolution respects the 48-character bound and never leaves a trailing hyphen.
    const longOwner = 'organization-with-a-very-long-name';
    const longRepo = 'repository-with-a-very-long-name-too';
    const first = deriveProjectSlug(`${longOwner}/${longRepo}`);
    const second = deriveProjectSlug(`${longOwner}/${longRepo}`, [first]);
    const third = deriveProjectSlug(`${longOwner}/${longRepo}`, [first, second]);
    expect(first.length).toBeLessThanOrEqual(48);
    expect(second.length).toBeLessThanOrEqual(48);
    expect(third.length).toBeLessThanOrEqual(48);
    expect(third.endsWith('-2')).toBe(true);
    for (const slug of [first, second, third]) {
      expect(projectSlugSchema.safeParse(slug).success, slug).toBe(true);
    }
    expect(new Set([first, second, third]).size).toBe(3);

    // Edge case: repo name made only of punctuation still yields a valid slug.
    const fallback = deriveProjectSlug('acme/___');
    expect(projectSlugSchema.safeParse(fallback).success, fallback).toBe(true);
  });

  it('T24.1 mcp_server_name schema: 1..56 chars, no __, refuses 57 chars and unsafe values', () => {
    expect(PROJECT_MCP_SERVER_NAME_MAX).toBe(56);
    for (const valid of ['gitaudience-orbit', 'ga-prod', 'My_Server2', 'a', `a${'b'.repeat(55)}`]) {
      expect(projectMcpServerNameSchema.safeParse(valid).success, valid).toBe(true);
    }
    for (const invalid of ['-x', '_x', 'a__b', 'x y', 'x,Bash', 'x:y', '', `a${'b'.repeat(56)}`, 'x\ny', 'x\n']) {
      expect(projectMcpServerNameSchema.safeParse(invalid).success, JSON.stringify(invalid)).toBe(false);
    }
    expect(projectMcpServerNameChangeSchema.safeParse({ mcp_server_name: 'gitaudience-orbit' }).success).toBe(true);
    expect(projectMcpServerNameChangeSchema.safeParse({ mcp_server_name: 'gitaudience-orbit', extra: 1 }).success).toBe(
      false,
    );
  });

  it('T24.1 deriveMcpServerName prefixes gitaudience-, truncates to 56 chars, and resolves case-insensitive collisions with -2, -3', () => {
    expect(deriveMcpServerName('orbit')).toBe('gitaudience-orbit');
    expect(deriveMcpServerName('orbit', ['GitAudience-Orbit'])).toBe('gitaudience-orbit-2');
    expect(deriveMcpServerName('orbit', ['gitaudience-orbit', 'GITAUDIENCE-ORBIT-2'])).toBe('gitaudience-orbit-3');

    // A 48-char slug gives gitaudience- (12) + 48 = 60, truncated to 56 chars.
    const slug48 = 'a'.repeat(48);
    const first = deriveMcpServerName(slug48);
    const second = deriveMcpServerName(slug48, [first]);
    expect(first).toHaveLength(56);
    expect(second.length).toBeLessThanOrEqual(56);
    expect(second.endsWith('-2')).toBe(true);
    expect(projectMcpServerNameSchema.safeParse(first).success).toBe(true);
    expect(projectMcpServerNameSchema.safeParse(second).success).toBe(true);
  });
});

describe('ai_goals and project onboarding steps (model §2.1, §4.8, fiche 21)', () => {
  it('ai_goals has 3 cumulative goals and 7 canonical non-empty combinations; refuses empty or duplicates', () => {
    expect(aiGoals).toEqual(['customers', 'traction', 'community']);
    expect(AI_GOAL_COMBINATIONS).toHaveLength(7);
    expect(aiGoalsSchema.parse(['community', 'customers'])).toEqual(['customers', 'community']);
    expect(aiGoalsSchema.parse(['community', 'traction', 'customers'])).toEqual(['customers', 'traction', 'community']);
    expect(normalizeAiGoals(['traction', 'customers'])).toEqual(['customers', 'traction']);
    expect(aiGoalsSchema.safeParse([]).success).toBe(false);
    expect(aiGoalsSchema.safeParse(['customers', 'customers']).success).toBe(false);
    expect(aiGoalsSchema.safeParse(['custom']).success).toBe(false);
  });

  it('project onboarding spans steps 2..8 with PROJECT_ONBOARDING_DONE = 9 and publish step 7', () => {
    expect(PROJECT_ONBOARDING_START).toBe(2);
    expect(PROJECT_ONBOARDING_AI_IMPORT_STEP).toBe(3);
    expect(PROJECT_ONBOARDING_PUBLISH_FROM_STEP).toBe(6);
    expect(PROJECT_ONBOARDING_PUBLISHED_STEP).toBe(7);
    expect(PROJECT_ONBOARDING_DONE).toBe(9);
    for (let step = PROJECT_ONBOARDING_START; step < PROJECT_ONBOARDING_DONE; step += 1) {
      expect(projectLeadsToOnboarding({ role: 'owner', onboardingStep: step }), String(step)).toBe(true);
      expect(projectOnboardingStepChangeSchema.safeParse({ step }).success, String(step)).toBe(true);
    }
    expect(projectLeadsToOnboarding({ role: 'owner', onboardingStep: PROJECT_ONBOARDING_DONE })).toBe(false);
    expect(projectLeadsToOnboarding({ role: 'member', onboardingStep: 2 })).toBe(false);
    expect(projectOnboardingStepChangeSchema.safeParse({ step: 9 }).success).toBe(true);
    expect(projectOnboardingStepChangeSchema.safeParse({ step: 1 }).success).toBe(false);
    expect(projectOnboardingStepChangeSchema.safeParse({ step: 10 }).success).toBe(false);
    expect(projectDeleteInputSchema.safeParse({ confirmation: 'orbit' }).success).toBe(true);
    expect(projectDeleteInputSchema.safeParse({ confirmation: '' }).success).toBe(false);
    expect(
      projectOnboardingAiImportViewSchema.safeParse({ onboardingStep: 3, draftRevision: 1, compareRepos: [] }).success,
    ).toBe(true);
    const emptyCalibration = { processed: 0, enriched: 0, toReview: 0, skipped: 0, error: 0 };
    expect(
      onboardingProgressViewSchema.safeParse({
        ownRepo: { projectId: 1, fullName: 'acme/orbit', run: null },
        people: { unique: 0, suspects: 0 },
        starred: null,
        lists: { audience: 0, read: 0 },
        calibrationDrawn: false,
        calibrationCount: 0,
        calibrationProgress: emptyCalibration,
      }).success,
    ).toBe(true);
    expect(
      onboardingProgressViewSchema.safeParse({
        ownRepo: { projectId: 1, fullName: 'acme/orbit', run: { status: 'complete', done: 1, expected: 1 } },
        people: { unique: 100, suspects: 0 },
        starred: {
          status: 'running',
          lotsDone: 1,
          lotsExpected: 5,
          cost: 4000,
          estimatedSeconds: 3600,
          pausedUntil: '2026-11-28T21:00:05.000Z',
        },
        lists: { audience: 100, read: 20 },
        calibrationDrawn: true,
        calibrationCount: 50,
        calibrationProgress: { processed: 7, enriched: 4, toReview: 1, skipped: 1, error: 1 },
      }).success,
    ).toBe(true);
    expect(
      onboardingProgressViewSchema.safeParse({
        ownRepo: { projectId: 1, fullName: 'acme/orbit', run: { status: 'complete', done: 1, expected: 1 } },
        people: { unique: 100, suspects: 0 },
        starred: {
          status: 'running',
          lotsDone: 1,
          lotsExpected: 5,
          cost: 4000,
          estimatedSeconds: 3600,
          pausedUntil: 'not-a-timestamp',
        },
        lists: { audience: 100, read: 20 },
        calibrationDrawn: false,
        calibrationCount: 0,
        calibrationProgress: emptyCalibration,
      }).success,
    ).toBe(false);
    expect(
      onboardingProgressViewSchema.safeParse({
        ownRepo: { projectId: 1, fullName: 'acme/orbit', run: null },
        people: { unique: 0, suspects: 0 },
        starred: null,
        lists: { audience: 0, read: 0 },
        calibrationDrawn: false,
        calibrationCount: 0,
      }).success,
    ).toBe(false);
  });
});

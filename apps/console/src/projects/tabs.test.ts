import { describe, expect, it } from 'vitest';
import {
  isDemoMode,
  isProjectInSetup,
  projectShortName,
  projectTabDestination,
  rootDestination,
  settingsDestination,
  settingsProject,
} from './tabs.js';

describe('multi-project tabs and routing helpers (fiches 24 & 25)', () => {
  it('extracts short repo names', () => {
    expect(projectShortName('acme/orbit')).toBe('orbit');
    expect(projectShortName('n8n-io/n8n')).toBe('n8n');
  });

  it('T24.8 routes / to /projects/new for an owner with no projects, or waiting screen for a member', () => {
    expect(rootDestination('owner', [])).toEqual({ kind: 'new-project' });
    expect(rootDestination('member', [])).toEqual({ kind: 'member-waiting' });
  });

  it('routes / to the first finished project, or onboarding if all owner projects are unfinished', () => {
    expect(
      rootDestination('owner', [
        { slug: 'draft', onboardingStep: 2 },
        { slug: 'orbit', onboardingStep: 9 },
      ]),
    ).toEqual({ kind: 'dashboard', slug: 'orbit' });
    expect(rootDestination('owner', [{ slug: 'draft', onboardingStep: 4 }])).toEqual({
      kind: 'onboarding',
      slug: 'draft',
    });
    expect(rootDestination('member', [{ slug: 'orbit', onboardingStep: 9 }])).toEqual({
      kind: 'dashboard',
      slug: 'orbit',
    });
  });

  it('T25.10 redirects the sidebar Settings link to /settings/github when the active project is blocked', () => {
    expect(settingsDestination({ slug: 'orbit', blockedByLimit: true })).toBe('/settings/github');
    expect(settingsDestination({ slug: 'orbit', blockedByLimit: false })).toBe('/p/orbit/settings/general');
    expect(settingsDestination(null)).toBe('/settings/github');
  });

  it('T22.21 opens /settings on the first finished project that is not blocked', () => {
    const blocked = { slug: 'orbit', onboardingStep: 9, blockedByLimit: true };
    const inSetup = { slug: 'beacon', onboardingStep: 4, blockedByLimit: false };
    const ready = { slug: 'comet', onboardingStep: 9, blockedByLimit: false };
    expect(settingsProject([blocked, inSetup, ready])).toBe(ready);
    expect(settingsProject([blocked, inSetup])).toBeNull();
    expect(settingsProject([])).toBeNull();
  });

  it('links unfinished project tabs to onboarding and finished ones to the dashboard', () => {
    expect(isProjectInSetup({ onboardingStep: 6 })).toBe(true);
    expect(isProjectInSetup({ onboardingStep: 9 })).toBe(false);
    expect(projectTabDestination({ slug: 'beacon', onboardingStep: 3 })).toBe('/p/beacon/onboarding');
    expect(projectTabDestination({ slug: 'orbit', onboardingStep: 9 })).toBe('/p/orbit/');
  });

  it('T22.21 keeps the settings section when switching project from the settings (Réglages v2)', () => {
    const beacon = { slug: 'beacon', onboardingStep: 9, blockedByLimit: false };
    expect(projectTabDestination(beacon, '/p/orbit/settings/mcp')).toBe('/p/beacon/settings/mcp');
    expect(projectTabDestination(beacon, '/settings/users')).toBe('/p/beacon/settings/users');
    expect(projectTabDestination(beacon, '/p/orbit/stargazers')).toBe('/p/beacon/');
    expect(projectTabDestination({ ...beacon, blockedByLimit: true }, '/p/orbit/settings/mcp')).toBe('/p/beacon/');
    expect(projectTabDestination({ ...beacon, onboardingStep: 4 }, '/p/orbit/settings/mcp')).toBe(
      '/p/beacon/onboarding',
    );
  });

  it('detects DEMO_MODE from entitlement reason or fixture marker', () => {
    expect(
      isDemoMode(
        {
          limit: { state: 'unlimited', reason: 'demo', used: 1200, limit: 500, blockedByLimit: false, canTrim: false },
        },
        null,
      ),
    ).toBe(true);
    expect(
      isDemoMode(
        { limit: { state: 'free', reason: null, used: 100, limit: 500, blockedByLimit: false, canTrim: false } },
        {
          fixture: { scenario: 'demo', seed: 1, now: '2026-01-01T00:00:00.000Z', stage: 'full', generator_version: 2 },
        },
      ),
    ).toBe(true);
    expect(
      isDemoMode(
        { limit: { state: 'free', reason: null, used: 100, limit: 500, blockedByLimit: false, canTrim: false } },
        { fixture: { scenario: 'dev', seed: 1, now: '2026-01-01T00:00:00.000Z', stage: 'full', generator_version: 2 } },
      ),
    ).toBe(false);
  });
});

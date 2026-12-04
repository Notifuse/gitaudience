import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MCP_SERVER_NAME,
  highlightedReportsChangeSchema,
  highlightedReportsSchema,
  mcpServerNameChangeSchema,
  mcpServerNameSchema,
  OFFICIAL_REPOSITORY,
  OFFICIAL_SOURCE_URL,
  ONBOARDING_DONE,
  ONBOARDING_PUBLISHED_STEP,
  onboardingStepChangeSchema,
  settingsAboutViewSchema,
} from './instance.js';

describe('About view (fiche 22, #122, #124, #131, #153)', () => {
  it('gives exactly the installed version, checkForUpdates and the fixture marker', () => {
    const view = { version: '0.1.0', checkForUpdates: true, fixture: null };
    expect(settingsAboutViewSchema.parse(view)).toEqual(view);
    expect(Object.keys(settingsAboutViewSchema.shape).sort()).toEqual(['checkForUpdates', 'fixture', 'version']);
  });

  it('refuses any other key: no latestRelease, licence, address of the code, release time nor usage', () => {
    const view = { version: '0.1.0', checkForUpdates: false, fixture: null };
    for (const extra of [
      { latestRelease: null },
      { license: 'Elastic License 2.0' },
      { sourceUrl: 'https://github.com/Notifuse/gitaudience' },
      { sourceUrlIsDefault: true },
      { latestReleaseCheckedAt: null },
      { usage: {} },
    ]) {
      expect(settingsAboutViewSchema.safeParse({ ...view, ...extra }).success, Object.keys(extra)[0]).toBe(false);
    }
  });

  it('keeps the official repository constant', () => {
    expect(OFFICIAL_REPOSITORY).toBe('Notifuse/gitaudience');
    expect(OFFICIAL_SOURCE_URL).toBe('https://github.com/Notifuse/gitaudience');
  });
});

describe('onboarding steps (fiche 21, model §2.1, v17, #112, #123)', () => {
  it('has 8 steps, publication step 7, and ONBOARDING_DONE = 9 once finished', () => {
    expect(ONBOARDING_PUBLISHED_STEP).toBe(7);
    expect(ONBOARDING_DONE).toBe(9);
    for (const step of [1, 2, 7, 8, 9])
      expect(onboardingStepChangeSchema.safeParse({ step }).success, `${step}`).toBe(true);
    for (const step of [0, 10, 2.5])
      expect(onboardingStepChangeSchema.safeParse({ step }).success, `${step}`).toBe(false);
  });
});

describe('mcp_server_name (fiche 22, model §2.1, v17, #108, #117)', () => {
  it('is gitaudience by default; accepts ga-prod, My_Server2 and up to 56 characters', () => {
    expect(DEFAULT_MCP_SERVER_NAME).toBe('gitaudience');
    for (const name of [DEFAULT_MCP_SERVER_NAME, 'ga-prod', 'My_Server2', 'a', `a${'b'.repeat(55)}`]) {
      expect(mcpServerNameSchema.safeParse(name).success, name).toBe(true);
    }
  });

  it('refuses -x, _x, a__b, x y, x,Bash, x:y, an empty name, 57 characters and a line break', () => {
    for (const name of ['-x', '_x', 'a__b', 'x y', 'x,Bash', 'x:y', '', `a${'b'.repeat(56)}`, 'x\ny', 'x\n']) {
      expect(mcpServerNameSchema.safeParse(name).success, JSON.stringify(name)).toBe(false);
    }
    expect(mcpServerNameChangeSchema.safeParse({ mcp_server_name: 'ga-prod' }).success).toBe(true);
    expect(mcpServerNameChangeSchema.safeParse({ mcp_server_name: 'ga-prod', other: 1 }).success).toBe(false);
  });
});

describe('highlighted_reports (fiche 22, model §2.1, #111, #128)', () => {
  it('keeps an ordered list of known keys or fact:<key>, the empty list included', () => {
    expect(highlightedReportsSchema.parse(['fact:roles', 'overlap'])).toEqual(['fact:roles', 'overlap']);
    expect(highlightedReportsSchema.parse([])).toEqual([]);
    const all = ['overlap', 'companies', ...Array.from({ length: 30 }, (_, k) => `fact:f${k}`)];
    expect(highlightedReportsSchema.safeParse(all).success).toBe(true);
    expect(highlightedReportsChangeSchema.safeParse({ highlighted_reports: ['companies'] }).success).toBe(true);
  });

  it('refuses an unknown key, evolution/geo, a fact: key outside the pattern, a key given twice and 33 keys', () => {
    for (const reports of [
      ['composition'],
      ['fit'],
      ['evolution'],
      ['geo'],
      ['fact:Roles'],
      ['fact:'],
      ['overlap', 'overlap'],
      ['fact:a', 'fact:a'],
    ]) {
      expect(highlightedReportsSchema.safeParse(reports).success, JSON.stringify(reports)).toBe(false);
    }
    const many = ['overlap', 'companies', ...Array.from({ length: 31 }, (_, k) => `fact:f${k}`)];
    expect(highlightedReportsSchema.safeParse(many).success).toBe(false);
  });
});

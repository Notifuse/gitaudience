import {
  configSchema,
  focusIssues,
  publicationConfigSchema,
  reduceFocus,
  targetProfileSchemaFor,
} from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import { buildWorld } from './build.js';
import { worldConfig, worldConfigV1, worldConfigV2, worldProfiles } from './config.js';

/** Fiche 23 (v16, #106, #107): the configuration and the target profiles of the world. */
describe('the configuration of the world (fiche 23)', () => {
  it('v1 has 14 facts (7 person, 7 company), v2 has 14 facts (8 person, 6 company), headline in both; both are publishable', () => {
    const world = buildWorld({ scenario: 'dev', seed: 1, now: new Date('2026-11-18T00:00:00.000Z'), people: 60 });
    for (const config of [worldConfig(world, 1), worldConfig(world, 2)]) {
      expect(configSchema.safeParse(config).success).toBe(true);
      expect(publicationConfigSchema.safeParse(config).success).toBe(true);
    }
    expect(worldConfigV1.facts).toHaveLength(14);
    expect(worldConfigV1.facts.filter((fact) => fact.scope === 'person')).toHaveLength(7);
    expect(worldConfigV1.facts.filter((fact) => fact.scope === 'company')).toHaveLength(7);
    expect(worldConfigV2.facts).toHaveLength(14);
    expect(worldConfigV2.facts.filter((fact) => fact.scope === 'person')).toHaveLength(8);
    expect(worldConfigV2.facts.filter((fact) => fact.scope === 'company')).toHaveLength(6);
    const keys = (config: typeof worldConfigV1) => config.facts.map((fact) => fact.key);
    expect(keys(worldConfigV1)).toContain('headline');
    expect(keys(worldConfigV2)).toContain('headline');
    expect(keys(worldConfigV1).indexOf('headline')).toBe(keys(worldConfigV1).indexOf('blog_or_talks') + 1);
    expect(keys(worldConfigV2).indexOf('headline')).toBe(keys(worldConfigV2).indexOf('active_oss_contributor') + 1);
    expect(keys(worldConfigV1)).toContain('has_public_api');
    expect(keys(worldConfigV2)).not.toContain('has_public_api');
    expect(keys(worldConfigV2)).toContain('active_oss_contributor');
    const roles = (config: typeof worldConfigV1) =>
      config.facts.find((fact) => fact.key === 'roles')?.options?.map((option) => option.key);
    expect(roles(worldConfigV1)).toContain('student');
    expect(roles(worldConfigV2)).not.toContain('student');
    expect(roles(worldConfigV2)).toContain('security');
    expect(worldConfig(world, 1).alternatives).toEqual(world.tools.slice(0, 3));
    expect(world.tools).toHaveLength(6);
    expect(world.products).toHaveLength(12);
    for (const type of ['bool', 'text', 'choice', 'multi', 'list']) {
      expect(worldConfigV2.facts.some((fact) => fact.type === type)).toBe(true);
    }
    expect(worldConfigV2.facts.some((fact) => fact.type === 'text' && fact.scope === 'person')).toBe(true);
    expect(worldConfigV2.facts.some((fact) => fact.type === 'text' && fact.scope === 'company')).toBe(true);
  });

  it('P1 to P3 cite only facts of the v1; the v2 reduces P3 only (has_public_api), and P4 cites facts of the v2', () => {
    for (const profile of [worldProfiles.p1, worldProfiles.p2, worldProfiles.p3]) {
      expect(targetProfileSchemaFor(worldConfigV1).safeParse(profile).success).toBe(true);
    }
    expect(targetProfileSchemaFor(worldConfigV2).safeParse(worldProfiles.p4).success).toBe(true);
    for (const profile of [worldProfiles.p1, worldProfiles.p2]) {
      expect(focusIssues(profile.focus, worldConfigV2.facts)).toEqual([]);
    }
    expect(reduceFocus(worldProfiles.p3.focus, worldConfigV2.facts)).toEqual([
      { fact_key: 'roles', option_key: 'agency' },
      { fact_key: 'employment', option_key: 'freelance' },
    ]);
  });
});

import { describe, expect, it } from 'vitest';
import { SEED_GUARD_TABLE_NAMES, seedGuardTables } from './read.js';

describe('tables of the guard of gitaudience seed (fiche 23, v17)', () => {
  it('T23.10 the guard reads people, members, projects, compare_repos and github_apps', () => {
    expect([...SEED_GUARD_TABLE_NAMES]).toEqual(['people', 'members', 'projects', 'compare_repos', 'github_apps']);
    const found = [...seedGuardTables().keys()].sort();
    expect(found).toEqual(['compare_repos', 'github_apps', 'members', 'people', 'projects']);
  });
});

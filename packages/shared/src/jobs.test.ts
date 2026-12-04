import { describe, expect, it } from 'vitest';
import {
  jobDataSchemas,
  jobQueueOptions,
  jobQueues,
  jobSendersLockKey,
  projectCalibrationDrawSingletonKey,
  projectCompaniesRecomputeSingletonKey,
  projectCompareStarSingletonKey,
  projectOrgsSingletonKey,
  projectOwnRepoSingletonKey,
  projectReposSingletonKey,
  projectStarredPlanSingletonKey,
  queueSendOptions,
  secretFieldAllowList,
  secretLikeFields,
  trimExcessSingletonKey,
} from './jobs.js';

const ONE_DAY = 24 * 60 * 60;

describe('the registry of the queues, v17 (fiche 03)', () => {
  it('T03.6 no job data schema has a field named like a secret, except github.manifest_exchange.code', () => {
    expect('sync.repo_removed' in jobQueues).toBe(false);
    expect('enrichment.trim_excess' in jobQueues).toBe(true);
    expect('demo.reset' in jobQueues).toBe(true);
    const found = Object.entries(jobDataSchemas).flatMap(([queue, schema]) => secretLikeFields(queue, schema));
    expect(found.filter((path) => !secretFieldAllowList.includes(path))).toEqual([]);
    expect(Object.keys(jobDataSchemas)).toEqual(
      expect.arrayContaining(['enrichment.purge_dossiers', 'sync.compare_star_recompute', 'enrichment.trim_excess']),
    );
  });

  it('T03.6 the retention of the queues: 7 days for the finished jobs, 14 days for the waiting ones (1 day for manifest_exchange)', () => {
    for (const queue of [
      'enrichment.purge_dossiers',
      'sync.compare_star_recompute',
      'enrichment.trim_excess',
      'demo.reset',
    ] as const) {
      expect(jobQueueOptions[queue].deleteAfterSeconds, queue).toBe(7 * ONE_DAY);
      expect(jobQueueOptions[queue].retentionSeconds, queue).toBe(14 * ONE_DAY);
    }
    expect(jobQueueOptions['github.manifest_exchange'].deleteAfterSeconds).toBe(ONE_DAY);
    expect(jobQueueOptions['github.manifest_exchange'].retentionSeconds).toBe(ONE_DAY);
  });

  it('T03.12 enrichment.purge_dossiers takes no parameter and is throttled by day (singletonSeconds 86400), without singletonKey nor stately; project queues carry project_id singletonKeys', () => {
    expect(jobDataSchemas['enrichment.purge_dossiers'].safeParse({}).success).toBe(true);
    expect(jobDataSchemas['enrichment.purge_dossiers'].safeParse({ before: 1 }).success).toBe(false);
    expect(queueSendOptions('enrichment.purge_dossiers', {})).toEqual({ singletonSeconds: 86_400 });
    expect(jobQueueOptions['enrichment.purge_dossiers'].policy).toBe('standard');
    expect(jobQueueOptions['enrichment.purge_dossiers'].attempts).toBe(1);

    expect(jobDataSchemas['sync.compare_star_recompute'].safeParse({ project_id: 5 }).success).toBe(true);
    expect(jobDataSchemas['sync.compare_star_recompute'].safeParse({}).success).toBe(false);
    expect(queueSendOptions('sync.compare_star_recompute', { project_id: 5 })).toEqual({
      singletonKey: 'compare_star:5',
    });
    expect(queueSendOptions('companies.recompute', { project_id: 5 })).toEqual({
      singletonKey: 'companies.recompute:5',
      startAfterSeconds: 30,
    });
    expect(queueSendOptions('enrichment.calibration_draw', { project_id: 5 })).toEqual({
      singletonKey: 'enrichment.calibration_draw:5',
    });
    expect(queueSendOptions('sync.own_repo', { project_id: 5 })).toEqual({ singletonKey: 'project:5' });
    expect(queueSendOptions('sync.own_repo', {})).toEqual({ singletonKey: 'plan' });
    expect(queueSendOptions('sync.starred_plan', { kind: 'new', project_id: 5 })).toEqual({
      singletonKey: 'starred_plan:new:5',
    });
    expect(queueSendOptions('sync.starred_plan', { kind: 'new' })).toEqual({
      singletonKey: 'starred_plan:new:all',
    });
    expect(queueSendOptions('people.orgs', { project_id: 5 })).toEqual({ singletonKey: 'people.orgs:5' });
    expect(queueSendOptions('people.orgs', {})).toEqual({ singletonKey: 'people.orgs:all' });
    // T03.14: people.repos (#144) is fanned out like people.orgs.
    expect(queueSendOptions('people.repos', { project_id: 5 })).toEqual({ singletonKey: 'people.repos:5' });
    expect(queueSendOptions('people.repos', {})).toEqual({ singletonKey: 'people.repos:all' });
    expect(queueSendOptions('demo.reset', {})).toEqual({ singletonKey: 'demo.reset' });
  });

  it('people.bulk: requires project_id; a requalification fixes config_version and profiles_revision; the actions of the list take their condition resolved when sent', () => {
    const bulk = jobDataSchemas['people.bulk'];
    expect(
      bulk.safeParse({ project_id: 1, run_id: 1, action: 'requalify', config_version: 3, profiles_revision: 0 })
        .success,
    ).toBe(true);
    expect(
      bulk.safeParse({
        project_id: 1,
        run_id: 1,
        action: 'requalify',
        person_ids: [4],
        config_version: 3,
        profiles_revision: 2,
      }).success,
    ).toBe(true);
    expect(bulk.safeParse({ run_id: 1, action: 'requalify', config_version: 3, profiles_revision: 0 }).success).toBe(
      false,
    );
    expect(bulk.safeParse({ project_id: 1, run_id: 1, action: 'requalify' }).success).toBe(false);
    expect(bulk.safeParse({ project_id: 1, run_id: 1, action: 'requalify', config_version: 3 }).success).toBe(false);
    const where = {
      population: 'audience',
      facts: [{ fact: 'roles', scope: 'person', values: ['cto'], unknown: false, notSearched: false }],
      profiles: [{ profileId: 1, minRank: 3, freshVersion: null }],
      search: { kind: 'none' },
    };
    expect(bulk.safeParse({ project_id: 1, run_id: 1, action: 'relaunch', where, actor: 2 }).success).toBe(true);
    expect(bulk.safeParse({ project_id: 1, run_id: 1, action: 'label', where, label: 'vip' }).success).toBe(true);
    expect(
      bulk.safeParse({ project_id: 1, run_id: 1, action: 'relaunch', where, actor: 2, config_version: 3 }).success,
    ).toBe(false);
    expect(bulk.safeParse({ project_id: 1, run_id: 1, action: 'relaunch', filter: {}, actor: 2 }).success).toBe(false);
    expect(bulk.safeParse({ project_id: 1, run_id: 1, action: 'relaunch', actor: 2 }).success).toBe(false);
  });
});

describe('the queues whose handler computes again from a snapshot (review of step 6, v17)', () => {
  it('companies.recompute, sync.compare_star_recompute, views.refresh_repo_counts and enrichment.calibration_draw wait for their senders; the others do not', () => {
    const marked = Object.keys(jobQueues).filter((name) => jobSendersLockKey(name, { project_id: 1 }) !== null);
    expect(marked.sort()).toEqual(
      [
        'companies.recompute',
        'enrichment.calibration_draw',
        'sync.compare_star_recompute',
        'views.refresh_repo_counts',
      ].sort(),
    );
    expect(jobSendersLockKey('unknown.queue')).toBeNull();
  });

  it('T03.11 v17 jobSendersLockKey(name, data) scopes project queues by (name, project_id) and keeps views.refresh_repo_counts global', () => {
    for (const name of ['companies.recompute', 'sync.compare_star_recompute', 'enrichment.calibration_draw'] as const) {
      expect(jobSendersLockKey(name, { project_id: 7 }), name).toBe(`gitaudience.job_senders:${name}:7`);
      expect(jobSendersLockKey(name, { project_id: 8 }), name).toBe(`gitaudience.job_senders:${name}:8`);
    }
    expect(jobSendersLockKey('views.refresh_repo_counts', { hourly: true })).toBe(
      'gitaudience.job_senders:views.refresh_repo_counts',
    );
    expect(jobSendersLockKey('enrichment.trim_excess', { project_id: 7, run_id: 1, actor: 2 })).toBeNull();
  });
});

describe('v17 job queues registry (fiche 03, T03.6, T03.14)', () => {
  it('T03.6 enrichment.trim_excess is registered with standard policy, 3 attempts, 7d/14d retention and trim_excess:<project_id> singletonKey', () => {
    const valid = { project_id: 4, run_id: 12, actor: 1 };
    expect(jobDataSchemas['enrichment.trim_excess'].safeParse(valid).success).toBe(true);
    expect(jobDataSchemas['enrichment.trim_excess'].safeParse({ ...valid, extra: 1 }).success).toBe(false);
    expect(jobDataSchemas['enrichment.trim_excess'].safeParse({ project_id: 4, run_id: 12 }).success).toBe(false);
    expect(jobQueueOptions['enrichment.trim_excess'].policy).toBe('standard');
    expect(jobQueueOptions['enrichment.trim_excess'].attempts).toBe(3);
    expect(jobQueueOptions['enrichment.trim_excess'].deleteAfterSeconds).toBe(7 * ONE_DAY);
    expect(jobQueueOptions['enrichment.trim_excess'].retentionSeconds).toBe(14 * ONE_DAY);
    expect(trimExcessSingletonKey(4)).toBe('trim_excess:4');
    expect(queueSendOptions('enrichment.trim_excess', valid)).toEqual({ singletonKey: 'trim_excess:4' });
  });

  it('T03.6 github.repo_lookup discriminates project vs compare and singletonKey helpers match fiche 03', () => {
    expect(jobDataSchemas['github.repo_lookup'].safeParse({ kind: 'project', project_id: 1 }).success).toBe(true);
    expect(jobDataSchemas['github.repo_lookup'].safeParse({ kind: 'compare', compare_repo_id: 2 }).success).toBe(true);
    expect(jobDataSchemas['github.repo_lookup'].safeParse({ repo_id: 1 }).success).toBe(false);
    expect(projectOwnRepoSingletonKey(5)).toBe('project:5');
    expect(projectOwnRepoSingletonKey()).toBe('plan');
    expect(projectStarredPlanSingletonKey('new', 5)).toBe('starred_plan:new:5');
    expect(projectStarredPlanSingletonKey('new')).toBe('starred_plan:new:all');
    expect(projectCompareStarSingletonKey(5)).toBe('compare_star:5');
    expect(projectOrgsSingletonKey(5)).toBe('people.orgs:5');
    expect(projectOrgsSingletonKey()).toBe('people.orgs:all');
    expect(projectReposSingletonKey(5)).toBe('people.repos:5');
    expect(projectReposSingletonKey()).toBe('people.repos:all');
    expect(jobDataSchemas['people.repos'].safeParse({ project_id: 5 }).success).toBe(true);
    expect(jobDataSchemas['people.repos'].safeParse({ project_id: 5, login: 'x' }).success).toBe(false);
    expect(projectCalibrationDrawSingletonKey(5)).toBe('enrichment.calibration_draw:5');
    expect(projectCompaniesRecomputeSingletonKey(5)).toBe('companies.recompute:5');
  });
});

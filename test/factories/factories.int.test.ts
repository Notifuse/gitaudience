import { createDb, schema } from '@gitaudience/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/postgres/database.js';
import {
  capabilityHash,
  instanceSettingsFactory,
  makeCompany,
  makeCompareRepo,
  makeGithubApp,
  makeInstallation,
  makeInstanceSettings,
  makeInvitation,
  makeLock,
  makeLockDossier,
  makeLoginCode,
  makePerson,
  makePersonEmail,
  makeProject,
  makeSession,
  makeTargetProfile,
  makeTargetProfileVersion,
} from './index.js';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.drop();
});

describe('factories (v17)', () => {
  it('insert a valid instance_settings row with deterministic defaults, through the api role', async () => {
    await db.pool('superuser').query('DELETE FROM instance_settings');
    const row = await makeInstanceSettings(createDb(db.pool('api')));
    expect(row).toEqual({
      id: true,
      name: null,
      employerKeyVersion: null,
      fixture: null,
      githubPointsPerHour: null,
      repoCountsRefreshedAt: null,
      createdAt: new Date('2026-11-17T12:00:00.000Z'),
    });
  });

  it('make a project, a GitHub App with its installation, and a compare repo (v17)', async () => {
    const worker = createDb(db.pool('worker'));
    const project = await makeProject(worker, { slug: 'orbit', repoFullName: 'acme/orbit' });
    expect(project).toMatchObject({
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      repoOwnerLogin: 'acme',
      onboardingStep: 2,
      enrichmentPhase: 'calibration',
      configVersion: null,
      configDraftRevision: 0,
      profilesRevision: 0,
    });

    const app = await makeGithubApp(worker, { ownerLogin: 'acme', ownerType: 'organization' });
    expect(app).toMatchObject({ ownerLogin: 'acme', ownerType: 'organization', status: 'ready' });
    const installation = await makeInstallation(worker, { githubAppId: app.id });
    expect(installation).toMatchObject({ githubAppId: app.id, repositorySelection: 'selected' });

    const compare = await makeCompareRepo(worker, { projectId: project.id, fullName: 'rival/tool' });
    expect(compare).toMatchObject({ projectId: project.id, fullName: 'rival/tool' });
  });

  it('make the rows of the login tables (fiche 10), with their member', async () => {
    const api = createDb(db.pool('api'));
    const invitation = await makeInvitation(api);
    const session = await makeSession(api, { memberId: invitation.invitedBy });
    const code = await makeLoginCode(api, { email: 'someone@example.com' });
    expect(invitation).toMatchObject({ role: 'member', acceptedAt: null, revokedAt: null });
    expect(session.memberId).toBe(invitation.invitedBy);
    expect(code).toMatchObject({ kind: 'code', attempts: 0, consumedAt: null, email: 'someone@example.com' });
  });

  it('make a company scoped to a project (fiche 17): key is domain or name:name_key', async () => {
    const worker = createDb(db.pool('worker'));
    const project = await makeProject(worker);
    expect(await makeCompany(worker, { projectId: project.id })).toMatchObject({
      projectId: project.id,
      key: 'company1.example',
      nameKey: null,
      personCount: 1,
    });
    expect(await makeCompany(worker, { projectId: project.id, domain: null, nameKey: 'hooli' })).toMatchObject({
      projectId: project.id,
      key: 'name:hooli',
    });
  });

  it('make a target profile and its version 1 in one transaction, then version 2 made current (model §2.7)', async () => {
    const worker = createDb(db.pool('worker'));
    const project = await makeProject(worker);
    const { profile, version } = await makeTargetProfile(worker, { projectId: project.id, name: 'Buyers' });
    expect(profile).toMatchObject({
      projectId: project.id,
      currentVersion: 1,
      currentName: 'Buyers',
      archivedAt: null,
    });
    expect(version).toMatchObject({
      profileId: profile.id,
      version: 1,
      name: 'Buyers',
      focus: [{ fact_key: 'roles' }],
    });
    const second = await makeTargetProfileVersion(worker, profile.id, { focus: [{ fact_key: 'stage' }] });
    expect(second).toMatchObject({ version: 2, name: 'Buyers', focus: [{ fact_key: 'stage' }] });
    const [current] = await worker.select().from(schema.targetProfiles);
    expect(current).toMatchObject({ id: profile.id, currentVersion: 2 });
  });

  it('make a person, lock with snapshot and capability hashes, dossier, and email (v17)', async () => {
    const worker = createDb(db.pool('worker'));
    const project = await makeProject(worker);
    const person = await makePerson(worker, { projectId: project.id, githubId: 555, login: 'dossier' });
    expect(person).toMatchObject({ projectId: project.id, enrichmentCounted: false, processed: false });

    const lock = await makeLock(worker, { personId: person.id });
    expect(lock).toMatchObject({
      projectId: project.id,
      status: 'active',
      profileVersions: {},
      configVersion: null,
      toolsSeen: 0,
    });
    expect(lock.crawlCapabilityHash).toEqual(capabilityHash(lock.lockId, 'crawl'));
    expect(lock.crawlCapabilityHash).toHaveLength(32);
    expect(lock.decideCapabilityHash).not.toEqual(lock.crawlCapabilityHash);

    const dossier = await makeLockDossier(worker, { personId: person.id, lockId: lock.lockId });
    expect(dossier).toMatchObject({ personId: person.id, lockId: lock.lockId, crawlDossier: {} });

    const email = await makePersonEmail(worker, { personId: person.id });
    expect(email).toMatchObject({ projectId: project.id, personId: person.id, fromGithub: true, removedAt: null });
    expect(email.emailNorm).toMatch(/@example\.com$/);
  });

  it('build values with overrides, without inserting', () => {
    const at = new Date('2026-01-01T00:00:00.000Z');
    expect(instanceSettingsFactory.build({ createdAt: at })).toEqual({ createdAt: at });
  });
});

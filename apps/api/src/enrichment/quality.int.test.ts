import { bulkActionViewSchema } from '@gitaudience/shared';
import { makePerson, makeProject } from '@test/factories/index.js';
import { minimalDossier, minimalPayload } from '@test/fake-agent/agent.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * #144, the quality of the enrichment on the server: the repositories that
 * `get_person` gives (fiche 14, T14.54) and the check `insufficient_research`
 * of `save_enrichment` (fiche 15, T15.25). The pure rules are unit tests of
 * packages/shared (T12.26, T15.24).
 */

let t: EnrichmentTest;
beforeAll(async () => {
  t = await startEnrichmentTest();
});
afterAll(async () => t.close());
beforeEach(async () => t.reset());

const superuser = () => t.db.pool('superuser');
const READ_AT = new Date('2026-11-01T00:00:00.000Z');

/** A repository as `people.repos` keeps it, named `name`. */
function repo(name: string, description: string | null = `About ${name}`) {
  return {
    name,
    description,
    homepage: null,
    language: 'Go',
    stars: 3,
    pushed_at: '2026-01-01T00:00:00.000Z',
    archived: false,
  };
}

async function setRepos(personId: number, repos: unknown[] | null) {
  await superuser().query('UPDATE people SET repos = $1, repos_read_at = $2 WHERE id = $3', [
    JSON.stringify(repos ?? []),
    repos === null ? null : READ_AT,
    personId,
  ]);
}

async function served(n = 1) {
  const agent = await t.agent(await t.token());
  const instructions = await agent.instructions();
  const locks = await agent.next(n, instructions);
  return { agent, instructions, locks };
}

async function stored(personId: number) {
  const { rows } = await superuser().query<{
    review_state: string;
    server_review: string | null;
    agent_review: string | null;
  }>(
    'SELECT review_state, server_review, agent_review FROM enrichments WHERE person_id = $1 ORDER BY id DESC LIMIT 1',
    [personId],
  );
  return rows[0];
}

describe('T14.54 get_person and the repositories (#144)', () => {
  it('T14.54 repos is null until read, [] after an empty read, the list written otherwise, right after orgs; an address in a description goes out masked', async () => {
    const [person] = await t.people(1);
    if (person === undefined) throw new Error('no person');
    const { agent, locks } = await served();
    const [lock] = locks;
    if (lock === undefined) throw new Error('no lock');

    const unread = await agent.call('get_person', { lock_id: lock.lock_id, crawl_capability: lock.crawl_capability });
    expect(unread.isError, unread.text).toBe(false);
    const unreadPerson = unread.value.person as Record<string, unknown>;
    expect(unreadPerson.repos).toBeNull();
    const keys = Object.keys(unreadPerson);
    expect(keys[keys.indexOf('orgs') + 1]).toBe('repos');

    await setRepos(person.id, []);
    expect((await agent.person(lock)).person.repos).toEqual([]);

    await setRepos(person.id, [repo('zz-mailer', 'Write to lena.k@acme-mail.example for access'), repo('site')]);
    const read = await agent.call('get_person', { lock_id: lock.lock_id, crawl_capability: lock.crawl_capability });
    const repos = (read.value.person as { repos: Array<{ name: string; description: string | null }> }).repos;
    expect(repos.map((item) => item.name)).toEqual(['zz-mailer', 'site']);
    expect(repos[0]?.description).toBe('Write to [email hidden] for access');
    expect(read.text).not.toContain('lena.k');
    expect(read.text).not.toContain('acme-mail.example');
  });

  it('T14.54 get_dossier (whole and context_only), search_people, the list, the sheet and the export never carry repos; the repositories of another project are never given', async () => {
    const [person] = await t.people(1, () => ({ login: 'lena' }));
    if (person === undefined) throw new Error('no person');
    await setRepos(person.id, [repo('zz-unique-repo')]);
    const other = await makeProject(t.writer, {
      slug: 'other',
      repoFullName: 'other/app',
      repoGithubId: 900_777,
      repoOwnerGithubId: 999_777,
    });
    const stranger = await makePerson(t.writer, { projectId: other.id, login: 'stranger' });
    await setRepos(stranger.id, [repo('zz-other-project-repo')]);

    const { agent, instructions, locks } = await served(5);
    expect(locks.map((lock) => lock.login)).toEqual(['lena']);
    const [lock] = locks;
    if (lock === undefined) throw new Error('no lock');
    const got = await agent.person(lock);
    expect(JSON.stringify(got)).not.toContain('zz-other-project-repo');
    const deposited = await agent.saveDossier(lock, minimalDossier(got));
    expect(deposited.isError, deposited.text).toBe(false);
    const whole = await agent.call('get_dossier', { lock_id: lock.lock_id, decide_capability: lock.decide_capability });
    expect(whole.isError, whole.text).toBe(false);
    expect(Object.keys(whole.value.github_profile as Record<string, unknown>)).not.toContain('repos');
    expect(whole.text).not.toContain('zz-unique-repo');
    const context = await agent.call('get_dossier', {
      lock_id: lock.lock_id,
      decide_capability: lock.decide_capability,
      context_only: true,
    });
    expect(context.text).not.toContain('zz-unique-repo');
    const saved = await agent.save(lock, instructions, minimalPayload(await agent.dossier(lock)));
    expect(saved.isError, saved.text).toBe(false);

    const reader = await t.agent(await t.token('read'));
    const search = await reader.call('search_people', {});
    expect(search.isError, search.text).toBe(false);
    expect(search.text).not.toContain('zz-unique-repo');
    for (const item of search.value.people as Array<Record<string, unknown>>)
      expect(Object.keys(item)).not.toContain('repos');

    for (const path of [
      `/api/projects/${t.slug}/people`,
      `/api/projects/${t.slug}/people/${person.id}`,
      `/api/projects/${t.slug}/export.csv`,
    ]) {
      const response = await t.api.request('GET', path, { cookie: t.owner });
      const text = await response.text();
      expect(response.status, `${path}: ${text}`).toBe(200);
      expect(text, path).not.toContain('zz-unique-repo');
      // (`repos` already names the comparison repositories of the list: the fields of a repository are looked for.)
      expect(text, path).not.toContain('pushed_at');
    }
  });
});

describe('T15.25 save_enrichment and insufficient_research (#144)', () => {
  it('T15.25 a dossier without any page read for a person with a blog: to_review (E7), insufficient_research, not current; with a page read: ok', async () => {
    const [bare, reader] = await t.people(2, (n) => ({ login: `lead${n}`, blog: 'lena.example' }));
    if (bare === undefined || reader === undefined) throw new Error('no person');
    const { agent, instructions, locks } = await served(2);
    for (const lock of locks) {
      const person = await agent.person(lock);
      const page = 'https://lena.example/';
      const dossier =
        lock.login === 'lead0'
          ? minimalDossier(person)
          : minimalDossier(person, {
              pages_attempted: [page],
              pages_visited: [page],
              sources: [
                {
                  source_id: 's1',
                  url: person.person.github_url,
                  kind: 'github_profile',
                  notes: 'Public GitHub profile.',
                },
                { source_id: 's2', url: page, kind: 'page', notes: '- A personal site.' },
              ],
            });
      expect((await agent.saveDossier(lock, dossier)).isError).toBe(false);
      const answer = await agent.save(lock, instructions, minimalPayload(await agent.dossier(lock)));
      expect(answer.isError, answer.text).toBe(false);
      expect(answer.value.review_state).toBe(lock.login === 'lead0' ? 'to_review' : 'ok');
    }
    expect(await stored(bare.id)).toEqual({
      review_state: 'to_review',
      server_review: 'insufficient_research',
      agent_review: null,
    });
    expect(await stored(reader.id)).toEqual({ review_state: 'ok', server_review: null, agent_review: null });
    const { rows } = await superuser().query<{ login: string; enrich_state: string; current: boolean }>(
      `SELECT login, enrich_state, current_enrichment_id IS NOT NULL AS current FROM people WHERE id = ANY($1) ORDER BY login`,
      [[bare.id, reader.id]],
    );
    expect(rows).toEqual([
      { login: 'lead0', enrich_state: 'to_review', current: false },
      { login: 'lead1', enrich_state: 'done', current: true },
    ]);
  });

  it('T15.25 the leads: a non-generic company and a non-trivial repository read fire; a generic company, trivial or unread repositories do not', async () => {
    const people = await t.people(5, (n) => ({
      login: `p${n}`,
      company: n === 0 ? '@acme' : n === 1 ? 'Self-employed' : null,
    }));
    const [, , withRepo, trivial, unread] = people;
    if (withRepo === undefined || trivial === undefined || unread === undefined) throw new Error('no person');
    await setRepos(withRepo.id, [repo('dotfiles'), repo('mailer')]);
    await setRepos(trivial.id, [repo('dotfiles'), repo('.github'), repo('P3')]);
    await superuser().query('UPDATE people SET repos = $1 WHERE id = $2', [
      JSON.stringify([repo('mailer')]),
      unread.id,
    ]);
    const { agent, instructions, locks } = await served(5);
    const states = new Map<string, unknown>();
    for (const lock of locks) {
      const person = await agent.person(lock);
      expect((await agent.saveDossier(lock, minimalDossier(person))).isError).toBe(false);
      const answer = await agent.save(lock, instructions, minimalPayload(await agent.dossier(lock)));
      expect(answer.isError, answer.text).toBe(false);
      states.set(lock.login, answer.value.review_state);
    }
    expect(Object.fromEntries(states)).toEqual({
      p0: 'to_review',
      p1: 'ok',
      p2: 'to_review',
      p3: 'ok',
      p4: 'ok',
    });
  });

  it('T15.25 the same in the fallback (crawl_dossier); the queue « À revoir » shows it under the filter server, and the bulk relaunch { review: server } relaunches it', async () => {
    const [person] = await t.people(1, () => ({ login: 'fallback', company: 'Acme' }));
    if (person === undefined) throw new Error('no person');
    const { agent, instructions, locks } = await served();
    const [lock] = locks;
    if (lock === undefined) throw new Error('no lock');
    const profile = await agent.person(lock);
    const context = await agent.withContext(instructions, lock);
    const answer = await agent.save(lock, instructions, minimalPayload(context), {
      crawl_dossier: minimalDossier(profile),
    });
    expect(answer.isError, answer.text).toBe(false);
    expect(answer.value.review_state).toBe('to_review');
    expect(await stored(person.id)).toMatchObject({ server_review: 'insufficient_research' });

    const queue = await t.api.request('GET', `/api/projects/${t.slug}/review?filter=server`, { cookie: t.owner });
    const queueText = await queue.text();
    expect(queue.status, queueText).toBe(200);
    const body = JSON.parse(queueText) as { items: Array<{ login: string; serverReasons: string[] }> };
    expect(body.items.map((item) => [item.login, item.serverReasons])).toEqual([
      ['fallback', ['insufficient_research']],
    ]);

    // « Relancer tout » of the filter server (T15.23): one pass people.bulk over this case.
    const relaunch = await t.api.request('POST', `/api/projects/${t.slug}/people/bulk/relaunch`, {
      cookie: t.owner,
      body: { target: { review: 'server' } },
    });
    const relaunchText = await relaunch.text();
    expect(relaunch.status, relaunchText).toBe(202);
    const view = bulkActionViewSchema.parse(JSON.parse(relaunchText));
    if (view.mode !== 'all') throw new Error('a pass');
    expect(view.expected).toBe(1);
  });
});

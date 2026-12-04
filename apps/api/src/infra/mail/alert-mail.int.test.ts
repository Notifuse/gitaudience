import { createDb } from '@gitaudience/db';
import type { INestApplicationContext } from '@nestjs/common';
import { makeAlert, makeMember } from '@test/factories/index.js';
import { TestClock } from '@test/support/api.js';
import { workerSource } from '@test/support/env.js';
import { makeJob, runJobTwice } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapWorker } from '../../entrypoints/worker.js';
import { AlertMailJobs } from './alert-mail.js';
import type { MailMessage } from './mail.module.js';

/** `mail.send` (fiche 03, fiche 11, model §2.2, #85): the email of a new alert to the active owners. */

const T0 = new Date('2026-11-18T10:00:00.000Z');

let db: TestDatabase;
let sql: pg.Pool;
let worker: INestApplicationContext;
let jobs: AlertMailJobs;
const sent: MailMessage[] = [];
const writer = () => createDb(db.pool('worker'));

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  worker = await bootstrapWorker({
    source: workerSource(db, { PUBLIC_URL: 'https://audience.example.test' }),
    clock: new TestClock(T0),
    mailer: { send: async (message) => void sent.push(message) },
  });
  jobs = worker.get(AlertMailJobs);
  await makeMember(writer(), { email: 'owner@example.com', role: 'owner', locale: null });
  await makeMember(writer(), { email: 'proprietaire@example.com', role: 'owner', locale: 'fr' });
  await makeMember(writer(), { email: 'member@example.com', role: 'member' });
  await makeMember(writer(), { email: 'gone@example.com', role: 'owner', status: 'removed' });
});
afterAll(async () => {
  await worker.close();
  await db.drop();
});
beforeEach(async () => {
  await sql.query('TRUNCATE alerts RESTART IDENTITY');
  sent.length = 0;
});

describe('mail.send: the email of a new alert (#85)', () => {
  it('T11.10 one email to each active owner, in their language, with the text of the alert and the link to Settings; no code nor token', async () => {
    const alert = await makeAlert(writer(), {
      kind: 'installation_suspended',
      key: '78',
      detail: { account: 'acme' },
    });
    await jobs.send(makeJob('mail.send', { alert_id: alert.id }));
    expect(sent).toEqual([
      {
        to: 'owner@example.com',
        subject: 'GitAudience: new alert',
        text: [
          'The installation of the App on acme is suspended: no sync.',
          '',
          'See Settings: https://audience.example.test/settings',
        ].join('\n'),
        html: expect.stringContaining('The installation of the App on acme is suspended: no sync.'),
      },
      {
        to: 'proprietaire@example.com',
        subject: 'GitAudience : nouvelle alerte',
        text: [
          "L'installation de l'App sur acme est suspendue : aucune sync.",
          '',
          'Voir Réglages : https://audience.example.test/settings',
        ].join('\n'),
        html: expect.stringContaining('href="https://audience.example.test/settings"'),
      },
    ]);
  });

  it('T11.10 every kind has its text; a kind without its own text says that an alert is open', async () => {
    const texts: Record<string, string> = {};
    for (const [kind, detail] of [
      ['installation_not_selected', { account: 'acme' }],
      ['manifest_failed', {}],
      ['repo_lookup_failed', { full_name: 'knadh/listmonk' }],
      ['sync_incomplete', {}],
    ] as const) {
      sent.length = 0;
      const alert = await makeAlert(writer(), { kind, key: kind, detail });
      await jobs.send(makeJob('mail.send', { alert_id: alert.id }));
      texts[kind] = sent[0]?.text.split('\n')[0] ?? '';
    }
    expect(texts).toEqual({
      installation_not_selected: 'acme · The GitHub App must be installed on selected repositories only.',
      manifest_failed: 'The creation of the App on GitHub did not succeed: start again.',
      repo_lookup_failed: 'The repository knadh/listmonk could not be read on GitHub.',
      sync_incomplete: 'A new alert is open on your GitAudience instance.',
    });
  });

  it('T11.10 nothing for an alert resolved or gone; run twice (runJobTwice), the same emails again, nothing written', async () => {
    const resolved = await makeAlert(writer(), { kind: 'manifest_failed', key: 'app', resolvedAt: T0 });
    await jobs.send(makeJob('mail.send', { alert_id: resolved.id }));
    await jobs.send(makeJob('mail.send', { alert_id: 999_999 }));
    expect(sent).toEqual([]);
    const open = await makeAlert(writer(), { kind: 'manifest_failed', key: 'app' });
    const before = (await sql.query('SELECT * FROM alerts ORDER BY id')).rows;
    await runJobTwice((job) => jobs.send(job), makeJob('mail.send', { alert_id: open.id }));
    expect(sent.map((message) => message.to)).toEqual([
      'owner@example.com',
      'proprietaire@example.com',
      'owner@example.com',
      'proprietaire@example.com',
    ]);
    expect((await sql.query('SELECT * FROM alerts ORDER BY id')).rows).toEqual(before);
  });

  it('T11.10 sends alerts in new locales such as zh-CN and falls back to en when locale is null (#152)', async () => {
    await makeMember(writer(), { email: 'owner-zh@example.com', role: 'owner', locale: 'zh-CN' });
    const alert = await makeAlert(writer(), {
      kind: 'installation_suspended',
      key: 'zh-78',
      detail: { account: 'acme' },
    });
    await jobs.send(makeJob('mail.send', { alert_id: alert.id }));
    const zhMail = sent.find((m) => m.to === 'owner-zh@example.com');
    expect(zhMail?.subject).toBe('GitAudience：新告警');
    expect(zhMail?.html).toContain('lang="zh-CN"');
    expect(zhMail?.text).toContain('acme 上的 App 安装已暂停：无法同步。');
    const nullMail = sent.find((m) => m.to === 'owner@example.com');
    expect(nullMail?.html).toContain('lang="en"');
  });
});

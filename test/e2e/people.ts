import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  bulkRunViewSchema,
  configDraftSavedViewSchema,
  configStateViewSchema,
  LABEL_ID_PATTERN,
  labelListViewSchema,
  ONBOARDING_DONE,
  personListViewSchema,
  reviewQueueViewSchema,
} from '@gitaudience/shared';
import { expect, type Page } from '@playwright/test';
import { z } from 'zod';
import { logIn } from './stack.js';

/**
 * Shared helpers for v17 project-scoped e2e journeys (`people`, `reports`,
 * `companies`, `instructions`, `enrichment`, `settings`, `fixture`).
 */

export const ROOT_EMAIL = process.env.E2E_ROOT_EMAIL ?? 'owner@example.test';
export const MEMBER_EMAIL = 'member@example.test';
export const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:57300';
export const FAKE_CHECK_URL = process.env.E2E_FAKE_CHECK_URL ?? 'http://127.0.0.1:57320';
export const ORIGIN = { Origin: BASE_URL };
/** The host of the images of the dossiers (`people-seed.ts`): never reached. */
export const IMAGE_HOST = 'img.e2e-images.example';
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://postgres:e2e-postgres@127.0.0.1:57332/gitaudience';

/** Fixed reference date for seeded e2e scenarios (`E2E_NOW`). */
export const SEED_NOW = '2026-11-26T09:00:00.000Z';
const RUN_BASE = randomInt(100_000, 40_000_000);
let runs = 0;

/** Runs a scenario of a seed script under `test/e2e/` and parses its JSON output. */
export function seedWith<T>(script: string, schema: z.ZodType<T>, ...args: string[]): T {
  return seedAt(SEED_NOW, script, schema, ...args);
}

/** Same as `seedWith`, injecting an explicit `now` timestamp (e.g. server `computedAt`). */
export function seedAt<T>(now: string, script: string, schema: z.ZodType<T>, ...args: string[]): T {
  runs += 1;
  const run = RUN_BASE + runs * 10;
  const output = execFileSync(
    'pnpm',
    ['--silent', 'exec', 'tsx', '--conditions=gitaudience-source', `../../test/e2e/${script}`, ...args],
    {
      cwd: `${ROOT}apps/api`,
      encoding: 'utf8',
      env: { ...process.env, E2E_DATABASE_URL: DATABASE_URL, E2E_NOW: now, E2E_RUN: String(run) },
    },
  );
  return schema.parse(JSON.parse(output.trim().split('\n').at(-1) ?? '{}'));
}

/** A scenario of `people-seed.ts`. */
export function seed<T>(schema: z.ZodType<T>, ...args: string[]): T {
  return seedWith('people-seed.ts', schema, ...args);
}

export const draftSchema = z.record(z.string(), z.unknown());

const projectRefSchema = z.object({ id: z.number(), slug: z.string(), repoFullName: z.string() });

/** Project-scoped REST path (`/api/projects/:slug/...`). */
export const projectApi = (slug: string, path: string): string =>
  `/api/projects/${encodeURIComponent(slug)}${path.startsWith('/') ? path : `/${path}`}`;

/** Project-scoped console URL (`/p/:slug/...`). */
export const projectUrl = (slug: string, path = '/'): string =>
  `/p/${encodeURIComponent(slug)}${path.startsWith('/') ? path : `/${path}`}`;

/**
 * Logs in the root owner, ensures a default project exists with a published
 * configuration and `onboarding_step = 9`, opens its dashboard, and returns
 * its `slug` (e.g. `project-1`, or `orbit` on a `dev` fixture database).
 */
export async function asOwner(page: Page): Promise<string> {
  await logIn(page, ROOT_EMAIL);
  // The session is open: leave the console while the project is prepared through the API (an unfinished project
  // would otherwise open its onboarding page, whose own reads and writes race with the ones below).
  await page.goto('about:blank');
  const project = seed(projectRefSchema, 'project');
  const slug = project.slug;
  const state = configStateViewSchema.parse(await (await page.request.get(projectApi(slug, '/config'))).json());
  if (state.published === null) {
    seed(z.object({ step: z.number() }), 'step', '6', slug);
    const revision = await putDraft(page, slug, seed(draftSchema, 'draft'));
    const published = await page.request.post(projectApi(slug, '/onboarding/publish'), {
      headers: ORIGIN,
      data: { draft_revision: revision },
    });
    expect(published.status(), await published.text()).toBe(201);
  }
  seed(z.object({ step: z.number() }), 'step', String(ONBOARDING_DONE), slug);
  await page.goto(projectUrl(slug, '/'));
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  return slug;
}

/** Logs in a non-owner member (created once via factory) and returns the active project slug. */
export async function asMember(page: Page): Promise<string> {
  const project = seed(projectRefSchema, 'project');
  seed(z.object({ id: z.number() }), 'member', MEMBER_EMAIL);
  await logIn(page, MEMBER_EMAIL);
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  return project.slug;
}

/** Publishes a named sample configuration (`draft-full` or `draft-v2`) on `slug`. */
export async function publish(page: Page, slug: string, scenario: 'draft-full' | 'draft-v2'): Promise<void> {
  await publishDraft(page, slug, seed(draftSchema, scenario));
}

/** Publishes a raw draft object on `slug` via `/api/projects/:slug/config/publish`. */
export async function publishDraft(page: Page, slug: string, draft: Record<string, unknown>): Promise<void> {
  const revision = await putDraft(page, slug, draft);
  const published = await page.request.post(projectApi(slug, '/config/publish'), {
    headers: ORIGIN,
    data: { draft_revision: revision },
  });
  const body = await published.text();
  if (published.status() === 409 && body.includes('"no_draft"')) return;
  expect(published.status(), body).toBe(201);
}

async function putDraft(page: Page, slug: string, draft: Record<string, unknown>): Promise<number> {
  const state = configStateViewSchema.parse(await (await page.request.get(projectApi(slug, '/config'))).json());
  const saved = await page.request.put(projectApi(slug, '/config/draft'), {
    headers: ORIGIN,
    data: { ...draft, draft_revision: state.draftRevision },
  });
  expect(saved.status(), await saved.text()).toBe(200);
  return configDraftSavedViewSchema.parse(await saved.json()).draftRevision;
}

/** Hides every pending review case on `slug` (T15.18). */
export async function hideEveryCase(page: Page, slug: string): Promise<void> {
  for (;;) {
    const queue = reviewQueueViewSchema.parse(
      await (await page.request.get(projectApi(slug, '/review?filter=all&page=1'))).json(),
    );
    if (queue.items.length === 0) return;
    for (const item of queue.items) {
      const hidden = await page.request.post(projectApi(slug, `/enrichments/${item.enrichmentId}/hide`), {
        headers: ORIGIN,
      });
      expect([200, 409]).toContain(hidden.status());
    }
  }
}

/** Removes every label on `slug` (T19.20). */
export async function removeEveryLabel(page: Page, slug: string): Promise<void> {
  const labels = labelListViewSchema.parse(await (await page.request.get(projectApi(slug, '/people/labels'))).json());
  for (const label of labels.items) {
    for (const suspects of ['exclude', 'only']) {
      const filter = encodeURIComponent(JSON.stringify({ labels: [label.value], suspects }));
      for (let round = 0; round < 50; round += 1) {
        const list = personListViewSchema.parse(
          await (await page.request.get(projectApi(slug, `/people?filter=${filter}`))).json(),
        );
        if (list.items.length === 0) break;
        for (const item of list.items) {
          const query = LABEL_ID_PATTERN.test(label.value) ? 'labelId' : 'label';
          const removed = await page.request.delete(
            projectApi(slug, `/people/${item.personId}/labels?${query}=${encodeURIComponent(label.value)}`),
            { headers: ORIGIN },
          );
          expect(removed.status()).toBe(200);
        }
      }
    }
  }
}

/** Status of a bulk pass on `slug`. */
export async function bulkStatus(page: Page, slug: string, runId: number): Promise<string> {
  return bulkRunViewSchema.parse(await (await page.request.get(projectApi(slug, `/people/bulk/${runId}`))).json())
    .status;
}

export const navigation = (page: Page) => page.getByRole('navigation', { name: 'Main navigation' });

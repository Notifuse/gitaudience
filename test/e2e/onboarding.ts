import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect, type Locator, type Page } from '@playwright/test';
import { z } from 'zod';
import { scalar } from './stack.js';

/** Shared helpers for v17 8-step project onboarding journeys (fiche 21). */

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

export const ROOT_EMAIL = process.env.E2E_ROOT_EMAIL ?? 'owner@example.test';
export const MEMBER_EMAIL = 'member@example.test';
export const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:57300';
export const FAKE_GITHUB = process.env.E2E_FAKE_GITHUB_URL ?? 'http://localhost:57310';
export const PEOPLE = 6;
export const ORIGIN = { Origin: BASE_URL };

/** Runs the scripted fake MCP agent (`test/fake-agent/main.ts`) on at most `limit` people (default: all). */
export function runFakeAgent(token: string, limit?: number) {
  const args = [
    '--silent',
    'exec',
    'tsx',
    '--conditions=gitaudience-source',
    'test/fake-agent/main.ts',
    '--url',
    `${BASE_URL}/mcp`,
    ...(limit === undefined ? [] : ['--limit', String(limit)]),
  ];
  const output = execFileSync('pnpm', args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, FAKE_AGENT_TOKEN: token },
  });
  return z
    .object({ saved: z.array(z.object({ login: z.string() })), refused: z.array(z.unknown()) })
    .parse(JSON.parse(output.trim().split('\n').at(-1) ?? '{}'));
}

export const stepOf = (slug: string) => scalar(`SELECT onboarding_step FROM projects WHERE slug = '${slug}'`);

export async function kept(page: Page): Promise<string | null> {
  return page.evaluate(() => localStorage.getItem('gitaudience.intendedRepo'));
}

export interface ConfigState {
  draft: {
    project: { summary: string };
    alternatives: string[];
    facts: { key: string; label: string; type: string }[];
    instructions: string;
    subagents: {
      crawl: { model: string; effort?: string };
      decision: { model: string; effort?: string };
      parallel: number;
    };
    draft_profiles?: { name: string; focus: { fact_key: string; option_key?: string }[] }[];
  } | null;
  draftRevision: number;
  published: {
    version: number;
    config: {
      facts: { key: string }[];
      subagents: {
        crawl: { model: string; effort?: string };
        decision: { model: string; effort?: string };
        parallel: number;
      };
    };
  } | null;
}

export async function configOf(page: Page, slug: string): Promise<ConfigState> {
  const response = await page.request.get(`/api/projects/${encodeURIComponent(slug)}/config`);
  expect(response.status()).toBe(200);
  return response.json();
}

export async function writeDraftElsewhere(
  page: Page,
  slug: string,
  change: (draft: NonNullable<ConfigState['draft']>) => object,
) {
  const state = await configOf(page, slug);
  if (state.draft === null) throw new Error('no draft');
  const response = await page.request.put(`/api/projects/${encodeURIComponent(slug)}/config/draft`, {
    headers: ORIGIN,
    data: { ...change(state.draft), draft_revision: state.draftRevision },
  });
  expect(response.status()).toBe(200);
}

/** Checks that step `number` (1..8) is active in the Setup steps rail. */
export async function expectShown(page: Page, number: number): Promise<void> {
  const nav = page.getByRole('navigation', { name: 'Setup steps' });
  await expect(nav).toBeVisible();
  await expect(nav.locator('[aria-current="step"]')).toContainText(String(number));
}

export async function expectStep(
  page: Page,
  number: number,
  title: string,
  slug?: string,
  written = number,
): Promise<void> {
  await expect(page).toHaveURL(number === 1 ? /\/projects\/new/ : /\/p\/[^/]+\/onboarding/);
  await expectShown(page, number);
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
  if (slug !== undefined) expect(stepOf(slug)).toBe(String(written));
}

export const continueButton = (page: Page) => page.getByRole('button', { name: 'Continue', exact: true });

/** Clicks a `blob:` download link and returns the downloaded file text (compatible with strict CSP). */
export async function downloadText(page: Page, link: Locator): Promise<string> {
  const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
  const filePath = await download.path();
  expect(filePath).not.toBeNull();
  return readFile(filePath ?? '', 'utf8');
}

/**
 * A generated agent file in the menu « Download files ▾ » (maquette « Sous-agents ») of `scope`: opens the menu (closing
 * any menu shown first) and returns the link, named by the file alone.
 */
export async function agentFileLink(page: Page, name: string | RegExp, scope: Page | Locator = page): Promise<Locator> {
  const link = page.getByRole('menu').getByRole('link', { name, exact: typeof name === 'string' });
  // Always a menu opened anew: the menu of a link just clicked is still shown while it closes, and a click on its
  // links then downloads nothing.
  if (await page.getByRole('menu').first().isVisible()) await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await scope.getByRole('button', { name: 'Download files' }).click();
  await expect(link).toBeVisible();
  return link;
}

/** The menu « Download files ▾ » of `scope` lists `name`; the menu is closed again. */
export async function expectAgentFile(page: Page, name: string, scope: Page | Locator = page): Promise<void> {
  await agentFileLink(page, name, scope);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
}

/** A valid v17 AI import payload (includes `compare_repos`, facts, and 2 profiles). */
export const IMPORT_VALID = {
  project: { summary: 'Open-source emailing platform' },
  alternatives: ['Mailchimp', 'Brevo', 'Listmonk'],
  compare_repos: ['knadh/listmonk'],
  facts: [
    {
      key: 'roles',
      label: 'Roles',
      description: 'The jobs of the person',
      type: 'multi',
      scope: 'person',
      options: [
        { key: 'founder', label: 'Founder' },
        { key: 'agency', label: 'Agency' },
      ],
    },
    { key: 'decision_maker', label: 'Decision maker', description: 'Founder, CTO', type: 'bool', scope: 'person' },
    { key: 'newsletter', label: 'Sends newsletters', description: 'A newsletter', type: 'bool', scope: 'company' },
  ],
  profiles: [
    {
      name: 'Founders',
      description: 'Founders who decide',
      focus: [{ fact_key: 'roles', option_key: 'founder' }, { fact_key: 'decision_maker' }],
    },
    {
      name: 'Agencies',
      description: 'Agencies running campaigns',
      focus: [{ fact_key: 'roles', option_key: 'agency' }, { fact_key: 'newsletter' }],
    },
  ],
};

/** Invalid JSON import payload for T21.19 (wrong type, choice without options, unknown focus key). */
export const IMPORT_INVALID = {
  ...IMPORT_VALID,
  facts: [
    { key: 'roles', label: 'Roles', description: 'Jobs', type: 'number', scope: 'person' },
    { key: 'size', label: 'Company size', description: 'Range', type: 'choice', scope: 'company' },
    { key: 'decision_maker', label: 'Decision maker', description: 'Founder, CTO', type: 'bool', scope: 'person' },
  ],
  profiles: [{ name: 'Founders', description: '', focus: [{ fact_key: 'has_budget' }] }],
};

export function world() {
  const created = '2020-01-01T00:00:00.000Z';
  const start = Date.now() - 10 * 86_400_000;
  const users = Array.from({ length: PEOPLE }, (_, index) => ({
    databaseId: 200_001 + index,
    login: `onboarded${index + 1}`,
    name: `Onboarded ${index + 1}`,
    bio: null,
    company: null,
    websiteUrl: null,
    location: null,
    twitterUsername: null,
    followers: 3,
    publicRepos: 4,
    createdAt: created,
    email: null,
    organizations: [],
  }));
  return {
    version: 1,
    now: new Date().toISOString(),
    repositories: [
      {
        databaseId: 11,
        nameWithOwner: 'acme/app',
        description: 'The app',
        topics: [],
        stargazerCount: PEOPLE,
        createdAt: created,
        primaryLanguage: null,
        stargazers: users.map((user, index) => ({
          login: user.login,
          starredAt: new Date(start + index * 3_600_000).toISOString(),
        })),
      },
      {
        databaseId: 12,
        nameWithOwner: 'acme/second',
        description: 'The second app',
        topics: [],
        stargazerCount: 2,
        createdAt: created,
        primaryLanguage: null,
        stargazers: users.slice(0, 2).map((user, index) => ({
          login: user.login,
          starredAt: new Date(start + index * 3_600_000).toISOString(),
        })),
      },
      {
        databaseId: 21,
        nameWithOwner: 'knadh/listmonk',
        description: 'Newsletter manager',
        topics: [],
        stargazerCount: 24_326,
        createdAt: created,
        primaryLanguage: null,
      },
      {
        databaseId: 31,
        nameWithOwner: 'beta/tool',
        description: 'Beta tool',
        topics: [],
        stargazerCount: 3,
        createdAt: created,
        primaryLanguage: null,
        stargazers: users.slice(0, 3).map((user, index) => ({
          login: user.login,
          starredAt: new Date(start + index * 3_600_000).toISOString(),
        })),
      },
    ],
    users,
    organizations: [],
    starredLists: users.map((user) => ({ login: user.login, hidden: false, totalCount: 0, edges: [] })),
  };
}

export async function loadScenario(scenario: { app?: object; apps?: object[]; rest?: object[] }): Promise<void> {
  const loaded = await fetch(`${FAKE_GITHUB}/__fake/scenario`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...scenario, world: world() }),
  });
  expect(loaded.status).toBe(204);
}

export const appRepo = { id: 11, full_name: 'acme/app', description: 'The app', stargazers_count: PEOPLE };
export const secondRepo = { id: 12, full_name: 'acme/second', description: 'The second app', stargazers_count: 2 };
export const betaRepo = { id: 31, full_name: 'beta/tool', description: 'Beta tool', stargazers_count: 3 };

/**
 * Opens a target profile of the expandable list (Evaluation step, Agent instructions), without
 * closing it when it is already open, and returns its row.
 */
export async function openProfile(card: Locator): Promise<Locator> {
  const header = card.locator('button[aria-expanded]').first();
  if ((await header.getAttribute('aria-expanded')) !== 'true') await header.click();
  await expect(header).toHaveAttribute('aria-expanded', 'true');
  return card;
}

const SECTION_TAB_NAME: Record<string, string> = {
  'Research agent': 'Research agent',
  Alternatives: 'Research agent',
  'Facts the agent notes': 'Research agent',
  'Evaluation agent': 'Evaluation agent',
  'Describe your product': 'Evaluation agent',
  'Evaluation instructions': 'Evaluation agent',
  'Instructions of the evaluation agent': 'Evaluation agent',
  'Models & setup': 'Models & setup',
  'Sub-agents': 'Models & setup',
};

/**
 * Activates a tab of Agent instructions (`/settings/instructions`) by its section title or tab label
 * (« Research agent », « Evaluation agent », « Models & setup »…).
 */
export async function openSection(page: Page, name: string): Promise<void> {
  const mapped = SECTION_TAB_NAME[name] ?? name;
  const escaped = mapped.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tab = page.getByRole('main').getByRole('tab', { name: new RegExp(`^${escaped}`) });
  if ((await tab.getAttribute('aria-selected')) !== 'true') await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
}

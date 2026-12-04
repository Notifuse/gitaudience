import { expect } from '@playwright/test';
import { test } from './coverage-fixture.js';
import { latestMessageTo, mailpit } from './mailpit.js';
import {
  agentFileLink,
  appRepo,
  configOf,
  continueButton,
  downloadText,
  expectStep,
  IMPORT_VALID,
  loadScenario,
  PEOPLE,
  ROOT_EMAIL,
  runFakeAgent,
  stepOf,
} from './onboarding.js';
import { scalar } from './stack.js';

/**
 * T21.1 (fiche 21, v17): complete 8-step first-launch journey alone on its
 * own Docker stack started from an empty database (test/e2e/stack-smoke.sh,
 * `E2E_SUITE=journey`): login via Mailpit, step 1 `/projects/new`, mandatory
 * AI import step 2, steps 3..8 on `/p/:slug/onboarding`, then `/p/app/`.
 */
test('T21.1 complete v17 7-step journey from an empty database to the dashboard (fake GitHub, Mailpit): EN|FR header, initial focus, single public repo, AI goals + mandatory AI import, competitors, research, evaluation, MCP publish and calibration; ends with config v1, two profiles v1, ai_goals and onboarding_step = 9', async ({
  page,
}) => {
  test.setTimeout(240_000);
  expect(scalar('SELECT count(*) FROM projects')).toBe('0');
  await loadScenario({ app: { owner: 'acme', owner_id: 900_001, repositories: [appRepo] } });

  // Login via OTP read in Mailpit; first launch with zero projects opens `/projects/new` (step 1).
  const before = await mailpit.count();
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel('Email address').fill(ROOT_EMAIL);
  await page.getByRole('button', { name: 'Send a code' }).click();
  const code = (await latestMessageTo(ROOT_EMAIL, before)).text.match(/\b(\d{6})\b/)?.[1];
  expect(code).toMatch(/^\d{6}$/);
  // Typing the 6th digit auto-submits the login code.
  await page.getByLabel('Digit 1').focus();
  await page.keyboard.type(code ?? '');
  await expectStep(page, 1, 'Choose a public GitHub repository');

  // Step 1: initial focus on repo input, 6-language selector in header, App creation + installation, select acme/app.
  await expect(page.getByLabel('Public repository (owner/name or GitHub URL)')).toBeFocused();
  const langSwitch = page.getByTestId('language-switch');
  await expect(langSwitch).toBeVisible();
  await expect(langSwitch).toContainText('EN');
  await page.getByLabel('Public repository (owner/name or GitHub URL)').fill('acme/app');
  await page.getByRole('button', { name: 'Create GitHub App on GitHub' }).click();
  await expect(page.getByRole('link', { name: 'Install on GitHub' })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('link', { name: 'Install on GitHub' }).click();
  await expect(page.getByRole('radio', { name: /acme\/app/ })).toBeChecked({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Create project and continue' }).click();

  // Step 2: mandatory AI configuration (select goals, verify prompt, paste JSON, import).
  await expectStep(page, 2, 'Configure with your AI', 'app');
  await page.getByLabel('Find customers').check();
  await page.getByLabel('Build a community').check();
  await expect(page.getByTestId('ai-import-prompt')).toHaveValue(/acme\/app/);
  await expect(page.getByTestId('ai-import-prompt')).toHaveValue(/gitaudience-app\.txt/);
  await page.getByLabel('Configuration JSON').fill(JSON.stringify(IMPORT_VALID));
  await expect(page.getByTestId('ai-import-preview')).toBeVisible();
  await page.getByRole('button', { name: 'Import and continue' }).click();

  // Step 3: compared repositories (knadh/listmonk imported from step 2).
  await expectStep(page, 3, 'Compared repos', 'app');
  await expect(page.getByText('knadh/listmonk', { exact: true })).toBeVisible({ timeout: 30_000 });
  await continueButton(page).click();

  // Step 4: Research (facts & alternatives).
  await expectStep(page, 4, 'Research', 'app');
  await expect(page.getByText('Facts the agent notes (3 / 30)')).toBeVisible();
  await continueButton(page).click();

  // Step 5: Evaluation (product description, target profiles & evaluation instructions).
  await expectStep(page, 5, 'Evaluation', 'app');
  await expect(page.getByLabel('Describe your product')).toHaveValue('Open-source emailing platform');
  await expect(page.getByTestId('profile-card')).toHaveCount(2);
  await continueButton(page).click();

  // Step 6: MCP agent token & publish config v1.
  await expectStep(page, 6, 'Connect your MCP agent', 'app');
  await page.getByRole('button', { name: 'Create an agent token' }).click();
  const command = page.getByTestId('mcp-command');
  await expect(command).toContainText('Bearer ga_live_');
  const token = (await command.textContent())?.match(/Bearer (ga_live_[A-Za-z0-9_-]+)/)?.[1];
  expect(token).toBeDefined();
  await page.getByRole('button', { name: 'Publish configuration and start sync' }).click();

  // Step 7: Calibration (own_repo + calibration progress bar, Continue disabled at N = 0 until fake agent processes a first person).
  await expectStep(page, 7, 'Calibration', 'app');

  // Reopen step 6 on a default-Claude v1 project: Claude -> Codex -> Claude drops the server draft (`draft: null`) and restores Claude models without republishing or regressing.
  await page.getByRole('button', { name: 'Previous', exact: true }).click();
  await expectStep(page, 6, 'Connect your MCP agent', 'app', 7);
  await page.getByRole('tab', { name: 'Codex' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Switch to Codex' }).click();
  const codexLink = await agentFileLink(page, 'gitaudience-app-crawler.toml');
  expect(await downloadText(page, codexLink)).toContain('gpt-6.2-astra');
  expect((await configOf(page, 'app')).draft?.subagents.crawl.model).toBe('gpt-6.2-astra');

  await page.getByRole('tab', { name: /Claude Code/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Switch to Claude Code' }).click();
  const claudeLink = await agentFileLink(page, 'gitaudience-app-crawler.md');
  const claudeContent = await downloadText(page, claudeLink);
  expect(claudeContent).toContain('model: "opus"');
  expect(claudeContent).not.toContain('gpt-6.2-astra');
  expect((await configOf(page, 'app')).draft).toBeNull();
  expect(stepOf('app')).toBe('7');
  expect(scalar('SELECT count(*) FROM config_versions')).toBe('1');
  await continueButton(page).click();
  await expectStep(page, 7, 'Calibration', 'app', 7);

  await expect(page.getByRole('progressbar', { name: 'acme/app' })).toBeVisible();
  await expect(page.getByText('Starred lists of your audience')).toHaveCount(0);
  await expect(page.getByText('Enrichment limit')).toHaveCount(0);
  await expect(page.getByText(`Calibration ready (${PEOPLE} stargazers drawn).`)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('progressbar', { name: 'Calibration' })).toBeVisible();
  await expect(page.getByRole('progressbar')).toHaveCount(2);
  await expect(page.getByText(`0 / ${PEOPLE} stargazers processed`)).toBeVisible();
  const openDashboard = page.getByRole('button', { name: 'Open the dashboard' });
  await expect(openDashboard).toBeDisabled();
  await expect(
    page.getByText(
      'Launch your agent with the prompt above; you can continue as soon as it has processed a first person.',
    ),
  ).toBeVisible();

  const agentRun = runFakeAgent(token ?? '', 1);
  expect(agentRun.refused).toEqual([]);
  expect(agentRun.saved).toHaveLength(1);
  await expect(page.getByText(`1 / ${PEOPLE} stargazers processed`)).toBeVisible({ timeout: 20_000 });
  await expect(openDashboard).toBeEnabled();
  await expect(page.getByText('Highlighted reports', { exact: true })).toHaveCount(0);
  const completed = page.waitForRequest(
    (request) => request.method() === 'PUT' && request.url().endsWith('/app/onboarding-step'),
  );
  await openDashboard.click();
  expect((await completed).postDataJSON()).toEqual({ step: 9 });
  await expect(page).toHaveURL(/\/p\/app\/?$/);
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();

  expect(stepOf('app')).toBe('9');
  expect(scalar(`SELECT highlighted_reports FROM projects WHERE slug = 'app'`)).toBe(
    '["fact:roles", "overlap", "companies"]',
  );
  await expect(page.getByRole('button', { name: 'Customize' })).toBeVisible();
  expect(scalar(`SELECT ai_goals FROM projects WHERE slug = 'app'`)).toBe('{customers,community}');
  const state = await configOf(page, 'app');
  expect(state.published?.version).toBe(1);
  expect(state.published?.config.facts).toHaveLength(3);
  expect(scalar('SELECT count(*) FROM config_versions')).toBe('1');
  expect(scalar('SELECT count(*) FROM target_profiles')).toBe('2');
  expect(scalar('SELECT count(*) FROM target_profiles WHERE current_version = 1')).toBe('2');
  expect(Number(scalar('SELECT count(*) FROM people'))).toBeLessThanOrEqual(PEOPLE);
});

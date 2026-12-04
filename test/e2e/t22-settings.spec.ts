import { memberListViewSchema } from '@gitaudience/shared';
import { expect } from '@playwright/test';
import { z } from 'zod';
import { test } from './coverage-fixture.js';
import { openSection } from './onboarding.js';
import { asMember, asOwner, ORIGIN, projectUrl, seedWith } from './people.js';
import { pickOption } from './settings.js';
import { logIn } from './stack.js';

/**
 * Réglages v2 (fiche 22, #131) on the `settings` stack: Users, Competing repos, GitHub Apps, General, and the
 * project tokens of MCP agent.
 */

const ownerSchema = z.object({ id: z.number() });

test.describe('Réglages Projet et Instance (fiche 22, v17)', () => {
  test('T22.17 Users (/p/:slug/settings/users) as a non-root owner: section « Users », « Invite a user », roles Owner and Member; self row has no Remove, another owner has Remove; self-demotion confirms and turns read-only; root member cannot be demoted', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const second = 'second-owner@example.test';
    const third = 'third-owner@example.test';
    seedWith('settings-seed.ts', ownerSchema, 'owner', second);
    seedWith('settings-seed.ts', ownerSchema, 'owner', third);
    await logIn(page, second);
    await page.goto(projectUrl(slug, '/settings/users'));
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { level: 1, name: 'Users' })).toBeVisible();
    await expect(
      page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Users' }),
    ).toHaveAttribute('aria-current', 'page');
    await expect(main.getByRole('heading', { name: 'Invite a user' })).toBeVisible();
    await expect(main.getByRole('button', { name: 'Send invitation' })).toBeVisible();

    const mine = main.locator('div').filter({ hasText: second }).filter({ hasText: 'You' }).last();
    const other = main
      .locator('div')
      .filter({ hasText: third })
      .filter({ has: page.getByRole('button', { name: 'Remove' }) })
      .last();
    await expect(mine).toBeVisible();
    await expect(mine.getByRole('button', { name: 'Remove' })).toHaveCount(0);
    await expect(other.getByRole('button', { name: 'Remove' })).toBeVisible();

    const list = memberListViewSchema.parse(await (await page.request.get('/api/members')).json());
    const root = list.members.find((member) => member.isRoot);
    if (root === undefined) throw new Error('no root member');
    const refused = await page.request.patch(`/api/members/${root.id}`, { headers: ORIGIN, data: { role: 'member' } });
    expect(refused.status()).toBe(409);
    expect((await refused.json()).code).toBe('root_member_protected');

    // Les rôles restent « Owner » et « Member ».
    await page.getByRole('combobox', { name: `Role of ${second}` }).click();
    await expect(
      page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option'),
    ).toHaveText(['Owner', 'Member']);
    await pickOption(page, 'Member');
    const dialog = page.getByRole('dialog', { name: `Make ${second} a member?` });
    await expect(dialog).toContainText('You will lose owner permissions across all projects');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();

    await page.getByRole('combobox', { name: `Role of ${second}` }).click();
    await pickOption(page, 'Member');
    await page
      .getByRole('dialog', { name: `Make ${second} a member?` })
      .getByRole('button', { name: 'Make member' })
      .click();
    await expect(page.getByRole('combobox', { name: `Role of ${second}` })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Send invitation' })).toHaveCount(0);
    const after = memberListViewSchema.parse(await (await page.request.get('/api/members')).json());
    expect(after.members.find((member) => member.email === second)?.role).toBe('member');
  });

  test('T22.18 Compared repos: the repository of the project refused with repo_already_project under the addition; « Shared stargazers » (number and share) without « Coverage » column', async ({
    page,
  }) => {
    await asOwner(page);
    const cl = seedWith('reports-seed.ts', z.object({ slug: z.string(), compareName: z.string() }), 'compare-light');
    await page.goto(projectUrl(cl.slug, '/settings/competitors'));
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { level: 1, name: 'Compared repos' })).toBeVisible();
    await expect(main.getByRole('columnheader', { name: 'Shared stargazers' })).toBeVisible();
    await expect(main.getByRole('columnheader', { name: /Coverage/ })).toHaveCount(0);
    await expect(main.getByRole('row', { name: new RegExp(cl.compareName) })).toContainText('3 · 100%');

    await main.getByLabel('Add a compared repository').fill(`acme/${cl.slug}`);
    await main.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(main.getByRole('alert')).toHaveText('A project already follows this repository.');
  });

  test('T22.18 a pending invitation is revoked after its confirmation (« Revoke the invitation of {email}? ») and leaves the list', async ({
    page,
  }) => {
    await asOwner(page);
    await page.goto('/settings/users');
    const invited = 'pending-invitation@example.test';
    await page.getByLabel('Email address to invite').fill(invited);
    await page.getByRole('button', { name: 'Send invitation' }).click();
    await expect(page.getByText(invited)).toBeVisible();

    const invRow = page
      .getByRole('main')
      .locator('div')
      .filter({ hasText: invited })
      .filter({ has: page.getByRole('button', { name: 'Revoke' }) })
      .last();
    await invRow.getByRole('button', { name: 'Revoke' }).click();
    await expect(page.getByText(`Revoke invitation for ${invited}?`)).toBeVisible();
    await expect(page.getByText('The invitation link will stop working immediately.')).toBeVisible();
    // Confirmation (fenêtre ou popconfirm) : « Cancel » ne révoque rien.
    const confirmation = page.locator('.ant-modal:visible, .ant-popover:visible');
    await confirmation.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText(invited)).toBeVisible();

    await invRow.getByRole('button', { name: 'Revoke' }).click();
    await confirmation.getByRole('button', { name: 'Revoke' }).click();
    await expect(page.getByText(invited)).toHaveCount(0);
  });

  test('T22.18 GitHub Apps without any App: the owner sees « No GitHub App connected yet. » and the connection form; a member sees « No GitHub App yet: an owner must create it. »; the member view of General is read-only', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    await page.goto('/settings/github');
    await expect(page.getByText('No GitHub App connected yet.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Connect on GitHub' })).toBeVisible();

    await asMember(page);
    await page.goto('/settings/github');
    await expect(page.getByRole('heading', { level: 1, name: 'GitHub Apps' })).toBeVisible();
    await expect(page.getByText('No GitHub App yet: an owner must create it.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Connect on GitHub' })).toHaveCount(0);
    await page.goto(projectUrl(slug, '/settings/general'));
    await expect(page.getByRole('heading', { level: 1, name: 'General' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Delete project…' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Sync now' })).toHaveCount(0);
  });

  test('T22.15 Settings › MCP agent has no sub-agent drawer: the sub-agent settings live in Agent instructions', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    await page.goto(projectUrl(slug, '/settings/mcp'));
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { level: 1, name: 'MCP agent' })).toBeVisible();
    await expect(main.getByRole('button', { name: 'Sub-agent settings' })).toHaveCount(0);
    await expect(page.getByRole('dialog', { name: 'Sub-agent settings' })).toHaveCount(0);

    await page.goto(projectUrl(slug, '/settings/instructions'));
    await expect(page.getByRole('heading', { level: 1, name: 'Agent instructions' })).toBeVisible();
    await openSection(page, 'Models & setup');
    await expect(page.getByText(/^Models & setup · /)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Change MCP client' })).toHaveAttribute(
      'href',
      projectUrl(slug, '/settings/mcp'),
    );
  });

  test('project with a running sync pass shows Syncing… disabled on Settings › General', async ({ page }) => {
    await asOwner(page);
    const { slug } = seedWith('settings-seed.ts', z.object({ fullName: z.string(), slug: z.string() }), 'running-repo');
    await page.goto(projectUrl(slug, '/settings/general'));
    await expect(page.getByRole('button', { name: 'Syncing…' })).toBeDisabled();
  });

  test('T22.3 creating a project agent token shows the secret once, works on /mcp, updates the active agent tokens count of Users, and revoking blocks /mcp', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    await page.goto(projectUrl(slug, '/settings/mcp'));
    const main = page.getByRole('main');
    await main.getByLabel('Agent token name').fill('agent-claude-code');
    await main.getByRole('button', { name: /^Create (another )?agent token$/ }).click();
    // Étape 2 cochée, étape 3 dépliée avec le token dans la commande (T22.15).
    await expect(main.getByTestId('mcp-command')).toContainText(/ga_live_/);
    const cmdText = (await main.getByTestId('mcp-command').textContent()) ?? '';
    const tokenMatch = cmdText.match(/ga_live_[A-Za-z0-9_-]{43}/);
    expect(tokenMatch).not.toBeNull();
    const token = tokenMatch?.[0] ?? '';

    const callMcp = () =>
      page.request.post('/mcp', {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream' },
        data: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
    expect((await callMcp()).status()).toBe(200);

    // Reload: full secret is gone, only prefix stays.
    await page.reload();
    await expect(page.getByText(token)).toHaveCount(0);
    const row = main.getByRole('row', { name: /agent-claude-code/ });
    await expect(row).toContainText(token.slice(0, 12));

    // Aggregated token count on Users.
    await page.goto('/settings/users');
    await expect(page.getByText(/active agent tokens? across all projects/).first()).toBeVisible();

    // Revoke token: /mcp refuses with 401.
    await page.goto(projectUrl(slug, '/settings/mcp'));
    await main
      .getByRole('row', { name: /agent-claude-code/ })
      .getByRole('button', { name: 'Revoke' })
      .click();
    await page
      .getByRole('dialog', { name: 'Revoke token “agent-claude-code”?' })
      .getByRole('button', { name: 'Revoke' })
      .click();
    await expect(main.getByRole('row', { name: /agent-claude-code/ })).toHaveCount(0);
    expect((await callMcp()).status()).toBe(401);
  });
});

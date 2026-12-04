import { profileCountsViewSchema, targetProfileViewSchema } from '@gitaudience/shared';
import { expect } from '@playwright/test';
import { test } from './coverage-fixture.js';
import { asOwner, ORIGIN, projectApi, projectUrl } from './people.js';

/**
 * First-class target profiles & dedicated profile page (`/p/:slug/profiles/:profileId`,
 * decision #150, T18.30): sidebar placement & counts, `/profiles` redirect,
 * 5 slices, drawers (`PersonDrawerHost` & `CompanyDrawer` without `summary`),
 * cross-navigation to Stargazers & Companies, Dashboard `ProfilesCard` links &
 * filter action, `Target profiles` filter group at top, surgical URL pruning,
 * in-place `ProfileModal` edit, archived vs 404 states, and invalid ID redirect.
 */

test.describe('Profils visés en citoyens de première classe (fiche 18, #150)', () => {
  test('T18.30 sidebar, /profiles redirect, ProfilePage slices & drawers (without companies/summary), Stargazers reason, Companies profile filter, Dashboard ProfilesCard links, surgical pruning, ProfileModal edit & archived/404 states', async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const slug = await asOwner(page);

    // Fetch active profiles on the seeded default project (`orbit`).
    const countsRes = await page.request.get(projectApi(slug, '/reports/profiles'));
    expect(countsRes.status()).toBe(200);
    const counts = profileCountsViewSchema.parse(await countsRes.json());
    expect(counts.profiles.length).toBeGreaterThan(0);
    const firstProfile = counts.profiles[0];
    if (firstProfile === undefined) throw new Error('Expected at least one active target profile');

    // 1. Dashboard: sidebar target profiles sit below Dashboard and above Audience overlap, without count badges.
    await page.goto(projectUrl(slug, '/'));
    await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible();

    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    const profilesSection = nav.getByTestId('nav-profiles-section');
    await expect(profilesSection).toBeVisible();
    const firstNavLink = profilesSection.getByTestId(`nav-profile-${firstProfile.profileId}`);
    await expect(firstNavLink).toBeVisible();
    await expect(profilesSection.getByTestId(`nav-profile-badge-${firstProfile.profileId}`)).toHaveCount(0);

    // Verify visual vertical order: Dashboard < Target profiles < Audience overlap.
    const dashBox = await nav.getByRole('link', { name: 'Dashboard', exact: true }).boundingBox();
    const profBox = await profilesSection.boundingBox();
    const overlapBox = await nav.getByRole('link', { name: 'Audience overlap', exact: true }).boundingBox();
    expect(dashBox).not.toBeNull();
    expect(profBox).not.toBeNull();
    expect(overlapBox).not.toBeNull();
    if (dashBox === null || profBox === null || overlapBox === null) throw new Error('Missing nav boxes');
    expect(dashBox.y).toBeLessThan(profBox.y);
    expect(profBox.y).toBeLessThan(overlapBox.y);

    // 2. Dashboard `ProfilesCard`: profile name links to `/p/:slug/profiles/:id`, High count links to `?slice=high`,
    // filter button applies `{ min: 'medium', fresh_only: true }` on Dashboard; `+ Add filter` puts `Target profiles` first.
    const profilesCard = page.getByRole('region', { name: 'Target profiles', exact: true });
    await expect(profilesCard).toBeVisible();
    const profileRow = profilesCard.locator('tbody tr').filter({ hasText: firstProfile.name }).first();
    await expect(profileRow.getByRole('link', { name: firstProfile.name, exact: true })).toHaveAttribute(
      'href',
      `/p/${slug}/profiles/${firstProfile.profileId}`,
    );
    if (firstProfile.high > 0) {
      await expect(
        profileRow.locator(`a[href="/p/${slug}/profiles/${firstProfile.profileId}?slice=high"]`),
      ).toBeVisible();
    }
    await profileRow.getByRole('button', { name: `Filter dashboard by ${firstProfile.name}` }).click();
    await expect(page.getByTestId(`dashboard-chip-profile:${firstProfile.profileId}`)).toBeVisible();
    await page
      .getByTestId(`dashboard-chip-profile:${firstProfile.profileId}`)
      .getByRole('button', { name: /^Remove filter/ })
      .click();
    await expect(page.getByTestId(`dashboard-chip-profile:${firstProfile.profileId}`)).toHaveCount(0);

    // `+ Add filter` places `Target profiles` group at the top and matches searching "profile".
    await page.getByTestId('dashboard-filter-bar').getByRole('button', { name: 'Add filter', exact: true }).click();
    const addFilterDialog = page.getByRole('dialog', { name: 'Add filter', exact: true });
    await expect(addFilterDialog.getByText('Target profiles', { exact: true })).toBeVisible();
    await addFilterDialog.getByRole('searchbox', { name: 'Search a filter…' }).fill('profile');
    await expect(addFilterDialog.getByRole('button', { name: firstProfile.name })).toBeVisible();
    await page.keyboard.press('Escape');

    // 3. `/p/:slug/profiles` redirects to first active profile by `displayOrder`.
    await page.goto(projectUrl(slug, '/profiles'));
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/profiles/${firstProfile.profileId}$`));
    await expect(page.getByRole('heading', { level: 1, name: firstProfile.name })).toBeVisible();
    await expect(page.getByTestId('profile-version-badge')).toBeVisible();

    // 4. Track `/companies/summary` calls — opening `CompanyDrawer` from `ProfilePage` must make ZERO calls to `/companies/summary`!
    const summaryCalls: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/companies/summary')) summaryCalls.push(req.url());
    });

    // Switch slices (`high`, `all` showing `Full audience` & `Scored people` base pills, then back to `high_medium`).
    await page.getByTestId('profile-slice-high').click();
    await expect(page).toHaveURL(/slice=high/);
    await page.getByTestId('profile-slice-all').click();
    await expect(page).toHaveURL(/slice=all/);
    await expect(page.getByText('Full audience', { exact: true })).toBeVisible();
    await page.getByTestId('profile-slice-high_medium').click();
    await expect(page).not.toHaveURL(/slice=/);

    // Open a person in `PersonDrawerHost` without leaving `ProfilePage`.
    const peopleSection = page.getByRole('region', { name: 'People', exact: true });
    const firstPersonLink = peopleSection.locator('tbody tr a').first();
    await expect(firstPersonLink).toBeVisible({ timeout: 15_000 });
    await firstPersonLink.click();
    const personDrawer = page.getByRole('dialog');
    await expect(personDrawer).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/profiles/${firstProfile.profileId}`));
    await page.keyboard.press('Escape');
    await expect(personDrawer).toBeHidden();

    // Open a company in `CompanyDrawer` without calling `GET /companies/summary`.
    const companiesSection = page.getByRole('region', { name: 'Companies', exact: true });
    const firstCompanyBtn = companiesSection.locator('tbody tr button[aria-haspopup="dialog"]').first();
    if ((await firstCompanyBtn.count()) > 0) {
      await firstCompanyBtn.click();
      const cmpDrawer = page.getByRole('dialog', { name: 'Company details' });
      await expect(cmpDrawer).toBeVisible();
      await page.waitForTimeout(300);
      expect(summaryCalls).toEqual([]);
      await page.keyboard.press('Escape');
      await expect(cmpDrawer).toBeHidden();
    }

    // 5. « Open in Stargazers » preserves `sort=profile:<id>` and filter; « View in Companies » preserves `profile=<id>`.
    const stargazersHref = await page.getByTestId('profile-open-stargazers').getAttribute('href');
    expect(stargazersHref).toContain(`sort=profile%3A${firstProfile.profileId}`);
    const companiesHref = await page.getByTestId('profile-open-companies').getAttribute('href');
    expect(companiesHref).toContain(`profile=${firstProfile.profileId}`);

    await page.getByTestId('profile-open-companies').click();
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/companies`));
    await expect(page.getByRole('columnheader', { name: 'Total stargazers' })).toBeVisible();

    // 6. Surgical URL pruning on `ProfilePage`: obsolete extra fact is pruned while `slice=high` is preserved.
    const obsoleteUrl = projectUrl(
      slug,
      `/profiles/${firstProfile.profileId}?slice=high&filter=${encodeURIComponent(
        JSON.stringify({ facts: { nonexistent_obsolete_fact: { values: ['x'] } }, countries: ['FR'] }),
      )}`,
    );
    await page.goto(obsoleteUrl);
    await expect(page).toHaveURL(/slice=high/);
    await expect(page.getByTestId('dashboard-chip-countries')).toContainText('Country: France');
    await expect(page.getByText('no longer in the configuration and were removed')).toBeVisible();

    // 7. Invalid ID redirects to Dashboard; unknown ID renders dedicated 404 card.
    await page.goto(projectUrl(slug, '/profiles/not-a-number'));
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/?$`));

    await page.goto(projectUrl(slug, '/profiles/9999999'));
    await expect(page.getByTestId('profile-not-found-state')).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: 'Target profile not found' })).toBeVisible();

    // 8. Temporary profile: edit via `ProfileModal` (in-place cache refresh preserving slice) then archive -> dedicated archived state.
    const configRes = await page.request.get(projectApi(slug, '/config'));
    expect(configRes.status()).toBe(200);
    const cfg = (await configRes.json()) as { published?: { config?: { facts?: Array<{ key: string }> } } };
    const anyFactKey = cfg.published?.config?.facts?.[0]?.key ?? 'roles';
    const tempName = `E2E Profile ${Date.now()}`;
    const createRes = await page.request.post(projectApi(slug, '/config/profiles'), {
      headers: ORIGIN,
      data: { name: tempName, description: 'Temporary e2e profile', focus: [{ fact_key: anyFactKey }] },
    });
    expect(createRes.status(), await createRes.text()).toBe(201);
    const created = targetProfileViewSchema.parse(await createRes.json());

    try {
      await page.goto(projectUrl(slug, `/profiles/${created.id}?slice=all`));
      await expect(page.getByRole('heading', { level: 1, name: tempName })).toBeVisible();
      await expect(page.getByTestId('profile-version-badge')).toHaveText('v1');

      // Edit in-place via ProfileModal: version bumps to v2 and `?slice=all` stays in URL!
      await page.getByRole('button', { name: 'Edit', exact: true }).click();
      const editDrawer = page.getByRole('dialog');
      const editedName = `${tempName} Updated`;
      await editDrawer.getByLabel('Name').fill(editedName);
      await editDrawer.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(editDrawer).toBeHidden();
      await expect(page.getByRole('heading', { level: 1, name: editedName })).toBeVisible();
      await expect(page.getByTestId('profile-version-badge')).toHaveText('v2');
      await expect(page).toHaveURL(/slice=all/);

      // Archive the temporary profile and reload -> dedicated archived state without old data.
      const archRes = await page.request.post(projectApi(slug, `/config/profiles/${created.id}/archive`), {
        headers: ORIGIN,
      });
      expect(archRes.status()).toBe(200);
      await page.reload();
      await expect(page.getByTestId('profile-archived-state')).toBeVisible();
      await expect(page.getByRole('heading', { level: 1, name: 'This target profile is archived' })).toBeVisible();
      await expect(page.getByText(editedName)).toHaveCount(0);
    } finally {
      // Ensure cleanup even if assertion failed midway.
      await page.request.post(projectApi(slug, `/config/profiles/${created.id}/archive`), { headers: ORIGIN });
    }
  });

  test('T18.30 async guarantees: Priority-1/2 sequencing, warm-cache fact staggering, out-of-bounds cpage clamp, live in-drawer correction cache refresh, and mid-session 403 project_limit_exceeded', async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const slug = await asOwner(page);

    const countsRes = await page.request.get(projectApi(slug, '/reports/profiles'), { maxRetries: 1 });
    expect(countsRes.status()).toBe(200);
    const counts = profileCountsViewSchema.parse(await countsRes.json());
    const firstProfile = counts.profiles[0];
    if (firstProfile === undefined) throw new Error('Expected at least one active target profile');

    // 1. Priority 1 -> Priority 2 sequencing: delaying /people MUST hold back /reports/dashboard and /companies.
    let peopleResolvedAt = 0;
    const earlyPriority2: string[] = [];
    const delayPeople = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      await route.continue();
    };
    await page.route(`**/api/projects/${slug}/people?*`, delayPeople);
    const onResponse = (res: { url: () => string }) => {
      if (res.url().includes(`/api/projects/${slug}/people?`) && peopleResolvedAt === 0) {
        peopleResolvedAt = Date.now();
      }
    };
    const onRequest = (req: { url: () => string }) => {
      const url = req.url();
      if (
        peopleResolvedAt === 0 &&
        ((url.includes(`/api/projects/${slug}/reports/dashboard`) && url.includes('filter=')) ||
          url.includes(`/api/projects/${slug}/companies?`))
      ) {
        earlyPriority2.push(url);
      }
    };
    page.on('response', onResponse);
    page.on('request', onRequest);

    await page.goto(projectUrl(slug, `/profiles/${firstProfile.profileId}`));
    await expect(page.getByRole('heading', { level: 1, name: firstProfile.name })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Companies', exact: true }).locator('tbody tr').first()).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByRole('region', { name: 'Geography', exact: true })).toBeVisible({ timeout: 20_000 });
    expect(peopleResolvedAt).toBeGreaterThan(0);
    expect(earlyPriority2).toEqual([]);

    page.off('response', onResponse);
    page.off('request', onRequest);
    await page.unroute(`**/api/projects/${slug}/people?*`, delayPeople);

    // 2. Warm-cache slice switch staggering: returning to a previously visited slice never bursts > 2 concurrent fact calls.
    let inFlightFacts = 0;
    let maxConcurrentFacts = 0;
    let factResponses = 0;
    let routeActive = true;
    const delayFact = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
      inFlightFacts += 1;
      maxConcurrentFacts = Math.max(maxConcurrentFacts, inFlightFacts);
      try {
        await new Promise((resolve) => setTimeout(resolve, 120));
        if (!routeActive) {
          await route.continue().catch(() => undefined);
          return;
        }
        const response = await route.fetch();
        await route.fulfill({ response }).catch(() => undefined);
        factResponses += 1;
      } catch {
        // Request aborted when switching slices or navigating away.
      } finally {
        inFlightFacts -= 1;
      }
    };
    await page.route(`**/api/projects/${slug}/reports/fact?*`, delayFact);
    await page.getByTestId('profile-slice-high').click();
    await expect(page).toHaveURL(/slice=high/);
    // Return quickly to `high_medium` (warm cache!) before/after `high` settles; stagger MUST stay <= 2 concurrent.
    maxConcurrentFacts = 0;
    factResponses = 0;
    await page.getByTestId('profile-slice-high_medium').click();
    await expect(page).not.toHaveURL(/slice=/);
    await expect.poll(() => factResponses, { timeout: 15_000 }).toBeGreaterThanOrEqual(4);
    expect(maxConcurrentFacts).toBeLessThanOrEqual(2);
    routeActive = false;
    await page.unroute(`**/api/projects/${slug}/reports/fact?*`, delayFact);

    // 3. Out-of-bounds `?cpage=99` clamps back instead of rendering a false empty state.
    await page.goto(projectUrl(slug, `/profiles/${firstProfile.profileId}?cpage=99`));
    await expect(page).not.toHaveURL(/cpage=99/, { timeout: 15_000 });
    const companiesCard = page.getByRole('region', { name: 'Companies', exact: true });
    await expect(companiesCard.locator('tbody tr').first()).toBeVisible({ timeout: 15_000 });
    await expect(companiesCard.getByText('No identified company matches this slice and these filters.')).toHaveCount(0);

    // 4. Live in-drawer person score correction refreshes shortlist, profile detail, dashboard, facts, geo AND companies.
    await expect(page.getByRole('region', { name: 'Geography', exact: true })).toBeVisible({ timeout: 15_000 });
    const peopleSection = page.getByRole('region', { name: 'People', exact: true });
    const firstPersonLink = peopleSection.locator('tbody tr a').first();
    await expect(firstPersonLink).toBeVisible({ timeout: 15_000 });
    const initialSliceCountText = await page.getByTestId('profile-slice-high_medium').textContent();

    await firstPersonLink.click();
    const personDrawer = page.getByRole('dialog');
    await expect(personDrawer).toBeVisible();
    const profileRowInDrawer = personDrawer.locator('tbody tr').filter({ hasText: firstProfile.name }).first();
    await expect(profileRowInDrawer).toBeVisible({ timeout: 15_000 });

    const refreshedUrls: string[] = [];
    const trackRefresh = (req: { url: () => string }) => {
      refreshedUrls.push(req.url());
    };
    page.on('request', trackRefresh);

    let corrected = false;
    try {
      await profileRowInDrawer.getByRole('button', { name: 'Correct', exact: true }).click();
      const modal = page.getByRole('dialog', { name: /Correct the note for/ });
      await expect(modal).toBeVisible();
      await modal.getByRole('radio', { name: 'Low', exact: true }).click();
      await modal.getByRole('button', { name: 'Apply', exact: true }).click();
      await expect(modal).toBeHidden({ timeout: 15_000 });
      corrected = true;

      await expect
        .poll(
          () => ({
            detail: refreshedUrls.some((u) => u.includes(`/reports/profiles/${firstProfile.profileId}`)),
            dashboard: refreshedUrls.some((u) => u.includes(`/reports/dashboard`)),
            fact: refreshedUrls.some((u) => u.includes(`/reports/fact`)),
            geo: refreshedUrls.some((u) => u.includes(`/reports/geo`)),
            companies: refreshedUrls.some((u) => u.includes(`/companies?`)),
            people: refreshedUrls.some((u) => u.includes(`/people?`)),
          }),
          { timeout: 15_000 },
        )
        .toEqual({ detail: true, dashboard: true, fact: true, geo: true, companies: true, people: true });

      await expect(page.getByTestId('profile-slice-high_medium')).not.toHaveText(initialSliceCountText ?? '', {
        timeout: 15_000,
      });
    } finally {
      page.off('request', trackRefresh);
      if (corrected) {
        const removeBtn = profileRowInDrawer.getByRole('button', { name: 'Remove correction', exact: true });
        if ((await removeBtn.count()) > 0) {
          await removeBtn.click();
          await expect(removeBtn).toHaveCount(0, { timeout: 15_000 });
        }
      }
      await page.keyboard.press('Escape');
    }

    // 5. Mid-session 403 project_limit_exceeded from /reports/dashboard while other queries are cached triggers LimitBlockingModal.
    let simulateBlocked = false;
    const projectRes = await page.request.get(projectApi(slug, ''));
    expect(projectRes.status()).toBe(200);
    const realProject = (await projectRes.json()) as { limit: Record<string, unknown> };

    await page.route(`**/api/projects/${slug}`, async (route) => {
      if (!simulateBlocked || route.request().method() !== 'GET') {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...realProject,
          limit: { ...realProject.limit, state: 'free', reason: null, used: 501, blockedByLimit: true, canTrim: true },
        }),
      });
    });
    await page.route(`**/api/projects/${slug}/reports/dashboard*`, async (route) => {
      simulateBlocked = true;
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'project_limit_exceeded', message: 'Limit exceeded' }),
      });
    });

    await page.goto(projectUrl(slug, `/profiles/${firstProfile.profileId}`));
    await expect(page.getByRole('dialog')).toContainText('500', { timeout: 15_000 });
    await expect(page.getByTestId('profile-page')).toHaveCount(0);
  });
});

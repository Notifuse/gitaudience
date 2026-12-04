import { type Executor, schema } from '@gitaudience/db';
import { writeLastCompareStarredAt } from '@gitaudience/db/lifecycle/write';
import { addPersonLabels } from '@gitaudience/db/people/write';
import { setProjectOnboardingStep } from '@gitaudience/db/projects/write';
import { refreshRepoCounts } from '@gitaudience/db/reports/write';
import { ONBOARDING_DONE } from '@gitaudience/shared';
import { eq } from 'drizzle-orm';
import {
  makeAudienceStar,
  makeCompareRepo,
  makeConfigVersion,
  makeGithubRepo,
  makePayload,
  makeProject,
  makeStar,
  makeStarredRead,
  makeTargetProfile,
} from '../factories/index.js';
import { sampleCustomersConfig, sampleCustomersProfiles } from '../support/sample-config.js';
import {
  enrich,
  ensureProjectPublished,
  HOUR,
  NOW,
  next,
  ownerId,
  person,
  runSeed,
  type Scenario,
  TAG,
  token,
} from './seed-kit.js';

/**
 * Data for report e2e journeys (fiche 18, T18.20, v17): each scenario writes
 * its own completed, published project (`slug`, `onboardingStep = 9`) and
 * comparison repositories so tests stay isolated.
 */

const TOPICS = Array.from({ length: 20 }, (_, index) => `topic-${index + 1}`);

async function createReportProject(db: Executor, prefix: string) {
  const slug = `${prefix}-${TAG}`;
  const own = await makeProject(db, {
    slug,
    repoFullName: `acme/${slug}`,
    repoGithubId: next(),
    mcpServerName: `ga-${slug}`.slice(0, 56),
    onboardingStep: ONBOARDING_DONE,
  });
  await ensureProjectPublished(db, own.id);
  return own;
}

async function repositories(db: Executor, prefix: string) {
  const own = await createReportProject(db, prefix);
  const catalog = await makeGithubRepo(db, {
    githubId: next(),
    fullName: `other/${prefix}-cmp-${TAG}`,
    topics: TOPICS,
    stargazerCount: 5000,
  });
  const compare = await makeCompareRepo(db, {
    projectId: own.id,
    fullName: catalog.fullName,
    githubId: catalog.githubId,
    githubRepoId: catalog.id,
  });
  return { own, catalog, compare };
}

async function stargazer(db: Executor, login: string, projectId: number, catalogId: number | null, minutesAgo: number) {
  const one = await person(db, login, { projectId }, minutesAgo);
  await makeStar(db, {
    projectId,
    personId: one.id,
    starredAt: new Date(NOW.getTime() - (minutesAgo + 60) * 60_000),
  });
  await makeStarredRead(db, { projectId, personId: one.id, state: 'complete' });
  if (catalogId !== null) {
    await makeAudienceStar(db, {
      projectId,
      personId: one.id,
      repoId: catalogId,
      starredAt: new Date(NOW.getTime() - 400 * HOUR),
    });
  }
  return one;
}

function rolesPayload(keys: readonly string[]) {
  return makePayload({
    facts: { ...makePayload().facts, roles: { values: keys.map((key) => ({ key, source: 's1' })) } },
  });
}

const scenarios: Record<string, Scenario> = {
  distinguish: async (db) => {
    const { own, compare } = await repositories(db, 'ds');
    const tokenId = await token(db, own.id);
    const catalogId = compare.githubRepoId;
    for (let index = 0; index < 60; index += 1) {
      const roles = [
        ...(index < 40 ? ['founder'] : []),
        ...(index < 30 ? ['cto'] : ['frontend']),
        ...(index < 45 ? ['backend'] : []),
        ...(index < 10 ? ['fullstack'] : []),
      ];
      const one = await stargazer(db, `ds-w${index}`, own.id, catalogId, index);
      await enrich(db, tokenId, one.id, { payload: rolesPayload(roles) });
    }
    for (let index = 0; index < 60; index += 1) {
      const roles = [...(index < 30 ? ['founder', 'cto'] : ['frontend']), ...(index < 15 ? ['backend'] : [])];
      const one = await stargazer(db, `ds-o${index}`, own.id, null, 60 + index);
      await enrich(db, tokenId, one.id, { payload: rolesPayload(roles) });
    }
    return { slug: own.slug, own: own.id, compare: compare.id };
  },
  'no-common': async (db) => {
    const { own, compare } = await repositories(db, 'nc');
    const tokenId = await token(db, own.id);
    const one = await person(db, 'nc-one', { projectId: own.id }, 1);
    await makeStar(db, { projectId: own.id, personId: one.id, starredAt: NOW });
    await enrich(db, tokenId, one.id, { payload: rolesPayload(['backend']) });
    return { slug: own.slug, own: own.id, compare: compare.id };
  },
  'compare-light': async (db) => {
    const { own, compare } = await repositories(db, 'cl');
    for (let index = 0; index < 3; index += 1) await stargazer(db, `cl-${index}`, own.id, compare.githubRepoId, index);
    // Hidden starred list: excluded from intersection and from Stargazers `repos.mode = 'all'` (`See all`).
    const hidden = await person(db, 'cl-hidden', { projectId: own.id }, 10);
    await makeStar(db, {
      projectId: own.id,
      personId: hidden.id,
      starredAt: new Date(NOW.getTime() - 70 * 60_000),
    });
    await makeStarredRead(db, { projectId: own.id, personId: hidden.id, state: 'hidden' });
    if (compare.githubRepoId !== null) {
      await makeAudienceStar(db, {
        projectId: own.id,
        personId: hidden.id,
        repoId: compare.githubRepoId,
        starredAt: new Date(NOW.getTime() - 400 * HOUR),
      });
    }
    await db.transaction((tx) => refreshRepoCounts(tx, NOW));
    return { slug: own.slug, own: own.id, compare: compare.id, compareName: compare.fullName };
  },
  'compare-pending': async (db) => {
    const own = await createReportProject(db, 'cp');
    const pending = await makeCompareRepo(db, {
      projectId: own.id,
      fullName: `unknown-org/pending-lookup-${TAG}`,
      githubId: null,
      githubRepoId: null,
    });
    const one = await person(db, 'cp-0', { projectId: own.id }, 1);
    await makeStar(db, { projectId: own.id, personId: one.id, starredAt: NOW });
    await makeStarredRead(db, { projectId: own.id, personId: one.id, state: 'complete' });
    return { slug: own.slug, pendingId: pending.id, pendingShort: `pending-lookup-${TAG}` };
  },
  geo: async (db, count = '0') => {
    const own = await createReportProject(db, `geo${count}`);
    const countries = ['FR', 'DE', 'US'];
    for (let index = 0; index < Number(count); index += 1) {
      const one = await person(
        db,
        `geo${count}-${index}`,
        {
          projectId: own.id,
          countryCode: countries[index % countries.length] ?? 'FR',
          city: index % 3 === 0 ? 'Paris' : null,
        },
        index,
      );
      await makeStar(db, { projectId: own.id, personId: one.id, starredAt: NOW });
    }
    return { slug: own.slug, repo: own.id };
  },
  'geo-countries': async (db, count = '0') => {
    const own = await createReportProject(db, `geoc${count}`);
    const countries = ['FR', 'DE', 'US', 'GB', 'ES', 'IT', 'NL', 'BE', 'PT', 'SE', 'JP'];
    for (let index = 0; index < Math.min(Number(count), countries.length); index += 1) {
      const one = await person(
        db,
        `geoc${count}-${index}`,
        { projectId: own.id, countryCode: countries[index] ?? 'FR' },
        index,
      );
      await makeStar(db, { projectId: own.id, personId: one.id, starredAt: NOW });
    }
    return { slug: own.slug, repo: own.id };
  },
  'dashboard-filters': async (db) => {
    const slug = `df-${TAG}`;
    const own = await makeProject(db, {
      slug,
      repoFullName: `acme/${slug}`,
      repoGithubId: next(),
      mcpServerName: `ga-${slug}`.slice(0, 56),
      onboardingStep: ONBOARDING_DONE,
    });
    const other = await createReportProject(db, 'dfother');
    const actor = await ownerId(db);
    const baseCfg = sampleCustomersConfig();
    await makeConfigVersion(db, {
      projectId: own.id,
      version: 1,
      config: {
        ...baseCfg,
        project: { summary: 'Dashboard filters e2e project.' },
        facts: [
          ...baseCfg.facts,
          {
            key: 'headline',
            label: 'Headline',
            description: 'Short public bio or contact tagline',
            type: 'text',
            scope: 'person',
          },
          {
            key: 'main_product',
            label: 'Main product',
            description: 'Flagship product of the employer',
            type: 'text',
            scope: 'company',
          },
        ],
      },
      publishedBy: actor,
      publishedAt: NOW,
    });
    await db.update(schema.projects).set({ configVersion: 1 }).where(eq(schema.projects.id, own.id));
    for (const [index, profile] of sampleCustomersProfiles().entries()) {
      await makeTargetProfile(db, {
        projectId: own.id,
        name: profile.name,
        description: profile.description,
        focus: profile.focus,
        displayOrder: index,
        publishedBy: actor,
        publishedAt: NOW,
      });
    }
    await setProjectOnboardingStep(db, own.id, ONBOARDING_DONE);

    const catalog = await makeGithubRepo(db, {
      githubId: next(),
      fullName: `other/df-cmp-${TAG}`,
      stargazerCount: 1200,
    });
    const compare = await makeCompareRepo(db, {
      projectId: own.id,
      fullName: catalog.fullName,
      githubId: catalog.githubId,
      githubRepoId: catalog.id,
    });
    const tokenId = await token(db, own.id);

    // 36 enriched people in FR/US/DE (so GeoSection >= 30 renders full map & Cities · France).
    const recentStarPersonIds: number[] = [];
    const vipPersonIds: number[] = [];
    for (let index = 0; index < 36; index += 1) {
      const isFr = index < 18;
      const isUs = index >= 18 && index < 30;
      const countryCode = isFr ? 'FR' : isUs ? 'US' : 'DE';
      const city = isFr ? 'Paris' : isUs ? 'Austin' : 'Berlin';
      const isCto = index < 14;
      const isFounder = index >= 10 && index < 24;
      const roles = [
        ...(isCto ? ['cto'] : []),
        ...(isFounder ? ['founder'] : []),
        ...(!isCto && !isFounder ? ['backend'] : []),
      ];
      const companySize = index % 2 === 0 ? '11-50' : '51-200';
      const employerName = index % 2 === 0 ? 'Acme Cloud' : 'Beta Corp';
      const employerDomain = index % 2 === 0 ? 'acme-cloud.example' : 'beta-corp.example';
      const headline =
        index === 0 ? 'Reach me at alice@acme.example for cloud tools' : index < 6 ? 'Building cloud workflows' : null;
      const mainProduct = index % 2 === 0 ? 'CloudMail' : 'BetaSuite';
      const one = await person(
        db,
        `df-e${index}`,
        {
          projectId: own.id,
          name: index === 0 ? 'Alice Cloud' : `Enriched ${index}`,
          countryCode,
          city,
        },
        index + 5,
      );
      await makeStar(db, {
        projectId: own.id,
        personId: one.id,
        starredAt: new Date(NOW.getTime() - (index + 2) * 24 * HOUR),
      });
      await makeStarredRead(db, { projectId: own.id, personId: one.id, state: 'complete' });
      if (index < 5) {
        // Recent star on compare repo (< 30 days ago).
        await makeAudienceStar(db, {
          projectId: own.id,
          personId: one.id,
          repoId: catalog.id,
          starredAt: new Date(NOW.getTime() - 5 * 24 * HOUR),
        });
        recentStarPersonIds.push(one.id);
      }
      if (index < 4) vipPersonIds.push(one.id);
      const basePayload = makePayload();
      await enrich(db, tokenId, one.id, {
        payload: {
          ...basePayload,
          employer: { name: employerName, domain: employerDomain, source: 's1' },
          facts: {
            ...basePayload.facts,
            roles: { values: roles.map((key) => ({ key, source: 's1' })) },
            company_size: { value: companySize, source: 's1' },
            decision_maker: { value: isCto || isFounder, source: 's1' },
            headline: headline === null ? { value: 'unknown' } : { value: headline, source: 's1' },
            main_product: { value: mainProduct, source: 's1' },
          },
        },
      });
    }
    await writeLastCompareStarredAt(db, own.id, recentStarPersonIds);
    await addPersonLabels(
      db,
      own.id,
      vipPersonIds,
      'vip',
      `00000000-0000-4000-8000-${next().toString(16).padStart(12, '0').slice(-12)}`,
    );

    // 5 pending (not enriched) people in Japan to prove projectHasEnriched === true vs filtered 0 enriched.
    for (let index = 0; index < 5; index += 1) {
      const one = await person(
        db,
        `df-jp${index}`,
        {
          projectId: own.id,
          name: `Japan Pending ${index}`,
          countryCode: 'JP',
          city: 'Tokyo',
          company: 'Tokyo Labs',
        },
        index,
      );
      await makeStar(db, {
        projectId: own.id,
        personId: one.id,
        starredAt: new Date(NOW.getTime() - (index + 1) * 24 * HOUR),
      });
    }

    return { slug: own.slug, otherSlug: other.slug, compareId: compare.id };
  },
  'overlap-drawer': async (db) => {
    const own = await createReportProject(db, 'ovd');
    const catalogA = await makeGithubRepo(db, {
      githubId: next(),
      fullName: `other/ovd-a-${TAG}`,
      topics: TOPICS,
      stargazerCount: 5000,
    });
    const compareA = await makeCompareRepo(db, {
      projectId: own.id,
      fullName: catalogA.fullName,
      githubId: catalogA.githubId,
      githubRepoId: catalogA.id,
    });
    const catalogB = await makeGithubRepo(db, {
      githubId: next(),
      fullName: `other/ovd-b-${TAG}`,
      topics: TOPICS,
      stargazerCount: 3200,
    });
    const compareB = await makeCompareRepo(db, {
      projectId: own.id,
      fullName: catalogB.fullName,
      githubId: catalogB.githubId,
      githubRepoId: catalogB.id,
    });
    const tokenId = await token(db, own.id);

    // 55 enriched stargazers on compareA (founder + 11-50) -> 2 pages in StargazersDrawer;
    // first 10 also star compareB (founder + cto, 51-200) -> second intersection + inactive dots in UpSet.
    for (let index = 0; index < 55; index += 1) {
      const one = await stargazer(db, `ovd-a${index}`, own.id, catalogA.id, index);
      const alsoB = index < 10;
      if (alsoB) {
        await makeAudienceStar(db, {
          projectId: own.id,
          personId: one.id,
          repoId: catalogB.id,
          starredAt: new Date(NOW.getTime() - 200 * HOUR),
        });
      }
      const base = makePayload();
      await enrich(db, tokenId, one.id, {
        payload: {
          ...base,
          facts: {
            ...base.facts,
            roles: {
              values: alsoB
                ? [
                    { key: 'founder', source: 's1' },
                    { key: 'cto', source: 's1' },
                  ]
                : [{ key: 'founder', source: 's1' }],
            },
            company_size: { value: alsoB ? '51-200' : '11-50', source: 's1' },
          },
        },
      });
    }
    // 5 enriched stargazers on pivot only (rest of pivot).
    for (let index = 0; index < 5; index += 1) {
      const one = await stargazer(db, `ovd-p${index}`, own.id, null, 60 + index);
      await enrich(db, tokenId, one.id, { payload: rolesPayload(['backend']) });
    }
    // 1 hidden-starred-list stargazer carrying stars on both compareA and compareB: excluded from `All 3` `See all`.
    const hiddenBoth = await person(db, 'ovd-ab-hidden', { projectId: own.id }, 70);
    await makeStar(db, {
      projectId: own.id,
      personId: hiddenBoth.id,
      starredAt: new Date(NOW.getTime() - 130 * 60_000),
    });
    await makeStarredRead(db, { projectId: own.id, personId: hiddenBoth.id, state: 'hidden' });
    await makeAudienceStar(db, {
      projectId: own.id,
      personId: hiddenBoth.id,
      repoId: catalogA.id,
      starredAt: new Date(NOW.getTime() - 200 * HOUR),
    });
    await makeAudienceStar(db, {
      projectId: own.id,
      personId: hiddenBoth.id,
      repoId: catalogB.id,
      starredAt: new Date(NOW.getTime() - 200 * HOUR),
    });
    await db.transaction((tx) => refreshRepoCounts(tx, NOW));
    return {
      slug: own.slug,
      pivotName: own.repoFullName,
      compareA: compareA.id,
      compareAName: compareA.fullName,
      compareB: compareB.id,
      compareBName: compareB.fullName,
    };
  },
};

await runSeed(scenarios);

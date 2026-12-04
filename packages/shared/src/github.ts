import { z } from 'zod';
import { httpUrlSchema } from './url.js';

/**
 * The GitHub App of the instance (fiche 11, model §2.1, §2.2, §3): its
 * states, the followed repositories, the alerts, and the REST contract
 * shared by the api and the console.
 */

const MINUTE_MS = 60_000;

export const githubAppStatuses = ['exchanging', 'ready', 'failed'] as const;
export type GithubAppStatus = (typeof githubAppStatuses)[number];

/** `repos.mode` (model §2.2): "own" (stargazers synced) or "compare". */
export const repoModes = ['own', 'compare'] as const;
export type RepoMode = (typeof repoModes)[number];

/** `github_installations.repository_selection`: GitHub's two values; only `selected` is accepted (fiche 11). */
export const repositorySelections = ['all', 'selected'] as const;
export type RepositorySelection = (typeof repositorySelections)[number];

/** `alerts.kind` (model §2.2, v17 adds `repo_private`). */
export const alertKinds = [
  'sync_incomplete',
  'repo_inaccessible',
  'repo_private',
  'installation_not_selected',
  'installation_suspended',
  'manifest_failed',
  'repo_lookup_failed',
] as const;
export type AlertKind = (typeof alertKinds)[number];

/** The alerts of the GitHub App and of the followed repositories, shown by Réglages (fiche 11). */
export const githubAlertKinds = [
  'installation_not_selected',
  'installation_suspended',
  'manifest_failed',
  'repo_lookup_failed',
] as const satisfies readonly AlertKind[];

export const INSTALLATION_RETURN_COOKIE = 'ga_gh_install_return';

export const githubRules = {
  /**
   * The manifest code is valid one hour at GitHub (model §3, #80): an
   * exchange still `exchanging` one hour after the return of GitHub reads
   * as "no App", and its job ends without calling GitHub.
   */
  manifestCodeTtlMs: 60 * MINUTE_MS,
  /** The signed `state` of the manifest flow lives as long as the code it waits for. */
  manifestStateTtlMs: 60 * MINUTE_MS,
  /** Short HttpOnly cookie lifetime for the installation callback return target (fiche 11: 10 min). */
  installationReturnCookieTtlSeconds: 10 * 60,
  /** Permissions of the manifest (#59): Metadata read, Contents write (needed to list the stargazers). */
  permissions: { metadata: 'read', contents: 'write' },
  /** `github.installation_refresh`: every day (fiche 03), at 2 h UTC (schedule of the worker). */
  installationRefreshCron: '0 2 * * *',
  /** The key of the `manifest_failed` alert (unique per `github_app_id`). */
  manifestAlertKey: 'app',
} as const;

/** A GitHub login (user or organization): letters, digits and single hyphens, 39 characters at most. */
export const githubLoginSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/);

const repoNamePart = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * `owner/name` of a repository, from `owner/name` or a GitHub URL
 * (`https://github.com/owner/name`, with or without `.git` or a trailing
 * slash); null when the text is neither.
 */
export function parseRepoFullName(input: string): string | null {
  let text = input.trim();
  const url = text.match(/^https?:\/\/(?:www\.)?github\.com\/(.+)$/i);
  if (url?.[1] !== undefined) text = url[1];
  text = text.replace(/\/+$/, '').replace(/\.git$/i, '');
  const [owner, name, ...rest] = text.split('/');
  if (owner === undefined || name === undefined || rest.length > 0) return null;
  if (!githubLoginSchema.safeParse(owner).success || !repoNamePart.test(name) || name === '.' || name === '..') {
    return null;
  }
  return `${owner}/${name}`;
}

export const repoFullNameSchema = z
  .string()
  .max(300)
  .transform((value, ctx) => {
    const fullName = parseRepoFullName(value);
    if (fullName === null) {
      ctx.addIssue({ code: 'custom', message: 'must be owner/name or a GitHub URL' });
      return z.NEVER;
    }
    return fullName;
  });

/** `POST /api/github/manifest`: the organization the App is created in, or null for the owner's account. */
export const manifestInputSchema = z.strictObject({
  organization: githubLoginSchema.nullable(),
});
export type ManifestInput = z.infer<typeof manifestInputSchema>;

/** The form the console submits to GitHub (manifest flow): `POST action` with the field `manifest`. */
export const manifestFormViewSchema = z.strictObject({
  // The browser of the owner submits a form to it: http or https only (AGENTS.md §9).
  action: httpUrlSchema,
  manifest: z.string(),
});
export type ManifestFormView = z.infer<typeof manifestFormViewSchema>;

/** `POST /api/repos`. */
export const repoAddInputSchema = z.strictObject({
  full_name: repoFullNameSchema,
  mode: z.enum(repoModes),
});
export type RepoAddInput = z.infer<typeof repoAddInputSchema>;

/**
 * The state of the App as the api reads it (fiche 11): an exchange still
 * `exchanging` one hour after the return of GitHub reads as `none`.
 */
export const githubAppViewSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('none') }),
  z.strictObject({ status: z.literal('exchanging') }),
  z.strictObject({ status: z.literal('failed') }),
  z.strictObject({
    status: z.literal('ready'),
    slug: z.string(),
    ownerLogin: z.string().nullable(),
    /** The page of the App on GitHub ("Gérer sur GitHub"). */
    htmlUrl: httpUrlSchema,
    /** The installation page of the App ("Installer l'App de l'instance"). */
    installUrl: httpUrlSchema,
    permissions: z.record(z.string(), z.string()),
  }),
]);
export type GithubAppView = z.infer<typeof githubAppViewSchema>;

/**
 * A repository granted to a GitHub App installation (v17, fiche 11, #116):
 * carries `ownerId` (numeric GitHub owner id) and `isPrivate` (private repos
 * are rejected with `409 repo_private` and never sent to `check.gitaudience.com`).
 */
export const grantedRepoSchema = z.strictObject({
  githubId: z.number().int().positive(),
  ownerId: z.number().int().positive(),
  fullName: z.string(),
  description: z.string().nullable(),
  stargazerCount: z.number().int().min(0),
  isPrivate: z.boolean(),
});
export type GrantedRepo = z.infer<typeof grantedRepoSchema>;

/** Account kind for creating a private GitHub App via manifest (v17, fiche 11). */
export const githubOwnerTypes = ['organization', 'user'] as const;
export type GithubOwnerType = (typeof githubOwnerTypes)[number];

/** Strict allowlist for `return_to` in the manifest and installation callbacks (v17, fiche 11). */
export const manifestReturnTargets = ['/projects/new', '/settings/github'] as const;
export type ManifestReturnTarget = (typeof manifestReturnTargets)[number];

/** `POST /api/github/apps/manifest` (v17, fiche 11, owner `administer`). */
export const githubAppManifestInputSchema = z.strictObject({
  owner_login: githubLoginSchema,
  owner_type: z.enum(githubOwnerTypes),
  return_to: z.enum(manifestReturnTargets),
});
export type GithubAppManifestInput = z.infer<typeof githubAppManifestInputSchema>;

/** Body of `POST /api/github/installation/return`: where the installation callback sends the owner back (fiche 11). */
export const installationReturnInputSchema = z.strictObject({
  return_to: z.enum(manifestReturnTargets),
});
export type InstallationReturnInput = z.infer<typeof installationReturnInputSchema>;

/** `POST /api/projects/:slug/compare-repos` (v17, fiche 11 & 13). */
export const compareRepoAddInputSchema = z.strictObject({
  full_name: repoFullNameSchema,
});
export type CompareRepoAddInput = z.infer<typeof compareRepoAddInputSchema>;

export const installationViewSchema = z.strictObject({
  installationId: z.number().int().positive(),
  accountGithubId: z.number().int().positive(),
  accountLogin: z.string(),
  repositorySelection: z.enum(repositorySelections),
  suspended: z.boolean(),
  repositories: z.array(grantedRepoSchema),
});
export type InstallationView = z.infer<typeof installationViewSchema>;

export const alertViewSchema = z.strictObject({
  kind: z.enum(alertKinds),
  key: z.string(),
  /** Parameters of the message, translated by the console. */
  detail: z.record(z.string(), z.json()),
  firstAt: z.iso.datetime(),
  lastAt: z.iso.datetime(),
});
export type AlertView = z.infer<typeof alertViewSchema>;

/** Summary of a project attached to a GitHub App (fiche 11 & 22: `/settings/github`). */
export const githubAppProjectRefSchema = z.strictObject({
  id: z.number().int().positive(),
  slug: z.string(),
  repoFullName: z.string(),
  onboardingStep: z.number().int().min(2).max(9),
});
export type GithubAppProjectRef = z.infer<typeof githubAppProjectRefSchema>;

const githubAppItemBase = {
  id: z.number().int().positive(),
  ownerLogin: z.string(),
  ownerType: z.enum(githubOwnerTypes),
  installations: z.array(installationViewSchema),
  projects: z.array(githubAppProjectRefSchema),
  projectCount: z.number().int().min(0),
  alerts: z.array(alertViewSchema),
};

/** One GitHub App entry returned by `GET /api/github/apps` (v17, fiche 11 & 22). */
export const githubAppItemViewSchema = z.discriminatedUnion('status', [
  z.strictObject({ ...githubAppItemBase, status: z.literal('exchanging') }),
  z.strictObject({ ...githubAppItemBase, status: z.literal('failed') }),
  z.strictObject({
    ...githubAppItemBase,
    status: z.literal('ready'),
    ownerGithubId: z.number().int().positive(),
    appId: z.number().int().positive(),
    slug: z.string(),
    htmlUrl: httpUrlSchema,
    installUrl: httpUrlSchema,
    permissions: z.record(z.string(), z.string()),
  }),
]);
export type GithubAppItemView = z.infer<typeof githubAppItemViewSchema>;

/** `GET /api/github/apps` (v17, fiche 11 & 22). */
export const githubAppsListViewSchema = z.strictObject({
  apps: z.array(githubAppItemViewSchema),
});
export type GithubAppsListView = z.infer<typeof githubAppsListViewSchema>;

/** One comparison repository returned by `GET/POST /api/projects/:slug/compare-repos` (v17, fiche 13 & 22). */
export const compareRepoViewSchema = z.strictObject({
  id: z.number().int().positive(),
  fullName: z.string(),
  githubId: z.number().int().positive().nullable(),
  githubRepoId: z.number().int().positive().nullable(),
  lookupPending: z.boolean(),
  stargazerCount: z.number().int().min(0).nullable(),
  description: z.string().nullable(),
  overlapCount: z.number().int().min(0).nullable(),
  overlap: z
    .strictObject({
      starred: z.number().int().min(0),
      listsRead: z.number().int().min(0),
      audience: z.number().int().min(0),
    })
    .nullable(),
});
export type CompareRepoView = z.infer<typeof compareRepoViewSchema>;

/** `GET /api/projects/:slug/compare-repos` (v17, fiche 13 & 22). */
export const compareRepoListViewSchema = z.strictObject({
  items: z.array(compareRepoViewSchema),
});
export type CompareRepoListView = z.infer<typeof compareRepoListViewSchema>;

/** `GET /api/github`: the App, its installations and the open alerts of the App and of the repositories. */
export const githubStateViewSchema = z.strictObject({
  app: githubAppViewSchema,
  installations: z.array(installationViewSchema),
  alerts: z.array(alertViewSchema),
});
export type GithubStateView = z.infer<typeof githubStateViewSchema>;

/** A followed repository; `lookupPending` until `github.repo_lookup` answered ("en cours"). */
export const repoViewSchema = z.strictObject({
  id: z.number().int().positive(),
  fullName: z.string(),
  mode: z.enum(repoModes),
  lookupPending: z.boolean(),
  stargazerCount: z.number().int().min(0).nullable(),
  description: z.string().nullable(),
  /**
   * The overlap of a comparison repository (fiche 13), from the starred
   * lists already read: the people of the audience whose list is read
   * (`complete` or `capped`) and who starred it, the lists read (the base),
   * and the audience (the coverage is `listsRead / audience`). Immediate
   * when the repository is known of `github_repos`; null while it is not
   * ("en cours" until `github.repo_lookup`) and for an "own" repository.
   */
  overlap: z
    .strictObject({
      starred: z.number().int().min(0),
      listsRead: z.number().int().min(0),
      audience: z.number().int().min(0),
    })
    .nullable(),
  /**
   * The last pass of an "own" repository (fiche 22: « Dernière sync »), with
   * the count read when it ended `incomplete`; null before the first one
   * and for a comparison repository. « Synchroniser » is disabled while it
   * is `running`.
   */
  lastRun: z
    .strictObject({
      status: z.enum(['running', 'complete', 'incomplete', 'failed']),
      startedAt: z.iso.datetime(),
      finishedAt: z.iso.datetime().nullable(),
      read: z.number().int().min(0).nullable(),
    })
    .nullable(),
});
export type RepoView = z.infer<typeof repoViewSchema>;

/** `PATCH /api/repos/:id`: the mode of a followed repository (fiche 22). */
export const repoModeChangeSchema = z.strictObject({ mode: z.enum(repoModes) });
export type RepoModeChange = z.infer<typeof repoModeChangeSchema>;

export const repoListViewSchema = z.strictObject({ repos: z.array(repoViewSchema) });
export type RepoListView = z.infer<typeof repoListViewSchema>;

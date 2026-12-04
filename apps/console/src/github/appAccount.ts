import { parseRepoFullName } from '@gitaudience/shared';

/**
 * The account of the GitHub App (fiche 11): the screen asks for a repository
 * to follow, and the App is created in the account that owns it (a private
 * App only sees the repositories of its account). Null without a valid
 * `owner/name` (or GitHub URL).
 */
export function appAccountOf(input: string): { repo: string; owner: string } | null {
  // A GitHub URL may carry a sub-path (`/tree/main`, `/stargazers`): only its owner/name counts (fiche 11).
  const url = input.trim().match(/^(https?:\/\/(?:www\.)?github\.com\/[^/]+\/[^/]+)\/.+$/i);
  const repo = parseRepoFullName(url?.[1] ?? input);
  if (repo === null) return null;
  const [owner] = repo.split('/');
  return owner === undefined ? null : { repo, owner };
}

const KEY = 'gitaudience.intendedRepo';

/** The repository typed to create the App and the box « personal account » (fiche 11). */
export interface IntendedRepo {
  repo: string;
  personal: boolean;
}

/** Kept in the browser during the round trip to GitHub (creation, then installation), never in the database. */
export function rememberIntendedRepo(intended: IntendedRepo): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(intended));
  } catch {
    // A browser that refuses the storage: the repository is then picked by hand.
  }
}

/** The repository typed before going to GitHub, null when none (or a stored value that is not one). */
export function intendedRepo(): IntendedRepo | null {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored === null) return null;
    const value: unknown = JSON.parse(stored);
    if (typeof value !== 'object' || value === null || !('repo' in value) || !('personal' in value)) return null;
    const { repo, personal } = value;
    if (typeof repo !== 'string' || typeof personal !== 'boolean') return null;
    const parsed = parseRepoFullName(repo);
    return parsed === null ? null : { repo: parsed, personal };
  } catch {
    return null;
  }
}

/** Forgotten once consumed, at the end of step 1 of the onboarding, and when an App is disconnected (fiche 11). */
export function forgetIntendedRepo(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Nothing kept.
  }
}

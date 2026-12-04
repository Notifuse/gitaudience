import type { ManifestReturnTarget } from '@gitaudience/shared';
import { api } from '../api/v17.js';

/**
 * Leaves for a GitHub installation page (install, fix, add or remove repos) after asking the
 * api to set the short return cookie, so the installation callback brings the owner back to
 * `returnTo` (fiche 11). If the cookie cannot be set, GitHub is opened anyway: the callback
 * then falls back to Réglages › Apps GitHub.
 */
export async function goToGithubInstall(url: string, returnTo: ManifestReturnTarget): Promise<void> {
  try {
    await api.installationReturn(returnTo);
  } finally {
    window.location.assign(url);
  }
}

/**
 * The owner comes back from an installation of the App on GitHub (fiche 21,
 * step 1, #104): the return of the installation brings `installed=1`; from
 * then on, a loader shows while the worker reads the installation, for 10
 * minutes at most. A click on « Installer l'App sur GitHub » sets nothing.
 * Kept in the browser, never in the database.
 */
const KEY = 'gitaudience.installPending';
const PENDING_MS = 10 * 60_000;

export function rememberInstallPending(now: Date): void {
  try {
    localStorage.setItem(KEY, now.toISOString());
  } catch {
    // A browser that refuses the storage: no loader, the installation shows when it is read.
  }
}

export function installPending(now: Date): boolean {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored === null) return false;
    const left = Date.parse(stored);
    return Number.isFinite(left) && now.getTime() - left < PENDING_MS && now.getTime() >= left;
  } catch {
    return false;
  }
}

/** The marker `installed=1` of the redirection of the return of the installation (fiche 11), as the router reads it. */
export function installedReturn(value: unknown): boolean {
  return value === 1 || value === '1' || value === true;
}

export function forgetInstallPending(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Nothing kept.
  }
}

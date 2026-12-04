import { REAL_GITHUB_ID_LIMIT } from '@gitaudience/shared';

/**
 * The avatar of a person (fiche 20, #140): Gravatar first, from the sha256 of
 * the primary email (`d=404`: no image means an error), then the GitHub avatar
 * of the numeric id (stable, unlike the login), then the initials. Nothing
 * leaves the browser in demo mode, on fictitious data (`remote` false) or for
 * a fictitious or invalid `github_id` (#82): neither Gravatar nor GitHub.
 * GitHub answers an image (the photo or its default one) whenever its CDN
 * answers: for a real person, the initials mean a network failure.
 */

async function sha256Hex(input: string): Promise<string | null> {
  if (typeof crypto === 'undefined' || crypto.subtle === undefined) return null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The hash, or null when it fails (Web Crypto may refuse): Gravatar is then skipped, never a rejected promise. */
async function safeHash(sha256: (text: string) => Promise<string | null>, input: string): Promise<string | null> {
  try {
    return await sha256(input);
  } catch {
    return null;
  }
}

/** Domains that never hold a person's mailbox: GitHub noreply and the reserved names of RFC 2606. */
const IGNORED_DOMAINS = ['users.noreply.github.com', 'example.com', 'example.org', 'example.net'];
const IGNORED_SUFFIXES = [
  '.users.noreply.github.com',
  '.example.com',
  '.example.org',
  '.example.net',
  '.example',
  '.invalid',
  '.localhost',
  '.test',
];

/**
 * The shape of a mailbox address: no space nor second `@`, a domain of at least two non-empty labels, without
 * a final dot (a bare reserved name such as `localhost` or `test` is not a mailbox either).
 */
const MAILBOX = /^[^\s@]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+$/u;

/** The address hashed for Gravatar, or null: no address, or one that cannot have a Gravatar of the person. */
function gravatarEmail(email: string | null): string | null {
  const normalized = (email ?? '').trim().toLowerCase();
  if (!MAILBOX.test(normalized)) return null;
  const domain = normalized.slice(normalized.lastIndexOf('@') + 1);
  if (IGNORED_DOMAINS.includes(domain) || IGNORED_SUFFIXES.some((suffix) => domain.endsWith(suffix))) return null;
  return normalized;
}

/** A real GitHub account: a positive integer below 10¹² (every fictitious id is at or above, #82). */
function isRealGithubId(githubId: number): boolean {
  return Number.isSafeInteger(githubId) && githubId > 0 && githubId < REAL_GITHUB_ID_LIMIT;
}

/** The GitHub avatar of a real account, without any call to the API. */
export function githubAvatarUrl(githubId: number, size: number): string | null {
  return isRealGithubId(githubId) ? `https://avatars.githubusercontent.com/u/${githubId}?s=${size}` : null;
}

// ---------------------------------------------------------------------------
// The Gravatars that already failed in this session (most people have none):
// not asked again, whatever the size. Bounded; the oldest is forgotten first.
// ---------------------------------------------------------------------------

export const GRAVATAR_FAILURE_CAP = 5_000;
const GRAVATAR_PREFIX = 'https://gravatar.com/avatar/';
const failedGravatars = new Set<string>();

function gravatarHashOf(url: string): string | null {
  if (!url.startsWith(GRAVATAR_PREFIX)) return null;
  const hash = url.slice(GRAVATAR_PREFIX.length).split('?')[0] ?? '';
  return /^[0-9a-f]{64}$/.test(hash) ? hash : null;
}

/** Called when an image failed to load: remembers it when it is a Gravatar. */
export function rememberGravatarFailure(url: string): void {
  const hash = gravatarHashOf(url);
  if (hash === null) return;
  failedGravatars.delete(hash);
  failedGravatars.add(hash);
  while (failedGravatars.size > GRAVATAR_FAILURE_CAP) {
    const oldest = failedGravatars.values().next().value;
    if (oldest === undefined) break;
    failedGravatars.delete(oldest);
  }
}

/** For the tests: an empty memory. */
export function forgetGravatarFailures(): void {
  failedGravatars.clear();
}

/** The images to try, in order; an empty list means the initials. */
export async function avatarSources(
  input: { email: string | null; githubId: number; remote: boolean; size: number },
  sha256: (text: string) => Promise<string | null> = sha256Hex,
): Promise<string[]> {
  if (!input.remote || !isRealGithubId(input.githubId)) return [];
  const sources: string[] = [];
  const email = gravatarEmail(input.email);
  const hash = email === null ? null : await safeHash(sha256, email);
  if (hash !== null && !failedGravatars.has(hash)) {
    sources.push(`${GRAVATAR_PREFIX}${hash}?d=404&s=${input.size}`);
  }
  const github = githubAvatarUrl(input.githubId, input.size);
  if (github !== null) sources.push(github);
  return sources;
}

// ---------------------------------------------------------------------------
// The state of the image shown
// ---------------------------------------------------------------------------

/** What the sources are computed from: an image is shown only for the input it was computed for. */
export function avatarKey(input: { email: string | null; githubId: number; remote: boolean; size: number }): string {
  return JSON.stringify([input.email, input.githubId, input.remote, input.size]);
}

export interface AvatarState {
  /** The `avatarKey` of the input the sources were computed for. */
  key: string;
  sources: readonly string[];
  /** How many images failed to load: the next one is tried. */
  failures: number;
  loaded: boolean;
}

export type AvatarAction =
  | { type: 'reset' }
  | { type: 'sources'; sources: readonly string[]; key?: string }
  | { type: 'loaded' }
  | { type: 'failed' };

export const initialAvatarState: AvatarState = { key: '', sources: [], failures: 0, loaded: false };

export function avatarReducer(state: AvatarState, action: AvatarAction): AvatarState {
  switch (action.type) {
    case 'reset':
      return initialAvatarState;
    case 'sources':
      return { key: action.key ?? '', sources: action.sources, failures: 0, loaded: false };
    case 'loaded':
      return { ...state, loaded: true };
    case 'failed':
      return { ...state, failures: state.failures + 1, loaded: false };
  }
}

/** The image to show, or null for the initials. */
export function avatarShown(state: AvatarState): string | null {
  return state.sources[state.failures] ?? null;
}

/**
 * The image to show for this input, or null: sources computed for another input (another person, the primary
 * address removed by E21) are never shown, not even for the render before the effect computes the new ones.
 */
export function avatarShownFor(state: AvatarState, key: string): string | null {
  return state.key === key ? avatarShown(state) : null;
}

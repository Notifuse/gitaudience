import { createHash } from 'node:crypto';
import { REAL_GITHUB_ID_LIMIT } from '@gitaudience/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  avatarKey,
  avatarReducer,
  avatarShown,
  avatarShownFor,
  avatarSources,
  forgetGravatarFailures,
  GRAVATAR_FAILURE_CAP,
  githubAvatarUrl,
  initialAvatarState,
  rememberGravatarFailure,
} from './avatar.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const gravatarOf = (email: string, size = 128) => `https://gravatar.com/avatar/${sha(email)}?d=404&s=${size}`;

afterEach(() => forgetGravatarFailures());

describe('the avatar of a person: Gravatar, then GitHub, then the initials (fiche 20, #140)', () => {
  it('T20.20 tries Gravatar first (sha256 of the trimmed, lowercased primary email), then the GitHub avatar of the numeric id, then the initials', async () => {
    const sources = await avatarSources({ email: '  Lena@Acme.IO ', githubId: 583231, remote: true, size: 128 });
    const github = 'https://avatars.githubusercontent.com/u/583231?s=128';
    expect(sources).toEqual([gravatarOf('lena@acme.io'), github]);
    expect(sources.join(' ')).not.toContain('lena');
    expect(sources.join(' ')).not.toContain('acme');
  });

  it('T20.20 the state of the image: Gravatar fails (404), then GitHub; GitHub fails too, then the initials; a new person starts over', () => {
    const sources = [gravatarOf('lena@acme.io'), 'https://avatars.githubusercontent.com/u/42?s=128'];
    let state = avatarReducer(initialAvatarState, { type: 'sources', sources });
    expect(avatarShown(state)).toBe(sources[0]);
    expect(state.loaded).toBe(false);
    state = avatarReducer(state, { type: 'failed' });
    expect(avatarShown(state)).toBe(sources[1]);
    state = avatarReducer(state, { type: 'loaded' });
    expect(state.loaded).toBe(true);
    state = avatarReducer(state, { type: 'failed' });
    expect(avatarShown(state)).toBeNull();
    expect(state.loaded).toBe(false);
    // Another person, or the primary address removed (E21): nothing shown until its own sources are known.
    state = avatarReducer(state, { type: 'reset' });
    expect(avatarShown(state)).toBeNull();
    expect(avatarReducer(state, { type: 'sources', sources: [] })).toEqual(initialAvatarState);
  });

  it('T20.20 without a primary email, or with an address that cannot be a person (no @, GitHub noreply, RFC 2606 reserved domains), starts at the GitHub avatar', async () => {
    for (const email of [
      null,
      '',
      '  ',
      'lena',
      '@acme.io',
      'lena@',
      '1+lena@users.noreply.github.com',
      'lena@example.com',
      'lena@example.org',
      'lena@example.net',
      'lena@mail.example.com',
      'lena@mail.example.org',
      'lena@mail.example.net',
      'lena@acme.example',
      'lena@acme.invalid',
      'lena@acme.localhost',
      'lena@acme.test',
      // Not the address of a mailbox: a space inside, a final dot, a bare reserved name, a noreply subdomain,
      // the mark of an address removed (E21) in the text.
      'lena@ example.com',
      'lena @acme.io',
      'lena@acme.io.',
      'lena@example.com.',
      '1+lena@users.noreply.github.com.',
      'dev@localhost',
      'a@test',
      'a@invalid',
      'a@example',
      'a@io',
      'x@sub.users.noreply.github.com',
      'team@corp.io ([email removed])',
      '[email removed]',
      'lena@acme..io',
      'lena@.acme.io',
      'lena@acme@io.com',
    ]) {
      const hash = vi.fn(async (text: string) => sha(text));
      const sources = await avatarSources({ email, githubId: 42, remote: true, size: 56 }, hash);
      expect(sources, String(email)).toEqual(['https://avatars.githubusercontent.com/u/42?s=56']);
      expect(hash, String(email)).not.toHaveBeenCalled();
    }
  });

  it('T20.20 a fictitious github_id (at or above REAL_GITHUB_ID_LIMIT) or an invalid one: no image at all, neither GitHub nor Gravatar, and the email is not hashed', async () => {
    expect(githubAvatarUrl(REAL_GITHUB_ID_LIMIT - 1, 128)).toBe(
      `https://avatars.githubusercontent.com/u/${REAL_GITHUB_ID_LIMIT - 1}?s=128`,
    );
    for (const githubId of [REAL_GITHUB_ID_LIMIT, REAL_GITHUB_ID_LIMIT + 1_000_000, 0, -3, 1.5, Number.NaN]) {
      expect(githubAvatarUrl(githubId, 128), String(githubId)).toBeNull();
      const hash = vi.fn(async (text: string) => sha(text));
      const sources = await avatarSources({ email: 'lena@acme.io', githubId, remote: true, size: 128 }, hash);
      expect(sources, String(githubId)).toEqual([]);
      expect(hash, String(githubId)).not.toHaveBeenCalled();
    }
  });

  it('T20.20 in demo mode or on fictitious data (remote false), no source at all: the initials, and the email is not even hashed', async () => {
    const hash = vi.fn(async (_text: string) => 'f'.repeat(64));
    const sources = await avatarSources({ email: 'lena@acme.io', githubId: 42, remote: false, size: 128 }, hash);
    expect(sources).toEqual([]);
    expect(hash).not.toHaveBeenCalled();
    expect(avatarShown(avatarReducer(initialAvatarState, { type: 'sources', sources }))).toBeNull();
  });

  it('T20.20 a hash that fails (Web Crypto refuses): Gravatar is skipped and GitHub stays, never a rejected promise', async () => {
    const sources = await avatarSources({ email: 'lena@acme.io', githubId: 42, remote: true, size: 128 }, async () => {
      throw new Error('digest refused');
    });
    expect(sources).toEqual(['https://avatars.githubusercontent.com/u/42?s=128']);
  });

  it('T20.20 the sources belong to the person they were computed for: another person or another address (E21) shows nothing until its own are known', () => {
    const sources = [gravatarOf('lena@acme.io'), 'https://avatars.githubusercontent.com/u/42?s=128'];
    const lena = avatarKey({ email: 'lena@acme.io', githubId: 42, remote: true, size: 128 });
    const state = avatarReducer(initialAvatarState, { type: 'sources', key: lena, sources });
    expect(avatarShownFor(state, lena)).toBe(sources[0]);
    // The primary address removed: same person, the key changes before the effect runs again.
    expect(avatarShownFor(state, avatarKey({ email: null, githubId: 42, remote: true, size: 128 }))).toBeNull();
    expect(
      avatarShownFor(state, avatarKey({ email: 'lena@acme.io', githubId: 43, remote: true, size: 128 })),
    ).toBeNull();
  });

  it('T20.20 without Web Crypto (no hash), Gravatar is skipped and GitHub stays', async () => {
    const sources = await avatarSources(
      { email: 'lena@acme.io', githubId: 42, remote: true, size: 128 },
      async () => null,
    );
    expect(sources).toEqual(['https://avatars.githubusercontent.com/u/42?s=128']);
  });

  it('T20.20 a Gravatar that failed once is not asked again in the session, whatever the size: GitHub directly', async () => {
    rememberGravatarFailure(gravatarOf('lena@acme.io', 56));
    rememberGravatarFailure('https://avatars.githubusercontent.com/u/42?s=56');
    expect(await avatarSources({ email: 'lena@acme.io', githubId: 42, remote: true, size: 128 })).toEqual([
      'https://avatars.githubusercontent.com/u/42?s=128',
    ]);
    expect(await avatarSources({ email: 'marc@acme.io', githubId: 43, remote: true, size: 128 })).toEqual([
      gravatarOf('marc@acme.io'),
      'https://avatars.githubusercontent.com/u/43?s=128',
    ]);
  });

  it('T20.20 the memory of failed Gravatars is bounded: past the cap, the oldest is forgotten', async () => {
    rememberGravatarFailure(gravatarOf('first@acme.io'));
    for (let i = 0; i < GRAVATAR_FAILURE_CAP; i += 1) {
      rememberGravatarFailure(`https://gravatar.com/avatar/${i.toString(16).padStart(64, '0')}?d=404&s=56`);
    }
    expect(await avatarSources({ email: 'first@acme.io', githubId: 42, remote: true, size: 128 })).toEqual([
      gravatarOf('first@acme.io'),
      'https://avatars.githubusercontent.com/u/42?s=128',
    ]);
  });
});

import { useEffect, useReducer } from 'react';
import {
  avatarKey,
  avatarReducer,
  avatarShownFor,
  avatarSources,
  initialAvatarState,
  rememberGravatarFailure,
} from '../people/avatar.js';
import { initials as initialsOf } from '../people/person.js';

type AvatarSize = 'page' | 'row';

const boxClass: Record<AvatarSize, string> = {
  page: 'h-16 w-16 text-page',
  row: 'h-7 w-7 text-caption',
};

/** Pixels asked of Gravatar and GitHub: twice the box, for high-density screens. */
const pixels: Record<AvatarSize, number> = { page: 128, row: 56 };

/**
 * The initials, with the image over them once it has loaded. No `crossOrigin` (#140): an opaque `no-cors` image that
 * the script never reads and that needs no CORS; no cookie of GitAudience leaves (another origin), and the
 * third-party cookies these domains may have are the browser's policy. `referrerPolicy="no-referrer"` keeps the
 * console address out.
 */
export function PersonAvatarView({
  initials,
  size,
  src,
  loaded,
  onLoad,
  onError,
}: {
  initials: string;
  size: AvatarSize;
  src: string | null;
  loaded: boolean;
  onLoad: () => void;
  onError: () => void;
}) {
  const shown = src !== null && loaded;
  return (
    <span
      className={`relative inline-flex flex-none items-center justify-center overflow-hidden rounded-selector bg-primary-soft font-semibold text-primary-text ${boxClass[size]}`}
    >
      <span aria-hidden={shown}>{initials}</span>
      {src === null ? null : (
        <img
          key={src}
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={onLoad}
          onError={onError}
          className={`absolute inset-0 h-full w-full object-cover ${loaded ? 'opacity-100' : 'opacity-0'}`}
        />
      )}
    </span>
  );
}

/**
 * The avatar of a person (fiche 20, #140): Gravatar, then GitHub, then the initials. `remote` is false in demo mode
 * and on fictitious data: then no image is ever requested.
 */
export function PersonAvatar({
  name,
  login,
  email,
  githubId,
  remote,
  size,
}: {
  name: string | null;
  /** The login for the initials; `'—'` in demo mode, where the login is never shown. */
  login: string;
  email: string | null;
  githubId: number;
  remote: boolean;
  size: AvatarSize;
}) {
  const [state, dispatch] = useReducer(avatarReducer, initialAvatarState);
  const key = avatarKey({ email, githubId, remote, size: pixels[size] });

  useEffect(() => {
    dispatch({ type: 'reset' });
    let active = true;
    const input = { email, githubId, remote, size: pixels[size] };
    void avatarSources(input).then((sources) => {
      if (active) dispatch({ type: 'sources', key: avatarKey(input), sources });
    });
    return () => {
      active = false;
    };
  }, [email, githubId, remote, size]);

  // Sources of another input (another person, the address removed by E21) are never shown, not even for one render.
  const src = avatarShownFor(state, key);
  return (
    <PersonAvatarView
      initials={initialsOf(name, login)}
      size={size}
      src={src}
      loaded={state.loaded}
      onLoad={() => dispatch({ type: 'loaded' })}
      onError={() => {
        if (src !== null) rememberGravatarFailure(src);
        dispatch({ type: 'failed' });
      }}
    />
  );
}

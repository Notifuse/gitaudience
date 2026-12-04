import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PersonAvatar, PersonAvatarView } from './PersonAvatar.js';

describe('the avatar image of a person (fiche 20, #140)', () => {
  it('T20.20 loads the image lazily, without referrer and without crossorigin (an opaque no-cors image the script never reads), over the initials', () => {
    const html = renderToStaticMarkup(
      <PersonAvatarView
        initials="LK"
        size="page"
        src="https://avatars.githubusercontent.com/u/42?s=128"
        loaded={false}
        onLoad={() => undefined}
        onError={() => undefined}
      />,
    );
    expect(html).toContain('LK');
    expect(html).toContain('src="https://avatars.githubusercontent.com/u/42?s=128"');
    expect(html.toLowerCase()).toContain('referrerpolicy="no-referrer"');
    expect(html).toContain('loading="lazy"');
    expect(html).toContain('alt=""');
    expect(html.toLowerCase()).not.toContain('crossorigin');
  });

  it('T20.20 without a source, the initials alone, no image', () => {
    const html = renderToStaticMarkup(
      <PersonAvatarView
        initials="LK"
        size="row"
        src={null}
        loaded={false}
        onLoad={() => undefined}
        onError={() => undefined}
      />,
    );
    expect(html).toContain('LK');
    expect(html).not.toContain('<img');
  });

  it('T20.20 the first render shows the initials only: no image before the Gravatar hash is known (Gravatar first)', () => {
    const html = renderToStaticMarkup(
      <PersonAvatar name="Lena Kovač" login="lenakv" email="lena@acme.io" githubId={42} remote size="page" />,
    );
    expect(html).toContain('LK');
    expect(html).not.toContain('<img');
  });
});

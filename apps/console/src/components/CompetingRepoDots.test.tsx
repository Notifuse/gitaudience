import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CompetingRepoDots } from './CompetingRepoDots.js';

describe('CompetingRepoDots', () => {
  it('renders nothing when there are no competing repositories', () => {
    expect(renderToStaticMarkup(<CompetingRepoDots items={[]} />)).toBe('');
  });

  it('renders one colored bullet per competing repository with combined accessible label', () => {
    const html = renderToStaticMarkup(
      <CompetingRepoDots
        items={[
          { id: 1, name: 'acme/alpha', color: '#6a5af9' },
          { id: 2, name: 'acme/beta', color: '#51e8fb' },
        ]}
      />,
    );
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="acme/alpha, acme/beta"');
    expect(html).toContain('#6a5af9');
    expect(html).toContain('#51e8fb');
  });
});

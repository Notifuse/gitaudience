import { Link } from '@tanstack/react-router';
import { createContext, type MouseEvent, type ReactNode, useContext } from 'react';
import { useOptionalProject } from '../../projects/context.js';

/**
 * When a page provides it (the dashboard, profile page), a link to a stargazer opens their record in a drawer over that page
 * instead of navigating to `/p/:slug/people/:personId`.
 */
export const OpenPersonContext = createContext<((personId: number) => void) | null>(null);

/** Link to a stargazer's record: keeps the real address (new tab with Cmd/Ctrl-click), opens in place when possible. */
export function PersonLink({
  personId,
  slug: explicitSlug,
  className,
  children,
}: {
  personId: number;
  slug?: string;
  className?: string;
  children: ReactNode;
}) {
  const active = useOptionalProject();
  const slug = explicitSlug ?? active?.slug;
  if (slug === undefined) throw new Error('PersonLink requires a slug prop or ProjectContext');
  const openPerson = useContext(OpenPersonContext);
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (openPerson === null || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    openPerson(personId);
  };
  return (
    <Link
      to="/p/$slug/people/$personId"
      params={{ slug, personId: String(personId) }}
      className={className}
      onClick={onClick}
    >
      {children}
    </Link>
  );
}

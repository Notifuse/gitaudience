import { type ReactNode, useCallback, useState } from 'react';
import { PersonPage } from './PersonPage.js';
import { OpenPersonContext } from './person-opener.js';

/**
 * Stargazer records opened from the wrapped page (dashboard, company drawer) show in a drawer over it, stacked on
 * top of any drawer already open, without leaving the page. The last record stays mounted once closed: its drawer
 * shell gives the keyboard focus back to the link that opened it (`identite-graphique.md` §4.10, #132).
 */
export function PersonDrawerHost({ children }: { children: ReactNode }) {
  const [shown, setShown] = useState<{ personId: number; open: boolean } | null>(null);
  const openPerson = useCallback((personId: number) => setShown({ personId, open: true }), []);
  const close = useCallback(() => setShown((current) => (current === null ? null : { ...current, open: false })), []);
  return (
    <OpenPersonContext.Provider value={openPerson}>
      {children}
      {shown === null ? null : (
        <PersonPage key={shown.personId} personId={shown.personId} open={shown.open} onClose={close} />
      )}
    </OpenPersonContext.Provider>
  );
}

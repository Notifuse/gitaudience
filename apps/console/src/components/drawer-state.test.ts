import { describe, expect, it } from 'vitest';
import { nextWhileOpen, type WhileOpen } from './drawer-state.js';

describe('state of a drawer whose shell stays mounted (identite-graphique §4.10, #132)', () => {
  const init = () => ({ name: 'fresh' });

  it('builds the state at each opening and drops it at closing', () => {
    const closed: WhileOpen<{ name: string }> = { open: false, value: null };
    const opened = nextWhileOpen(closed, true, init);
    expect(opened).toEqual({ open: true, value: { name: 'fresh' } });
    const edited = { open: true, value: { name: 'edited' } };
    expect(nextWhileOpen(edited, false, init)).toEqual({ open: false, value: null });
  });

  it('keeps the state while the drawer stays open or closed (same object, no new render)', () => {
    const edited = { open: true, value: { name: 'edited' } };
    expect(nextWhileOpen(edited, true, init)).toBe(edited);
    const closed = { open: false, value: null };
    expect(nextWhileOpen(closed, false, init)).toBe(closed);
  });
});

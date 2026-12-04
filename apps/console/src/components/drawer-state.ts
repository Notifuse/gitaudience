import { useState } from 'react';

/** State of a drawer whose shell stays mounted (identite-graphique §4.10, #132): `value` exists only while it is open. */
export interface WhileOpen<T> {
  open: boolean;
  value: T | null;
}

/** Builds the state at each opening and drops it at closing; returns `current` itself when `open` has not changed. */
export function nextWhileOpen<T>(current: WhileOpen<T>, open: boolean, init: () => T): WhileOpen<T> {
  if (current.open === open) return current;
  return { open, value: open ? init() : null };
}

/**
 * The state of the content of a drawer whose `<Drawer open={…} destroyOnHidden>` shell stays mounted so antd gives the
 * keyboard focus back to the element that opened it: built by `init` at each opening (as a drawer mounted on opening
 * would), `null` while closed. Adjusted during render, so the first render after an opening already sees it.
 */
export function useStateWhileOpen<T>(open: boolean, init: () => T): [T | null, (update: (current: T) => T) => void] {
  const [state, setState] = useState<WhileOpen<T>>(() => nextWhileOpen<T>({ open: !open, value: null }, open, init));
  const current = nextWhileOpen(state, open, init);
  if (current !== state) setState(current);
  const update = (change: (value: T) => T) =>
    setState((previous) => (previous.value === null ? previous : { ...previous, value: change(previous.value) }));
  return [current.value, update];
}

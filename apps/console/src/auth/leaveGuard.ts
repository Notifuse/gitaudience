/**
 * What « Se déconnecter » waits for (revue du lot 4, point 2): a screen
 * that holds an edit not confirmed (the draft of Consignes) registers a
 * guard while it is open; the logout runs them all first, and stays when
 * one refuses (the screen shows why). No React here.
 */
const guards = new Set<() => Promise<void>>();

/** Registers a guard; the returned function removes it (the screen closes). */
export function guardLeaving(guard: () => Promise<void>): () => void {
  guards.add(guard);
  return () => {
    guards.delete(guard);
  };
}

/** Before the logout: every guard, settled; rejects with the first refusal. */
export async function beforeLeaving(): Promise<void> {
  await Promise.all([...guards].map((guard) => guard()));
}

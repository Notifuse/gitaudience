import { describe, expect, it } from 'vitest';
import { beforeLeaving, guardLeaving } from './leaveGuard.js';

describe('« Se déconnecter » waits for the screen open (revue du lot 4, point 2)', () => {
  it('waits for every guard registered before the logout; a refused guard stops it', async () => {
    const order: string[] = [];
    let confirm: () => void = () => undefined;
    const release = guardLeaving(
      () =>
        new Promise<void>((resolve) => {
          confirm = () => {
            order.push('draft confirmed');
            resolve();
          };
        }),
    );
    const leaving = beforeLeaving().then(() => order.push('logout'));
    await Promise.resolve();
    expect(order).toEqual([]);
    confirm();
    await leaving;
    expect(order).toEqual(['draft confirmed', 'logout']);
    release();
    const refused = guardLeaving(async () => {
      throw new Error('not saved');
    });
    await expect(beforeLeaving()).rejects.toThrow('not saved');
    refused();
    await expect(beforeLeaving()).resolves.toBeUndefined();
  });
});

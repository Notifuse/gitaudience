import type { HighlightedReport } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import { ReportsSync } from './reportsSync.js';

interface SavedView {
  highlightedReports: readonly HighlightedReport[];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ReportsSync (step 8 highlighted reports queue)', () => {
  it('serializes writes and coalesces rapid toggles into the latest selection', async () => {
    const sent: (readonly HighlightedReport[])[] = [];
    const gates: ReturnType<typeof deferred<SavedView>>[] = [];
    const saved: (readonly HighlightedReport[])[] = [];
    const sync = new ReportsSync<SavedView>({
      save: (reports) => {
        sent.push(reports);
        const gate = deferred<SavedView>();
        gates.push(gate);
        return gate.promise;
      },
      onSaved: (view) => saved.push(view.highlightedReports),
      onError: () => undefined,
    });

    sync.write(['overlap']);
    await Promise.resolve();
    sync.write(['overlap', 'fact:roles']);
    sync.write(['overlap', 'companies']);
    expect(sent).toEqual([['overlap']]);
    expect(sync.dirty).toBe(true);

    const flushed = sync.flush();
    gates[0]?.resolve({ highlightedReports: ['overlap'] });
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toEqual([['overlap'], ['overlap', 'companies']]);

    gates[1]?.resolve({ highlightedReports: ['overlap', 'companies'] });
    await flushed;
    expect(sync.dirty).toBe(false);
    expect(saved).toEqual([['overlap', 'companies']]);
  });

  it('never reports an answer overtaken by a newer selection: it would tick again a report unticked meanwhile', async () => {
    const gates: ReturnType<typeof deferred<SavedView>>[] = [];
    const saved: (readonly HighlightedReport[])[] = [];
    const sync = new ReportsSync<SavedView>({
      save: (reports) => {
        const gate = deferred<SavedView>();
        gates.push(gate);
        return gate.promise;
      },
      onSaved: (view) => saved.push(view.highlightedReports),
      onError: () => undefined,
    });

    sync.write(['overlap', 'companies']);
    await Promise.resolve();
    sync.write(['companies']);
    gates[0]?.resolve({ highlightedReports: ['overlap', 'companies'] });
    await Promise.resolve();
    await Promise.resolve();
    expect(saved).toEqual([]);

    const flushed = sync.flush();
    gates[1]?.resolve({ highlightedReports: ['companies'] });
    await flushed;
    expect(saved).toEqual([['companies']]);
  });

  it('rejects flush on failure and retries on next flush', async () => {
    let attempts = 0;
    const sync = new ReportsSync<SavedView>({
      save: async (reports) => {
        attempts += 1;
        if (attempts === 1) throw new Error('network');
        return { highlightedReports: reports };
      },
      onSaved: () => undefined,
      onError: () => undefined,
    });

    sync.write(['companies']);
    await expect(sync.flush()).rejects.toThrow('network');
    expect(sync.dirty).toBe(true);
    await sync.flush();
    expect(sync.dirty).toBe(false);
  });
});

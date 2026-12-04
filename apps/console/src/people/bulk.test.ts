import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client.js';
import { bulkOutcome, bulkPoll, bulkTarget } from './bulk.js';

const run = (status: 'running' | 'complete' | 'incomplete' | 'failed') => ({ runId: 7, status, expected: 1, done: 0 });

describe('the actions in bulk of the list (fiche 19)', () => {
  it('nothing may be launched while the list shown is still the previous one (a filter or a page changed)', () => {
    const list = { ready: false, pageIds: [1, 2], filter: { labels: ['vip'] }, q: undefined, busy: false };
    expect(bulkTarget({ selected: new Set([1]), all: false }, list)).toBeNull();
    expect(bulkTarget({ selected: new Set(), all: true }, list)).toBeNull();
  });

  it('the ids are those of the page shown, « tous les résultats » the filter and the search of the address', () => {
    const list = { ready: true, pageIds: [3, 4], filter: { labels: ['vip'] }, q: ' pier ', busy: false };
    // An id ticked on an older page is not sent.
    expect(bulkTarget({ selected: new Set([1, 3]), all: false }, list)).toEqual({ person_ids: [3] });
    expect(bulkTarget({ selected: new Set([1]), all: false }, list)).toBeNull();
    expect(bulkTarget({ selected: new Set(), all: true }, list)).toEqual({
      all: true,
      filter: { labels: ['vip'] },
      q: 'pier',
    });
  });

  it('a second action waits for the end of the pass followed', () => {
    const list = { ready: true, pageIds: [3], filter: {}, q: undefined, busy: true };
    expect(bulkTarget({ selected: new Set([3]), all: false }, list)).toBeNull();
  });

  it('a pass is followed while it runs, and no longer once it ended or the api refused it (not_found)', () => {
    const notFound = new ApiError(404, 'not_found');
    expect(bulkPoll(undefined, null)).toBe(1000);
    expect(bulkPoll(run('running'), null)).toBe(1000);
    expect(bulkPoll(run('complete'), null)).toBe(false);
    expect(bulkPoll(undefined, notFound)).toBe(false);
    expect(bulkOutcome(run('running'), null)).toBeNull();
    expect(bulkOutcome(run('complete'), null)).toBe('complete');
    expect(bulkOutcome(run('incomplete'), null)).toBe('failed');
    expect(bulkOutcome(undefined, notFound)).toBe('failed');
  });

  it('a read that fails on the network is not a failure of the pass: its state stays unknown, it is read again', () => {
    const network = new TypeError('Failed to fetch');
    const server = new ApiError(502, 'unexpected');
    expect(bulkOutcome(run('running'), network)).toBeNull();
    expect(bulkOutcome(undefined, server)).toBeNull();
    expect(bulkPoll(run('running'), network)).toBe(3000);
    expect(bulkPoll(undefined, server)).toBe(3000);
  });

  it('a 408 or a 429 is a refusal of the moment: the state stays unknown, the pass is read again (revue du lot 2)', () => {
    for (const status of [408, 429]) {
      const error = new ApiError(status, 'unexpected');
      expect(bulkOutcome(run('running'), error)).toBeNull();
      expect(bulkPoll(run('running'), error)).toBe(3000);
    }
  });
});

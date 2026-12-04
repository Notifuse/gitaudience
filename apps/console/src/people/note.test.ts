import { describe, expect, it } from 'vitest';
import { NoteDraft } from './note.js';

/** A write whose answer comes back later (the network is slow). */
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('the note of the fiche (fiche 20): an older answer never erases a newer edit', () => {
  it('a write answered while the person types again keeps the new text, unsaved', async () => {
    const note = new NoteDraft();
    note.read('');
    note.edit('Met at the');
    const first = note.submit();
    expect(first).toEqual({ body: 'Met at the', revision: 1 });
    // The answer is delayed; meanwhile, the person goes on typing.
    const answer = deferred<string>();
    const write = answer.promise.then((text) => note.saved(first?.revision ?? 0, text));
    note.edit('Met at the meetup');
    answer.resolve('Met at the');
    expect(await write).toBe(false);
    expect(note.value).toBe('Met at the meetup');
    expect(note.unsaved).toBe(true);
    // A read of the fiche (the cache refreshed by the answer) does not take it back either.
    expect(note.read('Met at the')).toBe(false);
    expect(note.value).toBe('Met at the meetup');
    // The next write, answered for its own revision, is the one accepted.
    const second = note.submit();
    expect(second?.revision).toBe(2);
    expect(note.saved(2, 'Met at the meetup')).toBe(true);
    expect(note.unsaved).toBe(false);
  });

  it('going back to the older text is still a newer edit', () => {
    const note = new NoteDraft();
    note.read('a');
    note.edit('ab');
    const sent = note.submit();
    note.edit('a');
    expect(note.saved(sent?.revision ?? 0, 'ab')).toBe(false);
    expect(note.value).toBe('a');
    expect(note.submit()).toEqual({ body: 'a', revision: 2 });
  });

  it('nothing to write without an edit; the text of the server is taken while nothing waits', () => {
    const note = new NoteDraft();
    expect(note.submit()).toBeNull();
    expect(note.read('server')).toBe(true);
    expect(note.value).toBe('server');
  });

  it('a revision on its way is not sent again; after a failure it may be', () => {
    const note = new NoteDraft();
    note.edit('first');
    const sent = note.submit();
    expect(sent?.revision).toBe(1);
    // A second blur while the write waits sends nothing.
    expect(note.submit()).toBeNull();
    note.failed(1);
    expect(note.submit()).toEqual({ body: 'first', revision: 1 });
    expect(note.saved(1, 'first')).toBe(true);
    expect(note.submit()).toBeNull();
  });
});

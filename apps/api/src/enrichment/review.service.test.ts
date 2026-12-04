import type { Executor } from '@gitaudience/db';
import type { MemberRow } from '@gitaudience/db/auth/read';
import { DomainError } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import type { Clock } from '../infra/clock/clock.js';
import type { UnitOfWork } from '../infra/db/unit-of-work.js';
import { ReviewService } from './review.service.js';

/** Any access to the database fails the test: the route must answer before any lookup. */
function untouchable<T extends object>(name: string): T {
  return new Proxy({} as T, {
    get(_target, property) {
      throw new Error(`${name}.${String(property)} was used`);
    },
  });
}

const service = new ReviewService(
  untouchable<Executor>('db'),
  untouchable<UnitOfWork>('uow'),
  untouchable<Clock>('clock'),
);
// The member is never read before the id is checked.
const member = untouchable<MemberRow>('member');

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
  throw new Error('no error');
}

describe('the id of an enrichment beyond Number.MAX_SAFE_INTEGER (fiche 15, model §2)', () => {
  it('T15.10 the case and the three decisions answer not_found before any lookup, without a query', async () => {
    for (const id of ['9007199254740992', '9007199254740993', '9223372036854775807']) {
      expect(await codeOf(service.enrichment(id)), id).toBe('not_found');
      for (const decision of ['validate', 'hide', 'relaunch'] as const) {
        expect(await codeOf(service.decide(member, id, decision)), `${id} ${decision}`).toBe('not_found');
      }
    }
  });
});

import { Injectable } from '@nestjs/common';
import type { RateLimit } from '../github-client/github-client.js';

/**
 * The last rate limits GitHub answered to this worker (fiche 03, P12, #114):
 * GraphQL (`sync.own_repo`, `people.repos` since #148) and REST core
 * (`sync.starred_lot`, `people.orgs`) are tracked separately in memory, each keyed by `installationId` so multiple
 * projects under the same App share their installation budget while projects
 * under distinct Apps run independently (T03.3, T13.19).
 */
@Injectable()
export class GithubBudget {
  private readonly lastGraphql = new Map<number, RateLimit>();
  private readonly lastRest = new Map<number, RateLimit>();

  observeGraphql(installationId: number, rate: RateLimit | null): void {
    if (rate !== null) this.lastGraphql.set(installationId, rate);
  }

  observeRest(installationId: number, rate: RateLimit | null): void {
    if (rate !== null) this.lastRest.set(installationId, rate);
  }

  /** Forgets the last answers, as a worker that starts (tests: each case starts from a new hour). */
  forget(): void {
    this.lastGraphql.clear();
    this.lastRest.clear();
  }

  /** The last GraphQL rate limit of an installation still valid at `now` (before its `resetAt`), null otherwise. */
  currentGraphql(installationId: number, now: Date): RateLimit | null {
    const rate = this.lastGraphql.get(installationId);
    if (rate === undefined || rate.resetAt.getTime() <= now.getTime()) return null;
    return rate;
  }

  /** The last REST core rate limit of an installation still valid at `now`, null otherwise (#114). */
  currentRest(installationId: number, now: Date): RateLimit | null {
    const rate = this.lastRest.get(installationId);
    if (rate === undefined || rate.resetAt.getTime() <= now.getTime()) return null;
    return rate;
  }
}

import { sampledForReview } from '@gitaudience/shared';
import type { IdGenerator } from '../../apps/api/src/infra/ids.js';

/**
 * The injected generator of the tests (model §4.2): a deterministic
 * sequence of distinct UUIDs whose 2 % draw is known — by default the ids
 * drawn for review are left out, so that a valid payload is `ok` — and
 * seeds `seed-1`, `seed-2`…
 */
export class SequenceIds implements IdGenerator {
  private lockCount = 0;
  private capabilityCount = 0;
  private seedCount = 0;
  private labelCount = 0;

  constructor(private readonly options: { prefix?: string; keepSampled?: boolean } = {}) {}

  lockId(): string {
    for (;;) {
      this.lockCount += 1;
      const id = `00000000-0000-4000-${this.options.prefix ?? 'a000'}-${this.lockCount.toString(16).padStart(12, '0')}`;
      if (this.options.keepSampled === true || !sampledForReview(id)) return id;
    }
  }

  /** `cap<prefix>` and a counter: base64url, 24 characters, distinct (model §4.1). */
  capability(): string {
    this.capabilityCount += 1;
    return `cap${this.options.prefix ?? 'a000'}${this.capabilityCount.toString(16).padStart(17, '0')}`;
  }

  calibrationSeed(): string {
    this.seedCount += 1;
    return `seed-${this.seedCount}`;
  }

  /** A UUID per label, distinct (`labels.id`). */
  labelId(): string {
    this.labelCount += 1;
    return `00000000-0000-4000-${this.options.prefix === undefined ? 'd000' : this.options.prefix}-${(0x100000 + this.labelCount).toString(16).padStart(12, '0')}`;
  }

  /** The next lock id the sequence will give, drawn for review: to test the draw of 2 %. */
  static sampled(prefix = 'b000'): string {
    for (let n = 1; ; n += 1) {
      const id = `00000000-0000-4000-${prefix}-${n.toString(16).padStart(12, '0')}`;
      if (sampledForReview(id)) return id;
    }
  }
}

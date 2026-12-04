import type { PublicDay } from './types.js';

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;

/** A simulated date: `now` minus an offset in days (fractions allowed). */
export function daysBefore(now: Date, days: number): Date {
  return new Date(now.getTime() - Math.round(days * DAY_MS));
}

/** Midnight UTC of a public day. */
export function publicDayTime(day: PublicDay): number {
  return Date.parse(`${day}T00:00:00.000Z`);
}

/**
 * Days between a public day and the date of the record of the public
 * figures. A simulated date `now − offset` with `offset ≤ this` is never
 * before that public day, whatever `now` after the record: dates stay
 * relative to `now` (T23.2) and no star precedes its repository.
 */
export function daysSinceAtRecord(day: PublicDay, recordedAt: PublicDay): number {
  return (publicDayTime(recordedAt) - publicDayTime(day)) / DAY_MS;
}

import { type FocusRef, reduceFocus } from '@gitaudience/shared';
import type { AnswerSnapshot } from './agent.js';
import { worldConfig, worldConfigV2, worldProfiles } from './config.js';
import type { World } from './types.js';

/**
 * What the world publishes over time (fiche 23, #107, #108): the version of
 * the configuration and the versions of the active target profiles at an
 * instant of its timeline. A `save` answer is given only when the snapshot
 * of the lock that receives it is the one published at its instant
 * (otherwise `save_enrichment` would answer `config_outdated`, model §4.2);
 * its payload carries the facts of that configuration and a score for each
 * profile of that snapshot.
 */

export type ProfileRef = keyof typeof worldProfiles;
export const PROFILE_REFS: readonly ProfileRef[] = ['p1', 'p2', 'p3', 'p4'];

export interface WorldSnapshot {
  configVersion: 1 | 2;
  /** The active profiles and their versions, in the order of their creation. */
  profiles: ReadonlyArray<{ ref: ProfileRef; version: number }>;
}

/**
 * The snapshot published at `at` on the timeline of a project (v2 and P1 v2 /
 * P3 archived / P4 created apply to the primary project only; secondary
 * projects stay on v1 + P1..P3 v1). Null before the first publication.
 */
export function worldSnapshotAt(world: World, at: Date, hasTeamWork = true): WorldSnapshot | null {
  const t = at.getTime();
  const { configV1, configV2, p1V2, p3Archived, p4Created } = world.timeline;
  if (t < configV1.getTime()) return null;
  if (!hasTeamWork) {
    return {
      configVersion: 1,
      profiles: [
        { ref: 'p1', version: 1 },
        { ref: 'p2', version: 1 },
        { ref: 'p3', version: 1 },
      ],
    };
  }
  const v2 = t >= configV2.getTime();
  const profiles: Array<{ ref: ProfileRef; version: number }> = [
    { ref: 'p1', version: t >= p1V2.getTime() ? 2 : 1 },
    { ref: 'p2', version: 1 },
  ];
  if (t < p3Archived.getTime()) profiles.push({ ref: 'p3', version: v2 ? 2 : 1 });
  if (t >= p4Created.getTime()) profiles.push({ ref: 'p4', version: 1 });
  return { configVersion: v2 ? 2 : 1, profiles };
}

/** The focus of a version of a profile of the world: P3 v2 is reduced by the publication of the configuration v2. */
export function profileFocus(ref: ProfileRef, version: number): FocusRef[] {
  const focus = [...worldProfiles[ref].focus];
  return ref === 'p3' && version >= 2 ? reduceFocus(focus, worldConfigV2.facts) : focus;
}

/** The snapshot as the answers read it, the profiles named by their ids in the base. */
export function answerSnapshot(
  world: World,
  snapshot: WorldSnapshot,
  ids: Readonly<Partial<Record<ProfileRef, number>>>,
): AnswerSnapshot {
  const config = worldConfig(world, snapshot.configVersion);
  return {
    facts: config.facts,
    profiles: snapshot.profiles.map(({ ref, version }) => {
      const id = ids[ref];
      if (id === undefined) throw new Error(`no id for the target profile ${ref}`);
      return { id, focus: profileFocus(ref, version) };
    }),
  };
}

/** Whether a lock of the base (its configuration version and `{ id: version }`) has the snapshot of the world. */
export function sameSnapshot(
  snapshot: WorldSnapshot,
  lock: { configVersion: number; profileVersions: Readonly<Record<string, number>> },
  ids: Readonly<Partial<Record<ProfileRef, number>>>,
): boolean {
  if (snapshot.configVersion !== lock.configVersion) return false;
  const expected = Object.fromEntries(snapshot.profiles.map(({ ref, version }) => [String(ids[ref]), version]));
  const keys = Object.keys(expected);
  return (
    keys.length === Object.keys(lock.profileVersions).length &&
    keys.every((key) => lock.profileVersions[key] === expected[key])
  );
}

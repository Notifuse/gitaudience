/**
 * Lifecycle of a person's enrichment (model §4.3): the states, and the table
 * of transitions as one pure function. `applyPersonEvent`
 * (packages/db/src/lifecycle/write.ts) is the only function that applies it.
 */

/** `people.enrich_state`. */
export const enrichStates = ['pending', 'done', 'to_review', 'skipped', 'error'] as const;
export type EnrichState = (typeof enrichStates)[number];

/** `people.pending_reason`, in the order of service (`queue_rank`, model §4.2). */
export const pendingReasons = ['new', 'relaunch', 'profile_changed', 'requalify'] as const;
export type PendingReason = (typeof pendingReasons)[number];

/** `people.queue_rank`: the lower, the sooner a person is served. */
export const pendingReasonRank: Readonly<Record<PendingReason, number>> = {
  new: 0,
  relaunch: 1,
  profile_changed: 2,
  requalify: 3,
};

/** Reasons of `skip_person` (model §4.1). */
export const agentSkipReasons = ['no_public_info', 'not_a_person', 'unreachable'] as const;
export type AgentSkipReason = (typeof agentSkipReasons)[number];

/** `people.skip_reason`: the reasons of `skip_person`, and `review_hidden` (E13). */
export const skipReasons = [...agentSkipReasons, 'review_hidden'] as const;
export type SkipReason = (typeof skipReasons)[number];

/** `enrichments.review_state`. */
export const reviewStates = ['ok', 'to_review', 'validated', 'hidden'] as const;
export type ReviewState = (typeof reviewStates)[number];

/** Review state of an enrichment when it is inserted (E6 to E8). */
export const initialReviewStates = ['ok', 'to_review'] as const;
export type InitialReviewState = (typeof initialReviewStates)[number];

/** `locks.status`. */
export const lockStatuses = ['active', 'saved', 'skipped', 'failed'] as const;
export type LockStatus = (typeof lockStatuses)[number];

/** `person_events.kind`. */
export const personEventKinds = [
  'profile_changed',
  'enriched',
  'skipped',
  'failed',
  'validated',
  'hidden',
  'relaunched',
  'overridden',
  'override_removed',
  'suspect_marked',
  'email_removed',
  'enrichment_trimmed',
] as const;
export type PersonEventKind = (typeof personEventKinds)[number];

/** The state columns of a person that the table of transitions decides. */
export interface PersonState {
  enrichState: EnrichState;
  /** Non null if and only if `pending`. */
  pendingReason: PendingReason | null;
  /** Non null if and only if `skipped`. */
  skipReason: SkipReason | null;
  /** Priority date in the queue; kept when the person leaves `pending`. */
  queueAt: Date;
}

/**
 * An event of the table (E1 to E21), with the facts the table reads to
 * choose the arrival state. Those facts are read by `applyPersonEvent`.
 */
export type EnrichEvent =
  /** E1: the new row, with `queue_at` = `first_starred_at`. */
  | { type: 'person_created'; firstStarredAt: Date }
  /** E2 to E4: rows of the table without a call of `applyPersonEvent`. */
  | { type: 'lock_taken' }
  | { type: 'lock_expired' }
  | { type: 'refused' }
  /** E5. */
  | { type: 'refused_3' }
  /** E6, E7, or E8 when `profile_updated_at > locks.created_at` (lost update, P4). */
  | { type: 'saved_ok' | 'saved_to_review'; profileUpdatedAt: Date | null; lockCreatedAt: Date }
  /** E9. */
  | { type: 'skipped'; reason: AgentSkipReason }
  /** E10: `queue_at` = `profile_updated_at`. */
  | { type: 'profile_changed'; profileUpdatedAt: Date }
  /**
   * E11: only a person with a current enrichment is a target, when it is of
   * an earlier configuration version than the published one or (v16) when
   * its agent score of an active profile is missing or outdated
   * (`requalifyTarget`).
   */
  | { type: 'requalified'; currentIsTarget: boolean; firstStarredAt: Date }
  /** E12. */
  | { type: 'review_validated' }
  /** E13. */
  | { type: 'review_hidden'; hasCurrentEnrichment: boolean }
  /** E14: `queue_at` = the moment of the relaunch. */
  | { type: 'relaunched'; at: Date }
  /** E15 to E19: enrich_state unchanged. */
  | {
      type: 'override_set' | 'override_removed' | 'suspect_changed' | 'audience_changed' | 'gone' | 'calibration_drawn';
    }
  /** E20: the row is already deleted by the caller. */
  | { type: 'excluded' }
  /** E21 (v16, #109): an owner removed an address; enrich_state unchanged. */
  | { type: 'email_removed' }
  /** E22 (v17, #120): excess enrichment trimmed beyond the 500 most recent in confirmed `free` state. */
  | { type: 'enrichment_trimmed'; processed: boolean; firstStarredAt: Date };

export type EnrichEventType = EnrichEvent['type'];

/** Row of the table of transitions. */
export type TransitionRow = `E${number}`;

export type Transition =
  /** Absent case of the table: nothing changes (`invalid_transition`, model §4.9). */
  | { outcome: 'invalid_transition' }
  /**
   * Accepted. `state` is the arrival state (the start state when the table
   * says « inchangé »); `writes` is false when the event is accepted without
   * any write by `applyPersonEvent` (E11 off target, E19; E2 to E4 do not
   * call it).
   */
  | { outcome: 'accepted'; row: TransitionRow; state: PersonState; writes: boolean }
  /** E20, from any state: the row is gone. */
  | { outcome: 'deleted'; row: 'E20' };

const invalid: Transition = { outcome: 'invalid_transition' };

function accepted(row: TransitionRow, state: PersonState, writes = true): Transition {
  return { outcome: 'accepted', row, state, writes };
}

function pending(reason: PendingReason, queueAt: Date): PersonState {
  return { enrichState: 'pending', pendingReason: reason, skipReason: null, queueAt };
}

function settled(state: PersonState, enrichState: 'done' | 'to_review' | 'error'): PersonState {
  return { enrichState, pendingReason: null, skipReason: null, queueAt: state.queueAt };
}

function skipped(state: PersonState, reason: SkipReason): PersonState {
  return { enrichState: 'skipped', pendingReason: null, skipReason: reason, queueAt: state.queueAt };
}

/**
 * Back to, or kept in, `pending` with `reason` (E8, E10, E14; #81). A
 * pending person keeps its reason and its `queue_at` when its reason has a
 * strictly better rank; otherwise it takes the new reason and its date, even
 * when the reason does not change.
 */
function requeue(state: PersonState, reason: PendingReason, queueAt: Date): PersonState {
  if (state.enrichState === 'pending' && state.pendingReason !== null) {
    if (pendingReasonRank[state.pendingReason] < pendingReasonRank[reason]) return state;
  }
  return pending(reason, queueAt);
}

/**
 * The table of transitions of the model §4.3: the arrival state of a person
 * for an event, or `invalid_transition` for an absent case. `state` is null
 * before E1 (the person's lifecycle has not started).
 */
export function nextEnrichState(state: PersonState | null, event: EnrichEvent): Transition {
  if (event.type === 'excluded') return { outcome: 'deleted', row: 'E20' };
  if (state === null) {
    return event.type === 'person_created' ? accepted('E1', pending('new', event.firstStarredAt)) : invalid;
  }
  const from = state.enrichState;
  switch (event.type) {
    case 'person_created':
      return invalid;
    case 'lock_taken':
      return from === 'pending' ? accepted('E2', state, false) : invalid;
    case 'lock_expired':
      return from === 'pending' ? accepted('E3', state, false) : invalid;
    case 'refused':
      return from === 'pending' ? accepted('E4', state, false) : invalid;
    case 'refused_3':
      return from === 'pending' ? accepted('E5', settled(state, 'error')) : invalid;
    case 'saved_ok':
    case 'saved_to_review': {
      if (from !== 'pending') return invalid;
      const changedDuringLock = event.profileUpdatedAt !== null && event.profileUpdatedAt > event.lockCreatedAt;
      if (changedDuringLock && event.profileUpdatedAt !== null) {
        return accepted('E8', requeue(state, 'profile_changed', event.profileUpdatedAt));
      }
      return event.type === 'saved_ok'
        ? accepted('E6', settled(state, 'done'))
        : accepted('E7', settled(state, 'to_review'));
    }
    case 'skipped':
      return from === 'pending' ? accepted('E9', skipped(state, event.reason)) : invalid;
    case 'profile_changed':
      return accepted('E10', requeue(state, 'profile_changed', event.profileUpdatedAt));
    case 'requalified': {
      const target = event.currentIsTarget && (from === 'done' || from === 'to_review' || from === 'error');
      return target ? accepted('E11', pending('requalify', event.firstStarredAt)) : accepted('E11', state, false);
    }
    case 'review_validated':
      if (from === 'pending') return accepted('E12', state);
      if (from === 'to_review' || from === 'skipped' || from === 'error') {
        return accepted('E12', settled(state, 'done'));
      }
      return invalid;
    case 'review_hidden':
      if (from !== 'to_review') return accepted('E13', state);
      return accepted('E13', event.hasCurrentEnrichment ? settled(state, 'done') : skipped(state, 'review_hidden'));
    case 'relaunched':
      return accepted('E14', requeue(state, 'relaunch', event.at));
    case 'override_set':
    case 'override_removed':
      return accepted('E15', state);
    case 'suspect_changed':
      return accepted('E16', state);
    case 'audience_changed':
      return accepted('E17', state);
    case 'gone':
      return accepted('E18', state);
    case 'calibration_drawn':
      return accepted('E19', state, false);
    case 'email_removed':
      return accepted('E21', state);
    case 'enrichment_trimmed':
      return event.processed ? accepted('E22', pending('new', event.firstStarredAt)) : accepted('E22', state, false);
  }
}

/**
 * Transition of `people.enrichment_counted` (model §4.3, fiche 25, #118, #120):
 * starts `false` at E1, becomes `true` on E5–E9 and E15 (`override_set`), stays
 * `true` on E10–E14, `override_removed` and E16–E21, and returns to `false`
 * only on E22 (`enrichment_trimmed` when `processed` is true).
 */
export function nextEnrichmentCounted(current: boolean, event: EnrichEvent): boolean {
  switch (event.type) {
    case 'person_created':
      return false;
    case 'refused_3':
    case 'saved_ok':
    case 'saved_to_review':
    case 'skipped':
    case 'override_set':
      return true;
    case 'enrichment_trimmed':
      return event.processed ? false : current;
    default:
      return current;
  }
}

/** What E11 reads of a person (model §4.2, §4.3): its current enrichment, if any. */
export interface RequalifyCurrent {
  configVersion: number;
  /** `enrichments.profile_versions` of the current enrichment: `{ profile_id: version }`. */
  profileVersions: Readonly<Record<string, number>>;
  /** The profiles the agent scored in its payload (`payload.profile_scores`). */
  scoredProfileIds: readonly string[];
}

/**
 * The target of E11 (model §4.2, §4.3, v16 #107): a person with a current
 * enrichment of a configuration version earlier than the published one,
 * or without an agent score for an active profile, or whose agent score is
 * outdated (`profile_versions` of the current enrichment below the
 * `current_version` of the profile). The version of a correction is never
 * read. Without a published version, nobody is a target; without a current
 * enrichment, neither.
 */
export function requalifyTarget(
  current: RequalifyCurrent | null,
  publishedConfigVersion: number | null,
  activeProfiles: readonly { id: number; currentVersion: number }[],
): boolean {
  if (current === null || publishedConfigVersion === null) return false;
  if (current.configVersion < publishedConfigVersion) return true;
  const scored = new Set(current.scoredProfileIds);
  return activeProfiles.some((profile) => {
    const key = String(profile.id);
    const version = Object.hasOwn(current.profileVersions, key) ? current.profileVersions[key] : undefined;
    return !scored.has(key) || version === undefined || version < profile.currentVersion;
  });
}

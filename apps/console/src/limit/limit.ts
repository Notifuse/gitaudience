import { type EntitlementStatusView, FREE_TIER_LIMIT, type MemberRole, type TrimRunView } from '@gitaudience/shared';

/**
 * Pure helpers for the free-tier limit (500), README badges, blocking modal
 * and E22 trim polling (fiche 25, T25.1, T25.2, T25.10–T25.12, T25.15).
 */

export const TRIM_POLL_MS = 1_500;
export const NEAR_LIMIT_THRESHOLD = 450;

export function limitGaugePercent(used: number, limit = FREE_TIER_LIMIT): number {
  if (limit <= 0) return 100;
  return Math.max(0, Math.min(100, Math.round((used / limit) * 100)));
}

export function trimExcessCount(used: number, limit = FREE_TIER_LIMIT): number {
  return Math.max(0, used - limit);
}

/** Whether the project can show and invoke Choice 2 (E22 trim excess, owner-only and never in `unknown`). */
export function canTriggerTrim(limit: Pick<EntitlementStatusView, 'state' | 'canTrim'>, role: MemberRole): boolean {
  return role === 'owner' && limit.state === 'free' && limit.canTrim;
}

/** Whether the "Check now" button calling `POST …/entitlement/check` is allowed (never in `DEMO_MODE`, T25.15). */
export function canCheckEntitlement(limit: Pick<EntitlementStatusView, 'reason'>, isDemo: boolean): boolean {
  return !isDemo && limit.reason !== 'demo';
}

/** Whether the E22 trim confirmation matches the active project slug exactly. */
export function trimConfirmationValid(confirmation: string, slug: string): boolean {
  return confirmation.trim() === slug;
}

/** Polling cadence for `GET /api/projects/:slug/enrichment/trim/:runId`. */
export function trimPollInterval(run: TrimRunView | undefined, error: unknown): number | false {
  if (error !== null && error !== undefined) return false;
  if (run === undefined) return TRIM_POLL_MS;
  return run.status === 'running' ? TRIM_POLL_MS : false;
}

/** Terminal outcome of a running trim pass. */
export function trimOutcome(run: TrimRunView | undefined, error: unknown): 'complete' | 'failed' | null {
  if (error !== null && error !== undefined) return 'failed';
  if (run === undefined || run.status === 'running') return null;
  return run.status === 'complete' ? 'complete' : 'failed';
}

import type { AlertKind } from '@gitaudience/shared';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { Executor } from '../client.js';
import { alerts } from '../schema/index.js';

export type AlertRow = typeof alerts.$inferSelect;

/** Scope of an alert (model §2.2): attached either to one project or to one GitHub App (XOR). */
export type AlertScope =
  | { projectId: number; githubAppId?: undefined }
  | { githubAppId: number; projectId?: undefined };

/** The open alerts (not resolved) of the given kinds, optionally filtered by scope, oldest first. */
export async function readOpenAlerts(
  db: Executor,
  kinds: readonly AlertKind[],
  scope?: AlertScope,
): Promise<AlertRow[]> {
  if (kinds.length === 0) return [];
  const scopeFilter =
    scope === undefined
      ? undefined
      : scope.projectId !== undefined
        ? eq(alerts.projectId, scope.projectId)
        : eq(alerts.githubAppId, scope.githubAppId);
  return db
    .select()
    .from(alerts)
    .where(and(isNull(alerts.resolvedAt), inArray(alerts.kind, [...kinds]), scopeFilter))
    .orderBy(asc(alerts.firstAt), asc(alerts.id));
}

/** One alert by its id, resolved or not; null when it no longer exists (`mail.send`, #85). */
export async function readAlert(db: Executor, id: number): Promise<AlertRow | null> {
  const [row] = await db.select().from(alerts).where(eq(alerts.id, id));
  return row ?? null;
}

import type { AlertKind, JobSink } from '@gitaudience/shared';
import { and, eq, isNull, notInArray, sql } from 'drizzle-orm';
import type { Executor } from '../client.js';
import { alerts } from '../schema/index.js';
import type { AlertScope } from './read.js';

/**
 * The shared write `alerts` (model §2.6; owner: Sync; granted to Github):
 * an alert belongs to either one project or one GitHub App (XOR), is upserted
 * on `(coalesce(project_id, 0), coalesce(github_app_id, 0), kind, key)` while
 * open (`last_at` moved), and resolved when its condition disappears. Every
 * function takes the executor first and `now` as a parameter.
 */

export interface AlertInput {
  scope: AlertScope;
  kind: AlertKind;
  key: string;
  /** Parameters of the message, translated by the console; never a secret. */
  detail?: Record<string, string | number | boolean | null>;
}

function scopeCondition(scope: AlertScope) {
  return scope.projectId !== undefined
    ? eq(alerts.projectId, scope.projectId)
    : eq(alerts.githubAppId, scope.githubAppId);
}

/**
 * Raises an alert: a new open alert, or the open one of the same scope, kind
 * and key with `last_at = now` and the new detail. `created` is true only for
 * a new row (an alert resolved then raised again is a new row): the email to
 * the owners goes then only, by `mail.send {alert_id}` sent here, in the
 * caller's transaction (model §2.2, #85).
 */
export async function raiseAlert(
  tx: Executor,
  jobs: JobSink,
  alert: AlertInput,
  now: Date,
): Promise<{ created: boolean; id: number }> {
  const detail = alert.detail ?? {};
  const projectId = alert.scope.projectId ?? null;
  const githubAppId = alert.scope.githubAppId ?? null;
  const nowIso = now.toISOString();
  const { rows } = await tx.execute<{ id: number; created: boolean }>(sql`
    INSERT INTO ${alerts} (project_id, github_app_id, kind, key, detail, first_at, last_at)
    VALUES (${projectId}, ${githubAppId}, ${alert.kind}, ${alert.key}, ${JSON.stringify(detail)}::jsonb,
            ${nowIso}::timestamptz, ${nowIso}::timestamptz)
    ON CONFLICT (coalesce(project_id, 0), coalesce(github_app_id, 0), kind, key)
      WHERE resolved_at IS NULL
    DO UPDATE SET last_at = EXCLUDED.last_at, detail = EXCLUDED.detail
    RETURNING id, (xmax = 0) AS created
  `);
  const row = rows[0];
  if (row === undefined) throw new Error('alerts: upsert returned no row');
  if (row.created) await jobs.send('mail.send', { alert_id: row.id });
  return { created: row.created, id: row.id };
}

/** Resolves the open alert of this scope, kind and key; false when there was none. */
export async function resolveAlert(
  tx: Executor,
  scope: AlertScope,
  kind: AlertKind,
  key: string,
  now: Date,
): Promise<boolean> {
  const rows = await tx
    .update(alerts)
    .set({ resolvedAt: now })
    .where(and(scopeCondition(scope), eq(alerts.kind, kind), eq(alerts.key, key), isNull(alerts.resolvedAt)))
    .returning({ id: alerts.id });
  return rows.length > 0;
}

/** Resolves the open alerts of a scope and kind whose key is not in `keep` (their subject is gone); returns their keys. */
export async function resolveAlertsExcept(
  tx: Executor,
  scope: AlertScope,
  kind: AlertKind,
  keep: readonly string[],
  now: Date,
): Promise<string[]> {
  const rows = await tx
    .update(alerts)
    .set({ resolvedAt: now })
    .where(
      and(
        scopeCondition(scope),
        eq(alerts.kind, kind),
        isNull(alerts.resolvedAt),
        keep.length === 0 ? sql`true` : notInArray(alerts.key, [...keep]),
      ),
    )
    .returning({ key: alerts.key });
  return rows.map((row) => row.key).sort();
}

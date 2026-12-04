// T01.3 fixture: the sync inserts people with queue_at (allowed), never in DO UPDATE, never the state.
declare const tx: unknown;
declare const sql: unknown;
declare const people: unknown;
declare const at: Date;
declare const rows: unknown;
declare const changes: unknown;

export async function insertPeople(): Promise<void> {
  // Allowed: queue_at in the values of the INSERT INTO people.
  await tx.insert(people).values({ githubId: 1, login: 'a', firstStarredAt: at, queueAt: at });
  await tx.insert(people).values([{ githubId: 2, login: 'b', firstStarredAt: at, queueAt: at }]);
  await tx.execute(
    sql`INSERT INTO people (github_id, login, first_starred_at, queue_at) VALUES (1, 'a', ${at}, ${at})`,
  );
  // Allowed: rows built by a typed function of the sync (fiche 12).
  await tx.insert(people).values(rows);
  // Forbidden: queue_at in a DO UPDATE, the state in the insertion, a DO UPDATE that cannot be read.
  await tx.insert(people).values(rows).onConflictDoUpdate({ target: people.githubId, set: changes });
  await tx
    .insert(people)
    .values({ githubId: 3, login: 'c', firstStarredAt: at, queueAt: at })
    .onConflictDoUpdate({ target: people.githubId, set: { login: 'c', queueAt: at } });
  await tx.insert(people).values({ githubId: 4, login: 'd', firstStarredAt: at, queueAt: at, enrichState: 'pending' });
  await tx.execute(
    sql`INSERT INTO people (github_id, queue_at) VALUES (5, ${at}) ON CONFLICT (github_id) DO UPDATE SET login = excluded.login, queue_at = excluded.queue_at`,
  );
}

// T01.3 fixture: SQL writes of the person's state outside lifecycle (all forbidden), and (v16) the removal of an
// email (E21), the one write of person_emails allowed here: removed_by and removed_at only.
declare const sql: unknown;
declare const id: number;
declare const tx: unknown;
declare const people: unknown;
declare const personEmails: unknown;
declare const excludedPeople: unknown;

export async function removeEmail(): Promise<void> {
  await tx.update(personEmails).set({ removedBy: 1, removedAt: 2 });
  await tx.execute(sql`UPDATE person_emails SET removed_by = 1, removed_at = now() WHERE person_id = ${id}`);
  // Allowed in people/write.ts: E15 overrides and E20 excluded_people.counted insert.
  await tx.update(people).set({ overrides: {} });
  await tx.insert(excludedPeople).values({ projectId: 1, githubId: 1, counted: true });
  // Forbidden: another column of person_emails, or updating excluded_people.counted here.
  await tx.update(personEmails).set({ removedBy: 1, fromGithub: false });
  await tx.update(excludedPeople).set({ counted: false });
}

export const forbidden = [
  sql`UPDATE people SET login = 'x', pending_reason = 'relaunch' WHERE id = ${id}`,
  'INSERT INTO person_facts (person_id) VALUES (1)',
  `update "enrichments" set "review_state" = 'validated'`,
  'DELETE FROM person_events WHERE person_id = 1',
  'UPDATE person_emails SET from_github = false WHERE person_id = 1',
  'INSERT INTO person_fact_values (person_id) VALUES (1)',
];

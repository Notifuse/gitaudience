import type { Executor } from '@gitaudience/db';
import {
  type ListFactValueRow,
  type ListPersonRow,
  type ListScoreRow,
  readListPeople,
  readPeopleFactValues,
  readPeopleFollowedRepos,
  readPeopleLabels,
  readPeopleScores,
  readRemovedEmailsByPerson,
  readShownEmails,
} from '@gitaudience/db/people/read';

export interface HydratedPerson {
  row: ListPersonRow;
  emails: string[];
  removedEmails: Set<string>;
  labels: string[];
  /** Followed comparison repositories starred (`compare_repos.id`). */
  repos: number[];
  factValues: Map<string, ListFactValueRow[]>;
  scores: ListScoreRow[];
}

export async function hydratePeople(
  db: Executor,
  projectId: number,
  ids: readonly number[],
): Promise<HydratedPerson[]> {
  const rows = await readListPeople(db, ids);
  const kept = rows.map((row) => row.personId);
  const emails = await readShownEmails(db, kept);
  const removed = await readRemovedEmailsByPerson(db, kept);
  const labels = await readPeopleLabels(db, kept);
  const repos = await readPeopleFollowedRepos(db, projectId, kept);
  const facts = await readPeopleFactValues(db, kept);
  const scores = await readPeopleScores(db, kept);
  return rows.map((row) => ({
    row,
    emails: emails.get(row.personId) ?? [],
    removedEmails: removed.get(row.personId) ?? new Set<string>(),
    labels: labels.get(row.personId) ?? [],
    repos: repos.get(row.personId) ?? [],
    factValues: facts.get(row.personId) ?? new Map<string, ListFactValueRow[]>(),
    scores: scores.get(row.personId) ?? [],
  }));
}

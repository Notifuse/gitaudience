// T01.10 fixture: enrichment/write.ts owns lock_dossiers, locks snapshot, enrichment columns on projects.
declare const tx: unknown;
declare const projects: unknown;
declare const lockDossiers: unknown;
declare const targetProfiles: unknown;

export async function sample(): Promise<void> {
  await tx.insert(lockDossiers).values({ personId: 1 });
  await tx.update(projects).set({ subagentMode: 'tools', enrichmentOpenedAt: 1 });
  // Forbidden in enrichment/write.ts:
  await tx.update(projects).set({ mcpServerName: 'bad' });
  await tx.insert(targetProfiles).values({ projectId: 1 });
}

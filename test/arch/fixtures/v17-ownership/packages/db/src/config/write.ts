// T01.10 fixture: config/write.ts owns target_profiles, config/profiles columns and publication highlighted_reports.
declare const tx: unknown;
declare const projects: unknown;
declare const locks: unknown;
declare const targetProfiles: unknown;

export async function sample(): Promise<void> {
  await tx.insert(targetProfiles).values({ projectId: 1, currentVersion: 1, currentName: 'Buyers' });
  await tx.update(projects).set({ profilesRevision: 1, highlightedReports: [] });
  // Forbidden in config/write.ts:
  await tx.update(projects).set({ mcpServerName: 'bad' });
  await tx.update(locks).set({ toolsSeen: 7 });
}

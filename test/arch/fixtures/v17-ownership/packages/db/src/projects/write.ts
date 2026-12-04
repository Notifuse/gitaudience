// T01.10 fixture: projects/write.ts owns project metadata, mcp_server_name, onboarding_step, ai_goals.
declare const tx: unknown;
declare const projects: unknown;
declare const instanceSettings: unknown;

export async function sample(): Promise<void> {
  await tx.update(projects).set({ mcpServerName: 'ga-p1', subagentMode: null, highlightedReports: [] });
  // Forbidden in projects/write.ts:
  await tx.update(projects).set({ profilesRevision: 1 });
  await tx.update(projects).set({ enrichmentOpenedAt: 1 });
  await tx.update(instanceSettings).set({ githubPointsPerHour: 500 });
}

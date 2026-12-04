// T01.10 fixture: instance/write.ts owns instance_settings only, never projects.
declare const tx: unknown;
declare const instanceSettings: unknown;
declare const projects: unknown;

export async function sample(): Promise<void> {
  await tx.update(instanceSettings).set({ githubPointsPerHour: 1000 });
  // Forbidden in instance/write.ts:
  await tx.update(projects).set({ onboardingStep: 3 });
}

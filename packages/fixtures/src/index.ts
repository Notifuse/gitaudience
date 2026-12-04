export { checkInvariants, findInvariantViolations, type InvariantContext, InvariantsError } from './invariants.js';
export { createDraws, type DrawSource, type Stream } from './prng.js';
export * from './scenarios/index.js';
export {
  type DemoResetOptions,
  demoGuardDecision,
  fakeGithubScenario,
  fixtureMarker,
  type GuardDecision,
  guardDecision,
  runDemoReset,
  runSeed,
  type SeedOptions,
  type SeedRefusal,
  SeedRefusedError,
  type SeedResult,
} from './seed.js';
export { type FixtureStarProjection, type ProjectedRepoStars, projectFixtureStars } from './star-projection.js';
export { GENERATOR_VERSION } from './version.js';
export * from './views/github.js';
export {
  type AnswerSnapshot,
  renderDossier,
  renderPayload,
  type SaveMotive,
  type WorldAnswer,
  type WorldTruth,
} from './world/agent.js';
export { buildWorld, NowBeforeRecordError, type WorldOptions, worldPeople, worldProjectPeople } from './world/build.js';
export { canonicalJson, worldFingerprint } from './world/canonical.js';
export { worldConfig, worldP1V2Description, worldProfiles } from './world/config.js';
export { SERVED_SPECIALS } from './world/person.js';
export { answerSnapshot, type ProfileRef, type WorldSnapshot, worldSnapshotAt } from './world/snapshots.js';
export { type PeopleTeamAction, peopleTeamPlan } from './world/team.js';
export type * from './world/types.js';
export { fixtureCapability, fixtureLockIds, LOCK_SERIES } from './writer/enrichment.js';
export { type RecordedJob, RecordingJobSink } from './writer/jobs.js';
export { runStarredPass } from './writer/starred.js';
export { replayOwnRepoPasses } from './writer/sync.js';
export {
  lastStep,
  type RunTx,
  type TimelineStep,
  type WriterContext,
  type WriterStep,
  writerSteps,
} from './writer/writer.js';

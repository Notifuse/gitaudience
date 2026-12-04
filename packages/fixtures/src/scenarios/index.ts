import type { FixtureScenario } from '@gitaudience/shared';
import { demoScenario } from './demo.js';
import { devScenario } from './dev.js';
import { perfScenario } from './perf.js';
import type { ScenarioParams } from './types.js';

export * from './demo.js';
export * from './dev.js';
export * from './perf.js';
export * from './types.js';

/** The parameters of a scenario; `people` overrides its size (the demo sample, 300 for dev, 100,000 for perf). */
export function scenarioParams(scenario: FixtureScenario, people?: number): ScenarioParams {
  switch (scenario) {
    case 'dev':
      return devScenario(people);
    case 'demo':
      return demoScenario(people);
    case 'perf':
      return perfScenario(people);
  }
}

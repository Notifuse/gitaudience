import { archRules, cruiseOptions } from './scripts/arch-rules.mjs';

/** @type {import('dependency-cruiser').IConfiguration} */
export default {
  forbidden: archRules(),
  options: {
    ...cruiseOptions,
    tsConfig: { fileName: 'test/tsconfig.json' },
  },
};

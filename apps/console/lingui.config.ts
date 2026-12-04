import { defineConfig } from '@lingui/conf';
import { formatter } from '@lingui/format-po';

// Interface in 6 locales from v1 (#71, #152); English is the default.
export default defineConfig({
  sourceLocale: 'en',
  locales: ['en', 'fr', 'de', 'es', 'pt-BR', 'zh-CN'],
  fallbackLocales: { default: 'en' },
  catalogs: [{ path: '<rootDir>/src/locales/{locale}/messages', include: ['src'] }],
  format: formatter({ lineNumbers: false }),
});

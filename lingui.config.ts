import type { LinguiConfig } from '@lingui/conf';
import { formatter } from '@lingui/format-po';

const config: LinguiConfig = {
  sourceLocale: 'en',
  locales: ['en', 'ko', 'de', 'fr', 'it', 'nl', 'zh', 'ja'],
  catalogs: [
    {
      path: '<rootDir>/libs/shell-ui/src/locales/{locale}/messages',
      include: ['<rootDir>/libs/shell-ui/src', '<rootDir>/apps/desktop/src', '<rootDir>/apps/web/src'],
    },
  ],
  // File names only: with line numbers, every line moved above a string changes
  // all catalogs, and any two branches conflict in them.
  format: formatter({ lineNumbers: false }),
};

export default config;

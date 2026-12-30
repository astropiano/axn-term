import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8');

// An external stylesheet holds back the first paint until its server answers.
it.each(['apps/web/src/styles.css', 'apps/desktop/src/styles.css', 'libs/shell-ui/src/styles.css', 'libs/ui/src/styles/theme.css'])(
  '%s imports nothing from the network',
  (path) => {
    expect(read(path)).not.toMatch(/@import\s+(?:url\(\s*)?['"]?(?:https?:)?\/\//);
  },
);

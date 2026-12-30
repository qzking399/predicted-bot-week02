// Sandbox entrypoint for the make.fun predicted-crypto-week-02 entry.
//
// The make.fun sandbox runs offline with no secrets. Its only job is to hand
// the bind receipt (PREDICTED.json, sitting next to this file in the repo
// root) to the grader by copying it into the output directory. The live
// trading bot lives in node/bot.mjs and runs on the entrant's own machine.
//
// Written in plain JavaScript syntax (no type annotations) so it runs as-is
// under Node >= 22 type stripping / direct execution.

import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const source = join(here, 'PREDICTED.json');
const destination = join(outputDir, 'PREDICTED.json');

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(source, destination);
  console.log(`Copied PREDICTED.json to ${destination}`);
} catch (err) {
  console.error(`Failed to copy ${source} to ${destination}: ${err.message}`);
  process.exit(1);
}

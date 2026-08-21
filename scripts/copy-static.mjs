/**
 * Copies the dashboard's static assets into `dist` after a build.
 *
 * `tsc` emits JavaScript and nothing else, so the HTML the server reads at
 * runtime has to be carried across by hand. It is wired into the `build`
 * script rather than left as a documented manual step, because a step you have
 * to remember is a step that fails in production and not in development.
 */

import { cp, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const from = fileURLToPath(new URL("../src/outreach/server/static", import.meta.url));
const to = fileURLToPath(new URL("../dist/outreach/server/static", import.meta.url));

await mkdir(to, { recursive: true });
await cp(from, to, { recursive: true });

console.log(`Copied dashboard assets to ${to}`);

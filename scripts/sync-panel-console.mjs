import assert from "node:assert/strict";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { repositoryRoot } from "./panel-projects.mjs";

const source = join(repositoryRoot, "shared/panel-console.mjs");
const expected = await readFile(source);
for (const app of [
  "apps/design-studio/app",
  "apps/job-hunt-hq/app",
  "apps/quant-lab/app",
  "apps/video-download/app",
  "apps/video-studio/public",
  "templates/starter/app",
]) {
  const directory = join(repositoryRoot, app, "tools");
  const target = join(directory, "panel-console.mjs");
  if (process.argv.includes("--check")) {
    assert.deepEqual(
      await readFile(target),
      expected,
      `${app}: run node scripts/sync-panel-console.mjs`,
    );
  } else {
    await mkdir(directory, { recursive: true });
    await copyFile(source, target);
  }
}

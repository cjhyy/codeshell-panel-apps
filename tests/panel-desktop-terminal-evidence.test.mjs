import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyPanelTerminalExits } from "../scripts/panel-desktop-terminal-evidence.mjs";

test("PTY evidence requires the reviewed console, owned Host, correct project, and clean shutdown", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "terminal-evidence-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const digest = "a".repeat(64);
  const id = "example";
  const bytes = "console.log('fixture')";
  const folder = join(root, ".versions", id, digest, "app/tools");
  const entry = join(folder, "console.mjs");
  for (const path of [folder, join(root, "app/tools")]) {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "console.mjs"), bytes);
  }
  const all = [1, 4, 7].flatMap((at) => {
    const { pid, status } = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(status, 0);
    const common = { pid, ppid: process.pid, entry };
    return [
      {
        ...common,
        event: "terminal-start",
        at,
        cwd: root,
        args: ["--project", root],
        entrySha256: createHash("sha256").update(bytes).digest("hex"),
        nodeOptionsPresent: false,
      },
      { ...common, event: "terminal-exit", at: at + 1, code: 0 },
    ];
  });
  const receipts = all.slice(0, 4);
  const verify = (overrides) =>
    verifyPanelTerminalExits({
      projectsRoot: root,
      project: root,
      receipts,
      ownerPids: [process.pid],
      sources: [{ id, digest, path: root }],
      terminals: { launched: [id], reopened: id },
      ...overrides,
    });
  assert.equal((await verify()).length, 2);
  const automatic = { launched: [id], reopened: id, automatic: [id] };
  assert.equal((await verify({ receipts: all, terminals: automatic })).length, 3);
  await assert.rejects(verify({ terminals: automatic }));
  await assert.rejects(
    verify({ receipts: all, terminals: { ...automatic, automatic: ["unapproved"] } }),
  );
  await assert.rejects(
    verify({
      receipts: all.map((row, index) => (index === 4 ? { ...row, at: 4 } : row)),
      terminals: automatic,
    }),
  );
  await assert.rejects(
    verify({
      receipts: all.map((row, index) => (index === 5 ? { ...row, code: 1 } : row)),
      terminals: automatic,
    }),
  );
  await assert.rejects(verify({ terminals: undefined }));
  await assert.rejects(verify({ ownerPids: [] }));
  await assert.rejects(verify({ receipts: receipts.slice(0, -1) }));
  const changed = (index, props) =>
    verify({
      receipts: receipts.map((row, i) => (i === index ? { ...row, ...props } : row)),
    });
  await assert.rejects(changed(0, { entry: join(root, "app/tools/console.mjs") }));
  await assert.rejects(changed(0, { entrySha256: digest }));
  await assert.rejects(changed(0, { args: ["--project", folder] }));
  await assert.rejects(changed(0, { nodeOptionsPresent: true }));
  await assert.rejects(changed(1, { code: 1 }));
  await assert.rejects(changed(2, { at: 1 }));
  await writeFile(entry, "changed");
  await assert.rejects(verify());
});

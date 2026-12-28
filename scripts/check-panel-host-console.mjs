import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { discoverProjects } from "./panel-projects.mjs";

const checkTerminal = process.argv[3] === "--tty";
if (process.argv.length !== (checkTerminal ? 4 : 3))
  throw Error("Usage: node scripts/check-panel-host-console.mjs <built-codeshell-root> [--tty]");
const host = resolve(process.argv[2]);
const entry = join(host, "dist/cli.js");
assert.equal(
  JSON.parse(await readFile(join(host, "package.json"), "utf8")).name,
  "@cjhyy/code-shell",
);
await readFile(entry);

// Isolate the actual installer before importing any Host code. The parent never writes
// through a user-supplied HOME, and the child cannot opt itself into an existing one.
if (!process.env.PANEL_CONSOLE_FIXTURE) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "panel-host-console-")));
  try {
    const state = join(home, ".code-shell");
    const env = {
      HOME: home,
      USERPROFILE: home,
      CODE_SHELL_HOME: state,
      CODE_SHELL_TEST_HOME: state,
      TMPDIR: home,
      TEMP: home,
      TMP: home,
      PATH: process.env.PATH,
      PANEL_CONSOLE_FIXTURE: "1",
      CODE_SHELL_DISABLE_UPDATE_CHECK: "1",
    };
    if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
    const args = [fileURLToPath(import.meta.url), host];
    if (checkTerminal) args.push("--tty");
    const child = spawnSync(process.execPath, args, {
      cwd: home,
      env,
      stdio: "inherit",
      timeout: checkTerminal ? 300000 : 180000,
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, "isolated Panel CLI check failed");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
} else {
  const home = process.cwd();
  assert.equal(home, process.env.HOME);
  assert.equal(process.env.CODE_SHELL_HOME, join(home, ".code-shell"));
  assert.deepEqual(await readdir(home), []);
  const { previewLocalPanelApp, installReviewedLocalPanelApp } = await import(
    pathToFileURL(join(host, "packages/core/dist/index.js")).href
  );
  const project = join(home, "操作员's empty project");
  const ids = [];
  async function install(output, manifest) {
    const source = { kind: "dir", path: output };
    const { reviewToken } = await previewLocalPanelApp(source);
    const installed = await installReviewedLocalPanelApp(
      source,
      reviewToken,
      new Date().toISOString(),
    );
    assert.equal(installed.id, manifest.id);
  }
  const packages = await discoverProjects();
  for (const { output, manifest } of packages) {
    await install(output, manifest);
    ids.push(manifest.id);
  }
  await mkdir(join(project, ".code-shell"), { recursive: true });
  const settings = join(project, ".code-shell/settings.json");
  await writeFile(settings, JSON.stringify({ panelAppBindings: ids }));
  function run(args, input, expected = 0) {
    const child = spawnSync(process.execPath, [entry, "panel", ...args, "--project", project], {
      input,
      encoding: "utf8",
      timeout: 30000,
      maxBuffer: 2 * 1024 * 1024,
    });
    if (child.error) throw child.error;
    assert.equal(child.status, expected, child.stderr);
    return expected ? child.stderr : child.stdout;
  }
  function cli(args, input) {
    return run(args, input)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  }
  const [catalog] = cli(["list", "--json"]);
  assert.deepEqual(catalog.panels.map((item) => item.id).sort(), ids.sort());
  const status = () => cli(["startup", "--json"])[0];
  assert.deepEqual(status(), { project, state: "off" });
  for (const { id, version, console: available } of catalog.panels) {
    assert.equal(available, true, id);
    run(["startup", id]);
    assert.deepEqual(status(), { project, state: "ready", appId: id, version });
    const receipts = cli(["console", id], ":status\nops\n:quit\n");
    assert.equal(receipts.length, 2);
    assert.deepEqual(receipts[0], { ok: true, result: { panel: id, project } });
    assert.equal(receipts[1].ok, true);
    console.log("PASS", id, version, "reviewed install, startup, foreground console, ops and exit");
  }
  if (checkTerminal) {
    const { verifyPanelPicker } = await import("./panel-host-console-tty.mjs");
    run(["startup", "--off"]);
    await verifyPanelPicker({ host, entry, project, ids, status });
  }
  assert.deepEqual(await readdir(project), [".code-shell"]);
  await writeFile(settings, JSON.stringify({ panelAppBindings: [] }));
  assert.deepEqual(cli(["list", "--json"])[0].panels, []);
  assert.equal(status().state, "unavailable");
  run(["startup", "--off"]);
  assert.deepEqual(status(), { project, state: "off" });
  console.log("PASS removed bindings cannot autostart and existing choices can be cleared");

  // Match the Starter walkthrough. Even identical titles and versions must
  // resolve to the selected manifest ID after installing a renamed copy.
  const starter = packages.find(({ manifest }) => manifest.id === "starter-panel");
  const copies = ["a", "a".repeat(64)];
  const oneShot = "one-shot-only";
  for (const id of [...copies, oneShot]) {
    const directory = join(home, "copy-" + id);
    await cp(starter.output, directory, {
      recursive: true,
      filter: (path) => id !== oneShot || path !== join(starter.output, "app/tools/console.mjs"),
    });
    const manifest = { ...starter.manifest, id };
    await writeFile(join(directory, ".codeshell-panel/panel.json"), JSON.stringify(manifest));
    const skill = join(directory, "agent/skills/project-runtime/SKILL.md");
    await writeFile(skill, (await readFile(skill, "utf8")).replaceAll("starter-panel", id));
    await install(directory, manifest);
  }
  await writeFile(settings, JSON.stringify({ panelAppBindings: copies }));
  const { version } = starter.manifest;
  for (const appId of copies) {
    run(["startup", appId]);
    const saved = { project, state: "ready", appId, version };
    assert.deepEqual(status(), saved);
    for (const id of copies) {
      const receipts = cli(["console", id], ":status\ncontext\n:quit\n");
      assert.deepEqual(receipts, [
        { ok: true, result: { panel: id, project } },
        { ok: true, result: { root: project, runtime: "node", persistence: "none" } },
      ]);
    }
    assert.deepEqual(status(), saved, "one-time console changed the selected copy");
  }
  run(["startup", "--off"]);
  // A package can still bundle its one-shot tool without exposing any
  // interactive launch or automatic terminal setting to the project.
  await writeFile(settings, JSON.stringify({ panelAppBindings: [oneShot] }));
  assert.deepEqual(cli(["list", "--json"])[0].panels, [
    { id: oneShot, version, console: false },
  ]);
  assert.deepEqual(cli(["startup", "--desktop", "--json"])[0], { project, panels: [] });
  for (const action of ["console", "startup"])
    assert.match(run([action, oneShot], ":quit\n", 1), /does not provide an interactive CLI/);
  assert.deepEqual(status(), { project, state: "off" });
  console.log("PASS a one-shot tool alone offers no interactive CLI or desktop startup switch");
  if (checkTerminal) {
    const { verifyPanelPicker } = await import("./panel-host-console-tty.mjs");
    await verifyPanelPicker({ host, entry, project, status, guiOnly: true });
  }
  await writeFile(settings, JSON.stringify({ panelAppBindings: [] }));
  assert.deepEqual(await readdir(project), [".code-shell"]);
  console.log("PASS matching Starter titles and versions with 1- and 64-character IDs");
}

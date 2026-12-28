import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import {
  cp,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import test from "node:test";
import yazl from "yazl";
import { listFiles } from "../scripts/panel-projects.mjs";
import { incrementCount } from "../templates/starter/app/counter.mjs";
import { main } from "../templates/starter/app/tools/starter.mjs";

const execute = promisify(execFile);
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "starter-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, "monorepo #1", "apps", "计数器 %20");
  await cp(new URL("../templates/starter", import.meta.url), packageRoot, { recursive: true });
  const project = join(root, "项目 with spaces");
  await mkdir(project);
  return {
    root,
    project,
    packageRoot,
    async run(args, entry = join(packageRoot, "app/tools/starter.mjs")) {
      try {
        const { stdout, stderr } = await execute(process.execPath, ["--", entry, ...args], {
          cwd: project,
          env: { HOME: root, PATH: "" },
          timeout: 5000,
        });
        assert.equal(stderr, "");
        assert.equal(stdout.trim().split("\n").length, 1);
        return { status: 0, ...JSON.parse(stdout) };
      } catch (error) {
        if (!error.stdout) throw error;
        assert.equal(error.stderr, "");
        assert.equal(error.stdout.trim().split("\n").length, 1);
        return { status: error.code, ...JSON.parse(error.stdout) };
      }
    },
  };
}

test("copied Starter package discovers operations and reads local context without Host or dev dependencies", async (t) => {
  const { run, project, packageRoot } = await fixture(t);
  const ops = await run(["ops"]);
  assert.equal(ops.ok, true);
  assert.deepEqual(
    ops.result.operations.map((op) => op.name),
    ["context", "counter"],
  );
  const [workspace, counter] = ops.result.operations;
  assert.ok(workspace.readOnly === true && counter.readOnly === true);
  assert.match(workspace.description, /当前工作区/);
  assert.match(counter.description, /只读计算.*本页计数/);
  const context = await run(["context", "--project", "."]);
  assert.equal(context.ok, true);
  assert.equal(context.result.root, await realpath(project));
  assert.equal(context.result.persistence, "none");
  assert.deepEqual(await readdir(project), []);
  const manifest = JSON.parse(
    await readFile(join(packageRoot, ".codeshell-panel/panel.json"), "utf8"),
  );
  assert.equal(manifest.schemaVersion, 2);
  assert.deepEqual(manifest.agent.skills, ["agent/skills/project-runtime/SKILL.md"]);
});

test("context keeps an inaccessible project private and returns its exact path after retry", async (t) => {
  const { project, run } = await fixture(t);
  const name = "PRIVATE_TARGET" + (process.platform === "win32" ? " " : "\n") + "项目";
  const target = join(project, name);
  for (const path of [name, target]) {
    const { status, error } = await run(["context", "--project", path]);
    assert.equal(status, 1);
    assert.equal(error.code, "ENOENT");
    assert.doesNotMatch(error.message, /PRIVATE_TARGET/);
    assert.ok(!error.message.includes(project));
    assert.match(error.message, /project/);
  }
  await mkdir(target);
  const { status, result } = await run(["context", "--project", name]);
  assert.equal(status, 0);
  assert.equal(result.root, await realpath(target));
});

test("counter help supplies a runnable file example matching the copied README", async (t) => {
  const { run, packageRoot, project } = await fixture(t);
  const { result } = await run(["ops"]);
  const { description } = result.operations.find((op) => op.name === "counter");
  const file = "counter data.json";
  const command = `counter --input-file "${file}"`;
  assert.ok(description.includes(command));
  const input = JSON.stringify(result.inputExamples.counter);
  const readme = await readFile(join(packageRoot, "README.md"), "utf8");
  assert.ok(readme.includes(command) && readme.includes(input));
  await writeFile(join(project, file), input);
  const { status, ...receipt } = await run(["counter", "--input-file", file]);
  assert.equal(status, 0);
  assert.deepEqual(receipt, { ok: true, result: { value: 9 } });
  assert.ok(readme.includes(JSON.stringify(receipt)));
  assert.equal(await readFile(join(project, file), "utf8"), input);
  assert.deepEqual(await readdir(project), [file]);
});

test("a missing relative counter file points to the active project's context", async (t) => {
  const { root, project, run } = await fixture(t);
  const file = "counter data.json";
  const calculate = (cwd) => main(["counter", "--input-file", file], { cwd });
  const { operations } = (await main(["ops"])).result;
  const counter = operations.find((op) => op.name === "counter");
  assert.match(counter.description, /relative.*working directory.*context without arguments/i);
  await writeFile(join(root, file), '{"value":9001}');
  assert.equal((await calculate(root)).result.value, 9002);
  await assert.rejects(calculate(project), { code: "ENOENT", message: /\bcontext\b/ });
  const { result } = await main(["context"], { cwd: project });
  assert.equal(result.root, await realpath(project));
  await writeFile(join(result.root, file), '{"value":8}');
  // Looking up another project does not redirect subsequent one-shot commands.
  assert.equal((await run(["context", "--project", root])).result.root, await realpath(root));
  assert.equal((await run(["counter", "--input-file", file])).result.value, 9);
  assert.equal((await run(["counter", "--input-file", join(root, file)])).result.value, 9002);
  assert.equal((await calculate(project)).result.value, 9);
});

test("a renamed CLI prints its own entry name in usage", async (t) => {
  const { run, packageRoot } = await fixture(t);
  const cli = join(packageRoot, "app/tools/demo-counter.mjs");
  await rename(join(packageRoot, "app/tools/starter.mjs"), cli);
  const usage = await run([], cli);
  assert.equal(usage.status, 2);
  assert.match(usage.error.message, /^Usage: demo-counter\.mjs ops /u);
  const help = await run(["--help"], cli);
  assert.equal(help.status, 0);
  assert.match(help.result.usage, /^demo-counter\.mjs ops .*--project/u);
  assert.deepEqual(help.result.operations, (await run(["ops"], cli)).result.operations);
  assert.equal((await run(["--help", "extra"], cli)).status, 2);
});

test("the console's imported command handler never suggests changing a fixed project", async () => {
  for (const command of ["help", "--help", "-h"]) {
    const { result } = await main([command]);
    assert.match(result.usage, /:help.*counter --input-file/u);
    assert.doesNotMatch(result.usage, /--project|starter\.mjs/u);
  }
  await assert.rejects(main(["unknown"]), (error) => {
    assert.equal(error.code, "INVALID_ARGUMENT");
    assert.match(error.message, /:help/u);
    assert.doesNotMatch(error.message, /--project|starter\.mjs/u);
    return true;
  });
});

test("renamed ZIPs run the selected package's own counter after an upgrade", async (t) => {
  const { root, run, project, packageRoot } = await fixture(t);
  const id = "demo-counter";
  const title = { default: "Demo Counter" };
  const paths = [];
  for (const version of ["1.0.0", "1.1.0"]) {
    const path = join(root, `打包 #${version}.zip`);
    const zip = new yazl.ZipFile();
    for (const file of await listFiles(packageRoot)) {
      let bytes = await readFile(join(packageRoot, file));
      if (file === ".codeshell-panel/panel.json")
        bytes = Buffer.from(JSON.stringify({ ...JSON.parse(bytes), id, title, version }));
      if (file === "agent/skills/project-runtime/SKILL.md")
        bytes = Buffer.from(bytes.toString().replaceAll("starter-panel", id));
      // A distinct result exposes accidental fallback to the newest package.
      if (file === "app/counter.mjs" && version === "1.1.0")
        bytes = Buffer.from("export function incrementCount(a, b) { return a + b + 100; }");
      zip.addBuffer(bytes, file);
    }
    const done = pipeline(zip.outputStream, createWriteStream(path));
    zip.end();
    await done;
    paths.push(path);
  }
  await rm(packageRoot, { recursive: true });

  // Only the installer needs Core. Its catalog, package snapshots and temp files
  // live in the child process's private home, separate from the CLI's project.
  const home = join(root, "private home #2");
  await mkdir(home);
  const install = `
    const core = await import(process.argv[1]);
    const apps = [];
    for (const path of process.argv.slice(2)) {
      const source = { kind: "zip", path };
      const { reviewToken } = await core.previewLocalPanelApp(source);
      apps.push(await core.installReviewedLocalPanelApp(
        source, reviewToken, new Date().toISOString(), { overwrite: true }
      ));
    }
    const snapshots = [];
    for (const app of apps) {
      const { id, title, installPath } = await core.resolvePanelAppPackage(app.id, app.packageDigest);
      snapshots.push({ id, title, installPath });
    }
    console.log(JSON.stringify(snapshots));
  `;
  const { stdout } = await execute(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      install,
      import.meta.resolve("@cjhyy/code-shell-core"),
      ...paths,
    ],
    {
      cwd: root,
      env: { HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home, PATH: "" },
      timeout: 15000,
    },
  );
  for (const path of paths) await rm(path);
  const [first, second] = JSON.parse(stdout);
  await writeFile(join(project, "counter data.json"), '{"value":5,"amount":4}');
  for (const [selected, expected] of [
    [first, 9],
    [second, 109],
  ]) {
    assert.equal(selected.id, id);
    assert.deepEqual(selected.title, title);
    const cli = join(selected.installPath, "app/tools/starter.mjs");
    assert.equal(
      (await run(["context", "--project", "."], cli)).result.root,
      await realpath(project),
    );
    assert.equal(
      (await run(["counter", "--input-file", "counter data.json"], cli)).result.value,
      expected,
    );
  }
});

test("counter CLI reuses panel behavior, handles spaces and symbolic executable aliases", async (t) => {
  const { run, project, root, packageRoot } = await fixture(t);
  await writeFile(join(project, "input file.json"), JSON.stringify({ value: 8, amount: 3 }));
  const alias = join(root, "starter alias.mjs");
  await symlink(join(packageRoot, "app/tools/starter.mjs"), alias);
  const response = await run(["counter", "--input-file", "input file.json"], alias);
  assert.equal(response.ok, true);
  assert.equal(response.result.value, incrementCount(8, 3));
});

test("counter errors identify the problem and a retry reads fresh input without writing", async (t) => {
  const { project } = await fixture(t);
  const file = "counter data.json";
  const path = join(project, file);
  const calculate = () => main(["counter", "--input-file", file], { cwd: project });
  const limit = Number.MAX_SAFE_INTEGER;
  for (const [input, message] of [
    [{}, /value is required/],
    [{ value: -1 }, /value must be/],
    [{ value: 1, amount: -1 }, /amount must be/],
    [{ value: limit }, /value \+ amount.*9007199254740991/],
  ]) {
    await writeFile(path, JSON.stringify(input));
    await assert.rejects(calculate, { code: "INVALID_ARGUMENT", message });
    assert.equal(await readFile(path, "utf8"), JSON.stringify(input));
  }
  const { operations } = (await main(["ops"])).result;
  const { properties } = operations.find((op) => op.name === "counter").inputSchema;
  assert.equal(properties.value.maximum, limit);
  assert.equal(properties.amount.maximum, limit);
  await writeFile(path, JSON.stringify({ value: limit, amount: 0 }));
  assert.equal((await calculate()).result.value, limit);
  await writeFile(path, '{"value":1}');
  assert.equal((await calculate()).result.value, 2);
  assert.equal((await calculate()).result.value, 2);
  assert.equal(await readFile(path, "utf8"), '{"value":1}');
});

test("file errors distinguish empty input, encoding and JSON syntax without echoing data", async (t) => {
  const { project, run } = await fixture(t);
  const file = "counter data.json";
  const path = join(project, file);
  const args = ["counter", "--input-file", file];
  for (const [data, message] of [
    [" \n\t", /empty/],
    [Buffer.from([0xfe, 0xff]), /UTF-8/],
    ['{\n  "value": 5,\n}', /invalid JSON/],
    ["PRIVATE_SENTINEL", /invalid JSON/],
  ]) {
    await writeFile(path, data);
    const { status, ok, error } = await run(args);
    assert.equal(status, 2);
    assert.equal(ok, false);
    assert.equal(error.code, "INVALID_ARGUMENT");
    assert.match(error.message, message);
    assert.doesNotMatch(error.message, /PRIVATE_SENTINEL/);
  }
  await writeFile(path, '\uFEFF{"value":5}');
  assert.equal((await run(args)).result.value, 6);
});

test("diagnostics keep error codes without echoing private arguments or paths", async (t) => {
  const { project, run } = await fixture(t);
  const marker = "PRIVATE_MARKER";
  for (const [args, code] of [
    [["counter", `--key=${marker}`], "INVALID_ARGUMENT"],
    [["counter", "--input-file", "file.json", marker], "INVALID_ARGUMENT"],
    [["counter", "--input-file", join(project, marker)], "ENOENT"],
    [["counter", "--input-file", "missing.json"], "ENOENT"],
  ]) {
    const { status, error } = await run(args);
    assert.equal(status, code === "INVALID_ARGUMENT" ? 2 : 1);
    assert.equal(error.code, code);
    assert.match(error.message, /counter|--input-file/);
    assert.ok(!error.message.includes(marker));
    assert.ok(!error.message.includes(project));
    await assert.rejects(main(args, { cwd: project }), { code, message: error.message });
  }
});

test("invalid commands, duplicate options, malformed or oversized input fail as structured JSON", async (t) => {
  const { run, project } = await fixture(t);
  for (const args of [
    ["missing"],
    ["ops", "--project", "."],
    ["counter"],
    ["context", "--project", ".", "--project", "."],
  ]) {
    const response = await run(args);
    assert.equal(response.ok, false);
    assert.equal(response.status, 2);
    assert.equal(response.error.code, "INVALID_ARGUMENT");
  }
  for (const content of [
    "{",
    " ".repeat(16 * 1024 + 1),
    JSON.stringify({ value: Number.MAX_SAFE_INTEGER, amount: 1 }),
    JSON.stringify({ value: 1, extra: true }),
    JSON.stringify({ value: -1 }),
    JSON.stringify({ amount: 1 }),
  ]) {
    await writeFile(join(project, "bad.json"), content);
    const response = await run(["counter", "--input-file", "bad.json"]);
    assert.equal(response.ok, false);
    assert.equal(response.status, 2);
    assert.equal(response.error.code, "INVALID_ARGUMENT");
  }
});

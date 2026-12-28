import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "video-studio-cli-")),
    project = join(root, "project"),
    installed = join(root, "installed"),
    home = join(root, "home");
  await Promise.all([
    mkdir(project),
    mkdir(home),
    cp("panels/video-studio", installed, { recursive: true }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = join(installed, "app/tools/video-studio.mjs"),
    env = { PATH: "", HOME: home };
  const decode = (child) => {
    assert.equal(child.error, undefined);
    assert.equal(child.stderr, "");
    const lines = child.stdout.trim().split("\n");
    assert.equal(lines.length, 1, "one structured stdout receipt");
    assert.ok(Buffer.byteLength(child.stdout) <= 64 * 1024 + 1);
    return { status: child.status, ...JSON.parse(lines[0]) };
  };
  const input = async (value) => {
    const path = join(root, `request-${randomUUID()}.json`);
    await writeFile(path, JSON.stringify(value));
    return path;
  };
  const args = (command, inputFile) => [
    cli,
    command,
    ...(command === "ops" ? [] : ["--project", project]),
    ...(inputFile ? ["--input-file", inputFile] : []),
  ];
  const run = async (command, value) =>
    decode(
      spawnSync(
        process.execPath,
        args(command, value === undefined ? undefined : await input(value)),
        {
          cwd: project,
          env,
          encoding: "utf8",
          timeout: 10000,
        },
      ),
    );
  const runAsync = async (command, value) => {
    const inputFile = await input(value);
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, args(command, inputFile), { cwd: project, env });
      const timeout = setTimeout(() => child.kill("SIGKILL"), 15000);
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.once("error", reject);
      child.once("close", (status) => {
        clearTimeout(timeout);
        try {
          resolve(decode({ status, stdout, stderr }));
        } catch (error) {
          reject(error);
        }
      });
    });
  };
  return {
    root,
    project,
    installed,
    cli,
    env,
    input,
    args,
    run,
    runAsync,
    decode,
    bytes: () => readFile(join(project, "video-studio-cli.json")),
    document: async () =>
      JSON.parse(await readFile(join(project, "video-studio-cli.json"), "utf8")),
  };
}

test("relocated installed CLI discovers commands and Skill without a project, credentials or PATH", async (t) => {
  const f = await fixture(t),
    result = await f.run("ops");
  assert.equal(result.status, 0);
  assert.equal(result.ok, true);
  assert.equal(result.result.format, "codeshell.video-studio.cli");
  assert.deepEqual(
    result.result.commands.map((item) => item.name),
    [
      "overview",
      "init",
      "inspect",
      "validate",
      "edit",
      "plan",
      "import",
      "export",
      "add-media",
      "render",
      "voices",
      "setup-voice",
      "voiceover",
      "transcribe",
      "frames",
    ],
  );
  const overview = result.result.commands.find(({ name }) => name === "overview");
  assert.equal(overview.readOnly, true);
  assert.match(overview.description, /CLI.*桌面/);
  assert.deepEqual(overview.inputSchema.required, []);
  const inspect = result.result.commands.find(({ name }) => name === "inspect");
  for (const command of [overview, inspect]) {
    assert.match(command.description, /序列/);
    assert.match(command.description, /版本/);
  }
  assert.match(inspect.description, /result\.inspectInput/);
  assert.match(inspect.description, /inspect --input-file page\.json/);
  assert.deepEqual(await readdir(f.project), []);
  const manifest = JSON.parse(
    await readFile(join(f.installed, ".codeshell-panel/panel.json"), "utf8"),
  );
  assert.ok(manifest.agent.skills.includes("agent/skills/project-runtime/SKILL.md"));
  const skill = await readFile(join(f.installed, "agent/skills/project-runtime/SKILL.md"), "utf8");
  assert.match(skill, /app\/tools\/video-studio\.mjs/);
  assert.match(skill, /bundled-video-studio-cli-not-found/);
});

test("read-only help distinguishes the panel JSON revision from the target CLI version", async (t) => {
  const f = await fixture(t);
  const { commands, inputExamples } = (await f.run("ops")).result;
  const description = (name) => commands.find((item) => item.name === name && item.readOnly).description;
  assert.match(description("overview"), /核对.*工程 ID.*result\.id/);
  assert.match(description("overview"), /文档修订.*result\.documentRevision.*版本.*result\.revision/);
  assert.match(description("inspect"), /根节点.*素材/);
  assert.match(description("inspect"), /inputExample.*请求文件/);
  assert.match(description("validate"), /校验.*面板.*JSON.*check\.json.*validate --input-file check\.json/);
  assert.match(description("validate"), /saved project/);
  assert.match(description("plan"), /导出设置.*export settings/);

  const { result: target } = await f.run("init", { name: "同名工程" });
  const original = await f.bytes();
  const panel = { ...await f.document(), id: "panel-copy", revision: 13 };
  const request = inputExamples.validate;
  assert.deepEqual(request, { documentFile: "面板工程.video-project.json" });
  const file = join(f.project, request.documentFile);
  await writeFile(file, JSON.stringify(panel));
  const { result: checked } = await f.run("validate", request);
  assert.equal(checked.valid, true);
  assert.equal(checked.id, panel.id);
  assert.equal(checked.documentRevision, panel.revision);
  assert.equal("revision" in checked, false, "The file check does not issue a target revision");
  const current = (await f.run("overview")).result;
  assert.equal(checked.name, current.name);
  assert.equal(current.id, target.id);
  assert.notEqual(checked.id, current.id);
  assert.equal(current.revision, target.revision);
  assert.equal(current.documentRevision, target.documentRevision);
  assert.deepEqual(await f.bytes(), original);
  assert.equal(await readFile(file, "utf8"), JSON.stringify(panel));
});

test("overview guides an empty CLI project and summarizes a saved timeline without writing", async (t) => {
  const f = await fixture(t);
  const empty = await f.run("overview");
  assert.equal(empty.status, 0);
  assert.equal(empty.projectFile, "video-studio-cli.json");
  assert.equal(empty.result.exists, false);
  assert.equal("revision" in empty.result, false);
  assert.equal("inspectInput" in empty.result, false);
  assert.match(empty.result.note, /CLI.*桌面/);
  assert.match(empty.result.next, /init/);
  assert.deepEqual(await readdir(f.project), []);
  assert.deepEqual(await readdir(f.env.HOME), []);
  assert.equal((await f.run("overview", {})).error.code, "INVALID_ARGUMENT");
  assert.equal((await f.run("inspect")).error.code, "PROJECT_NOT_INITIALIZED");

  const frameRate = { numerator: 30000, denominator: 1001 };
  const created = await f.run("init", { name: "CLI 副本", width: 1280, height: 720, frameRate });
  const original = await f.bytes();
  // A read-only overview should not take a writer lock or touch the media registry.
  await mkdir(join(f.project, ".video-studio-cli-write.lock"));
  await writeFile(join(f.project, "video-studio-media.json"), "not a registry");
  const before = await readdir(f.project);
  const current = await f.run("overview");
  assert.equal(current.status, 0);
  assert.equal(current.result.exists, true);
  assert.equal(current.result.revision, created.result.revision);
  assert.equal(current.result.name, "CLI 副本");
  assert.equal(current.result.assetCount, 0);
  assert.equal(current.result.sequenceCount, 1);
  assert.deepEqual(current.result.activeSequence, {
    name: "主序列", width: 1280, height: 720, frameRate, clipCount: 0, durationSeconds: 0,
  });
  assert.equal(current.result.mediaChecked, false);
  assert.equal(current.result.note, empty.result.note);
  assert.match(current.result.next, /inspect/);
  assert.deepEqual(await readdir(f.project), before);
  assert.deepEqual(await f.bytes(), original);
  assert.deepEqual(await readdir(f.env.HOME), []);
});

test("read-only CLI reports a missing project directory without disclosing its path", async (t) => {
  const f = await fixture(t);
  const reply = f.decode(spawnSync(process.execPath, [
    f.cli, "overview", "--project", join(f.root, "PRIVATE_PROJECT"),
  ], { cwd: f.root, env: f.env, encoding: "utf8", timeout: 10000 }));
  assert.equal(reply.error.code, "ENOENT");
  assert.doesNotMatch(JSON.stringify(reply), /PRIVATE_PROJECT|video-studio-cli-/);
  assert.match(reply.error.message, /--project.*目录/);
  assert.equal("result" in reply, false);
});

test("read-only CLI protects project paths when directory traversal fails", async (t) => {
  if (process.platform === "win32" || process.getuid() === 0)
    return t.skip("Requires non-privileged POSIX directory traversal permissions");
  const f = await fixture(t);
  const created = await f.run("init", { name: "PRIVATE_PROJECT" });
  const data = await f.bytes();
  await chmod(f.project, 0o600);
  try {
    for (const command of ["overview", "inspect"]) {
      const reply = f.decode(spawnSync(process.execPath, f.args(command), {
        cwd: f.root, env: f.env, encoding: "utf8", timeout: 10000,
      }));
      assert.equal(reply.error.code, "EACCES");
      assert.doesNotMatch(JSON.stringify(reply), /PRIVATE_PROJECT|video-studio-cli-/);
      assert.match(reply.error.message, /video-studio-cli\.json.*权限/);
      assert.equal("result" in reply, false);
    }
  } finally {
    await chmod(f.project, 0o700);
  }
  assert.equal((await f.run("overview")).result.revision, created.result.revision);
  assert.deepEqual(await f.bytes(), data);
});

test("read-only CLI distinguishes bad request, supplied document and saved slot without echoing file data", async (t) => {
  const f = await fixture(t);
  const marker = "PRIVATE_MARKER";
  const state = join(f.project, "video-studio-cli.json");
  const request = join(f.root, marker + ".json");
  const malformed = '{\n  "PRIVATE_MARKER": }';
  const rejected = (receipt, code, reason) => {
    assert.equal(receipt.ok, false);
    assert.equal(receipt.error.code, code);
    assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE_MARKER/);
    assert.match(receipt.error.message, reason);
    assert.equal("result" in receipt, false);
  };
  const inspect = (args = f.args("inspect", request)) =>
    f.decode(spawnSync(process.execPath, args, {
      cwd: f.project, env: f.env, encoding: "utf8", timeout: 10000,
    }));
  rejected(inspect([...f.args("inspect"), marker]), "INVALID_ARGUMENT", /--input-file/);
  rejected(await f.run("inspect", { [marker]: 1 }), "INVALID_INPUT", /--input-file.*path/);
  rejected(await f.run("validate", { documentFile: request }), "ENOENT", /documentFile/);
  rejected(inspect(), "ENOENT", /--input-file/);
  await writeFile(request, malformed);
  rejected(inspect(), "INVALID_INPUT", /--input-file.*JSON/);
  rejected(await f.run("validate", { documentFile: request }), "INVALID_INPUT", /documentFile.*JSON/);
  assert.equal((await f.run("overview")).result.exists, false);
  const initialized = await f.run("init");
  const saved = await f.bytes();
  const doc = await f.document();
  const broken = '{\n  "PRIVATE_MARKER": true, }';
  await writeFile(state, broken);
  for (const command of ["overview", "inspect"]) {
    const error = await f.run(command);
    rejected(error, "INVALID_INPUT", /video-studio-cli\.json.*JSON/);
    assert.equal(error.status, 2);
    assert.match(error.error.message, /第 2 行|字符偏移/);
  }
  assert.equal(await readFile(state, "utf8"), broken);
  await writeFile(state, Buffer.from([0xff]));
  rejected(await f.run("overview"), "INVALID_INPUT", /video-studio-cli\.json.*UTF-8/);
  await writeFile(state, JSON.stringify({ ...doc, [marker]: "private" }));
  for (const command of ["overview", "inspect", "validate", "plan"])
    rejected(await f.run(command), "OPERATION_FAILED", /video-studio-cli\.json.*工程.*未知字段/);
  doc.sequences[0].tracks[0].id = doc.sequences[0].tracks[1].id = marker;
  await writeFile(request, JSON.stringify(doc));
  rejected(
    await f.run("validate", { documentFile: request }),
    "OPERATION_FAILED",
    /documentFile.*轨道 ID 重复.*2/,
  );
  await writeFile(state, saved);
  await writeFile(request, JSON.stringify({ path: "/assets" }));
  assert.equal(inspect().result.revision, initialized.result.revision);
  assert.deepEqual(await f.bytes(), saved);
});

test("inspect rejects explicit null selectors instead of exposing a wider or repeated page", async (t) => {
  const f = await fixture(t);
  await f.run("init");
  const doc = await f.document();
  doc.production = { note: "PRIVATE_MARKER" };
  await writeFile(join(f.project, "video-studio-cli.json"), JSON.stringify(doc));
  const snapshot = await f.bytes();
  const { result } = await f.run("overview");
  const input = { path: "/production", expectedRevision: result.revision };
  const last = await f.run("inspect", input);
  assert.equal(last.result.page.nextOffset, null);
  for (const [field, value] of [
    ["path", null],
    ["offset", last.result.page.nextOffset],
    ["limit", null],
    ["expectedRevision", result.documentRevision],
  ]) {
    const reply = await f.run("inspect", { ...input, [field]: value });
    assert.equal(reply.status, 2, field);
    assert.equal(reply.error.code, "INVALID_INPUT");
    assert.ok(reply.error.message.includes(field));
    if (field === "offset") assert.match(reply.error.message, /nextOffset/);
    if (field === "expectedRevision") assert.match(reply.error.message, /result\.revision/);
    assert.doesNotMatch(JSON.stringify(reply), /PRIVATE_MARKER/);
  }
  assert.equal((await f.run("inspect")).result.page.path, "");
  assert.equal((await f.run("inspect", { path: "" })).result.page.path, "");
  assert.deepEqual(await f.bytes(), snapshot);
});

test("init preserves existing documents and inspect uses exact bounded editor-domain pages", async (t) => {
  const f = await fixture(t),
    missing = await f.run("inspect");
  assert.equal(missing.error.code, "PROJECT_NOT_INITIALIZED");
  const initialized = await f.run("init", {
    name: "初始工程",
    frameRate: { numerator: 30000, denominator: 1001 },
  });
  assert.equal(initialized.result.initialized, true);
  const first = await f.bytes();
  assert.equal((await f.run("init", { name: "不能覆盖" })).result.initialized, false);
  assert.deepEqual(await f.bytes(), first);
  const inspection = await f.run("inspect", { path: "/sequences/0/frameRate", format: "json" });
  assert.equal(inspection.result.revision, initialized.result.revision);
  assert.deepEqual(JSON.parse(inspection.result.page.value), {
    numerator: 30000,
    denominator: 1001,
  });
  const document = await f.document();
  document.production = { note: "💡".repeat(5000) };
  const documentFile = await f.input(document);
  const imported = await f.run("import", {
    expectedRevision: inspection.result.revision,
    documentFile,
  });
  let offset = 0,
    joined = "";
  do {
    const page = (
      await f.run("inspect", {
        path: "/production/note",
        format: "json",
        expectedRevision: imported.result.revision,
        offset,
      })
    ).result.page;
    assert.ok(page.value.length <= 4096);
    joined += page.value;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(JSON.parse(joined), document.production.note);
  assert.equal((await f.run("validate")).result.valid, true);
  const unsafe = await f.run("inspect", { path: "/constructor" });
  assert.equal(unsafe.ok, false);
  assert.deepEqual(await f.document(), document);
});

test("overview locates a late active sequence and inspect identifies collapsed items by ID", async (t) => {
  const f = await fixture(t);
  const initial = await f.run("init");
  const document = await f.document();
  // Long annotations keep items over the editor's inline threshold. Names alone
  // cannot distinguish the assets, and a sequence ID is not an array index.
  const markers = [0, 1].map((i) => ({
    id: `note-${i}`, name: "笔记", time: 0, duration: 0, color: "#ffeeee", note: "x".repeat(8200),
  }));
  document.name = "超长片名".repeat(50);
  document.sequences = Array.from({ length: 50 }, (_, i) => ({
    ...document.sequences[0], id: `cut-${i}`, name: "同名剪辑".repeat(50), markers,
  }));
  document.activeSequenceId = "cut-47";
  document.assets = Array.from({ length: 100 }, (_, i) => ({
    id: `asset-${i}`.padEnd(128, "x"),
    name: "同名拍摄".repeat(62) + ".mp4",
    kind: "video",
    duration: 960000,
    metadata: { note: "x".repeat(i < 96 ? 16500 : 7000) },
  }));
  const imported = await f.run("import", {
    documentFile: await f.input(document), expectedRevision: initial.result.revision,
  });
  const snapshot = await f.bytes();
  const { result: overview } = await f.run("overview");
  assert.equal(overview.revision, imported.result.revision);
  assert.equal(overview.activeSequencePath, "/sequences/47");
  assert.deepEqual(overview.inspectInput, {
    path: overview.activeSequencePath, expectedRevision: overview.revision,
  });
  const direct = await f.run("inspect", overview.inspectInput);
  assert.equal(direct.result.page.path, overview.activeSequencePath);
  assert.equal(direct.result.page.entries.find(({ key }) => key === "id").value, overview.activeSequenceId);
  const read = async (input) => {
    const reply = await f.run("inspect", { expectedRevision: overview.revision, ...input });
    assert.equal(reply.status, 0);
    return reply.result.page;
  };
  const cuts = await read({ path: "/sequences", offset: 46, limit: 2 });
  assert.equal(cuts.nextOffset, 48);
  assert.equal(cuts.entries[1].id, overview.activeSequenceId);
  assert.equal(cuts.entries[1].path, overview.activeSequencePath);
  const active = await read({ path: overview.activeSequencePath + "/id" });
  assert.equal(active.value, overview.activeSequenceId);
  const example = (await f.run("ops")).result.inputExamples.inspect;
  const assets = await read(example);
  assert.equal(assets.nextOffset, 1);
  assert.equal(assets.entries[0].id, document.assets[0].id);
  assert.equal(assets.entries[0].expanded, false);
  assert.equal("value" in assets.entries[0], false);
  const full = await read({ path: "/assets", limit: 100 });
  assert.equal(full.total, 100);
  assert.equal(full.nextOffset, null);
  assert.deepEqual(
    full.entries.map((entry) => entry.id ?? entry.value.id),
    document.assets.map((item) => item.id),
  );
  assert.deepEqual(full.entries[99].value, document.assets[99]);
  assert.equal(
    (await read({ path: "/assets", format: "json" })).value,
    JSON.stringify(document.assets).slice(0, 4096),
  );
  assert.deepEqual(await f.bytes(), snapshot);
  assert.deepEqual(await readdir(f.env.HOME), []);

  document.sequences.reverse();
  const reordered = await f.run("import", {
    documentFile: await f.input(document), expectedRevision: overview.revision,
  });
  assert.equal(reordered.ok, true);
  const stale = await f.run("inspect", overview.inspectInput);
  assert.equal(stale.error.code, "REVISION_CONFLICT");
  assert.match(stale.error.message, /overview/);
  const fresh = (await f.run("overview")).result;
  assert.equal(fresh.activeSequencePath, "/sequences/2");
  assert.equal((await f.run("inspect", fresh.inspectInput)).result.page.path, "/sequences/2");
});

test("edit shares the planner domain, commits once, rolls back invalid batches and rejects stale CAS", async (t) => {
  const f = await fixture(t),
    initialized = await f.run("init"),
    document = await f.document();
  const defaults = JSON.parse(
    (await f.run("inspect", { view: "defaults", format: "json" })).result.page.value,
  );
  const sequenceId = document.activeSequenceId,
    sequence = document.sequences[0],
    shape = {
      id: "shape-one",
      kind: "shape",
      trackId: sequence.tracks[0].id,
      start: 0,
      duration: 480000,
      label: "画面",
      shape: "rectangle",
      fill: "#ff0000",
      stroke: "#000000",
      strokeWidth: 0,
      transform: defaults.transform,
      color: defaults.color,
      blendMode: "normal",
    };
  const changed = await f.run("apply", {
    expectedRevision: initialized.result.revision,
    label: "添加画面和字幕",
    steps: [
      { kind: "operations", operations: [{ type: "clip.add", sequenceId, clip: shape }] },
      {
        kind: "captions",
        sequenceId,
        action: { kind: "add", text: "真实时间轴", start: 0, end: 480000 },
      },
    ],
  });
  assert.equal(changed.status, 0);
  assert.equal(changed.result.documentRevision, 1);
  assert.equal((await f.document()).sequences[0].clips.length, 2);
  const before = await f.bytes();
  const overview = await f.run("overview");
  assert.equal(overview.result.revision, changed.result.revision);
  assert.equal(overview.result.activeSequence.clipCount, 2);
  assert.equal(overview.result.activeSequence.durationSeconds, 2);
  const invalid = await f.run("edit", {
    expectedRevision: changed.result.revision,
    label: "原子失败",
    steps: [
      { kind: "operations", operations: [{ type: "project.rename", name: "不应保存" }] },
      { kind: "split", sequenceId, clipId: "missing", time: 100 },
    ],
  });
  assert.equal(invalid.ok, false);
  assert.deepEqual(await f.bytes(), before);
  const longError = await f.run("edit", {
    expectedRevision: changed.result.revision,
    label: "有界错误",
    steps: [{ kind: "sequence", action: { kind: "rename" }, ["x".repeat(100000)]: true }],
  });
  assert.equal(longError.ok, false);
  assert.ok(longError.error.message.length <= 1000);
  assert.deepEqual(await f.bytes(), before);
  const stale = await f.run("edit", {
    expectedRevision: initialized.result.revision,
    label: "过期",
    steps: [{ kind: "operations", operations: [{ type: "project.rename", name: "过期覆盖" }] }],
  });
  assert.equal(stale.status, 3);
  assert.equal(stale.error.code, "REVISION_CONFLICT");
  const plan = await f.run("plan", {
    expectedRevision: changed.result.revision,
    range: { start: 0, duration: 480000 },
  });
  assert.equal(plan.result.rendered, false);
  assert.equal(plan.result.frameCount, 60);
  assert.equal(plan.result.audio.fullSequenceSampleCount, 96000);
  assert.equal(plan.result.audio.requestedRangeSampleCount, 96000);
  assert.deepEqual(plan.result.requiredEncoders, ["libx264", "aac"]);
  const rational = await f.run("plan", {
    profile: { ...plan.result.profile, frameRate: { numerator: 30000, denominator: 1001 } },
  });
  assert.equal(rational.result.frameCount, 60);
  assert.equal(rational.result.encodedDurationSeconds, 2.002);
  assert.equal(rational.result.mediaChecked, false);
  const partial = await f.run("plan", { range: { start: 240000, duration: 240000 } });
  assert.equal(partial.result.frameCount, 30);
  assert.equal(partial.result.audio.requestedRangeSampleCount, 48000);
  assert.equal(partial.result.audio.fullSequenceSampleCount, 96000);
  assert.deepEqual(await f.bytes(), before);
});

test("simultaneous subprocess writers serialize and exactly one stale revision succeeds", async (t) => {
  const f = await fixture(t),
    initialized = await f.run("init");
  const request = (name) => ({
    expectedRevision: initialized.result.revision,
    label: name,
    steps: [{ kind: "operations", operations: [{ type: "project.rename", name }] }],
  });
  const writers = await Promise.all([
    f.runAsync("edit", request("first")),
    f.runAsync("edit", request("second")),
  ]);
  assert.deepEqual(writers.map((item) => item.status).sort(), [0, 3]);
  assert.equal(writers.find((item) => !item.ok).error.code, "REVISION_CONFLICT");
  const saved = await f.document();
  assert.equal(saved.revision, 1);
  assert.ok(["first", "second"].includes(saved.name));
  assert.deepEqual(
    (await readdir(f.project)).filter((name) => name.startsWith(".")),
    [],
  );
});

test("shared edit guard invalidates imported narration approval and refuses fabricated approval", async (t) => {
  const f = await fixture(t),
    initialized = await f.run("init"),
    document = await f.document();
  document.production = { script: "原文稿", narration: { phase: "approved" } };
  const documentFile = await f.input(document),
    imported = await f.run("import", {
      expectedRevision: initialized.result.revision,
      documentFile,
    });
  const edited = await f.run("edit", {
    expectedRevision: imported.result.revision,
    label: "改变画幅",
    steps: [
      {
        kind: "operations",
        operations: [
          {
            type: "sequence.update",
            sequenceId: document.activeSequenceId,
            patch: { width: 1280 },
          },
        ],
      },
    ],
  });
  assert.equal(edited.result.productionInvalidated, true);
  const saved = await f.document();
  assert.equal(saved.production.narration.phase, "review");
  assert.equal(saved.production.narrationPreviousApproval.phase, "approved");
  const before = await f.bytes(),
    rejected = await f.run("edit", {
      expectedRevision: edited.result.revision,
      label: "非法审批",
      steps: [
        {
          kind: "operations",
          operations: [{ type: "project.production", data: { narration: { phase: "approved" } } }],
        },
      ],
    });
  assert.equal(rejected.ok, false);
  assert.deepEqual(await f.bytes(), before);
});

test("an existing writer lock times out without clearing ownership or altering the project", async (t) => {
  const f = await fixture(t),
    initialized = await f.run("init"),
    before = await f.bytes(),
    lock = join(f.project, ".video-studio-cli-write.lock");
  await mkdir(lock);
  const rejected = await f.run("edit", {
    expectedRevision: initialized.result.revision,
    label: "等待锁",
    steps: [{ kind: "operations", operations: [{ type: "project.rename", name: "不能覆盖" }] }],
  });
  assert.equal(rejected.status, 4);
  assert.equal(rejected.error.code, "PROJECT_BUSY");
  assert.deepEqual(await readdir(lock), []);
  assert.deepEqual(await f.bytes(), before);
});

test("explicit schema-2 JSON exchange is validated, create-only and never a media/render receipt", async (t) => {
  const f = await fixture(t),
    initialized = await f.run("init");
  const exported = await f.run("export", {
    output: "exports/project-v2.json",
    expectedRevision: initialized.result.revision,
  });
  assert.equal(exported.result.mediaIncluded, false);
  const exportedFile = join(f.project, exported.result.output),
    json = await readFile(exportedFile);
  assert.deepEqual(JSON.parse(json), await f.document());
  assert.equal((await f.run("validate", { documentFile: exportedFile })).result.valid, true);
  assert.equal(
    (await f.run("export", { output: "exports/project-v2.json" })).error.code,
    "REVISION_CONFLICT",
  );
  assert.deepEqual(await readFile(exportedFile), json);
  const original = await f.bytes(),
    invalidFile = await f.input({ schemaVersion: 2 });
  assert.equal(
    (
      await f.run("import", {
        expectedRevision: initialized.result.revision,
        documentFile: invalidFile,
      })
    ).ok,
    false,
  );
  assert.deepEqual(await f.bytes(), original);
  const changed = JSON.parse(json);
  changed.name = "Explicit import";
  const changedFile = await f.input(changed);
  const imported = await f.run("import", {
    expectedRevision: initialized.result.revision,
    documentFile: changedFile,
  });
  assert.equal(imported.result.mediaCopied, false);
  assert.equal((await f.document()).name, changed.name);
  assert.equal((await f.run("export", { output: "../outside.json" })).error.code, "UNSAFE_PATH");
  assert.deepEqual(
    await readdir(f.root).then((names) => names.filter((name) => name === "outside.json")),
    [],
  );
});

test("symlinked state, output parents, malformed and oversized inputs preserve existing data", async (t) => {
  const f = await fixture(t),
    initialized = await f.run("init"),
    before = await f.bytes();
  const outside = join(f.root, "outside");
  await mkdir(outside);
  await symlink(outside, join(f.project, "redirect"), "dir");
  assert.equal(
    (await f.run("export", { output: "redirect/escaped.json" })).error.code,
    "UNSAFE_PATH",
  );
  assert.deepEqual(await readdir(outside), []);
  const bad = join(f.root, "bad.json");
  await writeFile(bad, Buffer.from([0xff]));
  let raw = f.decode(
    spawnSync(process.execPath, f.args("edit", bad), {
      cwd: f.project,
      env: f.env,
      encoding: "utf8",
      timeout: 10000,
    }),
  );
  assert.equal(raw.error.code, "INVALID_INPUT");
  await writeFile(bad, "x".repeat(256 * 1024 + 1));
  raw = f.decode(
    spawnSync(process.execPath, f.args("edit", bad), {
      cwd: f.project,
      env: f.env,
      encoding: "utf8",
      timeout: 10000,
    }),
  );
  assert.equal(raw.error.code, "INPUT_LIMIT");
  await writeFile(bad, "{}");
  await truncate(bad, 32 * 1024 * 1024 + 1);
  assert.equal(
    (await f.run("import", { expectedRevision: initialized.result.revision, documentFile: bad }))
      .error.code,
    "INPUT_LIMIT",
  );
  assert.deepEqual(await f.bytes(), before);
  const state = join(f.project, "video-studio-cli.json"),
    target = join(outside, "state.json");
  await writeFile(target, before);
  await rm(state);
  await symlink(target, state);
  assert.equal((await f.run("init")).error.code, "UNSAFE_PATH");
  assert.equal((await f.run("overview")).error.code, "UNSAFE_PATH");
  assert.deepEqual(await readFile(target), before);
  await rm(state);
  const malformed = "{ invalid project";
  await writeFile(state, malformed);
  assert.equal((await f.run("init")).error.code, "INVALID_INPUT");
  assert.equal((await f.run("overview")).error.code, "INVALID_INPUT");
  assert.equal(await readFile(state, "utf8"), malformed);
});

test(
  "FIFO JSON input rejects promptly without blocking on open",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = await fixture(t),
      fifo = join(f.root, "request.fifo");
    const made = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
    assert.equal(made.status, 0, made.stderr);
    const started = Date.now(),
      raw = f.decode(
        spawnSync(process.execPath, f.args("edit", fifo), {
          cwd: f.project,
          env: f.env,
          encoding: "utf8",
          timeout: 2000,
        }),
      );
    assert.equal(raw.error.code, "INPUT_LIMIT");
    assert.ok(Date.now() - started < 2000);
    assert.deepEqual(await readdir(f.project), []);
  },
);

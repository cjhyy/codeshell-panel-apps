import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, execFileSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import {
  normalizeDesignDocument,
  serializeDesignDocument,
} from "../../../apps/design-studio/app/document.mjs";
import { createDesignIndexPersistencePlan } from "../../../apps/design-studio/app/document-index.mjs";
import { createDesignPersistencePlan } from "../../../apps/design-studio/app/document-bundle.mjs";
import { createDesignResourcePersistencePlan } from "../../../apps/design-studio/app/resource-store.mjs";

const sourcePackage = fileURLToPath(new URL("../../../apps/design-studio/", import.meta.url));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const rectangle = (id = "card", extra = {}) => ({
  id,
  type: "rectangle",
  name: id,
  x: 20,
  y: 20,
  width: 160,
  height: 120,
  fill: "#111111",
  stroke: "transparent",
  strokeWidth: 0,
  opacity: 1,
  rotation: 0,
  cornerRadius: 0,
  visible: true,
  locked: false,
  ...extra,
});
const document = (name = "Fixture", nodes = [rectangle()]) => ({
  format: "codeshell.design",
  version: 3,
  name,
  canvas: { width: 800, height: 600, background: "#ffffff" },
  tokens: { colors: [] },
  activePageId: "page-one",
  pages: [
    { id: "page-one", name: "One", children: nodes },
    { id: "page-two", name: "Two", children: [rectangle("other", { fill: "#ff0000" })] },
  ],
});
let requestId = 0;
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "design-headless-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project"),
    installed = join(root, "installed"),
    home = join(root, "home");
  await Promise.all([
    mkdir(project),
    mkdir(home),
    cp(sourcePackage, installed, { recursive: true }),
  ]);
  const cli = join(installed, "app/tools/design-studio.mjs");
  const invoke = async (args, options = {}) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: project,
      env: { HOME: home, PATH: "" },
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
    });
    const stdout = [],
      stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    const code = await new Promise((done, reject) => {
      child.on("error", reject);
      child.on("close", done);
    }).finally(() => clearTimeout(timer));
    const output = Buffer.concat(stdout).toString("utf8");
    assert.equal(Buffer.concat(stderr).toString("utf8"), "");
    assert.equal(output.trim().split("\n").length, 1, output.slice(0, 300));
    return { code, value: JSON.parse(output), output };
  };
  const run = async (operation, request) => {
    const path = join(root, `request-${requestId++}.json`);
    await writeFile(path, JSON.stringify(request));
    return invoke(["run", operation, "--project", project, "--input-file", path]);
  };
  const put = async (path, content) => {
    const absolute = join(project, path);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  };
  return { root, project, installed, run, invoke, put };
}
const path = "designs/design.codesign.json";

test("installed package discovers CLI schemas without a webview, dependencies or project writes", async (t) => {
  const f = await fixture(t),
    result = await f.invoke(["ops"]);
  assert.equal(result.code, 0);
  assert.equal(result.value.ok, true);
  assert.deepEqual(
    result.value.result.map((op) => op.name),
    ["inspect", "read", "validate", "svg", "frontend", "brief", "compare", "create", "edit", "list"],
  );
  const list = result.value.result.find((op) => op.name === "list");
  assert.equal(list.readOnly, true);
  assert.match(list.description, /--filter/u);
  assert.match(list.description, /项目路径.*:status.*:quit/u);
  // The resident console matches :commands keywords against these descriptions.
  for (const keyword of ["查找", "项目", "设计文件", "路径", "已保存", "Ctrl+O"]) assert.ok(list.description.includes(keyword));
  const inspect = result.value.result.find((op) => op.name === "inspect");
  assert.match(inspect.description, /查看.*设计.*run list/u);
  for (const keyword of ["已保存", "revision", "activePageId"]) assert.ok(inspect.description.includes(keyword));
  const example = JSON.parse(inspect.description.match(/\[[^\]]+\]/u)[0]);
  assert.deepEqual(example.slice(0, 3), ["run", "inspect", "--path"]);
  assert.equal(example.length, 4);
  for (const name of ["inspect", "brief"])
    assert.match(result.value.result.find((op) => op.name === name).description, /--path/u);
  assert.deepEqual(list.inputSchema.required, []);
  assert.equal(list.inputSchema.additionalProperties, false);
  assert.deepEqual(await readdir(f.project), []);
});

test("read-only help exposes actual flags and pasteable examples in the raw JSON text", async t => {
  const f = await fixture(t);
  const { main } = await import(pathToFileURL(join(f.installed, "app/tools/design-studio.mjs")));
  const run = (...args) => main(["run", ...args], { cwd: f.project });
  const { output, value: catalog } = await f.invoke(["ops"]);
  const reads = catalog.result.filter(op => op.readOnly);
  const find = term => reads.filter(op => op.description.includes(term)).map(op => op.name);
  // Both :help and ops display JSON. Pasting a backslash-escaped quote
  // into the console's ordinary argument mode changes the literal path.
  const design = "designs/首页.codesign.json", brief = "docs/产品需求.md";
  await f.put(design, JSON.stringify(document("Home")));
  await f.put(brief, "# 需求\n## 目标\n- 提交订单\n");
  const before = await readdir(f.project, { recursive: true });
  for (const [name, flag, value] of [
    ["list", "--filter", "首页"], ["inspect", "--path", design], ["brief", "--path", brief],
  ]) {
    const example = `run ${name} ${flag} '${value}'`;
    assert.ok(output.includes(example), example);
    await assert.rejects(run(name, flag), error =>
      error.code === "INVALID_ARGUMENT" && JSON.stringify(error.message).includes(example));
    const receipt = await run(name, flag, value);
    assert.equal(receipt.ok, true);
    if (name === "list") assert.equal(receipt.result.suggestedPath, design);
  }
  assert.deepEqual(find("--path"), ["inspect", "brief"]);
  assert.deepEqual(find("--filter"), ["list"]);
  for (const [name, keyword] of [["read", "读取"], ["validate", "校验"], ["compare", "对比"]]) {
    assert.ok(find(keyword).includes(name));
    assert.ok(find("--input-file").includes(name));
  }
  assert.deepEqual(await readdir(f.project, { recursive: true }), before);
});

test("project lookup help recovers from bad arguments and a stale path after reopening elsewhere", async t => {
  const f = await fixture(t);
  const { main } = await import(pathToFileURL(join(f.installed, "app/tools/design-studio.mjs")));
  const other = join(f.root, "第二个项目", "project");
  const shared = "designs/移动 首页.codesign.json";
  await f.put(shared, JSON.stringify(document("First")));
  await f.put(path, JSON.stringify(document("Only in first")));
  await mkdir(join(other, "designs"), { recursive: true });
  await writeFile(join(other, shared), JSON.stringify(document("Second")));
  const inspect = (cwd, file) => main(["run", "inspect", "--path", file], { cwd });
  assert.equal((await inspect(f.project, shared)).result.name, "First");
  for (const args of [["list"], ["run"], ["run", "inspect"], ["run", "inspect", "--path"], ["run", "list", "--filter"]]) {
    await assert.rejects(main(args, { cwd: other }), error => {
      assert.equal(error.code, "INVALID_ARGUMENT");
      assert.match(error.message, /run list/u);
      if (args.length === 1) assert.match(error.message, /:status.*:quit/u);
      return true;
    });
  }
  await assert.rejects(inspect(other, path), error => {
    assert.equal(error.code, "ENOENT");
    assert.ok(error.message.includes(path));
    assert.match(error.message, /run list/u);
    assert.match(error.message, /:status/u);
    return true;
  });
  const { files, nextStep } = (await main(["run", "list"], { cwd: other })).result;
  assert.match(nextStep, /项目路径.*:status/u);
  assert.ok(!nextStep.includes(f.root));
  assert.deepEqual(files.map(file => file.path), [shared]);
  assert.equal((await inspect(other, files[0].path)).result.name, "Second");
  assert.equal((await inspect(f.project, shared)).result.name, "First");
  assert.deepEqual(await readdir(join(other, "designs")), ["移动 首页.codesign.json"]);
});

test("run list needs no request, leaves an empty project untouched and refreshes saved paths", async (t) => {
  const f = await fixture(t);
  const empty = await f.invoke(["run", "list", "--project", f.project], { cwd: f.root });
  assert.equal(empty.code, 0);
  assert.deepEqual(empty.value.result.files, []);
  assert.equal(empty.value.result.suggestedPath, null);
  assert.equal(empty.value.result.truncated, false);
  assert.match(empty.value.result.nextStep, /保存.*run list/u);
  assert.deepEqual(await readdir(f.project), []);
  assert.deepEqual((await f.run("list", {})).value, empty.value);
  assert.equal((await f.run("list", { path })).value.error.code, "INVALID_ARGUMENT");
  assert.equal((await f.invoke(["run", "inspect"])).value.error.code, "INVALID_ARGUMENT");

  const nested = "designs/首页 方案/mobile.codesign.json";
  await f.put(nested, JSON.stringify(document("Mobile")));
  assert.equal((await f.invoke(["run", "list"])).value.result.suggestedPath, nested);
  await f.put(path, JSON.stringify(document("Default")));
  // A partially written file may be listed. Discovery must never parse its contents.
  await f.put("designs/partial.codesign.json", "incomplete");
  await f.put("designs/design.prototype.json", "{}");
  await f.put("designs/codesign-data/internal.codesign.json", "internal");
  await f.put("designs/.hidden/private.codesign.json", "hidden");
  await f.put("designs/node_modules/foreign.codesign.json", "foreign");
  const listing = (await f.invoke(["run", "list"])).value.result;
  assert.equal(listing.suggestedPath, path);
  assert.equal(listing.truncated, false);
  assert.deepEqual(listing.files.map((file) => file.path).sort(), [path, nested, "designs/partial.codesign.json"].sort());
  assert.ok(listing.files.every((file) => file.size > 0 && Number.isFinite(file.modifiedAt)));
  assert.match(listing.nextStep, /Ctrl\+O/u);
  assert.match(listing.nextStep, /path.*双引号/u);
  assert.equal((await f.run("inspect", { path: nested })).value.result.name, "Mobile");
});

test("run list refuses a linked designs root and skips linked files and directories", async (t) => {
  const f = await fixture(t);
  const outside = join(f.root, "outside");
  const directory = join(f.project, "designs");
  await mkdir(outside);
  await writeFile(join(outside, "private.codesign.json"), "{}");
  await symlink(outside, directory, "dir");
  const linked = await f.invoke(["run", "list"]);
  assert.equal(linked.value.error.code, "UNSAFE_PATH");
  await rm(directory);
  await f.put(path, JSON.stringify(document()));
  await symlink(outside, join(directory, "linked"), "dir");
  await symlink(join(outside, "private.codesign.json"), join(directory, "alias.codesign.json"));
  const listing = (await f.invoke(["run", "list"])).value.result;
  assert.deepEqual(listing.files.map((file) => file.path), [path]);
});

test("run list --filter matches literal path fragments without reading designs or suggesting unrelated files", async t => {
  const f = await fixture(t);
  const target = "designs/方案 [B]/Checkout 桌面端.codesign.json";
  await f.put(path, JSON.stringify(document()));
  await f.put("designs/方案 A/Checkout 桌面端.codesign.json", "{}");
  await f.put(target, "incomplete");
  const filter = async query => (await f.invoke(["run", "list", "--filter", query])).value.result;
  const hit = await filter("方案 [b]/checkout 桌面");
  assert.deepEqual(hit.files.map(file => file.path), [target]);
  assert.equal(hit.suggestedPath, target);
  assert.equal(hit.truncated, false);
  const miss = await filter(".*");
  assert.deepEqual(miss.files, []);
  assert.equal(miss.suggestedPath, null);
  assert.match(miss.nextStep, /匹配/u);
  assert.equal((await f.invoke(["run", "list"])).value.result.files.length, 3);
  await f.put("designs/archive/" + target, "{}");
  const exact = await filter(target);
  assert.deepEqual(exact.files.map(file => file.path), [target]);
  assert.equal(exact.suggestedPath, target);
  await rm(join(f.project, target));
  const removed = await filter(target);
  assert.deepEqual(removed.files, []);
  assert.equal(removed.suggestedPath, null);
});

test("run inspect and brief --path are read-only shorthands for the existing JSON requests", async t => {
  const f = await fixture(t);
  const design = "designs/迭代 05/Checkout 桌面端.codesign.json";
  const prd = "需求 草稿/订单 录入 PRD.md";
  await f.put(design, JSON.stringify(document("Checkout")));
  await f.put(prd, "# 下单\n## 需求\n- [id:req-checkout] 预填配送地址\n");
  const before = await readdir(f.project, { recursive: true });
  for (const [operation, file] of [["inspect", design], ["brief", prd]]) {
    const direct = await f.invoke(["run", operation, "--path", file, "--project", f.project], { cwd: f.root });
    assert.equal(direct.code, 0);
    assert.deepEqual(direct.value, (await f.run(operation, { path: file })).value);
    const mistaken = await f.invoke(["run", operation, "--input-file", file]);
    assert.equal(mistaken.value.error.code, "INVALID_ARGUMENT");
    assert.match(mistaken.value.error.message, /--path/u);
  }
  assert.deepEqual(await readdir(f.project, { recursive: true }), before);
  const wrongKind = await f.invoke(["run", "brief", "--path", design]);
  assert.equal(wrongKind.value.error.code, "UNSAFE_PATH");
  assert.match(wrongKind.value.error.message, /run inspect --path/u);
  await symlink(join(f.project, prd), join(f.project, "alias.md"));
  assert.equal((await f.invoke(["run", "brief", "--path", "alias.md"])).value.error.code, "UNSAFE_PATH");
  assert.equal((await f.invoke(["run", "inspect", "--path", "../outside.codesign.json"])).value.error.code, "UNSAFE_PATH");
});

test("malformed local JSON never exposes excerpts and the same CLI instance can retry", async t => {
  const f = await fixture(t);
  const { main } = await import(pathToFileURL(join(f.installed, "app/tools/design-studio.mjs")));
  const run = (...args) => main(["run", ...args], { cwd: f.project });
  const broken = '{"n":PRIVATE_MARKER}';
  await f.put(path, broken);
  assert.equal((await run("list")).result.suggestedPath, path);
  const cli = await f.invoke(["run", "inspect", "--path", path]);
  assert.equal(cli.code, 2);
  assert.equal(cli.value.error.code, "INVALID_DESIGN");
  assert.doesNotMatch(cli.output, /PRIVATE_MARKER/u);
  await assert.rejects(run("inspect", "--path", path), error => {
    assert.ok(error instanceof SyntaxError);
    assert.doesNotMatch(error.message, /PRIVATE_MARKER/u);
    return true;
  });
  const request = "request.json";
  for (const bad of [broken, '{"PRIVATE_MARKER":true}']) {
    await f.put(request, bad);
    for (const op of ["list", "inspect", "brief"]) {
      await assert.rejects(run(op, "--input-file", request), error => {
        assert.equal(error.code, "INVALID_ARGUMENT");
        assert.doesNotMatch(error.message, /PRIVATE_MARKER/u);
        return true;
      });
    }
  }
  const trailingComma = '{\n  "x": "PRIVATE_MARKER",\n}';
  for (const file of [path, request]) await f.put(file, trailingComma);
  for (const options of [["--path", path], ["--input-file", request]]) {
    const result = await f.invoke(["run", "inspect", ...options]);
    assert.doesNotMatch(result.output, /PRIVATE_MARKER/u);
    assert.match(result.value.error.message, /position 27/u);
  }
  await f.put(path, JSON.stringify(document("Repaired")));
  await f.put(request, JSON.stringify({path}));
  assert.equal((await run("inspect", "--input-file", request)).result.name, "Repaired");
  await f.put("PRD.md", "# Repaired brief\n");
  await f.put(request, JSON.stringify({path: "PRD.md"}));
  assert.equal((await run("brief", "--input-file", request)).result.title, "Repaired brief");
});

test("resident inspect never redirects unpaired JSON surrogates to a real U+FFFD filename", async t => {
  const f = await fixture(t);
  const { main } = await import(pathToFileURL(join(f.installed, "app/tools/design-studio.mjs")));
  const inspect = (...args) => main(["run", "inspect", ...args], { cwd: f.project });
  const literal = "designs/同名\ufffd.codesign.json";
  await f.put(literal, JSON.stringify(document("Literal")));
  await f.put("request\ufffd.json", JSON.stringify({ path: literal }));
  for (const lone of ["\ud800", "\udfff"]) {
    const malformed = literal.replace("\ufffd", lone);
    await f.put("request.json", JSON.stringify({ path: malformed }));
    await assert.rejects(inspect("--path", malformed), { code: "UNSAFE_PATH" });
    await assert.rejects(inspect("--input-file", "request.json"), { code: "UNSAFE_PATH" });
    await assert.rejects(inspect("--input-file", "request" + lone + ".json"), { code: "UNSAFE_PATH" });
  }
  assert.equal((await inspect("--input-file", "request\ufffd.json")).result.name, "Literal");
  const paired = "designs/同名🏠.codesign.json";
  await f.put(paired, JSON.stringify(document("Paired")));
  assert.equal((await inspect("--path", paired)).result.name, "Paired");
});

test("read failures preserve the failing part or layer location without leaking local directories or field names", async t => {
  const f = await fixture(t);
  const { main } = await import(pathToFileURL(join(f.installed, "app/tools/design-studio.mjs")));
  const run = (...args) => main(["run", ...args], { cwd: f.project });
  const plan = await createDesignIndexPersistencePlan({
    document: normalizeDesignDocument(document()), sha256: hash,
  });
  await f.put(path, plan.primarySource);
  for (const [args, subject] of [
    [["list", "--project", join(f.root, "absent")], "项目目录"],
    [["inspect", "--input-file", "missing.json"], "--input-file"],
    [["brief", "--path", "docs/missing.md"], "docs/missing.md"],
    [["inspect", "--path", path], plan.parts[0].path],
  ]) {
    await assert.rejects(run(...args), error => {
      assert.equal(error.code, "ENOENT");
      assert.equal(error.message.includes(f.root), false);
      assert.ok(error.message.includes(subject));
      assert.doesNotMatch(error.message, /run list/u);
      return true;
    });
  }
  for (const part of plan.parts) await f.put(part.path, part.content);
  assert.equal((await run("inspect", "--path", path)).result.pages.length, 2);
  await f.put(path, JSON.stringify(document("Invalid", [rectangle("card", { PRIVATE_MARKER: 1 })])));
  const bad = await f.invoke(["run", "inspect", "--path", path]);
  assert.equal(bad.value.ok, false);
  assert.match(bad.value.error.message, /page-one\.children\[0\].*未知字段/u);
  assert.doesNotMatch(bad.output, /PRIVATE_MARKER/u);
});

test("temporary read denial is retryable and stays private in both errors and prototype diagnostics",
  { skip: process.platform === "win32" || process.getuid?.() === 0 }, async t => {
    const f = await fixture(t);
    const { main } = await import(pathToFileURL(join(f.installed, "app/tools/design-studio.mjs")));
    const run = (...args) => main(["run", ...args], { cwd: f.project });
    const prototype = "designs/design.prototype.json";
    await f.put(path, JSON.stringify(document()));
    await f.put(prototype, "{}");
    await f.put("check.json", JSON.stringify({ path }));
    const inspect = () => run("inspect", "--input-file", "check.json");
    for (const file of ["designs", path, "check.json", prototype]) {
      await chmod(join(f.project, file), 0);
      try {
        if (file === prototype) {
          const { result } = await run("validate", "--input-file", "check.json");
          assert.equal(result.prototype.diagnostics[0].sourceCode, "EACCES");
          assert.equal(JSON.stringify(result).includes(f.root), false);
        } else await assert.rejects(file === "designs" ? run("list") : inspect(), error => {
          assert.equal(error.code, "EACCES");
          assert.equal(error.message.includes(f.root), false);
          return true;
        });
      } finally {
        await chmod(join(f.project, file), file === "designs" ? 0o700 : 0o600);
      }
      assert.equal((await inspect()).result.name, "Fixture");
    }
  });

test("read-only CLI shortcuts reject ambiguous or unsupported arguments before opening files", async t => {
  const f = await fixture(t);
  for (const args of [
    ["list", "--input-file", "missing.json", "--filter", "A"],
    ["list", "--filter", "  "],
    ["brief", "--path", "PRD.md", "--input-file", "missing.json"],
    ["inspect", "--path", path, "--path", path],
    ["edit", "--path", path],
    ["svg", "--path", path],
  ]) assert.equal((await f.invoke(["run", ...args])).value.error.code, "INVALID_ARGUMENT", args.join(" "));
  assert.deepEqual(await readdir(f.project), []);
});

test("run list marks partial results when the desktop discovery budgets are exhausted", async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 16; i++) await f.put(`designs/group-${i}/a.codesign.json`, "{}");
  const nested = (await f.invoke(["run", "list"])).value.result;
  assert.equal(nested.files.length, 15);
  assert.equal(nested.truncated, true);
  const omitted = (await f.invoke(["run", "list", "--filter", "group-99"])).value.result;
  assert.equal(omitted.truncated, true);
  assert.deepEqual(omitted.files, []);
  assert.match(omitted.nextStep, /部分/u);
  assert.doesNotMatch(omitted.nextStep, /保存/u);
  const flat = await fixture(t);
  for (let i = 0; i < 201; i++) await flat.put(`designs/design-${i}.codesign.json`, "{}");
  const many = (await flat.invoke(["run", "list"])).value.result;
  assert.equal(many.files.length, 200);
  assert.equal(many.truncated, true);
  // Companion files also consume the Host's per-directory listing budget.
  const companions = await fixture(t);
  for (let i = 0; i < 201; i++) await companions.put(`designs/design-${i}.prototype.json`, "{}");
  const partial = (await companions.invoke(["run", "list"])).value.result;
  assert.deepEqual(partial.files, []);
  assert.equal(partial.truncated, true);
  assert.doesNotMatch(partial.nextStep, /保存/u);
});

test("create/read/CAS preserve companions and report malformed metadata before zero-warning validation", async (t) => {
  const f = await fixture(t);
  const created = await f.run("create", { path, document: document() });
  assert.equal(created.code, 0);
  const saved = await readFile(join(f.project, path), "utf8");
  assert.equal(created.value.result.revision, hash(saved));
  assert.equal(normalizeDesignDocument(JSON.parse(saved)).name, "Fixture");
  const inspected = await f.run("inspect", { path });
  assert.equal(inspected.value.result.pages.length, 2);
  assert.equal(inspected.value.result.nodeCount, 2);
  assert.equal(inspected.value.result.storageMode, "single");
  const read = await f.run("read", { path, node_id: "other" });
  assert.equal(read.value.result.pageId, "page-two");
  assert.equal(read.value.result.node.fill, "#ff0000");
  const revision = inspected.value.result.revision;
  await f.put("designs/design.prototype.json", "preserved companion");
  const edited = await f.run("edit", {
    path,
    expected_revision: revision,
    document: document("Edited"),
  });
  assert.equal(edited.code, 0);
  assert.notEqual(edited.value.result.revision, revision);
  assert.equal((await f.run("read", { path })).value.result.document.name, "Edited");
  assert.equal(
    await readFile(join(f.project, "designs/design.prototype.json"), "utf8"),
    "preserved companion",
  );
  const malformed = await f.run("validate", { path });
  assert.equal(malformed.value.result.valid, false);
  assert.equal(malformed.value.result.issueCount, 1);
  assert.equal(malformed.value.result.errorCount, 1);
  assert.equal(malformed.value.result.prototype.status, "invalid");
  assert.equal(malformed.value.result.issues[0].code, "prototype.invalid-sidecar");
  assert.equal(malformed.value.result.canonical, true);
  assert.equal(await readFile(join(f.project, "designs/design.prototype.json"), "utf8"), "preserved companion");
  // A distinct, explicitly authored valid companion is the positive fixture.
  await f.put("designs/design.prototype.json", JSON.stringify({
    format: "codeshell.design.prototype", version: 1, startPageId: "page-one", links: [],
  }));
  const audit = await f.run("validate", { path });
  assert.equal(audit.value.result.valid, true);
  assert.equal(audit.value.result.issueCount, 0);
  assert.equal(audit.value.result.canonical, true);
  const stale = await f.run("edit", {
    path,
    expected_revision: revision,
    document: document("Stale"),
  });
  assert.equal(stale.code, 3);
  assert.equal(stale.value.error.code, "REVISION_CONFLICT");
  assert.equal((await f.run("inspect", { path })).value.result.name, "Edited");
});

test("SVG/HTML exports, PRD parsing and saved-design comparison use the shared domains", async (t) => {
  const f = await fixture(t);
  await f.run("create", { path, document: document() });
  const svg = await f.run("svg", { path, page_id: "page-two", output: "designs/page.svg" });
  assert.equal(svg.code, 0);
  assert.match(await readFile(join(f.project, "designs/page.svg"), "utf8"), /#ff0000/);
  const repeat = await f.run("svg", { path, output: "designs/page.svg" });
  assert.equal(repeat.code, 3);
  const html = await f.run("frontend", { path, page_id: "page-two" });
  assert.match(html.value.result.content, /<!doctype html>/i);
  assert.match(html.value.result.content, /#ff0000/);
  await f.put(
    "PRD.md",
    "# Product\n\n## Goals\n- Help people find saved work\n\n## Requirements\n- Search the catalog\n",
  );
  const brief = await f.run("brief", { path: "PRD.md" });
  assert.equal(brief.code, 0);
  assert.equal(brief.value.result.title, "Product");
  assert.match(JSON.stringify(brief.value.result), /Search the catalog/);
  await f.run("create", { path: "designs/copy.codesign.json", document: document() });
  const same = await f.run("compare", { path, actual_path: "designs/copy.codesign.json" });
  assert.equal(same.value.result.passed, true);
  const changed = document();
  changed.pages[0].children[0].x += 20;
  await f.run("create", { path: "designs/changed.codesign.json", document: changed });
  const comparison = await f.run("compare", { path, actual_path: "designs/changed.codesign.json" });
  assert.equal(comparison.value.result.passed, false);
  assert.equal(comparison.value.result.maximumGeometryDelta, 20);
});

test("installed PRD brief preserves authored requirement references and rejects invalid or conflicting IDs without writes", async (t) => {
  const f = await fixture(t);
  const source = await readFile(new URL("../../fixtures/design-studio-product-brief/checkout.md", import.meta.url), "utf8");
  await f.put("docs/PRD.md", source);
  const first = await f.run("brief", { path: "docs/PRD.md" });
  assert.equal(first.code, 0);
  const ids = first.value.result.requirements.slice(0, 2).map((item) => item.id);
  assert.deepEqual(ids, ["req-sign-in", "req-orders-view"]);
  const notes = `docs/PRD.md: ${ids.join(", ")}`;
  await f.run("create", { path, document: document("Requirements", [rectangle("card", { notes })]) });
  const saved = await readFile(join(f.project, path), "utf8");
  for (const checkbox of ["[ ]", "[x]", "[X]"]) {
    const reordered = `# 产品\n## 需求\n- ${checkbox} [id:req-orders-view] 订单详情\n- A new item\n- ${checkbox} [id:req-sign-in] P2 邮箱登录\n`;
    await f.put("docs/PRD.md", reordered);
    const second = await f.run("brief", { path: "docs/PRD.md" });
    assert.equal(second.code, 0);
    assert.ok(ids.every((id) => second.value.result.requirements.some((item) => item.id === id)));
  }
  const reopened = await f.run("read", { path, node_id: "card" });
  assert.equal(reopened.value.result.node.notes, notes);
  for (const items of [
    "- [id:Invalid] Statement",
    "- [id:req-login] First\n- [id:req-login] Second",
    "- [id:req-02-p1-view-orders] Sign in\n- P1 View orders",
    "- [ ] [id:Invalid] Statement",
    "- [x] [id:req-login] First\n- [ ] [id:req-login] Second",
    "- [X] [id:req-02-p1-view-orders] Sign in\n- P1 View orders",
  ]) {
    const invalid = `# Product\n## Requirements\n${items}\n`;
    await f.put("docs/PRD.md", invalid);
    const result = await f.run("brief", { path: "docs/PRD.md" });
    assert.equal(result.code, 1);
    assert.equal(result.value.ok, false);
    assert.equal(result.value.error.code, "OPERATION_FAILED");
    assert.match(result.value.error.message, /显式需求 ID|重复|冲突/u);
    assert.equal(await readFile(join(f.project, "docs/PRD.md"), "utf8"), invalid);
    assert.equal(await readFile(join(f.project, path), "utf8"), saved);
  }
});

test("concurrent creators and editors have one winner and preserve the committed JSON", async (t) => {
  const f = await fixture(t);
  const created = await Promise.all(
    ["A", "B"].map((name) => f.run("create", { path, document: document(name) })),
  );
  assert.deepEqual(created.map((item) => item.code).sort(), [0, 3]);
  const revision = (await f.run("inspect", { path })).value.result.revision;
  const edited = await Promise.all(
    ["C", "D"].map((name) =>
      f.run("edit", { path, expected_revision: revision, document: document(name) }),
    ),
  );
  assert.deepEqual(edited.map((item) => item.code).sort(), [0, 3]);
  const winner = edited.find((item) => item.code === 0);
  assert.equal(hash(await readFile(join(f.project, path))), winner.value.result.revision);
  assert(["C", "D"].includes((await f.run("inspect", { path })).value.result.name));
  assert(!(await readdir(f.project)).some((name) => name.endsWith(".lock")));
});

test("Host-compatible file lock and revision check preserve a concurrent external write", async (t) => {
  const f = await fixture(t);
  const created = await f.run("create", { path, document: document() });
  const lock = join(
    f.project,
    "designs",
    `.codeshell-workspace-write-${hash("design.codesign.json")}.lock`,
  );
  await mkdir(lock);
  const pending = f.run("edit", {
    path,
    expected_revision: created.value.result.revision,
    document: document("CLI"),
  });
  await new Promise((done) => setTimeout(done, 150));
  const external = serializeDesignDocument(normalizeDesignDocument(document("Host")));
  await f.put(path, external);
  await rm(lock, { recursive: true });
  const edited = await pending;
  assert.equal(edited.code, 3);
  assert.equal(await readFile(join(f.project, path), "utf8"), external);
});

test("large saves publish verified indexed parts before the root and support bounded subtree reads", async (t) => {
  const f = await fixture(t);
  const large = document(
    "Large",
    Array.from({ length: 650 }, (_, index) =>
      rectangle(`node-${index}`, { notes: "x".repeat(1900) }),
    ),
  );
  const created = await f.run("create", { path, document: large });
  assert.equal(created.code, 0);
  assert.equal(created.value.result.storageMode, "indexed");
  assert(created.value.result.createdPartCount > 1);
  const index = JSON.parse(await readFile(join(f.project, path), "utf8"));
  assert.equal(index.format, "codeshell.design.index");
  assert.equal((await f.run("inspect", { path })).value.result.nodeCount, 651);
  const all = await f.run("read", { path });
  assert.equal(all.value.error.code, "RESULT_TOO_LARGE");
  const node = await f.run("read", { path, node_id: "node-10", max_depth: 0 });
  assert.equal(node.code, 0);
  assert.equal(node.value.result.node.id, "node-10");
  const revision = created.value.result.revision;
  large.name = "Large edited";
  const edited = await f.run("edit", { path, document: large, expected_revision: revision });
  assert.equal(edited.code, 0);
  assert.equal(edited.value.result.createdPartCount, 0);
  assert(edited.value.result.reusedPartCount > 1);
  // A valid path with corrupted bytes cannot be accepted as an indexed page.
  const descriptor = index.pages[0];
  const part = `designs/codesign-data/pages/${descriptor.sha256.slice(0, 16)}/${descriptor.sha256}-0001.txt`;
  await f.put(part, "corrupt");
  assert.equal((await f.run("inspect", { path })).value.ok, false);
});

test("immutable collision preflight and malformed documents leave no published root or new parts", async (t) => {
  const f = await fixture(t);
  const large = document(
    "Collision",
    Array.from({ length: 200 }, (_, index) =>
      rectangle(`node-${index}`, { notes: "x".repeat(1900) }),
    ),
  );
  const plan = await createDesignIndexPersistencePlan({
    document: normalizeDesignDocument(large),
    sha256: async (source) => hash(source),
  });
  await f.put(plan.parts.at(-1).path, "different immutable bytes");
  const collision = await f.run("create", { path, document: large });
  assert.equal(collision.value.error.code, "CONTENT_CONFLICT");
  await assert.rejects(readFile(join(f.project, path)), { code: "ENOENT" });
  await assert.rejects(readFile(join(f.project, plan.parts[0].path)), { code: "ENOENT" });
  const malformed = document();
  malformed.pages[0].children[0].unexpected = true;
  const invalid = await f.run("create", { path, document: malformed });
  assert.equal(invalid.code, 2);
  assert.equal(invalid.value.error.code, "INVALID_DESIGN");
});

test("resource verification works from the installed package and refuses altered or symlinked parts", async (t) => {
  const f = await fixture(t);
  const resource = await createDesignResourcePersistencePlan({
    id: "pixel",
    kind: "image",
    mime: "image/png",
    base64:
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    sha256Bytes: async (bytes) => hash(bytes),
  });
  for (const part of resource.parts) await f.put(part.path, part.content);
  const design = document();
  design.resources = [resource.descriptor];
  const created = await f.run("create", { path, document: design });
  assert.equal(created.code, 0);
  const part = resource.parts[0],
    absolute = join(f.project, part.path);
  await f.put(part.path, "AA==");
  assert.equal((await f.run("inspect", { path })).value.ok, false);
  await rm(absolute);
  const missing = await f.run("inspect", { path });
  assert.equal(missing.value.ok, false);
  assert.doesNotMatch(missing.value.error.message, /run list|:status/u);
  const outside = join(f.root, "outside.txt");
  await writeFile(outside, part.content);
  await symlink(outside, absolute);
  const linked = await f.run("inspect", { path });
  assert.equal(linked.value.error.code, "UNSAFE_PATH");
  assert.equal(await readFile(outside, "utf8"), part.content);
});

test("legacy bundle sources reopen and migrate to the current indexed storage format", async (t) => {
  const f = await fixture(t);
  const design = document(
    "Legacy",
    Array.from({ length: 180 }, (_, index) =>
      rectangle(`node-${index}`, { notes: "x".repeat(1900) }),
    ),
  );
  const source = serializeDesignDocument(normalizeDesignDocument(design));
  const plan = createDesignPersistencePlan({ source, name: design.name, sha256: hash(source) });
  assert.equal(plan.mode, "bundle");
  for (const part of plan.parts) await f.put(part.path, part.content);
  await f.put(path, plan.primarySource);
  const inspected = await f.run("inspect", { path });
  assert.equal(inspected.value.result.storageMode, "bundle");
  design.name = "Migrated";
  const edited = await f.run("edit", {
    path,
    document: design,
    expected_revision: inspected.value.result.revision,
  });
  assert.equal(edited.code, 0);
  assert.equal(edited.value.result.storageMode, "indexed");
  assert.equal((await f.run("inspect", { path })).value.result.name, "Migrated");
});

test("path traversal, symlink parents, unknown arguments, invalid UTF-8 and oversized input fail as JSON", async (t) => {
  const f = await fixture(t);
  for (const path of [
    "../outside.codesign.json",
    "designs/../outside.codesign.json",
    "designs/.secret.codesign.json",
    "/tmp/design.codesign.json",
  ])
    assert.equal(
      (await f.run("create", { path, document: document() })).value.error.code,
      "UNSAFE_PATH",
    );
  const outside = join(f.root, "outside");
  await mkdir(outside);
  await symlink(outside, join(f.project, "designs"));
  assert.equal(
    (await f.run("create", { path, document: document() })).value.error.code,
    "UNSAFE_PATH",
  );
  assert.deepEqual(await readdir(outside), []);
  assert.equal((await f.run("inspect", { path, unexpected: true })).code, 2);
  const invalid = join(f.root, "invalid.json");
  await writeFile(invalid, Buffer.from([0xff]));
  assert.equal(
    (await f.invoke(["run", "inspect", "--input-file", invalid])).value.error.code,
    "INVALID_UTF8",
  );
  const large = join(f.root, "large.json");
  await writeFile(large, Buffer.alloc(16 * 1024 * 1024 + 1, 32));
  assert.equal(
    (await f.invoke(["run", "inspect", "--input-file", large])).value.error.code,
    "INPUT_TOO_LARGE",
  );
});

test(
  "FIFO request input is rejected without blocking before the regular-file check",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = await fixture(t),
      fifo = join(f.root, "request.fifo");
    execFileSync("mkfifo", [fifo]);
    const result = await f.invoke(["run", "inspect", "--input-file", fifo]);
    assert.equal(result.code, 1);
    assert.equal(result.value.error.code, "INVALID_FILE");
  },
);

test("failure JSON remains bounded when a caller supplies an oversized unknown field name", async (t) => {
  const f = await fixture(t);
  const result = await f.run("inspect", { path, ["x".repeat(1_100_000)]: true });
  assert.equal(result.code, 2);
  assert.equal(result.value.ok, false);
  assert.equal(result.value.error.code, "INVALID_ARGUMENT");
  assert(result.value.error.code.length <= 100);
  assert(result.value.error.message.length <= 4096);
  assert(Buffer.byteLength(result.output) <= 1024 * 1024);
  assert.deepEqual(await readdir(f.project), []);
});

test("installed CLI persists layered/gradient paints, CAS edits stops and exports actual paint definitions", async (t) => {
  const f = await fixture(t);
  const paints = [
    { type: "SOLID", color: "#ffffff", opacity: 1 },
    {
      type: "GRADIENT_LINEAR",
      opacity: 0.8,
      handles: [
        { x: 0, y: 0.5 },
        { x: 1, y: 0.5 },
        { x: 0, y: 1 },
      ],
      stops: [
        { position: 0, color: "#0000ff", opacity: 1 },
        { position: 1, color: "#ff0000", opacity: 0.5 },
      ],
    },
  ];
  const source = document("Paint CLI", [rectangle("paint", { fillPaints: paints })]);
  const created = await f.run("create", { path, document: source });
  assert.equal(created.code, 0);
  const read = await f.run("read", { path, node_id: "paint" });
  assert.deepEqual(read.value.result.node.fillPaints, paints);
  source.pages[0].children[0].fillPaints[1].stops[0].color = "#00ff00";
  const edited = await f.run("edit", {
    path,
    expected_revision: read.value.result.revision,
    document: source,
  });
  assert.equal(edited.code, 0);
  const svg = await f.run("svg", { path });
  assert.match(svg.value.result.content, /<linearGradient/u);
  assert.match(svg.value.result.content, /stop-color="#00ff00"/u);
  const html = await f.run("frontend", { path });
  assert.match(html.value.result.content, /data:image\/svg\+xml/u);
  const reopened = JSON.parse(await readFile(join(f.project, path), "utf8"));
  assert.equal(reopened.pages[0].children[0].fillPaints[1].stops[0].color, "#00ff00");
});

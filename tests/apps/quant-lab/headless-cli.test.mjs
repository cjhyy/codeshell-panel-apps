import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateDemoBars } from "../../../apps/quant-lab/app/engine.mjs";
import { main } from "../../../apps/quant-lab/app/tools/quant-lab.mjs";
import {
  createEmptyNotes,
  createNote,
  serializeNotes,
} from "../../../apps/quant-lab/app/notes.mjs";

const source = fileURLToPath(new URL("../../../apps/quant-lab", import.meta.url));
const fixtureRoot = fileURLToPath(new URL("../../../test-fixtures/quant-lab", import.meta.url));
const configuration = {
  strategy: { type: "sma-cross", fast: 20, slow: 50 },
  initialCapital: 100_000,
  feeBps: 5,
  slippageBps: 2,
  stopLossPct: 8,
};

async function snapshot(root, prefix = "") {
  const result = {};
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = join(prefix, entry.name);
    if (entry.isDirectory()) Object.assign(result, await snapshot(root, path));
    else if (entry.isFile()) result[path] = (await readFile(join(root, path))).toString("base64");
    else result[path] = "symlink";
  }
  return result;
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "quant-headless-cli-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "项目 with spaces $literal`"),
    selected = join(root, "selected package"),
    home = join(root, "home");
  await Promise.all([mkdir(project), mkdir(home), cp(source, selected, { recursive: true })]);
  const manifestPath = join(selected, ".codeshell-panel/panel.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.version = "9.8.7";
  await writeFile(manifestPath, JSON.stringify(manifest));
  const entry = join(selected, "app/tools/quant-lab.mjs");
  const guard = join(root, "network-guard.mjs");
  await writeFile(
    guard,
    `globalThis.fetch=()=>{throw new Error("Network forbidden in local CLI fixture")};\n`,
  );
  const invoke = (
    command,
    input,
    { expected = 0, raw = false, args = [], cwd = project, executable = entry } = {},
  ) => {
    const child = spawnSync(
      process.execPath,
      ["--import", guard, executable, ...(command ? [command] : []), ...args],
      {
        cwd,
        input: input === undefined ? "" : raw ? input : JSON.stringify(input),
        env: { PATH: "", HOME: home, USERPROFILE: home, LANG: "C.UTF-8" },
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 20 * 1024 * 1024,
      },
    );
    if (child.error) throw child.error;
    assert.equal(child.signal, null, child.stderr);
    assert.equal(child.status, expected, child.stdout + child.stderr);
    assert.equal(child.stderr, "", "stdout-only JSON contract must not emit diagnostics on stderr");
    assert.equal(child.stdout.trim().split("\n").length, 1, "CLI must emit exactly one JSON line");
    return JSON.parse(child.stdout);
  };
  const csv = async (count = 260, name = "data/prices.csv") => {
    const bars =
      count <= 5000
        ? generateDemoBars(count)
        : Array.from({ length: count }, (_, index) => ({
            date: new Date(Date.UTC(2020, 0, index + 1)).toISOString().slice(0, 10),
            open: 10,
            high: 12,
            low: 9,
            close: 11,
            volume: 1000,
          }));
    const text =
      "date,open,high,low,close,volume\n" +
      bars
        .map((bar) => [bar.date, bar.open, bar.high, bar.low, bar.close, bar.volume].join(","))
        .join("\n") +
      "\n";
    await mkdir(join(project, "data"), { recursive: true });
    await writeFile(join(project, name), text);
    return { bars, name };
  };
  return { root, project, selected, manifestPath, invoke, csv };
}

test("installed selected package discovers exact schemas without dependencies, credentials, network or project writes", async (t) => {
  const f = await fixture(t);
  const result = f.invoke("ops").result;
  assert.equal(
    result.package.version,
    "9.8.7",
    "use this installed package, not another checkout/version",
  );
  assert.deepEqual(result.commands, [
    "presets",
    "research",
    "dataset",
    "backtest",
    "parameter-sweep",
    "walk-forward",
    "watch",
    "portfolio",
    "notes",
    "observe",
  ]);
  assert.deepEqual(result.inputSchemas.backtest.required, ["csv", "configuration"]);
  assert.equal(result.inputSchemas.backtest.additionalProperties, false);
  assert.equal(result.inputExamples.backtest.configuration.strategy.type, "sma-cross");
  assert.equal(result.aliases.holdings, "portfolio");
  assert.equal(result.readOnly, false);
  assert.ok(result.readOnlyCommands.includes("research"));
  assert.deepEqual(f.invoke("--help").result, result);
  const alias = join(f.root, "quant-command.mjs");
  await symlink(join(f.selected, "app/tools/quant-lab.mjs"), alias);
  assert.deepEqual(
    f.invoke("ops", undefined, { executable: alias }).result,
    result,
    "a terminal command symlink must execute the installed entry",
  );
  assert.deepEqual(await readdir(f.project), []);
  const skill = await readFile(join(f.selected, "agent/skills/project-runtime/SKILL.md"), "utf8");
  assert.match(skill, /app\/tools\/quant-lab\.mjs/);
  await writeFile(f.manifestPath, '{"id":"another-package","version":"1.0.0"}');
  assert.equal(f.invoke("ops", undefined, { expected: 1 }).error.code, "PACKAGE_UNAVAILABLE");
});

test("real CSV diagnosis and backtests preserve frozen engine results and make series explicit", async (t) => {
  const f = await fixture(t);
  const { bars, name } = await f.csv();
  const before = await snapshot(f.project);
  const dataset = f.invoke("analyze", { csv: name }).result;
  assert.equal(dataset.bars, 260);
  assert.equal(dataset.from, bars[0].date);
  assert.equal(dataset.to, bars.at(-1).date);
  assert.match(dataset.fingerprint, /^fnv1a32:/);
  assert.deepEqual(f.invoke("dataset/analyze", { csv: name }).result, dataset);
  const run = f.invoke("backtest", { csv: name, configuration }).result;
  assert.equal(run.engine.version, "1.3.0");
  assert.deepEqual(run.dataset, dataset);
  assert.deepEqual(
    run.configuration,
    configuration,
    "retain the actual supplied research assumptions",
  );
  assert.equal(run.research.metrics.finalEquity.toFixed(6), "156927.753986");
  assert.equal(run.research.metrics.sharpe.toFixed(6), "3.330226");
  assert.equal(run.research.trades.length, 2);
  for (const key of ["bars", "equity", "benchmark", "indicators"])
    assert.equal(Object.hasOwn(run.research, key), false);
  const full = f.invoke("backtest", { csv: name, configuration, includeSeries: true }).result
    .research;
  assert.equal(full.equity.length, 260);
  assert.equal(full.bars.length, 260);
  assert.equal(full.benchmark.length, 260);
  assert.deepEqual(full.metrics, run.research.metrics);
  assert.deepEqual(
    await snapshot(f.project),
    before,
    "research commands never persist strategy/results",
  );
});

test("parameter search and walk-forward execute the deterministic engines, reporting rejected combinations", async (t) => {
  const f = await fixture(t);
  const { name } = await f.csv(900);
  const config = { ...configuration, strategy: { type: "sma-cross" } };
  const sweep = f.invoke("parameter-sweep", {
    csv: name,
    configuration: config,
    ranges: { fast: [5, 10, 60], slow: [30, 50] },
  }).result.research;
  assert.equal(sweep.evaluated, 6);
  assert.equal(sweep.usable, 4);
  assert.equal(sweep.results.filter((row) => !row.ok).length, 2);
  assert(sweep.best && Number.isFinite(sweep.best.metrics.sharpe));
  const walk = f.invoke("walk-forward", {
    csv: name,
    configuration: config,
    ranges: { fast: [10, 20], slow: [50, 100] },
    options: { inSampleBars: 400, outOfSampleBars: 100 },
  }).result.research;
  assert.equal(walk.usableFolds, 5);
  assert.equal(walk.failedFolds, 0);
  assert(walk.folds.every((fold) => fold.from < fold.to));
  assert(Number.isFinite(walk.pooledOutOfSampleSharpe));
});

test("watch checks are deterministic and do not send notifications or create worker state", async (t) => {
  const f = await fixture(t);
  const { bars, name } = await f.csv();
  const before = await snapshot(f.project);
  const result = f.invoke("watch", {
    csv: name,
    item: { symbol: "SH600519", rule: { type: "price-below", price: 1_000_000 } },
  }).result;
  assert.equal(result.verdict.triggered, true);
  assert.equal(result.verdict.asOf, bars.at(-1).date);
  assert.equal(result.verdict.close, bars.at(-1).close);
  const compound = f.invoke("watch", {
    csv: name,
    item: {
      symbol: "SH600519",
      rule: {
        type: "compound",
        operator: "and",
        conditions: [
          { type: "price-below", price: 1_000_000 },
          { type: "price-below", price: 0.01 },
        ],
      },
    },
  }).result.verdict;
  assert.equal(compound.triggered, false);
  assert.deepEqual(
    compound.conditions.map((row) => row.triggered),
    [true, false],
  );
  assert.deepEqual(await snapshot(f.project), before);
});

test("read-only portfolio help names the local holdings ledger and explains the empty request", async t => {
  const f = await fixture(t);
  const { inputSchemas, inputExamples, readOnlyCommands, aliases } = f.invoke("ops").result;
  const schema = inputSchemas.portfolio;
  assert.ok(readOnlyCommands.includes("portfolio"));
  assert.equal(aliases.holdings, "portfolio");
  assert.equal(aliases["portfolio/holdings"], "portfolio");
  assert.match(schema.description, /持仓/u);
  assert.match(schema.description, /账本.*portfolio\/transactions\.json/u);
  assert.match(schema.description, /--input-file.*ledger/u);
  assert.match(schema.description, /不.*行情/u);
  assert.deepEqual(inputExamples.portfolio, {});
  const missing = f.invoke("portfolio", inputExamples.portfolio, { expected: 2 });
  assert.equal(missing.error.code, "FILE_NOT_FOUND");
  assert.ok(schema.description.includes(missing.error.code));
  assert.deepEqual(await readdir(f.project), []);
  const ledger = JSON.stringify({
    format: "codeshell.portfolio-transactions", version: 1, baseCurrency: "CNY",
    accounts: [], instruments: [], transactions: [],
  });
  await mkdir(join(f.project, "portfolio"));
  await writeFile(join(f.project, "portfolio/transactions.json"), ledger);
  await writeFile(join(f.project, "archive.json"), ledger);
  await writeFile(join(f.project, "request.json"), JSON.stringify({ ledger: "archive.json" }));
  const before = await snapshot(f.project);
  const result = f.invoke("portfolio", inputExamples.portfolio).result;
  assert.equal(result.path, "portfolio/transactions.json");
  assert.deepEqual(result.holdings.positionsByAccount, []);
  const custom = f.invoke("holdings", undefined, { args: ["--input-file", "request.json"] }).result;
  assert.deepEqual(custom, { ...result, path: "archive.json" });
  assert.deepEqual(await snapshot(f.project), before);
});

test("holdings read the authoritative ledger and notes resolve links only with supplied context", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.project, "portfolio"));
  await cp(
    join(fixtureRoot, "g1-transactions.json"),
    join(f.project, "portfolio/transactions.json"),
  );
  const document = createEmptyNotes("2026-10-01T00:00:00Z");
  document.entries.push(
    createNote(
      {
        title: "记录已有交易",
        body: "来源保留",
        tags: ["复盘"],
        links: [{ type: "transaction", transactionId: "t1" }],
      },
      { id: "note-test", now: document.updatedAt },
    ),
  );
  await writeFile(join(f.project, "portfolio/journal.json"), serializeNotes(document));
  const before = await snapshot(f.project);
  const holdings = f.invoke("holdings").result;
  assert.equal(holdings.accounts.length, 2);
  assert.equal(holdings.holdings.cashByAccount["cn-main"].CNY, "49778.10");
  const position = holdings.holdings.positionsByAccount.find(
    (row) => row.instrumentId === "xshg-600519",
  );
  assert.equal(position.quantity, "300");
  assert.equal(position.costBasisLocal, "30003.60");
  assert.equal(
    Object.hasOwn(position, "unrealizedPnlLocal"),
    false,
    "ledger-only commands cannot invent current prices",
  );
  assert.deepEqual(f.invoke("portfolio/holdings", {}).result, holdings);
  const notes = f.invoke("notes").result;
  assert.equal(notes.document.entries[0].title, "记录已有交易");
  assert.equal(notes.timeline[0].currentStatus, "orphan");
  const linked = f.invoke("notes", { ledger: "portfolio/transactions.json" }).result;
  assert.equal(linked.timeline.find((row) => row.type === "note").currentStatus, "current");
  assert(linked.timeline.some((row) => row.type === "transaction" && row.id === "t1"));
  assert.deepEqual(
    await snapshot(f.project),
    before,
    "reading must not write a holdings cache or revise journal",
  );
});

test("notes --summary pages only titles and IDs from the selected project, without changing full notes", async t => {
  const f = await fixture(t);
  const project = f.project;
  const cwd = join(f.root, "other project");
  const document = createEmptyNotes("2026-10-01T00:00:00Z");
  // The oldest note was edited at the same time the newest one was added.
  for (let i = 0; i < 11; i++) {
    document.entries.push(createNote(
      { title: `虚构研究 ${i}`, body: "PRIVATE_BODY".repeat(100), tags: ["PRIVATE_TAG"], links: [] },
      {
        id: `note-${i}`,
        createdAt: new Date(Date.parse(document.updatedAt) + i * 1000).toISOString(),
        now: new Date(Date.parse(document.updatedAt) + (i === 0 ? 10 : i) * 1000).toISOString(),
      },
    ));
  }
  await mkdir(join(project, "portfolio"));
  await mkdir(join(cwd, "portfolio"), { recursive: true });
  await writeFile(join(project, "portfolio/journal.json"), serializeNotes(document));
  await writeFile(join(cwd, "portfolio/journal.json"), serializeNotes(createEmptyNotes(document.updatedAt)));
  await writeFile(join(project, "request.json"), JSON.stringify({ path: "portfolio/journal.json" }));
  const before = [await snapshot(project), await snapshot(cwd)];
  const read = (...args) => f.invoke("notes", undefined, { cwd, args: ["--project", project, ...args] });
  const full = read();
  const first = read("--summary");
  assert.deepEqual(first.package, full.package);
  assert.equal(first.command, "notes");
  assert.equal(full.result.document.entries[0].body, document.entries[0].body);
  const entries = [0, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]
    .map(i => ({ id: `note-${i}`, title: `虚构研究 ${i}` }));
  assert.deepEqual(first.result, {
    path: "portfolio/journal.json", page: 1, pageSize: 5, total: 11, totalPages: 3,
    entries: entries.slice(0, 5),
  });
  const second = read("--page", "2", "--summary", "--input-file", "request.json").result;
  const last = read("--summary", "--page", "3").result;
  assert.deepEqual([second.page, last.page], [2, 3]);
  assert.deepEqual([...first.result.entries, ...second.entries, ...last.entries], entries);
  assert.deepEqual(f.invoke("notes", {}, { cwd, args: ["--summary"] }).result, {
    path: "portfolio/journal.json", page: 1, pageSize: 5, total: 0, totalPages: 1, entries: [],
  });
  assert.deepEqual(read(), full);
  const help = f.invoke("ops").result.inputSchemas.notes.description;
  assert.match(help, /notes --summary.*--page.*totalPages/u);
  assert.deepEqual([await snapshot(project), await snapshot(cwd)], before);
});

test("notes --summary explains missing journals without creating them or confusing failed reads with zero notes", async t => {
  const f = await fixture(t);
  const read = (expected = 0) => f.invoke("notes", undefined, { args: ["--summary"], expected });
  const help = f.invoke("ops").result.inputSchemas.notes.description;
  assert.match(help, /FILE_NOT_FOUND.*不会创建.*total\s*=\s*0/u);
  const portfolio = join(f.project, "portfolio");
  const journal = join(portfolio, "journal.json");
  for (const directory of [f.project, portfolio]) {
    if (directory === portfolio) await mkdir(directory);
    const missing = read(2);
    assert.deepEqual(Object.keys(missing).sort(), ["error", "ok"]);
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, "FILE_NOT_FOUND");
    assert.match(missing.error.message, /portfolio\/journal\.json.*不会创建.*保存第一条/u);
    assert.deepEqual(await readdir(directory), []);
  }
  const custom = f.invoke("notes", { path: "PRIVATE_MARKER.json" }, { args: ["--summary"], expected: 2 });
  assert.equal(custom.error.code, "FILE_NOT_FOUND");
  assert.match(custom.error.message, /input\.path/u);
  assert.doesNotMatch(custom.error.message, /PRIVATE_|保存第一条/u);
  const raw = '{"PRIVATE_MARKER":';
  await writeFile(journal, raw);
  const damaged = read(2);
  assert.equal(damaged.error.code, "INVALID_INPUT");
  assert.match(damaged.error.message, /笔记格式.*invalid-json.*\$notes/u);
  assert.doesNotMatch(damaged.error.message, /PRIVATE_|保存第一条/u);
  assert.equal(Object.hasOwn(damaged, "result"), false);
  assert.equal(await readFile(journal, "utf8"), raw);
  const empty = serializeNotes(createEmptyNotes("2026-10-01T00:00:00Z"));
  await writeFile(journal, empty);
  if (process.platform !== "win32" && process.getuid() !== 0) {
    await chmod(journal, 0);
    try {
      const denied = read(1);
      assert.match(denied.error.code, /^(EACCES|EPERM)$/u);
      assert.match(denied.error.message, /读取权限/u);
      assert.doesNotMatch(denied.error.message, /保存第一条/u);
      assert.equal(Object.hasOwn(denied, "result"), false);
    } finally {
      await chmod(journal, 0o600);
    }
  }
  assert.deepEqual(read().result, {
    path: "portfolio/journal.json", page: 1, pageSize: 5, total: 0, totalPages: 1, entries: [],
  });
  assert.equal(await readFile(journal, "utf8"), empty);
});

test("notes --id selects just one exact record without leaking other notes or falling back to full output", async t => {
  const f = await fixture(t);
  const doc = createEmptyNotes("2026-10-01T00:00:00Z");
  const ids = ["cli.1", "CLI.1", "a".repeat(96)];
  for (const [index, id] of ids.entries()) {
    doc.entries.push(createNote({
      title: '同名 "引号" #提示', body: "PRIVATE_BODY_" + index, tags: ["PRIVATE_TAG_" + index], links: [],
    }, { id, now: doc.updatedAt }));
  }
  await mkdir(join(f.project, "portfolio"));
  await writeFile(join(f.project, "portfolio/journal.json"), serializeNotes(doc));
  const path = "portfolio/归档 #提示.json";
  const archive = createEmptyNotes(doc.updatedAt);
  archive.entries.push(createNote({ title: "其他归档", body: "仅此归档", tags: [], links: [] },
    { id: ids[0], now: doc.updatedAt }));
  await writeFile(join(f.project, path), serializeNotes(archive));
  await writeFile(join(f.project, "选择 #提示.json"), JSON.stringify({ path }));
  const before = await snapshot(f.project);
  for (const [index, id] of ids.entries()) {
    const receipt = f.invoke("notes", {}, { args: ["--id", id] });
    assert.deepEqual(receipt.result, { path: "portfolio/journal.json", note: doc.entries[index] });
  }
  const selected = f.invoke("notes", undefined, {
    cwd: f.root, args: ["--project", f.project, "--id", "cli.1", "--input-file", "选择 #提示.json"],
  });
  assert.deepEqual(selected.result, { path, note: archive.entries[0] });
  const missing = f.invoke("notes", {}, { args: ["--id", "cli"], expected: 2 });
  assert.equal(missing.error.code, "NOTE_NOT_FOUND");
  assert.equal(missing.result, undefined);
  assert.equal(f.invoke("ops", {}, { args: ["--id", "cli.1"], expected: 2 }).error.code, "INVALID_ARGUMENT");
  for (const args of [["--id"], ["--id", "cli.1", "--id", "CLI.1"],
    ["--id", ids[2] + "A"], ["--id", "cli.1 #PRIVATE_MARKER"], ["--id", "cli.1", "--summary"],
    ["--summary", "--id", "cli.1"], ["--id", "cli.1", "--page", "1"]]) {
    const receipt = f.invoke("notes", {}, { args, expected: 2 });
    assert.equal(receipt.error.code, "INVALID_ARGUMENT");
    assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE_|同名/u);
  }
  const ledger = f.invoke("notes", { ledger: "unused.json" }, { args: ["--id", "cli.1"], expected: 2 });
  assert.equal(ledger.error.code, "INVALID_INPUT");
  assert.match(f.invoke("ops").result.inputSchemas.notes.description, /notes --id/u);
  assert.deepEqual(await snapshot(f.project), before);
});

test("notes --id retries missing and invalid journals in the same process without mixing projects", async t => {
  const root = await mkdtemp(join(tmpdir(), "quant-note-id-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const a = join(root, "PRIVATE_A"), b = join(root, "PRIVATE_B");
  const path = "PRIVATE_FOLDER/journal.json";
  const journal = body => {
    const doc = createEmptyNotes("2026-10-01T00:00:00Z");
    for (const id of ["other", "beta"])
      doc.entries.push(createNote({ title: "同名", body: id === "beta" ? body : "PRIVATE_BODY", tags: [], links: [] },
        { id, now: doc.updatedAt }));
    return doc;
  };
  for (const project of [a, b]) {
    await mkdir(project);
    await writeFile(join(project, "request.json"), JSON.stringify({ path }));
  }
  const read = (project, id) => main(["notes", "--id", id, "--project", project, "--input-file", "request.json"]);
  const reject = async (id, code) => {
    const before = await snapshot(root);
    await assert.rejects(read(a, id), error => {
      assert.equal(error.code, code);
      assert.doesNotMatch(error.message, /PRIVATE_|同名/u);
      assert.ok(!error.message.includes(root));
      return true;
    });
    assert.deepEqual(await snapshot(root), before);
  };
  await reject("beta", "FILE_NOT_FOUND");
  for (const project of [a, b]) await mkdir(join(project, "PRIVATE_FOLDER"));
  await reject("beta", "FILE_NOT_FOUND");
  const broken = journal("甲");
  broken.entries[0]["PRIVATE_KEY.more"] = "PRIVATE_VALUE";
  await writeFile(join(a, path), JSON.stringify(broken));
  await reject("beta", "INVALID_INPUT");
  const first = journal("甲"), second = journal("乙");
  await writeFile(join(a, path), serializeNotes(first));
  await writeFile(join(b, path), serializeNotes(second));
  const before = await snapshot(root);
  assert.deepEqual((await read(a, "beta")).result, { path, note: first.entries[1] });
  await reject("PRIVATE_MISSING_ID", "NOTE_NOT_FOUND");
  assert.deepEqual((await read(b, "beta")).result, { path, note: second.entries[1] });
  assert.deepEqual((await read(a, "beta")).result, { path, note: first.entries[1] });
  assert.deepEqual(await snapshot(root), before);
});

test("notes reject malformed Unicode paths without opening the replacement-character file", async t => {
  const f = await fixture(t);
  const path = "归档📚\ufffd.json", request = "请求📚\ufffd.json";
  const doc = createEmptyNotes("2026-10-01T00:00:00Z");
  const note = createNote({ title: "合成标题📚\ufffd", body: "PRIVATE_BODY", tags: [], links: [] },
    { id: "beta", now: doc.updatedAt });
  doc.entries.push(note);
  await writeFile(join(f.project, path), serializeNotes(doc).replace("📚\ufffd", "\\ud83d\\udcda\\ufffd"));
  await writeFile(join(f.project, request), '{"path":"归档\\ud83d\\udcda\\ufffd.json"}');
  const malformed = [["high.json", "\ud800"], ["low.json", "\udfff"]];
  for (const [file, unit] of malformed)
    await writeFile(join(f.project, file), JSON.stringify({ path: path.replace("\ufffd", unit) }));
  const before = await snapshot(f.project);
  const read = (flags, file) => main(["notes", ...flags, "--project", f.project, "--input-file", file]);
  for (const flags of [["--id", "beta"], ["--summary"]]) {
    for (const [file, unit] of malformed) {
      for (const [name, location] of [[file, /input\.path/u], [request.replace("\ufffd", unit), /--input-file/u]]) {
        await assert.rejects(read(flags, name), error => {
          assert.equal(error.code, "INVALID_PATH");
          assert.match(error.message, location);
          assert.doesNotMatch(error.message, /归档|请求|合成标题|PRIVATE_BODY/u);
          return true;
        });
      }
    }
  }
  const bad = f.invoke("notes", { path: path.replace("\ufffd", "\ud800") }, { args: ["--id", "beta"], expected: 2 });
  assert.equal(bad.error.code, "INVALID_PATH");
  assert.doesNotMatch(JSON.stringify(bad), /归档|请求|合成标题|PRIVATE_BODY/u);
  assert.deepEqual((await read(["--id", "beta"], request)).result, { path, note });
  const summary = f.invoke("notes", { path }, { args: ["--summary"] });
  assert.deepEqual(summary.result.entries, [{ id: note.id, title: note.title }]);
  assert.deepEqual(await snapshot(f.project), before);
});

test("notes reject damaged UTF-8 in stdin, request files and journals before replacement", async t => {
  const f = await fixture(t);
  const path = "归档\ufffd.json";
  const doc = createEmptyNotes("2026-10-01T00:00:00Z");
  doc.entries.push(createNote({ title: "合成标题\ufffd", body: "PRIVATE_BODY", tags: [], links: [] },
    { id: "beta", now: doc.updatedAt }));
  // A permissive decoder would silently recreate the valid path or title,
  // including a matching journal fingerprint, from this single invalid byte.
  const corrupt = text => {
    const [left, right] = text.split("\ufffd");
    return Buffer.concat([Buffer.from(left), Buffer.from([0xff]), Buffer.from(right)]);
  };
  const badRequest = corrupt(JSON.stringify({ path }));
  const journal = serializeNotes(doc);
  await writeFile(join(f.project, path), journal);
  await writeFile(join(f.project, "request.json"), badRequest);
  await writeFile(join(f.project, "broken.json"), corrupt(journal));
  const before = await snapshot(f.project);
  for (const receipt of [
    f.invoke("notes", badRequest, { args: ["--summary"], raw: true, expected: 2 }),
    f.invoke("notes", undefined, { args: ["--id", "beta", "--input-file", "request.json"], expected: 2 }),
    f.invoke("notes", { path: "broken.json" }, { args: ["--summary"], expected: 2 }),
  ]) {
    assert.equal(receipt.error.code, "INVALID_INPUT");
    assert.match(receipt.error.message, /UTF-8/u);
    assert.doesNotMatch(JSON.stringify(receipt), /归档|合成标题|PRIVATE_BODY/u);
  }
  assert.deepEqual(await snapshot(f.project), before);
});

test("summary flags reject ambiguous pages and other commands before a write can run", async t => {
  const f = await fixture(t);
  await writeFile(join(f.project, "empty.json"), serializeNotes(createEmptyNotes("2026-10-01T00:00:00Z")));
  const before = await snapshot(f.project);
  const input = { path: "empty.json" };
  const reject = (args, request = input, command = "notes") =>
    f.invoke(command, request, { args, expected: 2 }).error.code;
  for (const page of ["0", "-1", "1.5", "1e0", " 1", "9007199254740992", "2"])
    assert.equal(reject(["--summary", "--page", page]), "INVALID_ARGUMENT", page);
  for (const args of [["--page", "1"], ["--summary", "--page"], ["--summary", "--summary"],
    ["--summary", "--page", "1", "--page", "1"]])
    assert.equal(reject(args), "INVALID_ARGUMENT");
  assert.equal(reject(["--summary"], { ledger: "unused.json" }), "INVALID_INPUT");
  assert.equal(reject(["--summary"], { path: "../other.json" }), "INVALID_PATH");
  assert.equal(reject(["--summary"], {}, "presets"), "INVALID_ARGUMENT");
  assert.equal(reject(["--summary"], {
    action: "plan", runId: "must-not-run", task: { csv: "prices.csv", preset: "trend-sma" },
  }, "observe"), "INVALID_ARGUMENT");
  assert.deepEqual(await snapshot(f.project), before);
});

test("explicit project selects both request and data without reading or changing another working directory", async t => {
  const f = await fixture(t);
  const { name } = await f.csv(275);
  const cwd = join(f.root, "second project");
  for (const [project, label] of [[f.project, "selected"], [cwd, "decoy"]]) {
    await mkdir(join(project, "portfolio"), { recursive: true });
    await writeFile(join(project, "request.json"), JSON.stringify({ csv: label === "selected" ? name : "decoy.csv" }));
    const notes = createEmptyNotes("2026-10-01T00:00:00Z");
    notes.entries.push(createNote({ title: label, body: "虚构记录", tags: [], links: [] }, { id: "note-test", now: notes.updatedAt }));
    await writeFile(join(project, "portfolio/journal.json"), serializeNotes(notes));
  }
  await mkdir(join(cwd, "data"));
  await writeFile(join(cwd, name), "invalid decoy");
  const before = await snapshot(f.root);
  const options = { cwd, args: ["--project", f.project] };
  const dataset = f.invoke("dataset", undefined, { cwd, args: [...options.args, "--input-file", "request.json"] }).result;
  assert.equal(dataset.bars, 275);
  assert.deepEqual(f.invoke("backtest", { csv: name, configuration }, options).result.dataset, dataset);
  assert.ok(f.invoke("presets", {}, options).result.presets.some(item => item.id === "trend-sma"));
  assert.equal(f.invoke("notes", undefined, options).result.document.entries[0].title, "selected");
  assert.equal(f.invoke("notes", undefined, { cwd }).result.document.entries[0].title, "decoy");
  assert.deepEqual(await snapshot(f.root), before);
});

test("an explicit empty request cannot silently select default notes", async t => {
  const f = await fixture(t);
  await mkdir(join(f.project, "portfolio"));
  await writeFile(join(f.project, "portfolio/journal.json"), serializeNotes(createEmptyNotes("2026-10-01T00:00:00Z")));
  await writeFile(join(f.project, "request.json"), " \n");
  assert.equal(f.invoke("notes", undefined, {
    expected: 2, args: ["--input-file", "request.json"],
  }).error.code, "INVALID_INPUT");
});

test("read-only CLI errors locate bad inputs without quoting private keys, paths or arguments", async t => {
  const f = await fixture(t);
  const marker = "PRIVATE_MARKER";
  const request = join(f.project, "request.json");
  const args = ["--summary", "--input-file", "request.json"];
  const reject = (command, options, code, location) => {
    const receipt = f.invoke(command, undefined, { args: options, expected: 2 });
    assert.equal(receipt.ok, false);
    assert.equal(receipt.error.code, code);
    assert.equal(Object.hasOwn(receipt, "result"), false);
    assert.ok(!JSON.stringify(receipt).includes(marker));
    assert.ok(!receipt.error.message.includes(f.project));
    assert.match(receipt.error.message, location);
  };
  await writeFile(request, JSON.stringify({ [marker]: "unknown" }));
  reject("notes", args, "INVALID_INPUT", /input.*unknown field/u);
  await writeFile(request, JSON.stringify({ item: { rule: { [marker]: true } } }));
  reject("watch", args.slice(1), "INVALID_INPUT", /input\.item\.rule/u);
  await writeFile(request, JSON.stringify({ path: `${marker}.json` }));
  reject("notes", args, "FILE_NOT_FOUND", /input\.path/u);
  reject("notes", ["--input-file", `${marker}.json`], "FILE_NOT_FOUND", /--input-file/u);
  reject("notes", ["--summary", `--invalid=${marker}`], "INVALID_ARGUMENT", /argument 3/iu);
  reject("notes", [marker], "INVALID_ARGUMENT", /argument 2/iu);
  await writeFile(request, JSON.stringify({ ledger: "ledger.json" }));
  await writeFile(join(f.project, "ledger.json"), JSON.stringify({
    format: "codeshell.portfolio-transactions", version: 1, baseCurrency: "CNY",
    accounts: [{ [marker]: true }], instruments: [], transactions: [],
  }));
  await mkdir(join(f.project, "portfolio"));
  await writeFile(join(f.project, "portfolio/journal.json"), serializeNotes(createEmptyNotes("2026-10-01T00:00:00Z")));
  reject("notes", args.slice(1), "INVALID_INPUT", /accounts\[0\].*unknown field/u);
});

test("a malformed journal or request never looks empty and the same CLI instance can retry safely", async t => {
  const f = await fixture(t);
  const marker = "PRIVATE_MARKER";
  const request = join(f.project, "request.json");
  const path = join(f.project, "journal.json");
  const read = () => main(["notes", "--summary", "--project", f.project, "--input-file", "request.json"]);
  const reject = async location => {
    const before = await snapshot(f.project);
    await assert.rejects(read(), error => {
      assert.equal(error.code, "INVALID_INPUT");
      assert.ok(!error.message.includes(marker));
      assert.match(error.message, location);
      return true;
    });
    assert.deepEqual(await snapshot(f.project), before);
  };
  await writeFile(request, `{"path":${marker}}`);
  await reject(/JSON/u);
  await writeFile(request, JSON.stringify({ path: marker.repeat(23) + ".json" }));
  await assert.rejects(read(), error => {
    // A filesystem may reject this component before the existence check.
    assert.ok(["ENAMETOOLONG", "FILE_NOT_FOUND", "EINVAL"].includes(error.code));
    assert.match(error.message, /input\.path/u);
    assert.ok(!error.message.includes(marker) && !error.message.includes(f.project));
    return true;
  });
  await writeFile(request, '{"path":"journal.json"}');
  await writeFile(path, `{"entries":[${marker}]}`);
  await reject(/invalid-json.*\$notes/u);
  const doc = createEmptyNotes("2026-10-01T00:00:00Z");
  const note = createNote({ title: "本地样本", body: marker, tags: [],
    links: [{ type: "transaction", transactionId: "sample" }] }, { id: "note-1", now: doc.updatedAt });
  doc.entries.push(note);
  for (const [object, location] of [[doc, /\$notes/u], [note, /\$notes\.entries\[0\]/u],
    [note.links[0], /\$notes\.entries\[0\]\.links\[0\]/u]]) {
    const key = `field.${marker}\nprivate`;
    object[key] = true;
    await writeFile(path, JSON.stringify(doc));
    await reject(location);
    delete object[key];
  }
  await writeFile(path, JSON.stringify({ ...doc, entries: [{ ...note, title: marker }] }));
  await reject(/fingerprint-mismatch.*entries\[0\]\.fingerprint/u);
  await writeFile(path, serializeNotes(doc));
  assert.deepEqual((await read()).result.entries, [{ id: "note-1", title: "本地样本" }]);
  await writeFile(path, serializeNotes(createEmptyNotes(doc.updatedAt)));
  assert.equal((await read()).result.total, 0);
});

test("project paths use the same portable filename rules as the panel", async t => {
  const f = await fixture(t);
  for (const csv of ["NODE_MODULES/data.csv", "data/AUX.csv", "trailing./test.csv", "trailing /test.csv"]) {
    assert.equal(f.invoke("dataset", { csv }, { expected: 2 }).error.code, "INVALID_PATH", csv);
  }
  assert.equal(f.invoke("notes", { path: "nul.json" }, { expected: 2 }).error.code, "INVALID_PATH");
  assert.equal(f.invoke("presets", undefined, {
    args: ["--input-file", "Node_Modules/request.json"], expected: 2,
  }).error.code, "INVALID_PATH");
});

test("JSON and path rejection remains structured, bounded, and free of writes", async (t) => {
  const f = await fixture(t);
  const { name } = await f.csv();
  const reject = (command, input, code, options = {}) => {
    const result = f.invoke(command, input, { expected: 2, ...options });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, code);
  };
  reject(undefined, undefined, "INVALID_ARGUMENT");
  reject("unknown", {}, "INVALID_ARGUMENT");
  reject("dataset", "{", "INVALID_INPUT", { raw: true });
  reject("dataset", "[]", "INVALID_INPUT", { raw: true });
  reject("dataset", Buffer.from([0xc3, 0x28]), "INVALID_INPUT", { raw: true });
  reject("dataset", " ".repeat(64 * 1024 + 1), "INPUT_TOO_LARGE", { raw: true });
  reject("dataset", { csv: name, executable: "untrusted" }, "INVALID_INPUT");
  reject("dataset", { csv: name }, "INVALID_ARGUMENT", {
    args: ["--project", f.project, "--project", f.project],
  });
  reject("dataset", { csv: name }, "INVALID_ARGUMENT", { args: ["--project"] });
  reject("dataset", { csv: "missing.csv" }, "FILE_NOT_FOUND");
  reject("dataset", { csv: "../outside.csv" }, "INVALID_PATH");
  reject("dataset", { csv: join(f.project, name) }, "INVALID_PATH");
  reject("dataset", { csv: ".hidden/data.csv" }, "INVALID_PATH");
  reject("dataset", { csv: "data/prices.json" }, "INVALID_PATH");
  reject(
    "backtest",
    { csv: name, configuration: { ...configuration, feeBps: "5" } },
    "INVALID_INPUT",
  );
  reject(
    "backtest",
    { csv: name, configuration: { ...configuration, tradingFromIndex: 50 } },
    "INVALID_INPUT",
  );
  reject(
    "parameter-sweep",
    { csv: name, configuration, ranges: { period: [14] } },
    "INVALID_INPUT",
  );
  reject("parameter-sweep", { csv: name, configuration, ranges: {} }, "INVALID_INPUT");
  await writeFile(join(f.project, "request.json"), JSON.stringify({ csv: name }));
  assert.equal(
    f.invoke("dataset", undefined, { args: ["--input-file", "request.json"] }).result.bars,
    260,
  );
  reject("dataset", undefined, "INVALID_PATH", { args: ["--input-file", "../request.json"] });
  await writeFile(join(f.project, "oversize.json"), " ".repeat(64 * 1024 + 1));
  reject("dataset", undefined, "INPUT_TOO_LARGE", { args: ["--input-file", "oversize.json"] });
  await writeFile(join(f.root, "outside.csv"), await readFile(join(f.project, name)));
  await symlink(join(f.root, "outside.csv"), join(f.project, "linked.csv"));
  reject("dataset", { csv: "linked.csv" }, "INVALID_PATH");
  await symlink(join(f.project, "data"), join(f.project, "alias"), "dir");
  reject("dataset", { csv: "alias/prices.csv" }, "INVALID_PATH");
  await mkdir(join(f.project, "portfolio"));
  await writeFile(join(f.project, "portfolio/journal.json"), '{"format":"wrong"}');
  reject("notes", {}, "INVALID_INPUT");
  const before = await snapshot(f.project);
  reject("dataset", undefined, "INVALID_ARGUMENT", {
    args: ["--input-file", "request.json", "--unexpected"],
  });
  assert.deepEqual(await snapshot(f.project), before);
});

test("bar count, data byte size and parameter workload have independent limits", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.project, "data"));
  await writeFile(join(f.project, "data/huge.csv"), " ".repeat(16 * 1024 * 1024 + 1));
  assert.equal(
    f.invoke("dataset", { csv: "data/huge.csv" }, { expected: 2 }).error.code,
    "INPUT_TOO_LARGE",
  );
  const { name } = await f.csv(100_000);
  assert.equal(
    f.invoke(
      "parameter-sweep",
      {
        csv: name,
        configuration,
        ranges: {
          fast: Array.from({ length: 64 }, (_, index) => index + 2),
          slow: [70, 80, 90, 100],
        },
      },
      { expected: 2 },
    ).error.code,
    "WORK_LIMIT",
  );
  await f.csv(100_001);
  assert.equal(f.invoke("dataset", { csv: name }, { expected: 2 }).error.code, "INPUT_TOO_LARGE");
});

test("focused help describes preset selection, watch rules and observation controls", async t => {
  const { default: Ajv } = await import("ajv/dist/2020.js");
  const f = await fixture(t);
  const { inputSchemas, inputExamples, input } = f.invoke("ops").result;
  const ajv = new Ajv({ strict: false });
  const research = ajv.compile(inputSchemas.research);
  const observe = ajv.compile(inputSchemas.observe);
  const watch = ajv.compile(inputSchemas.watch);
  const task = inputExamples.observe.task;
  assert.match(inputSchemas.presets.description, /research/u);
  assert.match(input, /--input-file.*stdin/u);
  assert.equal(research(inputExamples.research), true);
  assert.equal(research({ csv: "data/example.csv", configuration }), true);
  assert.equal(observe(inputExamples.observe), true);
  assert.equal(watch(inputExamples.watch), true);
  const simple = { type: "price-below", price: 10 };
  const combined = { type: "compound", operator: "and", conditions: [simple, { type: "rsi-oversold" }] };
  const checkRule = rule => watch({ csv: task.csv, item: { symbol: "TEST", rule } });
  assert.equal(checkRule(combined), true);
  assert.equal(checkRule({ type: "price-below" }), false);
  assert.equal(checkRule({ type: "compound" }), false);
  assert.equal(checkRule({ ...combined, conditions: [simple, { type: "compound" }] }), false);
  for (const action of ["tick", "status", "stop"])
    assert.equal(observe({ action, runId: "run-1" }), true);
  for (const request of [
    {}, { demo: true }, { preset: "trend-sma" }, { ...task, demo: false },
    { ...task, demo: true }, { ...task, configuration }, { ...task, ranges: { fast: [5] } },
  ]) assert.equal(research(request), false, JSON.stringify(request));
  for (const request of [
    { action: "plan", runId: "run-1" },
    { action: "plan", runId: "run-1", task: { csv: task.csv } },
    { action: "plan", runId: "run-1", task: { ...task, ranges: { fast: [5] } } },
    { action: "status", runId: "run-1", task },
    { action: "tick", runId: "run-1", intervalSeconds: 2 },
    { action: "stop", runId: "invalid id" },
  ]) assert.equal(observe(request), false, JSON.stringify(request));
  const sample = f.invoke("research", { ...inputExamples.research, format: "markdown" });
  assert.equal(sample.result.data.synthetic, true);
  assert.equal(typeof sample.result.markdown, "string");
  assert.match(inputSchemas.research.properties.format.description, /result\.markdown/u);
  assert.deepEqual(await readdir(f.project), []);
});

test("installed research is offline/read-only and rejects ambiguous input and unsafe metadata", async t => {
  const f = await fixture(t), before = await snapshot(f.project);
  assert.equal(f.invoke("presets").result.presets.length, 3);
  const demo = f.invoke("research", { demo: true, preset: "trend-sma" }).result;
  assert.equal(demo.data.synthetic, true); assert.match(demo.markdown, /非真实行情/);
  assert.equal(demo.outOfSample.ran, false);
  assert.deepEqual(await snapshot(f.project), before);
  f.invoke("research", { demo: true, csv: "data/prices.csv", preset: "trend-sma" }, { expected: 2 });
  f.invoke("research", { demo: true, preset: "trend-sma", configuration }, { expected: 2 });
  f.invoke("research", { demo: true, preset: "trend-sma", ranges: { fast: [2] } }, { expected: 2 });
  const { name } = await f.csv();
  const inventory = await snapshot(f.project);
  const report = f.invoke("research", { csv: name, preset: "trend-sma" }).result;
  assert.equal(report.data.source, "未知"); assert.equal(report.data.synthetic, false);
  assert.deepEqual(await snapshot(f.project), inventory);
  await writeFile(join(f.project, "data/prices.meta.json"), "{bad");
  assert.equal(f.invoke("research", { csv: name, preset: "trend-sma" }, { expected: 2 }).error.code, "INVALID_INPUT");
  await rm(join(f.project, "data/prices.meta.json"));
  await symlink(join(f.root, "outside.json"), join(f.project, "data/prices.meta.json"));
  await writeFile(join(f.root, "outside.json"), "{}");
  assert.equal(f.invoke("research", { csv: name, preset: "trend-sma" }, { expected: 2 }).error.code, "INVALID_PATH");
  f.invoke("research", { csv: "../outside.csv", preset: "trend-sma" }, { expected: 2 });
});

test("installed observation is one-shot and existing-CSV only, while research enforces total OOS work", async t => {
  const f = await fixture(t), { name, bars } = await f.csv(760);
  const before = await readFile(join(f.project, name), "utf8");
  const task = { csv: name, preset: "trend-sma" };
  assert.equal(f.invoke("observe", { action: "plan", runId: "quant-existing", task, maxTicks: 2 }).result.plan.app, "quant-lab");
  assert.equal(f.invoke("observe", { action: "tick", runId: "quant-existing" }).result.state.ticks, 1);
  const inventory = await snapshot(f.project);
  assert.equal(f.invoke("observe", { action: "status", runId: "quant-existing" }).result.effectiveStatus, "idle");
  assert.deepEqual(await snapshot(f.project), inventory);
  f.invoke("observe", { action: "stop", runId: "quant-existing" });
  assert.equal(f.invoke("observe", { action: "tick", runId: "quant-existing" }).result.state.status, "stopped");
  assert.equal(await readFile(join(f.project, name), "utf8"), before);
  f.invoke("observe", { action: "plan", runId: "bad-demo", task: { demo: true, preset: "trend-sma" } }, { expected: 2 });
  assert.equal(f.invoke("research", { csv: name, configuration: { ...configuration, strategy: { type: "sma-cross", fast: 5, slow: 10 } }, ranges: { fast: Array(64).fill(5), slow: Array(64).fill(10) }, options: { inSampleBars: 100, outOfSampleBars: 10 } }, { expected: 2 }).error.code, "WORK_LIMIT");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { generateDemoBars } from "../../../apps/quant-lab/app/engine.mjs";
import { runQuantLab } from "../../../apps/quant-lab/app/tools/quant-lab.mjs";

const root = fileURLToPath(new URL("../../../apps/quant-lab/app/", import.meta.url));
const manifest = JSON.parse(await readFile(new URL("../../../apps/quant-lab/.codeshell-panel/panel.json", import.meta.url)));

async function fixture(t, { offline = false, visible = false, deferInitial = false, width = 390, holdModuleRestore, scoped = false, markets = {} } = {}) {
  let browser;
  const server = createServer(async (request, response) => {
    const path = resolve(root, `.${new URL(request.url, "http://test").pathname}`);
    if (!path.startsWith(root)) return response.writeHead(403).end();
    let content;
    try {
      content = await readFile(path);
    } catch { return response.writeHead(404).end(); }
    response.writeHead(200, { "content-type": { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css" }[extname(path)] ?? "application/octet-stream" }).end(content);
  });
  t.after(async () => {
    const failures = [];
    try { await browser?.close(); } catch (error) { failures.push(error); }
    server.closeAllConnections();
    try {
      await new Promise((done, reject) => server.close(error =>
        error && error.code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : done()));
    } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, "Quant UI fixture cleanup failed");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true, isMobile: true });
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await context.newPage(), errors = [], calls = [], projects = new Map();
  if (visible) t.after(() => assert.equal(calls.some(call => call.method === "process.spawn"), false,
    "foreground editing must not start a collector"));
  page.setDefaultTimeout(10000);
  page.on("pageerror", error => errors.push(error.message));
  let revision = 0, holdWrite, holdRead;
  let releaseModule, moduleStarted, moduleHeld = false;
  const moduleReady = new Promise(resolve => { moduleStarted = resolve; });
  const moduleResponse = new Promise(resolve => { releaseModule = resolve; });
  const project = id => {
    if (!projects.has(id)) projects.set(id, new Map());
    return projects.get(id);
  };
  if (!offline) {
    await page.exposeFunction("testHost", async (binding, method, params = {}) => {
      calls.push({ ...binding, method, params });
      const records = project(binding.project);
      // Foreground edits can persist, but each synthetic project stays offline.
      if (visible && params.key?.startsWith("selectionAutoRefresh.") && !records.has(params.key)) records.set(params.key, {
        value: { format: "quant.selection-refresh/1", enabled: false }, revision: `sha256:${(++revision).toString(16).padStart(64, "0")}`,
      });
      if (params.key?.startsWith("configuration.") && !records.has(params.key)) records.set(params.key, {
        value: { workspaceRoot: "/workspace", strategy: { type: "sma-cross", fast: binding.project === "A" ? 17 : 9, slow: 50 }, future: binding.project }, revision: `sha256:${(++revision).toString(16).padStart(64, "0")}`,
      });
      const snapshot = () => records.has(params.key) ? { exists: true, ...structuredClone(records.get(params.key)) } : { exists: false, value: null, revision: null };
      if (method === "storage.getSnapshot") return snapshot();
      if (method === "storage.get" && binding.project === holdModuleRestore && params.key.startsWith("activeTab.") && !moduleHeld) {
        moduleHeld = true;
        const value = snapshot().value;
        moduleStarted();
        await moduleResponse;
        return value;
      }
      if (method === "storage.get") return snapshot().value;
      if (method === "storage.set") { records.set(params.key, { value: params.value, revision: `sha256:${(++revision).toString(16).padStart(64, "0")}` }); return null; }
      if (method === "storage.compareAndSet") {
        if (holdWrite && params.key.startsWith("configuration.")) { const held = holdWrite; holdWrite = null; held.started(); await held.pending; }
        const updated = snapshot().revision === params.expectedRevision;
        if (updated) records.set(params.key, { value: params.value, revision: `sha256:${(++revision).toString(16).padStart(64, "0")}` });
        return { updated, snapshot: snapshot() };
      }
      if (method === "workspace.info") return { root: "/workspace", name: binding.project };
      const market = markets[binding.project];
      if (market && method === "workspace.list" && params.path === "data/market") {
        return { entries: Object.keys(market.files).map(path => ({ path, kind: "file" })), truncated: market.truncated ?? false };
      }
      if (method === "workspace.list") return { entries: [], truncated: false };
      if (method === "workspace.readText") {
        if (market && params.path.startsWith("data/market/")) {
          const file = market.files[params.path];
          if (file === undefined) throw Error("ENOENT");
          return { content: typeof file === "function" ? await file() : file, modifiedAt: 1 };
        }
        if (holdRead && params.path === "data/old.csv") { const held = holdRead; holdRead = null; held.started(); return held.pending; }
        throw Error("file missing");
      }
      if (method === "automations.list" || method === "agent.task.list") return [];
      throw Error(`Fixture does not provide ${method}`);
    });
    await page.addInitScript(({ permissions, deferInitial, scoped, visible }) => {
      let binding = { project: "A", sessionId: "chat-A" }, listener;
      const projectedContext = () => ({ busy: false, visible,
        ...(permissions.includes("context.workspace") ? { cwd: "/workspace", trusted: true } : {}),
        ...(permissions.includes("context.session") && binding.sessionId ? { sessionId: binding.sessionId } : {}),
        ...(scoped ? { projectScope: { version: 1, environmentId: "fixture", projectId: binding.project, rootId: "root-" + binding.project } } : {}),
        availableMethods: ["storage.get", "storage.set", "storage.getSnapshot", "storage.compareAndSet", "workspace.info", "workspace.list", "workspace.readText"],
      });
      window.__quantLabTestHostCallLimits = { maxCalls: 10000, backgroundCalls: 10000, windowMs: 10 };
      window.codeshellPanel = {
        getContext: async () => { const captured = projectedContext(); if (deferInitial) await new Promise(resolve => { window.releaseInitial = resolve; }); return captured; },
        call: (method, params) => window.testHost({ ...binding }, method, params),
        on: (name, callback) => { if (name === "context.changed") listener = callback; },
        registerTool() {},
      };
      window.switchExecution = (sessionId, project = "A") => { binding = { sessionId, project }; listener?.(projectedContext()); };
    }, { permissions: manifest.permissions, deferInitial, scoped, visible });
  }
  await page.goto(`${origin}/index.html`);
  // Research is intentionally lazy: enter it through the real tab before
  // waiting for its configuration and demo backtest. Held restores below
  // retain their own explicit navigation/release barriers.
  if (!deferInitial && holdModuleRestore !== "A") await page.locator('[data-module-tab="research"]').tap();
  if (!deferInitial && holdModuleRestore !== "A") await page.waitForFunction(() => document.querySelector("#run-state").textContent === "已完成", null, { timeout: 10000 }).catch(error => {
    error.message += `\nInitialization errors: ${JSON.stringify(errors)}; latest calls: ${JSON.stringify(calls.slice(-8))}`;
    throw error;
  });
  const hold = kind => {
    let release, started;
    const pending = new Promise(resolve => { release = resolve; });
    const ready = new Promise(resolve => { started = resolve; });
    if (kind === "write") holdWrite = { pending, started }; else holdRead = { pending, started };
    return { release, ready };
  };
  return { page, calls, projects, errors, hold, moduleRestore: { ready: moduleReady, release: releaseModule } };
}

const configWrites = f => f.calls.filter(call => call.method === "storage.compareAndSet" && call.params.key.startsWith("configuration."));
const parameter = (page, value) => page.waitForFunction(value => document.querySelector("#fast-period").value === value && !document.querySelector("#fast-period").disabled, String(value));

test("missing fixture assets return 404 and leave subsequent browser requests usable", { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const responses = await f.page.evaluate(async () => {
    const missing = await fetch("/__fixture_missing_asset__.mjs");
    const missingBody = await missing.text();
    const existing = await fetch("/engine.mjs");
    return {
      missingStatus: missing.status,
      missingBody,
      existingStatus: existing.status,
      existingType: existing.headers.get("content-type"),
      existingBody: await existing.text(),
    };
  });
  assert.equal(responses.missingStatus, 404);
  assert.equal(responses.missingBody, "");
  assert.equal(responses.existingStatus, 200);
  assert.equal(responses.existingType, "text/javascript");
  assert.match(responses.existingBody, /export const BACKTEST_ENGINE_RELEASE/);
  assert.deepEqual(f.errors, []);
});

test("Host project identity isolates same-path same-session parameters and their retained backups", { timeout: 20000 }, async t => {
  const f = await fixture(t, { scoped: true, visible: true });
  await f.page.locator('[data-module-tab="research"]').tap();
  const pending = f.hold("write");
  await f.page.locator("#fast-period").fill("18");
  await pending.ready;
  await f.page.locator("#fast-period").fill("19");
  await f.page.evaluate(() => window.switchExecution("chat-A", "B"));
  await f.page.locator('[data-module-tab="research"]').tap();
  await parameter(f.page, 9);
  pending.release();
  await f.page.locator('[data-module-tab="research"]').tap();
  const download = f.page.waitForEvent("download");
  await f.page.locator("#backtest-storage-backup").tap();
  const backup = JSON.parse(await readFile(await (await download).path(), "utf8"));
  assert.equal(backup.fields.fastPeriod, "9");
  assert.equal(backup.projectIdentity, JSON.stringify([1, "fixture", "B", "root-B"]));
  assert.equal(backup.retainedDrafts[0].fields.fastPeriod, "19");
  assert.equal(backup.retainedDrafts[0].projectIdentity, JSON.stringify([1, "fixture", "A", "root-A"]));
  assert.equal(configWrites(f).length, 1, "queued A writes cannot enter B even when cwd and sessionId match");
  await f.page.locator("#backtest-storage-file").setInputFiles({ name: "project-A.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ format: backup.format, version: backup.version, ...backup.retainedDrafts[0] })) });
  await f.page.waitForFunction(() => document.querySelector("#toast").textContent.includes("请选择当前项目"));
  assert.equal(configWrites(f).length, 1, "a same-path backup with a different project proof cannot overwrite B");
  await f.page.evaluate(() => window.switchExecution("chat-A", "A"));
  await f.page.locator('[data-module-tab="research"]').tap();
  await parameter(f.page, 19);
  assert.match(await f.page.locator("#backtest-storage-status").textContent(), /未确认草稿/);
  assert.deepEqual(f.errors, []);
});

test("same-path execution switches detach queued writes and retain downloadable drafts without changing project storage keys", { timeout: 20000 }, async t => {
  assert.ok(manifest.permissions.includes("context.session"), "fixture must use the actual granted context projection");
  const f = await fixture(t, { visible: true });
  await f.page.locator('[data-module-tab="research"]').tap();
  const pending = f.hold("write");
  await f.page.locator("#fast-period").fill("18");
  await pending.ready;
  await f.page.locator("#fast-period").fill("19");
  await f.page.evaluate(() => window.switchExecution("chat-B", "B"));
  await f.page.locator('[data-module-tab="research"]').tap();
  await parameter(f.page, 9);
  pending.release();
  await f.page.locator('[data-module-tab="research"]').tap();
  const download = f.page.waitForEvent("download");
  await f.page.locator("#backtest-storage-backup").tap();
  const backup = JSON.parse(await readFile(await (await download).path(), "utf8"));
  assert.equal(backup.sessionId, "chat-B");
  assert.equal(backup.fields.fastPeriod, "9");
  assert.equal(backup.retainedDrafts[0].sessionId, "chat-A");
  assert.equal(backup.retainedDrafts[0].fields.fastPeriod, "19");
  await f.page.locator("#backtest-storage-draft").selectOption(JSON.stringify(["/workspace", "chat-A"]));
  const retainedDownload = f.page.waitForEvent("download");
  await f.page.locator("#backtest-storage-backup").tap();
  const retainedBackup = await readFile(await (await retainedDownload).path());
  assert.equal(JSON.parse(retainedBackup).fields.fastPeriod, "19");
  assert.equal(JSON.parse(retainedBackup).sessionId, "chat-A");
  assert.equal(configWrites(f).length, 1, "the queued second old-chat edit must never reach the new binding");
  await f.page.evaluate(() => window.switchExecution("chat-C", "A"));
  await f.page.locator('[data-module-tab="research"]').tap();
  await parameter(f.page, 18);
  assert.equal(configWrites(f).length, 1, "a new chat reopens the same committed project settings without rewriting");
  await f.page.evaluate(() => window.switchExecution("chat-A", "A"));
  await f.page.locator('[data-module-tab="research"]').tap();
  await parameter(f.page, 19);
  assert.match(await f.page.locator("#backtest-storage-status").textContent(), /未确认草稿/);
  await f.page.evaluate(() => window.switchExecution(null, "A"));
  await f.page.locator('[data-module-tab="research"]').tap();
  await parameter(f.page, 18);
  assert.equal(configWrites(f).length, 1, "omitting the cleared session must detach its unconfirmed draft");
  assert.equal(new Set(f.calls.filter(call => call.params.key?.startsWith("configuration.")).map(call => call.params.key)).size, 1);
  await f.page.reload();
  await parameter(f.page, 18);
  await f.page.locator("#backtest-storage-file").setInputFiles({ name: "retained-draft.json", mimeType: "application/json", buffer: retainedBackup });
  await parameter(f.page, 19);
  await f.page.waitForFunction(() => document.querySelector("#backtest-storage-status").textContent.includes("已与项目记录一致"));
  assert.equal(configWrites(f).length, 2, "a selected retained backup remains explicitly importable after the page closes");
  assert.deepEqual(f.errors, []);
});

const sampleCsv = bars => ["date,open,high,low,close,volume", ...bars.map(bar =>
  [bar.date, bar.open, bar.high, bar.low, bar.close, bar.volume].join(","))].join("\n");

test("Research discovers CLI CSV files without reading or syncing them before selection", { timeout: 20000 }, async t => {
  const project = await mkdtemp(resolve(tmpdir(), "quant-panel-cli-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const csv = "data/market/本地 Sample.CSV";
  const source = sampleCsv(generateDemoBars(237));
  await mkdir(resolve(project, "data/market"), { recursive: true });
  await writeFile(resolve(project, csv), source);
  const files = {
    [csv]: () => readFile(resolve(project, csv), "utf8"),
    "data/market/valuation.csv": "not OHLCV",
    "data/market/valuation.meta.json": '{"format":"codeshell.portfolio-valuation"}',
    "data/market/bad.csv": "bad pair",
    "data/market/bad.meta.json": "{",
    "data/market/AUX.csv": "reserved",
    "data/market/../outside.csv": "outside",
    "data/market/.hidden.csv": "hidden",
  };
  const f = await fixture(t, { markets: { A: { files } } });
  const dataset = (await runQuantLab("dataset", { csv }, { project })).result;
  await f.page.locator("#history-project-export summary").first().tap();
  await f.page.waitForFunction(() => !document.querySelector("#history-refresh").disabled);
  const list = f.page.locator("#history-dataset-list");
  assert.deepEqual(await list.locator("[data-history-load]").evaluateAll(nodes => nodes.map(n => n.dataset.historyLoad)), [csv]);
  assert.equal(await list.locator("[data-history-update]").count(), 0);
  assert.equal(f.calls.some(c => c.method === "workspace.readText" && c.params.path.endsWith(".CSV")), false);
  await list.locator("[data-history-load]").tap();
  await f.page.waitForFunction(csv => document.querySelector("#dataset-meta").textContent.includes(csv), csv);
  const detail = await f.page.locator("#dataset-meta").textContent();
  for (const value of [dataset.bars, dataset.from, dataset.to]) assert.ok(detail.includes(value));
  assert.equal(await readFile(resolve(project, csv), "utf8"), source);
  assert.equal(f.calls.some(c => c.method === "workspace.writeText" || c.method === "process.spawn"), false);
  assert.deepEqual(f.errors, []);
});

test("only the latest local CSV selection can update a resident Research panel", { timeout: 20000 }, async t => {
  let release, start;
  const pending = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { start = resolve; });
  const files = {
    "data/market/SLOW.csv": async () => { start(); await pending; return sampleCsv(generateDemoBars(203)); },
    "data/market/LATEST.csv": sampleCsv(generateDemoBars(265)),
  };
  const f = await fixture(t, { markets: { A: { files } } });
  await f.page.locator("#history-project-export summary").first().tap();
  await f.page.locator('[data-history-load="data/market/SLOW.csv"]').tap();
  await started;
  await f.page.locator('[data-history-load="data/market/LATEST.csv"]').tap();
  await f.page.waitForFunction(() => document.querySelector("#instrument-name").textContent === "LATEST");
  release();
  await f.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(f.calls.some(c => c.params.path === "data/market/SLOW.meta.json"), false);
  assert.equal(await f.page.locator("#instrument-name").textContent(), "LATEST");
  assert.equal(await f.page.locator("#data-path").inputValue(), "data/market/LATEST.csv");
  assert.deepEqual(f.errors, []);
});

test("a late sidecar error cannot continue an old project scan in the current project", { timeout: 20000 }, async t => {
  let release, start;
  const pending = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { start = resolve; });
  const files = {
    "data/market/ONE.meta.json": async () => { start(); await pending; throw Error("ENOENT"); },
    "data/market/TWO.meta.json": "old",
  };
  const f = await fixture(t, { scoped: true, markets: { A: { files }, B: { files: {} } } });
  await started;
  await f.page.evaluate(() => window.switchExecution("chat-B", "B"));
  await f.page.locator('[data-module-tab="research"]').tap();
  await parameter(f.page, 9);
  release();
  await f.page.waitForFunction(() => !document.querySelector("#history-refresh").disabled);
  await f.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(f.calls.some(c => c.project === "B" && c.params.path === "data/market/TWO.meta.json"), false);
  assert.doesNotMatch(await f.page.locator("#history-dataset-list").textContent(), /已忽略/);
  assert.deepEqual(f.errors, []);
});

test("an edited local CSV or partial listing blocks a history refresh before a provider is started", { timeout: 20000 }, async t => {
  const bars = generateDemoBars(250);
  const market = { files: {
    "data/market/LOCAL.csv": sampleCsv(bars),
    "data/market/LOCAL.meta.json": JSON.stringify({
      format: "codeshell.quant-dataset", version: 1, symbol: "LOCAL", market: "us", adjust: "adj",
      source: "yahoo-finance", syncedAt: "2026-08-26T08:00:00.000Z", bars: bars.length,
      from: bars[0].date, to: bars.at(-1).date, fingerprint: "fnv1a32:00000000",
    }),
  } };
  const f = await fixture(t, { markets: { A: market } });
  await f.page.locator("#history-project-export summary").first().tap();
  const update = f.page.locator('[data-history-update="LOCAL"]');
  await update.tap();
  await f.page.waitForFunction(() => document.querySelector("#history-sync-state").dataset.tone === "error");
  assert.match(await f.page.locator("#history-sync-state").textContent(), /与元数据.*不一致/);
  market.truncated = true;
  market.files = {};
  await update.tap();
  await f.page.waitForFunction(() => document.querySelector("#history-sync-state").textContent.includes("目录"));
  market.truncated = false;
  market.files = { "data/market/local.CSV": sampleCsv(bars) };
  await update.tap();
  await f.page.waitForFunction(() => document.querySelector("#history-sync-state").textContent.includes("同名"));
  assert.equal(f.calls.some(c => c.method === "workspace.writeText" || c.method === "process.spawn"), false);
  assert.deepEqual(f.errors, []);
});

test("late CSV responses cannot replace the next same-path project's dataset or issue its metadata read", { timeout: 20000 }, async t => {
  const f = await fixture(t);
  await f.page.locator('[data-module-tab="research"]').tap();
  await f.page.locator("#research-advanced-loader summary").tap();
  await f.page.locator("#data-path").fill("data/old.csv");
  const pending = f.hold("read");
  await f.page.locator("#load-data").tap();
  await pending.ready;
  await f.page.evaluate(() => window.switchExecution("chat-B", "B"));
  await f.page.locator('[data-module-tab="research"]').tap();
  await parameter(f.page, 9);
  pending.release({ content: "date,open,high,low,close,volume\n2025-01-02,10,11,9,10,100\n", modifiedAt: 1 });
  await f.page.locator('[data-module-tab="research"]').tap();
  assert.equal(await f.page.locator("#instrument-name").textContent(), "合成演示行情");
  assert.equal(f.calls.some(call => call.project === "B" && call.params.path?.includes("old")), false);
  assert.deepEqual(f.errors, []);
});

test("new context events win over a stale initial getContext even when cwd is identical", { timeout: 20000 }, async t => {
  const f = await fixture(t, { deferInitial: true });
  await f.page.waitForFunction(() => Boolean(window.releaseInitial));
  await f.page.evaluate(() => { window.switchExecution("chat-B", "B"); window.switchExecution("chat-C", "B"); window.releaseInitial(); });
  await f.page.locator('[data-module-tab="research"]').tap();
  await parameter(f.page, 9);
  await f.page.waitForFunction(() => document.querySelector("#run-state").textContent === "已完成");
  const reads = f.calls.filter(call => call.method === "storage.getSnapshot" && call.params.key.startsWith("configuration."));
  assert.deepEqual(reads.map(call => [call.project, call.sessionId]), [["B", "chat-C"]]);
  assert.deepEqual(f.errors, []);
});

test("a late same-path execution tab restore cannot hide the user's research draft backup", { timeout: 20000 }, async t => {
  const f = await fixture(t, { holdModuleRestore: "B", visible: true });
  await f.page.locator('[data-module-tab="research"]').tap();
  const write = f.hold("write");
  await f.page.locator("#fast-period").fill("18");
  await write.ready;
  await f.page.locator("#fast-period").fill("19");
  await f.page.evaluate(() => window.switchExecution("chat-B", "B"));
  write.release();
  await f.moduleRestore.ready;
  await f.page.locator('[data-module-tab="research"]').tap();
  f.moduleRestore.release();
  await parameter(f.page, 9);
  await f.page.waitForFunction(() => document.querySelector("#run-state").textContent === "已完成");
  assert.equal(await f.page.locator('[data-module-tab="research"]').getAttribute("aria-selected"), "true");
  assert.equal(await f.page.locator("#backtest-storage-backup").isVisible(), true);
  const [download] = await Promise.all([
    f.page.waitForEvent("download"),
    f.page.locator("#backtest-storage-backup").tap(),
  ]);
  const backup = JSON.parse(await readFile(await download.path(), "utf8"));
  assert.equal(backup.sessionId, "chat-B");
  assert.equal(backup.fields.fastPeriod, "9");
  assert.equal(backup.retainedDrafts[0].sessionId, "chat-A");
  assert.equal(backup.retainedDrafts[0].fields.fastPeriod, "19");
  assert.equal(configWrites(f).length, 1);
  assert.deepEqual(f.errors, []);
});

test("a late initial tab restore preserves user navigation and cold reopening still restores the saved tab", { timeout: 20000 }, async t => {
  const f = await fixture(t, { holdModuleRestore: "A" });
  await f.moduleRestore.ready;
  await f.page.locator('[data-module-tab="research"]').tap();
  f.moduleRestore.release();
  await parameter(f.page, 17);
  await f.page.waitForFunction(() => document.querySelector("#run-state").textContent === "已完成");
  assert.equal(await f.page.locator('[data-module-tab="research"]').getAttribute("aria-selected"), "true");
  await f.page.reload();
  await f.page.waitForFunction(() => document.querySelector("#run-state").textContent === "已完成");
  assert.equal(await f.page.locator('[data-module-tab="research"]').getAttribute("aria-selected"), "true",
    "A saved tab still restores when no newer user navigation supersedes it");
  assert.deepEqual(f.errors, []);
});

for (const width of [320, 390]) test(`${width}px browser-only research really saves strategy, report and exports locally while Agent submission stays unavailable`, { timeout: 20000 }, async t => {
  const f = await fixture(t, { offline: true, width });
  assert.match(await f.page.locator("#host-connection-state").textContent(), /浏览器本地模式/);
  await f.page.locator('[data-module-tab="research"]').tap();
  await f.page.locator("#fast-period").fill("12");
  await f.page.locator("#run-backtest").tap();
  await f.page.locator("#save-strategy").tap();
  await f.page.waitForFunction(() => document.querySelector("#toast").textContent.includes("策略已保存"));
  await f.page.locator("#save-report").tap();
  await f.page.waitForFunction(() => document.querySelector("#toast").textContent.includes("报告已保存"));
  for (const id of ["save-strategy", "save-report", "export-backtest", "run-backtest"]) {
    const box = await f.page.locator(`#${id}`).boundingBox();
    assert.ok(box.height >= 44 && box.x >= 0 && box.x + box.width <= width, `${id} must fit as a touch control`);
  }
  assert.equal(await f.page.evaluate(() => document.documentElement.scrollWidth), width);
  if (process.env.PANEL_BUSINESS_SCREENSHOTS === "1")
    await f.page.locator(".desk-header").screenshot({ path: `/tmp/panel-quant-mobile-${width}.png` });
  await f.page.locator("#export-backtest").tap();
  await f.page.waitForFunction(() => document.querySelector("#toast").textContent.includes("回测结果已直接导出"));
  const files = await f.page.evaluate(() => Object.fromEntries(Object.entries(localStorage).filter(([key]) => key.includes(":file:"))));
  assert.ok(Object.entries(files).some(([key, value]) => key.endsWith(".csv") && value.includes("configuration_fingerprint")));
  assert.ok(Object.entries(files).some(([key, value]) => key.endsWith(".quant.json") && JSON.parse(value).strategy.fast === 12));
  assert.ok(Object.entries(files).some(([key, value]) => key.endsWith(".md") && value.includes("## Methodology and limitations")));
  await f.page.locator("#ask-agent").tap();
  assert.equal(await f.page.locator("#submit-agent").isDisabled(), true);
  assert.match(await f.page.locator("#agent-state").textContent(), /未连接/);
  await f.page.keyboard.press("Escape");
  const download = f.page.waitForEvent("download");
  await f.page.locator("#backtest-storage-backup").tap();
  assert.equal(JSON.parse(await readFile(await (await download).path(), "utf8")).fields.fastPeriod, "12");
  await f.page.reload();
  await parameter(f.page, 12);
  assert.deepEqual(f.errors, []);
});

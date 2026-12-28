import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";

const root = new URL("../../../apps/quant-lab/app/", import.meta.url);

async function openPanel(t, { preload = false, holdLocal = false } = {}) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: "block" });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    const name = url.pathname.slice(1);
    if (url.origin !== "https://selection.test" || !/^(?:index\.html|(?:modules\/)?[\w-]+\.(?:css|m?js))$/u.test(name)) {
      errors.push(url.href);
      return route.abort();
    }
    const contentType = name.endsWith(".html") ? "text/html" : name.endsWith(".css") ? "text/css" : "text/javascript";
    await route.fulfill({ body: await readFile(new URL(name, root)), contentType });
  });
  await page.addInitScript(({ preload, holdLocal }) => {
    window.__quantLabNow = "2026-08-26T02:30:00Z";
    if (holdLocal) window.__quantLabTestHostCallLimits = { maxCalls: 100, backgroundCalls: 100, windowMs: 10 };
    const host = { visible: !preload, trusted: true, cwd: "/fixture/a", availableMethods: [
      "storage.get", "workspace.list", "process.find", "process.resolveEntry", "filesystem.getKnownDirectory", "process.spawn",
    ] };
    const events = new EventTarget();
    const emit = (name, detail) => events.dispatchEvent(new CustomEvent(name, { detail }));
    const f = window.fixture = {
      actions: [], blocked: [],
      change(patch) { Object.assign(host, patch); emit("context.changed", { ...host }); },
    };
    function snapshot(time) {
      const stamp = "2026-08-26T" + time + ":00+08:00";
      return {
        schemaVersion: 1, kind: "a-share-selection-snapshot", marketDate: "2026-08-26", generatedAt: stamp, asOf: stamp,
        session: { phase: "intraday", provisional: true, previousClose: false },
        market: { state: "rotation", candidateLimit: 2, reason: "虚构盘面", breadth: {
          total: 120, up: 70, down: 30, flat: 20, netBreadth: 1 / 3, limitUp: 1, limitDown: 0, amount: 1000000,
        } },
        sectors: [], sectorDirectory: [], watch: { stocks: [], sectors: [] }, elapsedMs: 10,
      };
    }
    window.codeshellPanel = {
      registerTool() {},
      async getContext() { return { ...host }; },
      on(name, fn) {
        const receive = event => fn(event.detail);
        events.addEventListener(name, receive);
        return () => events.removeEventListener(name, receive);
      },
      async call(method, params) {
        if (method === "storage.get") return params.key.startsWith("selectionAutoRefresh.")
          ? { format: "quant.selection-refresh/1", enabled: false } : null;
        if (method === "storage.set" && params.key.startsWith("activeTab.")) return {};
        if (method === "automations.list") return [];
        if (method === "workspace.list") return { entries: [] };
        if (method === "process.find") return { available: true, handle: "fake" };
        if (method === "filesystem.getKnownDirectory") return { handle: "fake" };
        if (method === "process.resolveEntry") return { handle: params.name };
        if (method === "process.spawn" && host.trusted && host.visible) {
          const { entryHandle: entry, args } = params;
          const local = args.includes("--read-local");
          if (entry === "initialize-a-share-history" && args.includes("--status")) {
            f.actions.push("history");
            const processId = "history-" + f.actions.length;
            f.finishHistory = () => emit("process.exit", { processId, code: 1 });
            return { processId };
          }
          if (entry === "build-market-pulse" && local) throw Error("no local market snapshot");
          if (entry === "build-a-share-selection" && (local || f.manual)) {
            f.actions.push(local ? "local" : "manual");
            const processId = "selection-" + f.actions.length;
            const text = JSON.stringify(snapshot(!local ? "10:30" : host.cwd === "/fixture/a" ? "10:12" : "10:20"));
            const reply = () => {
              emit("process.output", { processId, stream: "stdout", text });
              emit("process.exit", { processId, code: 0 });
            };
            if (holdLocal && local && host.cwd === "/fixture/a" && !f.finishLocal) f.finishLocal = reply;
            else setTimeout(reply, 0);
            return { processId };
          }
        }
        if (method === "process.cancel" && params.processId.startsWith("selection-")) return {};
        f.blocked.push([method, params.entryHandle ?? params.key]);
        throw Error("Unexpected " + method);
      },
    };
  }, { preload, holdLocal });
  await page.goto("https://selection.test/index.html");
  const actions = () => page.evaluate(() => window.fixture.actions);
  const ready = time => page.waitForFunction(time =>
    document.querySelector("#selection-freshness").textContent.includes(time), time);
  const check = async () => {
    assert.deepEqual(await page.evaluate(() => window.fixture.blocked), []);
    assert.deepEqual(errors, []);
  };
  return { page, actions, ready, check };
}

test("Today displays the timestamped local selection while history is pending and accepts a newer manual result", async t => {
  const { page, actions, ready, check } = await openPanel(t);
  await page.waitForFunction(() => Boolean(window.fixture.finishHistory));
  await ready("10:12");
  assert.equal(await page.textContent("#selection-cockpit-history"), "检查中");
  assert.match(await page.textContent("#selection-cockpit-summary"), /2026-08-26 10:12/u);
  assert.equal(await page.locator("#quick-stock-selection").isEnabled(), true);
  assert.equal(await page.getAttribute("#quick-stock-selection", "data-mode"), "result");
  await page.click("#quick-stock-selection");
  assert.deepEqual((await actions()).sort(), ["history", "local"]);
  await page.evaluate(() => { window.fixture.manual = true; });
  await page.click("#selection-refresh");
  await ready("10:30");
  await page.evaluate(() => window.fixture.finishHistory());
  await page.waitForFunction(() => document.querySelector("#selection-cockpit-history").textContent === "状态读取失败");
  assert.match(await page.textContent("#selection-freshness"), /2026-08-26 10:30/u);
  assert.deepEqual((await actions()).sort(), ["history", "local", "manual"]);
  await check();
});

test("a hidden preload joins one Today and Watch restore and rejects the old project's late snapshot", async t => {
  const { page, actions, ready, check } = await openPanel(t, { preload: true, holdLocal: true });
  await page.waitForFunction(() => !document.querySelector("#selection-refresh-once").disabled);
  assert.deepEqual(await actions(), []);
  await page.evaluate(() => {
    window.fixture.change({ visible: true });
    window.fixture.change({ visible: true });
  });
  await page.waitForFunction(() => Boolean(window.fixture.finishLocal));
  await page.click("#module-tab-watch");
  await page.click("#module-tab-today");
  assert.deepEqual((await actions()).sort(), ["history", "local"]);
  await page.evaluate(() => window.fixture.change({ cwd: "/fixture/b" }));
  await ready("10:20");
  await page.evaluate(() => window.fixture.finishLocal());
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.match(await page.textContent("#selection-status"), /2026-08-26 10:20/u);
  assert.deepEqual((await actions()).sort(), ["history", "history", "local", "local"]);
  await check();
});

test("a late selection read is discarded after trust loss and retried once on a trusted visible panel", async t => {
  const { page, actions, ready, check } = await openPanel(t, { holdLocal: true });
  await page.waitForFunction(() => Boolean(window.fixture.finishLocal));
  await page.evaluate(() => {
    window.fixture.change({ trusted: false });
    window.fixture.finishLocal();
  });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.doesNotMatch(await page.textContent("#selection-freshness"), /10:12/u);
  await page.evaluate(() => window.fixture.change({ trusted: true, visible: false }));
  assert.deepEqual((await actions()).sort(), ["history", "local"]);
  await page.evaluate(() => {
    window.fixture.change({ visible: true });
    window.fixture.change({ visible: true });
  });
  await ready("10:12");
  assert.deepEqual((await actions()).sort(), ["history", "local", "local"]);
  await check();
});

test("a delayed local snapshot cannot replace a completed manual selection", async t => {
  const { page, actions, ready, check } = await openPanel(t, { holdLocal: true });
  await page.waitForFunction(() => Boolean(window.fixture.finishLocal));
  await page.evaluate(() => { window.fixture.manual = true; });
  await page.click("#selection-refresh");
  await ready("10:30");
  await page.evaluate(() => window.fixture.finishLocal());
  await page.waitForFunction(() => !document.querySelector("#selection-refresh-once").disabled);
  assert.match(await page.textContent("#selection-freshness"), /2026-08-26 10:30/u);
  assert.doesNotMatch(await page.textContent("#selection-cockpit-summary"), /10:12/u);
  assert.deepEqual((await actions()).sort(), ["history", "local", "manual"]);
  await check();
});

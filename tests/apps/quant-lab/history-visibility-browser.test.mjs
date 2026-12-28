import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";

const root = new URL("../../../apps/quant-lab/app/", import.meta.url);

async function research(t, scenario) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: "block" });
  page.setDefaultTimeout(3500);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    const name = url.pathname.slice(1);
    if (url.origin !== "https://history.test" || !/^(?:index\.html|(?:modules\/)?[\w-]+\.(?:css|m?js))$/u.test(name)) {
      errors.push(url.href);
      return route.abort();
    }
    const contentType = name.endsWith(".html") ? "text/html" : name.endsWith(".css") ? "text/css" : "text/javascript";
    await route.fulfill({ body: await readFile(new URL(name, root)), contentType });
  });
  await page.addInitScript(scenario => {
    window.__quantLabNow = "2026-08-26T13:30:00Z";
    window.__quantLabTestHostCallLimits = { maxCalls: 1000, backgroundCalls: 1000, windowMs: 10 };
    const host = { visible: false, trusted: true, cwd: "/fixture", availableMethods: [
      "storage.get", "storage.set", "storage.getSnapshot", "storage.compareAndSet", "workspace.list",
      "tasks.get", "tasks.start", "tasks.cancel", "tasks.find", "process.find", "process.resolveEntry",
      "filesystem.getKnownDirectory", "process.spawn",
    ] };
    const events = new EventTarget();
    const emit = (name, detail) => events.dispatchEvent(new CustomEvent(name, { detail }));
    const f = window.historyFixture = {
      actions: [], blocked: [], reads: 0,
      change(patch) { Object.assign(host, patch); emit("context.changed", { ...host }); },
    };
    const summary = {
      scope: "core", source: "tencent-ifzq", adjust: "qfq", limit: 120, years: 3,
      marketDate: "2026-08-26", updatedAt: "2026-08-26T15:12:00+08:00", sessionPhase: "close",
      total: 120, ready: 120, cached: 120, failed: 0, loaded: 120, skipped: 0, rebuilt: 0,
      bars: 90000, storageBytes: 100000, from: "2023-08-14", to: "2026-08-25",
      confirmedThrough: "2026-08-25", networkCheckedThrough: "2026-08-25", snapshotBackfillThrough: "2026-08-25",
    };
    const current = { ...summary, to: summary.marketDate, confirmedThrough: summary.marketDate,
      networkCheckedThrough: summary.marketDate, snapshotBackfillThrough: summary.marketDate };
    const empty = { exists: false, value: null, revision: null };
    let intent = empty;
    window.codeshellPanel = {
      registerTool() {},
      async getContext() { return { ...host }; },
      on(name, fn) {
        const receive = event => fn(event.detail);
        events.addEventListener(name, receive);
        return () => events.removeEventListener(name, receive);
      },
      async call(method, params) {
        if (method === "storage.get") {
          if (params.key.startsWith("activeTab.")) return host.cwd === "/other" ? "stock" : "research";
          return null;
        }
        if (method === "storage.getSnapshot") {
          if (params.key.startsWith("selectionAutoRefresh.")) return { exists: true, revision: "fixture",
            value: { format: "quant.selection-refresh/1", enabled: false } };
          return params.key === "quant.history.batch.v1" ? intent : empty;
        }
        if (method === "workspace.list") return { entries: [] };
        if (method === "process.find") return { available: true, handle: "fake" };
        if (method === "filesystem.getKnownDirectory") return { handle: "fake" };
        if (method === "process.resolveEntry" && params.name === "initialize-a-share-history") return { handle: "status" };
        if (method === "process.spawn" && params.entryHandle === "status" && params.args.includes("--status")) {
          f.actions.push("status");
          const processId = "fake-" + (++f.reads);
          const reply = () => {
            const result = scenario === "manual" || (scenario === "trust" && f.reads === 1) ? current : summary;
            emit("process.output", { processId, stream: "stdout", text: JSON.stringify(result) });
            emit("process.exit", { processId, code: 0 });
          };
          if (scenario === "late" && f.reads === 1) f.release = reply;
          else setTimeout(reply, 10);
          return { processId };
        }
        if (method === "storage.set" && params.key === "a-share-history-library-status:v1") {
          f.actions.push("cache"); return {};
        }
        if (method === "storage.compareAndSet" && params.key === "quant.history.batch.v1") {
          f.actions.push("intent");
          intent = { exists: true, revision: "fixture", value: params.value };
          if (scenario === "intent") await new Promise(resolve => { f.release = resolve; });
          return { updated: true, snapshot: intent };
        }
        if (method === "tasks.find") return null;
        if (method === "tasks.start" && params.entry === "quant-history-batch") {
          f.actions.push("start");
          if (scenario === "manual") await new Promise(resolve => { f.release = resolve; });
          return { id: "fixture", status: "succeeded", result: current };
        }
        f.blocked.push(method);
        throw Error("Unexpected " + method);
      },
    };
  }, scenario);
  await page.goto("https://history.test/index.html");
  await page.waitForFunction(() => document.querySelector("#run-state").textContent === "已完成");
  const actions = () => page.evaluate(() => window.historyFixture.actions);
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const show = () => page.evaluate(() => {
    window.historyFixture.change({ visible: true });
    window.historyFixture.change({ visible: true });
  });
  assert.deepEqual(await actions(), []);
  await show();
  return { page, actions, settle, show, async check() {
    assert.deepEqual(await page.evaluate(() => window.historyFixture.blocked), []);
    assert.deepEqual(errors, []);
  } };
}

for (const [scenario, change] of [
  ["late", "a late status receipt"],
  ["trust", "regranting trust while hidden"],
  ["intent", "hiding during an intent commit"],
]) {
  test("automatic history waits for visibility and rechecks once after " + change, async t => {
    const f = await research(t, scenario);
    await f.page.waitForFunction(scenario => scenario === "trust" ? window.historyFixture.actions.includes("cache") :
      Boolean(window.historyFixture.release), scenario);
    await f.settle();
    const before = await f.actions();
    await f.page.evaluate(scenario => {
      const fixture = window.historyFixture;
      fixture.change({ visible: false });
      if (scenario === "trust") {
        fixture.change({ trusted: false });
        fixture.change({ trusted: true });
      } else fixture.release();
    }, scenario);
    await f.settle();
    assert.deepEqual(await f.actions(), before, "hidden callbacks must not cache, re-read or start a batch");
    await f.show();
    await f.page.waitForFunction(() => window.historyFixture.actions.includes("start"));
    await f.settle();
    const after = (await f.actions()).slice(before.length);
    assert.equal(after.filter(action => action === "status").length, 1);
    assert.equal(after.filter(action => action === "start").length, 1);
    assert.equal((await f.actions()).filter(action => action === "intent").length, 1);
    await f.check();
  });
}

test("returning to a hidden document defers history until both visibility signals agree", async t => {
  const f = await research(t, "late");
  await f.page.waitForFunction(() => Boolean(window.historyFixture.release));
  await f.page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    window.historyFixture.change({ visible: false });
    window.historyFixture.release();
  });
  await f.settle();
  await f.show();
  await f.settle();
  assert.deepEqual(await f.actions(), ["status"]);
  await f.page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await f.page.waitForFunction(() => window.historyFixture.actions.includes("start"));
  await f.settle();
  assert.deepEqual(await f.actions(), ["status", "status", "cache", "intent", "start", "cache"]);
  await f.check();
});

test("a deferred history check does not follow a hidden view to a different project", async t => {
  const f = await research(t, "late");
  await f.page.waitForFunction(() => Boolean(window.historyFixture.release));
  await f.page.evaluate(() => {
    window.historyFixture.change({ visible: false });
    window.historyFixture.release();
  });
  await f.settle();
  await f.page.evaluate(() => window.historyFixture.change({ cwd: "/other" }));
  await f.page.waitForFunction(() => document.querySelector("#module-tab-stock").getAttribute("aria-selected") === "true");
  await f.show();
  await f.settle();
  assert.deepEqual(await f.actions(), ["status"]);
  await f.check();
});

test("hiding the window preserves a manual history batch already started", async t => {
  const f = await research(t, "manual");
  await f.page.waitForFunction(() => window.historyFixture.actions.includes("cache"));
  await f.page.locator("#history-bootstrap-action").click();
  await f.page.waitForFunction(() => Boolean(window.historyFixture.release));
  await f.page.evaluate(() => {
    window.historyFixture.change({ visible: false });
    window.historyFixture.release();
  });
  await f.settle();
  await f.show();
  await f.settle();
  assert.deepEqual(await f.actions(), ["status", "cache", "intent", "start", "cache"]);
  await f.check();
});

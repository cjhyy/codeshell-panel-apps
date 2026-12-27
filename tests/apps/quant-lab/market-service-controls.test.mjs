import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createSharedMarketController } from "../../../apps/quant-lab/app/modules/market-service-client.mjs";

const root = fileURLToPath(new URL("../../../apps/quant-lab/app/", import.meta.url));
const services = ["get", "read", "configure", "control", "attach", "detach", "setDesired"]
  .map(method => "services." + method);
const context = { availableMethods: services, capabilities: { services: { version: 1 } } };

test("holdings without a ledger can inspect, choose and recover service modes without collecting", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 820 }, hasTouch: true });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== "https://quant-service.test") return route.abort();
    const file = decodeURIComponent(url.pathname).slice(1);
    if (file.includes("..")) return route.abort();
    const contentType = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript" }[extname(file)];
    if (!contentType) return route.abort();
    await route.fulfill({ body: await readFile(join(root, file)), contentType });
  });
  await page.addInitScript(context => {
    window.__quantLabTestHostCallLimits = { maxCalls: 10000, backgroundCalls: 10000, windowMs: 10 };
    const listeners = {};
    const state = { desired: "off", desiredRevision: 4, configRevision: 0, phase: "stopped" };
    window.changePhase = phase => {
      state.phase = phase;
      listeners["services.changed"]({ name: "market-feed", state: structuredClone(state) });
    };
    window.calls = [];
    window.codeshellPanel = {
      async getContext() {
        return { ...context, cwd: "/fixture", trusted: true, visible: true,
          availableMethods: [...context.availableMethods, "workspace.list", "storage.get", "storage.getSnapshot"] };
      },
      on(name, fn) { listeners[name] = fn; return () => delete listeners[name]; },
      registerTool() {},
      async call(method, params) {
        window.calls.push({ method, params });
        if (method === "storage.get") return params.key.startsWith("activeTab.") ? "holdings" : null;
        if (method === "storage.getSnapshot") return { exists: false, value: null, revision: null };
        if (method === "workspace.list") return { entries: [] };
        if (method === "services.attach") return { attachId: "fixture", state: structuredClone(state) };
        if (method === "services.read") return { unchanged: true };
        if (method === "services.configure") return { configRevision: ++state.configRevision };
        if (method === "services.setDesired") {
          if (params.expectedRevision !== state.desiredRevision) throw Error("SERVICE_REVISION_CONFLICT");
          state.desired = params.desired;
          state.desiredRevision++;
          state.phase = params.desired === "off" ? "stopped" : "running";
        } else if (method === "services.control") {
          state.phase = params.action === "pause" ? "paused" : "running";
        } else if (method !== "services.get") throw Error("Unexpected " + method);
        return structuredClone(state);
      },
    };
  }, context);
  await page.goto("https://quant-service.test/index.html");
  const mode = page.locator("#portfolio-background-updates");
  const action = page.locator("#portfolio-quote-stop");
  const status = page.locator("#portfolio-service-state");
  await page.locator("#portfolio-empty").waitFor();
  await page.waitForFunction(() => document.querySelector("#portfolio-background-updates").value === "off");
  assert.equal(await action.isDisabled(), true);
  assert.equal(await page.evaluate(() => window.calls.some(c => c.method === "services.setDesired")), false);
  assert.ok(await page.locator(".portfolio-service").evaluate(el => el.scrollWidth <= el.clientWidth));
  await mode.selectOption("on-demand");
  assert.equal(await status.textContent(), "运行中");
  await mode.selectOption("always");
  assert.match(await page.locator("#portfolio-service-hint").innerText(), /CodeShell 启动/u);
  await action.click();
  assert.equal(await mode.inputValue(), "always");
  assert.equal(await status.textContent(), "已暂停");
  assert.equal(await action.textContent(), "继续行情");
  await action.click();
  await page.evaluate(() => window.changePhase("failed"));
  assert.equal(await action.textContent(), "重试启动");
  await action.click();
  assert.equal(await status.textContent(), "运行中");
  await mode.selectOption("off");
  const calls = await page.evaluate(() => window.calls);
  assert.deepEqual(calls.filter(c => c.method === "services.setDesired").map(c => c.params.desired), ["on-demand", "always", "off"]);
  assert.deepEqual(calls.filter(c => c.method === "services.control").map(c => c.params.action), ["pause", "resume", "resume"]);
  assert.equal(calls.some(c => c.method === "process.spawn"), false);
  await page.locator("#portfolio-service-refresh").click();
  assert.deepEqual(await page.evaluate(n => window.calls.slice(n).map(c => c.method), calls.length), ["services.get"]);
  assert.deepEqual(errors, []);
});

test("lost replies, conflicting mode changes and late receipts cannot overwrite service choices", async () => {
  let state = { desired: "on-demand", desiredRevision: 2, phase: "running", configRevision: 1 };
  const updates = [], writes = [];
  let release;
  const controller = createSharedMarketController({
    getContext: () => context, request: { cancel() {} }, symbols: () => [],
    onUpdate: (_, status) => updates.push(status),
    async hostCall(method, params) {
      if (method === "services.get") return structuredClone(state);
      assert.equal(method, "services.setDesired");
      writes.push(params);
      if (writes.length === 1) {
        state = { ...state, desired: "always", desiredRevision: 3, controls: [{ requestKey: params.requestKey }] };
        throw Error("lost");
      }
      if (writes.length === 2) {
        state = { ...state, desired: "on-demand", desiredRevision: 4 };
        throw Error("SERVICE_REVISION_CONFLICT");
      }
      return new Promise(resolve => { release = resolve; });
    },
  });
  await controller.inspect();
  await controller.setDesired("always");
  assert.equal(updates.at(-1).desired, "always");
  await assert.rejects(controller.setDesired("off"), /CONFLICT/u);
  assert.equal(updates.at(-1).desired, "on-demand");
  const before = updates.length;
  const pending = controller.setDesired("off");
  controller.reset();
  release({ desired: "off", desiredRevision: 5, phase: "stopped" });
  await assert.rejects(pending, /切换/u);
  assert.equal(updates.length, before);
  assert.deepEqual(writes.map(write => write.expectedRevision), [2, 3, 4]);
  assert.equal(new Set(writes.map(write => write.requestKey)).size, 3);
});

test("only the first stopped service defaults to on-demand and old reads cannot undo a newer Host event", async () => {
  for (const [phase, revision, expected] of [["stopped", 0, 1], ["stopped", 2, 0], ["needs-consent", 0, 0]]) {
    const state = { desired: "off", phase, desiredRevision: revision, configRevision: 1, generation: 0 };
    const writes = [], updates = [];
    let listener, release;
    const controller = createSharedMarketController({
      getContext: () => context, request: { cancel() {} }, symbols: () => [],
      onUpdate: (_, status) => updates.push(status),
      schedule: () => 1, unschedule() {},
      onHostEvent: (_, handler) => { listener = handler; },
      async hostCall(method, params) {
        if (method === "services.get") {
          if (release === null) return new Promise(resolve => { release = resolve; });
          return structuredClone(state);
        }
        if (method === "services.attach") return { attachId: "one", state: structuredClone(state) };
        if (method === "services.read") return { unchanged: true };
        if (method === "services.setDesired") {
          writes.push(params);
          return { ...state, desired: params.desired, desiredRevision: 1, phase: "starting" };
        }
        if (method === "services.control") throw Error("unexpected poke");
        return {};
      },
    });
    controller.setActive(true);
    await controller.refresh();
    assert.equal(writes.length, expected);
    if (expected) assert.equal(writes[0].desired, "on-demand");
    release = null;
    const pending = controller.inspect();
    listener({ name: "market-feed", state: { ...state, desiredRevision: 6, desired: "always", phase: "paused" } });
    release(state);
    await pending;
    assert.equal(updates.at(-1).phase, "paused");
    assert.equal(updates.at(-1).desired, "always");
    controller.dispose();
  }
});

test("legacy page-only mode reflects persisted stop without launching or enabling background capability", async () => {
  const updates = [], calls = [];
  const controller = createSharedMarketController({
    getContext: () => ({ availableMethods: ["storage.getSnapshot", "storage.compareAndSet", "process.resolveEntry"] }),
    request: { cancel() {}, fetch() { throw Error("unexpected collector"); } },
    symbols: () => [{ market: "cn", symbol: "SH600000" }],
    onUpdate: (_, status) => updates.push(status),
    schedule: () => 1, unschedule() {},
    async hostCall(method) {
      calls.push(method);
      return { exists: true, revision: "r2", value: {
        format: "quant.quotes/2", generation: 2, commit: 2, seq: 0, holder: null,
        control: { state: "stopped", stopRequestKey: "prior-stop", migratedTo: null }, round: null, items: {},
      } };
    },
  });
  controller.setActive(true);
  await controller.refresh();
  assert.equal(updates.at(-1).phase, "paused");
  assert.equal(updates.at(-1).fallbackControl, true);
  await assert.rejects(controller.setDesired("always"), /更新 CodeShell/u);
  assert.deepEqual(calls, ["storage.getSnapshot"]);
  controller.dispose();
});

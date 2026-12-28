import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createSharedMarketController } from "../../../apps/quant-lab/app/modules/market-service-client.mjs";
import { normalizeQuoteV2 } from "../../../apps/quant-lab/app/quote-contract.mjs";
import { createPanelHostCallScheduler } from "../../../apps/quant-lab/app/modules/panel-host-call-scheduler.mjs";

const root = fileURLToPath(new URL("../../../apps/quant-lab/app/", import.meta.url));
const services = ["get", "read", "configure", "control", "attach", "detach", "setDesired"]
  .map(method => "services." + method);
const context = { availableMethods: services, capabilities: { services: { version: 1 } } };

async function marketPage(t, { firstQuote, watchMode, width = 360, firstOpen = false, ledger = false, initial = {}, hangHistory = false, hangSelection = false, preload = false } = {}) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: 820 }, hasTouch: true, offline: true, serviceWorkers: "block" });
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
  await page.addInitScript(({ context, firstQuote, watchMode, firstOpen, ledger, initial, hangHistory, hangSelection, preload }) => {
    if (!firstQuote) window.__quantLabTestHostCallLimits = { maxCalls: 10000, backgroundCalls: 10000, windowMs: 10 };
    window.__quantLabNow = "2026-10-28T02:00:00Z";
    const listeners = {};
    const settings = new Map();
    const projects = {
      A: { desired: "off", desiredRevision: 4, configRevision: 0, phase: "stopped", ...initial },
      B: { desired: "always", desiredRevision: 2, configRevision: 0, phase: "paused" },
    };
    let project = "A", trusted = true, serviceAvailable = true, state = projects.A;
    let visible = !preload;
    const current = () => ({
      ...context, cwd: "/fixture", trusted, visible,
      projectScope: { version: 1, environmentId: "fixture", projectId: project, rootId: "shared" },
      availableMethods: [...(serviceAvailable ? context.availableMethods : []), "workspace.list", "storage.get", "storage.getSnapshot"],
    });
    window.setMarketVisible = value => {
      visible = value;
      listeners["context.changed"](current());
    };
    window.switchMarket = (next, trust = true, available = true) => {
      project = next;
      state = projects[next];
      trusted = trust;
      serviceAvailable = available;
      listeners["context.changed"](current());
    };
    window.keepOldEvent = () => {
      const listener = listeners["services.changed"];
      const event = { name: "market-feed", state: structuredClone(state) };
      window.oldEvent = () => listener(event);
    };
    window.changePhase = phase => {
      state.phase = phase;
      listeners["services.changed"]?.({ name: "market-feed", state: structuredClone(state) });
    };
    window.calls = [];
    window.watchMode = watchMode;
    window.codeshellPanel = {
      async getContext() { return current(); },
      on(name, fn) { listeners[name] = fn; return () => delete listeners[name]; },
      registerTool() {},
      async call(method, params) {
        window.calls.push({ method, params, project, trusted });
        if (!trusted && method.startsWith("services.")) throw Error("PERMISSION_DENIED");
        if (method === "storage.get" && params.key.startsWith("watchlist.") && window.watchMode) {
          if (window.watchMode === "delay") await new Promise(resolve => { window.releaseWatch = resolve; });
          if (window.watchMode === "fail") throw Error("OFFLINE");
          return { items: [{ id: "test", symbol: "DEMO", rule: { type: "price-above", price: 100 } }], watchlistMigrationVersion: 1 };
        }
        if (method === "storage.set" && params.key.startsWith("selectionAutoRefresh.")) {
          settings.set(params.key, structuredClone(params.value));
          return {};
        }
        if (method === "storage.get") return !firstOpen && params.key.startsWith("activeTab.") ? "holdings" : settings.get(params.key) ?? null;
        if (method === "storage.getSnapshot") return { exists: false, value: null, revision: null };
        if (firstQuote && method === "workspace.list" && params.path === "data/market-raw") {
          await new Promise(resolve => { window.finishLocalHistory = resolve; });
          return { entries: [] };
        }
        if (firstQuote && method === "services.read" && params.channel === "quotes" && params.afterSeq === undefined)
          return { seq: 1, value: { format: "quant.quotes/2", items: { "cn:SH600000": firstQuote } } };
        if (method === "workspace.list") return { entries: ledger && params.path === "portfolio"
          ? [{ kind: "file", path: "portfolio/transactions.json" }] : [] };
        if (method === "workspace.readText" && params.path === "portfolio/transactions.json") {
          return { revision: "fixture", content: JSON.stringify({
            format: "codeshell.portfolio-transactions", version: 1, baseCurrency: "CNY",
            accounts: [{ id: "local", name: "虚构账户", broker: "fixture", currencies: ["CNY"] }],
            instruments: [{ id: "demo", type: "stock", market: "cn", currency: "CNY", symbol: "SH600000", name: "虚构标的", aliases: [] }],
            transactions: [{ id: "test", type: "buy", accountId: "local", instrumentId: "demo",
              tradeDate: "2026-10-27", quantity: "1", price: "2", commission: "0", tax: "0", otherFees: "0", createdAt: "2026-10-27T04:00:00Z" }],
          }) };
        }
        if (method === "process.find") return { available: true, handle: "offline-test" };
        if (method === "process.resolveEntry") {
          if (hangHistory === "setup" && params.name === "fetch-holding-quotes") {
            await new Promise(resolve => { window.finishSetup = resolve; });
          }
          return { handle: params.name };
        }
        if (method === "filesystem.getKnownDirectory") return { handle: "temporary" };
        if (method === "process.spawn") {
          if (hangSelection && ["build-market-pulse", "build-a-share-selection"].includes(params.entryHandle) &&
            !params.args.includes("--read-local")) return { processId: project + params.entryHandle };
          if (hangHistory && params.entryHandle === "fetch-holding-quotes") return { processId: "pending-history" };
          throw Error("OFFLINE_FIXTURE");
        }
        if (method === "process.cancel") return {};
        if (method === "services.get" && window.offline) throw Error("SERVICE_UNAVAILABLE");
        if (method === "services.attach") {
          const attachment = { attachId: project, state: structuredClone(state) };
          if (window.holdAttach) {
            window.holdAttach = false;
            await new Promise(resolve => { window.finishAttach = resolve; });
          }
          return attachment;
        }
        if (method === "services.detach") return {};
        if (method === "services.read") return { unchanged: true };
        if (method === "services.configure") return { configRevision: ++state.configRevision };
        if (method === "services.setDesired") {
          if (params.expectedRevision !== state.desiredRevision) throw Error("SERVICE_REVISION_CONFLICT");
          state.desired = params.desired;
          state.desiredRevision++;
          state.phase = params.desired === "off" ? "stopped" : "running";
          if (window.delayDesired) {
            window.delayDesired = false;
            const receipt = structuredClone(state);
            await new Promise(resolve => { window.deliverReceipt = resolve; });
            return receipt;
          }
        } else if (method === "services.control") {
          state.phase = params.action === "pause" ? "paused" : "running";
        } else if (method !== "services.get") throw Error("Unexpected " + method);
        return structuredClone(state);
      },
    };
  }, { context, firstQuote, watchMode, firstOpen, ledger, initial, hangHistory, hangSelection, preload });
  await page.goto("https://quant-service.test/index.html");
  if (!firstOpen) await page.locator(ledger ? "#portfolio-workspace" : "#portfolio-empty").waitFor();
  if (!preload) await page.waitForFunction(desired => document.querySelector("#portfolio-background-updates").value === desired,
    initial.desiredRevision === 0 ? "on-demand" : initial.desired ?? "off");
  return { page, errors };
}

for (const day of ["28", "27"]) {
  test("cold holdings under the real bridge limit keep quotes through delayed local history, quote day " + day, async t => {
    const asOf = "2026-10-" + day + "T01:59:00Z";
    const firstQuote = normalizeQuoteV2({ symbol: "SH600000", price: 12, asOf, source: "fixture" },
      { market: "cn", symbol: "SH600000", now: new Date(asOf) });
    const { page, errors } = await marketPage(t, { ledger: true, firstQuote, initial: { desired: "always", phase: "paused" } });
    const total = page.locator("#portfolio-total-base");
    const pnl = page.locator("#portfolio-pnl-base");
    const time = page.locator("#portfolio-quote-status");
    await page.waitForFunction(() => window.finishLocalHistory && document.querySelector("#portfolio-quote-status").textContent.includes("报价时间"));
    const before = await time.textContent();
    assert.equal(await page.locator("[data-performance-date]").textContent(), "正在核验历史收益");
    assert.equal(await total.getAttribute("data-state"), day === "28" ? "estimate" : "pending");
    if (day === "28") {
      assert.match(await pnl.textContent(), /10\.00 CNY/u);
      assert.match(await page.locator("#portfolio-summary-note").textContent(), /估算/u);
    }
    await page.evaluate(() => window.finishLocalHistory());
    await page.waitForFunction(() => document.querySelector("#portfolio-total-base").dataset.state === "complete");
    assert.equal(await time.textContent(), before);
    assert.match(await pnl.textContent(), /10\.00 CNY/u);
    assert.notEqual(await page.locator("[data-performance-date]").textContent(), "正在核验历史收益");
    assert.equal(await page.evaluate(() => window.calls.some(c => c.method === "process.spawn")), false);
    assert.deepEqual(errors, []);
  });
}

test("preloaded holdings wait for both visibility signals and keep an opted-in service connected", async t => {
  const { page, errors } = await marketPage(t, { preload: true, initial: { desiredRevision: 0 } });
  const mode = page.locator("#portfolio-background-updates");
  const calls = () => page.evaluate(() => window.calls.filter(c => c.method.startsWith("services.")).map(c => c.method));
  const visibility = async (...events) => {
    await page.evaluate(events => {
      for (const value of events) {
        if (typeof value === "boolean") window.setMarketVisible(value);
        else {
          Object.defineProperty(document, "visibilityState", { configurable: true, value });
          Object.defineProperty(document, "hidden", { configurable: true, value: value === "hidden" });
          document.dispatchEvent(new Event("visibilitychange"));
        }
      }
    }, events);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  assert.deepEqual(await calls(), []);
  await visibility("hidden", true, true);
  assert.deepEqual(await calls(), [], "selecting the tab while the window is hidden must not attach or set defaults");
  await visibility(false, "visible", "hidden", true);
  assert.deepEqual(await calls(), []);
  await visibility("visible");
  assert.equal(await mode.inputValue(), "on-demand");
  const first = await calls();
  assert.equal(first.filter(method => method === "services.attach").length, 1);
  assert.equal(first.filter(method => method === "services.setDesired").length, 1);
  const inspect = page.locator("#portfolio-service-refresh");
  await inspect.focus();
  await visibility(true, true, "visible");
  assert.ok(await inspect.evaluate(el => document.activeElement === el));
  assert.deepEqual(await calls(), first);

  await mode.selectOption("always");
  const optedIn = await calls();
  await visibility("hidden");
  await page.evaluate(() => window.changePhase("paused"));
  assert.equal(await page.textContent("#portfolio-service-state"), "已暂停");
  assert.deepEqual(await calls(), optedIn, "a hidden view can reflect the service state without requesting quotes");
  await visibility(false, "visible", true, true);
  assert.equal(await mode.inputValue(), "always");
  const restored = await calls();
  for (const method of ["services.detach", "services.attach", "services.control", "services.setDesired"])
    assert.equal(restored.filter(m => m === method).length, optedIn.filter(m => m === method).length);
  await inspect.click();
  assert.deepEqual(await calls(), [...restored, "services.get"]);
  assert.ok(await page.evaluate(() => window.calls.every(c => c.method !== "process.spawn")));
  assert.deepEqual(errors, []);
});

test("holdings without a ledger can inspect, choose and recover service modes without collecting", async t => {
  const { page, errors } = await marketPage(t);
  const mode = page.locator("#portfolio-background-updates");
  const action = page.locator("#portfolio-quote-stop");
  const status = page.locator("#portfolio-service-state");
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

test("first open distinguishes public market refresh from empty on-demand subscriptions", async t => {
  const { page, errors } = await marketPage(t, { firstOpen: true, width: 320, initial: { desiredRevision: 0 } });
  await page.waitForFunction(() => window.calls.some(c => c.method === "process.spawn" &&
    c.params.entryHandle === "build-market-pulse" && !c.params.args.includes("--read-local")));
  assert.equal(await page.locator('[data-module-tab="today"]').getAttribute("aria-selected"), "true");
  const notice = page.locator("#market-network-notice");
  assert.match(await notice.innerText(), /联网/);
  assert.ok(await notice.evaluate(el => el.scrollWidth <= el.clientWidth));
  await notice.locator("button").click();
  await page.locator("#portfolio-empty").waitFor();
  assert.match(await page.locator("#portfolio-service-hint").innerText(), /暂无订阅/);
  assert.equal(await page.evaluate(() => window.calls.some(c => c.params.entryHandle === "fetch-holding-quotes")), false);
  assert.deepEqual(errors, []);
});

test("an empty project can stop both automatic collections, retaining its choice across same-path projects and trust changes", async t => {
  const { page, errors } = await marketPage(t, { firstOpen: true, width: 320, hangSelection: true });
  const toggle = page.locator("#selection-auto-refresh");
  const ready = () => page.waitForFunction(() => !document.querySelector("#selection-refresh-once").disabled &&
    !document.querySelector("#selection-auto-refresh").disabled);
  const pending = project => page.waitForFunction(project => window.calls.filter(c => c.project === project &&
    c.method === "process.spawn" && ["build-market-pulse", "build-a-share-selection"].includes(c.params.entryHandle) &&
    !c.params.args.includes("--read-local")).length === 2, project);
  await pending("A");
  assert.ok(await page.locator(".selection-refresh-settings").evaluate(el => el.scrollWidth <= el.clientWidth));
  await toggle.uncheck();
  await ready();
  assert.match(await page.locator("#selection-status").innerText(), /暂无可用的本地选股快照/);
  assert.deepEqual(await page.evaluate(() => window.calls.filter(c => c.method === "process.cancel")
    .map(c => c.params.processId).sort()), ["Abuild-a-share-selection", "Abuild-market-pulse"]);
  await page.evaluate(() => window.switchMarket("B"));
  await pending("B");
  assert.equal(await toggle.isChecked(), true);
  await page.evaluate(() => window.switchMarket("A"));
  await ready();
  assert.equal(await toggle.isChecked(), false);
  await page.evaluate(() => window.switchMarket("A", false));
  assert.equal(await toggle.isDisabled(), true);
  await page.evaluate(() => window.switchMarket("A"));
  await ready();
  assert.equal(await toggle.isChecked(), false);
  assert.equal(await page.evaluate(() => window.calls.filter(c => c.project === "A" &&
    c.method === "process.spawn" && ["build-market-pulse", "build-a-share-selection"].includes(c.params.entryHandle) &&
    !c.params.args.includes("--read-local")).length), 2);
  assert.equal(await page.evaluate(() => window.calls.some(c => c.method === "services.setDesired")), false);
  assert.deepEqual(errors, []);
});

for (const initial of [{ desired: "off", phase: "stopped" }, { desired: "always", phase: "paused" }]) {
  test(`restored ${initial.phase} holdings stay local until a manual history request`, async t => {
    const { page, errors } = await marketPage(t, { ledger: true, initial });
    const historyCalls = () => page.evaluate(() => window.calls.filter(c =>
      c.method === "process.spawn" && c.params.entryHandle === "fetch-holding-quotes").length);
    await page.waitForFunction(() => !document.querySelector("#portfolio-total-base").textContent.includes("计算中"));
    await page.locator("#portfolio-service-refresh").click();
    assert.equal(await historyCalls(), 0);
    assert.equal(await page.evaluate(() => window.calls.some(c => ["services.control", "services.setDesired"].includes(c.method))), false);
    const manual = page.locator("#portfolio-history-sync");
    assert.match(await manual.innerText(), /联网/);
    await manual.click();
    await page.waitForFunction(() => window.calls.some(c => c.params.entryHandle === "fetch-holding-quotes"));
    assert.equal(await historyCalls(), 1);
    assert.equal(await page.locator("#portfolio-background-updates").inputValue(), initial.desired);
    assert.deepEqual(errors, []);
  });
}

test("pausing an active service cancels an automatic history job and preserves its mode", async t => {
  const { page, errors } = await marketPage(t, {
    ledger: true, initial: { desired: "on-demand", phase: "running" }, hangHistory: true,
  });
  await page.waitForFunction(() => window.calls.some(c => c.params.entryHandle === "fetch-holding-quotes"));
  await page.locator("#portfolio-quote-stop").click();
  assert.equal(await page.locator("#portfolio-service-state").innerText(), "已暂停");
  assert.equal(await page.locator("#portfolio-background-updates").inputValue(), "on-demand");
  assert.equal(await page.evaluate(() => window.calls.filter(c =>
    c.method === "process.cancel" && c.params.processId === "pending-history").length), 1);
  await page.locator("#portfolio-service-refresh").click();
  assert.equal(await page.evaluate(() => window.calls.filter(c => c.params.entryHandle === "fetch-holding-quotes").length), 1);
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  await page.waitForFunction(() => document.querySelector("#portfolio-service-state").textContent === "已暂停");
  assert.equal(await page.evaluate(() => window.calls.filter(c => c.params.entryHandle === "fetch-holding-quotes").length), 1);
  await page.locator("#portfolio-quote-stop").click();
  await page.waitForFunction(() => window.calls.filter(c => c.params.entryHandle === "fetch-holding-quotes").length === 2);
  assert.deepEqual(await page.evaluate(() => window.calls.filter(c => c.method === "services.control").map(c => c.params.action)),
    ["pause", "resume"]);
  assert.deepEqual(errors, []);
});

test("a pause from another window cancels hidden holdings history without fetching a snapshot", async t => {
  const { page, errors } = await marketPage(t, {
    ledger: true, initial: { desired: "always", phase: "running" }, hangHistory: true,
  });
  await page.waitForFunction(() => window.calls.some(c => c.params.entryHandle === "fetch-holding-quotes"));
  await page.locator('[data-module-tab="stock"]').click();
  const checkpoint = await page.evaluate(() => {
    const at = window.calls.length;
    window.changePhase("paused");
    return at;
  });
  await page.waitForFunction(() => window.calls.some(c => c.method === "process.cancel" && c.params.processId === "pending-history"));
  assert.equal(await page.evaluate(n => window.calls.slice(n).some(c => c.method === "services.read"), checkpoint), false);
  assert.deepEqual(errors, []);
});

test("turning off always-on quotes before a delayed history launch blocks the late process", async t => {
  const { page, errors } = await marketPage(t, {
    ledger: true, initial: { desired: "always", phase: "running" }, hangHistory: "setup",
  });
  await page.waitForFunction(() => !!window.finishSetup);
  await page.locator("#portfolio-background-updates").selectOption("off");
  await page.evaluate(() => window.finishSetup());
  await page.waitForFunction(() => !document.querySelector("#portfolio-history-sync").disabled);
  assert.equal(await page.locator("#portfolio-service-state").innerText(), "已停止");
  assert.equal(await page.evaluate(() => window.calls.some(c => c.params.entryHandle === "fetch-holding-quotes")), false);
  assert.equal(await page.evaluate(() => window.calls.some(c => c.method === "workspace.writeText")), false);
  assert.deepEqual(errors, []);
});

test("a slow watchlist cannot clear last session's subscriptions when reopening Holdings", async t => {
  const { page, errors } = await marketPage(t, { watchMode: "delay" });
  await page.waitForFunction(() => Boolean(window.releaseWatch));
  const configs = () => page.evaluate(() => window.calls.filter(c => c.method === "services.configure").map(c => c.params.config.subscriptions));
  assert.deepEqual(await configs(), []);
  await page.evaluate(() => window.releaseWatch());
  await page.waitForFunction(() => window.calls.some(c => c.method === "services.configure"));
  assert.deepEqual(await configs(), [[{ market: "us", symbol: "DEMO" }]]);
  assert.deepEqual(errors, []);
});

test("failed watchlist reads preserve subscriptions until a confirmed reload", async t => {
  const { page, errors } = await marketPage(t, { watchMode: "fail" });
  await page.locator("#portfolio-background-updates").selectOption("always");
  await page.waitForFunction(() => !document.querySelector("#watch-storage-recovery").hidden);
  assert.equal(await page.evaluate(() => window.calls.some(c => c.method === "services.configure")), false);
  assert.match(await page.locator("#portfolio-service-hint").innerText(), /保留.*订阅/);
  await page.evaluate(() => { window.watchMode = "ready"; });
  await page.locator('[data-module-tab="watch"]').click();
  await page.locator("#watch-storage-reload").click();
  await page.waitForFunction(() => window.calls.some(c => c.method === "services.configure"));
  assert.deepEqual(await page.evaluate(() => window.calls.filter(c => c.method === "services.configure")
    .map(c => c.params.config.subscriptions)), [[{ market: "us", symbol: "DEMO" }]]);
  assert.deepEqual(errors, []);
});

test("an empty service and a recovered status read show accurate hints at 320px", async t => {
  const { page, errors } = await marketPage(t, { width: 320 });
  await page.locator("#portfolio-background-updates").selectOption("always");
  const hint = page.locator("#portfolio-service-hint");
  await page.evaluate(() => { window.offline = true; });
  await page.locator("#portfolio-service-refresh").click();
  assert.match(await hint.innerText(), /暂时无法连接/);
  await page.evaluate(() => { window.offline = false; window.changePhase("running"); });
  assert.equal(await page.locator("#portfolio-service-state").textContent(), "运行中");
  assert.match(await hint.innerText(), /暂无订阅/);
  assert.doesNotMatch(await hint.innerText(), /暂时无法连接/);
  assert.ok(await page.locator(".portfolio-service").evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.deepEqual(errors, []);
});

test("switching A → B → A fences delayed writes and callbacks from each prior attachment", async t => {
  const { page, errors } = await marketPage(t);
  const mode = page.locator("#portfolio-background-updates");
  const status = page.locator("#portfolio-service-state");
  await page.evaluate(() => { window.keepOldEvent(); window.delayDesired = true; });
  await mode.selectOption("on-demand");
  await page.waitForFunction(() => Boolean(window.deliverReceipt));
  await page.evaluate(() => window.switchMarket("B"));
  await page.waitForFunction(() => document.querySelector("#portfolio-service-state").textContent === "已暂停");
  assert.equal(await mode.inputValue(), "always");
  await page.evaluate(() => window.oldEvent());
  assert.equal(await status.textContent(), "已暂停");
  await page.evaluate(() => window.switchMarket("A"));
  await page.waitForFunction(() => document.querySelector("#portfolio-background-updates").value === "on-demand");
  await page.evaluate(() => { window.changePhase("paused"); window.deliverReceipt(); });
  assert.equal(await status.textContent(), "已暂停");
  assert.equal(await mode.isEnabled(), true);
  assert.deepEqual(await page.evaluate(() => window.calls.filter(c => c.method === "services.setDesired").map(c => c.project)), ["A"]);
  assert.deepEqual(errors, []);
});

test("trust loss during a change clears the controls and rechecks Host state only after recovery", async t => {
  const { page, errors } = await marketPage(t);
  const mode = page.locator("#portfolio-background-updates");
  await page.evaluate(() => { window.delayDesired = true; });
  await mode.selectOption("always");
  await page.waitForFunction(() => Boolean(window.deliverReceipt));
  await page.evaluate(() => {
    window.switchMarket("A", false);
    window.deliverReceipt();
    window.changePhase("paused");
  });
  assert.equal(await mode.isDisabled(), true);
  assert.equal(await mode.inputValue(), "");
  assert.equal(await page.locator("#portfolio-quote-stop").isDisabled(), true);
  assert.match(await page.locator("#portfolio-service-hint").innerText(), /信任/u);
  await page.evaluate(() => window.switchMarket("A"));
  await page.waitForFunction(() => document.querySelector("#portfolio-background-updates").value === "always");
  assert.equal(await page.locator("#portfolio-service-state").textContent(), "已暂停");
  await page.evaluate(() => window.switchMarket("A", true, false));
  assert.equal(await mode.isDisabled(), true);
  assert.equal(await mode.inputValue(), "");
  await page.evaluate(() => window.switchMarket("A"));
  await page.waitForFunction(() => document.querySelector("#portfolio-background-updates").value === "always");
  assert.equal(await page.evaluate(() => window.calls.filter(c => c.method.startsWith("services.") && !c.trusted).length), 0);
  assert.equal(await page.evaluate(() => window.calls.filter(c => c.method === "services.setDesired").length), 1);
  assert.deepEqual(errors, []);
});

test("a cached page detaches once and reads the current service when restored", async t => {
  const { page, errors } = await marketPage(t);
  await page.locator("#portfolio-background-updates").selectOption("always");
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.changePhase("paused");
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  await page.waitForFunction(() => document.querySelector("#portfolio-service-state").textContent === "已暂停");
  assert.equal(await page.locator("#portfolio-background-updates").inputValue(), "always");
  assert.equal(await page.locator("#portfolio-quote-stop").innerText(), "继续行情");
  const calls = await page.evaluate(() => window.calls);
  assert.equal(calls.filter(c => c.method === "services.attach").length, 2);
  assert.equal(calls.filter(c => c.method === "services.detach").length, 1);
  assert.equal(calls.filter(c => c.method === "services.setDesired").length, 1);
  assert.deepEqual(errors, []);
});

test("pagehide releases a delayed attachment but never detaches a restored page using the same guest", async t => {
  const { page, errors } = await marketPage(t);
  for (const restore of [false, true]) {
    await page.evaluate(() => {
      window.holdAttach = true;
      window.finishAttach = null;
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await page.waitForFunction(() => !!window.finishAttach);
    const start = await page.evaluate(() => window.calls.length);
    await page.evaluate(restore => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      if (restore) window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    }, restore);
    if (restore) await page.waitForFunction(() => document.querySelector("#portfolio-background-updates").value === "off");
    const after = await page.evaluate(async n => {
      window.finishAttach();
      await new Promise(resolve => setTimeout(resolve, 0));
      return window.calls.slice(n);
    }, start);
    assert.deepEqual(after.filter(c => c.method === "services.detach").map(c => c.params.attachId), restore ? [] : ["A"]);
    if (!restore) {
      assert.equal(after.some(c => c.method !== "services.detach"), false);
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
      await page.waitForFunction(() => document.querySelector("#portfolio-background-updates").value === "off");
    }
  }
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

function serviceHarness({ initial, respond, getContext = () => context, symbols = () => [], onQuotes }) {
  let listener, timer;
  const calls = [], updates = [];
  const state = { desired: "always", desiredRevision: 1, phase: "running", configRevision: 1, generation: 1, ...initial };
  const controller = createSharedMarketController({
    getContext, request: { cancel() {} }, symbols,
    onUpdate: (quotes, status) => {
      updates.push(status);
      if (!status.preserve) onQuotes?.(quotes);
    },
    schedule: fn => { timer = fn; return 1; },
    unschedule: () => { timer = null; },
    onHostEvent: (_, callback) => { listener = callback; return () => { listener = null; }; },
    async hostCall(method, params) {
      calls.push({ method, params });
      const custom = respond?.(method, params, state);
      if (custom !== undefined) return custom;
      if (method === "services.get") return structuredClone(state);
      if (method === "services.read") return { unchanged: true };
      if (method === "services.attach") return { attachId: "owner", state: structuredClone(state) };
      if (method === "services.configure") return { configRevision: state.configRevision };
      if (method === "services.detach") return {};
      throw Error("Unexpected " + method);
    },
  });
  return {
    controller, state, calls, updates,
    listener: () => listener,
    notify: channel => listener({ name: "market-feed", state: structuredClone(state), channel }),
    async poll() {
      timer?.();
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

function delayedQuoteHarness() {
  const symbol = { market: "us", symbol: "DEMO" };
  const now = new Date("2026-10-28T14:00:00Z");
  const snapshot = seq => {
    const quote = normalizeQuoteV2({ symbol: symbol.symbol, price: seq, asOf: now.toISOString(), source: "fixture" }, { ...symbol, now });
    return { seq, value: { format: "quant.quotes/2", items: { "us:DEMO": quote } } };
  };
  const prices = [];
  let nextRead, latest = 1;
  const f = serviceHarness({
    symbols: () => [symbol],
    initial: { phase: "paused" },
    onQuotes: quotes => prices.push(quotes.get("DEMO").price),
    respond(method, params) {
      if (method !== "services.read") return;
      const response = params.afterSeq === latest ? { unchanged: true } : snapshot(latest);
      const delayed = nextRead;
      nextRead = null;
      return delayed ? delayed.then(() => response) : response;
    },
  });
  return {
    ...f, prices,
    hold() {
      let finish;
      nextRead = new Promise((resolve, reject) => {
        finish = error => error ? reject(error) : resolve();
      });
      return finish;
    },
    publish(seq) { latest = seq; f.notify("quotes"); },
    reads: () => f.calls.filter(c => c.method === "services.read").map(c => c.params.afterSeq),
    settle: () => new Promise(resolve => setImmediate(resolve)),
  };
}

test("restoring a connected view reads once and checks changes during a failed read exactly once", async () => {
  const f = delayedQuoteHarness();
  f.controller.setActive(true);
  await f.settle();
  assert.deepEqual(f.reads(), [undefined, 1], "hydrate before attach and verify after configuration");
  f.controller.setActive(false);
  f.publish(2);
  const start = f.calls.length;
  f.controller.setActive(true);
  await f.settle();
  assert.deepEqual(f.calls.slice(start).map(c => c.method), ["services.get", "services.read"]);
  assert.deepEqual(f.prices, ["1", "2"]);
  const beforeBurst = f.reads().length;
  const fail = f.hold();
  f.publish(3);
  for (let i = 4; i <= 14; i++) f.publish(i);
  assert.deepEqual(f.reads().slice(beforeBurst), [2]);
  fail(Error("OFFLINE"));
  await f.settle();
  assert.deepEqual(f.reads().slice(beforeBurst), [2, 2]);
  assert.deepEqual(f.prices, ["1", "2", "14"]);
  f.controller.dispose();
});

test("restoring while a previous snapshot is pending catches up with changes received while hidden", async () => {
  const f = delayedQuoteHarness();
  f.controller.setActive(true);
  await f.settle();
  f.controller.setActive(false);
  const finish = f.hold();
  f.controller.setActive(true);
  await f.settle();
  f.controller.setActive(false);
  f.publish(2);
  f.controller.setActive(true);
  f.controller.setActive(true);
  finish();
  await f.settle();
  assert.deepEqual(f.prices, ["1", "2"]);
  assert.deepEqual(f.reads(), [undefined, 1, 1, 1]);
  assert.equal(f.calls.filter(c => c.method === "services.attach").length, 1);
  f.controller.dispose();
});

test("hidden and replaced guests never replay pending quote notifications into a restored view", async () => {
  const f = delayedQuoteHarness();
  f.controller.setActive(true);
  await f.settle();
  const finish = f.hold();
  f.publish(2);
  f.publish(3);
  f.controller.setActive(false);
  f.publish(4);
  finish();
  await f.settle();
  assert.deepEqual(f.reads(), [undefined, 1, 1]);
  f.controller.setActive(true);
  await f.settle();
  assert.equal(f.prices.at(-1), "4");
  const stale = f.listener();
  const release = f.hold();
  f.publish(5);
  f.publish(6);
  f.controller.dispose();
  assert.equal(f.listener(), null);
  f.controller.restoreFromCache();
  f.controller.setActive(true);
  await f.settle();
  assert.equal(f.prices.at(-1), "6");
  const beforeBurst = f.reads().length;
  const complete = f.hold();
  f.publish(7);
  f.publish(8);
  stale({ name: "market-feed", channel: "quotes" });
  release();
  await f.settle();
  f.publish(9);
  assert.deepEqual(f.reads().slice(beforeBurst), [6]);
  assert.equal(f.prices.at(-1), "6");
  complete();
  await f.settle();
  assert.deepEqual(f.reads().slice(beforeBurst), [6, 7]);
  assert.deepEqual(f.prices.slice(-3), ["6", "7", "9"]);
  assert.equal(f.calls.filter(c => c.method === "services.attach").length, 2);
  assert.equal(f.calls.filter(c => c.method === "services.control").length, 0);
  f.controller.dispose();
});

test("watch edits during subscription sync coalesce and a newer window invalidates the displayed count", async () => {
  let release, start;
  const entered = new Promise(resolve => { start = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  let items = [{ market: "us", symbol: "FIRST" }];
  const configs = [];
  const f = serviceHarness({
    symbols: () => items,
    respond(method, params, state) {
      if (method !== "services.configure") return;
      configs.push(params.config.subscriptions);
      const configRevision = ++state.configRevision;
      if (configs.length === 1) {
        start();
        return pending.then(() => ({ configRevision }));
      }
      return { configRevision };
    },
  });
  f.controller.setActive(true);
  await entered;
  items = [{ market: "us", symbol: "LATER" }];
  f.controller.syncSubscriptions();
  items = [];
  f.controller.syncSubscriptions();
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(configs, [[{ market: "us", symbol: "FIRST" }], []]);
  assert.equal(f.updates.at(-1).subscriptionCount, 0);
  f.state.configRevision++;
  f.notify();
  assert.equal(f.updates.at(-1).subscriptionCount, undefined);
  assert.equal(f.calls.some(c => c.method === "services.control"), false);
  f.controller.dispose();
});

test("a pause receipt cannot replace a newer same-generation resume from a second window", async () => {
  let release;
  const fixture = serviceHarness({
    respond(method, params, state) {
      if (method !== "services.control") return;
      const paused = { ...state, phase: "paused", controls: [{ action: "pause", requestKey: params.requestKey }] };
      return new Promise(resolve => { release = () => resolve(paused); });
    },
  });
  fixture.controller.setActive(true);
  await fixture.controller.refresh();
  const pending = fixture.controller.pause(true);
  fixture.state.phase = "paused";
  fixture.notify();
  fixture.state.phase = "starting";
  fixture.notify();
  release();
  await pending;
  assert.equal(fixture.updates.at(-1).phase, "starting");
  fixture.controller.dispose();
});

test("failed first-use startup is not resubmitted on every timer tick", async () => {
  const fixture = serviceHarness({
    initial: { desired: "off", desiredRevision: 0, phase: "stopped" },
    respond(method) {
      if (method === "services.setDesired") throw Error("SERVICE_CAPACITY");
    },
  });
  fixture.controller.setActive(true);
  await fixture.controller.refresh();
  await fixture.poll();
  await fixture.poll();
  assert.equal(fixture.calls.filter(call => call.method === "services.setDesired").length, 1);
  assert.equal(fixture.updates.at(-1).desired, "off");
  fixture.controller.dispose();
});

test("a stale window never writes old subscriptions over a newer Host configuration after a conflict", async () => {
  const fixture = serviceHarness({
    respond(method, params, state) {
      if (method === "services.configure") {
        state.configRevision++;
        throw Error("SERVICE_CONFIG_CONFLICT");
      }
    },
  });
  fixture.controller.setActive(true);
  await fixture.controller.refresh();
  await fixture.poll();
  assert.equal(fixture.calls.filter(call => call.method === "services.configure").length, 1);
  assert.equal(fixture.updates.at(-1).failed, true);
  fixture.controller.dispose();
});

test("a failed status check marks the state unknown until a confirmed read arrives", async () => {
  let unavailable = false;
  const fixture = serviceHarness({
    respond(method) {
      if (method === "services.get" && unavailable) throw Error("SERVICE_UNAVAILABLE");
    },
  });
  await fixture.controller.inspect();
  unavailable = true;
  await assert.rejects(fixture.controller.inspect(), /SERVICE_UNAVAILABLE/u);
  assert.equal(fixture.updates.at(-1).desired, undefined);
  assert.equal(fixture.updates.at(-1).phase, undefined);
  unavailable = false;
  fixture.state.phase = "paused";
  await fixture.controller.inspect();
  assert.equal(fixture.updates.at(-1).phase, "paused");
  fixture.controller.dispose();
});

test("revoking trust aborts scheduled controls even when the Host scheduler scope does not change", async () => {
  let clock = 0, timer;
  const calls = [];
  const binding = { ...context, trusted: true };
  const scheduler = createPanelHostCallScheduler({
    currentScope: () => 1,
    now: () => clock, maxCalls: 1, backgroundCalls: 1, windowMs: 100,
    schedule: fn => { timer = fn; return fn; },
    cancelSchedule: () => { timer = null; },
    async invoke(method) {
      calls.push(method);
      return { desired: "off", desiredRevision: 4, configRevision: 0, phase: "stopped" };
    },
  });
  const controller = createSharedMarketController({
    hostCall: scheduler.call, getContext: () => binding, symbols: () => [],
    request: { cancel() {} }, onUpdate() {},
  });
  controller.setActive(false);
  await controller.inspect();
  const pending = assert.rejects(controller.setDesired("always"), /切换/u);
  assert.equal(scheduler.snapshot().queued, 1);
  binding.trusted = false;
  controller.setActive(false);
  assert.equal(scheduler.snapshot().queued, 0);
  binding.trusted = true;
  controller.setActive(false);
  clock = 200;
  timer?.();
  await pending;
  assert.deepEqual(calls, ["services.get"]);
  controller.dispose();
});

test("a day of failed polls recovers to a paused service and keeps one listener and timer", async () => {
  let offline = false;
  const timers = new Set(), listeners = new Set(), calls = [], updates = [];
  const state = { desired: "always", desiredRevision: 2, configRevision: 4, generation: 1, phase: "running" };
  const client = createSharedMarketController({
    getContext: () => context, symbols: () => [], request: { cancel() {} },
    schedule(fn, delay) {
      assert.equal(delay, 60_000);
      timers.add(fn);
      return fn;
    },
    unschedule: fn => timers.delete(fn),
    onHostEvent: (_, fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    onUpdate: (_, status) => updates.push(status),
    async hostCall(method, params) {
      calls.push(method);
      if (offline) throw Error("SERVICE_UNAVAILABLE");
      if (method === "services.attach") return { attachId: "same", state: structuredClone(state) };
      if (method === "services.get") return structuredClone(state);
      if (method === "services.configure") return { configRevision: state.configRevision };
      if (method === "services.read") return { unchanged: true };
      if (method === "services.detach") return {};
      if (method === "services.control" && params.action === "resume") {
        state.phase = "running";
        return structuredClone(state);
      }
      throw Error("Unexpected " + method);
    },
  });
  const poll = async () => {
    assert.equal(listeners.size, 1);
    assert.equal(timers.size, 1);
    const [fn] = timers;
    timers.delete(fn);
    fn();
    await new Promise(resolve => setImmediate(resolve));
  };
  client.setActive(true);
  await client.refresh();
  offline = true;
  const start = calls.length;
  for (let i = 0; i < 24 * 60; i++) await poll();
  assert.equal(calls.length - start, 1440);
  assert.ok(calls.slice(start).every(method => method === "services.get"));
  assert.equal(updates.at(-1).phase, undefined);
  offline = false;
  state.phase = "paused";
  await poll();
  assert.equal(updates.at(-1).phase, "paused");
  await client.pause(false);
  assert.equal(updates.at(-1).phase, "running");
  assert.equal(calls.filter(m => m === "services.control").length, 1);
  assert.equal(calls.filter(m => m === "services.attach").length, 1);
  const [lateTimer] = timers;
  const [lateEvent] = listeners;
  client.dispose();
  client.dispose();
  assert.equal(listeners.size, 0);
  assert.equal(timers.size, 0);
  assert.equal(calls.filter(m => m === "services.detach").length, 1);
  const end = calls.length;
  lateTimer();
  lateEvent({ name: "market-feed", state });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, end);
  client.restoreFromCache();
  client.setActive(true);
  await client.refresh();
  const restored = calls.length;
  lateTimer();
  lateEvent({ name: "market-feed", state });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, restored, "the restored guest must not poll from an obsolete timer");
  assert.equal(timers.size, 1);
  assert.equal(listeners.size, 1);
  client.dispose();
  assert.equal(timers.size, 0);
  assert.equal(listeners.size, 0);
});

test("multiple windows converge and closing the last one never restarts a paused or stopped service", async () => {
  const state = { desired: "always", desiredRevision: 3, configRevision: 1, generation: 1, phase: "running" };
  const guests = new Set(), writes = [], detached = [], calls = [];
  function open(guest) {
    const updates = [];
    const controller = createSharedMarketController({
      getContext: () => context, request: { cancel() {} }, symbols: () => [],
      schedule: () => 1, unschedule() {},
      onUpdate: (_, value) => updates.push(value),
      onHostEvent: (_, notify) => { guests.add(notify); return () => guests.delete(notify); },
      async hostCall(method, params) {
        calls.push([guest, method]);
        if (method === "services.get") return structuredClone(state);
        if (method === "services.read") return { unchanged: true };
        if (method === "services.configure") return { configRevision: state.configRevision };
        if (method === "services.attach") return { attachId: guest, state: structuredClone(state) };
        if (method === "services.detach") { detached.push(params.attachId); return {}; }
        if (method === "services.setDesired") {
          assert.equal(params.expectedRevision, state.desiredRevision);
          writes.push(params.desired);
          state.desired = params.desired;
          state.desiredRevision++;
          state.phase = params.desired === "off" ? "stopped" : "running";
        } else if (method === "services.control") {
          writes.push(params.action);
          state.phase = params.action === "pause" ? "paused" : "running";
        } else throw Error(method);
        for (const notify of guests) notify({ name: "market-feed", state: structuredClone(state) });
        return structuredClone(state);
      },
    });
    controller.setActive(true);
    return { controller, latest: () => updates.at(-1) };
  }
  const a = open("A"), b = open("B");
  await Promise.all([a.controller.refresh(), b.controller.refresh()]);
  await a.controller.pause(true);
  assert.equal(b.latest().phase, "paused");
  a.controller.dispose();
  b.controller.dispose();
  assert.equal(guests.size, 0);
  const reopened = open("C");
  await reopened.controller.refresh();
  assert.equal(reopened.latest().phase, "paused");
  assert.equal(reopened.latest().desired, "always");
  await reopened.controller.setDesired("off");
  reopened.controller.dispose();
  const final = open("D");
  await final.controller.refresh();
  assert.equal(final.latest().desired, "off");
  final.controller.dispose();
  // A late refresh scheduled before pagehide must not reacquire a guest.
  const issued = calls.length;
  await a.controller.refresh();
  assert.deepEqual(calls.slice(issued), []);
  assert.equal(guests.size, 0);
  assert.deepEqual(detached, ["A", "B", "C", "D"]);
  assert.deepEqual(writes, ["pause", "off"]);
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";

const root = new URL("../../../apps/quant-lab/app/", import.meta.url);

async function withOfflinePanel(check) {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: "block" });
    const unexpected = [];
    await context.route("**/*", async route => {
      const url = new URL(route.request().url());
      const path = url.pathname.slice(1);
      if (url.origin !== "https://quant-idle.test" ||
          !/^(?:index\.html|(?:modules\/)?[\w-]+\.(?:css|m?js))$/u.test(path)) {
        unexpected.push(url.href);
        return route.abort();
      }
      const contentType = path.endsWith(".html") ? "text/html" :
        path.endsWith(".css") ? "text/css" : "text/javascript";
      return route.fulfill({ body: await readFile(new URL(path, root)), contentType });
    });
    await context.addInitScript(() => {
      const host = { cwd: "/fixture/idle", trusted: true, visible: true,
        availableMethods: ["storage.get", "workspace.list"] };
      const calls = [], intents = [], listeners = new Set(), intervals = new Map();
      let id = 0;
      window.__quantLabNow = "2026-10-28T02:00:00.000Z";
      window.setInterval = (tick, ms) => {
        if (ms !== 1000) throw Error("Unexpected interval");
        intervals.set(++id, tick);
        return id;
      };
      window.clearInterval = key => intervals.delete(key);
      window.codeshellPanel = {
        registerTool() {},
        getContext: async () => ({ ...host }),
        on(name, handler) {
          if (name === "context.changed") listeners.add(handler);
          return () => listeners.delete(handler);
        },
        async call(method, params) {
          calls.push(method);
          if (method === "storage.get") return params.key.startsWith("selectionAutoRefresh.")
            ? { format: "quant.selection-refresh/1", enabled: false } : null;
          // Count attempted saves without persisting a value, even in memory.
          if (method === "storage.set") { intents.push(params.key.split(".")[0]); return null; }
          if (method === "workspace.list") return { entries: [] };
          if (method === "process.find") return { available: false };
          throw Error(`Blocked fixture method: ${method}`);
        },
      };
      window.idle = {
        calls, intents, intervals,
        tick(seconds) {
          for (let i = 0; i < seconds; i++) {
            window.__quantLabNow = new Date(Date.parse(window.__quantLabNow) + 1000).toISOString();
            for (const tick of [...intervals.values()]) tick();
          }
        },
        showHost(visible) {
          host.visible = visible;
          for (const handler of listeners) handler({ ...host });
        },
      };
    });
    const page = await context.newPage();
    page.on("pageerror", error => unexpected.push(error.message));
    await page.goto("https://quant-idle.test/index.html");
    const ready = () => page.waitForFunction(() =>
      document.querySelector("#live-market-countdown").textContent === "自动刷新已关闭" &&
      !document.querySelector("#selection-auto-refresh").disabled &&
      document.querySelector("#live-market-board").getAttribute("aria-busy") === "false",
      null, { timeout: 6000 });
    await ready();
    await check(page, ready);
    assert.deepEqual(await page.evaluate(() => window.idle.calls.filter(method =>
      ["process.spawn", "tasks.start", "workspace.writeText", "agent.task.start"].includes(method))), []);
    assert.deepEqual(unexpected, []);
    await context.close();
  } finally {
    await browser.close();
  }
}

test("market clock preserves idle text selection and pauses while hidden", t =>
  withOfflinePanel(async (page, ready) => {
    const realtime = page.locator("#live-market-realtime");
    assert.equal(await realtime.isVisible(), false);
    const hiddenTimers = await page.evaluate(() => window.idle.intervals.size);
    await page.click('button[data-home-section="market"]');
    assert.equal(await realtime.isVisible(), true);
    const result = await page.evaluate(() => {
      const { intervals, tick, showHost, calls } = window.idle;
      const node = key => document.querySelector(`#live-market-${key}`);
      const focus = node("refresh");
      focus.focus();
      const original = node("coverage").firstChild;
      const selection = window.getSelection();
      selection.setBaseAndExtent(original, 0, original, original.length);
      const expected = selection.toString();
      const monitor = new MutationObserver(() => {});
      monitor.observe(node("realtime"), { subtree: true, childList: true, attributes: true });
      const initialProbes = calls.filter(method => method === "process.find").length;
      tick(6);
      const updates = monitor.takeRecords().map(record => record.target.id);
      const clock = node("clock").textContent;
      showHost(false);
      tick(10);
      const paused = intervals.size === 0 && node("clock").textContent === clock;
      showHost(true);
      showHost(true);
      const restored = node("clock").textContent;
      const same = original === node("coverage").firstChild;
      monitor.disconnect();
      return { expected, selected: selection.toString(), same, focused: document.activeElement === focus,
        updates, clock, paused, restored, timers: intervals.size, initialProbes };
    });
    assert.equal(result.expected, "0 / 6");
    assert.equal(result.selected, result.expected);
    assert.equal(result.same, true);
    assert.equal(result.focused, true);
    assert.deepEqual(result.updates, Array(6).fill("live-market-clock"));
    assert.equal(result.clock, "10:00:06");
    assert.equal(result.paused, true);
    assert.equal(result.restored, "10:00:16");
    assert.equal(result.timers, 1);
    assert.equal(hiddenTimers, 0);
    await ready();
    await page.click('button[data-home-section="opportunity"]');
    assert.equal(await page.evaluate(() => window.idle.intervals.size), 0);
    await page.evaluate(() => window.idle.tick(3600));
    assert.equal(await page.textContent("#live-market-clock"), "10:00:16");
    await page.click('button[data-home-section="market"]');
    assert.equal(await page.textContent("#live-market-clock"), "11:00:16");
    // A Host restore cannot start ticking until the document is visible too.
    const counts = await page.evaluate(() => {
      const { intervals, showHost } = window.idle;
      const change = value => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value });
        document.dispatchEvent(new Event("visibilitychange"));
      };
      change("hidden");
      const hidden = intervals.size;
      showHost(false);
      showHost(true);
      const pending = intervals.size;
      change("visible");
      change("visible");
      return [hidden, pending, intervals.size];
    });
    assert.deepEqual(counts, [0, 0, 1]);
    await ready();
    const probes = await page.evaluate(() => window.idle.calls.filter(method => method === "process.find").length);
    t.diagnostic(JSON.stringify({ hiddenTimers, ...result, extraProbes: probes - result.initialProbes }));
    assert.equal(probes, result.initialProbes, "clock and visibility changes must not trigger new runtime probes");
  }));

test("background keyboard activation cannot refresh or navigate the panel", t =>
  withOfflinePanel(async page => {
    const refresh = page.locator("#selection-refresh-once");
    await page.waitForFunction(() => !document.querySelector("#selection-refresh-once").disabled);
    await refresh.evaluate(button => {
      window.idle.refreshClicks = 0;
      // Stop the click before any refresh handler can run.
      button.addEventListener("click", event => {
        event.preventDefault();
        event.stopImmediatePropagation();
        window.idle.refreshClicks++;
      }, true);
    });
    await refresh.focus();
    const show = visible => page.evaluate(visible => window.idle.showHost(visible), visible);
    const clicks = () => page.evaluate(() => {
      const count = window.idle.refreshClicks;
      window.idle.refreshClicks = 0;
      return count;
    });
    await page.keyboard.down("Space");
    await show(false);
    assert.equal(await page.evaluate(() => document.hidden), false);
    await show(true);
    await page.keyboard.up("Space");
    const interrupted = await clicks();
    await page.keyboard.down("Space");
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await page.keyboard.up("Space");
    const blurred = await clicks();
    await show(false);
    await page.keyboard.press("Enter");
    const hidden = await clicks();
    await show(true);
    await page.keyboard.down("Enter");
    await show(false);
    await show(true);
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    const held = await clicks();
    await page.keyboard.press("Space");
    const fresh = await clicks();
    await refresh.click({ timeout: 2500 });
    assert.equal(await clicks(), 1);
    await page.evaluate(() => document.activeElement.blur());
    await show(false);
    await page.keyboard.press("/");
    const active = await page.locator('[data-module-tab][aria-selected="true"]').getAttribute("data-module-tab");
    t.diagnostic(JSON.stringify({ interrupted, blurred, hidden, held, fresh, active }));
    assert.deepEqual({ interrupted, blurred, hidden, held, fresh, active },
      { interrupted: 0, blurred: 0, hidden: 0, held: 1, fresh: 1, active: "today" });
    await show(true);
    await page.keyboard.press("/");
    assert.equal(await page.evaluate(() => document.activeElement.id), "stock-diagnosis-symbol");
  }));

test("late research input and global Enter outside the active view never submit a save", t =>
  withOfflinePanel(async page => {
    await page.click("#module-tab-research");
    await page.waitForFunction(() => document.querySelector("#run-state").textContent === "已完成");
    await page.evaluate(() => {
      window.idle.intents.length = 0;
      document.activeElement.blur();
    });
    const saves = () => page.evaluate(() => window.idle.intents.splice(0));
    await page.evaluate(() => Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false }));
    await page.keyboard.press("Enter");
    const blurred = await saves();
    await page.evaluate(() => { delete document.hasFocus; });
    await page.focus("#research-advanced-loader > summary");
    await page.keyboard.press("Enter");
    const disclosure = await saves();
    await page.evaluate(() => {
      document.activeElement.blur();
      window.idle.showHost(false);
    });
    await page.keyboard.press("Enter");
    const hiddenEnter = await saves();
    await page.evaluate(() => {
      const fee = document.querySelector("#fee-bps");
      fee.value = "7";
      fee.dispatchEvent(new InputEvent("input", { bubbles: true }));
    });
    const hiddenInput = await saves();
    await page.evaluate(() => {
      const mode = document.querySelector("#signal-mode");
      mode.value = "edge";
      mode.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const hiddenChange = await saves();
    await page.evaluate(() => window.idle.showHost(true));
    await page.waitForFunction(() => !document.querySelector("#backtest-storage-reload").disabled);
    t.diagnostic(JSON.stringify({ hiddenEnter, hiddenInput, hiddenChange, blurred, disclosure }));
    assert.deepEqual({ hiddenEnter, hiddenInput, hiddenChange, blurred, disclosure },
      { hiddenEnter: [], hiddenInput: [], hiddenChange: [], blurred: [], disclosure: [] });
    assert.equal(await page.inputValue("#fee-bps"), "7");
    assert.equal(await page.inputValue("#signal-mode"), "edge");
    assert.equal(await page.textContent("#run-state"), "参数已变更");
    assert.match(await page.textContent("#backtest-storage-status"), /尚未保存/u);
    assert.equal(await page.locator("#research-advanced-loader").evaluate(el => el.open), true);
    await page.evaluate(() => document.activeElement.blur());
    await page.keyboard.press("Enter");
    assert.deepEqual(await saves(), ["configuration"]);
    await page.click("#module-tab-notes");
    await page.evaluate(() => document.activeElement.blur());
    await saves();
    await page.keyboard.press("Enter");
    assert.deepEqual(await saves(), []);
  }));

import { intradayCache } from "./market-overview-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";

const root = new URL("../../../apps/quant-lab/app/", import.meta.url);

async function withOfflinePanel(check, { automatic = false, cache = null, readOnly = false, preload = false, denyEntries = false, overview = null } = {}) {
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
    await context.addInitScript(({ automatic, cache, readOnly, preload, denyEntries, overview }) => {
      const host = { cwd: "/fixture/idle", trusted: true, visible: !preload,
        availableMethods: ["storage.get", "workspace.list"] };
      if (overview) {
        host.capabilities = { services: { version: 1 } };
        for (const method of ["read", "get", "attach", "detach", "configure", "setDesired", "control"])
          host.availableMethods.push("services." + method);
      }
      let background = true, sequence = 1;
      const calls = [], intents = [], listeners = new Set(), intervals = new Map(), denied = [], subscriptions = [];
      const events = new EventTarget();
      let id = 0;
      window.__quantLabNow = "2026-10-28T02:00:00.000Z";
      if (readOnly) window.__quantLabTestHostCallLimits = { now: () => Date.parse(window.__quantLabNow) };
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
          subscriptions.push(name);
          if (name === "context.changed") listeners.add(handler);
          const receive = event => handler(event.detail);
          if (cache || overview) events.addEventListener(name, receive);
          return () => { listeners.delete(handler); events.removeEventListener(name, receive); };
        },
        async call(method, params) {
          if (overview && params.name === "market-feed") {
            if (method === "services.read" && params.channel === "overview") {
              calls.push("overview-read");
              return { seq: sequence, value: overview };
            }
            if (method === "services.read") return { unchanged: true };
            if (method === "services.get") return { desired: "always", desiredRevision: 1, phase: "running", configRevision: 1 };
            if (method === "services.attach") return { attachId: "one" };
            if (method === "services.configure") {
              calls.push(params.config.overview === true ? "combined" : "quotes-only");
              return { configRevision: 2 };
            }
          }
          if (overview && params.key?.startsWith("marketOverview.")) {
            if (method === "storage.get") return { format: "quant.background-overview/1", enabled: background };
            if (method === "storage.set") { background = params.value.enabled; return {}; }
          }
          // Only simulate the read-local protocol, entirely in memory.
          if (cache && method === "process.spawn" && params.entryHandle === "fixture-cache" &&
              params.args.length === 5 && params.args[0] === "--stdout" && params.args[1] === "--read-local" &&
              params.args[2] === "--persist-panel-data" && params.args[3] === "--collector-scope" &&
              /^[a-f0-9]{64}$/u.test(params.args[4])) {
            calls.push("fixture-cache");
            const processId = "fixture-cache-" + calls.length;
            events.dispatchEvent(new CustomEvent("process.output", {
              detail: { processId, stream: "stdout", text: JSON.stringify(cache) },
            }));
            events.dispatchEvent(new CustomEvent("process.exit", { detail: { processId, code: 0 } }));
            return { processId };
          }
          calls.push(method);
          if (method === "storage.get") return params.key.startsWith("selectionAutoRefresh.")
            ? { format: "quant.selection-refresh/1", enabled: automatic } : null;
          // Count attempted saves without persisting a value, even in memory.
          if (!readOnly && method === "storage.set") { intents.push(params.key.split(".")[0]); return null; }
          if (method === "workspace.list") return { entries: [] };
          if (method === "process.find") return cache || denyEntries ? { available: true, handle: "fake" } : { available: false };
          if ((cache || denyEntries) && method === "filesystem.getKnownDirectory") return { handle: "fake" };
          if (denyEntries && method === "process.resolveEntry") {
            denied.push(params.name);
            throw Error("Mock entry denied");
          }
          if (cache && method === "process.resolveEntry" && params.name === "build-market-pulse")
            return { handle: "fixture-cache" };
          throw Error(`Blocked fixture method: ${method}`);
        },
      };
      window.idle = {
        calls, intents, intervals, denied, subscriptions,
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
        changeOverview(next) {
          overview = next;
          sequence++;
          events.dispatchEvent(new CustomEvent("services.changed", { detail: { name: "market-feed", channel: "overview" } }));
        },
        switchProject(cwd, nextCache) {
          overview = null;
          host.cwd = cwd;
          cache = nextCache;
          this.tick(60);
          this.showHost(true);
        },
      };
      if (automatic) {
        const observer = new MutationObserver(records => {
          if (!records.some(({ target }) => target.id === "live-market-board" && target.getAttribute("aria-busy") === "true")) return;
          window.idle.pending = document.querySelector("#selection-cockpit-market").textContent;
          observer.disconnect();
        });
        observer.observe(document, { subtree: true, attributes: true, attributeFilter: ["aria-busy"] });
      }
    }, { automatic, cache, readOnly, preload, denyEntries, overview });
    const page = await context.newPage();
    page.on("pageerror", error => unexpected.push(error.message));
    await page.goto("https://quant-idle.test/index.html");
    const ready = () => page.waitForFunction(automatic =>
      (automatic ? document.querySelector("#live-market-board").dataset.state === "error" :
        document.querySelector("#live-market-countdown").textContent === "自动刷新已关闭") &&
      !document.querySelector("#selection-auto-refresh").disabled &&
      document.querySelector("#live-market-board").getAttribute("aria-busy") === "false",
      automatic, { timeout: 6000 });
    if (preload) await page.waitForFunction(() => !document.querySelector("#selection-auto-refresh").disabled);
    else await ready();
    await check(page, ready);
    if (readOnly) {
      const allowed = new Set(["storage.get", "workspace.list", "process.find",
        "filesystem.getKnownDirectory", "process.resolveEntry", "fixture-cache"]);
      for (const method of await page.evaluate(() => window.idle.calls)) assert.ok(allowed.has(method), method);
    }
    assert.deepEqual(await page.evaluate(() => window.idle.calls.filter(method =>
      ["process.spawn", "tasks.start", "workspace.writeText", "agent.task.start"].includes(method))), []);
    assert.deepEqual(unexpected, []);
    await context.close();
  } finally {
    await browser.close();
  }
}

test("preloaded offline market keeps one retry deadline across duplicate visibility events and rapid restores", () =>
  withOfflinePanel(async (page, ready) => {
    const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const attempts = () => page.evaluate(() => window.idle.denied.filter(name => name === "build-market-pulse").length);
    const intervals = () => page.evaluate(() => window.idle.intervals.size);
    const subscriptions = () => page.evaluate(() => window.idle.subscriptions);
    const show = async (visible, seconds = 0) => {
      await page.evaluate(({ visible, seconds }) => {
        window.idle.tick(seconds);
        window.idle.showHost(visible);
      }, { visible, seconds });
      await settle();
    };
    await settle();
    assert.equal(await page.evaluate(() => document.visibilityState), "visible");
    assert.deepEqual(await page.evaluate(() => window.idle.denied), []);
    assert.equal(await intervals(), 0);
    const listeners = await subscriptions();
    assert.equal(listeners.filter(name => name === "context.changed").length, 1);
    await show(true);
    await ready();
    assert.equal(await attempts(), 2, "one local lookup and one refresh, both denied before launch");
    await page.click('button[data-home-section="market"]');
    const refresh = page.locator("#live-market-refresh");
    await refresh.focus();
    for (let i = 0; i < 3; i++) {
      await show(true, 15);
      await show(false);
      assert.equal(await intervals(), 0);
      await show(true, 30);
      assert.equal(await attempts(), 2);
      assert.equal(await intervals(), 1);
      assert.ok(await refresh.evaluate(el => document.activeElement === el));
      assert.deepEqual(await subscriptions(), listeners);
    }
    // The intraday retry is due three minutes after the failure, even though
    // less than a minute has passed since the last visibility transition.
    await show(false);
    await show(true, 46);
    await ready();
    assert.equal(await attempts(), 4);
    await refresh.click();
    await ready();
    assert.equal(await attempts(), 6, "explicit retry remains available during backoff");
    await page.evaluate(() => window.idle.switchProject("/fixture/other", null));
    await settle();
    await ready();
    assert.equal(await attempts(), 8, "a new project does not inherit the previous failure");
  }, { automatic: true, readOnly: true, preload: true, denyEntries: true }));

test("offline launch distinguishes a failed refresh from a pending or existing snapshot", () =>
  withOfflinePanel(async (page, ready) => {
    const failed = async () => {
      assert.equal(await page.textContent("#selection-cockpit-market"), "刷新失败");
      assert.match(await page.textContent("#selection-cockpit-market-note"), /暂无快照.*市场看板/u);
      assert.equal(await page.textContent("#live-market-badge"), "刷新失败");
      assert.equal(await page.textContent("#live-market-delta"), "暂无快照");
      assert.equal(await page.textContent("#live-market-age"), "暂无行情时点");
      assert.match(await page.textContent("#live-market-status"), /Node\.js 或 Bun/u);
    };
    assert.equal(await page.evaluate(() => window.idle.pending), "读取中");
    await failed();
    await page.evaluate(() => window.idle.showHost(false));
    await page.evaluate(() => window.idle.showHost(true));
    await ready();
    await failed();
  }, { automatic: true }));

test("offline launch preserves an older intraday cache without calling it the last close", async () => {
  for (const date of ["2026-10-27", "2026-10-28"]) {
    await withOfflinePanel(async (page, ready) => {
      const check = async () => {
        assert.equal(await page.textContent("#selection-cockpit-market"), date);
        assert.match(await page.textContent("#selection-cockpit-market-note"), /本地盘中快照/u);
        assert.equal(await page.textContent("#market-home-session"), `盘中快照 · ${date} 10:00:00`);
        assert.match(await page.textContent("#live-market-age"), /盘中快照.*未确认收盘/u);
        assert.equal(await page.evaluate(() => window.idle.calls.filter(c => c === "fixture-cache").length), 1);
      };
      await check();
      await page.evaluate(() => {
        window.idle.showHost(false);
        window.__quantLabNow = "2026-10-29T02:00:00.000Z";
        window.idle.showHost(true);
      });
      await ready();
      await check();
      assert.equal(await page.textContent("#live-market-title"), "A 股盘中快照");
    }, { cache: intradayCache(date), readOnly: true });
  }
});

function indexedCache(price) {
  const cache = intradayCache("2026-10-28");
  cache.indexes.push({ symbol: "指数 000001", name: "上证指数", asOf: cache.asOf,
    price, amount: 1, changePercent: 1 });
  cache.sectors.push({ id: "new_sample", name: "模拟板块" + price, direction: "leading", amount: 1,
    changePercent: 1, leaderName: "模拟成员", leaderSymbol: "SH000000" });
  return cache;
}

test("offline market clears selected details when restoring another project", () =>
  withOfflinePanel(async (page, ready) => {
    const index = page.locator("#market-home-indexes button");
    const detail = page.locator("#market-home-index-detail");
    const market = page.locator('button[data-home-section="market"]');
    await market.click();
    assert.equal(await index.count(), 1);
    await index.click();
    assert.equal(await detail.isVisible(), true);
    assert.match(await detail.textContent(), /1,111/u);
    await page.click("#market-home-sectors button");
    assert.equal(await page.isVisible("#market-home-sector-detail"), true);
    await page.evaluate(() => { window.idle.showHost(false); window.idle.showHost(true); });
    await ready();
    assert.equal(await detail.isVisible(), true);
    assert.match(await page.textContent("#market-home-sector-detail"), /模拟板块1111/u);
    for (const [cwd, cache] of [["/fixture/empty", null], ["/fixture/other", indexedCache(2222)]]) {
      await page.evaluate(() => window.idle.showHost(false));
      await page.evaluate(([cwd, cache]) => window.idle.switchProject(cwd, cache), [cwd, cache]);
      await page.waitForFunction(prefix => document.querySelector("#live-market-status").textContent.startsWith(prefix),
        cache ? "已保留" : "暂无可用的本地行情快照", { timeout: 3000 });
      await ready();
      await market.click();
      assert.equal(await detail.isVisible(), false);
      assert.equal(await page.isVisible("#market-home-sector-detail"), false);
      assert.doesNotMatch(await detail.textContent(), /1,111/u);
      assert.doesNotMatch(await page.textContent("#market-home-sector-detail"), /模拟板块1111/u);
      assert.equal(await page.locator('#market-home-overview [aria-pressed="true"]').count(), 0);
      assert.equal(await page.locator("[data-live-sector-stock], [data-live-sector-selection]").count(), 0);
      if (!cache) assert.equal(await page.textContent("#live-market-title"), "A 股实时盘面");
    }
    await index.click();
    assert.equal(await detail.isVisible(), true);
    assert.match(await detail.textContent(), /2,222/u);
    assert.equal(await page.evaluate(() => window.idle.calls.filter(c => c === "fixture-cache").length), 2);
  }, { cache: indexedCache(1111), readOnly: true }));

test("offline market keyboard navigation preserves focus when opening and closing details", () =>
  withOfflinePanel(async (page, ready) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await page.click('button[data-home-section="market"]');
    for (const [list, kind] of [["market-home-indexes", "index"], ["market-home-sectors", "sector"],
      ["live-market-sector-list", "sector"]]) {
      const button = page.locator(`#${list} button`);
      const close = page.locator(`#market-home-${kind}-detail-close`);
      assert.equal(await button.isVisible(), true);
      await button.press("Enter");
      assert.equal(await close.isVisible(), true);
      assert.equal(await button.getAttribute("aria-pressed"), "true");
      await page.evaluate(() => { window.idle.showHost(false); window.idle.showHost(true); });
      await ready();
      assert.equal(await close.evaluate(node => node === document.activeElement), true);
      await close.press("Enter");
      assert.equal(await close.isVisible(), false);
      assert.equal(await button.getAttribute("aria-pressed"), "false");
      assert.equal(await button.evaluate(node => node === document.activeElement), true);
    }
  }, { cache: indexedCache(1111), readOnly: true }));

test("market clock preserves idle text selection and pauses while hidden", t =>
  withOfflinePanel(async (page, ready) => {
    const realtime = page.locator("#live-market-realtime");
    assert.equal(await page.textContent("#selection-cockpit-market"), "暂无快照");
    assert.equal(await page.textContent("#live-market-delta"), "暂无快照");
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
    await refresh.hover();
    await page.mouse.down();
    await page.evaluate(() => { window.idle.showHost(false); window.idle.showHost(true); });
    await page.mouse.up();
    assert.equal(await clicks(), 0, "a delayed mouse release must not start a manual refresh");
    for (const [before, after] of [[true, false], [false, true], [false, false], [true, true]]) {
      await show(before);
      await refresh.hover();
      await page.mouse.down();
      await show(after);
      await page.mouse.up();
      assert.equal(await clicks(), before === after ? 1 : 0, `Host visibility ${before} → ${after}`);
    }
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

test("a Host-prepared market appears on first view, with no CLI and no foreground collector", () =>
  withOfflinePanel(async page => {
    const market = page.locator("#market-home-session");
    const control = page.locator("#market-overview-mode");
    assert.equal(await control.isChecked(), true);
    assert.match(await market.textContent(), /2026-10-28 10:00:00/u);
    assert.equal(await page.evaluate(() => window.idle.calls.includes("fixture-cache")), false);
    assert.equal(await page.evaluate(() => window.idle.calls.includes("services.setDesired")), false);
    await page.evaluate(cache => window.idle.changeOverview(cache), intradayCache("2026-10-27"));
    await page.waitForFunction(() => window.idle.calls.filter(c => c === "overview-read").length === 2);
    assert.match(await market.textContent(), /2026-10-28/u);
    await page.waitForFunction(() => window.idle.calls.includes("combined"), null, { timeout: 6000 });
    await control.uncheck();
    await page.waitForFunction(() => !document.querySelector("#market-overview-mode").disabled);
    assert.equal(await control.isChecked(), false);
    await page.waitForFunction(() => window.idle.calls.includes("quotes-only"), null, { timeout: 6000 });
    assert.equal(await page.evaluate(() => window.idle.calls.filter(c => c === "quotes-only").length), 1);
    await page.evaluate(() => window.idle.switchProject("/fixture/other", null));
    await page.waitForFunction(() => !document.querySelector("#market-home-session").textContent.includes("2026-10-28"));
  }, { overview: intradayCache("2026-10-28") }));

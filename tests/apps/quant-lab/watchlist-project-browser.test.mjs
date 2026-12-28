import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";

const root = new URL("../../../apps/quant-lab/app/", import.meta.url);

async function withWatchlist(check, { hasTouch = false } = {}) {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: "block", hasTouch, viewport: { width: 320, height: 700 } });
    const errors = [];
    await context.route("**/*", async route => {
      const url = new URL(route.request().url());
      const file = url.pathname.slice(1);
      if (url.origin !== "https://watch.test" || !/^(?:index\.html|(?:modules\/)?[\w-]+\.(?:css|m?js))$/u.test(file)) {
        errors.push(url.href);
        return route.abort();
      }
      const contentType = file.endsWith(".html") ? "text/html" :
        file.endsWith(".css") ? "text/css" : "text/javascript";
      await route.fulfill({ body: await readFile(new URL(file, root)), contentType });
    });
    await context.addInitScript(() => {
      const host = { cwd: "/fixture/shared", sessionId: "same-chat", trusted: true, visible: true,
        projectScope: { version: 1, environmentId: "one", projectId: "A", rootId: "fixed" },
        availableMethods: ["storage.get", "automations.list", "process.find"] };
      let changed, clock = 0;
      window.__quantLabTestHostCallLimits = { now: () => clock };
      const f = window.fixture = {
        blocked: [], reads: [],
        show(visible) { host.visible = visible; changed({ ...host }); },
        switchTo(environmentId, projectId, hold = false) {
          clock += 60000;
          host.projectScope = { ...host.projectScope, environmentId, projectId };
          f.hold = hold ? new Promise(resolve => { f.release = resolve; }) : null;
          f.show(true);
        },
      };
      // Inspect the recovery backup in memory without navigating or downloading.
      URL.createObjectURL = blob => { f.backup = blob; return "blob:fixture"; };
      HTMLAnchorElement.prototype.click = function () {
        if (this.download !== "quant-watchlist-draft.json") f.blocked.push("download");
      };
      window.codeshellPanel = {
        registerTool() {},
        getContext: async () => ({ ...host }),
        on(name, callback) { if (name === "context.changed") changed = callback; },
        async call(method, args) {
          if (method === "automations.list") return [];
          if (method === "process.find") return { available: false };
          if (method === "storage.get") {
            if (args.key.startsWith("activeTab.")) return "watch";
            if (args.key.startsWith("selectionAutoRefresh.")) return { format: "quant.selection-refresh/1", enabled: false };
            if (args.key.startsWith("watchlist.")) {
              const { environmentId, projectId } = host.projectScope;
              const label = environmentId + "-" + projectId;
              f.reads.push(label);
              if ((await f.hold) === "fail") throw Error("合成读取错误");
              const record = { symbol: "FIXTURE", name: label };
              return { items: [{ ...record, rule: { type: "rsi-oversold", period: 14, threshold: 30 } }],
                events: [{ ...record, state: "triggered", ruleId: "sample", asOf: "2026-10-28",
                  checkedAt: "2026-10-28T02:00:00Z", detail: "历史 " + label, ruleLabel: "模拟" }],
                watchlistMigrationVersion: 1 };
            }
            return null;
          }
          f.blocked.push(method);
          throw Error("Blocked host call " + method);
        },
      };
    });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(3000);
    await page.goto("https://watch.test/index.html");
    await page.waitForSelector("#watch-event-list .watch-event");
    await check(page);
    assert.deepEqual(await page.evaluate(() => window.fixture.blocked), []);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

test("watch removal ignores a pointer or Space released after a hidden Host round trip", () =>
  withWatchlist(async page => {
    const remove = page.locator(".watch-remove");
    await remove.evaluate(button => {
      window.fixture.clicks = 0;
      // Stop the native activation before the delegated remove handler.
      button.addEventListener("click", event => {
        event.preventDefault();
        event.stopImmediatePropagation();
        window.fixture.clicks++;
      }, true);
    });
    const count = () => page.evaluate(() => window.fixture.clicks);
    const roundTrip = () => page.evaluate(() => {
      window.fixture.show(false);
      window.fixture.show(true);
      return document.hidden;
    });
    await remove.focus();
    await page.keyboard.down("Space");
    assert.equal(await roundTrip(), false);
    await page.keyboard.up("Space");
    assert.equal(await count(), 0);
    await remove.hover();
    await page.mouse.down();
    assert.equal(await roundTrip(), false);
    await page.mouse.up();
    assert.equal(await count(), 0);
    await page.evaluate(() => window.fixture.show(false));
    await page.mouse.down();
    await page.evaluate(() => window.fixture.show(true));
    await page.mouse.up();
    assert.equal(await count(), 0);
    await page.mouse.down();
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await page.mouse.up();
    assert.equal(await count(), 0);
    await remove.click();
    await page.keyboard.press("Space");
    assert.equal(await count(), 2);
    await remove.tap();
    assert.equal(await count(), 3);
  }, { hasTouch: true }));

test("watch keyboard reaches Add directly after the last condition", () =>
  withWatchlist(async page => {
    const active = () => page.evaluate(() => document.activeElement.id || document.activeElement.className);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 640 });
      await page.selectOption("#watch-rule", "compound");
      await page.focus("#watch-rule");
      await page.keyboard.press("Tab");
      assert.equal(await active(), "watch-compound-operator");
      await page.fill("#watch-condition-b-value", "43");
      await page.evaluate(() => { window.fixture.show(false); window.fixture.show(true); });
      assert.equal(await page.inputValue("#watch-condition-b-value"), "43");
      assert.equal(await active(), "watch-condition-b-value");
      await page.keyboard.press("Tab");
      assert.equal(await active(), "watch-add");
      assert.equal(await page.evaluate(() => {
        const box = document.activeElement.getBoundingClientRect();
        return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === document.activeElement;
      }), true);
      for (const [rule, last] of [["price-below", "watch-threshold"], ["rsi-oversold", "watch-rule"]]) {
        await page.selectOption("#watch-rule", rule);
        await page.focus("#" + last);
        await page.keyboard.press("Tab");
        assert.equal(await active(), "watch-add");
      }
    }
  }));

test("watch rows keep long names and their remove button visible together", () =>
  withWatchlist(async page => {
    await page.evaluate(() => window.fixture.switchTo("SyntheticResearchRecord", "B"));
    await page.waitForFunction(() => document.querySelector(".watch-item b")?.textContent === "SyntheticResearchRecord-B");
    const rows = [];
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 640 });
      await page.getByRole("button", { name: /移除.*FIXTURE.*RSI/u }).focus();
      rows.push(await page.evaluate(() => {
        const row = document.querySelector(".watch-item-head");
        const box = document.activeElement.getBoundingClientRect();
        const name = row.querySelector("b").getBoundingClientRect();
        return [innerWidth, row.scrollWidth - row.clientWidth, name.left >= 0, box.right <= innerWidth,
          document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === document.activeElement];
      }));
    }
    assert.deepEqual(rows, [[320, 0, true, true, true], [390, 0, true, true, true]]);
  }));

test("watch history and recovery backup never mix same-path environments", () =>
  withWatchlist(async page => {
    await page.fill("#watch-symbol", "DRAFT");
    await page.selectOption("#watch-rule", "compound");
    await page.selectOption("#watch-compound-operator", "or");
    await page.selectOption("#watch-condition-a", "price-below");
    await page.selectOption("#watch-condition-b", "rsi-oversold");
    await page.fill("#watch-condition-a-value", "44");
    await page.fill("#watch-condition-b-value", "33");
    await page.evaluate(() => { window.fixture.show(false); window.fixture.show(true); });
    assert.match(await page.textContent("#watch-event-list"), /历史 one-A/u);
    assert.equal(await page.inputValue("#watch-symbol"), "DRAFT");
    assert.equal(await page.inputValue("#watch-condition-b-value"), "33");
    await page.evaluate(() => window.fixture.switchTo("two", "A", true));
    await page.waitForFunction(() => window.fixture.reads.includes("two-A"));
    assert.equal(await page.textContent("#watch-event-count"), "0 条");
    assert.equal(await page.isDisabled("#watch-add"), true);
    await page.evaluate(() => window.fixture.release("fail"));
    await page.waitForSelector("#watch-storage-recovery");
    assert.match(await page.textContent("#watch-storage-state"), /读取失败/u);
    await page.click("#watch-storage-backup");
    const backup = JSON.parse(await page.evaluate(() => window.fixture.backup.text()));
    assert.deepEqual(backup.events, []);
    assert.deepEqual(backup.items, []);
    assert.equal(await page.inputValue("#watch-symbol"), "");
    assert.equal(await page.inputValue("#watch-rule"), "signal-entry");
    assert.equal(await page.isVisible("#watch-compound-editor"), false);
    assert.equal(await page.inputValue("#watch-compound-operator"), "and");
    assert.equal(await page.inputValue("#watch-condition-a"), "rsi-oversold");
    assert.equal(await page.inputValue("#watch-condition-b"), "drawdown-from-high");
    assert.equal(await page.inputValue("#watch-condition-a-value"), "30");
    assert.equal(await page.inputValue("#watch-condition-b-value"), "20");
    assert.doesNotMatch(await page.textContent("#watchlist-card"), /one-A/u);
  }));

test("watch editor detaches on project change and ignores an earlier same-path response", () =>
  withWatchlist(async page => {
    await page.fill("#watch-symbol", "PRIVATE");
    await page.selectOption("#watch-rule", "price-below");
    await page.fill("#watch-threshold", "123");
    await page.evaluate(() => window.fixture.switchTo("one", "B", true));
    await page.waitForFunction(() => window.fixture.reads.includes("one-B"));
    await page.evaluate(() => window.fixture.switchTo("one", "C"));
    await page.waitForFunction(() => document.querySelector("#watch-event-list").textContent.includes("one-C"));
    await page.evaluate(() => window.fixture.release());
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.match(await page.textContent("#watch-event-list"), /历史 one-C/u);
    assert.match(await page.textContent("#watchlist-items"), /one-C/u);
    assert.equal(await page.isDisabled("#watch-add"), false);
    assert.equal(await page.inputValue("#watch-symbol"), "");
    assert.equal(await page.inputValue("#watch-threshold"), "");
    assert.equal(await page.isVisible("#watch-threshold"), false);
    assert.deepEqual(await page.evaluate(() => window.fixture.reads), ["one-A", "one-B", "one-C"]);
  }));

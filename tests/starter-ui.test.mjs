import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { before, after, test } from "node:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";

let browser;
before(async () => {
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser?.close();
});

async function fixture(t, mode = "pending", width = 390) {
  const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true });
  t.after(() => context.close());
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    const file = url.pathname.slice(1) || "index.html";
    if (
      url.origin !== "https://starter.test" ||
      !["index.html", "style.css", "app.js", "counter.mjs"].includes(file)
    )
      return route.abort();
    await route.fulfill({
      body: await readFile(new URL(`../templates/starter/app/${file}`, import.meta.url)),
      contentType: {
        "index.html": "text/html",
        "style.css": "text/css",
        "app.js": "text/javascript",
        "counter.mjs": "text/javascript",
      }[file],
    });
  });
  const page = await context.newPage();
  if (mode === "slow") await page.clock.install();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  page.setDefaultTimeout(3000);
  if (mode !== "preview")
    await page.addInitScript((mode) => {
      if (mode === "slow") {
        const active = (window.__observers = new Set());
        window.ResizeObserver = class extends ResizeObserver {
          observe(...args) {
            active.add(this);
            super.observe(...args);
          }
          disconnect() {
            active.delete(this);
            super.disconnect();
          }
        };
      }
      window.__listeners = {};
      window.__subscriptions = 0;
      window.__requests = [];
      window.codeshellPanel = {
        on(name, listener) {
          window.__listeners[name] = listener;
          window.__subscriptions++;
          return () => {
            window.__subscriptions--;
            delete window.__listeners[name];
            if (mode === "closed" && !window.codeshellPanel) throw Error("bridge closed");
          };
        },
        getContext() {
          if (mode === "failure") return Promise.reject(Error("offline"));
          return new Promise((resolve, reject) => {
            window.__initialContext = resolve;
            window.__requests.push({ resolve, reject });
          });
        },
      };
    }, mode);
  await page.goto("https://starter.test");
  await page.locator("#increment").waitFor();
  return page;
}

test("local preload prepares the workspace once and reuses it without a console on first open", async (t) => {
  const marker = new URL("../templates/starter/app/panel-startup.json", import.meta.url);
  assert.deepEqual(JSON.parse(await readFile(marker, "utf8")), { schemaVersion: 1, preload: "local" });
  const page = await fixture(t);
  const initial = {
    cwd: "/项目/预载",
    appId: "starter-panel",
    host: "desktop",
    trusted: true,
    visible: false,
    capabilities: { packageAssets: { hasConsole: false } },
  };
  await page.evaluate((ctx) => window.__initialContext(ctx), initial);
  assert.equal(await page.locator("#workspace").innerText(), initial.cwd);
  assert.equal(await page.locator("#status").getAttribute("data-ready"), "true");
  assert.equal(await page.locator("#terminal").isVisible(), false);
  await page.evaluate(() => document.querySelector("#increment").click());
  assert.equal(await page.locator("#count").textContent(), "0 次点击");

  const reveal = await page.evaluate((ctx) => {
    const path = document.querySelector("#workspace bdi").firstChild;
    window.__listeners["context.changed"]({ ...ctx, visible: true });
    document.querySelector("#increment").click();
    return {
      pathReused: document.querySelector("#workspace bdi").firstChild === path,
      reads: window.__requests.length,
      subscriptions: window.__subscriptions,
    };
  }, initial);
  assert.deepEqual(reveal, { pathReused: true, reads: 1, subscriptions: 1 });
  assert.equal(await page.locator("#count").textContent(), "1 次点击");
  assert.equal(await page.locator("#terminal").isVisible(), false);
});

test("a project change during hidden preload retires the old path and launch command", async (t) => {
  const page = await fixture(t);
  const initial = { host: "desktop", appId: "starter-panel", visible: false, trusted: true, cwd: "/a" };
  await page.evaluate((ctx) => window.__initialContext(ctx), initial);
  assert.match(await page.locator("#terminal code").innerText(), /starter-panel/);
  const current = { ...initial, cwd: "/b", trusted: false };
  for (const visible of [false, true]) {
    await page.evaluate((ctx) => window.__listeners["context.changed"](ctx), { ...current, visible });
    assert.equal(await page.locator("#workspace").innerText(), current.cwd);
    assert.equal(await page.locator("#status").getAttribute("data-ready"), "false");
    assert.equal(await page.locator("#terminal code").textContent(), "");
  }
  assert.equal(await page.evaluate(() => window.__requests.length), 1);
});

test("context changes arriving during discovery survive a late initial response", async (t) => {
  const page = await fixture(t);
  await page.waitForFunction(() => window.__initialContext);
  await page.evaluate(() => {
    window.__listeners["context.changed"]({ cwd: "/cloud/project-b", trusted: true });
    window.__initialContext({ cwd: "/local/project-a", trusted: true });
  });
  await page.waitForFunction(
    () => document.querySelector("#workspace").textContent === "/cloud/project-b",
  );
  assert.equal(await page.locator("#workspace").getAttribute("title"), "/cloud/project-b");
  await page.getByRole("button", { name: "试一下" }).tap();
  assert.equal(await page.locator("#count").textContent(), "1 次点击");
  await page.evaluate(() =>
    window.__listeners["context.changed"]({ cwd: "/cloud/project-c", trusted: false }),
  );
  assert.equal(await page.locator("#workspace").textContent(), "/cloud/project-c");
  assert.equal(await page.locator("#status").getAttribute("data-ready"), "false");
});

test("visible workspace paths preserve the exact spaces used by the CLI", async (t) => {
  const page = await fixture(t, "pending", 320);
  const folder = "/项目/A  B";
  await page.evaluate((cwd) => window.__initialContext({ cwd, trusted: true }), folder);
  const workspace = page.locator("#workspace");
  assert.equal(await workspace.innerText(), folder);
  await page.evaluate((cwd) => window.__listeners["context.changed"]({ cwd }), folder + "\nnext");
  const toggle = page.locator("#toggle-path");
  assert.equal(await toggle.isVisible(), true);
  await toggle.click();
  assert.equal(await workspace.innerText(), folder + "\nnext");
});

test("a collapsed workspace fits a full line at increased text spacing", async (t) => {
  const page = await fixture(t, "pending", 320);
  await page.locator("#workspace").evaluate((element) => {
    element.style.lineHeight = "38px";
  });
  await page.evaluate(() => window.__initialContext({ cwd: "/项目/同名 A" }));
  const workspace = page.locator("#workspace");
  assert.equal(await workspace.evaluate((el) => el.scrollHeight <= el.clientHeight), true);
  assert.equal(await page.locator("#toggle-path").isVisible(), false);
  await page.evaluate(() => window.__listeners["context.changed"]({ cwd: "/项目/同名 A\nB" }));
  assert.equal(await page.locator("#toggle-path").isVisible(), true);
});

test("direction controls in a path are visible as the CLI's JSON string", async (t) => {
  const page = await fixture(t, "pending", 280);
  const workspace = page.locator("#workspace");
  const cwd = '/项目/同名目录/Build\u202eLIVE/\u2066"客户"\u2069/\u009b\u2028';
  const expected = String.raw`"/项目/同名目录/Build\u202eLIVE/\u2066\"客户\"\u2069/\u009b\u2028"`;
  await page.evaluate((cwd) => window.__initialContext({ cwd }), cwd);
  assert.equal(await workspace.getAttribute("title"), expected);
  assert.match(await page.locator("#context-title").innerText(), /JSON/);
  await page.locator("#toggle-path").press("Enter");
  assert.equal(await workspace.innerText(), expected);
  const selected = await workspace.evaluate((el) => {
    window.getSelection().selectAllChildren(el);
    return window.getSelection().toString();
  });
  assert.equal(JSON.parse(selected), cwd);
  await page.locator("#toggle-path").press("Space");
  assert.equal(await page.evaluate(() => window.getSelection().toString()), "");

  await page.evaluate(() => window.__listeners["context.changed"]({ cwd: "/A\tB\u001bX\rY" }));
  assert.equal(await workspace.innerText(), String.raw`"/A\tB\u001bX\rY"`);
  const literal = String.raw`/项目/同名目录/Build\u202eLIVE`;
  await page.evaluate((cwd) => window.__listeners["context.changed"]({ cwd }), literal);
  assert.equal(await workspace.innerText(), literal);
  assert.equal(await workspace.getAttribute("title"), literal);
  assert.doesNotMatch(await page.locator("#context-title").innerText(), /JSON/);
});

test("selection cannot transfer between same-name projects or outlive a hidden command", async (t) => {
  const page = await fixture(t, "pending", 320);
  const context = { appId: "demo-counter", host: "desktop", trusted: true };
  const update = (cwd, visible = true) =>
    page.evaluate((ctx) => window.__listeners["context.changed"](ctx), {
      ...context,
      cwd,
      visible,
    });
  const selection = () => page.evaluate(() => window.getSelection().toString());
  const first = "/项目/English/同名 workspace";
  const second = "/项目/中文/同名 workspace";
  await update(first);
  await page.locator("#workspace").evaluate((el) => window.getSelection().selectAllChildren(el));
  assert.equal(await selection(), first);
  await update(second);
  assert.equal(await selection(), "");
  await page.locator("#terminal code").click();
  assert.equal(await selection(), "code-shell panel console demo-counter");
  await update(second, false);
  assert.equal(await selection(), "");
  await page.locator("#count").evaluate((el) => window.getSelection().selectAllChildren(el));
  await update(first);
  assert.equal(await selection(), "0 次点击");
});

test("blank workspace data never advertises a trusted launch command", async (t) => {
  const page = await fixture(t);
  const context = { appId: "team-counter", host: "desktop", trusted: true };
  await page.evaluate((ctx) => window.__initialContext(ctx), { ...context, cwd: "   " });
  assert.equal(await page.locator("#workspace").innerText(), "未绑定项目");
  assert.equal(await page.locator("#status").getAttribute("data-ready"), "false");
  assert.equal(await page.locator("#terminal").isVisible(), false);
  await page.getByRole("button", { name: "刷新工作区" }).press("Enter");
  const cwd = "/项目/目录  ";
  await page.evaluate((ctx) => window.__initialContext(ctx), { ...context, cwd });
  assert.equal(await page.locator("#workspace").getAttribute("title"), cwd);
  assert.equal(await page.locator("#terminal").isVisible(), true);
});

test("collapsed paths reveal the project name after a switch on a narrow panel", async (t) => {
  const page = await fixture(t, "pending", 320);
  const workspace = page.locator("#workspace");
  const prefix = "/用户/研发 工作目录/同一团队/进行中的任务/2026 年/第 007 组/";
  const context = { trusted: true, appId: "zh-counter", host: "desktop" };
  const check = async (cwd) => {
    assert.equal(await workspace.innerText(), cwd);
    const visible = await workspace.evaluate((element) => {
      const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
      const range = document.createRange();
      range.setStart(text, text.data.lastIndexOf("/") + 1);
      range.setEnd(text, text.length);
      const name = range.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      return name.left >= box.left && name.right <= box.right + 1 && name.width > 0;
    });
    assert.equal(visible, true);
  };
  const first = prefix + `今日 "甲"  #1's 进度`;
  const second = prefix + `今日 "乙"  #1's 进度`;
  await page.evaluate((ctx) => window.__initialContext(ctx), { ...context, cwd: first });
  await check(first);
  for (const visible of [false, true])
    await page.evaluate((ctx) => window.__listeners["context.changed"](ctx), {
      ...context,
      cwd: second,
      visible,
    });
  await check(second);
  await page.locator("#toggle-path").tap();
  const selected = await workspace.evaluate((element) => {
    window.getSelection().selectAllChildren(element);
    return window.getSelection().toString();
  });
  assert.equal(selected, second);
});

test("the trusted desktop shows the renamed panel's current console command only", async (t) => {
  const page = await fixture(t, "pending", 320);
  const current = { appId: "counter-lab", cwd: "/项目/Lab's  #2", host: "desktop", trusted: true };
  const update = (patch) =>
    page.evaluate((context) => window.__listeners["context.changed"](context), {
      ...current,
      ...patch,
    });
  const initialTitle = await page.title();
  await update({});
  await page.evaluate(() =>
    window.__initialContext({ appId: "stale", host: "desktop", cwd: "/old", trusted: true }),
  );
  assert.equal(await page.title(), current.appId);
  const command = page.locator("#terminal code");
  const expected = "code-shell panel console counter-lab";
  assert.equal(await command.innerText(), expected);
  await command.click();
  assert.equal(await page.evaluate(() => window.getSelection().toString()), expected);
  for (const patch of [
    { host: "hub" },
    { trusted: false },
    { cwd: "" },
    { appId: "bad;echo x" },
    { appId: ["alias"] },
  ]) {
    await update(patch);
    assert.equal(await command.isVisible(), false);
    assert.equal(await command.textContent(), "");
    assert.equal(await page.title(), initialTitle);
    await update({});
  }
  const longId = "x".repeat(64);
  await update({ appId: longId });
  assert.equal(await command.innerText(), "code-shell panel console " + longId);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test("a package without a console keeps its title and drops the launch command", async (t) => {
  const page = await fixture(t, "pending", 280);
  await page.setViewportSize({ width: 280, height: 260 });
  const title = await page.title();
  const current = { appId: "team-counter", cwd: "/团队/项目", host: "desktop", trusted: true };
  const withoutConsole = { packageAssets: { hasConsole: false } };
  const withConsole = { packageAssets: { hasConsole: true } };
  const update = (patch) =>
    page.evaluate((ctx) => window.__listeners["context.changed"](ctx), { ...current, ...patch });
  const command = page.locator("#terminal code");
  const expected = "code-shell panel console " + current.appId;
  const checkHidden = async () => {
    assert.equal(await page.title(), current.appId);
    assert.doesNotMatch(await page.locator("main").innerText(), /CLI|终端/);
    assert.equal(await page.getByRole("group", { name: /本页计数.*刷新后重置/ }).isVisible(), true);
    assert.equal(await page.locator("#terminal").isVisible(), false);
    assert.equal(await command.textContent(), "");
    assert.equal(await page.evaluate(() => window.getSelection().toString()), "");
  };
  assert.doesNotMatch(await page.locator("main").innerText(), /CLI|终端/);
  await page.keyboard.press("Tab");
  await page.keyboard.press("ArrowUp");
  await page.evaluate((ctx) => window.__initialContext(ctx), {
    ...current,
    capabilities: withoutConsole,
  });
  await checkHidden();
  assert.equal(await focusId(page), "increment");
  assert.equal(await page.locator("#count").innerText(), "1 次点击");
  await update({ capabilities: withConsole });
  assert.match(await page.locator("#count-title").innerText(), /独立于 CLI/);
  await command.click();
  assert.equal(await page.evaluate(() => window.getSelection().toString()), expected);
  await update({ capabilities: withoutConsole });
  await checkHidden();
  assert.equal(await focusId(page), "context-title");

  // A legacy Host reports package assets without console metadata.
  await update({ capabilities: { packageAssets: { wasm: true, fetch: "package" } } });
  assert.match(await page.locator("#count-title").innerText(), /独立于 CLI/);
  assert.equal(await command.innerText(), expected);
  await command.click();
  const cwd = "/另一团队/很长的目录/同名项目/\u202e甲";
  await update({ cwd, capabilities: withoutConsole });
  await checkHidden();
  assert.match(await page.locator("#context-title").innerText(), /JSON/);
  await page.keyboard.press("Tab");
  assert.equal(await focusId(page), "toggle-path");
  await page.keyboard.press("Enter");
  assert.equal(JSON.parse(await page.locator("#workspace").innerText()), cwd);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await update({ capabilities: withConsole });
  assert.equal(await command.innerText(), expected);
  await update({ trusted: false, capabilities: withConsole });
  assert.equal(await page.title(), title);
  assert.equal(await command.textContent(), "");
});

test("workspace discovery keeps the active counter in view in a shallow dock", async (t) => {
  const page = await fixture(t, "pending", 320);
  await page.setViewportSize({ width: 320, height: 350 });
  const cwd = "/团队/长路径/".repeat(8) + "\u202e甲";
  const project = { appId: "team-counter", host: "desktop", trusted: true, cwd };
  await page.keyboard.press("Tab");
  for (const hasConsole of [false, true, false]) {
    await page.evaluate((ctx) => window.__listeners["context.changed"](ctx), {
      ...project,
      capabilities: { packageAssets: { hasConsole } },
    });
    assert.equal(await focusId(page), "increment");
    const box = await page.locator("#increment").boundingBox();
    assert.ok(box.y >= 4 && box.y + box.height <= 346);
  }
});

test("host failure is visible and a later context event recovers the view", async (t) => {
  const page = await fixture(t, "failure");
  await page.getByRole("status").filter({ hasText: "连接失败" }).waitFor();
  assert.doesNotMatch(await page.locator("#workspace").textContent(), /浏览器预览/);
  await page.evaluate(() =>
    window.__listeners["context.changed"]({ cwd: "/reconnected", trusted: true }),
  );
  assert.equal(await page.locator("#workspace").textContent(), "/reconnected");
  assert.equal(await page.locator("#retry").isVisible(), false);
});

test("a restored Host panel can retry a lost bridge without reviving the old identity", async (t) => {
  const page = await fixture(t, "closed", 320);
  const old = { cwd: "/same", appId: "first", host: "desktop", trusted: true };
  const current = { ...old, appId: "second" };
  await page.evaluate((ctx) => window.__initialContext(ctx), old);
  await page.locator("#increment").click();
  const command = page.locator("#terminal code");
  assert.equal(await command.innerText(), "code-shell panel console first");
  await page.evaluate((ctx) => {
    window.__listeners["context.changed"]({ ...ctx, visible: false });
    window.__retired = window.__listeners["context.changed"];
    window.__bridge = window.codeshellPanel;
    delete window.codeshellPanel;
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  }, old);
  const retry = page.getByRole("button", { name: "重新连接" });
  assert.equal(await retry.isVisible(), true);
  assert.equal(await command.textContent(), "");
  assert.equal(await page.locator("#workspace").getAttribute("title"), "");
  assert.equal(await page.evaluate(() => window.__subscriptions), 0);
  await page.evaluate(() => {
    window.codeshellPanel = window.__bridge;
  });
  await retry.press("Enter");
  await page.evaluate((ctx) => window.__initialContext(ctx), { ...current, trusted: false });
  await page.evaluate((ctx) => window.__retired(ctx), old);
  assert.equal(await page.locator("#status").innerText(), "只读上下文");
  assert.equal(await command.isVisible(), false);
  await page.evaluate((ctx) => window.__listeners["context.changed"](ctx), current);
  assert.equal(await command.innerText(), "code-shell panel console second");
  assert.equal(await page.locator("#count").innerText(), "1 次点击");
  assert.equal(await page.evaluate(() => window.__subscriptions), 1);
  assert.equal(await page.evaluate(() => window.__requests.length), 2);
});

test("manual retry keeps local count and a context change wins over late failure", async (t) => {
  const page = await fixture(t);
  await page.evaluate(() => window.__requests[0].reject(Error("offline")));
  await page.getByRole("status").filter({ hasText: "连接失败" }).waitFor();
  await page.locator("#increment").click();
  await page.getByRole("button", { name: "重新连接" }).click();
  assert.equal(await page.locator("#retry").isVisible(), false);
  assert.equal(await page.evaluate(() => window.__subscriptions), 1);
  await page.evaluate(() => {
    window.__listeners["context.changed"]({ cwd: "/new", trusted: true });
    window.__requests[1].reject(Error("stale failure"));
  });
  assert.equal(await page.locator("#workspace").textContent(), "/new");
  assert.equal(await page.locator("#status").getAttribute("data-ready"), "true");
  assert.equal(await page.locator("#count").textContent(), "1 次点击");
});

test("an unbound or read-only panel can refresh, retry a failed read and recover without polling", async (t) => {
  const page = await fixture(t, "slow", 320);
  await page.evaluate(() => window.__initialContext({}));
  const refresh = page.getByRole("button", { name: "刷新工作区" });
  assert.equal(await refresh.isVisible(), true);
  await refresh.click();
  await page.evaluate(() =>
    window.__initialContext({ cwd: "/project".repeat(20), trusted: false }),
  );
  assert.equal(await page.locator("#status").textContent(), "只读上下文");
  const expand = await page.locator("#toggle-path").boundingBox();
  const reload = await refresh.boundingBox();
  assert.equal(reload.y, expand.y);
  assert.ok(reload.x >= expand.x + expand.width && reload.x + reload.width <= 320);
  await page.locator("#increment").click();
  await page.clock.fastForward(3600000);
  assert.equal(await page.evaluate(() => window.__requests.length), 2);
  await refresh.press("Enter");
  assert.equal(await page.locator("#workspace").getAttribute("title"), "");
  await page.evaluate(() => window.__requests.at(-1).reject(Error("disconnected")));
  await page.getByRole("button", { name: "重新连接" }).click();
  await page.evaluate(() => window.__initialContext({ cwd: "/project", trusted: true }));
  assert.equal(await page.locator("#status").textContent(), "可信工作区");
  assert.equal(await page.locator("#count").textContent(), "1 次点击");
  assert.equal(await page.locator("#retry").isVisible(), false);
  assert.equal(await page.evaluate(() => window.__subscriptions), 1);
});

test("repeated context notifications leave the status live region quiet until trust changes", async (t) => {
  const page = await fixture(t);
  await page.evaluate(() => window.__initialContext({ cwd: "/project", trusted: true }));
  const changes = await page.evaluate(() => {
    const observer = new MutationObserver(() => {});
    observer.observe(document.querySelector("#status"), { childList: true });
    const notify = window.__listeners["context.changed"];
    for (let i = 0; i < 20; i++) notify({ cwd: "/project", trusted: true, visible: i % 2 === 0 });
    const duplicates = observer.takeRecords().length;
    notify({ cwd: "/project", trusted: false });
    const changed = observer.takeRecords().length;
    observer.disconnect();
    return [duplicates, changed];
  });
  assert.deepEqual(changes, [0, 1]);
  assert.equal(await page.locator("#status").textContent(), "只读上下文");
});

test("pagehide releases workspace observers, subscriptions and slow timers across restores", async (t) => {
  const page = await fixture(t, "slow");
  const active = () => page.evaluate(() => [window.__observers.size, window.__subscriptions]);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await active(), [1, 1]);
    await page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })),
    );
    assert.deepEqual(await active(), [0, 0]);
    await page.clock.fastForward(60000);
    assert.equal(await page.locator("#retry").isVisible(), false);
    await page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
    );
  }
  assert.deepEqual(await active(), [1, 1]);
  assert.equal(await page.evaluate(() => window.__requests.length), 4);
});

test("alternating CLI and read-only GUI operations never write or merge counters", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "starter-project-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const page = await fixture(t);
  await page.evaluate((cwd) => window.__initialContext({ cwd, trusted: false }), project);
  const request = '{"value":5,"amount":4}';
  await writeFile(join(project, "request.json"), request);
  const cli = fileURLToPath(new URL("../templates/starter/app/tools/starter.mjs", import.meta.url));
  for (let i = 1; i <= 2; i++) {
    await page.locator("#increment").click();
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--", cli, "counter", "--input-file", "request.json"],
      { cwd: project, env: { HOME: project, PATH: "" }, timeout: 5000 },
    );
    assert.deepEqual(JSON.parse(stdout), { ok: true, result: { value: 9 } });
    assert.equal(await page.locator("#count").textContent(), `${i} 次点击`);
  }
  assert.equal(await readFile(join(project, "request.json"), "utf8"), request);
  assert.deepEqual(await readdir(project), ["request.json"]);
  assert.match(await page.locator("#count-title").innerText(), /本页计数.*独立于 CLI/);
});

test("slow reads offer manual retry without polling, replay or stale project disclosure", async (t) => {
  const page = await fixture(t, "slow");
  await page.clock.fastForward(20000);
  assert.equal(await page.locator("#status").textContent(), "连接较慢");
  assert.equal(await page.evaluate(() => window.__requests.length), 1);
  await page.locator("#retry").click();
  await page.evaluate(() => window.__requests[0].resolve({ cwd: "/stale", trusted: true }));
  assert.equal(await page.locator("#workspace").getAttribute("title"), "");
  await page.evaluate(() => window.__requests[1].resolve({ cwd: "/current", trusted: true }));
  await page.clock.fastForward(20000);
  assert.equal(await page.locator("#workspace").getAttribute("title"), "/current");
  assert.equal(await page.locator("#retry").isVisible(), false);
  await page.evaluate(() => window.__listeners["context.changed"]({}));
  assert.equal(await page.locator("#workspace").textContent(), "未绑定项目");
  assert.equal(await page.locator("#workspace").getAttribute("title"), "");
  assert.equal(await page.locator("#status").getAttribute("data-ready"), "false");
});

test("restored pages ignore stale requests and old listeners and only subscribe once", async (t) => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.__retired = window.__listeners["context.changed"];
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
  });
  assert.equal(await page.evaluate(() => window.__subscriptions), 0);
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
  });
  assert.equal(await page.evaluate(() => window.__subscriptions), 1);
  assert.equal(await page.evaluate(() => window.__requests.length), 2);
  await page.evaluate(() => window.__requests[1].resolve({ cwd: "/restored", trusted: false }));
  await page.evaluate(() => {
    window.__requests[0].resolve({ cwd: "/stale/response", trusted: true });
    window.__retired({ cwd: "/stale/event", trusted: true });
  });
  assert.equal(await page.locator("#workspace").textContent(), "/restored");
  assert.equal(await page.locator("#status").getAttribute("data-ready"), "false");
  await page.evaluate(() => window.__listeners["context.changed"]({ cwd: "/switched" }));
  assert.equal(await page.locator("#workspace").textContent(), "/switched");
});

for (const width of [320, 390, 768])
  test(`long project paths fit ${width}px and remain touch operable`, async (t) => {
    const page = await fixture(t, "pending", width);
    await page.waitForFunction(() => window.__initialContext);
    await page.evaluate(() =>
      window.__initialContext({ cwd: "/项目/" + "很长的目录名/".repeat(60), trusted: true }),
    );
    await page.waitForFunction(() => document.querySelector("#status").dataset.ready === "true");
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    const button = await page.locator("#increment").boundingBox();
    assert.ok(button.height >= 44);
    const expand = page.locator("#toggle-path");
    await expand.tap();
    assert.equal(await expand.getAttribute("aria-expanded"), "true");
    assert.ok(
      await page
        .locator("#workspace")
        .evaluate(
          (element) => element.clientWidth >= element.scrollWidth && element.scrollHeight > 50,
        ),
    );
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    await expand.tap();
    assert.equal(await expand.getAttribute("aria-expanded"), "false");
    await expand.tap();
    await page.evaluate(() => window.__listeners["context.changed"]({ cwd: "/short" }));
    assert.equal(await expand.isVisible(), false);
    assert.equal(await page.locator("#workspace").getAttribute("title"), "/short");
    await page.locator("#increment").tap();
    assert.equal(await page.locator("#count").textContent(), "1 次点击");
  });

test("a blocked browser module shows preview instructions instead of inactive controls", async (t) => {
  const page = await fixture(t, "preview", 280);
  await page.route("**/app.js", (route) => route.abort(), { times: 1 });
  await page.reload();
  assert.match(await page.locator("body").innerText(), /README.*HTTP/);
  assert.equal(await page.locator("#status").isVisible(), false);
  assert.equal(await page.locator("#increment").isVisible(), false);

  await page.reload();
  assert.doesNotMatch(await page.locator("body").innerText(), /README.*HTTP/);
  assert.equal(await page.locator("#workspace").innerText(), "浏览器预览");
  await page.locator("#increment").tap();
  assert.equal(await page.locator("#count").innerText(), "1 次点击");
});

test("standalone preview remains available without the Host bridge", async (t) => {
  const page = await fixture(t, "preview");
  await page.getByText("浏览器预览", { exact: true }).waitFor();
  assert.equal(await page.locator("#status").getAttribute("data-ready"), "false");
  assert.equal(await page.locator("#status").textContent(), "未连接 CodeShell");
  assert.equal(await page.locator("#retry").isVisible(), false);
  const reset = page.getByRole("button", { name: "重置" });
  assert.equal(await reset.isDisabled(), true);
  await page.locator("#increment").tap();
  await reset.tap();
  assert.equal(await page.locator("#count").textContent(), "0 次点击");
  assert.equal(await reset.isDisabled(), true);
});

const focusId = (page) => page.evaluate(() => document.activeElement.id);

test("Tab reveals and selects the entire renamed console command on a narrow desktop", async (t) => {
  const page = await fixture(t, "pending", 280);
  await page.setViewportSize({ width: 280, height: 350 });
  const appId = "team-" + "x".repeat(59);
  const current = { appId, host: "desktop", trusted: true, cwd: "/project".repeat(12) };
  await page.evaluate((value) => window.__initialContext(value), current);
  const command = page.locator("#terminal code");
  const selection = () => page.evaluate(() => window.getSelection().toString());
  await page.keyboard.press("Tab");
  assert.equal(await focusId(page), "toggle-path");
  await page.keyboard.press("Tab");
  assert.equal(await selection(), "code-shell panel console " + appId);
  const box = await command.boundingBox();
  assert.ok(box.y >= 4 && box.y + box.height <= 346); // Include the focus outline.
  for (const action of ["click", "click", "tap"]) {
    await command[action]();
    assert.equal(await selection(), "code-shell panel console " + appId);
  }
  await page.keyboard.press("Tab");
  assert.equal(await focusId(page), "increment");
  assert.equal(await selection(), "");
  await page.keyboard.press("Shift+Tab");
  await page.evaluate((value) => window.__listeners["context.changed"](value), {
    ...current,
    trusted: false,
  });
  assert.equal(await command.isVisible(), false);
  assert.equal(await selection(), "");
  assert.equal(await focusId(page), "context-title");
});

test("losing CLI focus reveals read-only feedback after a direct or hidden update", async (t) => {
  const page = await fixture(t, "pending", 280);
  await page.setViewportSize({ width: 280, height: 220 });
  const project = { appId: "team-counter", host: "desktop", cwd: "/长目录".repeat(64) };
  const update = (trusted, visible) =>
    page.evaluate((ctx) => window.__listeners["context.changed"](ctx), {
      ...project,
      trusted,
      visible,
    });
  await update(true, true);
  await page.locator("#toggle-path").press("Enter");
  for (const visible of [true, false]) {
    await page.locator("#toggle-path").press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.tagName), "CODE");
    await update(false, visible);
    if (!visible) {
      await page.waitForFunction(() => document.activeElement === document.body);
      await update(false, true);
    }
    assert.equal(await focusId(page), "context-title");
    const status = page.getByRole("status");
    assert.equal(await status.innerText(), "只读上下文");
    for (const item of [status, page.getByRole("button", { name: "刷新工作区" })]) {
      const box = await item.boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= 220);
    }
    await update(true, true);
  }
});

test("hidden panels ignore shortcuts and Space releases across a tab switch", async (t) => {
  const page = await fixture(t);
  const show = (visible) =>
    page.evaluate((visible) => {
      window.__listeners["context.changed"]({ visible, cwd: "/current", trusted: true });
    }, visible);
  const count = page.locator("#count");
  await show(true);
  await page.locator("#increment").click();
  await page.locator("#reset").focus();
  await page.keyboard.down("Space");
  await show(false);
  await page.keyboard.up("Space");
  assert.equal(await count.innerText(), "1 次点击");
  for (const key of ["ArrowUp", "0", "Enter"]) {
    await page.keyboard.press(key);
    assert.equal(await count.innerText(), "1 次点击");
  }
  await page.keyboard.down("Space");
  await show(true);
  await page.keyboard.up("Space");
  await page.keyboard.down("Space");
  await show(false);
  await show(true);
  await page.keyboard.up("Space");
  assert.equal(await focusId(page), "reset");
  assert.equal(await count.innerText(), "1 次点击");
  await page.keyboard.press("ArrowUp");
  assert.equal(await count.innerText(), "2 次点击");
});

test("a held button cannot activate in a different workspace", async (t) => {
  const page = await fixture(t, "pending", 320);
  const context = { appId: "team-counter", host: "desktop", trusted: true };
  const first = "/第一组/长路径/同名工作区/".repeat(4);
  const second = "/第二组/长路径/同名工作区/".repeat(4);
  const update = (cwd, visible = true) =>
    page.evaluate((ctx) => window.__listeners["context.changed"](ctx), { ...context, cwd, visible });
  await update(first);
  const toggle = page.locator("#toggle-path");
  await toggle.focus();
  await page.keyboard.down("Space");
  await update(second);
  await page.evaluate((ctx) => window.__initialContext(ctx), { ...context, cwd: first });
  await page.keyboard.up("Space");
  assert.equal(await page.locator("#workspace").getAttribute("title"), second);
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");

  await page.locator("#increment").click();
  const reset = page.locator("#reset");
  const count = page.locator("#count");
  await reset.hover();
  await page.mouse.down();
  await update(first);
  await page.mouse.up();
  assert.equal(await count.innerText(), "1 次点击");
  await page.mouse.down();
  await update(first, false);
  await update(first);
  await page.mouse.up();
  assert.equal(await count.innerText(), "1 次点击");
  await page.mouse.down();
  await update(first);
  await page.mouse.up();
  assert.equal(await count.innerText(), "0 次点击");
});

test("a restored guest waits for host visibility before accepting hidden actions", async (t) => {
  const page = await fixture(t, "pending", 320);
  const current = { appId: "team-counter", host: "desktop", trusted: true, cwd: "/B" };
  await page.evaluate((ctx) => {
    window.__listeners["context.changed"]({ ...ctx, cwd: "/A", visible: false });
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    document.dispatchEvent(new Event("visibilitychange"));
    window.__requests[0].resolve({ ...ctx, cwd: "/A", visible: true });
  }, current);
  const button = page.locator("#increment");
  await button.press("ArrowUp");
  assert.equal(await page.locator("#count").innerText(), "0 次点击");
  await page.evaluate((ctx) => window.__listeners["context.changed"](ctx), {
    ...current,
    visible: true,
  });
  await button.press("ArrowUp");
  assert.equal(await page.locator("#count").innerText(), "1 次点击");
  assert.equal(await page.locator("#workspace").getAttribute("title"), current.cwd);
});

test("a hidden retry cannot supersede a newer project or start another read", async (t) => {
  const page = await fixture(t, "pending", 320);
  await page.evaluate(() => window.__listeners["context.changed"]({ cwd: "/project".repeat(20) }));
  await page.locator("#retry").focus();
  await page.keyboard.down("Space");
  await page.evaluate(() => {
    window.__listeners["context.changed"]({ cwd: "/project".repeat(20), visible: false });
    window.__initialContext({ cwd: "/stale", visible: true, trusted: true });
  });
  await page.keyboard.up("Space");
  await page.evaluate(() => document.querySelector("#toggle-path").click());
  assert.equal(await focusId(page), "retry");
  assert.equal(await page.locator("#toggle-path").getAttribute("aria-expanded"), "false");
  await page.evaluate(() => {
    const notify = window.__listeners["context.changed"];
    const current = { host: "desktop", appId: "team-counter", trusted: true };
    for (let i = 0; i < 10; i++) {
      notify({ ...current, cwd: "/background", visible: false });
      notify({ ...current, cwd: "/project-" + i, visible: true });
    }
  });
  assert.equal(await page.evaluate(() => window.__subscriptions), 1);
  assert.equal(await page.evaluate(() => window.__requests.length), 1);
  assert.equal(await focusId(page), "context-title");
  assert.equal(await page.locator("#workspace").innerText(), "/project-9");
  assert.equal(
    await page.locator("#terminal code").innerText(),
    "code-shell panel console team-counter",
  );
});

test("a late read leaves focus and scrolling alone while the host editor is active", async (t) => {
  const host = await fixture(t, "slow");
  await host.route("https://starter.test/host", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<meta charset="UTF-8"><textarea id="editor">保留待替换内容</textarea>
        <iframe name="panel" src="/" width="320" height="220"></iframe>`,
    }),
  );
  await host.goto("https://starter.test/host");
  const panel = host.frame({ name: "panel" });
  const editor = host.locator("#editor");
  await host.clock.fastForward(12000);
  await editor.focus();
  await host.keyboard.press("Tab");
  assert.equal(await focusId(panel), "retry");
  const scroll = await panel.evaluate(() => {
    window.scrollTo(0, document.body.scrollHeight);
    return window.scrollY;
  });

  await host.keyboard.press("Shift+Tab");
  assert.equal(await focusId(host), "editor");
  await editor.evaluate((el) => el.setSelectionRange(2, 5, "backward"));
  assert.equal(await panel.evaluate(() => document.hasFocus()), false);
  await panel.locator("#retry").evaluate((button) => {
    // An iframe clears activeElement on blur. A desktop guest can retain the
    // button. Reproduce only that difference, keeping keyboard focus native.
    Object.defineProperty(document, "activeElement", { configurable: true, value: button });
    window.__initialContext({
      appId: "demo-counter",
      cwd: "/团队".repeat(20),
      host: "desktop",
      trusted: true,
    });
  });
  assert.equal(await panel.locator("#retry").isVisible(), false);
  await panel.evaluate(() => delete document.activeElement);
  assert.equal(await focusId(host), "editor");
  assert.ok((await panel.evaluate(() => window.scrollY)) >= scroll);
  await host.keyboard.insertText("原有");
  assert.equal(await editor.inputValue(), "保留原有内容");
});

test("keyboard retry retains a useful focus point without grabbing focus on later events", async (t) => {
  const page = await fixture(t, "failure");
  await page.keyboard.press("Tab");
  assert.equal(await focusId(page), "retry");
  await page.keyboard.press("Enter");
  await page.locator("#retry").waitFor();
  assert.equal(await focusId(page), "context-title");
  await page.keyboard.press("Tab");
  assert.equal(await focusId(page), "retry");
  await page.keyboard.press("Tab");
  assert.equal(await focusId(page), "increment");
  await page.evaluate(() => window.__listeners["context.changed"]({ cwd: "/restored" }));
  assert.equal(await focusId(page), "increment");
});

test("keyboard path expansion scrolls the path, keeps the tab order and handles project changes", async (t) => {
  const page = await fixture(t, "pending", 320);
  await page.evaluate(() =>
    window.__initialContext({ cwd: "/项目/" + "很长的目录名/".repeat(100) }),
  );
  await page.keyboard.press("Tab");
  assert.equal(await focusId(page), "toggle-path");
  await page.keyboard.press("Enter");
  assert.equal(await focusId(page), "workspace");
  await page.keyboard.press("End");
  await page.waitForFunction(() => document.querySelector("#workspace").scrollTop > 0);
  await page.keyboard.press("Tab");
  assert.equal(await focusId(page), "toggle-path");
  await page.keyboard.press("Space");
  assert.equal(await page.locator("#toggle-path").getAttribute("aria-expanded"), "false");
  await page.evaluate(() => window.__listeners["context.changed"]({ cwd: "/short" }));
  assert.equal(await focusId(page), "context-title");
  await page.keyboard.press("Tab");
  assert.equal(await focusId(page), "retry");
  assert.equal(await page.locator("#retry").textContent(), "刷新工作区");
  await page.keyboard.press("Tab");
  assert.equal(await focusId(page), "increment");
});

for (const colorScheme of ["light", "dark"])
  test(`counter shortcuts are discoverable and local in a narrow ${colorScheme} panel`, async (t) => {
    const page = await fixture(t, "preview", 320);
    await page.emulateMedia({ colorScheme });
    assert.equal(await page.locator("#count-keys").isVisible(), true);
    assert.equal(await page.locator("#increment").getAttribute("aria-keyshortcuts"), "ArrowUp");
    assert.equal(await page.locator("#reset").getAttribute("aria-keyshortcuts"), "0");
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );

    const clicks = () => page.locator("#count").textContent();
    await page.keyboard.press("ArrowUp");
    assert.equal(await clicks(), "0 次点击");
    await page.keyboard.press("Tab");
    assert.equal(await focusId(page), "increment");
    assert.ok(
      await page.evaluate(() => {
        const style = getComputedStyle(document.activeElement);
        return style.outlineStyle !== "none" && parseFloat(style.outlineWidth) >= 2;
      }),
    );
    await page.keyboard.press("ArrowUp");
    assert.equal(await clicks(), "1 次点击");
    await page.keyboard.press("Tab");
    assert.equal(await focusId(page), "reset");
    await page.keyboard.press("ArrowUp");
    assert.equal(await clicks(), "2 次点击");
    await page.keyboard.press("0");
    assert.equal(await clicks(), "0 次点击");
    assert.equal(await focusId(page), "increment");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    assert.equal(await clicks(), "2 次点击");
  });

test("shortcut keys ignore typing, modifier chords, IME, repeats and prior handlers", async (t) => {
  const page = await fixture(t, "preview");
  await page.locator("#increment").click();
  const ignored = await page.evaluate(() => {
    const current = document.activeElement;
    const key = (element, value, init = {}) =>
      element.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: value,
          bubbles: true,
          cancelable: true,
          ...init,
        }),
      );
    const results = [];
    for (const value of ["ArrowUp", "0"]) {
      for (const modifier of [
        "metaKey",
        "ctrlKey",
        "shiftKey",
        "altKey",
        "repeat",
        "isComposing",
      ]) {
        results.push(key(current, value, { [modifier]: true }));
      }
      results.push(key(current, value, { keyCode: 229 }));
      current.addEventListener("keydown", (event) => event.preventDefault(), {
        capture: true,
        once: true,
      });
      key(current, value);
    }
    for (const tag of ["input", "textarea", "select", "div"]) {
      const control = document.createElement(tag);
      if (tag === "div") control.contentEditable = "true";
      document.querySelector(".actions").append(control);
      control.focus();
      results.push(key(control, "ArrowUp"), key(control, "0"), key(current, "ArrowUp"));
      control.remove();
    }
    current.contentEditable = "true";
    current.focus();
    results.push(key(current, "ArrowUp"), key(current, "0"));
    return results.every(Boolean);
  });
  assert.equal(ignored, true);
  assert.equal(await page.locator("#count").textContent(), "1 次点击");
});

test("IME confirmation keys do not click a button after focus leaves an editor", async (t) => {
  const page = await fixture(t);
  await page.evaluate(() => window.__initialContext({ cwd: "/team", trusted: false }));
  await page.locator("#increment").click();
  await page.evaluate(() => document.body.appendChild(document.createElement("input")).focus());
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "中文", selectionStart: 2, selectionEnd: 2 });
  // Use browser events to exercise native button activation.
  const confirm = async (code, down, up, releaseKey) => {
    const space = code === "Space";
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      code,
      key: space ? " " : "Process",
      text: space ? " " : "\r",
      windowsVirtualKeyCode: down,
    });
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      code,
      key: releaseKey ?? (space ? " " : "Enter"),
      windowsVirtualKeyCode: up,
    });
  };
  await page.locator("#reset").focus();
  await confirm("Enter", 229, 13);
  assert.equal(await page.locator("#count").innerText(), "1 次点击");
  await page.locator("#retry").focus();
  await confirm("Space", 229, 32);
  await confirm("Space", 32, 229);
  await confirm("Space", 32, 229, "Process");
  await page.keyboard.up("Space");
  assert.equal(await page.evaluate(() => window.__requests.length), 1);
  assert.equal(await focusId(page), "retry");
  await page.keyboard.press("Space");
  assert.equal(await page.evaluate(() => window.__requests.length), 2);
});

test("repeated page restores keep one subscription and one action per keystroke", async (t) => {
  const page = await fixture(t);
  for (let i = 0; i < 3; ++i) {
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
      window.__initialContext({ cwd: "/restored", trusted: true });
    });
    await page.locator("#increment").press("ArrowUp");
    assert.equal(await page.locator("#count").textContent(), `${i + 1} 次点击`);
    assert.equal(await page.evaluate(() => window.__subscriptions), 1);
  }
  await page.reload();
  assert.equal(await page.locator("#count").textContent(), "0 次点击");
  await page.locator("#increment").press("ArrowUp");
  assert.equal(await page.locator("#count").textContent(), "1 次点击");
});

import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

// Evaluated in the isolated workbench. Keep only the fields needed to
// identify the six guests and check their grants, not their project data.
async function readReadyGuests({ count, active }) {
  const views = [...document.querySelectorAll('#root webview[src^="cspanel:"]')];
  if (views.length !== count) return false;
  try {
    const rows = await Promise.all(
      views.map(async (view) => {
        const context = await view.executeJavaScript(
          "document.body?.innerHTML?.length && window.codeshellPanel.getContext()",
        );
        if (!context) return null;
        return {
          id: context.appId,
          session: context.sessionId,
          trusted: context.trusted,
          visible: context.visible,
          active: view.closest("[data-panel-active]")?.getAttribute("data-panel-active") === "true",
        };
      }),
    );
    return rows.every(
      (row) => row && row.active === (row.id === active) && row.visible === row.active,
    )
      ? rows
      : false;
  } catch {
    // WebContents and its preload bind asynchronously on the first render.
    return false;
  }
}

async function chooseFromPalette(win, query, fromTerminal = false) {
  if (!fromTerminal) await win.locator('[data-panel-action="new-tab"]').focus();
  await win.keyboard.press("Control+k");
  const palette = win.getByRole("dialog", { name: /命令面板|Command palette/i });
  const search = palette.getByRole("combobox");
  await search.fill(query);
  // The panel and an open CLI tab can share an ID. Check the item that
  // Enter will actually activate, then verify the destination below.
  await palette
    .getByRole("option", { name: new RegExp(query), selected: true })
    .waitFor({ timeout: 5_000 });
  await search.press("Enter");
  await palette.waitFor({ state: "hidden" });
}

const readTerminalOutput = (win, text) =>
  win.waitForFunction(
    (expected) => {
      // xterm wraps the JSON across visual rows and substitutes nonbreaking spaces.
      const rows = document.querySelector(
        '[data-panel-active="true"][data-panel-id="terminal"] [role="tabpanel"]:not([hidden]) .xterm-rows',
      );
      return rows?.textContent.replace(/\u00a0/g, " ").includes(expected);
    },
    text,
    { timeout: 15_000 },
  );

async function checkTerminalIdentity(dock, appId, project) {
  const info = dock.getByRole("tabpanel").locator("[data-console-identity]");
  await info.getByText(appId, { exact: true }).waitFor({ timeout: 5_000 });
  await info.getByText(project, { exact: true }).waitFor({ timeout: 5_000 });
  assert.equal(await info.getByTitle(project, { exact: true }).count(), 1);
  assert.ok(await info.evaluate((el) => el.scrollWidth <= el.clientWidth));
}

// Drive the actual dock, keyboard and xterm output. No direct PTY calls or
// injected shell commands. Only built-in read-only console controls are used.
async function verifyPanelTerminals(win, cwd, ids, receipts) {
  const dock = win.locator('[data-panel-active="true"][data-panel-id="terminal"]');
  const menu = dock.getByRole("button", { name: /^(面板 CLI|Panel CLI)$/ });
  const tabs = dock.getByRole("tab");
  const restart = dock.getByRole("button", { name: /重新打开 ·|Reopen ·/ });
  const project = await realpath(cwd);
  // Enter the picker without a terminal already open. Merely inspecting or
  // cancelling the menu must not grant any of the six packages a process.
  await chooseFromPalette(win, "Panel CLI");
  const picker = win.getByRole("menu");
  const filter = win.getByRole("searchbox", { name: /筛选面板 CLI|Filter panel CLI/ });
  await picker.getByText(project, { exact: true }).waitFor({ timeout: 5_000 });
  const rows = picker.getByRole("menuitem");
  assert.equal(await rows.count(), ids.length);
  for (const id of ids) assert.equal(await rows.filter({ hasText: id + " ·" }).count(), 1);
  await win.keyboard.press("End");
  await win.waitForFunction(
    () =>
      [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].at(-1) ===
      document.activeElement,
    undefined,
    { timeout: 5_000 },
  );
  await win.keyboard.press("Escape");
  await picker.waitFor({ state: "hidden", timeout: 5_000 });
  assert.equal(await tabs.count(), 1);
  console.log("PASS keyboard opens and cancels the six-panel CLI menu before the first launch");
  const readOutput = (text) => readTerminalOutput(win, text);
  const enter = async (command) => {
    try {
      await win.waitForFunction(
        () =>
          document.activeElement?.classList.contains("xterm-helper-textarea") &&
          !!document.activeElement.closest(
            '[data-panel-active="true"][data-panel-id="terminal"]',
          ) &&
          !document.activeElement.closest("[hidden]"),
        undefined,
        { timeout: 5_000 },
      );
    } catch (cause) {
      const location = await win.evaluate(() => ({
        kind: document.activeElement?.tagName,
        role: document.activeElement?.getAttribute("role"),
        hidden: Boolean(document.activeElement?.closest("[hidden]")),
        terminals: document.querySelectorAll(".xterm").length,
        openMenus: document.querySelectorAll('[role="menu"]').length,
      }));
      throw new Error("Panel terminal lost keyboard focus: " + JSON.stringify(location), { cause });
    }
    await win.keyboard.type(command);
    await win.keyboard.press("Enter");
  };
  const status = async (id) => {
    await readOutput(id + ">");
    await checkTerminalIdentity(dock, id, project);
    await enter(":status");
    await readOutput(JSON.stringify({ ok: true, result: { panel: id, project } }));
  };
  const launched = [];
  for (const id of ids) {
    if (!launched.length) {
      await win.locator('[data-panel-action="new-tab"]').click();
      const launcher = win.locator("[data-panel-launcher]");
      const search = launcher.getByRole("searchbox");
      await search.fill("CLI " + id);
      await launcher.getByText(/当前对话没有匹配的 CLI 标签|No matching CLI tabs/).waitFor();
      await search.press("Enter");
      assert.ok(await search.evaluate((el) => document.activeElement === el));
      assert.equal(await dock.count(), 0, "CLI search alone must not open a terminal");
      await search.press("ArrowDown");
      const shortcut = launcher.locator("[data-panel-launcher-consoles]");
      assert.ok(await shortcut.evaluate((el) => document.activeElement === el));
      await win.keyboard.press("Enter");
      await filter.waitFor({ timeout: 5_000 });
      assert.equal(await filter.inputValue(), id);
      assert.ok(await filter.evaluate((el) => el === document.activeElement));
    } else {
      await menu.click();
      assert.equal(await filter.inputValue(), "");
      await filter.fill(id);
    }
    const item = win.getByRole("menuitem", { name: new RegExp(id + " ·") });
    assert.equal(await rows.count(), 1);
    await filter.press("Enter");
    assert.ok(await item.evaluate((el) => el === document.activeElement));
    // The modal menu makes the dock aria-hidden until it closes. Check
    // mounted tabs as well as actual Node starts while focus is in the menu.
    assert.equal(await dock.getByRole("tab", { includeHidden: true }).count(), launched.length + 1);
    const starts = (await receipts()).filter((row) => row.event === "terminal-start");
    assert.equal(starts.length, launched.length, "Filtering must not start the package");
    await win.keyboard.press("Enter");
    await status(id);
    launched.push(id);
    assert.equal(
      await tabs.count(),
      launched.length + 1,
      "Keep each console and the original shell",
    );
  }
  assert.equal(await restart.count(), 0);
  // Revisit every live PTY from the menu, including those outside the visible
  // tab strip. A new read-only response proves the input reached that tab.
  const revisited = [];
  for (const [index, id] of ids.entries()) {
    await menu.click();
    const item = win.getByRole("menuitem", { name: new RegExp("(标签|Tab) " + (index + 2) + "$") });
    assert.equal(await filter.inputValue(), "");
    await filter.fill(id + " #" + (index + 2));
    assert.equal(await rows.count(), 1);
    assert.ok(await item.getByText(id, { exact: true }).isVisible());
    await item.click({ timeout: 10_000 });
    await readOutput(id + ">");
    await checkTerminalIdentity(dock, id, project);
    assert.equal(await tabs.nth(index + 1).getAttribute("aria-selected"), "true");
    await enter(":help ops");
    await readOutput('"command":"ops"');
    assert.equal(await tabs.count(), ids.length + 1);
    revisited.push(id);
  }
  const paletteReturns = [];
  // Start in xterm, with the cursor inside an unfinished line. Passing Ctrl+K
  // to readline would erase the suffix and prevent the final read-only reply.
  await win.keyboard.type(":commands no-such-operation");
  await win.keyboard.press("Home");
  for (let i = 0; i < 4; i++) await win.keyboard.press("ArrowRight");
  for (const [index, id] of ids.entries()) {
    await chooseFromPalette(win, "CLI " + id, true);
    await readOutput(id + ">");
    assert.equal(await tabs.nth(index + 1).getAttribute("aria-selected"), "true");
    await enter(index === ids.length - 1 ? "" : ":commands ops");
    await readOutput(index === ids.length - 1 ? '"commands":[]' : '"commands":["ops"');
    assert.equal(await tabs.count(), ids.length + 1);
    paletteReturns.push(id);
  }
  // The dock launcher can only select existing panel terminals. The shell is
  // still tab 1 and must never appear here. Verify fresh input at each target.
  const firstReads = {
    "design-studio": "run list",
    "job-hunt-hq": "run get_job_search_context",
    "quant-lab": "presets",
    "video-download": "jobs",
    "video-studio": "overview",
    "starter-panel": "context",
  };
  const launcherReturns = [];
  for (const [index, id] of ids.entries()) {
    await win.locator('[data-panel-action="new-tab"]').click();
    const launcher = win.locator("[data-panel-launcher]");
    const cards = launcher.locator("[data-launcher-terminal]");
    const search = launcher.getByRole("searchbox");
    await cards.first().waitFor({ timeout: 5000 });
    assert.equal(await cards.count(), 2);
    const previousId = ids[(index + ids.length - 1) % ids.length];
    await cards.filter({ hasText: previousId }).getByText(/^(运行中|Running)$/).waitFor({
      timeout: 5000,
    });
    if (!index) {
      await launcher.getByRole("button", { name: /查看全部 6 个|View all 6/ }).click();
      assert.equal(await cards.count(), ids.length);
      assert.equal(await cards.getByText(/^(运行中|Running)$/).count(), ids.length);
      assert.equal(await search.evaluate((node) => document.activeElement === node), true);
      await search.press("ArrowUp");
      assert.equal(await cards.last().evaluate((node) => document.activeElement === node), true);
      await win.keyboard.press("Home");
      assert.equal(await cards.first().evaluate((node) => document.activeElement === node), true);
      await win.keyboard.press("Escape");
      assert.equal(await search.evaluate((node) => document.activeElement === node), true);
      assert.equal(await search.inputValue(), "CLI ");
    }
    await search.fill("CLI " + id + " #" + (index + 2));
    await cards.filter({ hasText: id }).waitFor({ timeout: 5000 });
    assert.equal(await cards.count(), 1);
    if (index % 3 === 0) await search.press("Enter");
    else if (index % 3 === 1) await cards.click();
    else {
      await search.press("ArrowDown");
      assert.equal(await cards.evaluate((node) => document.activeElement === node), true);
      await win.keyboard.press("Enter");
    }
    await readOutput(id + ">");
    assert.equal(await tabs.nth(index + 1).getAttribute("aria-selected"), "true");
    await enter(":commands --read-only");
    await readOutput(JSON.stringify(firstReads[id]));
    assert.equal(await tabs.count(), ids.length + 1);
    launcherReturns.push(id);
  }
  console.log("PASS launcher finds each existing CLI and preserves all six input targets");
  // The last CLI is already active. A startup card must offer it as well
  // as the other running CLIs, without adding another process or tab.
  const settingsReturns = [];
  const center = win.locator("[data-panel-launcher]");
  const search = center.getByRole("searchbox");
  await chooseFromPalette(win, "Panel startup");
  for (let index = ids.length - 1; index >= 0; index--) {
    const id = ids[index];
    await search.fill(id);
    await center.locator("[data-startup-console-menu]").click({ timeout: 10_000 });
    await filter.waitFor({ timeout: 5_000 });
    assert.equal(await filter.inputValue(), id);
    assert.equal(await rows.count(), 2);
    await filter.press("Enter");
    const existing = rows.first();
    assert.match(await existing.innerText(), new RegExp("(标签|Tab) " + (index + 2) + "$"));
    assert.ok(await existing.evaluate((el) => el === document.activeElement));
    await win.keyboard.press("Enter");
    // If this is already the active terminal its old prompt is visible
    // behind the modal. Wait for Radix to release the dock before counting.
    await picker.waitFor({ state: "hidden", timeout: 5_000 });
    await tabs.nth(index + 1).waitFor({ timeout: 5_000 });
    await readOutput(id + ">");
    assert.equal(await tabs.count(), ids.length + 1);
    assert.equal(await tabs.nth(index + 1).getAttribute("aria-selected"), "true");
    await checkTerminalIdentity(dock, id, project);
    await enter(":format");
    await readOutput('"format":"compact"');
    settingsReturns.push(id);
    await win.locator('[data-panel-action="new-tab"]').click();
    await search.waitFor({ timeout: 5_000 });
    assert.equal(await search.inputValue(), id);
  }
  await win.getByRole("button", { name: /^(关闭标签|Close tab): (新标签页|New tab)$/ }).click();
  assert.equal((await receipts()).filter((row) => row.event === "terminal-start").length, ids.length);
  console.log("PASS six startup cards return to existing CLIs and preserve the settings search");
  for (let index = ids.length - 1; index >= 0; index--) {
    const tab = tabs.nth(index + 1);
    await tab.click();
    assert.equal(await tab.getAttribute("aria-selected"), "true");
    await readOutput(ids[index] + ">");
    await enter(":quit");
    await restart.waitFor({ timeout: 10_000 });
  }
  // The first console can be explicitly reopened without adding another tab.
  await restart.click();
  await restart.waitFor({ state: "hidden", timeout: 10_000 });
  await enter(":commands ops");
  await readOutput('"commands":[');
  assert.equal(await tabs.count(), ids.length + 1);
  await enter(":quit");
  await restart.waitFor({ timeout: 10_000 });
  console.log("PASS six concurrent panel terminals, project status, exit and explicit reopen");
  return { launched, revisited, paletteReturns, launcherReturns, settingsReturns, reopened: ids[0] };
}

/** Run once after the six exact package restores, under the same network,
 * credential, process and temporary-home boundaries as the installation gate. */
export async function verifyLauncherStartup({ win, cwd, cases, ipc, harness, receipts, readDesktopStartup }) {
  const { seedWorkbenchSessions, waitForWorkbenchSelection, waitForAsyncFunction } = harness;
  const project = await win.evaluate(
    async (root) =>
      (await window.codeshell.projectRegistry.list()).find((row) =>
        row.roots.some((item) => item.path === root),
      ),
    cwd,
  );
  assert.ok(project, "Missing startup fixture project");
  const wanted = cases.map(({ manifest }) => manifest.id).sort();
  assert.equal(wanted.length, 6);
  const registered = await ipc("listPanelApps", cwd, "en");
  assert.deepEqual(registered.map((item) => item.appId).sort(), wanted);
  const countSessions = () =>
    win.evaluate(
      async (id) => (await window.codeshell.sessionV3.listProject(id, 64)).sessions.length,
      project.id,
    );
  const before = await countSessions();
  const first = "starter-panel";
  const title = cases.find(({ manifest }) => manifest.id === first).manifest.title;

  await win.getByRole("button", { name: /^(扩展|Extensions)$/ }).click();
  await win.getByRole("button", { name: "Panel Apps", exact: true }).click();
  const switches = win.getByRole("switch", { name: /启动时自动打开|Open .* on startup/ });
  await switches.nth(wanted.length - 1).waitFor({ state: "visible" });
  assert.equal(await switches.count(), wanted.length);
  for (let index = 0; index < wanted.length; index++) {
    const control = switches.nth(index);
    assert.equal(await control.isChecked(), false);
    await control.click();
    assert.equal(await control.isChecked(), true);
  }
  const star = win
    .getByRole("button", { name: "启动时优先显示「" + title["zh-CN"] + "」", exact: true })
    .or(win.getByRole("button", { name: "Show " + title.en + " first on startup", exact: true }));
  await star.click();
  assert.equal(await star.getAttribute("aria-pressed"), "true");
  assert.equal(await countSessions(), before);
  assert.equal((await ipc("panelConsolePreference", cwd)).selection, null);
  assert.equal(await win.locator('#root webview[src^="cspanel:"]').count(), 0);

  const sessionId = "six-panel-apps-integration",
    sessionTitle = "Startup test in desktop A";
  await seedWorkbenchSessions(win, {
    [project.id]: {
      sessions: [{ id: sessionId, title: sessionTitle }],
      activeSessionId: sessionId,
    },
  });
  const started = Date.now();
  await win.reload({ waitUntil: "domcontentloaded" });
  await waitForWorkbenchSelection(win, project.id, sessionId);
  await win.getByRole("button", { name: sessionTitle, exact: true }).click();

  async function verify(active) {
    const rows = await waitForAsyncFunction(
      win,
      readReadyGuests,
      { count: wanted.length, active },
      { timeout: 60_000, polling: 250 },
    );
    assert.deepEqual(rows.map((row) => row.id).sort(), wanted);
    return cases.map(({ manifest }) => {
      const guest = rows.find((row) => row.id === manifest.id);
      assert.equal(guest.trusted, true, manifest.id);
      const sessionContext = manifest.permissions.includes("context.session");
      assert.equal(guest.session, sessionContext ? sessionId : undefined, manifest.id);
      return { id: guest.id, visible: guest.visible, sessionContext };
    });
  }

  const guests = await verify(first);
  const reloadMs = Date.now() - started;
  const selections = ["design-studio", "job-hunt-hq", first];
  for (const id of selections) {
    await chooseFromPalette(win, id);
    await verify(id);
  }
  const terminals = await verifyPanelTerminals(win, cwd, wanted, receipts);
  await verify(null);
  // All console tabs have exited. Their saved layout cannot authorize
  // anything on its own. Opt in through each package's desktop control.
  const configure = async (enabled) => {
    const center = win.locator("[data-panel-launcher]");
    if (enabled) {
      await chooseFromPalette(win, "Panel startup");
      await win.waitForFunction(() =>
        document.activeElement?.matches('[data-panel-launcher] input[type="search"]'),
      );
    } else {
      await win.locator('[data-panel-action="new-tab"]').click();
      await center.locator("[data-panel-startup-settings]").click();
    }
    await center.locator("[data-panel-startup-overview]").waitFor();
    const totals = center.locator("[data-startup-total]");
    const verifyTotals = async (count) => {
      await totals.nth(1).filter({ hasText: new RegExp("^" + count + "$") }).waitFor({
        timeout: 15000,
      });
      assert.deepEqual(await totals.allTextContents(), [String(wanted.length), String(count)]);
    };
    await verifyTotals(enabled ? 0 : wanted.length);
    assert.equal(await center.getByRole("article").count(), wanted.length);
    assert.equal(await center.getByRole("switch").count(), wanted.length * 2);
    if (enabled) {
      const search = center.getByRole("searchbox");
      assert.equal(await center.locator("[data-startup-services]").count(), 1);
      await search.fill("market-feed CLI");
      const choice = center.getByRole("article");
      assert.equal(await choice.count(), 1);
      await choice.getByText(/quant-lab ·/).waitFor({ timeout: 10000 });
      await choice.getByText(/^(后台服务|Background service) · market-feed$/).waitFor({ timeout: 10000 });
      await search.press("Escape");
      await verifyTotals(0);
      assert.equal(await center.getByRole("switch").count(), wanted.length * 2);
      console.log("PASS service and CLI filters locate the declared package without changing its startup choices");
    }
    const toggles = center.getByRole("switch", {
      name: /桌面启动时运行|Run .* CLI at desktop startup/,
    });
    await toggles.nth(wanted.length - 1).waitFor();
    assert.equal(await toggles.count(), wanted.length);
    for (let i = 0; i < wanted.length; i++) {
      const control = toggles.nth(i);
      await control.waitFor();
      const card = center.getByRole("article").filter({
        has: win.getByRole("switch", {
          name: await control.getAttribute("aria-label"),
          exact: true,
        }),
      });
      await win.waitForFunction((item) => !item.disabled, await control.elementHandle(), {
        timeout: 15000,
      });
      assert.equal(await control.isChecked(), !enabled);
      const autoOpen = card.getByRole("switch", { name: /启动时自动打开|Open .* on startup/ });
      assert.equal(await autoOpen.isChecked(), true);
      await control.click();
      await card
        .getByText(
          enabled ? /下次启动桌面端|next desktop launch/ : /已关闭自启动|Auto-start is off/,
        )
        .waitFor({ timeout: 15000 });
      assert.equal(await control.isChecked(), enabled);
      assert.equal(await autoOpen.isChecked(), true, "CLI opt-in must not change the panel view");
      await verifyTotals(enabled ? i + 1 : wanted.length - i - 1);
    }
    await win.getByRole("button", { name: /^(关闭标签|Close tab): (新标签页|New tab)$/ }).click();
    const status = readDesktopStartup(cwd);
    assert.deepEqual(status, {
      project: await realpath(cwd),
      panels: wanted.map((id) => ({
        id,
        version: cases.find(({ manifest }) => manifest.id === id).manifest.version,
        state: enabled ? "enabled" : "off",
      })),
    });
    console.log("PASS host CLI confirms six desktop startup choices", enabled ? "enabled" : "off");
    assert.equal((await ipc("panelConsolePreference", cwd)).selection, null);
  };
  await configure(true);
  await chooseFromPalette(win, first);
  await verify(first);
  const autoStart = Date.now();
  await win.reload({ waitUntil: "domcontentloaded" });
  await waitForWorkbenchSelection(win, project.id, sessionId);
  const conversationMs = Date.now() - autoStart;
  await verify(first);
  const guestsMs = Date.now() - autoStart;
  let ptyStarts;
  const dock = win.locator('[data-panel-id="terminal"]');
  // Hidden xterms can defer painting indefinitely. Establish concurrency
  // from actual process receipts while the preferred panel still has focus.
  const deadline = Date.now() + 30_000;
  for (;;) {
    const records = await receipts();
    const started = records.filter((row) => row.event === "terminal-start" && row.at >= autoStart);
    assert.ok(started.length <= wanted.length, "Unexpected duplicate automatic PTY");
    if (started.length === wanted.length) {
      for (const row of started) process.kill(row.pid, 0);
      ptyStarts = started.map((row) => row.at - autoStart);
      break;
    }
    assert.ok(Date.now() < deadline, "Only " + started.length + " automatic PTYs reached Node");
    await delay(100);
  }
  await verify(first);
  await win.waitForFunction(
    (count) => document.querySelectorAll('[data-panel-id="terminal"] .xterm').length === count,
    wanted.length + 1,
    { timeout: 15000 },
  );
  terminals.automaticMs = Date.now() - autoStart;
  // The first reload measures a GUI-only configuration. Compare milestones
  // on this same reload when assessing whether CLI readiness lagged the UI.
  terminals.startupMs = {
    conversation: conversationMs,
    guests: guestsMs,
    firstProcess: Math.min(...ptyStarts),
    lastProcess: Math.max(...ptyStarts),
    dockAndGuests: terminals.automaticMs,
  };
  console.log("Desktop startup (ms)", JSON.stringify(terminals.startupMs));
  assert.equal(await dock.locator(".xterm").count(), wanted.length + 1, "Reused terminal layout");
  await configure(false);
  terminals.automatic = [];
  for (const id of wanted) {
    await chooseFromPalette(win, "CLI " + id);
    await win.waitForFunction(
      () =>
        document.activeElement?.classList.contains("xterm-helper-textarea") &&
        !document.activeElement.closest("[hidden]"),
      undefined,
      { timeout: 10000 },
    );
    await readTerminalOutput(win, id + ">");
    await checkTerminalIdentity(dock, id, await realpath(cwd));
    await win.keyboard.type(":status");
    await win.keyboard.press("Enter");
    await readTerminalOutput(
      win,
      JSON.stringify({ ok: true, result: { panel: id, project: await realpath(cwd) } }),
    );
    await win.keyboard.type(":quit");
    await win.keyboard.press("Enter");
    await dock.getByRole("button", { name: /重新打开 ·|Reopen ·/ }).waitFor({ timeout: 10000 });
    terminals.automatic.push(id);
  }
  console.log(
    "PASS all six approved desktop terminals restored concurrently and remained usable after opt-out",
  );
  assert.equal(await countSessions(), before + 1);
  assert.equal((await ipc("panelConsolePreference", cwd)).selection, null);
  console.log("PASS six restored guests, visibility, session grants and command palette focus");
  return { first, guests, selections, reloadMs, terminals };
}

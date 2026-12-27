import assert from "node:assert/strict";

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

/** Run once after the six exact package restores, under the same network,
 * credential, process and temporary-home boundaries as the installation gate. */
export async function verifyLauncherStartup({ win, cwd, cases, ipc, harness }) {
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
    await win.locator('[data-panel-action="new-tab"]').focus();
    await win.keyboard.press("Control+k");
    const palette = win.getByRole("dialog", { name: /命令面板|Command palette/i });
    const search = palette.getByRole("combobox");
    await search.fill(id);
    await palette.getByRole("option", { name: new RegExp(id) }).waitFor();
    await search.press("Enter");
    await palette.waitFor({ state: "hidden" });
    await verify(id);
  }
  assert.equal(await countSessions(), before + 1);
  assert.equal((await ipc("panelConsolePreference", cwd)).selection, null);
  console.log("PASS six restored guests, visibility, session grants and command palette focus");
  return { first, guests, selections, reloadMs };
}

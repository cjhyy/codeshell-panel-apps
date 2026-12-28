import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fixture, initialPath, secondPath, source } from "./autosave-ui.fixture.mjs";
import { normalizeDesignDocument } from "../../../apps/design-studio/app/document.mjs";
import { createDesignIndexPersistencePlan } from "../../../apps/design-studio/app/document-index.mjs";
import { createDesignResourcePersistencePlan } from "../../../apps/design-studio/app/resource-store.mjs";

async function setup(t) {
  const sourceOverrides = new Map();
  if (process.env.DESIGN_STUDIO_FILE_SWITCH_OLD_ROOT) {
    for (const name of ["index.html", "app.js", "style.css"]) sourceOverrides.set(name,
      await readFile(`${process.env.DESIGN_STUDIO_FILE_SWITCH_OLD_ROOT}/${name}`, "utf8"));
  }
  return fixture(t, { sourceOverrides });
}

async function openSaveAs(page, path) {
  if (!await page.locator("#save-as").isVisible()) await page.locator("#compact-actions summary").click();
  await page.locator("#save-as").click();
  await page.locator("#save-as-path").fill(path);
}

async function switchProject(f) {
  f.files.set(`/project/B:${initialPath}`, source("B first"));
  f.files.set(`/project/B:${secondPath}`, source("B second"));
  await f.page.evaluate(() => window.switchAutosaveProject("/project/B"));
  await f.page.waitForFunction(() => !document.querySelector(".workspace").inert &&
    document.querySelector("#prop-document-name").value === "B first");
}

const defaultPath = "designs/design.codesign.json";
const experiment = number => `designs/landing-pages/experiment-${String(number).padStart(2, "0")}/front.codesign.json`;
const manyFiles = () => new Map(Array.from({ length: 45 }, (_, i) => [experiment(i + 1), source("Experiment " + (i + 1))]));
const noWrites = f => assert.deepEqual(f.calls.filter(call => call.method === "workspace.writeText"), []);

test("a narrow sidebar can switch a saved CLI design to the browser canvas when Wasm is unavailable", async t => {
  const path = "designs/首页/Workspace-Sidebar_2026_Homepage_Experiment_Iteration_04-Mobile-Preview.codesign.json";
  const f = await fixture(t, { blank: true, extraFiles: new Map([[path, source("CLI design")]]) });
  const { page } = f;
  const mode = page.locator("#renderer-mode");
  const checkControls = async width => {
    const clipped = await page.locator(".canvas-meta :is(select, button, #renderer-state)").evaluateAll(controls => {
      const bounds = document.querySelector("#stage-wrap").getBoundingClientRect();
      return controls.filter(el => {
        const rect = el.getBoundingClientRect();
        return rect.left < bounds.left || rect.right > bounds.right || rect.bottom > bounds.bottom ||
          el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth ||
          document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) !== el;
      }).map(el => el.id);
    });
    assert.deepEqual(clipped, [], `canvas controls must be readable and clickable at ${width}px`);
  };
  await page.setViewportSize({ width: 320, height: 568 });
  await page.reload();
  await page.locator('#stage-wrap[data-renderer-status="unavailable"]').waitFor();
  await page.waitForFunction(() => !document.querySelector(".workspace").inert);
  assert.equal(await page.locator("#document-path").inputValue(), path);
  await checkControls(320);
  assert.match(await page.locator("#renderer-message-text").textContent(), /浏览器 HTML\/CSS/u);
  assert.equal(await page.locator("#toast").evaluate(el => el.scrollWidth <= el.clientWidth &&
    el.getBoundingClientRect().bottom <= document.querySelector(".canvas-meta").getBoundingClientRect().top), true);
  await mode.click();
  await page.locator(".panel-select-option").filter({ hasText: "浏览器 HTML/CSS" }).click();
  await page.locator('#stage-wrap[data-browser-active="true"]').waitFor();
  for (const width of [320, 360, 390, 420]) {
    await page.setViewportSize({ width, height: 640 });
    await checkControls(width);
  }
  await page.locator("#toggle-grid").click();
  assert.equal(await page.locator("#toggle-grid").getAttribute("aria-pressed"), "false");
  await page.reload();
  await page.locator('#stage-wrap[data-browser-active="true"]').waitFor();
  assert.equal(await mode.inputValue(), "browser");
  assert.equal(await page.locator("#prop-document-name").inputValue(), "CLI design");
  noWrites(f);
  assert.deepEqual(f.errors, []);
});

test("startup picker leaves an untouched project clean across hiding and reopening after CLI creation", async t => {
  const f = await fixture(t, { blank: true, visible: false });
  const { page } = f;
  await page.setViewportSize({ width: 320, height: 568 });
  await page.evaluate(() => window.showPanel(true));
  await page.waitForFunction(() => document.querySelector("#repo-files-list .files-empty"));
  assert.equal(await page.locator("#save-state").textContent(), "未保存");
  assert.equal(await page.locator("#document-title").textContent(), "打开设计");
  assert.equal(await page.locator("#document-title").evaluate(el => el.scrollWidth === el.clientWidth), true);
  assert.equal((await page.evaluate(() => window.tools.get_design_metadata())).dirty, false);
  assert.equal(f.calls.filter(call => call.method === "workspace.list").length, 1);
  await page.keyboard.press("Control+o");
  await page.locator("#files-list .files-empty").waitFor();
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.showPanel(false));
  await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
  assert.equal(f.calls.some(call => call.method === "storage.compareAndSet" && call.value?.record), false);
  assert.equal(await page.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true }))), true);
  f.files.set(`/project/A:${defaultPath}`, source("From the terminal"));
  await page.reload({ timeout: 4000 });
  await page.waitForFunction(() => !document.querySelector(".workspace").inert);
  await page.evaluate(() => window.showPanel(true));
  assert.equal(await page.locator("#prop-document-name").inputValue(), "From the terminal");
  assert.equal(await page.locator("#save-state").textContent(), "已保存");
  noWrites(f);
  assert.deepEqual(f.errors, []);
});

for (const empty of [true, false]) {
  test(`startup picker ${empty ? "ignores an older, untouched placeholder" : "protects a real restored edit"} when the CLI filled its destination`, async t => {
    const f = await fixture(t, { blank: true, clock: true });
    const { page } = f;
    await f.rename("Keep my draft");
    await page.evaluate(() => window.showPanel(false));
    await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
    const journal = [...f.records.values()].find(record => record?.record);
    assert.ok(journal?.record.operations.length);
    // Leave A before seeding a previous session so unload cannot write over it.
    await page.evaluate(() => window.switchAutosaveProject("/project/B"));
    await page.waitForFunction(() => !document.querySelector(".workspace").inert);
    // Older versions wrote the same baseline with no operations on first hide.
    if (empty) journal.record.operations = [];
    f.files.set(`/project/A:${defaultPath}`, source("CLI default"));
    await page.reload({ timeout: 4000 });
    await page.waitForFunction(() => !document.querySelector(".workspace").inert);
    assert.equal(await page.locator("#prop-document-name").inputValue(), empty ? "CLI default" : "Keep my draft");
    if (!empty) {
      await page.keyboard.press("Control+o");
      const row = page.locator("#files-list .file-row");
      await row.waitFor();
      assert.equal(await row.getAttribute("aria-current"), null);
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelector("#file-switch-status").dataset.kind === "error",
        undefined, { timeout: 1800 });
      await page.keyboard.press("Escape");
      await page.locator(".brand").click();
      await page.keyboard.press("Control+z");
      assert.equal(await page.locator("#prop-document-name").inputValue(), "A design");
    }
    noWrites(f);
    assert.deepEqual(f.errors, []);
  });
}

test("startup picker does not mistake a suggested draft destination for an open CLI document", async t => {
  const f = await fixture(t, { blank: true });
  const { page } = f;
  f.files.set(`/project/A:${defaultPath}`, source("Created while mounted"));
  await page.keyboard.press("Control+o");
  const row = page.locator("#files-list .file-row");
  await row.waitFor();
  assert.equal(await row.getAttribute("aria-current"), null);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => !document.querySelector("#files-dialog").open);
  assert.equal(await page.locator("#prop-document-name").inputValue(), "Created while mounted");
  noWrites(f);
  assert.deepEqual(f.errors, []);
});

test("startup picker keeps search, status and actions accessible while a long list scrolls on its own", async t => {
  const f = await fixture(t, { blank: true, extraFiles: manyFiles() });
  const { page } = f;
  for (const viewport of [{ width: 320, height: 568 }, { width: 640, height: 320 }]) {
    await page.setViewportSize(viewport);
    await page.keyboard.press("Control+o");
    await page.locator("#files-list .file-row").first().waitFor();
    const list = page.locator("#files-list");
    assert.equal(await list.getAttribute("role"), "listbox");
    assert.equal(await list.evaluate(el => el.scrollHeight > el.clientHeight), true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("End");
    assert.equal(await page.locator(":focus .file-copy span").textContent(), experiment(45));
    for (const locator of ["#design-file-search", "#file-switch-status", "#files-list :focus", "#new-document"]) {
      const box = await page.locator(locator).boundingBox();
      assert.ok(box && box.y >= 0 && box.y + box.height <= viewport.height, locator);
    }
    assert.equal(await list.evaluate(el => el.scrollTop > 0 && el.scrollWidth === el.clientWidth), true);
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowUp");
    assert.equal(await page.evaluate(() => document.activeElement.id), "design-file-search");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "new-document");
    await page.keyboard.press("Escape");
  }
  noWrites(f);
  assert.deepEqual(f.errors, []);
});

test("startup picker ignores IME confirmation, then opens the chosen file on Enter", async t => {
  const f = await setup(t);
  const { page } = f;
  await page.keyboard.press("Control+o");
  await page.locator("#files-list .file-row").first().waitFor();
  const search = page.locator("#design-file-search");
  await search.fill("second");
  await search.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
  assert.equal(f.calls.some(call => call.method === "workspace.readText" && call.path === secondPath), false);
  await search.press("Enter");
  await page.waitForFunction(() => !document.querySelector("#files-dialog").open);
  assert.equal(await page.locator("#document-path").inputValue(), secondPath);
  noWrites(f);
  assert.deepEqual(f.errors, []);
});

test("a Chinese IME confirmation cannot submit the file dialog or open its first match", async t => {
  const target = "designs/中文 设计.codesign.json";
  const f = await fixture(t, { extraFiles: [[target, source("中文")]] });
  const { page } = f;
  await page.keyboard.press("Control+o");
  await page.locator("#files-list .file-row").first().waitFor();
  const search = page.locator("#design-file-search");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "中", selectionStart: 1, selectionEnd: 1 });
  // Some webviews omit isComposing on a key before compositionend.
  await search.dispatchEvent("keydown", { key: "ArrowDown", code: "ArrowDown" });
  assert.equal(await search.evaluate(el => document.activeElement === el), true);
  await page.keyboard.press("Enter");
  assert.equal(await page.locator("#files-dialog").isVisible(), true);
  await cdp.send("Input.insertText", { text: "中文" });
  for (const type of ["rawKeyDown", "keyUp"])
    await cdp.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 229 });
  await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
  assert.equal(await search.inputValue(), "中文");
  assert.equal(await search.evaluate(el => document.activeElement === el), true);
  assert.equal(f.calls.some(call => call.method === "workspace.readText" && call.path === target), false);
  await page.keyboard.press("Enter");
  await page.waitForFunction(path => document.querySelector("#document-path").value === path, target);
  noWrites(f);
  assert.deepEqual(f.errors, []);
});

for (const drawer of [false, true]) {
  test(`IME replacement in the ${drawer ? "drawer" : "picker"} keeps the confirmed matches during a slow listing or open`,
    { timeout: 10000 }, async t => {
    const original = "designs/纯中文版.codesign.json", target = "designs/纯英文版.codesign.json";
    const f = await fixture(t, { extraFiles: [[original, source("中文")], [target, source("英文")]] });
    const { page } = f;
    await page.setViewportSize({ width: 320, height: 568 });
    await page.locator("#repo-files-list .file-row").first().waitFor({ state: "attached" });
    const listing = f.pauseCall("workspace.list", ({ path }) => path === "designs");
    if (drawer) {
      await page.locator("#toggle-inspector").click();
      await page.locator("#repo-files-tab-button").click();
    } else await page.keyboard.press("Control+o");
    await listing.entered;
    const search = page.locator(drawer ? "#repo-file-search" : "#design-file-search");
    const list = page.locator(drawer ? "#repo-files-list" : "#files-list");
    const paths = list.locator(".file-copy span");
    const cdp = await page.context().newCDPSession(page);
    const replace = async () => {
      await search.evaluate(el => el.setSelectionRange(1, 3, "backward"));
      await cdp.send("Input.imeSetComposition", { text: "ying", selectionStart: 4, selectionEnd: 4 });
    };
    await search.fill("纯中文版");
    await replace();
    listing.release();
    await list.locator(".file-row, .files-empty").first().waitFor();
    assert.deepEqual(await paths.allTextContents(), [original]);
    await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
    assert.equal(await search.inputValue(), "纯中文版");
    const opening = f.pauseCall("workspace.readText", ({ path }) => path === original);
    await search.press("Enter");
    await opening.entered;
    await replace();
    assert.equal(await list.getAttribute("aria-busy"), null);
    assert.equal(await list.locator(".file-row").isEnabled(), true);
    opening.release();
    await cdp.send("Input.imeSetComposition", { text: "英文", selectionStart: 2, selectionEnd: 2 });
    assert.deepEqual(await paths.allTextContents(), [original]);
    await cdp.send("Input.insertText", { text: "英文" });
    assert.deepEqual(await paths.allTextContents(), [target]);
    await search.press("Enter");
    await page.waitForFunction(path => document.querySelector("#document-path").value === path, target);
    noWrites(f);
    assert.deepEqual(f.errors, []);
  });
}

test("startup picker provides keyboard access to fresh, distinguishable paths in the narrow file drawer", async t => {
  const f = await fixture(t, { blank: true, extraFiles: manyFiles() });
  const { page } = f;
  await page.setViewportSize({ width: 640, height: 320 });
  await page.waitForFunction(() => document.querySelector("#repo-files-list .file-row"));
  f.files.set(`/project/A:${experiment(46)}`, source("Added by CLI"));
  await page.locator("#toggle-inspector").press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement.matches(".inspector-tab.active")), true);
  await page.keyboard.press("End");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.id), "repo-file-search");
  const search = page.locator("#repo-file-search");
  const list = page.locator("#repo-files-list");
  await search.fill("EXPERIMENT-4");
  await page.waitForFunction(() => document.querySelectorAll("#repo-files-list .file-row").length === 7,
    undefined, { timeout: 1800 });
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.locator(":focus .file-copy span").textContent(), experiment(41));
  await page.keyboard.press("End");
  assert.equal(await page.locator(":focus .file-copy span").textContent(), experiment(46));
  assert.equal(await list.evaluate(el => {
    const row = document.activeElement, path = row.querySelector(".file-copy span");
    return el.scrollTop > 0 && el.clientHeight >= row.offsetHeight && el.clientWidth === el.scrollWidth &&
      path.clientHeight === path.scrollHeight && path.clientWidth === path.scrollWidth;
  }), true);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector("#prop-document-name").value === "Added by CLI",
    undefined, { timeout: 1800 });
  await page.waitForFunction(() => !document.querySelector(".workspace").classList.contains("inspector-open"),
    undefined, { timeout: 1800 });
  assert.equal(await page.evaluate(() => document.activeElement.id), "toggle-inspector");
  noWrites(f);
  assert.deepEqual(f.errors, []);
});

test("startup picker refreshes a reopened drawer and forgets its filter across projects", async t => {
  const f = await setup(t);
  const { page } = f;
  await page.setViewportSize({ width: 360, height: 640 });
  await page.locator("#toggle-inspector").click();
  await page.locator("#repo-files-tab-button").click();
  await page.locator("#repo-files-list .file-row").first().waitFor();
  const search = page.locator("#repo-file-search");
  await search.fill("experiment-12");
  assert.equal(await page.locator("#repo-files-list .file-row").count(), 0);
  await page.locator("#close-inspector").click();
  f.files.set(`/project/A:${experiment(12)}`, source("CLI while closed"));
  await page.locator("#toggle-inspector").click();
  await page.locator("#repo-files-list .file-row").waitFor({ timeout: 1400 });
  assert.equal(await search.inputValue(), "experiment-12");
  await search.press("Escape");
  assert.equal(await search.inputValue(), "");
  assert.equal(await page.locator("#repo-files-list .file-row").count(), 3);
  await search.fill("experiment-12");
  await search.selectText();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "zhong", selectionStart: 5, selectionEnd: 5 });
  await switchProject(f);
  await page.locator("#repo-files-list .file-row").first().waitFor({ timeout: 1400 });
  assert.equal(await search.inputValue(), "");
  assert.equal(await page.locator("#repo-files-list .file-row").count(), 2);
  noWrites(f);
  assert.deepEqual(f.errors, []);
});

test("a moved source can be saved to a new path without losing edits, undo, or the moved file", async t => {
  const f = await setup(t);
  const { page, files } = f;
  const copy = "designs/rescue.codesign.json";
  const moved = "designs/moved.codesign.json";
  files.set(`/project/A:${moved}`, files.get(`/project/A:${initialPath}`));
  files.delete(`/project/A:${initialPath}`);
  await f.rename("Local changes");
  await openSaveAs(page, copy);
  await page.locator("#save-as-confirm").click();
  await page.waitForFunction(() => !document.querySelector("#save-as-dialog").open ||
    !document.querySelector("#save-as-status").textContent.includes("副本会保留"));
  assert.equal(await page.locator("#document-path").inputValue(), copy, await page.locator("#save-as-status").textContent());
  assert.equal(JSON.parse(files.get(`/project/A:${copy}`)).name, "Local changes");
  const recents = [...f.records.values()].find(record => Array.isArray(record?.paths));
  assert.equal(recents.paths[0], copy);
  assert.equal(files.has(`/project/A:${initialPath}`), false);
  assert.equal(files.get(`/project/A:${moved}`), source("First"));
  await page.locator(".brand").click();
  await page.keyboard.press("Control+z");
  assert.equal(await page.locator("#prop-document-name").inputValue(), "First");
  assert.deepEqual(f.errors, []);
});

test("a Save As create-only collision cannot grant ownership of a byte-identical competing file", async t => {
  const f = await setup(t);
  const { page, files } = f;
  const copy = "designs/other-writer.codesign.json";
  await f.rename("Identical snapshot");
  await openSaveAs(page, copy);
  f.collideNextCreate();
  await page.locator("#save-as-confirm").click();
  await page.waitForFunction(() => !document.querySelector("#save-as-dialog").open ||
    !document.querySelector("#save-as-status").textContent.includes("副本会保留"));
  assert.equal(await page.locator("#document-path").inputValue(), initialPath);
  assert.equal(await page.locator("#save-as-dialog").evaluate(dialog => dialog.open), true);
  await page.locator("#save-as-cancel").click();
  await f.rename("Only the original file should change");
  await page.keyboard.press("Control+s");
  await page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
  assert.equal(JSON.parse(files.get(`/project/A:${copy}`)).name, "Identical snapshot");
  assert.equal(JSON.parse(files.get(`/project/A:${initialPath}`)).name, "Only the original file should change");
  assert.deepEqual(f.errors, []);
});

for (const picker of ["files", "save-as"]) {
  test(`project change dismisses the old ${picker} dialog before the new workspace accepts input`, async t => {
    const f = await setup(t);
    if (picker === "files") {
      await f.page.locator("#open-files").click();
      await f.page.locator("#files-list .file-row").first().waitFor();
    } else {
      await openSaveAs(f.page, "designs/project-a-only.codesign.json");
    }
    await switchProject(f);
    assert.equal(await f.page.locator(`#${picker}-dialog`).evaluate(dialog => dialog.open), false);
    assert.equal(await f.page.locator("#files-list .file-row").count(), 0);
    assert.equal(await f.page.locator("#save-as-path").inputValue(), "");
    assert.deepEqual(f.errors, []);
  });
}

test("a cancelled slow file open leaves the original document and its undo history active", async t => {
  const f = await setup(t);
  await f.rename("Preserve my undo");
  const hold = f.pauseCall("workspace.readText", ({path}) => path === secondPath);
  await f.switchFile(secondPath);
  await hold.entered;
  await f.page.keyboard.press("Escape");
  await f.page.waitForFunction(() => !document.querySelector("#files-dialog").open);
  hold.release();
  await f.page.waitForFunction(() => !document.querySelector("#files-list").hasAttribute("aria-busy"));
  assert.equal(await f.page.locator("#document-path").inputValue(), initialPath);
  assert.equal(await f.page.locator("#save-state").textContent(), "已保存");
  await f.page.locator(".brand").click();
  await f.page.keyboard.press("Control+z");
  assert.equal(await f.page.locator("#prop-document-name").inputValue(), "First");
  assert.deepEqual(f.errors, []);
});

test("a file listing from a previous project cannot close the new project's open picker", async t => {
  const f = await setup(t);
  const {page} = f;
  await page.waitForFunction(() => document.querySelector("#repo-files-list .file-row"));
  const hold = f.pauseCall("workspace.list", () => true);
  await page.locator("#open-files").click();
  await hold.entered;
  await page.keyboard.press("Escape");
  await switchProject(f);
  await page.locator("#open-files").click();
  await page.locator("#files-list .file-row").first().waitFor();
  hold.release();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.locator("#files-dialog").evaluate(dialog => dialog.open), true);
  assert.equal(await page.locator("#files-list .file-row").count(), 2);
  assert.deepEqual(f.errors, []);
});

test("keyboard users can verify same-named projects against CLI :status at 320px", { timeout: 10000 }, async t => {
  const f = await setup(t);
  const { page } = f;
  const other = "/project/第 二 份/客户/与旧项目同名的设计工作区/迭代六/A";
  f.files.set(`${other}:${initialPath}`, source("Other first"));
  f.files.set(`${other}:${secondPath}`, source("Other second"));
  await page.setViewportSize({ width: 320, height: 568 });
  const checkProject = async (path, drawer = false) => {
    const container = page.locator(drawer ? "#repo-files-tab" : "#files-dialog");
    const field = container.getByLabel("当前项目路径", { exact: true });
    const button = container.getByRole("button", { name: "项目路径", exact: true });
    assert.equal(await field.inputValue(), "");
    for (const key of drawer ? ["Tab", "Tab", "Tab"] : ["Shift+Tab"]) await page.keyboard.press(key);
    assert.equal(await button.evaluate(el => el === document.activeElement), true);
    await page.keyboard.press("Enter");
    assert.equal(await field.inputValue(), path);
    assert.equal(await field.evaluate(el => el.readOnly && el.clientWidth > 0 && el.scrollWidth === el.clientWidth), true);
  };
  await page.locator("#repo-files-list .file-row").first().waitFor({ state: "attached" });
  const hold = f.pauseCall("workspace.list", () => true);
  await page.keyboard.press("Control+o");
  await hold.entered;
  await checkProject("/project/A");
  await page.evaluate(root => {
    window.showPanel(false);
    window.switchAutosaveProject(root);
    window.showPanel(true);
  }, other);
  await page.waitForFunction(() => !document.querySelector(".workspace").inert &&
    document.querySelector("#prop-document-name").value === "Other first");
  await page.keyboard.press("Control+o");
  await page.locator("#files-list .file-row").first().waitFor();
  await page.keyboard.insertText(JSON.stringify(secondPath));
  await checkProject(other);
  hold.release();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.locator("#picker-project-path").inputValue(), other);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  assert.equal(await page.locator("#design-file-search").inputValue(), JSON.stringify(secondPath));
  await page.keyboard.press("Enter");
  // The title renders before lastPath and recents finish saving. Until the
  // picker closes it still owns the keyboard, including the drawer's Enter.
  await page.locator("#files-dialog").waitFor({ state: "hidden" });
  assert.equal(await page.locator("#prop-document-name").inputValue(), "Other second");
  await page.locator("#toggle-inspector").press("Enter");
  await page.keyboard.press("End");
  await page.keyboard.press("Tab");
  await checkProject(other, true);
  assert.equal(f.calls.some(call => call.method === "workspace.readText" && call.path === secondPath &&
    call.scope !== other), false);
  noWrites(f);
  assert.deepEqual(f.errors, []);
});

test("320px project paths match CLI control escapes while opening designs in the literal directory", { timeout: 10000 }, async t => {
  const f = await setup(t);
  const { page } = f;
  await page.setViewportSize({ width: 320, height: 568 });
  const controls = '/项目/目录\u202eLIVE\u2066"设计"\u2069\u009b\u2028\r\n\t\\n\u001b';
  const quoted = '"/项目/目录\\u202eLIVE\\u2066\\"设计\\"\\u2069\\u009b\\u2028\\r\\n\\t\\\\n\\u001b"';
  const literal = "/项目/目录  \\u202eLIVE\\n\\t  ";
  for (const root of [controls, literal]) {
    const json = root === controls, expected = json ? quoted : literal;
    f.files.set(root + ":" + defaultPath, source("Default"));
    f.files.set(root + ":" + secondPath, source("Target"));
    await page.evaluate(cwd => window.switchAutosaveProject(cwd), root);
    await page.waitForFunction(() => !document.querySelector(".workspace").inert &&
      document.querySelector("#prop-document-name").value === "Default");
    const check = async id => {
      const field = page.locator("#" + id + "-project-path");
      const copy = await field.evaluate(el => {
        el.select();
        return el.value.slice(el.selectionStart, el.selectionEnd);
      });
      assert.equal(copy, expected);
      assert.equal(json ? JSON.parse(copy) : copy, root);
      assert.equal(await field.evaluate(el => el.clientWidth > 0 && el.clientWidth === el.scrollWidth), true);
      assert.equal(await field.evaluate(el => el.previousElementSibling.innerText.includes("JSON")), json);
    };
    await page.keyboard.press("Control+o");
    await page.locator("#files-list .file-row").first().waitFor();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    await check("picker");
    const label = json ? quoted.replace("/项目/", "") : literal.slice("/项目/".length);
    assert.ok((await page.locator("#workspace-summary").innerText()).startsWith(label));
    assert.ok((await page.locator("#repo-link-state").getAttribute("title")).endsWith(expected));
    await page.keyboard.press("Escape");
    await page.locator("#files-dialog").waitFor({ state: "hidden" });
    await page.locator("#toggle-inspector").press("Enter");
    await page.keyboard.press("End");
    await page.locator("#repo-files-tab .file-project button").press("Space");
    await check("repo");
    await page.locator("#repo-files-list .file-row").first().waitFor();
    await page.locator("#repo-file-search").fill(secondPath);
    await page.locator("#repo-file-search").press("Enter");
    await page.waitForFunction(() => !document.querySelector(".workspace").classList.contains("inspector-open"));
    assert.equal(f.calls.filter(c => c.method === "workspace.readText" && c.path === secondPath).at(-1).scope, root);
    assert.equal(await page.locator("#prop-document-name").inputValue(), "Target");
  }
  noWrites(f);
  assert.deepEqual(f.errors, []);
});

test("a package without a console keeps both file pickers and project verification usable", { timeout: 10000 }, async t => {
  const f = await setup(t);
  const { page } = f;
  await page.setViewportSize({ width: 320, height: 568 });
  const root = "/项目/设计\n工作区";
  f.files.set(root + ":" + defaultPath, source("Default"));
  f.files.set(root + ":" + secondPath, source("Target"));
  const setConsole = hasConsole => page.evaluate(value =>
    window.updateAutosaveContext({ capabilities: { packageAssets: { hasConsole: value } } }), hasConsole);
  await setConsole(false);
  await page.evaluate(cwd => window.switchAutosaveProject(cwd), root);
  await page.waitForFunction(() => !document.querySelector(".workspace").inert &&
    document.querySelector("#prop-document-name").value === "Default");
  await page.keyboard.press("Control+o");
  const picker = page.locator("#files-dialog");
  await picker.locator(".file-row").first().waitFor();
  assert.equal(await picker.locator(".file-cli").isHidden(), true);
  assert.equal(await picker.locator("footer p").isVisible(), true);
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  const field = picker.getByLabel("当前项目路径");
  await field.selectText();
  for (const value of [false, true, false, undefined, false]) {
    await setConsole(value);
    assert.equal(await picker.locator(".file-cli").isVisible(), value !== false);
    assert.equal((await field.getAttribute("aria-description") ?? "").includes(":status"), value !== false);
    assert.equal(await field.evaluate(el => el === document.activeElement && el.value.slice(el.selectionStart, el.selectionEnd)),
      JSON.stringify(root));
  }
  await page.keyboard.press("Escape");
  await page.locator("#toggle-inspector").press("Enter");
  await page.keyboard.press("End");
  const drawer = page.locator("#repo-files-tab");
  await drawer.locator(".file-row").first().waitFor();
  assert.equal(await drawer.locator(".file-cli").isHidden(), true);
  const search = drawer.getByRole("searchbox");
  await search.fill(secondPath);
  await setConsole(true);
  const command = drawer.locator(".file-cli input");
  await command.click();
  await page.keyboard.down("Delete");
  await setConsole(false);
  await page.keyboard.down("Delete");
  await page.keyboard.up("Delete");
  assert.equal(await command.isHidden(), true);
  assert.equal(await command.evaluate(el => el.selectionStart === el.selectionEnd), true);
  assert.equal(await search.evaluate(el => el === document.activeElement && el.value), secondPath);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector("#prop-document-name").value === "Target");
  noWrites(f);
  assert.deepEqual(f.errors, []);
});

test("project paths are cleared on hide and close without repeating keys into a restored picker", { timeout: 10000 }, async t => {
  const f = await setup(t);
  const { page } = f;
  await page.setViewportSize({ width: 320, height: 568 });
  await page.keyboard.press("Control+o");
  await page.locator("#files-list .file-row").first().waitFor();
  await page.keyboard.insertText(secondPath);
  const picker = page.locator("#picker-project-path");
  const button = page.locator("#files-dialog .file-project button");
  const search = page.locator("#design-file-search");
  for (const key of ["Enter", "Space"]) {
    await button.focus();
    await page.keyboard.down(key);
    await page.keyboard.down(key);
    if (key === "Enter") assert.equal(await picker.inputValue(), "/project/A");
    await page.evaluate(() => window.updateAutosaveContext({ trusted: false }));
    assert.equal(await button.isHidden(), true);
    assert.equal(await picker.inputValue(), "");
    await page.evaluate(() => window.updateAutosaveContext({ trusted: true }));
    await page.keyboard.down(key);
    await page.keyboard.up(key);
    assert.equal(await search.evaluate(el => el === document.activeElement), true);
    assert.equal(await search.inputValue(), secondPath);
    assert.equal(await picker.isHidden(), true);
  }
  await button.click();
  await picker.focus();
  await page.evaluate(() => { window.showPanel(false); window.showPanel(true); });
  assert.equal(await picker.inputValue(), "");
  assert.equal(await button.evaluate(el => el === document.activeElement && el.ariaExpanded === "false"), true);
  await page.keyboard.press("Enter");
  assert.equal(await picker.inputValue(), "/project/A");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector("#files-dialog").open &&
    document.querySelector("#picker-project-path").value === "");
  await page.locator("#toggle-inspector").press("Enter");
  await page.keyboard.press("End");
  const drawer = page.locator("#repo-project-path");
  await page.locator("#repo-files-tab .file-project button").press("Space");
  assert.equal(await drawer.inputValue(), "/project/A");
  await page.keyboard.press("Escape");
  assert.equal(await drawer.inputValue(), "");
  assert.equal(f.calls.some(c => c.method === "workspace.readText" && c.path === secondPath), false);
  noWrites(f);
  assert.deepEqual(f.errors, []);
});

test("drawer path disclosure cannot carry a pointer press across project or visibility changes", { timeout: 10000 }, async t => {
  const f = await setup(t);
  const { page } = f;
  await page.locator("#repo-files-tab-button").press("Enter");
  await page.locator("#repo-files-list .file-row").first().waitFor();
  const button = page.locator("#repo-files-tab .file-project button");
  const field = page.locator("#repo-project-path");
  const scope = projectId => ({ version: 1, environmentId: "test", projectId, rootId: "shared" });
  const change = patch => page.evaluate(next => window.updateAutosaveContext(next), patch);
  await change({ projectScope: scope("A") });
  await page.waitForFunction(() => !document.querySelector(".workspace").inert);
  for (const mode of ["visibility", "trust", "identity"]) {
    await button.hover();
    await page.mouse.down();
    if (mode === "visibility") await page.evaluate(() => { window.showPanel(false); window.showPanel(true); });
    if (mode === "trust") { await change({ trusted: false }); await change({ trusted: true }); }
    if (mode === "identity") {
      await change({ projectScope: scope("B") });
      await page.waitForFunction(() => !document.querySelector(".workspace").inert);
    }
    await page.mouse.up();
    assert.equal(await button.getAttribute("aria-expanded"), "false", mode);
    assert.equal(await field.inputValue(), "", mode);
  }
  await button.click();
  assert.equal(await field.inputValue(), "/project/A");
  await page.locator("#repo-files-tab-button").press("Home");
  assert.equal(await field.inputValue(), "");
  await page.locator("#repo-files-tab-button").press("End");
  await page.locator("#repo-files-list .file-row").first().waitFor();
  const hold = f.pauseCall("workspace.info", () => true);
  await change({ cwd: null, projectScope: scope("C") });
  await hold.entered;
  await page.evaluate(() => window.switchAutosaveProject("/project/D"));
  await change({ cwd: null, projectScope: scope("D") });
  await page.waitForFunction(() => !document.querySelector(".workspace").inert);
  hold.release();
  await button.click();
  assert.equal(await field.inputValue(), "/project/D");
  noWrites(f);
  assert.deepEqual(f.errors, []);
});

for (const drawer of [false, true]) {
  test(`a focused ${drawer ? "file filter" : "CLI example"} allows sync on resume and Enter rechecks the active design`, { timeout: 10000 }, async t => {
    const f = await fixture(t, { clock: true });
    const { page } = f;
    await page.clock.pauseAt(new Date("2026-01-01T00:00:05Z"));
    if (drawer) await page.locator("#repo-files-tab-button").press("Enter");
    else await page.keyboard.press("Control+o");
    const container = page.locator(drawer ? "#repo-files-tab" : "#files-dialog");
    await container.locator(".file-row").first().waitFor();
    const search = container.getByRole("searchbox");
    await search.fill(JSON.stringify(initialPath));
    const field = drawer ? search : container.locator(".file-cli input");
    await field.focus();
    const reads = () => f.calls.filter(call => call.method === "workspace.readText" && call.path === initialPath).length;
    const before = reads();
    const updated = JSON.parse(source("CLI version"));
    updated.pages.push({ id: "page-2", name: "CLI page", children: [] });
    updated.activePageId = "page-2";
    await page.evaluate(() => window.showPanel(false));
    f.files.set("/project/A:" + initialPath, JSON.stringify(updated));
    await page.clock.fastForward(9000);
    assert.equal(reads(), before);
    await page.evaluate(() => window.showPanel(true));
    await page.clock.runFor(10);
    await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
    assert.equal(await page.locator("#active-page").inputValue(), "page-2");
    assert.equal(await field.evaluate(el => el === document.activeElement), true);
    assert.equal(await search.inputValue(), JSON.stringify(initialPath));
    assert.equal(reads(), before + 1);
    assert.match(await container.locator(drawer ? "#repo-files-summary" : "#file-switch-status").textContent(), /回车检查更新/u);
    f.files.set("/project/A:" + initialPath, source("CLI changed again"));
    await search.focus();
    await page.keyboard.down("Enter");
    await page.clock.runFor(10);
    if (drawer) await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await page.clock.runFor(10);
    await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
    assert.equal(reads(), before + 2);
    assert.equal(await page.locator("#prop-document-name").inputValue(), "CLI changed again");
    noWrites(f);
    assert.deepEqual(f.errors, []);
  });
}

test("rechecking a conflicting active file keeps the draft available for Save As", { timeout: 10000 }, async t => {
  const f = await fixture(t, { clock: true });
  const { page } = f;
  await page.clock.pauseAt(new Date("2026-01-01T00:00:05Z"));
  await f.rename("Local draft");
  await page.evaluate(() => window.showPanel(false));
  const external = source("External revision");
  f.files.set("/project/A:" + initialPath, external);
  await page.evaluate(() => window.showPanel(true));
  await page.clock.runFor(10);
  await page.keyboard.press("Control+o");
  await page.locator('#files-list [aria-current="page"]').press("Enter");
  await page.clock.runFor(1200);
  assert.match(await page.locator("#save-state").textContent(), /外部变更.*本地有修改/u);
  assert.equal(await page.locator("#prop-document-name").inputValue(), "Local draft");
  noWrites(f);
  await openSaveAs(page, "designs/local.codesign.json");
  await page.locator("#save-as-confirm").click();
  await page.locator("#save-as-dialog").waitFor({ state: "hidden" });
  assert.equal(JSON.parse(f.files.get("/project/A:designs/local.codesign.json")).name, "Local draft");
  assert.equal(f.files.get("/project/A:" + initialPath), external);
  assert.deepEqual(f.errors, []);
});

test("a new picker can open another file without waiting for a cancelled read", { timeout: 10000 }, async t => {
  const f = await setup(t);
  const { page } = f;
  const thirdPath = "designs/third.codesign.json";
  f.files.set(`/project/A:${thirdPath}`, source("Third"));
  const hold = f.pauseCall("workspace.readText", ({path}) => path === secondPath);
  await f.switchFile(secondPath);
  await hold.entered;
  await page.keyboard.press("Escape");
  await f.switchFile(thirdPath);
  await page.waitForFunction(() => !document.querySelector("#files-dialog").open, undefined, { timeout: 3000 });
  hold.release();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.locator("#document-path").inputValue(), thirdPath);
  assert.equal(await page.locator("#prop-document-name").inputValue(), "Third");
  assert.equal(await page.locator("#save-state").textContent(), "已保存");
  assert.deepEqual(f.errors, []);
});

for (const drawer of [false, true]) {
  test(`changing the ${drawer ? "drawer" : "picker"} filter supersedes a slow file open`, { timeout: 10000 }, async t => {
    const original = "designs/项目/首页.codesign.json";
    const archive = "designs/历史/" + original;
    const f = await fixture(t, { extraFiles: [[original, source("原稿")], [archive, source("归档")]] });
    const { page } = f;
    await page.setViewportSize({ width: 320, height: 568 });
    if (drawer) {
      await page.locator("#toggle-inspector").click();
      await page.locator("#repo-files-tab-button").click();
    } else await page.keyboard.press("Control+o");
    const list = page.locator(drawer ? "#repo-files-list" : "#files-list");
    const search = page.locator(drawer ? "#repo-file-search" : "#design-file-search");
    await list.locator(".file-row").first().waitFor();
    const first = f.pauseCall("workspace.readText", ({path}) => path === archive);
    await search.fill(archive);
    await search.press("Enter");
    await first.entered;
    assert.equal(await list.getAttribute("aria-busy"), "true");
    await search.fill(original);
    assert.equal(await list.getAttribute("aria-busy"), null);
    const next = f.pauseCall("workspace.readText", ({path}) => path === original);
    await search.press("Enter");
    await next.entered;
    first.release();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.locator("#document-path").inputValue(), initialPath);
    assert.equal(await list.getAttribute("aria-busy"), "true");
    assert.equal(await list.locator(".file-row").isDisabled(), true);
    next.release();
    await page.waitForFunction(path => document.querySelector("#document-path").value === path, original);
    assert.equal(await page.locator("#prop-document-name").inputValue(), "原稿");
    assert.equal(await page.locator("#save-state").textContent(), "已保存");
    noWrites(f);
    assert.deepEqual(f.errors, []);
  });
}

test("a listed file moved before selection reports its path and leaves the current file untouched", async t => {
  const f = await setup(t);
  const { page } = f;
  await page.locator("#open-files").click();
  const row = page.locator("#files-list .file-row").filter({ hasText: secondPath });
  await row.waitFor();
  f.files.delete(`/project/A:${secondPath}`);
  await row.click();
  await page.waitForFunction(() => document.querySelector("#file-switch-status").dataset.kind === "error");
  const message = await page.locator("#file-switch-status").textContent();
  assert.ok(message.includes(secondPath) && message.includes("已保留"), message);
  assert.equal(await page.locator("#document-path").inputValue(), initialPath);
  assert.equal(await page.locator("#prop-document-name").inputValue(), "First");
  assert.equal(await page.locator("#files-dialog").evaluate(dialog => dialog.open), true);
  assert.deepEqual(f.errors, []);
});

test("a missing last path reports which file opened instead, without recreating the old file", async t => {
  const f = await setup(t);
  f.files.delete(`/project/A:${initialPath}`);
  await f.page.reload();
  await f.page.waitForFunction(() => !document.querySelector(".workspace").inert);
  assert.equal(await f.page.locator("#document-path").inputValue(), secondPath);
  const message = await f.page.locator("#toast").textContent();
  assert.ok(message.includes(initialPath) && message.includes(secondPath), message);
  assert.equal(f.files.has(`/project/A:${initialPath}`), false);
  assert.deepEqual(f.errors, []);
});

test("a denied listing is not an empty repository and cannot replace an open document", async t => {
  const f = await setup(t);
  const { page } = f;
  await page.waitForFunction(() => document.querySelector("#repo-files-list .file-row"));
  await page.evaluate(() => {
    const call = window.codeshellPanel.call;
    window.codeshellPanel.call = async (method, params) => {
      if (method === "workspace.list") throw Error("Permission denied");
      return call(method, params);
    };
  });
  await page.locator("#open-files").click();
  await page.locator("#files-list .files-empty").waitFor();
  assert.equal(await page.locator("#file-switch-status").getAttribute("data-kind"), "error");
  assert.match(await page.locator("#files-list").textContent(), /Permission denied/u);
  assert.equal(await page.locator("#document-path").inputValue(), initialPath);
  assert.deepEqual(f.errors, []);
});

test("creating a new design flushes the current edit without a discard prompt", async t => {
  const f = await setup(t);
  await f.rename("Saved before creating another design");
  await f.page.locator("#open-files").click();
  await f.page.locator("#new-document").click();
  await f.page.waitForFunction(() => document.querySelector("#document-path").value === "designs/untitled.codesign.json", undefined, { timeout: 3000 });
  assert.equal(JSON.parse(f.files.get(`/project/A:${initialPath}`)).name, "Saved before creating another design");
  assert.equal(await f.page.locator("#prop-document-name").inputValue(), "Untitled");
  assert.deepEqual(f.dialogs, []);
  assert.deepEqual(f.errors, []);
});

test("a failed save blocks new design creation and preserves the current draft", async t => {
  const f = await setup(t);
  f.denyWrites();
  await f.rename("Keep this draft if creation cannot save it");
  await f.page.locator("#open-files").click();
  await f.page.locator("#new-document").click();
  await f.page.waitForFunction(() => document.querySelector("#file-switch-status")?.dataset.kind === "error", undefined, { timeout: 3000 });
  assert.equal(await f.page.locator("#document-path").inputValue(), initialPath);
  assert.equal(await f.page.locator("#prop-document-name").inputValue(), "Keep this draft if creation cannot save it");
  assert.equal(JSON.parse(f.files.get(`/project/A:${initialPath}`)).name, "First");
  assert.equal(await f.page.locator("#files-dialog").evaluate(el => el.open), true);
  assert.deepEqual(f.dialogs, []);
  assert.deepEqual(f.errors, []);
});

test("the filename opens a focused searchable picker that disambiguates paths and switches by keyboard", async t => {
  const f = await setup(t);
  const archivedPath = "designs/archive/second.codesign.json";
  f.files.set(`/project/A:${archivedPath}`, source("Archived second"));
  await f.page.locator("#open-files").click();
  const search = f.page.getByRole("searchbox", { name: "搜索设计文件" });
  await search.waitFor({ state: "visible", timeout: 1500 });
  assert.equal(await search.evaluate(el => el === document.activeElement), true);
  await search.fill("SECOND");
  assert.equal(await f.page.locator("#files-list .file-row").count(), 2);
  await search.fill("archive/");
  assert.equal(await f.page.locator("#files-list .file-row").count(), 1);
  assert.match(await f.page.locator("#files-list").innerText(), /designs\/archive\/second.codesign.json/);
  await search.press("ArrowDown");
  await f.page.keyboard.press("Enter");
  await f.page.waitForFunction(path => document.querySelector("#document-path").value === path, archivedPath);
  assert.equal(await f.page.locator("#files-dialog").evaluate(el => el.open), false);
  assert.equal(await f.page.locator("#document-title").innerText(), "second");
  assert.equal(await f.page.locator("#prop-document-name").inputValue(), "Archived second");
  assert.deepEqual(f.errors, []);
});

test("a pasted CLI path cannot open or write a newer same-named archive at 320px", async t => {
  const original = "designs/产品交互 开发版/桌面客户端工作台侧栏展开与常用面板固定位置设计/结算页.codesign.json";
  const archive = "designs/历史归档/" + original;
  const copy = source("归档");
  const f = await fixture(t, { extraFiles: [[original, source("原稿")], [archive, copy]] });
  const { page } = f;
  await page.setViewportSize({ width: 320, height: 568 });
  const search = page.locator("#design-file-search");
  const rows = page.locator("#files-list .file-row");
  const choose = async path => {
    await page.locator("#open-files").click();
    await rows.first().waitFor();
    await search.fill(path);
    await search.press("Enter");
    await page.waitForFunction(() => !document.querySelector("#files-dialog").open);
    assert.equal(await page.locator("#document-path").inputValue(), path);
  };
  await choose(archive);
  await page.locator("#open-files").click();
  await rows.first().waitFor();
  await search.fill("结算页");
  assert.equal(await rows.count(), 2);
  await search.fill(original);
  f.files.set("/project/A:" + original, source("CLI 更新"));
  await search.press("Enter");
  await page.waitForFunction(() => !document.querySelector("#files-dialog").open);
  assert.equal(await page.locator("#prop-document-name").inputValue(), "CLI 更新");
  await page.locator("#toggle-inspector").click();
  await f.rename("编辑后");
  await page.locator("#close-inspector").click();
  // Switching back must flush the local edit only to the exact path.
  await choose(archive);
  assert.equal(JSON.parse(f.files.get("/project/A:" + original)).name, "编辑后");
  assert.equal(f.files.get("/project/A:" + archive), copy);
  assert.deepEqual(f.calls.filter(c => c.method === "workspace.writeText").map(c => c.path), [original]);
  await choose(original);
  assert.equal(await page.locator("#prop-document-name").inputValue(), "编辑后");
  assert.deepEqual(f.errors, []);
});

test("the picker accepts a copied CLI JSON path with embedded quotes and opens only its latest saved pages", async t => {
  const original = `designs/方案 "B" 与 O'Reilly/首页.codesign.json`;
  const archive = "designs/归档/" + original;
  const f = await fixture(t, { extraFiles: [[archive, source("归档")], [original, source("旧版")]] });
  const { page } = f;
  await page.setViewportSize({ width: 320, height: 568 });
  await page.keyboard.press("Control+o");
  const search = page.locator("#design-file-search"), rows = page.locator("#files-list .file-row");
  await rows.first().waitFor();
  await search.fill('"B"');
  assert.equal(await rows.count(), 2, "quoted fragments remain literal");
  const token = JSON.stringify(original);
  for (const value of [token.slice(1, -1), token]) {
    await search.fill(value);
    assert.deepEqual(await rows.evaluateAll(rows => rows.map(row => row.dataset.path)), [original]);
  }
  const latest = JSON.parse(source("已更新"));
  latest.pages.push({ id: "page-2", name: "移动版", children: [] });
  latest.activePageId = "page-2";
  f.files.set("/project/A:" + original, JSON.stringify(latest));
  await search.press("Enter");
  await page.waitForFunction(() => !document.querySelector("#files-dialog").open);
  assert.equal(await page.locator("#document-path").inputValue(), original);
  assert.equal(await page.locator("#prop-document-name").inputValue(), latest.name);
  assert.equal(await page.locator("#active-page").inputValue(), latest.activePageId);
  assert.equal(f.calls.some(c => c.method === "workspace.readText" && c.path === archive), false);
  noWrites(f);
  assert.deepEqual(f.errors, []);
});

for (const drawer of [false, true]) {
  test(`Enter rechecks a missing CLI path after returning to the ${drawer ? "drawer" : "picker"} at 320px`, { timeout: 9000 }, async t => {
    const target = 'designs/方案 "B"/首页.codesign.json', archive = "designs/归档/" + target;
    const f = await fixture(t, { extraFiles: [[archive, source("归档")]] });
    const { page } = f;
    await page.setViewportSize({ width: 320, height: 568 });
    if (drawer) {
      await page.locator("#toggle-inspector").press("Enter");
      await page.keyboard.press("End");
      await page.keyboard.press("Tab");
    } else await page.keyboard.press("Control+o");
    const search = page.locator(drawer ? "#repo-file-search" : "#design-file-search");
    const list = page.locator(drawer ? "#repo-files-list" : "#files-list");
    const rows = list.locator(".file-row");
    await rows.first().waitFor();
    const listings = () => f.calls.filter(call => call.method === "workspace.list").length;
    const before = listings();
    await page.keyboard.insertText("不存在的片段");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    assert.equal(await rows.count(), 3);
    await page.keyboard.insertText(JSON.stringify(target));
    assert.equal(await rows.count(), 0);
    await page.evaluate(() => window.showPanel(false));
    f.files.set("/project/A:" + target, source("CLI 新建"));
    await page.evaluate(() => window.showPanel(true));
    assert.equal(await search.inputValue(), JSON.stringify(target));
    assert.equal(listings(), before);
    await page.keyboard.press("Enter");
    await page.waitForFunction(path => document.querySelector("#document-path").value === path,
      target, { timeout: 2200 });
    assert.equal(listings(), before + 1);
    assert.equal(await page.locator("#prop-document-name").inputValue(), "CLI 新建");
    assert.equal(f.calls.some(call => call.method === "workspace.readText" && call.path === archive), false);
    noWrites(f);
    assert.deepEqual(f.errors, []);
  });
}

test("clearing an exact path cancels the pending open even if the same path is pasted again", { timeout: 8000 }, async t => {
  const f = await fixture(t);
  const { page } = f;
  const target = "designs/新增/首页.codesign.json";
  await page.setViewportSize({ width: 320, height: 568 });
  await page.keyboard.press("Control+o");
  const rows = page.locator("#files-list .file-row");
  await rows.first().waitFor();
  await page.keyboard.insertText(JSON.stringify(target));
  assert.match(await page.locator("#files-list").innerText(), /回车刷新/u);
  const listing = f.pauseCall("workspace.list", ({ path }) => path === "designs");
  await page.keyboard.press("Enter");
  await listing.entered;
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#design-file-search").inputValue(), "");
  await page.keyboard.insertText(JSON.stringify(target));
  f.files.set("/project/A:" + target, source("新增"));
  listing.release();
  await rows.waitFor();
  assert.equal(await rows.getAttribute("data-path"), target);
  assert.equal(await page.locator("#document-path").inputValue(), initialPath);
  assert.equal(f.calls.some(call => call.method === "workspace.readText" && call.path === target), false);
  noWrites(f);
  assert.deepEqual(f.errors, []);
});

test("the file drawer keeps the current document if a pasted path was removed but an archive remains", async t => {
  const original = "designs/产品界面/首页.codesign.json";
  const archive = "designs/archive/" + original;
  const f = await fixture(t, { extraFiles: [[archive, source("归档")]] });
  const { page } = f;
  await page.setViewportSize({ width: 320, height: 568 });
  await page.locator("#toggle-inspector").click();
  await page.locator("#repo-files-tab-button").click();
  await page.locator("#repo-files-list .file-row").first().waitFor();
  const search = page.locator("#repo-file-search");
  for (const value of [original, JSON.stringify(original)]) {
    await search.fill(value);
    assert.equal(await page.locator("#repo-files-list .file-row").count(), 0);
    await search.press("Enter");
    await page.locator("#repo-files-list .files-empty").waitFor();
    assert.equal(await page.locator("#document-path").inputValue(), initialPath);
    assert.match(await page.locator("#repo-files-list").innerText(), /完整路径/u);
  }
  await search.fill("首页");
  assert.equal(await page.locator("#repo-files-list .file-copy span").textContent(), archive);
  noWrites(f);
  assert.deepEqual(f.errors, []);
});

test("a failed open keeps the picker and current design, then permits the same row to retry", async t => {
  const f = await setup(t);
  f.files.set(`/project/A:${secondPath}`, "invalid design JSON");
  await f.page.locator("#open-files").click();
  await f.page.locator("#files-list .file-row").filter({ hasText: secondPath }).click();
  await f.page.waitForFunction(() => document.querySelector("#file-switch-status")?.dataset.kind === "error", undefined, { timeout: 2000 });
  assert.equal(await f.page.locator("#files-dialog").evaluate(el => el.open), true);
  assert.equal(await f.page.locator("#document-path").inputValue(), initialPath);
  assert.equal(await f.page.locator("#prop-document-name").inputValue(), "First");
  f.files.set(`/project/A:${secondPath}`, source("Second corrected"));
  await f.page.locator("#files-list .file-row").filter({ hasText: secondPath }).click();
  await f.page.waitForFunction(path => document.querySelector("#document-path").value === path, secondPath);
  assert.equal(await f.page.locator("#files-dialog").evaluate(el => el.open), false);
  assert.equal(await f.page.locator("#prop-document-name").inputValue(), "Second corrected");
  assert.deepEqual(f.errors, []);
});

test("a rejected font while switching files restores the saved design and allows the same file row to retry", async t => {
  const f = await setup(t);
  const resource = await createDesignResourcePersistencePlan({
    id: "rejected-font", kind: "font", mime: "font/woff2", family: "Rejected font",
    weight: 400, style: "normal",
    base64: Buffer.from("stable invalid font decoder input").toString("base64"),
    sha256Bytes: async value => createHash("sha256").update(value).digest("hex"),
  });
  const target = JSON.parse(source("Second with rejected font"));
  target.resources = [resource.descriptor];
  target.pages[0].children = [{
    id: "font-text", type: "text", name: "Font text", x: 0, y: 0, width: 200, height: 40,
    fill: "#000000", stroke: "transparent", strokeWidth: 0, opacity: 1,
    rotation: 0, cornerRadius: 0, visible: true, locked: false,
    text: "Hello", fontSize: 20, fontWeight: 400, lineHeight: 1.2, textAlign: "left",
    fontFamily: "Rejected font", fontRef: resource.descriptor.id,
  }];
  f.files.set(`/project/A:${secondPath}`, JSON.stringify(target));
  for (const part of resource.parts) f.files.set(`/project/A:${part.path}`, part.content);
  await f.rename("Saved before font rejection");
  await f.switchFile(secondPath);
  await f.page.waitForFunction(() => document.querySelector("#file-switch-status")?.dataset.kind === "error");
  assert.equal(await f.page.locator("#document-path").inputValue(), initialPath);
  assert.equal(await f.page.locator("#prop-document-name").inputValue(), "Saved before font rejection");
  assert.equal(JSON.parse(f.files.get(`/project/A:${initialPath}`)).name, "Saved before font rejection");
  assert.equal(await f.page.locator("#files-dialog").evaluate(dialog => dialog.open), true);
  f.files.set(`/project/A:${secondPath}`, source("Second corrected after font rejection"));
  await f.page.locator("#files-list .file-row").filter({ hasText: secondPath }).click();
  await f.page.waitForFunction(path => document.querySelector("#document-path").value === path, secondPath);
  await f.page.waitForFunction(() => !document.querySelector("#files-dialog").open);
  assert.equal(await f.page.locator("#prop-document-name").inputValue(), "Second corrected after font rejection");
  assert.deepEqual(f.errors, []);
});

test("recents persist per workspace and do not rearrange a replacement project's other files", async t => {
  const f = await setup(t);
  await f.switchFile(secondPath);
  await f.page.waitForFunction(path => document.querySelector("#document-path").value === path, secondPath);
  await f.page.waitForFunction(() => !document.querySelector("#files-dialog").open);
  await f.switchFile(initialPath);
  await f.page.waitForFunction(path => document.querySelector("#document-path").value === path, initialPath);
  await f.page.waitForFunction(() => !document.querySelector("#files-dialog").open);
  const aRecents = [...f.records.values()].find(record => record?.workspaceRoot === "/project/A" && Array.isArray(record.paths));
  assert.deepEqual(aRecents.paths.slice(0, 2), [initialPath, secondPath]);
  f.files.set(`/project/B:${initialPath}`, source("B first"));
  f.files.set(`/project/B:${secondPath}`, source("B second"));
  f.files.set("/project/B:designs/b-other.codesign.json", source("B other"));
  await f.page.evaluate(() => window.switchAutosaveProject("/project/B"));
  await f.page.waitForFunction(() => !document.querySelector(".workspace").inert && document.querySelector("#prop-document-name").value === "B other");
  await f.page.locator("#open-files").click();
  await f.page.locator("#files-list .file-row").first().waitFor();
  assert.deepEqual(await f.page.locator("#files-list .file-copy span").allTextContents(), ["designs/b-other.codesign.json", initialPath, secondPath]);
  assert.deepEqual(aRecents.paths.slice(0, 2), [initialPath, secondPath]);
  assert.deepEqual(f.errors, []);
});

test("an indexed read finishing after the picker closes cannot replace newer local edits", async t => {
  const f = await setup(t);
  const plan = await createDesignIndexPersistencePlan({
    document: normalizeDesignDocument(JSON.parse(source("Indexed second"))),
    sha256: async value => createHash("sha256").update(value).digest("hex"),
  });
  f.files.set(`/project/A:${secondPath}`, plan.primarySource);
  for (const part of plan.parts) f.files.set(`/project/A:${part.path}`, part.content);
  await f.page.evaluate(partPath => {
    const call = window.codeshellPanel.call.bind(window.codeshellPanel);
    window.codeshellPanel.call = async (method, params) => {
      if (method === "workspace.readText" && params.path === partPath && !window.openPartPaused) {
        window.openPartPaused = true;
        await new Promise(resolve => { window.releaseOpenPart = resolve; });
        const result = await call(method, params);
        window.openPartReturned = true;
        return result;
      }
      return call(method, params);
    };
  }, plan.parts[0].path);
  await f.switchFile(secondPath);
  await f.page.waitForFunction(() => window.openPartPaused);
  await f.page.keyboard.press("Escape");
  await f.rename("Newer edit while the target page loads");
  assert.equal(await f.page.locator("#files-dialog").evaluate(dialog => dialog.open), false);
  await f.page.evaluate(() => window.releaseOpenPart());
  await f.page.waitForFunction(() => window.openPartReturned && document.querySelector("#save-state").textContent === "已保存",
    undefined, { timeout: 3000 });
  assert.notEqual(await f.page.locator("#file-switch-status").getAttribute("data-kind"), "error");
  assert.equal(await f.page.locator("#document-path").inputValue(), initialPath);
  assert.equal(await f.page.locator("#prop-document-name").inputValue(), "Newer edit while the target page loads");
  assert.equal(JSON.parse(f.files.get(`/project/A:${initialPath}`)).name, "Newer edit while the target page loads");
  assert.equal(f.files.get(`/project/A:${secondPath}`), plan.primarySource);
  assert.deepEqual(f.errors, []);
});

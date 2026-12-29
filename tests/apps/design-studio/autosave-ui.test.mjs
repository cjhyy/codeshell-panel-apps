import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { fixture, initialPath, secondPath, source } from "./autosave-ui.fixture.mjs";
import { canvasNode, canvasPoint, waitForCanvas } from "./canvas-ui-fixture.mjs";
import { normalizeDesignDocument, serializeDesignDocument } from "../../../apps/design-studio/app/document.mjs";
import { createDesignResourcePersistencePlan } from "../../../apps/design-studio/app/resource-store.mjs";
import { createDesignIndexPersistencePlan } from "../../../apps/design-studio/app/document-index.mjs";

const savedName = (f, path = initialPath, scope = "/project/A") => JSON.parse(f.files.get(`${scope}:${path}`)).name;

const panelReads = f => f.calls.filter(call => call.method === "workspace.readText" && call.path === initialPath).length;
const repaint = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

async function residentLayers(t, { secondPage = false, ...options } = {}) {
  const design = JSON.parse(source("First"));
  const shape = { type: "rectangle", x: 120, y: 200, width: 130, height: 90, fill: "#333333", stroke: "transparent",
    strokeWidth: 0, opacity: 1, rotation: 0, cornerRadius: 0, visible: true, locked: false };
  design.pages[0].children.push({ ...shape, id: "back", name: "Back" },
    { ...shape, id: "title", name: "Title", type: "text", x: 420, text: "Original", fontSize: 18,
      fontWeight: 400, lineHeight: 1.2, textAlign: "left" });
  if (secondPage) design.pages.push({ id: "page-2", name: "Second", children: [
    { ...shape, id: "other", name: "Title 2" }, { ...shape, id: "heading", name: "中文标题" },
  ] });
  return fixture(t, { ...options, initialSource: JSON.stringify(design) });
}

test("IME choices stay in layer search and canvas text until an explicit command", async t => {
  const f = await residentLayers(t);
  const { page } = f;
  await page.setViewportSize({ width: 320, height: 568 });
  await page.locator("#toggle-layers").click();
  const search = page.locator("#layer-filter");
  await search.fill("title");
  await search.dispatchEvent("keydown", { key: "Escape", isComposing: true });
  assert.equal(await search.isVisible(), true);
  await search.dispatchEvent("keydown", { key: "ArrowDown", keyCode: 229 });
  assert.equal(await search.evaluate(el => el === document.activeElement), true);
  await search.press("Enter");
  assert.equal(await page.locator('.layer-row[data-id="title"]').getAttribute("aria-selected"), "true");
  await page.locator("#stage").press("Enter");
  const editor = page.locator("#inline-text-editor");
  await editor.fill("中文正文");
  await editor.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, keyCode: 229 });
  await editor.dispatchEvent("keydown", { key: "Escape", keyCode: 229 });
  await editor.dispatchEvent("keydown", { key: "o", ctrlKey: true, isComposing: true });
  assert.equal(await page.locator("#files-dialog").isVisible(), false);
  assert.equal(await editor.isVisible(), true);
  assert.equal((await canvasNode(page, "title")).text, "Original");
  assert.equal(f.calls.some(call => call.method === "workspace.writeText"), false);
  await editor.press("Control+Enter");
  assert.equal((await canvasNode(page, "title")).text, "中文正文");
  assert.deepEqual(f.errors, []);
});

test("IME Enter in page rename keeps the field focused until a separate Enter commits", async t => {
  const f = await residentLayers(t);
  const { page } = f;
  await page.locator("#manage-pages").click();
  const name = page.locator("#pages-list input");
  await name.selectText();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "shou", selectionStart: 4, selectionEnd: 4 });
  await page.keyboard.press("Enter");
  assert.equal(await name.evaluate(el => document.activeElement === el), true);
  assert.equal(await page.locator("#save-state").textContent(), "已保存");
  await cdp.send("Input.insertText", { text: "首页" });
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector("#pages-list input").getAttribute("aria-label").startsWith("首页"));
  assert.equal(await name.inputValue(), "首页");
  assert.deepEqual(f.errors, []);
});

test("IME cancellation restores selected characters and an unchanged candidate can commit after hiding", async t => {
  const f = await fixture(t, { clock: true, initialSource: source("纯中文版") });
  const { page } = f;
  const name = page.locator("#prop-document-name");
  const range = () => name.evaluate(el => [el.selectionStart, el.selectionEnd, el.selectionDirection]);
  const cdp = await page.context().newCDPSession(page);
  await name.focus();
  await name.evaluate(el => el.setSelectionRange(1, 3, "backward"));
  await cdp.send("Input.imeSetComposition", { text: "zhong", selectionStart: 5, selectionEnd: 5 });
  await page.keyboard.press("Escape");
  await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
  await page.clock.runFor(1200);
  assert.equal(await name.inputValue(), "纯中文版");
  assert.deepEqual(await range(), [1, 3, "backward"]);
  for (const startedHidden of [false, true]) {
    if (startedHidden) await page.evaluate(() => window.showPanel(false));
    await cdp.send("Input.imeSetComposition", { text: "zhong", selectionStart: 5, selectionEnd: 5 });
    if (!startedHidden) await page.evaluate(() => window.showPanel(false));
    await cdp.send("Input.insertText", { text: "中文" });
    await page.evaluate(() => window.showPanel(true));
    await page.clock.runFor(1200);
    assert.equal(await name.inputValue(), "纯中文版");
    assert.deepEqual(await range(), [1, 3, "backward"]);
  }
  await page.keyboard.press("Shift+ArrowRight");
  assert.deepEqual(await range(), [2, 3, "backward"]);
  assert.equal(f.calls.some(c => c.method === "workspace.writeText" || c.value?.record), false);
  await name.selectText();
  await cdp.send("Input.imeSetComposition", { text: "中文", selectionStart: 2, selectionEnd: 2 });
  await page.evaluate(() => { window.showPanel(false); window.showPanel(true); });
  await cdp.send("Input.insertText", { text: "中文" });
  await page.clock.runFor(1200);
  await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
  assert.equal(savedName(f), "中文");
  assert.deepEqual(f.errors, []);
});

test("layer search keeps the last confirmed filter across pages while an IME candidate changes", async t => {
  const { page, errors } = await residentLayers(t, { secondPage: true });
  const search = page.locator("#layer-filter");
  const matches = () => page.locator(".layer-row").evaluateAll(rows => rows.map(row => row.dataset.id));
  const cdp = await page.context().newCDPSession(page);
  await search.fill("Title");
  await search.selectText();
  await cdp.send("Input.imeSetComposition", { text: "zhong", selectionStart: 5, selectionEnd: 5 });
  assert.deepEqual(await matches(), ["title"]);
  await page.locator("#active-page").selectOption("page-2");
  await page.waitForFunction(() => document.querySelector(".sidebar-page[data-active=true]").title === "Second");
  assert.deepEqual(await matches(), ["other"]);
  await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
  assert.equal(await search.inputValue(), "Title");
  await cdp.send("Input.imeSetComposition", { text: "中文", selectionStart: 2, selectionEnd: 2 });
  assert.deepEqual(await matches(), ["other"]);
  await cdp.send("Input.insertText", { text: "中文" });
  assert.deepEqual(await matches(), ["heading"]);
  assert.deepEqual(errors, []);
});

test("a page change interrupting IME cannot swallow subsequent document edits or shortcuts", async t => {
  const f = await residentLayers(t, { secondPage: true, clock: true });
  const { page } = f;
  const name = page.locator("#prop-document-name");
  const cdp = await page.context().newCDPSession(page);
  await name.selectText();
  await cdp.send("Input.imeSetComposition", { text: "zhong", selectionStart: 5, selectionEnd: 5 });
  await page.locator("#active-page").selectOption("page-2");
  await page.waitForFunction(() => document.querySelector(".sidebar-page[data-active=true]").title === "Second");
  await page.locator("#active-page").selectOption("page-1");
  await page.waitForFunction(() => document.querySelector(".sidebar-page[data-active=true]").title === "One");
  assert.equal(await name.evaluate(el => document.activeElement === el), true);
  await page.keyboard.press("End");
  await page.keyboard.type("!");
  await page.clock.runFor(1200);
  await page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
  assert.equal(savedName(f), "First!");
  await page.keyboard.press("Control+o");
  assert.equal(await page.locator("#files-dialog").isVisible(), true);
  assert.deepEqual(f.errors, []);
});

for (const field of ["prop-document-name", "prop-name", "prop-text"]) {
  test(`IME preedit in ${field} stays out of autosave and recovery until committed`, async t => {
    const f = await residentLayers(t, { clock: true });
    const { page } = f;
    if (field !== "prop-document-name") await page.locator('.layer-row[data-id="title"]').click();
    const input = page.locator("#" + field);
    await input.selectText();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", { text: "zhong", selectionStart: 5, selectionEnd: 5 });
    await page.clock.runFor(1200);
    await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
    assert.equal(f.calls.some(c => c.method === "workspace.writeText" || c.value?.record), false);
    assert.equal(await input.inputValue(), "zhong");
    await cdp.send("Input.insertText", { text: "中文" });
    await page.keyboard.press("Tab");
    await page.clock.runFor(1200);
    await page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
    const writes = f.calls.filter(c => c.method === "workspace.writeText");
    assert.equal(writes.length, 1);
    const design = JSON.parse(writes[0].content);
    const node = design.pages[0].children.find(child => child.id === "title");
    assert.equal(field === "prop-document-name" ? design.name : field === "prop-name" ? node.name : node.text, "中文");
    assert.deepEqual(f.errors, []);
  });
}

test("IME candidates cannot rename or recolor a design token after cancellation", async t => {
  const design = JSON.parse(source("First"));
  design.tokens = { colors: [{ name: "Accent", value: "#131313" }] };
  const f = await fixture(t, { clock: true, initialSource: JSON.stringify(design) });
  const { page } = f;
  const cdp = await page.context().newCDPSession(page);
  const inputs = page.locator("#color-tokens input");
  for (const [index, candidate] of ["zhong", "#123456"].entries()) {
    const input = inputs.nth(index);
    await input.selectText();
    await cdp.send("Input.imeSetComposition", { text: candidate, selectionStart: candidate.length, selectionEnd: candidate.length });
    await page.clock.runFor(1200);
    await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
    assert.equal(await input.inputValue(), index ? "#131313" : "Accent");
  }
  await page.clock.runFor(1200);
  await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
  assert.equal(f.calls.some(c => c.method === "workspace.writeText" || c.value?.record), false);
  assert.deepEqual(f.errors, []);
});

test("resident panel blocks hidden shortcuts before focused layers or the window can edit and autosave", async t => {
  const f = await residentLayers(t, { clock: true });
  const { page } = f;
  const back = page.locator('.layer-row[data-id="back"]');
  await back.click();
  await page.evaluate(() => window.showPanel(false));
  assert.equal(await page.evaluate(() => document.hidden), false);
  assert.equal(await back.evaluate(row => document.activeElement === row), true);
  for (const key of ["v", "Alt+ArrowUp", "Control+d", "Delete", "r", "Control+o"]) {
    await page.keyboard.press(key);
    assert.equal(await back.getAttribute("data-hidden"), "false", key);
    assert.deepEqual(await page.locator(".layer-row").evaluateAll(rows => rows.map(row => row.dataset.id)), ["title", "back"], key);
  }
  assert.equal(await page.locator("#files-dialog").isVisible(), false);
  assert.equal(await page.locator("#stage").getAttribute("data-cursor"), "select");
  await page.clock.fastForward(2000);
  assert.equal(f.calls.filter(call => call.method === "workspace.writeText").length, 0);
  await page.evaluate(() => window.showPanel(true));
  await page.keyboard.press("v");
  await page.evaluate(() => window.showPanel(false));
  await page.keyboard.press("Control+z");
  assert.equal(await back.getAttribute("data-hidden"), "true");
  await page.evaluate(() => window.showPanel(true));
  await page.keyboard.press("Control+z");
  assert.equal(await back.getAttribute("data-hidden"), "false");
  assert.deepEqual(f.errors, []);
});

for (const picker of [true, false]) {
  test(`resident CLI example in the ${picker ? "picker" : "drawer"} selects only the read-only command`, { timeout: 10000 }, async t => {
    const f = await residentLayers(t);
    const { page } = f;
    await page.setViewportSize({ width: 320, height: 568 });
    await page.locator("#toggle-layers").click();
    const title = page.locator('.layer-row[data-id="title"]');
    await title.click();
    await page.keyboard.press("Escape");
    if (picker) await page.keyboard.press("Control+o");
    else {
      await page.locator("#toggle-inspector").press("Enter");
      await page.keyboard.press("End");
    }
    const container = page.locator(picker ? "#files-dialog" : "#repo-files-tab");
    await container.locator(".file-row").first().waitFor();
    const search = container.getByRole("searchbox");
    await search.fill("second");
    const command = container.getByRole("textbox", { name: /常驻面板 CLI 输入/u });
    const selected = () => command.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd));
    // From the filter, tab through the existing file actions without opening a path.
    for (let i = 0; i < (picker ? 3 : 5); i++) await page.keyboard.press("Tab");
    assert.equal(await command.evaluate(el => el === document.activeElement && el.readOnly), true);
    assert.equal(await selected(), "run list");
    assert.equal(await container.locator(".file-project textarea").inputValue(), "");
    for (const key of ["Delete", "Backspace", "Enter", "ArrowDown", "Control+s", "Control+o"]) {
      await page.keyboard.press(key);
      assert.equal(await command.evaluate(el => el === document.activeElement), true, key);
    }
    assert.equal(await title.getAttribute("aria-selected"), "true");
    assert.equal(await search.inputValue(), "second");
    assert.equal(await container.locator(".file-row").count(), 1);
    assert.equal(f.calls.some(c => c.method === "workspace.readText" && c.path === secondPath), false);
    await page.keyboard.down("Delete");
    await page.evaluate(() => window.updateAutosaveContext({ trusted: false }));
    await page.keyboard.down("Delete");
    await page.keyboard.up("Delete");
    assert.equal(await command.isHidden(), true);
    assert.equal(await title.getAttribute("aria-selected"), "true");
    assert.equal(await search.inputValue(), "second");
    await page.evaluate(() => window.updateAutosaveContext({ trusted: true }));
    await page.setViewportSize({ width: 320, height: 320 });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    await repaint(page);
    for (const locator of [search, container.locator(".file-row"), command]) {
      assert.equal(await locator.evaluate(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.top >= 0 && r.bottom <= innerHeight && el.scrollWidth <= el.clientWidth &&
          el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }), true);
    }
    await command.click();
    assert.equal(await selected(), "run list");
    await page.mouse.down();
    await page.evaluate(() => { window.showPanel(false); window.showPanel(true); });
    await page.mouse.up();
    assert.equal(await selected(), "");
    await command.click();
    assert.equal(await selected(), "run list");
    await page.evaluate(() => window.switchAutosaveProject("/project/B"));
    await page.waitForFunction(() => !document.querySelector(".workspace").inert);
    assert.equal(await container.locator(".file-cli input").evaluate(el => el.selectionStart === el.selectionEnd), true);
    assert.equal(f.calls.some(call => call.method === "workspace.writeText"), false);
    assert.deepEqual(f.errors, []);
  });
}

test("returning to More in a narrow panel keeps keyboard navigation off the selected layer", async t => {
  const f = await residentLayers(t, { clock: true });
  const { page } = f;
  const trigger = page.locator("#compact-actions summary");
  const focused = () => trigger.evaluate(el => document.activeElement === el);
  const writes = () => f.calls.filter(call => call.method === "workspace.writeText" && call.path === initialPath);
  for (const [width, key] of [[320, "Enter"], [390, "Space"]]) {
    await page.setViewportSize({ width, height: 568 });
    await page.locator("#toggle-layers").click();
    await page.locator('.layer-row[data-id="title"]').click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Shift+Tab");
    await page.evaluate(() => { window.showPanel(false); window.showPanel(true); });
    assert.equal(await focused(), true);
    await page.keyboard.press(key);
    assert.equal(await page.locator("#compact-actions").getAttribute("open"), "", key);
    assert.equal(await page.locator("#inline-text-editor").isVisible(), false);
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.locator("#shortcuts-dialog[open]").waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await focused(), true);
    for (const command of ["ArrowRight", "r", "Backspace", "Delete"]) await page.keyboard.press(command);
    await page.clock.runFor(1200);
    await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
    assert.equal(writes().length, 0);
    assert.equal(await page.locator("#stage").getAttribute("data-cursor"), "select");
    await page.keyboard.press("Control+o");
    assert.equal(await page.locator("#design-file-search").evaluate(el => document.activeElement === el), true);
    await page.keyboard.press("Escape");
    assert.equal(await focused(), true);
  }
  await page.locator("#stage").press("ArrowRight");
  await trigger.press("Control+s");
  await page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
  assert.equal(writes().length, 1);
  const { children } = JSON.parse(writes()[0].content).pages[0];
  assert.equal(children.find(node => node.id === "title").x, 421);
  assert.deepEqual(f.errors, []);
});

async function indexedTitles(t, pageCount = 2) {
  const design = JSON.parse(source("First"));
  const title = { type: "text", name: "标题", y: 80, width: 160, height: 40, fill: "#333333",
    stroke: "transparent", strokeWidth: 0, opacity: 1, rotation: 0, cornerRadius: 0, visible: true,
    locked: false, fontSize: 18, fontWeight: 400, lineHeight: 1.2, textAlign: "left" };
  design.pages[0].children.push({ ...title, id: "a", text: "甲", x: 20 }, { ...title, id: "b", text: "乙", x: 240 });
  design.pages.push({ id: "page-2", name: "Second", children: [] });
  for (let n = 3; n <= pageCount; n++)
    design.pages.push({ id: `page-${n}`, name: `Page ${n}`,
      children: [{ ...title, id: `item-${n}`, text: `第${n}页`, x: 20 }] });
  const plan = await createDesignIndexPersistencePlan({ document: normalizeDesignDocument(design),
    sha256: async value => createHash("sha256").update(value).digest("hex") });
  const f = await fixture(t, { clock: true, initialSource: plan.primarySource,
    extraFiles: plan.parts.map(part => [part.path, part.content]) });
  return { ...f, secondPagePart: plan.parts[1].path };
}

test("indexed layer properties autosave while focused and survive a hidden panel reload after IME confirmation", async t => {
  const f = await indexedTitles(t);
  const { page } = f;
  const field = page.locator("#prop-name");
  const writes = () => f.calls.filter(c => c.method === "workspace.writeText" && c.path === initialPath);
  await page.locator('.layer-row[data-id="b"]').click();
  await field.fill("标题");
  await field.selectText();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "biaoti", selectionStart: 6, selectionEnd: 6 });
  await page.clock.runFor(1200);
  assert.equal(writes().length, 0);
  await cdp.send("Input.insertText", { text: "新标题" });
  await page.evaluate(() => window.showPanel(false));
  await page.clock.runFor(1200);
  await page.evaluate(() => window.showPanel(true));
  await page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
  assert.equal(writes().length, 1);
  await page.reload();
  await page.waitForFunction(() => !document.querySelector(".workspace").inert);
  assert.equal((await canvasNode(page, "a")).name, "标题");
  assert.equal((await canvasNode(page, "b")).name, "新标题");
  assert.deepEqual(f.errors, []);
});

test("indexed keyboard history reloads evicted pages before undo and redo, and can retry a missing part", { timeout: 15000 }, async t => {
  const f = await indexedTitles(t, 10);
  const { page } = f;
  const waitForPage = n => page.waitForFunction(n => document.querySelector("#active-page").value === `page-${n}`, n);
  const saved = async () => {
    await page.clock.runFor(1200);
    await page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
  };
  const metadata = () => page.evaluate(() => window.tools.get_design_metadata());
  const row = page.locator('.layer-row[data-id="a"]'), x = page.locator("#prop-x");
  await row.click();
  await page.locator("#stage").focus();
  await page.keyboard.press("ArrowRight");
  await saved();
  for (let n = 2; n <= 10; n++) {
    await page.locator(".sidebar-page").nth(n - 1).click();
    await waitForPage(n);
  }
  await saved();
  assert.equal((await metadata()).pages[1].loaded, false);
  await page.locator("#stage").focus();
  for (let n = 9; n >= 3; n--) {
    await page.keyboard.press("Control+z");
    await waitForPage(n);
  }
  const key = `/project/A:${f.secondPagePart}`, content = f.files.get(key);
  f.files.delete(key);
  await page.keyboard.press("Control+z");
  await repaint(page);
  assert.deepEqual(f.errors, []);
  await page.waitForFunction(() => document.querySelector("#toast").textContent.includes("file not found") ||
    document.querySelector("#active-page").value === "page-2", undefined, { timeout: 2500 });
  await saved();
  assert.equal(JSON.parse(f.files.get(`/project/A:${initialPath}`)).activePageId, "page-3");
  f.files.set(key, content);
  const pending = f.pauseCall("workspace.readText", ({ path }) => path === f.secondPagePart);
  await page.keyboard.press("Control+z");
  await pending.entered;
  await page.keyboard.press("Control+Shift+z");
  assert.equal(await page.locator("#active-page").inputValue(), "page-3");
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  pending.release();
  await waitForPage(1);
  assert.equal((await metadata()).pages.filter(p => p.loaded).length, 8);
  await row.click();
  assert.equal(await x.inputValue(), "21");
  await page.locator("#stage").focus();
  await page.keyboard.press("Control+z");
  assert.equal(await x.inputValue(), "20");
  await page.keyboard.press("Control+Shift+z");
  assert.equal(await x.inputValue(), "21");
  await saved();
  for (let n = 2; n <= 10; n++) {
    await page.keyboard.press("Control+Shift+z");
    await waitForPage(n);
  }
  await saved();
  await page.reload();
  await page.waitForFunction(() => !document.querySelector(".workspace").inert);
  assert.equal(await page.locator("#active-page").inputValue(), "page-10");
  await page.locator(".sidebar-page").first().click();
  await row.click();
  assert.equal(await x.inputValue(), "21");
  assert.deepEqual(f.errors, []);
});

for (const action of ["switch", "deletion"]) {
  test(`a cancelled indexed ${action} cannot evict a still-editable page from a full cache`, { timeout: 12000 }, async t => {
    const f = await indexedTitles(t, 9);
    const { page } = f;
    const open = async n => {
      await page.locator(".sidebar-page").nth(n - 1).click();
      await page.waitForFunction(n => document.querySelector("#active-page").value === `page-${n}`, n);
    };
    for (let n = 3; n <= 9; n++) await open(n);
    await page.locator('.layer-row[data-id="item-9"]').click();
    const pending = f.pauseCall("workspace.readText", ({ path }) => path === f.secondPagePart);
    if (action === "switch") await page.locator(".sidebar-page").nth(1).click();
    else await page.keyboard.press("Delete");
    await pending.entered;
    await page.locator("#prop-name").fill("本地草稿");
    pending.release();
    await page.waitForFunction(label => document.querySelector("#toast").textContent.includes(label),
      action === "switch" ? "读取页面期间" : "已取消删除");
    await open(1);
    const row = page.locator('.layer-row[data-id="a"]');
    await row.click();
    await page.locator("#stage").focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.locator("#prop-x").inputValue(), "21");
    await page.clock.runFor(1200);
    await page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
    await page.reload();
    await page.waitForFunction(() => !document.querySelector(".workspace").inert);
    await row.click();
    assert.equal(await page.locator("#prop-x").inputValue(), "21");
    await open(9);
    await page.locator('.layer-row[data-id="item-9"]').click();
    assert.equal(await page.locator("#prop-name").inputValue(), "本地草稿");
    assert.deepEqual(f.errors, []);
  });
}

test("a delayed indexed page switch preserves a newer focused rename and its undo record", { timeout: 10000 }, async t => {
  const f = await indexedTitles(t);
  const { page } = f;
  const name = page.locator("#prop-name"), active = page.locator("#active-page");
  await page.locator('.layer-row[data-id="a"]').click();
  const pending = f.pauseCall("workspace.readText", ({ path }) => path === f.secondPagePart);
  await page.locator(".sidebar-page").nth(1).click();
  await pending.entered;
  await name.fill("新标题");
  pending.release();
  await page.waitForFunction(() => document.querySelector("#active-page").value === "page-2" ||
    document.querySelector("#toast").textContent.includes("读取页面期间"));
  assert.equal(await active.inputValue(), "page-1");
  assert.equal(await name.evaluate(field => document.activeElement === field), true);
  assert.equal(await name.inputValue(), "新标题");
  await page.locator("#stage").focus();
  await page.keyboard.press("Control+z");
  assert.equal(await name.inputValue(), "标题");
  await page.keyboard.press("Control+Shift+z");
  assert.equal(await name.inputValue(), "新标题");
  await page.locator(".sidebar-page").nth(1).click();
  await page.waitForFunction(() => document.querySelector("#active-page").value === "page-2");
  await page.clock.runFor(1200);
  await page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
  await page.reload();
  await page.waitForFunction(() => !document.querySelector(".workspace").inert);
  assert.equal(await active.inputValue(), "page-2");
  await page.locator(".sidebar-page").first().click();
  await page.locator('.layer-row[data-id="a"]').click();
  assert.equal(await name.inputValue(), "新标题");
  assert.deepEqual(f.errors, []);
});

for (const change of ["selection", "property edit"]) {
  test(`resident panel cancels a delayed indexed layer deletion after a new ${change}`, { timeout: 9000 }, async t => {
    const f = await indexedTitles(t);
    const { page } = f;
    const first = page.locator('.layer-row[data-id="a"]'), second = page.locator('.layer-row[data-id="b"]');
    await first.click();
    const pending = f.pauseCall("workspace.readText", ({ path }) => path === f.secondPagePart);
    await page.keyboard.press("Delete");
    await pending.entered;
    await page.evaluate(() => { window.showPanel(false); window.showPanel(true); });
    if (change === "selection") await second.click();
    else await page.locator("#prop-text").fill("新标题");
    pending.release();
    await page.waitForFunction(() => document.querySelector("#toast").textContent.includes("已取消删除") ||
      document.querySelectorAll(".layer-row").length < 2);
    assert.equal(await page.locator(".layer-row").count(), 2);
    if (change === "selection") {
      await page.clock.runFor(1200);
      assert.equal(f.calls.some(call => call.method === "workspace.writeText"), false);
      assert.equal(await second.evaluate(row => document.activeElement === row), true);
      await page.keyboard.press("Delete");
      await second.waitFor({ state: "detached" });
      assert.equal(await first.isVisible(), true);
      await page.keyboard.press("Control+z");
      await second.waitFor();
    } else {
      assert.equal(await page.locator("#prop-text").inputValue(), "新标题");
      await page.keyboard.press("Tab");
      await page.clock.runFor(1200);
      await page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
      assert.equal(f.calls.filter(c => c.method === "workspace.writeText" && c.path === initialPath).length, 1);
      await page.reload();
      await page.waitForFunction(() => !document.querySelector(".workspace").inert);
      assert.equal((await canvasNode(page, "a")).text, "新标题");
    }
    assert.deepEqual(f.errors, []);
  });
}

for (const drawer of [false, true]) {
  test(`a slow ${drawer ? "drawer" : "picker"} open keeps keyboard focus on the requested CLI path`, { timeout: 10000 }, async t => {
    const target = 'designs/方案 "B"/首页.codesign.json', archive = "designs/归档/" + target;
    const f = await residentLayers(t, { clock: true, extraFiles: [[target, source("目标")], [archive, source("归档")]] });
    const { page } = f;
    await page.setViewportSize({ width: 320, height: 568 });
    await page.locator("#toggle-layers").click();
    await page.locator('.layer-row[data-id="title"]').click();
    await page.keyboard.press("Escape");
    if (drawer) {
      await page.locator("#toggle-inspector").press("Enter");
      await page.keyboard.press("End");
      await page.keyboard.press("Tab");
    } else await page.keyboard.press("Control+o");
    const rows = page.locator(drawer ? "#repo-files-list .file-row" : "#files-list .file-row");
    await rows.first().waitFor();
    await page.keyboard.insertText(JSON.stringify(target));
    await page.keyboard.press("ArrowDown");
    const read = f.pauseCall("workspace.readText", ({ path }) => path === target);
    await page.keyboard.press("Enter");
    await read.entered;
    await page.evaluate(() => { window.showPanel(false); window.showPanel(true); });
    for (const key of ["ArrowRight", "Backspace", "Delete", "Enter"]) await page.keyboard.press(key);
    await page.clock.runFor(1200);
    await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
    assert.equal(f.calls.some(call => call.method === "workspace.writeText"), false);
    assert.equal(await page.locator(".layer-row").count(), 2);
    assert.equal(await page.evaluate(() => document.activeElement.dataset.path), target);
    assert.equal(await rows.isDisabled(), true);
    assert.equal(f.calls.filter(call => call.method === "workspace.readText" && call.path === target).length, 1);
    read.release();
    await page.waitForFunction(path => document.querySelector("#document-path").value === path, target);
    assert.equal(await page.locator("#prop-document-name").inputValue(), "目标");
    assert.equal(f.calls.some(call => call.method === "workspace.readText" && call.path === archive), false);
    assert.deepEqual(f.errors, []);
  });
}

for (const change of ["reorder", "removal", "focus change"]) {
  test(`file drawer keeps keys off the canvas during an autosave refresh and ${change}`, { timeout: 9000 }, async t => {
    const target = "designs/B/首页.codesign.json", other = "designs/A/首页.codesign.json";
    const f = await residentLayers(t, { clock: true, extraFiles: [[target, source("B")]] });
    const { page } = f;
    await page.locator('.layer-row[data-id="title"]').click();
    const saving = f.pauseWrite();
    await page.locator("#prop-text").fill("本地修改");
    await page.keyboard.press("Tab");
    await page.clock.runFor(1000);
    await saving.entered;
    await page.setViewportSize({ width: 320, height: 568 });
    await page.locator("#toggle-inspector").click();
    await page.locator("#repo-files-tab-button").click();
    const search = page.locator("#repo-file-search");
    const paths = page.locator("#repo-files-list .file-copy span");
    await paths.first().waitFor();
    await search.fill("首页");
    await search.press("ArrowDown");
    const focused = () => page.evaluate(() => document.activeElement.querySelector(".file-copy span")?.textContent);
    assert.equal(await focused(), target);
    await page.evaluate(() => window.showPanel(false));
    f.files.set("/project/A:" + other, source("A"));
    if (change === "removal") f.files.delete("/project/A:" + target);
    const listing = f.pauseCall("workspace.list", ({ path }) => path === "designs");
    saving.release();
    await listing.entered;
    if (change === "focus change") {
      await page.evaluate(() => window.showPanel(true));
      await search.focus();
    }
    listing.release();
    await paths.filter({ hasText: other }).waitFor();
    if (change !== "focus change") await page.evaluate(() => window.showPanel(true));
    if (change === "focus change") {
      assert.equal(await search.evaluate(el => document.activeElement === el), true);
    } else {
      await page.keyboard.press("Backspace");
      await page.keyboard.press("Delete");
      await page.clock.runFor(1200);
      assert.equal(await page.locator(".layer-row").count(), 2);
      if (change === "reorder") assert.equal(await focused(), target);
      else assert.equal(await page.evaluate(() => document.activeElement.id), "refresh-repo-files");
      await page.keyboard.press("Enter");
      if (change === "reorder")
        await page.waitForFunction(path => document.querySelector("#document-path").value === path, target);
      else assert.equal(await page.locator("#document-path").inputValue(), initialPath);
      assert.equal(await page.locator("#inline-text-editor").isVisible(), false);
    }
    assert.equal(f.calls.filter(call => call.method === "workspace.writeText").length, 1);
    assert.equal(f.calls.some(call => call.method === "workspace.readText" && call.path === other), false);
    assert.deepEqual(f.errors, []);
  });
}

test("resident buttons reject a mouse release while hidden or just restored", async t => {
  const f = await residentLayers(t, { clock: true });
  const { page } = f;
  await page.locator('.layer-row[data-id="back"]').click();
  const duplicate = page.locator("#duplicate-layer");
  for (const restored of [false, true]) {
    await duplicate.hover();
    await page.mouse.down();
    await page.evaluate(() => window.showPanel(false));
    if (restored) await page.evaluate(() => window.showPanel(true));
    assert.equal(await page.evaluate(() => document.hidden), false);
    await page.mouse.up();
    if (!restored) await page.evaluate(() => window.showPanel(true));
    assert.equal(await page.locator(".layer-row").count(), 2);
  }
  await page.clock.fastForward(1200);
  assert.equal(f.calls.some(c => c.method === "workspace.writeText"), false);
  await duplicate.click();
  assert.equal(await page.locator(".layer-row").count(), 3);
  assert.deepEqual(f.errors, []);
});

for (const action of ["mouse release", "Delete repeat"]) {
  test(`a held ${action} cannot edit a same-named design in the next project`, { timeout: 10000 }, async t => {
    const f = await residentLayers(t, { clock: true });
    const { page } = f;
    const second = JSON.parse(f.files.get(`/project/A:${initialPath}`));
    second.name = "Second project";
    f.files.set(`/project/B:${initialPath}`, JSON.stringify(second));
    const add = page.locator("#add-page");
    if (action === "mouse release") {
      await add.hover();
      await page.mouse.down();
    } else {
      await add.focus();
      await page.keyboard.down("Delete");
    }
    await page.evaluate(() => window.switchAutosaveProject("/project/B"));
    await page.waitForFunction(() => !document.querySelector(".workspace").inert &&
      document.querySelector("#prop-document-name").value === "Second project");
    if (action === "mouse release") await page.mouse.up();
    else {
      await page.locator('.layer-row[data-id="back"]').click();
      await page.keyboard.down("Delete");
      await page.keyboard.up("Delete");
    }
    await page.clock.fastForward(1200);
    assert.equal(await page.locator("#active-page option").count(), 1);
    assert.equal(await page.locator(".layer-row").count(), 2);
    assert.equal(f.calls.some(c => c.method === "workspace.writeText"), false);
    if (action === "mouse release") {
      await add.click();
      assert.equal(await page.locator("#active-page option").count(), 2);
    } else {
      await page.keyboard.press("Delete");
      assert.equal(await page.locator(".layer-row").count(), 1);
    }
    assert.deepEqual(f.errors, []);
  });
}

test("resident Save ignores a mouse release across trust changes in the same project", { timeout: 10000 }, async t => {
  const f = await residentLayers(t, { clock: true });
  const { page } = f;
  await page.locator("#compact-actions summary").click();
  const save = page.locator("#save");
  await save.hover();
  await page.mouse.down();
  await page.evaluate(() => {
    window.updateAutosaveContext({ trusted: false });
    window.updateAutosaveContext({ trusted: true });
  });
  await page.mouse.up();
  await repaint(page);
  assert.equal(f.calls.some(call => call.method === "workspace.writeText"), false);
  const write = f.pauseCall("workspace.writeText", params => params.path === initialPath);
  await save.click();
  await write.entered;
  write.release();
  assert.deepEqual(f.errors, []);
});

test("resident layer actions discard a Space release across trust changes and accept a fresh press", async t => {
  const f = await residentLayers(t, { clock: true });
  const { page } = f;
  await page.locator('.layer-row[data-id="back"]').click();
  await page.locator("#duplicate-layer").focus();
  await page.keyboard.down("Space");
  await page.evaluate(() => {
    window.updateAutosaveContext({ trusted: false });
    window.updateAutosaveContext({ trusted: true });
  });
  await page.keyboard.up("Space");
  await page.clock.fastForward(2000);
  assert.equal(await page.locator(".layer-row").count(), 2);
  assert.equal(f.calls.some(call => call.method === "workspace.writeText"), false);
  await page.keyboard.down("Space");
  await page.evaluate(() => window.updateAutosaveContext({}));
  await page.keyboard.up("Space");
  assert.equal(await page.locator(".layer-row").count(), 3);
  assert.deepEqual(f.errors, []);
});

test("resident panel discards a button's Space release across a hide, then accepts a new press", async t => {
  const { page, errors } = await residentLayers(t);
  await page.locator('.layer-row[data-id="back"]').click();
  await page.locator("#duplicate-layer").focus();
  for (const restored of [false, true]) {
    await page.keyboard.down("Space");
    await page.evaluate(() => window.showPanel(false));
    if (restored) await page.evaluate(() => window.showPanel(true));
    await page.keyboard.up("Space");
    if (!restored) await page.evaluate(() => window.showPanel(true));
    assert.equal(await page.locator(".layer-row").count(), 2);
  }
  await page.keyboard.press("Space");
  assert.equal(await page.locator(".layer-row").count(), 3);
  assert.deepEqual(errors, []);
});

for (const inline of [true, false]) {
  test(`switching to another Host control keeps the unfinished ${inline ? "canvas text" : "color"} and selection`, { timeout: 12000 }, async t => {
    // A real frame transfer fires change and element blur before window blur.
    const host = `<input id="peer" autofocus><iframe name="design" width="${inline ? 320 : 1080}" height="530" src="index.html"></iframe>`;
    const f = await residentLayers(t, { clock: true, sourceOverrides: new Map([["host.html", host]]) });
    const { page } = f;
    await page.goto(new URL("host.html", page.url()).href);
    const frame = page.frame("design"), peer = page.locator("#peer");
    await frame.waitForFunction(() => !document.querySelector(".workspace").inert && document.querySelector("#repo-files-list .file-row"));
    assert.equal(await peer.evaluate(el => el === document.activeElement), true);
    if (inline) {
      await frame.locator("#toggle-layers").click();
      await frame.locator('.layer-row[data-id="title"]').click();
      await page.keyboard.press("Escape");
      await frame.locator("#stage").press("Enter");
    }
    const field = frame.locator(inline ? "#inline-text-editor" : "#prop-canvas-background");
    const draft = inline ? "未完成" : "#12";
    await field.fill(draft);
    await field.evaluate(el => el.setSelectionRange(1, 3, "backward"));
    await peer.click();
    await frame.evaluate(() => {
      window.showPanel(true);
      window.updateAutosaveContext({ theme: "dark" });
    });
    await page.clock.fastForward(1500);
    assert.equal(await frame.evaluate(() => !document.hasFocus() && !document.hidden), true);
    assert.equal(await field.isVisible(), true);
    assert.equal(await field.inputValue(), draft);
    assert.equal(f.calls.some(call => call.method === "workspace.writeText"), false);
    await frame.evaluate(() => window.focus());
    await frame.waitForFunction(() => document.activeElement !== document.body);
    assert.deepEqual(await field.evaluate(el => [document.activeElement === el, el.selectionStart, el.selectionEnd, el.selectionDirection]),
      [true, 1, 3, "backward"]);
    if (inline) {
      await page.keyboard.press("Escape");
      await frame.locator("#stage").press("Enter");
      await field.fill("确认完成");
      await field.press("Control+Enter");
      await page.clock.fastForward(1200);
      await frame.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
      assert.equal(JSON.parse(f.files.get(`/project/A:${initialPath}`)).pages[0].children[1].text, "确认完成");
      // Leave between Enter and the first frame that would focus the editor.
      await page.clock.pauseAt(new Date("2026-01-01T00:00:20Z"));
      await frame.locator("#stage").press("Enter");
      assert.equal(await field.isVisible(), true);
      await peer.focus();
      await page.clock.runFor(40);
      assert.equal(await field.isHidden(), true);
      assert.equal(await peer.evaluate(el => el === document.activeElement), true);
    } else {
      await peer.click();
      await frame.locator("#prop-document-name").focus();
      await frame.waitForFunction(() => document.querySelector("#prop-canvas-background").value === "#ffffff");
      assert.equal(await frame.evaluate(() => document.activeElement.id), "prop-document-name");
    }
    assert.deepEqual(f.errors, []);
  });
}

test("resident project switches restore grid and snap independently, including missing or partial preferences", async t => {
  const f = await fixture(t);
  const { page } = f;
  const flags = () => page.locator("#toggle-grid, #toggle-snap").evaluateAll(buttons =>
    buttons.map(button => button.getAttribute("aria-pressed")));
  const switchTo = async scope => {
    await page.evaluate(scope => window.switchAutosaveProject(scope), scope);
    await page.waitForFunction(() => !document.querySelector(".workspace").inert);
    return flags();
  };
  await page.locator("#toggle-snap").click();
  f.records.set("/project/B:uiPreferences", { showGrid: true, snapEnabled: true });
  assert.deepEqual(await switchTo("/project/B"), ["true", "true"]);
  await page.locator("#toggle-grid").click();
  await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
  assert.deepEqual(f.records.get("/project/B:uiPreferences"), { showGrid: false, snapEnabled: true });
  assert.deepEqual(f.records.get("/project/A:uiPreferences"), { showGrid: true, snapEnabled: false });
  assert.deepEqual(await switchTo("/project/C"), ["true", "true"]);
  assert.deepEqual(await switchTo("/project/A"), ["true", "false"]);
  f.records.set("/project/D:uiPreferences", { showGrid: false, snapEnabled: "legacy" });
  assert.deepEqual(await switchTo("/project/D"), ["false", "true"]);
  assert.deepEqual(await switchTo("/project/B"), ["false", "true"]);
  await page.evaluate(() => {
    window.updateAutosaveContext({});
    window.showPanel(false);
    window.showPanel(true);
  });
  await repaint(page);
  const prefs = f.calls.filter(call => call.key === "uiPreferences");
  assert.deepEqual(prefs.filter(call => call.method === "storage.get").map(call => call.scope),
    ["/project/A", "/project/B", "/project/C", "/project/A", "/project/D", "/project/B"]);
  assert.deepEqual(prefs.filter(call => call.method === "storage.set").map(call => call.scope), ["/project/A", "/project/B"]);
  assert.deepEqual(f.errors, []);
});

test("resident project preferences settle before editing and stale replies cannot confirm hidden text", { timeout: 10000 }, async t => {
  const f = await residentLayers(t, { clock: true });
  const { page } = f;
  const original = f.files.get("/project/A:" + initialPath);
  f.files.set("/project/B:" + initialPath, JSON.stringify({ ...JSON.parse(original), name: "Other" }));
  f.records.set("/project/B:uiPreferences", { showGrid: false, snapEnabled: false });
  const ready = title => page.waitForFunction(title => !document.querySelector(".workspace").inert &&
    document.querySelector("#prop-document-name").value === title, title);
  const hold = f.pauseCall("storage.get", params => params.key.startsWith("rendererMode."));
  await page.evaluate(() => window.switchAutosaveProject("/project/B"));
  await hold.entered;
  const mode = f.calls.find(call => call.scope === "/project/B" && call.key?.startsWith("rendererMode."));
  f.records.set("/project/B:" + mode.key, "browser");
  await repaint(page);
  assert.equal(await page.locator(".workspace").evaluate(el => el.inert), true);
  hold.release();
  await ready("Other");
  assert.equal(await page.locator("#renderer-mode").inputValue(), "browser");
  assert.equal(await page.locator("#toggle-grid").getAttribute("aria-pressed"), "false");

  // A delayed reply from A must not switch B back to GPU or confirm B's pending text.
  const stale = f.pauseCall("storage.get", params => params.key.startsWith("rendererMode."));
  await page.evaluate(() => window.switchAutosaveProject("/project/A"));
  await stale.entered;
  await page.evaluate(() => window.switchAutosaveProject("/project/B"));
  await ready("Other");
  await page.locator('.layer-row[data-id="title"]').click();
  await page.locator("#stage").press("Enter");
  const editor = page.locator("#inline-text-editor");
  await editor.fill("未确认");
  await page.evaluate(() => { window.showPanel(false); window.updateAutosaveContext({}); });
  stale.release();
  await repaint(page);
  await page.clock.fastForward(2000);
  await page.evaluate(() => window.showPanel(true));
  await repaint(page);
  assert.equal(await editor.isVisible(), true);
  assert.equal(await editor.inputValue(), "未确认");
  assert.equal(await page.locator("#renderer-mode").inputValue(), "browser");
  assert.equal(await page.locator("#toggle-grid").getAttribute("aria-pressed"), "false");
  await editor.press("Escape");
  await page.clock.fastForward(2000);
  await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
  assert.equal(f.calls.some(call => call.method === "workspace.writeText"), false);
  assert.equal(f.files.get("/project/A:" + initialPath), original);
  assert.deepEqual(f.errors, []);
});

test("resident panel keeps unfinished text, then resumes the earlier edit's autosave on cancel", async t => {
  const f = await residentLayers(t, { clock: true });
  const { page } = f;
  // Deliver the first editor activation frame after the Host hides the panel.
  await page.clock.pauseAt(new Date("2026-01-01T00:00:05Z"));
  await f.rename("Earlier edit");
  await page.locator('.layer-row[data-id="title"]').click();
  await page.locator("#stage").press("Enter");
  const editor = page.locator("#inline-text-editor");
  await editor.fill("未完成");
  await page.evaluate(() => window.showPanel(false));
  await page.keyboard.press("Backspace");
  await page.keyboard.insertText("X");
  await page.keyboard.press("Escape");
  await page.clock.runFor(8000);
  assert.equal(f.calls.filter(call => call.method === "workspace.writeText").length, 0);
  await page.evaluate(() => window.showPanel(true));
  assert.equal(await editor.inputValue(), "未完成");
  assert.equal(await editor.evaluate(el => document.activeElement === el && el.selectionStart === 3), true);
  await page.keyboard.press("Escape");
  await page.clock.fastForward(1200);
  await page.clock.resume();
  await page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存", undefined, {timeout: 2400});
  assert.equal(savedName(f), "Earlier edit");
  assert.equal((await canvasNode(page, "title")).text, "Original");
  assert.deepEqual(f.errors, []);
});

test("resident panel cancels captured moves, panning and layer drops before late release", async t => {
  const f = await residentLayers(t, { gpu: true });
  const { page } = f;
  await waitForCanvas(page);
  const stage = page.locator("#stage");
  await stage.focus();
  const start = await canvasPoint(page, 182, 243);
  const title = await canvasPoint(page, 438, 214);
  for (const pan of [false, true]) {
    if (pan) await page.keyboard.down("Space");
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + 50, start.y + 25, { steps: 3 });
    assert.equal(await stage.evaluate(el => el.hasPointerCapture(1)), true);
    await page.evaluate(() => window.showPanel(false));
    assert.equal(await stage.evaluate(el => el.hasPointerCapture(1)), false);
    await page.mouse.up();
    if (!pan) {
      await page.mouse.dblclick(title.x, title.y);
      assert.equal(await page.locator("#inline-text-editor").isVisible(), false);
      await page.mouse.wheel(40, 100);
      await repaint(page);
    }
    await page.evaluate(() => window.showPanel(true));
    await waitForCanvas(page);
    assert.equal(await stage.getAttribute("data-cursor"), "select");
    if (pan) await page.keyboard.up("Space");
    assert.deepEqual(await canvasPoint(page, 182, 243), start);
    assert.equal((await canvasNode(page, "back")).x, 120);
  }
  const from = await page.locator('[data-id="back"] .layer-title').boundingBox();
  const to = await page.locator('[data-id="title"] .layer-title').boundingBox();
  await page.mouse.move(from.x + 8, from.y + 5);
  await page.mouse.down();
  await page.mouse.move(to.x + 8, to.y + 2, { steps: 6 });
  await page.mouse.move(to.x + 9, to.y + 2);
  const target = page.locator(".layer-row[data-drop]");
  assert.equal(await target.count(), 1);
  await page.evaluate(() => window.showPanel(false));
  assert.equal(await target.count(), 0);
  await page.mouse.up();
  await page.evaluate(() => window.showPanel(true));
  assert.equal(await page.locator(".layer-row").first().getAttribute("data-id"), "title");
  assert.equal(await page.locator("#save-state").textContent(), "已保存");
  assert.deepEqual(f.errors, []);
});

const startupWrites = calls => calls.filter(call =>
  !["storage.get", "storage.getSnapshot", "workspace.readText", "workspace.info", "workspace.list"].includes(call.method));

test("hidden startup reads the chosen design during a preference delay and reveals it before the external check", { timeout: 12000 }, async t => {
  const f = await fixture(t, { visible: false });
  const { page } = f;
  await page.waitForFunction(() => document.querySelector("#repo-files-list .file-row"));
  assert.equal(panelReads(f), 1);
  assert.equal(await page.locator("#prop-document-name").inputValue(), "First");
  assert.deepEqual(startupWrites(f.calls), []);
  f.files.set("/project/B:" + initialPath, source("Prepared B"));
  const preference = f.pauseCall("storage.get", params => params.key.startsWith("rendererMode."));
  await page.evaluate(() => {
    const call = window.codeshellPanel.call;
    window.codeshellPanel.call = async (method, params) => {
      const result = await call(method, params);
      if (method === "workspace.readText") window.firstDesignRead = true;
      return result;
    };
    window.switchAutosaveProject("/project/B");
  });
  await preference.entered;
  await page.waitForFunction(() => window.firstDesignRead);
  assert.equal(await page.locator(".workspace").evaluate(el => el.inert), true);
  preference.release();
  await page.waitForFunction(() => !document.querySelector(".workspace").inert &&
    document.querySelector("#repo-files-list .file-row"));
  assert.equal(await page.locator("#prop-document-name").inputValue(), "Prepared B");
  assert.equal(f.calls.filter(c => c.scope === "/project/B" && c.method === "workspace.readText").length, 1);
  assert.deepEqual(startupWrites(f.calls), []);
  const check = f.pauseCall("workspace.readText", params => params.path === initialPath);
  await page.evaluate(() => window.showPanel(true));
  await check.entered;
  assert.equal(await page.locator(".workspace").evaluate(el => el.inert), false);
  assert.equal(await page.locator("#prop-document-name").inputValue(), "Prepared B");
  check.release();
  assert.deepEqual(f.errors, []);
});

test("hidden startup drops a late read on trust loss and reloads after the project is trusted again", { timeout: 12000 }, async t => {
  const f = await fixture(t, { visible: false });
  const { page } = f;
  f.files.set("/project/B:" + initialPath, source("Old B"));
  const read = f.pauseCall("workspace.readText", params => params.path === initialPath);
  await page.evaluate(() => window.switchAutosaveProject("/project/B"));
  await read.entered;
  const beforeRevoke = f.calls.length;
  await page.evaluate(() => window.updateAutosaveContext({ trusted: false }));
  read.release();
  await repaint(page);
  assert.equal(f.calls.length, beforeRevoke);
  assert.equal(await page.locator("#repo-link-state").textContent(), "Repo 未连接");
  assert.notEqual(await page.locator("#prop-document-name").inputValue(), "Old B");
  assert.equal(await page.locator("#repo-files-list .file-row").count(), 0);
  f.files.set("/project/B:" + initialPath, source("Fresh B"));
  await page.evaluate(() => window.updateAutosaveContext({ trusted: true }));
  await page.waitForFunction(() => !document.querySelector(".workspace").inert &&
    document.querySelector("#prop-document-name").value === "Fresh B");
  assert.equal(f.calls.filter(c => c.scope === "/project/B" && c.method === "workspace.readText").length, 2);
  await page.evaluate(() => window.updateAutosaveContext({ trusted: false }));
  assert.notEqual(await page.locator("#prop-document-name").inputValue(), "Fresh B");
  assert.deepEqual(startupWrites(f.calls), []);
  assert.deepEqual(f.errors, []);
});

test("closing an unopened preloaded draft preserves the journal without a write or an unload prompt", { timeout: 12000 }, async t => {
  const f = await fixture(t, { visible: false, clock: true });
  const { page } = f;
  await page.evaluate(() => window.showPanel(true));
  await f.rename("Unpublished");
  const write = f.pauseCall("storage.compareAndSet", params => Boolean(params.value?.record));
  await page.evaluate(() => window.showPanel(false));
  await write.entered;
  write.release();
  await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
  const draft = [...f.records].find(([, value]) => value?.record);
  assert.ok(draft);
  const [key, saved] = structuredClone(draft);
  await page.evaluate(() => window.switchAutosaveProject("/project/B"));
  await page.waitForFunction(() => !document.querySelector(".workspace").inert);
  const checkpoint = f.calls.length;
  await page.reload();
  await page.waitForFunction(() => !document.querySelector(".workspace").inert &&
    document.querySelector("#prop-document-name").value === "Unpublished");
  assert.equal(await page.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true }))), true);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
  assert.deepEqual(startupWrites(f.calls.slice(checkpoint)), []);
  assert.deepEqual(f.records.get(key), saved);
  assert.deepEqual(f.errors, []);
});

test("resident panel keeps an empty hidden project off both canvases and ignores resize work", { timeout: 12000 }, async t => {
  const f = await fixture(t, { blank: true, gpu: true, visible: false });
  const { page } = f;
  await page.waitForFunction(() => document.querySelector("#repo-files-list .files-empty"));
  await repaint(page);
  const hidden = await page.evaluate(() => {
    const raf = window.requestAnimationFrame;
    let scheduled = 0;
    window.requestAnimationFrame = fn => { scheduled++; return raf(fn); };
    try {
      window.dispatchEvent(new Event("resize"));
      return {
        sized: [...document.querySelectorAll("#stage, #gpu-canvas")].filter(canvas =>
          canvas.hasAttribute("width") || canvas.hasAttribute("height")).map(canvas => canvas.id),
        scheduled,
        loaded: performance.getEntriesByType("resource").some(entry => /canvaskit|\.wasm$/u.test(entry.name)),
      };
    } finally {
      window.requestAnimationFrame = raf;
    }
  });
  assert.deepEqual(hidden, { sized: [], scheduled: 0, loaded: false });
  assert.equal(f.calls.filter(call => call.method === "workspace.info").length, 1);
  assert.equal(f.calls.filter(call => call.method === "workspace.list").length, 1);
  assert.equal(f.calls.some(call => call.method === "workspace.writeText"), false);
  assert.deepEqual(f.errors, []);
});

test("resident panel waits for a measurable first viewport before fitting a hidden startup canvas", { timeout: 12000 }, async t => {
  const f = await fixture(t, { blank: true, gpu: true, visible: false });
  const { page } = f;
  await repaint(page);
  await page.evaluate(() => {
    document.querySelector("#stage-wrap").style.display = "none";
    window.showPanel(true);
  });
  await repaint(page);
  assert.equal(await page.locator("#stage-wrap").getAttribute("data-gpu-active"), "false");
  await page.evaluate(() => { document.querySelector("#stage-wrap").style.display = ""; });
  await page.waitForFunction(() => document.querySelector("#stage-wrap").dataset.gpuActive === "true");
  const zoom = await page.locator("#zoom-value").textContent();
  const stage = page.locator("#stage");
  await stage.focus();
  await page.keyboard.press("Shift+1");
  assert.equal(await page.locator("#zoom-value").textContent(), zoom, "the first frame must already fit");
  await page.keyboard.press("Control+o");
  assert.equal(await page.evaluate(() => document.activeElement.id), "design-file-search");
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => document.activeElement.id), "stage");
  await page.keyboard.press("r");
  assert.equal(await page.locator('[data-tool="rectangle"]').getAttribute("aria-pressed"), "true");
  await page.keyboard.press("v");
  assert.equal(await page.locator('[data-tool="select"]').getAttribute("aria-pressed"), "true");
  assert.equal(f.calls.some(call => call.method === "workspace.writeText"), false);
  assert.deepEqual(f.errors, []);
});

test("resident panel keeps GPU assets and file polling idle until the hidden panel first becomes visible", { timeout: 15000 }, async t => {
  const f = await fixture(t, { gpu: true, visible: false });
  const { page } = f;
  const assets = () => page.evaluate(() => performance.getEntriesByType("resource")
    .filter(entry => /canvaskit-renderer[.]mjs|canvaskit[.]wasm/u.test(entry.name)).map(entry => entry.name));
  await repaint(page);
  const originalReads = panelReads(f);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await repaint(page);
  assert.deepEqual(await assets(), []);
  assert.equal(panelReads(f), originalReads);
  f.files.set(`/project/A:${initialPath}`, source("CLI while hidden"));
  await page.evaluate(() => window.showPanel(true));
  await page.waitForFunction(() => document.querySelector("#stage-wrap").dataset.gpuActive === "true" &&
    document.querySelector("#prop-document-name").value === "CLI while hidden");
  assert.ok((await assets()).length > 0);
  assert.deepEqual(f.errors, []);
});

test("resident panel skips document snapshots and canvas layout for repeated Host notifications", { timeout: 10000 }, async t => {
  const f = await residentLayers(t, { visible: false });
  const { page } = f;
  await page.waitForFunction(() => document.querySelector("#repo-files-list .file-row"));
  const repeat = async () => {
    const stats = await page.evaluate(async () => {
      const state = await window.codeshellPanel.getContext();
      const stage = document.querySelector("#stage");
      const stringify = JSON.stringify, rect = stage.getBoundingClientRect;
      let snapshots = 0, layouts = 0;
      JSON.stringify = (...args) => {
        if (args[0]?.canvas && Array.isArray(args[0].pages?.[0]?.nodes)) snapshots++;
        return stringify(...args);
      };
      stage.getBoundingClientRect = function () { layouts++; return rect.call(this); };
      try {
        for (let i = 0; i < 3; i++) window.updateAutosaveContext(structuredClone(state));
        return { snapshots, layouts };
      } finally {
        JSON.stringify = stringify;
        delete stage.getBoundingClientRect;
      }
    });
    assert.deepEqual(stats, { snapshots: 0, layouts: 0 });
  };
  await repeat();
  await page.evaluate(() => window.showPanel(true));
  const color = page.locator("#prop-canvas-background");
  await color.fill("#12");
  await color.evaluate(el => el.setSelectionRange(1, 3, "backward"));
  await repeat();
  await page.evaluate(() => window.showPanel(false));
  await repeat();
  await page.evaluate(() => window.showPanel(true));
  await repeat();
  assert.deepEqual(await color.evaluate(el => [el === document.activeElement, el.value,
    el.selectionStart, el.selectionEnd, el.selectionDirection]), [true, "#12", 1, 3, "backward"]);
  assert.equal(f.calls.some(call => call.method === "workspace.writeText"), false);
  assert.deepEqual(f.errors, []);
});

test("resident actions are ready after loading and context events cannot re-enable a pending save", { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const { page } = f;
  const actions = page.locator("#open-review-comments, #open-prototype-editor, #save-review-comment");
  assert.deepEqual(await actions.evaluateAll(controls => controls.map(el => el.disabled)), [false, false, false]);
  const hold = f.pauseWrite();
  await f.rename("Saving");
  await page.keyboard.press("Control+s");
  await hold.entered;
  const save = page.locator("#save");
  assert.equal(await save.isDisabled(), true);
  for (const patch of [{}, { visible: false }, { visible: true }, { busy: true }, { busy: false }]) {
    await page.evaluate(next => window.updateAutosaveContext(next), patch);
    assert.equal(await save.isDisabled(), true, JSON.stringify(patch));
  }
  hold.release();
  await page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
  assert.equal(await save.isEnabled(), true);
  assert.equal(savedName(f), "Saving");
  assert.equal(f.calls.filter(call => call.method === "workspace.writeText" && call.path === initialPath).length, 1);
  assert.deepEqual(f.errors, []);
});

test("resident panel backs off unchanged reads and avoids serializing the document on every heartbeat", { timeout: 12000 }, async t => {
  const f = await fixture(t, { clock: true });
  const { page } = f;
  await page.waitForFunction(() => document.querySelector("#repo-files-list .file-row"));
  await page.clock.pauseAt(new Date("2026-01-01T00:00:05Z"));
  await page.evaluate(() => {
    window.fullSnapshots = 0;
    const stringify = JSON.stringify;
    JSON.stringify = (...args) => {
      if (args[0]?.canvas && Array.isArray(args[0].pages?.[0]?.nodes)) window.fullSnapshots++;
      return stringify(...args);
    };
  });
  const count = panelReads(f);
  for (let tick = 0; tick < 30; tick++) {
    await page.clock.fastForward(2000);
    // Let any asynchronous host read and its continuation settle before moving time forward.
    await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
  }
  const reads = panelReads(f) - count;
  const snapshots = await page.evaluate(() => window.fullSnapshots);
  t.diagnostic(`one simulated idle minute: ${reads} reads, ${snapshots} whole-document serializations`);
  assert.ok(reads >= 5 && reads <= 10);
  assert.equal(snapshots, 0);
  await page.evaluate(() => window.showPanel(false));
  const hiddenCount = panelReads(f);
  await page.clock.fastForward(60_000);
  await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
  assert.equal(panelReads(f), hiddenCount);
  await page.evaluate(() => window.showPanel(true));
  await page.clock.fastForward(10);
  await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
  f.files.set(`/project/A:${initialPath}`, source("Changed by CLI"));
  await page.clock.fastForward(8500);
  await page.clock.resume();
  await page.waitForFunction(() => document.querySelector("#prop-document-name").value === "Changed by CLI",
    undefined, { timeout: 1200 });
  assert.deepEqual(f.errors, []);
});

test("resident panel discards background read receipts and immediately checks the latest CLI version on return", { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const { page } = f;
  const hold = f.pauseCall("workspace.readText", ({ path }) => path === initialPath);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await hold.entered;
  await page.evaluate(() => window.showPanel(false));
  f.files.set(`/project/A:${initialPath}`, source("Stale CLI result"));
  hold.release();
  await repaint(page);
  const name = page.locator("#prop-document-name");
  assert.equal(await name.inputValue(), "First");
  f.files.set(`/project/A:${initialPath}`, source("Latest CLI result"));
  await page.evaluate(() => window.showPanel(true));
  await page.waitForFunction(() => document.querySelector("#prop-document-name").value === "Latest CLI result",
    undefined, { timeout: 1200 });
  assert.deepEqual(f.errors, []);
});

test("resident panel preserves an incomplete inspector field when restored from the page cache", { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const { page } = f;
  const color = page.locator("#prop-canvas-background");
  await color.fill("#12");
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  await repaint(page);
  assert.equal(await color.inputValue(), "#12");
  assert.equal(await color.evaluate(input => input === document.activeElement && input.selectionStart === 3), true);
  await color.pressSequentially("3456");
  await color.press("Tab");
  await page.keyboard.press("Control+s");
  await page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
  assert.equal(JSON.parse(f.files.get(`/project/A:${initialPath}`)).canvas.background, "#123456");
  assert.deepEqual(f.errors, []);
});

test("resident panel does not clobber an inspector draft or a conflicting CLI write when refocused", { timeout: 10000 }, async t => {
  const f = await fixture(t, { clock: true });
  const { page } = f;
  const color = page.locator("#prop-canvas-background");
  await color.fill("#12");
  const external = source("CLI changed the name");
  f.files.set(`/project/A:${initialPath}`, external);
  await page.evaluate(() => { window.showPanel(false); window.showPanel(true); });
  await repaint(page);
  assert.equal(await color.inputValue(), "#12");
  await color.pressSequentially("3456");
  await color.press("Tab");
  await page.waitForFunction(() => document.querySelector("#save-state").textContent.includes("外部变更"),
    undefined, { timeout: 3000 });
  await page.clock.fastForward(1200);
  await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
  assert.equal(await color.inputValue(), "#123456");
  assert.equal(f.files.get(`/project/A:${initialPath}`), external);
  assert.equal(f.calls.filter(call => call.method === "workspace.writeText" && call.path === initialPath).length, 0);
  await page.locator(".brand").click();
  await page.keyboard.press("Control+z");
  assert.equal(await color.inputValue(), "#ffffff");
  assert.deepEqual(f.errors, []);
});

test("resident panel recognizes external edits after the user cancels closing an unsaved window", { timeout: 10000 }, async t => {
  const f = await fixture(t, { clock: true });
  const { page } = f;
  await f.rename("Local before leaving");
  const prevented = await page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  assert.equal(prevented, true);
  await page.keyboard.press("Control+s");
  await page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
  assert.equal(savedName(f), "Local before leaving");
  await page.locator(".brand").click();
  f.files.set(`/project/A:${initialPath}`, source("CLI after staying"));
  await page.clock.fastForward(8500);
  await page.waitForFunction(() => document.querySelector("#prop-document-name").value === "CLI after staying",
    undefined, { timeout: 1200 });
  assert.deepEqual(f.errors, []);
});

test("resident panel keeps the current design on incomplete CLI output and recovers after a corrected write", { timeout: 10000 }, async t => {
  const f = await fixture(t, { clock: true });
  const { page } = f;
  f.files.set(`/project/A:${initialPath}`, '{"format":');
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() => document.querySelector("#save-state").dataset.kind === "error");
  const message = await page.locator("#toast").textContent();
  assert.ok(message.includes(initialPath) && message.includes("已保留"), message);
  assert.equal(await page.locator("#prop-document-name").inputValue(), "First");
  await page.clock.fastForward(8500);
  await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
  assert.equal(await page.locator("#toast").isVisible(), false, "an unchanged error must not keep reopening notifications");
  f.files.set(`/project/A:${initialPath}`, source("CLI finished"));
  await page.clock.fastForward(8500);
  await page.waitForFunction(() => document.querySelector("#prop-document-name").value === "CLI finished",
    undefined, { timeout: 1200 });
  assert.equal(await page.locator("#save-state").textContent(), "已保存");
  assert.equal(f.calls.some(call => call.method === "workspace.writeText" && call.path === initialPath), false);
  assert.deepEqual(f.errors, []);
});

test("missing source warns, preserves a replayable local draft and keeps a replacement file intact", { timeout: 12000 }, async t => {
  const f = await fixture(t);
  const { page } = f;
  f.files.delete(`/project/A:${initialPath}`);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() => document.querySelector("#save-state").textContent.includes("源文件未找到"),
    undefined, { timeout: 3500 });
  await f.rename("Recovered original changes");
  const deadline = Date.now() + 3000;
  while (![...f.records.values()].some(value => value?.record && value.baseDocument?.name === "First")) {
    assert.ok(Date.now() < deadline, "the missing source must be available for replay after restart");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const competing = JSON.parse(source("Unrelated replacement"));
  competing.pages[0].name = "Other page";
  f.files.set(`/project/A:${initialPath}`, JSON.stringify(competing));
  page.removeAllListeners("dialog");
  page.on("dialog", dialog => dialog.type() === "beforeunload" ? dialog.accept() : dialog.dismiss());
  await page.reload({ timeout: 3500 });
  await page.waitForFunction(() => !document.querySelector(".workspace").inert);
  assert.equal(await page.locator("#prop-document-name").inputValue(), "Recovered original changes");
  assert.equal(await page.locator("#active-page option").first().textContent(), "One");
  await page.keyboard.press("Control+s");
  await page.waitForFunction(() => document.querySelector("#save-state").textContent.includes("保存失败"));
  assert.equal(f.files.get(`/project/A:${initialPath}`), JSON.stringify(competing));
  await page.locator(".brand").click();
  await page.keyboard.press("Control+z");
  assert.equal(await page.locator("#prop-document-name").inputValue(), "First");
  assert.deepEqual(f.errors, []);
});

test("a late external read cannot discard an uncommitted inline text edit", { timeout: 10000 }, async t => {
  const first = JSON.parse(source("First"));
  first.pages[0].children.push({ id: "title", type: "text", name: "Title", x: 60, y: 60, width: 240,
    height: 50, fill: "#333333", stroke: "transparent", strokeWidth: 0, opacity: 1,
    rotation: 0, cornerRadius: 0, visible: true, locked: false, text: "Original", fontSize: 18,
    fontWeight: 400, lineHeight: 1.2, textAlign: "left" });
  const f = await fixture(t, { initialSource: JSON.stringify(first) });
  const {page} = f;
  const hold = f.pauseCall("workspace.readText", ({path}) => path === initialPath);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await hold.entered;
  await page.locator('.layer-row[data-id="title"]').click();
  await page.locator("#stage").press("Enter");
  const editor = page.locator("#inline-text-editor");
  await editor.fill("Still typing");
  f.files.set(`/project/A:${initialPath}`, source("External change"));
  hold.release();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await editor.isVisible(), true);
  assert.equal(await editor.inputValue(), "Still typing");
  await editor.press("Control+Enter");
  assert.equal(await page.locator("#prop-text").inputValue(), "Still typing");
  assert.equal(savedName(f), "External change");
  assert.deepEqual(f.errors, []);
});

test("ordinary editing saves the principal automatically and reopens without clicking Save", async t => {
  const f = await fixture(t);
  await f.rename("Autosaved first");
  await assert.doesNotReject(async () => {
    await f.page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存", undefined, { timeout: 3000 });
    assert.equal(savedName(f), "Autosaved first");
  });
  await f.page.reload(); await f.page.waitForFunction(() => !document.querySelector(".workspace").inert);
  assert.equal(await f.page.locator("#prop-document-name").inputValue(), "Autosaved first");
  assert.deepEqual(f.errors, []);
});

test("switching immediately flushes edits before opening the other file without a discard dialog", async t => {
  const f = await fixture(t); await f.rename("Immediate latest"); await f.switchFile(secondPath);
  await f.page.waitForFunction(path => document.querySelector("#document-path").value === path, secondPath, { timeout: 2500 });
  assert.equal(savedName(f), "Immediate latest"); assert.deepEqual(f.dialogs, []); assert.deepEqual(f.errors, []);
});

test("a switch waits for edits made during an in-flight save and persists the latest version", async t => {
  const f = await fixture(t), hold = f.pauseWrite();
  await f.rename("Captured first"); await f.page.keyboard.press("Control+s"); await hold.entered;
  await f.rename("Newer while saving"); await f.switchFile(secondPath); hold.release();
  await f.page.waitForFunction(path => document.querySelector("#document-path").value === path, secondPath, { timeout: 2500 });
  assert.equal(savedName(f), "Newer while saving"); assert.deepEqual(f.dialogs, []); assert.deepEqual(f.errors, []);
});

test("failed automatic save keeps the current draft, blocks the switch, and retries through Save", async t => {
  const f = await fixture(t); f.denyWrites(); await f.rename("Retained draft"); await f.switchFile(secondPath);
  await f.page.waitForFunction(() => /保存失败/u.test(document.querySelector("#save-state").textContent), undefined, { timeout: 2500 });
  assert.equal(await f.page.locator("#document-path").inputValue(), initialPath);
  assert.equal(await f.page.locator("#prop-document-name").inputValue(), "Retained draft");
  assert.equal(savedName(f), "First"); assert.deepEqual(f.dialogs, []);
  f.denyWrites(false);
  if (await f.page.locator("#files-dialog").evaluate(dialog => dialog.open))
    await f.page.locator("#files-dialog .dialog-close").click();
  await f.page.keyboard.press("Control+s");
  await f.page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
  assert.equal(savedName(f), "Retained draft"); await f.switchFile(secondPath);
  await f.page.waitForFunction(path => document.querySelector("#document-path").value === path, secondPath);
  assert.deepEqual(f.errors, []);
});

test("a pending autosave never sends the old draft to a replacement project", async t => {
  const f = await fixture(t); await f.rename("Only project A");
  await f.page.evaluate(() => window.switchAutosaveProject("/project/B"));
  await f.page.waitForFunction(() => !document.querySelector(".workspace").inert);
  await new Promise(resolve => setTimeout(resolve, 1300));
  assert.equal(f.calls.some(call => call.scope === "/project/B" && call.method === "workspace.writeText" && call.content.includes("Only project A")), false);
  assert.equal(savedName(f), "First"); assert.deepEqual(f.errors, []);
});

test("the first unsaved document remains create-only and cannot replace an existing default file", async t => {
  const f = await fixture(t, { blank: true });
  const original = source("Existing default"); f.files.set("/project/A:designs/design.codesign.json", original);
  await f.rename("New draft cannot overwrite");
  await new Promise(resolve => setTimeout(resolve, 1300));
  assert.equal(f.files.get("/project/A:designs/design.codesign.json"), original);
  assert.equal(await f.page.locator("#prop-document-name").inputValue(), "New draft cannot overwrite");
  assert.deepEqual(f.errors, []);
});

test("a manually changed save path is never used by automatic editing", async t => {
  const f = await fixture(t);
  if (!await f.page.locator("#document-path").isVisible())
    await f.page.locator("#compact-actions summary").click();
  await f.page.locator("#document-path").fill("designs/manual-target.codesign.json");
  await f.page.locator("#document-path").dispatchEvent("change"); await f.rename("Explicit Save As needed");
  await new Promise(resolve => setTimeout(resolve, 1300));
  assert.equal(f.files.has("/project/A:designs/manual-target.codesign.json"), false);
  assert.equal(savedName(f), "First"); assert.deepEqual(f.errors, []);
});

test("a new draft with a manually changed path waits for explicit Save confirmation", async t => {
  const f = await fixture(t, { blank: true });
  if (!await f.page.locator("#document-path").isVisible())
    await f.page.locator("#compact-actions summary").click();
  await f.page.locator("#document-path").fill("designs/new-manual-target.codesign.json");
  await f.page.locator("#document-path").dispatchEvent("change"); await f.rename("Unconfirmed new destination");
  await new Promise(resolve => setTimeout(resolve, 1300));
  assert.equal(f.files.has("/project/A:designs/new-manual-target.codesign.json"), false);
  await f.page.keyboard.press("Control+s");
  await f.page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
  assert.equal(savedName(f, "designs/new-manual-target.codesign.json"), "Unconfirmed new destination");
  assert.deepEqual(f.errors, []);
});

test("browser-only ordinary edits automatically create the principal and survive reload", async t => {
  const f = await fixture(t, { browserOnly: true }); await f.rename("Browser autosaved draft");
  await f.page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存", undefined, { timeout: 3000 });
  await f.page.reload(); await f.page.waitForFunction(() => !document.querySelector(".workspace").inert);
  assert.equal(await f.page.locator("#prop-document-name").inputValue(), "Browser autosaved draft");
  assert.deepEqual(f.errors, []);
});

test("an old in-flight autosave receipt cannot affect a replacement project", async t => {
  const f = await fixture(t), hold = f.pauseWrite(); await f.rename("Captured project A only");
  let deadline;
  try { await Promise.race([hold.entered, new Promise((_, reject) => { deadline = setTimeout(() => reject(Error("automatic save did not reach principal write")), 3000); })]); }
  finally { clearTimeout(deadline); }
  await f.page.evaluate(() => window.switchAutosaveProject("/project/B")); hold.release();
  await f.page.waitForFunction(() => !document.querySelector(".workspace").inert);
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.equal(f.calls.some(call => call.scope === "/project/B" &&
    ((call.method === "workspace.writeText" && call.content.includes("Captured project A only")) ||
      (call.method === "workspace.readText" && call.path === initialPath))), false);
  assert.notEqual(await f.page.locator("#prop-document-name").inputValue(), "Captured project A only");
  assert.equal(savedName(f), "Captured project A only"); assert.deepEqual(f.errors, []);
});

test("undo back to the initial blank still autosaves after a first file baseline exists", async t => {
  const f = await fixture(t, { blank: true }), path = "designs/design.codesign.json";
  const originalName = await f.page.locator("#prop-document-name").inputValue();
  await f.rename("First autosaved name");
  await f.page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存", undefined, { timeout: 3000 });
  assert.equal(savedName(f, path), "First autosaved name");
  await f.page.locator(".brand").click(); await f.page.keyboard.press("Control+z");
  await f.page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存", undefined, { timeout: 3000 });
  assert.equal(savedName(f, path), originalName); assert.deepEqual(f.errors, []);
});

test("an identical competing create is never adopted as an automatic file baseline", async t => {
  const f = await fixture(t, { blank: true }), path = "designs/design.codesign.json";
  f.collideNextCreate(); await f.rename("Concurrent identical draft");
  await f.page.waitForFunction(() => /已保存|保存失败/u.test(document.querySelector("#save-state").textContent), undefined, { timeout: 3000 });
  const original = f.files.get(`/project/A:${path}`); assert.equal(JSON.parse(original).name, "Concurrent identical draft");
  await f.rename("Must not overwrite the competing creator");
  await new Promise(resolve => setTimeout(resolve, 1300));
  assert.equal(f.files.get(`/project/A:${path}`), original);
  assert.match(await f.page.locator("#save-state").textContent(), /保存失败/u); assert.deepEqual(f.errors, []);
});

async function latestRecovery(f, name) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const entry = [...f.records].find(([, value]) => value?.record && value.figmaBinding === null &&
      value.record.operations.some(operation => operation.type === "set-document" && operation.field === "name" && operation.after === name));
    if (entry) return entry;
    assert.ok(Date.now() < deadline, "the latest unsaved recovery must reach Host storage");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function pauseIncomingImage(f, path) {
  const resource = await createDesignResourcePersistencePlan({
    id: "open-asset", kind: "image", mime: "image/png",
    base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    sha256Bytes: async bytes => createHash("sha256").update(bytes).digest("hex"),
  });
  const document = JSON.parse(source("Second with resource"));
  document.resources = [resource.descriptor];
  document.pages[0].children = [{ id: "asset-node", type: "image", name: "Asset", x: 0, y: 0,
    width: 20, height: 20, strokeWidth: 0, opacity: 1, rotation: 0, cornerRadius: 0,
    fill: "#000000", stroke: "transparent", visible: true, locked: false,
    imageRef: resource.descriptor.id, objectFit: "contain" }];
  const original = serializeDesignDocument(normalizeDesignDocument(document));
  f.files.set(`/project/A:${path}`, original);
  for (const part of resource.parts) f.files.set(`/project/A:${part.path}`, part.content);
  const hold = f.pauseCall("workspace.readText", params => params.path === resource.parts[0].path);
  return { original, hold };
}

test("resident panel cannot save local typing against an unseen CLI revision while an incoming image loads", { timeout: 12000 }, async t => {
  const f = await fixture(t, { clock: true });
  const { hold, original } = await pauseIncomingImage(f, initialPath);
  const { page } = f;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await hold.entered;
  await f.rename("User changed the current design");
  hold.release();
  await repaint(page);
  await page.clock.fastForward(1500);
  await page.evaluate(() => window.codeshellPanel.call("workspace.info", {}));
  await repaint(page);
  assert.equal(savedName(f), "Second with resource", "the CLI file must not receive an edit from the previous revision");
  assert.equal(f.files.get(`/project/A:${initialPath}`), original);
  assert.equal(await page.locator("#prop-document-name").inputValue(), "User changed the current design");
  assert.equal(await page.locator('.layer-row[data-id="asset-node"]').count(), 0);
  assert.equal(f.calls.some(call => call.method === "workspace.writeText" && call.path === initialPath), false);
  assert.ok([...f.records.values()].some(value => value?.record && value.baseDocument?.name === "First"));
  page.removeAllListeners("dialog");
  page.on("dialog", dialog => dialog.type() === "beforeunload" ? dialog.accept() : dialog.dismiss());
  await page.reload({ timeout: 3500 });
  await page.waitForFunction(() => !document.querySelector(".workspace").inert);
  assert.equal(await page.locator("#prop-document-name").inputValue(), "User changed the current design");
  assert.equal(await page.locator('.layer-row[data-id="asset-node"]').count(), 0);
  assert.equal(f.files.get(`/project/A:${initialPath}`), original);
  await page.locator(".brand").click();
  await page.keyboard.press("Control+z");
  assert.equal(await page.locator("#prop-document-name").inputValue(), "First");
  assert.deepEqual(f.errors, []);
});

test("resident panel defers a slow image refresh until the inspector field has been released", { timeout: 12000 }, async t => {
  const f = await fixture(t);
  const { hold } = await pauseIncomingImage(f, initialPath);
  const { page } = f;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await hold.entered;
  const color = page.locator("#prop-canvas-background");
  await color.fill("#12");
  hold.release();
  await page.waitForFunction(() => document.querySelector("#save-state").textContent.includes("外部变更") ||
    document.querySelector('[data-id="asset-node"]'));
  assert.equal(await color.inputValue(), "#12");
  assert.equal(await page.locator("#prop-document-name").inputValue(), "First");
  await page.locator(".brand").click();
  await page.waitForFunction(() => document.querySelector('.layer-row[data-id="asset-node"]'));
  assert.equal(await page.locator("#prop-document-name").inputValue(), "Second with resource");
  assert.deepEqual(f.errors, []);
});

test("finishing a resource load never deletes edits made while opening the file", { timeout: 12000 }, async t => {
  const f = await fixture(t);
  const { hold, original } = await pauseIncomingImage(f, secondPath);
  await f.switchFile(secondPath); await hold.entered; await f.page.keyboard.press("Escape");
  f.denyWrites(); await f.rename("Newer edit while resources load");
  await f.page.waitForFunction(() => /自动保存失败/u.test(document.querySelector("#save-state").textContent), undefined, { timeout: 3000 });
  const [key, recovery] = await latestRecovery(f, "Newer edit while resources load");
  const expected = structuredClone(recovery); hold.release();
  await f.page.waitForFunction(() => !document.querySelector("#files-list").hasAttribute("aria-busy"));
  assert.deepEqual(f.records.get(key), expected, "completion must retain the newer unsaved recovery journal");
  assert.equal(await f.page.locator("#document-path").inputValue(), secondPath);
  assert.equal(await f.page.locator("#prop-document-name").inputValue(), "Newer edit while resources load");
  assert.equal(f.files.get(`/project/A:${secondPath}`), original); assert.deepEqual(f.errors, []);
});

test("a late open receipt cannot clear the replacement document's recovery journal", { timeout: 12000 }, async t => {
  const f = await fixture(t);
  const hold = f.pauseCall("storage.set", params => params.key.startsWith("lastPath."));
  await f.switchFile(secondPath); await hold.entered;
  f.denyWrites(); await f.page.locator("#new-document").click(); await f.rename("Replacement draft after open");
  await f.page.waitForFunction(() => /自动保存失败/u.test(document.querySelector("#save-state").textContent), undefined, { timeout: 3000 });
  const [key, recovery] = await latestRecovery(f, "Replacement draft after open");
  const expected = structuredClone(recovery); hold.release();
  await f.page.waitForFunction(() => !document.querySelector("#files-list").hasAttribute("aria-busy"));
  assert.deepEqual(f.records.get(key), expected, "the older open must not clear a replacement document's draft");
  assert.equal(await f.page.locator("#document-path").inputValue(), "designs/untitled.codesign.json");
  assert.equal(await f.page.locator("#prop-document-name").inputValue(), "Replacement draft after open");
  assert.match(await f.page.locator("#save-state").textContent(), /自动保存失败/u); assert.deepEqual(f.errors, []);
});

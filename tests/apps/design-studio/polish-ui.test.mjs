import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { launchCanvasBrowser, canvasCsp, canvasContentType, observeCanvasPage, assertCanvasClean,
  waitForCanvas, canvasFrames, canvasNode, canvasNodes, waitCanvasText, clickCanvasNode, canvasSceneDigest } from "./canvas-ui-fixture.mjs";
import { normalizeDesignDocument, serializeDesignDocument } from "../../../apps/design-studio/app/document.mjs";
import { createDesignIndexPersistencePlan } from "../../../apps/design-studio/app/document-index.mjs";

async function toolbarAction(page, selector) {
  if (await page.locator("#compact-actions").getAttribute("open") === null) {
    await page.locator("#compact-actions summary").click();
  }
  await page.locator(selector).click();
}

const root = resolve(fileURLToPath(new URL("../../../apps/design-studio/app/", import.meta.url)));
const manifest = JSON.parse(await readFile(new URL("../../../apps/design-studio/.codeshell-panel/panel.json", import.meta.url)));
const path = "designs/polish.codesign.json";
const hash = value => `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;

function source(scope, imported = false, largeLayers = false) {
  const node = (id, type, name, x, y, width, height, extra = {}) => ({
    id, type, name, x, y, width, height, fill: "#333333", stroke: "transparent",
    strokeWidth: 0, opacity: 1, rotation: 0, cornerRadius: 0, visible: true, locked: false, ...extra,
  });
  return serializeDesignDocument(normalizeDesignDocument({ format: "codeshell.design", version: 3,
    name: `${scope} design`, canvas: { width: 800, height: 600, background: "#ffffff" },
    tokens: { colors: [] }, resources: [], activePageId: "page-1", pages: [
      { id: "page-1", name: "Home", children: [node("card", "frame", "Card", 100, 100, 500, 300, {
        fill: "#ffffff", layout: "none", gap: 16, padding: 24, alignItems: "start", justifyContent: "start",
        gridColumns: 2, clipContent: false, children: [
          node("heading", "text", "Heading", 140, 140, 200, 50, { text: `${scope} heading`,
            fontSize: 24, fontWeight: 600, lineHeight: 1.2, textAlign: "left",
            textSource: imported ? `${scope} complete imported heading` : `${scope} heading`,
            ...(imported ? { textOverflow: "ellipsis" } : {}),
            textMeasurement: "browser", textFlowWidth: 200 }),
          node("body", "text", "Body", 140, 220, 180, 40, { text: "Body copy", fontSize: 16,
            fontWeight: 400, lineHeight: 1.2, textAlign: "left" }),
        ],
      }), ...(largeLayers ? [node("bulk-root", "frame", "Bulk root", 100, 100, 500, 300, {
        fill: "#ffffff", layout: "none", gap: 0, padding: 0, alignItems: "start",
        justifyContent: "start", gridColumns: 1, clipContent: false,
        children: Array.from({ length: 996 }, (_, index) =>
          node(`bulk-${index}`, "rectangle", `Bulk ${index}`, 110, 110, 10, 10,
            index === 0 ? { notes: "Search-only note · 结算按钮" } : {})),
      })] : [])] }, { id: "page-2", name: "Details", children: [] },
    ],
  }));
}

async function fixture(t, { mobile = false, agent = true, imported = false, indexed = false, largeLayers = false } = {}) {
  const browser = await launchCanvasBrowser();
  const context = await browser.newContext({ viewport: { width: mobile ? 390 : 1280, height: 844 },
    hasTouch: mobile, isMobile: mobile });
  const page = await context.newPage(), calls = [], records = new Map(), errors = [], pauses = new Map();
  page.setDefaultTimeout(4000);
  const files = new Map(["A", "B"].map(scope => [`${scope}:${path}`, source(scope, imported, largeLayers)]));
  if (indexed) for (const scope of ["A", "B"]) {
    const raw = JSON.parse(source(scope, imported, largeLayers));
    raw.pages.push(...Array.from({ length: 10 }, (_, i) => ({ id: `page-${i + 3}`, name: `Page ${i + 3}`, children: [] })));
    const plan = await createDesignIndexPersistencePlan({ document: normalizeDesignDocument(raw),
      sha256: async value => createHash("sha256").update(value).digest("hex") });
    files.set(`${scope}:${path}`, plan.primarySource);
    for (const part of plan.parts) files.set(`${scope}:${part.path}`, part.content);
  }
  page.on("pageerror", error => errors.push(error.message));
  await observeCanvasPage(page);
  t.after(async () => { try { await assertCanvasClean(page); } finally { await browser.close(); } });
  await context.route("**/*", async route => {
    const url = new URL(route.request().url()), file = resolve(root, `.${url.pathname}`);
    if (url.origin !== "https://panel.test" || !file.startsWith(root + sep)) return route.abort();
    try { await route.fulfill({ body: await readFile(file), contentType: canvasContentType(file), headers: { "Content-Security-Policy": canvasCsp } }); } catch { await route.fulfill({ status: 404, body: "missing" }); }
  });
  await page.exposeFunction("hostBridge", async (scope, method, params = {}) => {
    calls.push({ scope, method, ...structuredClone(params) });
    const key = `${scope}:${params.key}`;
    const snapshot = () => ({ exists: records.has(key), value: records.get(key) ?? null,
      revision: records.has(key) ? hash(records.get(key)) : null });
    let result;
    if (method === "workspace.info") result = { cwd: "/workspace", name: scope };
    else if (method === "workspace.list") result = { entries: [], truncated: false };
    else if (method === "workspace.readText") {
      const content = files.get(`${scope}:${params.path}`);
      if (content === undefined) throw Error("file missing");
      result = { content, modifiedAt: 1, revision: hash(content) };
    } else if (method === "workspace.writeText") {
      const file = `${scope}:${params.path}`, previous = files.get(file);
      if (params.expectedModifiedAt === null && previous !== undefined) throw Error("file exists");
      if (params.expectedRevision && params.expectedRevision !== hash(previous)) throw Error("changed since read");
      files.set(file, params.content);
      result = { modifiedAt: 1, revision: hash(params.content) };
    } else if (method === "storage.get") result = params.key.startsWith("lastPath.")
      ? { workspaceRoot: "/workspace", path } : records.get(key) ?? null;
    else if (method === "storage.set") { records.set(key, structuredClone(params.value)); result = null; }
    else if (method === "storage.delete") { records.delete(key); result = null; }
    else if (method === "storage.getSnapshot") result = snapshot();
    else if (method === "storage.compareAndSet") {
      if (params.expectedRevision !== snapshot().revision) result = { updated: false, snapshot: snapshot() };
      else {
        if (params.remove) records.delete(key); else records.set(key, structuredClone(params.value));
        result = { updated: true, snapshot: snapshot() };
      }
    } else if (method === "agent.submitPrompt") result = { accepted: true };
    else throw Error(`Unsupported ${method}`);
    const pause = pauses.get(`${scope}:${method}`);
    if (pause) { pauses.delete(`${scope}:${method}`); pause.enter(); await pause.gate; }
    return result;
  });
  await page.addInitScript(({ permissions, agent }) => {
    let listener, scope = "A";
    const context = { trusted: true, busy: false, capabilities: { packageAssets: { wasm: true, fetch: "package" } },
      ...(permissions.includes("context.workspace") ? { cwd: "/workspace" } : {}),
      ...(permissions.includes("context.session") ? { sessionId: "A" } : {}),
      availableMethods: ["workspace.info", "workspace.list", "workspace.readText", "workspace.writeText",
        "storage.get", "storage.set", "storage.delete", "storage.getSnapshot", "storage.compareAndSet",
        ...(agent ? ["agent.submitPrompt"] : [])],
    };
    window.tools = {};
    window.codeshellPanel = {
      getContext: async () => ({ ...context }),
      on(name, callback) { if (name === "context.changed") listener = callback; },
      registerTool(name, callback) { window.tools[name] = callback; },
      call: (method, params) => window.hostBridge(scope, method, params),
    };
    window.switchProject = target => { scope = target; context.sessionId = target; listener?.({ ...context }); };
  }, { permissions: manifest.permissions, agent });
  await page.goto("https://panel.test/index.html");
  try {
    await waitCanvasText(page, "heading", "A heading");
    await waitForCanvas(page);
  } catch (error) {
    error.message += `\nErrors: ${JSON.stringify(errors)}; status: ${await page.locator("#toast").textContent()}; calls: ${JSON.stringify(calls.slice(-5))}`;
    throw error;
  }
  const read = () => page.evaluate(() => window.tools.get_design_context({}));
  const select = async id => {
    if (mobile) { await page.locator("#toggle-layers").tap(); await page.waitForFunction(() => document.querySelector(".workspace").classList.contains("layers-open")); }
    await page.locator(`.layer-row[data-id="${id}"]`).click();
    if (mobile) { await page.locator("#toggle-inspector").tap(); await page.waitForFunction(() => document.querySelector(".workspace").classList.contains("inspector-open")); }
  };
  return { page, calls, files, records, errors, read, select, pause(method, scope = "A") {
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
    pauses.set(`${scope}:${method}`, { enter, gate }); t.after(release);
    return { entered, release };
  } };
}

test("1000-layer list preserves stack order, folded search, keyboard selection and ancestor visibility", async t => {
  const f = await fixture(t, { largeLayers: true });
  const rows = () => f.page.locator("#layers-list .layer-row");
  const row = id => f.page.locator(`#layers-list .layer-row[data-id="${id}"]`);
  const ids = () => rows().evaluateAll(elements => elements.map(element => element.dataset.id));
  assert.equal(await rows().count(), 1000);
  const order = await ids();
  assert.deepEqual(order.slice(0, 3), ["bulk-root", "bulk-995", "bulk-994"]);
  assert.deepEqual(order.slice(-3), ["card", "body", "heading"]);
  assert.equal(await row("bulk-root").locator(".layer-disclosure").isEnabled(), true);
  assert.equal(await row("bulk-995").locator(".layer-disclosure").isDisabled(), true);
  assert.equal(await row("bulk-0").evaluate(element => element.style.getPropertyValue("--layer-depth")), "1");
  await row("bulk-root").locator(".layer-disclosure").click();
  assert.deepEqual(await ids(), ["bulk-root", "card", "body", "heading"]);
  await f.page.locator("#layer-filter").fill("search-only NOTE");
  assert.deepEqual(await ids(), ["bulk-0"]);
  await f.page.locator("#layer-filter").fill("BULK-995");
  assert.deepEqual(await ids(), ["bulk-995"]);
  await f.page.locator("#layer-filter").fill("");
  assert.deepEqual(await ids(), ["bulk-root", "card", "body", "heading"]);
  assert.equal(await row("bulk-root").locator(".layer-disclosure").getAttribute("aria-expanded"), "false");
  await row("bulk-root").click();
  await row("bulk-root").press("ArrowDown");
  assert.equal(await row("card").getAttribute("aria-selected"), "true");
  await row("card").press("ArrowLeft");
  assert.deepEqual(await ids(), ["bulk-root", "card"]);
  await row("card").press("ArrowRight");
  assert.deepEqual(await ids(), ["bulk-root", "card", "body", "heading"]);
  await row("card").press("End");
  assert.equal(await row("heading").getAttribute("aria-selected"), "true");
  await row("heading").press("ArrowUp");
  assert.equal(await row("body").getAttribute("aria-selected"), "true");
  await row("heading").click({ modifiers: ["Shift"] });
  assert.equal(await f.page.locator('#layers-list .layer-row[aria-selected="true"]').count(), 2);
  await row("card").locator(".layer-visibility").click();
  for (const id of ["card", "body", "heading"])
    assert.equal(await row(id).getAttribute("data-hidden"), "true");
  await row("card").locator(".layer-visibility").click();
  for (const id of ["card", "body", "heading"])
    assert.equal(await row(id).getAttribute("data-hidden"), "false");
  await row("body").press("v");
  assert.equal(await row("body").getAttribute("data-hidden"), "true");
  assert.equal(await row("heading").getAttribute("data-hidden"), "false");
  await row("body").press("Home");
  assert.equal(await row("bulk-root").getAttribute("aria-selected"), "true");
  assert.equal(await row("bulk-root").getAttribute("tabindex"), "0");
  assert.deepEqual(f.errors, []);
});

test("inline canvas text commits once, cancels without changing the document, and clears stale measured text", async t => {
  const f = await fixture(t), editor = f.page.locator("#inline-text-editor");
  const beforePixels = await canvasSceneDigest(f.page);
  await clickCanvasNode(f.page, "heading", { double: true });
  await editor.fill("Updated\nheading");
  await editor.press("Control+Enter");
  assert.equal(await editor.isVisible(), false);
  assert.equal((await canvasNode(f.page, "heading")).text, "Updated\nheading");
  await f.page.locator("#stage").press("Escape");
  assert.notEqual(await canvasSceneDigest(f.page), beforePixels, "committed text changes actual GPU pixels");
  await f.page.locator("#stage").press("Control+z");
  assert.equal((await canvasNode(f.page, "heading")).text, "A heading");
  await f.page.locator("#stage").press("Control+Shift+z");
  await clickCanvasNode(f.page, "heading", { double: true });
  await editor.fill("Discard this"); await editor.press("Escape");
  assert.equal((await canvasNode(f.page, "heading")).text, "Updated\nheading");
  await toolbarAction(f.page, "#save");
  await f.page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
  const saved = normalizeDesignDocument(JSON.parse(f.files.get(`A:${path}`))).nodes.find(node => node.id === "heading");
  assert.equal(saved.text, "Updated\nheading"); assert.equal(saved.textSource, saved.text);
  assert.equal(saved.textMeasurement, undefined); assert.equal(saved.textFlowWidth, undefined);
  assert.deepEqual(f.errors, []);
});

test("saving during an inline edit flushes the buffer and a later project switch preserves only the old scoped draft", async t => {
  const f = await fixture(t), editor = f.page.locator("#inline-text-editor");
  await clickCanvasNode(f.page, "heading", { double: true }); await editor.fill("Saved from editor");
  await editor.press("Control+s");
  await f.page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
  assert.match(f.files.get(`A:${path}`), /Saved from editor/);
  await clickCanvasNode(f.page, "heading", { double: true }); await editor.fill("A unsaved buffer");
  const before = f.calls.length;
  await f.page.evaluate(() => window.switchProject("B"));
  await waitCanvasText(f.page, "heading", "B heading");
  await waitForCanvas(f.page);
  assert.equal(await editor.isVisible(), false);
  const downloading = f.page.waitForEvent("download");
  await f.page.locator("#recovery-backup").click();
  const draftBackup = await readFile(await (await downloading).path(), "utf8");
  assert.match(draftBackup, /A unsaved buffer/);
  assert.equal(f.calls.slice(before).filter(call => call.method === "workspace.writeText").length, 0);
  assert.doesNotMatch(f.files.get(`B:${path}`), /A unsaved/);
  assert.deepEqual(f.errors, []);
});

test("editing imported ellipsis uses the complete source and clearing it remains a valid saved text node", async t => {
  const f = await fixture(t, { imported: true }); await f.select("heading");
  assert.equal(await f.page.locator("#prop-text").inputValue(), "A complete imported heading");
  const editor = f.page.locator("#inline-text-editor"); await f.page.locator("#edit-text-selection").click();
  assert.equal(await editor.inputValue(), "A complete imported heading");
  await editor.fill("A complete imported heading!"); await editor.press("Control+Enter");
  assert.equal((await canvasNode(f.page, "heading")).text, "A complete imported heading!");
  await f.page.locator("#edit-text-selection").click(); await editor.fill(""); await editor.press("Control+Enter");
  await toolbarAction(f.page, "#save"); await f.page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
  const saved = normalizeDesignDocument(JSON.parse(f.files.get(`A:${path}`))).nodes.find(node => node.id === "heading");
  assert.equal(saved.text, ""); assert.equal(saved.textOverflow, undefined);
  assert.deepEqual(f.errors, []);
});

test("layer comments save before submitting stable target context and the exact display text", async t => {
  const f = await fixture(t);
  await f.page.keyboard.press("c");
  await clickCanvasNode(f.page, "heading");
  assert.match(await f.page.locator("#element-comment-target").textContent(), /Card \/ Heading.*heading/);
  const comment = f.page.locator("#element-comment-request");
  await comment.fill("候选");
  await comment.dispatchEvent("keydown", { key: "Enter", code: "Enter", ctrlKey: true, keyCode: 229 });
  assert.equal(await f.page.locator("#submit-element-comment").isDisabled(), false);
  assert.equal(f.calls.some(call => ["workspace.writeText", "agent.submitPrompt"].includes(call.method)), false);
  await comment.fill("让标题更突出");
  await comment.press("Control+Enter");
  await f.page.waitForFunction(() => !document.querySelector("#element-comment").open);
  assert.equal(f.calls.filter(call => call.method === "agent.submitPrompt").length, 1);
  const submitted = f.calls.find(call => call.method === "agent.submitPrompt");
  assert.ok(submitted); assert.equal(submitted.displayText, "让标题更突出");
  assert.match(submitted.prompt, /Home \(page-1\)/); assert.match(submitted.prompt, /"id": "heading"/);
  assert.match(submitted.prompt, /Card \/ Heading/); assert.match(submitted.prompt, /"x": 140/);
  assert.match(submitted.prompt, /"text": "A heading"/);
  assert.ok(f.calls.findIndex(call => call.method === "workspace.writeText") < f.calls.indexOf(submitted));
  assert.equal(await f.page.locator('[data-tool="select"]').getAttribute("aria-pressed"), "true");
  assert.deepEqual(f.errors, []);
});

test("a comment awaiting save never submits to a replacement project with the same cwd and node IDs", async t => {
  const f = await fixture(t); await f.select("heading");
  await f.page.locator("#comment-selection").click(); await f.page.locator("#element-comment-request").fill("Only project A");
  const pause = f.pause("workspace.writeText"); await f.page.locator("#submit-element-comment").click(); await pause.entered;
  await f.page.evaluate(() => window.switchProject("B"));
  await waitCanvasText(f.page, "heading", "B heading");
  await waitForCanvas(f.page);
  pause.release(); await f.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(f.calls.filter(call => call.method === "agent.submitPrompt").length, 0);
  assert.equal(await f.page.locator("#element-comment").isVisible(), false);
  assert.deepEqual(f.errors, []);
});

test("an edited indexed design can save and submit its layer comment without confusing persistence metadata with edits", async t => {
  const f = await fixture(t, { indexed: true }); await f.select("heading");
  await f.page.locator("#prop-text").fill("Indexed edited heading");
  await f.page.locator("#comment-selection").click(); await f.page.locator("#element-comment-request").fill("Review saved indexed heading");
  await f.page.locator("#submit-element-comment").click();
  await f.page.waitForFunction(() => !document.querySelector("#element-comment").open);
  assert.match(f.calls.find(call => call.method === "agent.submitPrompt").prompt, /Indexed edited heading/);
  assert.equal((await f.page.evaluate(() => window.tools.get_design_metadata())).storageMode, "indexed");
  assert.deepEqual(f.errors, []);
});

test("starting a lazy page switch cancels the old comment even before the new page finishes loading", async t => {
  const f = await fixture(t, { indexed: true }); await f.select("heading");
  await f.page.locator("#comment-selection").click(); await f.page.locator("#element-comment-request").fill("Old page request");
  const saving = f.pause("workspace.writeText"); await f.page.locator("#submit-element-comment").click(); await saving.entered;
  await f.page.keyboard.press("Escape");
  const loading = f.pause("workspace.readText");
  await f.page.locator(".sidebar-page").filter({ hasText: "Page 12" }).click(); await loading.entered;
  saving.release(); await f.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(f.calls.filter(call => call.method === "agent.submitPrompt").length, 0);
  loading.release(); await f.page.waitForFunction(() => document.querySelector("#active-page").value === "page-12");
  assert.equal(f.calls.filter(call => call.method === "agent.submitPrompt").length, 0);
  assert.deepEqual(f.errors, []);
});

test("editing while a comment save is pending keeps the newer design dirty and cancels its outdated prompt", async t => {
  const f = await fixture(t); await f.select("heading");
  await f.page.locator("#comment-selection").click(); await f.page.locator("#element-comment-request").fill("Review old snapshot");
  const saving = f.pause("workspace.writeText"); await f.page.locator("#submit-element-comment").click(); await saving.entered;
  await f.page.keyboard.press("Escape"); await f.page.locator("#prop-text").fill("Newer heading during save");
  saving.release(); await f.page.waitForFunction(() => !document.querySelector("#submit-element-comment").disabled);
  assert.equal(f.calls.filter(call => call.method === "agent.submitPrompt").length, 0);
  assert.equal((await f.page.evaluate(() => window.tools.get_design_metadata())).dirty, true);
  assert.equal((await canvasNode(f.page, "heading")).text, "Newer heading during save");
  assert.doesNotMatch(f.files.get(`A:${path}`), /Newer heading/);
  assert.deepEqual(f.errors, []);
});

test("Agent handoff captures the current selection and can explicitly target the entire design", async t => {
  const f = await fixture(t); await f.select("card");
  await f.page.locator("#open-ai").click();
  assert.match(await f.page.locator("#ai-target-context").textContent(), /Card.*card/);
  await f.page.locator("#ai-request").fill("检查卡片布局"); await f.page.locator("#submit-ai").click();
  await f.page.waitForFunction(() => !document.querySelector("#ai-dialog").open);
  assert.match(f.calls.find(call => call.method === "agent.submitPrompt").prompt, /"layout": "none"/);
  await f.page.locator("#open-ai").click(); await f.page.locator("#clear-ai-target").click();
  assert.equal(await f.page.locator("#ai-target-context").isVisible(), false);
  await f.page.locator("#ai-request").fill("检查整个设计"); await f.page.locator("#submit-ai").click();
  await f.page.waitForFunction(() => !document.querySelector("#ai-dialog").open);
  assert.doesNotMatch(f.calls.filter(call => call.method === "agent.submitPrompt").at(-1).prompt, /"id": "card"/);
  assert.deepEqual(f.errors, []);
});

for (const replacement of ["comment", "agent"]) {
  test(`a delayed comment receipt preserves a newly opened ${replacement} draft in the same design`, async t => {
    const f = await fixture(t); await f.select("heading");
    await f.page.locator("#comment-selection").click(); await f.page.locator("#element-comment-request").fill("Original request");
    const pause = f.pause("agent.submitPrompt"); await f.page.locator("#submit-element-comment").click(); await pause.entered;
    await f.page.keyboard.press("Escape"); await f.select("body");
    if (replacement === "comment") {
      await f.page.locator("#comment-selection").click(); await f.page.locator("#element-comment-request").fill("New comment draft");
    } else {
      await f.page.locator("#open-ai").click(); await f.page.locator("#ai-request").fill("New Agent draft");
    }
    pause.release();
    const dialog = replacement === "comment" ? "#element-comment" : "#ai-dialog";
    const button = replacement === "comment" ? "#submit-element-comment" : "#submit-ai";
    await f.page.waitForFunction(selector => !document.querySelector(selector).disabled, button);
    assert.equal(await f.page.locator(dialog).isVisible(), true);
    assert.equal(await f.page.locator(replacement === "comment" ? "#element-comment-request" : "#ai-request").inputValue(),
      replacement === "comment" ? "New comment draft" : "New Agent draft");
    assert.match(await f.page.locator(replacement === "comment" ? "#element-comment-target" : "#ai-target-context").textContent(), /Body.*body/);
    assert.equal(f.calls.filter(call => call.method === "agent.submitPrompt").length, 1);
    assert.deepEqual(f.errors, []);
  });
}

test("text creation opens inline input and Enter edits a selected text without changing the existing touch flow", async t => {
  const f = await fixture(t); await f.page.locator('[data-tool="text"]').click();
  const canvas = await f.page.locator("#stage").boundingBox();
  await f.page.mouse.click(canvas.x + canvas.width - 40, canvas.y + canvas.height - 80);
  const editor = f.page.locator("#inline-text-editor"); await editor.fill("Created text"); await editor.press("Control+Enter");
  assert.equal((await canvasNodes(f.page)).filter(node => node.type === "text" && node.text === "Created text").length, 1);
  await f.select("heading"); await f.page.locator("#stage").focus(); await f.page.keyboard.press("Enter");
  assert.equal(await editor.inputValue(), "A heading"); await editor.press("Escape");
  assert.equal((await canvasNode(f.page, "heading")).text, "A heading");
  assert.deepEqual(f.errors, []);
});

test("the visual layout controls use the existing model, support undo and stay disabled on locked containers", async t => {
  const f = await fixture(t); await f.select("card");
  await f.page.locator('[data-layout-direction="horizontal"]').click();
  assert.equal(await f.page.locator("#layout-status-chip").textContent(), "水平");
  await f.page.locator('[data-layout-align="center:end"]').click();
  await f.page.locator("#layout-space-between").click();
  await toolbarAction(f.page, "#save"); await f.page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
  let model = normalizeDesignDocument(JSON.parse(f.files.get(`A:${path}`))), card = model.nodes.find(node => node.id === "card");
  assert.equal(card.layout, "horizontal"); assert.equal(card.justifyContent, "space-between"); assert.equal(card.alignItems, "end");
  assert.equal(model.nodes.find(node => node.id === "body").x, card.x + card.width - card.padding - 180);
  await f.page.locator("#stage").press("Control+z");
  assert.equal(await f.page.locator('[data-layout-align="center:end"]').getAttribute("aria-pressed"), "true");
  await f.page.locator("#toggle-lock").click();
  assert.equal(await f.page.locator('[data-layout-direction="vertical"]').isDisabled(), true);
  assert.equal(await f.page.locator('[data-layout-align="center:center"]').isDisabled(), true);
  assert.deepEqual(f.errors, []);
});

test("mobile text editing and comments remain reachable without overflow or a second custom select runtime", async t => {
  const f = await fixture(t, { mobile: true, agent: false }); await f.select("heading");
  await f.page.locator("#edit-text-selection").tap();
  const editor = f.page.locator("#inline-text-editor"); await editor.fill("Touch edit"); await editor.press("Control+Enter");
  assert.equal((await canvasNode(f.page, "heading")).text, "Touch edit");
  await f.page.locator("#toggle-inspector").tap();
  await f.page.locator("#comment-selection").tap();
  assert.equal(await f.page.locator("#element-comment").isVisible(), true);
  assert.equal(await f.page.locator("#submit-element-comment").isDisabled(), true);
  assert.match(await f.page.locator(".comment-context").textContent(), /未连接/);
  assert.equal(await f.page.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.equal(await f.page.locator("#element-comment").evaluate(element => element.scrollWidth <= element.clientWidth), true);
  assert.equal(await f.page.locator('script[src="./panel-select.js"]').count(), 1);
  assert.equal(f.calls.filter(call => call.method === "agent.submitPrompt").length, 0);
  assert.deepEqual(f.errors, []);
});

test("pixel line-height inspector edits retain units through font changes, undo, duplicate and reopen", async t => {
  const f = await fixture(t); await f.select("body");
  await f.page.locator("#prop-line-height").fill("1.25"); await f.page.locator("#prop-line-height").press("Tab");
  await f.page.locator("#prop-line-height-unit").selectOption("pixels");
  let body = await canvasNode(f.page, "body"); assert.equal(body.lineHeight, 20); assert.equal(body.lineHeightUnit, "pixels");
  assert.equal(await f.page.locator("#prop-line-height").getAttribute("max"), "720");
  await f.page.locator("#prop-font-size").fill("24"); await f.page.locator("#prop-font-size").press("Tab");
  body = await canvasNode(f.page, "body"); assert.equal(body.fontSize, 24); assert.equal(body.lineHeight, 20); assert.equal(body.lineHeightUnit, "pixels");
  await f.page.locator("#stage").press("Control+z");
  body = await canvasNode(f.page, "body"); assert.equal(body.fontSize, 16); assert.equal(body.lineHeight, 20); assert.equal(body.lineHeightUnit, "pixels");
  await f.page.locator("#duplicate-layer").click();
  const duplicate = (await canvasNodes(f.page)).find(node => node.id !== "body" && node.name === "Body 副本");
  assert(duplicate); assert.equal(duplicate.lineHeightUnit, "pixels"); assert.equal(duplicate.lineHeight, 20);
  await toolbarAction(f.page, "#save"); await f.page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存");
  await f.page.reload(); await waitForCanvas(f.page); await f.select(duplicate.id);
  const reopened = await canvasNode(f.page, duplicate.id); assert.equal(reopened.lineHeight, 20); assert.equal(reopened.lineHeightUnit, "pixels");
  assert.equal(await f.page.locator("#prop-line-height-unit").inputValue(), "pixels");
  assert.equal(await f.page.locator("#prop-line-height").inputValue(), "20");
  await f.page.locator("#prop-line-height-unit").selectOption("ratio");
  const relative = await canvasNode(f.page, duplicate.id); assert.equal(relative.lineHeight, 1.25); assert.equal(relative.lineHeightUnit, undefined);
  assert.equal(await f.page.locator("#prop-line-height").getAttribute("max"), "3");
  assert.deepEqual(f.errors, []);
});

const layerRow = (page, id) => page.locator(`#layers-list .layer-row[data-id="${id}"]`);
const focusedLayer = (page) => page.evaluate(() => document.activeElement?.dataset.id);

test("layer browser keeps focus across clicks and rapid arrow navigation without nudging canvas objects", async t => {
  const f = await fixture(t);
  const { page } = f;
  const initial = await canvasNodes(page);
  await layerRow(page, "card").click();
  assert.equal(await focusedLayer(page), "card");
  await page.keyboard.press("ArrowRight");
  assert.equal(await focusedLayer(page), "body");
  await page.keyboard.press("ArrowDown");
  assert.equal(await focusedLayer(page), "heading");
  await page.keyboard.press("ArrowRight");
  assert.equal(await focusedLayer(page), "heading");
  await page.keyboard.press("Control+ArrowDown");
  assert.equal(await focusedLayer(page), "heading");
  await page.keyboard.press("ArrowLeft");
  assert.equal(await focusedLayer(page), "card");
  await page.keyboard.press("ArrowLeft");
  assert.equal(await layerRow(page, "body").count(), 0);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  assert.equal(await focusedLayer(page), "heading");
  await page.keyboard.press("Alt+ArrowUp");
  assert.equal(await focusedLayer(page), "heading");
  assert.equal(await page.locator("#layers-list .layer-row").nth(1).getAttribute("data-id"), "heading");
  await page.keyboard.press("Alt+ArrowDown");
  assert.deepEqual(await canvasNodes(page), initial);
  assert.deepEqual(f.errors, []);
});

test("layer browser search preserves fold state, opens a result by keyboard and clears on project change", async t => {
  const f = await fixture(t);
  const { page } = f;
  const filter = page.locator("#layer-filter");
  const disclosure = layerRow(page, "card").locator(".layer-disclosure");
  await disclosure.click();
  await filter.fill("a");
  assert.equal(await disclosure.isEnabled(), false);
  await filter.press("Escape");
  assert.equal(await filter.inputValue(), "");
  assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
  await filter.fill("heading");
  await filter.press("ArrowDown");
  assert.equal(await focusedLayer(page), "heading");
  await page.keyboard.press("Escape");
  assert.equal(await filter.inputValue(), "");
  assert.equal(await disclosure.getAttribute("aria-expanded"), "true");
  assert.equal(await focusedLayer(page), "heading");
  await filter.fill("some-private-name");
  assert.equal(await page.locator("#layers-list .layer-row").count(), 0);
  await page.evaluate(() => window.switchProject("B"));
  await waitCanvasText(page, "heading", "B heading");
  assert.equal(await filter.inputValue(), "");
  assert.equal(await page.locator("#layers-list .layer-row").count(), 3);
  assert.deepEqual(f.errors, []);
});

test("layer browser touch scroll keeps the filter visible and explicit controls reorder just one sibling", async t => {
  const f = await fixture(t, { largeLayers: true, mobile: true });
  const { page } = f;
  await page.locator("#toggle-layers").tap();
  // The compatibility click opens a drawer over a touch-action:none canvas.
  // Give Chromium a frame to publish its new hit targets before the first swipe.
  await page.waitForFunction(() => document.querySelector(".workspace").classList.contains("layers-open"));
  await canvasFrames(page);
  const list = page.locator("#layers-list");
  const box = await list.boundingBox();
  const start = { x: box.x + box.width / 2, y: box.y + box.height * 0.8 };
  const gesture = await list.evaluateHandle((el, { x, y }) => {
    const target = document.elementFromPoint(x, y);
    if (!el.contains(target)) throw Error("Layer swipe is covered by " + target?.outerHTML.slice(0, 150));
    const state = { ended: false };
    el.addEventListener("scrollend", () => { state.ended = true; }, { once: true });
    return state;
  }, start);
  const cdp = await page.context().newCDPSession(page);
  // On Linux headless Chromium synthesizeScrollGesture can emit pointer moves
  // without any touchmove, even on a plain overflow:auto element. Drive one
  // finger through the same 220px swipe, slowing down before release.
  const touch = (type, offset = 0) => cdp.send("Input.dispatchTouchEvent", {
    type, touchPoints: type === "touchEnd" ? [] : [{ id: 1, x: start.x, y: start.y - offset }],
  });
  const frameTime = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  const distance = 220, duration = distance / 500 * 1000;
  await touch("touchStart");
  const first = await frameTime();
  let progress = 0;
  while (progress < 1) {
    progress = Math.min(1, ((await frameTime()) - first) / duration);
    await touch("touchMove", distance * (1 - (1 - progress) ** 2));
  }
  await touch("touchEnd");
  await page.waitForFunction(state => state.ended, gesture);
  assert.ok(await list.evaluate(el => el.scrollTop > 100));
  assert.equal(await page.locator("#layer-filter").isVisible(), true);
  await layerRow(page, "bulk-980").tap();
  const up = page.getByRole("button", { name: "上移所选图层", exact: true });
  const down = page.getByRole("button", { name: "下移所选图层", exact: true });
  assert.equal(await up.isVisible(), true);
  assert.ok((await up.boundingBox()).height >= 44);
  await up.tap();
  await page.waitForFunction(() => document.querySelector('[data-id="bulk-980"]').nextElementSibling?.dataset.id === "bulk-981");
  await down.tap();
  await page.waitForFunction(() => document.querySelector('[data-id="bulk-980"]').previousElementSibling?.dataset.id === "bulk-981");
  await page.locator("#layer-filter").fill("bulk-980");
  assert.equal(await up.isDisabled(), true);
  assert.equal(await down.isDisabled(), true);
  assert.deepEqual(f.errors, []);
});

test("layer browser opens with the filter tappable on a short screen and locates a Chinese search result", async t => {
  const f = await fixture(t, { mobile: true, largeLayers: true });
  const { page } = f;
  await page.setViewportSize({ width: 320, height: 320 });
  await page.locator("#toggle-layers").tap();
  const filter = page.locator("#layer-filter");
  const up = page.locator("#move-layer-up"), down = page.locator("#move-layer-down");
  // Check the very first touch. Locator.tap() alone could wait for an overlay to expire.
  const box = await filter.boundingBox();
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  assert.equal(await page.evaluate(() => document.activeElement.id), "layer-filter");
  await page.keyboard.insertText("结算");
  assert.equal(await page.locator("#layers-list .layer-row").count(), 1);
  await layerRow(page, "bulk-0").tap();
  assert.equal(await up.isDisabled(), true);
  assert.equal(await down.isDisabled(), true);
  await page.locator("#locate-layer").tap();
  assert.equal(await filter.inputValue(), "");
  const selected = layerRow(page, "bulk-0");
  assert.equal(await selected.getAttribute("aria-selected"), "true");
  assert.equal(await selected.evaluate(row => {
    const list = row.parentElement.getBoundingClientRect(), item = row.getBoundingClientRect();
    return item.top >= list.top && item.bottom <= list.bottom;
  }), true);
  assert.equal(await down.isDisabled(), true);
  await up.tap();
  assert.equal(await selected.evaluate(row => row.nextElementSibling?.dataset.id), "bulk-1");
  await down.tap();
  assert.equal(await selected.evaluate(row => row.previousElementSibling?.dataset.id), "bulk-1");
  assert.deepEqual(f.errors, []);
});

test("layer browser leaves room for touch targets on a short landscape display with many pages", async t => {
  const f = await fixture(t, { mobile: true, indexed: true });
  const { page } = f;
  const list = page.locator("#layers-list");
  for (const size of [{ width: 844, height: 390 }, { width: 720, height: 320 }]) {
    await page.setViewportSize(size);
    await page.waitForFunction(() => document.querySelector("#layers-list").getBoundingClientRect().width > 0);
    const box = await list.boundingBox();
    assert.ok(box.height >= 44, `Layer list height at ${size.width}: ${box.height}px`);
  }
  await layerRow(page, "heading").tap();
  await page.locator("#move-layer-up").tap();
  assert.equal(await list.locator(".layer-row").nth(1).getAttribute("data-id"), "heading");
  const pages = page.locator("#active-page");
  assert.equal(await pages.isVisible(), true);
  await pages.selectOption("page-2");
  await page.waitForFunction(() => !document.querySelector("#layers-list .layer-row"));
  await pages.selectOption("page-1");
  await layerRow(page, "heading").waitFor();
  assert.deepEqual(f.errors, []);
});

for (const cancel of [true, false]) {
  test(`layer browser can ${cancel ? "cancel" : "finish"} dragging a sibling beyond the visible list`, async t => {
    const f = await fixture(t, { largeLayers: true });
    const { page } = f;
    const list = page.locator("#layers-list");
    const box = await list.boundingBox();
    const item = await layerRow(page, "bulk-995").locator(".layer-title").boundingBox();
    const x = item.x + item.width / 2;
    const lastVisible = await list.evaluate(el => {
      const bottom = el.getBoundingClientRect().bottom;
      return [...el.children].findIndex(row => row.getBoundingClientRect().top >= bottom) - 1;
    });
    await page.mouse.move(x, item.y + item.height / 2);
    await page.mouse.down();
    await page.mouse.move(x, box.y + box.height - 10, { steps: 10 });
    await page.waitForFunction(() => document.querySelector("#layers-list").scrollTop > 180, undefined, { timeout: 3000 });
    let expected = 1;
    if (cancel) {
      await page.keyboard.press("Escape");
    } else {
      // Move twice over the destination to generate dragenter and dragover.
      await page.mouse.move(x, box.y + box.height - 80, { steps: 4 });
      const point = await list.evaluate(el => {
        const bottom = el.getBoundingClientRect().bottom - 80;
        const row = [...el.children].find(row => row.getBoundingClientRect().top >= bottom);
        return row.getBoundingClientRect().top + 6;
      });
      await page.mouse.move(x, point);
      await page.mouse.move(x + 1, point);
      expected = await list.evaluate(el => {
        const target = el.querySelector(".layer-row[data-drop]");
        return [...el.children].indexOf(target) - (target?.dataset.drop === "above" ? 1 : 0);
      });
      assert.ok(expected > lastVisible);
    }
    await page.mouse.up();
    assert.equal(await list.locator("[data-drop]").count(), 0);
    assert.equal(await list.locator(".layer-row").nth(expected).getAttribute("data-id"), "bulk-995");
    assert.deepEqual(f.errors, []);
  });
}

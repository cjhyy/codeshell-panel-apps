import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";

const app = new URL("../../../apps/quant-lab/app/", import.meta.url);

async function withNotes(check) {
  const html = await readFile(new URL("index.html", app), "utf8");
  const panel = html.match(/<section\s+id="module-notes"[\s\S]*?<\/section>\s*<\/section>/u)?.[0];
  assert.ok(panel);
  const files = new Map([
    ["/", "<!doctype html><meta charset=utf-8>" + panel],
    // Keep this fixture limited to unlinked notes, without loading other sources.
    ["/modules/notes-references.mjs", `export async function readNoteReferences(notes) {
      if (notes.some(note => note.links.length)) throw Error("Unexpected link");
      return { context: {}, errors: [] };
    }`],
  ]);
  for (const path of ["modules/notes-ui.mjs", "notes-store.mjs", "notes.mjs"])
    files.set("/" + path, await readFile(new URL(path, app), "utf8"));
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: "block" });
    const unexpected = [];
    await context.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== "https://quant-ime.test" || !files.has(url.pathname)) {
        unexpected.push(url.href);
        return route.abort();
      }
      return route.fulfill({ body: files.get(url.pathname), contentType: url.pathname === "/" ? "text/html" : "text/javascript" });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(3000);
    page.on("pageerror", error => unexpected.push(error.message));
    await page.goto("https://quant-ime.test/");
    await page.evaluate(async () => {
      const { createNotesController } = await import("/modules/notes-ui.mjs");
      const { createNote, createEmptyNotes, serializeNotes, NOTES_PATH } = await import("/notes.mjs");
      const now = "2026-01-02T00:00:00.000Z";
      const notes = createEmptyNotes(now);
      notes.entries.push(createNote({ title: "原文", body: "正文", tags: ["中文"], links: [] }, { id: "local-1", now }));
      let content = serializeNotes(notes);
      window.writes = [];
      window.denied = [];
      const hostCall = async (method, args) => {
        if (method === "workspace.list" && args.path === "portfolio") return { entries: [{ kind: "file", path: NOTES_PATH }] };
        if (method === "workspace.readText" && args.path === NOTES_PATH) return { content };
        if (method === "workspace.writeText" && args.path === NOTES_PATH) {
          content = args.content;
          window.writes.push(JSON.parse(content).entries);
          return {};
        }
        window.denied.push(method);
        throw Error("Unexpected method");
      };
      const root = document.querySelector("#module-notes");
      root.hidden = false;
      const controller = createNotesController({ root, hostCall, currentEpoch: () => 1, now: () => new Date(now) });
      if (!await controller.load()) throw Error("Cannot load notes fixture");
      window.keys = [];
      root.addEventListener("keydown", event => window.keys.push([event.keyCode, event.isComposing]));
    });
    const cdp = await context.newCDPSession(page);
    const compose = text => cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    const commit = text => cdp.send("Input.insertText", { text });
    await check(page, compose, commit, cdp);
    assert.deepEqual(await page.evaluate(() => window.denied), []);
    assert.deepEqual(unexpected, []);
  } finally {
    await browser.close();
  }
}

test("notes IME candidate Enter cannot submit an unfinished draft", () =>
  withNotes(async (page, compose, commit, cdp) => {
    await page.click(".note-actions button:first-child");
    const title = page.locator("#notes-title");
    await title.press("End");
    await compose("zhong");
    await page.keyboard.press("Enter");
    assert.ok(await page.evaluate(() => window.keys.some(([code, composing]) => code === 13 && composing)));
    assert.deepEqual(await page.evaluate(() => window.writes), []);
    // The form itself must reject implicit submits while a candidate is live.
    await page.locator("#notes-form").evaluate(form => form.requestSubmit());
    assert.deepEqual(await page.evaluate(() => window.writes), []);
    await commit("中");
    assert.equal(await title.inputValue(), "原文中");
    // Some IMEs send a final Process / 229 even after compositionend.
    const key = { key: "Process", code: "Enter", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 };
    await cdp.send("Input.dispatchKeyEvent", { ...key, type: "keyDown", text: "\r" });
    await cdp.send("Input.dispatchKeyEvent", { ...key, type: "keyUp" });
    assert.ok(await page.evaluate(() => window.keys.some(([code, composing]) => code === 229 && !composing)));
    assert.deepEqual(await page.evaluate(() => window.writes), []);
    await page.locator("#notes-tags").press("End");
    await compose("ben");
    await page.keyboard.press("Enter");
    assert.deepEqual(await page.evaluate(() => window.writes), []);
    await commit("本");
    await page.keyboard.press("Enter");
    const writes = await page.evaluate(() => window.writes);
    assert.equal(writes.length, 1);
    assert.equal(writes[0][0].title, "原文中");
    assert.deepEqual(writes[0][0].tags, ["中文本"]);
  }));

test("notes IME cancellation retains selected text in the title body and tags", () =>
  withNotes(async (page, compose) => {
    await page.click(".note-actions button:first-child");
    const body = "未保存草稿\n末行";
    await page.fill("#notes-body", body);
    for (const [id, value, start, end] of [["title", "原文", 1, 2], ["body", body, 3, 5], ["tags", "中文", 0, 2]]) {
      const field = page.locator("#notes-" + id);
      await field.focus();
      await field.evaluate((field, [a, b]) => field.setSelectionRange(a, b, "backward"), [start, end]);
      await compose("zhong");
      await compose("");
      assert.equal(await field.inputValue(), value);
      assert.deepEqual(await field.evaluate(el => [el.selectionStart, el.selectionEnd, el.selectionDirection]), [start, end, "backward"]);
    }
    assert.deepEqual(await page.evaluate(() => window.writes), []);
    await page.click("#notes-save");
    const writes = await page.evaluate(() => window.writes);
    assert.equal(writes.length, 1);
    assert.equal(writes[0][0].body, body);
  }));

test("notes IME filters ignore preedit and preserve the search ID on Escape", () =>
  withNotes(async (page, compose, commit) => {
    const id = page.locator("#notes-filter-id");
    const rows = page.locator(".note-card");
    await id.fill("local-1");
    await compose("zhong");
    await page.keyboard.press("Escape");
    await compose("");
    assert.equal(await id.inputValue(), "local-1");
    await page.keyboard.press("Escape");
    assert.equal(await id.inputValue(), "");
    await page.focus("#notes-filter-tag");
    await compose("zhongwen");
    assert.equal(await rows.count(), 1);
    await commit("中文");
    assert.equal(await rows.count(), 1);
    await page.focus("#notes-filter-instrument");
    await compose("ming");
    assert.equal(await rows.count(), 1);
    await commit("名称");
    assert.equal(await rows.count(), 0);
    assert.deepEqual(await page.evaluate(() => window.writes), []);
  }));

test("notes IME save click keeps the candidate active until the user commits", () =>
  withNotes(async (page, compose, commit) => {
    await page.click("#notes-new");
    await page.fill("#notes-title", "新笔记");
    const body = page.locator("#notes-body");
    await body.fill("原文");
    await compose("zhong");
    await page.keyboard.press("Enter");
    await page.click("#notes-save");
    assert.deepEqual(await page.evaluate(() => window.writes), []);
    assert.equal(await page.evaluate(() => document.activeElement.id), "notes-body");
    assert.match(await page.textContent("#notes-form-error"), /候选字/u);
    await commit("中");
    assert.equal(await page.textContent("#notes-form-error"), "");
    await page.keyboard.press("Enter");
    assert.equal(await body.inputValue(), "原文中\n");
    await page.click("#notes-save");
    const writes = await page.evaluate(() => window.writes);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].find(note => note.title === "新笔记").body, "原文中\n");
  }));

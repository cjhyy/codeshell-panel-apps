import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";
import { NOTES_PATH, createEmptyNotes, createNote, serializeNotes } from "../../../apps/quant-lab/app/notes.mjs";

const root = new URL("../../../apps/quant-lab/app/", import.meta.url);
const journal = (title = "同名", revision = 1) => {
  const createdAt = "2026-10-01T00:00:00.000Z";
  const now = new Date(Date.UTC(2026, 9, revision)).toISOString();
  const doc = createEmptyNotes(now);
  const note = { title: "同名", body: "原文", links: [], tags: ["本地"] };
  doc.entries.push(createNote(note, { id: "alpha", now: createdAt }));
  if (title) doc.entries.push(createNote({ ...note, title }, { id: "beta", createdAt, now, revision }));
  return serializeNotes(doc);
};

async function withResidentNotes(check) {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: "block", viewport: { width: 320, height: 640 } });
    const errors = [];
    await context.route("**/*", async route => {
      const url = new URL(route.request().url());
      const name = url.pathname.slice(1);
      if (url.origin !== "https://quant-notes.test" ||
          !/^(?:index\.html|(?:modules\/)?[\w-]+\.(?:css|m?js))$/u.test(name)) {
        errors.push(url.href);
        return route.abort();
      }
      const contentType = name.endsWith(".html") ? "text/html" :
        name.endsWith(".css") ? "text/css" : "text/javascript";
      return route.fulfill({ body: await readFile(new URL(name, root)), contentType });
    });
    await context.addInitScript(({ path, content }) => {
      let changed;
      const host = { cwd: "/fixture/notes", trusted: true, visible: true,
        availableMethods: ["storage.get", "workspace.list", "workspace.readText"] };
      window.fixture = {
        content, reads: 0, blocked: [],
        show(visible) { host.visible = visible; changed({ ...host }); },
        changeProject(cwd) { host.cwd = cwd; changed({ ...host }); },
        visibility(value) {
          Object.defineProperty(document, "visibilityState", { configurable: true, value });
          document.dispatchEvent(new Event("visibilitychange"));
        },
      };
      window.codeshellPanel = {
        registerTool() {},
        getContext: async () => ({ ...host }),
        on(name, handler) { if (name === "context.changed") changed = handler; },
        async call(method, args) {
          if (method === "storage.get") {
            if (args.key.startsWith("activeTab.")) return "notes";
            if (args.key.startsWith("selectionAutoRefresh.")) return { format: "quant.selection-refresh/1", enabled: false };
            return null;
          }
          if (method === "workspace.list" && args.path === "portfolio") return { entries: [{ kind: "file", path }] };
          if (method === "workspace.readText" && args.path === path) {
            const { content, hold } = window.fixture;
            window.fixture.reads++;
            if (hold) await hold;
            return { content };
          }
          window.fixture.blocked.push(method);
          throw Error("Blocked fixture method");
        },
      };
    }, { path: NOTES_PATH, content: journal() });
    const page = await context.newPage();
    page.setDefaultTimeout(2500);
    page.on("pageerror", error => errors.push(error.message));
    await page.goto("https://quant-notes.test/index.html");
    await page.locator('[data-note-id="beta"]').waitFor();
    const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const resume = async content => {
      await page.evaluate(content => {
        const f = window.fixture;
        f.show(false);
        f.content = content;
        f.show(true);
        f.show(true);
      }, content);
      await settle();
    };
    await settle();
    assert.equal(await page.evaluate(() => window.fixture.reads), 1);
    await check(page, resume, settle);
    assert.deepEqual(await page.evaluate(() => window.fixture.blocked), []);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

test("note ID filter never turns a longer or malformed terminal value into another ID", () =>
  withResidentNotes(async (page, resume) => {
    const doc = createEmptyNotes("2026-10-01T00:00:00Z");
    const full = "z".repeat(96);
    for (const id of ["beta", "BETA", full]) {
      doc.entries.push(createNote({ title: '同名 "引号" #提示', body: "模拟正文", tags: [], links: [] },
        { id, now: doc.updatedAt }));
    }
    await resume(serializeNotes(doc));
    const filter = page.locator("#notes-filter-id");
    const matches = async value => {
      await filter.focus();
      await filter.selectText();
      await page.keyboard.insertText(value);
      return page.locator(".note-card").evaluateAll(rows => rows.map(row => row.dataset.noteId));
    };
    for (const value of [full + "A", full + " #提示", "be\nta", '"beta" #提示', '""', '" beta "',
      JSON.stringify(doc.entries[0].title), JSON.stringify(["beta", "BETA"]), JSON.stringify({ id: "beta" })]) {
      assert.deepEqual(await matches(value), []);
      assert.match(await page.textContent("#notes-empty"), /ID 格式无效/u);
    }
    assert.deepEqual(await matches(JSON.stringify(full)), [full]);
    assert.deepEqual(await matches("BETA"), ["BETA"]);
    assert.deepEqual(await matches('"beta"'), ["beta"]);
    await page.locator('[data-note-action="edit"]').press("Enter");
    assert.equal(await page.inputValue("#notes-edit-id"), "beta");
  }));

test("notes keyboard cancel returns to the matching ID after an external edit", () =>
  withResidentNotes(async (page, resume) => {
    const targets = [];
    for (const [revision, width] of [[2, 320], [3, 390]]) {
      await page.setViewportSize({ width, height: 640 });
      await page.fill("#notes-filter-id", "beta");
      const edit = page.locator('[data-note-id="beta"] [data-note-action="edit"]');
      await edit.press("Enter");
      assert.equal(await page.inputValue("#notes-edit-id"), "beta");
      await resume(journal("同名", revision));
      await page.locator("#notes-cancel").press("Enter");
      assert.equal(await page.isVisible("#notes-form"), false);
      targets.push(await page.evaluate(() => {
        const target = document.activeElement;
        const box = target.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return [innerWidth, target.closest(".note-card")?.dataset.noteId, target.dataset.noteAction, hit === target];
      }));
    }
    assert.deepEqual(targets, [[320, "beta", "edit", true], [390, "beta", "edit", true]]);
  }));

test("notes cancel keeps declined drafts and falls back safely for missing and new notes", () =>
  withResidentNotes(async (page, resume) => {
    await page.locator('[data-note-id="beta"] [data-note-action="edit"]').press("Enter");
    await page.fill("#notes-body", "暂不放弃");
    await resume(journal(null, 2));
    const cancel = page.locator("#notes-cancel");
    page.once("dialog", dialog => dialog.dismiss());
    await cancel.press("Enter");
    assert.equal(await page.isVisible("#notes-form"), true);
    assert.equal(await page.inputValue("#notes-body"), "暂不放弃");
    // Undo the edit, then leave without discarding a pending draft.
    await page.fill("#notes-body", "原文");
    await cancel.press("Enter");
    assert.equal(await page.isVisible("#notes-form"), false);
    assert.equal(await page.evaluate(() => document.activeElement.id), "notes-filter-id");
    assert.equal(await page.locator(".note-card").getAttribute("data-note-id"), "alpha");
    await page.locator("#notes-new").press("Enter");
    await cancel.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement.id), "notes-new");
  }));

test("notes recheck a filtered editor after external rename and deletion without replacing a draft", () =>
  withResidentNotes(async (page, resume) => {
    await page.fill("#notes-filter-id", "beta");
    await page.click(".note-actions button:first-child");
    await page.fill("#notes-body", "编辑中的草稿");
    await page.locator("#notes-body").evaluate(node => node.setSelectionRange(1, 4));
    await resume(journal("外部改名", 2));

    assert.equal(await page.textContent(".note-card h3"), "外部改名");
    assert.equal(await page.inputValue("#notes-edit-id"), "beta");
    assert.match(await page.textContent("#notes-edit-status"), /beta.*外部改名/u);
    assert.equal(await page.textContent("#notes-save"), "用草稿覆盖");
    await resume(journal(null, 3));
    assert.equal(await page.locator(".note-card").count(), 0);
    assert.equal(await page.inputValue("#notes-filter-id"), "beta");
    assert.match(await page.textContent("#notes-edit-status"), /beta.*已不存在/u);
    assert.equal(await page.textContent("#notes-save"), "另存为新笔记");
    assert.equal(await page.inputValue("#notes-body"), "编辑中的草稿");
    assert.deepEqual(await page.evaluate(() => {
      const field = document.activeElement;
      return [field.id, field.selectionStart, field.selectionEnd, window.fixture.reads];
    }), ["notes-body", 1, 4, 3]);
  }));

test("note actions keep their identity across filtered reorders and never move to a different record", () =>
  withResidentNotes(async (page, resume) => {
    await page.fill("#notes-filter-tag", "本地");
    await page.focus('[data-note-id="beta"] .note-actions button:last-child');
    await page.evaluate(() => {
      window.fixture.old = document.activeElement;
      window.getSelection().selectAllChildren(document.querySelector('[data-note-id="beta"] .note-body'));
    });
    await resume(journal());
    assert.deepEqual(await page.evaluate(() => [
      document.activeElement === window.fixture.old, window.getSelection().toString(), window.fixture.reads,
    ]), [true, "原文", 2]);
    await resume(journal("已改名", 2));
    assert.equal(await page.locator(".note-card").first().getAttribute("data-note-id"), "beta");
    assert.deepEqual(await page.evaluate(() => {
      const button = document.activeElement;
      const box = button.getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return [button.closest(".note-card")?.dataset.noteId, button.textContent, hit === button];
    }), ["beta", "删除", true]);
    await resume(journal(null, 3));
    assert.equal(await page.evaluate(() => document.activeElement.id), "notes-filter-id");
    assert.equal(await page.inputValue("#notes-filter-tag"), "本地");
    assert.equal(await page.locator(".note-card").getAttribute("data-note-id"), "alpha");
  }));

test("notes coalesce slow visible checks and never render a superseded or malformed journal", () =>
  withResidentNotes(async (page, resume, settle) => {
    await page.fill("#notes-filter-id", "beta");
    await page.evaluate(content => {
      const f = window.fixture;
      f.hold = new Promise(resolve => { f.release = resolve; });
      f.titles = [];
      new MutationObserver(records => {
        for (const record of records) {
          for (const card of record.addedNodes) f.titles.push(card.querySelector("h3").textContent);
        }
      }).observe(document.querySelector("#notes-list"), { childList: true });
      f.visibility("hidden");
      f.show(false);
      f.content = content;
      f.show(true);
    }, journal("慢响应", 2));
    await settle();
    assert.equal(await page.evaluate(() => window.fixture.reads), 1);
    await page.evaluate(() => window.fixture.visibility("visible"));
    await settle();
    await resume(journal("第二次改名", 3));
    await resume(journal("最新改名", 4));
    assert.equal(await page.evaluate(() => window.fixture.reads), 2);
    await page.evaluate(() => window.fixture.release());
    await settle();
    assert.deepEqual(await page.evaluate(() => [window.fixture.titles, window.fixture.reads]), [["最新改名"], 3]);
    await resume("{");
    assert.match(await page.textContent("#notes-live"), /读取失败.*上次读取/u);
    assert.equal(await page.textContent(".note-card h3"), "最新改名");
    assert.equal(await page.isDisabled("#notes-save"), true);
    await resume(journal("最新改名", 4));
    assert.equal(await page.isDisabled("#notes-save"), false);
    assert.match(await page.textContent("#notes-live"), /已读取 2 条笔记/u);
  }));

test("a different project never inherits the previous note search terms", () =>
  withResidentNotes(async (page, resume, settle) => {
    await page.fill("#notes-filter-id", "beta");
    await page.fill("#notes-filter-tag", "项目甲");
    await page.fill("#notes-filter-instrument", "名称甲");
    await page.selectOption("#notes-filter-link", "rule");
    await page.evaluate(() => {
      window.fixture.hold = new Promise(resolve => { window.fixture.release = resolve; });
    });
    await resume(journal("甲的慢响应", 2));
    await page.evaluate(content => {
      window.fixture.hold = null;
      window.fixture.content = content;
      window.fixture.changeProject("/fixture/another");
    }, journal("项目乙", 2));
    await settle();
    await page.evaluate(() => window.fixture.release());
    await settle();
    assert.deepEqual(await page.evaluate(() =>
      ["id", "tag", "instrument", "link"].map(key => document.querySelector("#notes-filter-" + key).value)
    ), ["", "", "", "all"]);
    assert.equal(await page.textContent('[data-note-id="beta"] h3'), "项目乙");
  }));

test("unchanged note checks preserve an action focus without stealing a later selection", () =>
  withResidentNotes(async (page, resume, settle) => {
    const focused = () => page.evaluate(() => document.activeElement.id);
    await page.click('[data-note-id="beta"] .note-actions button:first-child');
    for (const id of ["notes-save", "notes-reload"]) {
      await page.focus("#" + id);
      await resume(journal());
      assert.equal(await focused(), id);
    }
    await page.evaluate(() => {
      window.fixture.hold = new Promise(resolve => { window.fixture.release = resolve; });
    });
    await resume(journal("在外部更新", 2));
    await page.focus("#notes-title");
    await page.evaluate(() => window.fixture.release());
    await settle();
    assert.equal(await focused(), "notes-title");
    assert.match(await page.textContent("#notes-edit-status"), /在外部更新/u);
  }));

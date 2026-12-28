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

async function withResidentNotes(check, { hasConsole, visible = true } = {}) {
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
    await context.addInitScript(({ path, content, hasConsole, visible }) => {
      let changed;
      const host = { cwd: "/fixture/notes", trusted: true, visible,
        availableMethods: ["storage.get", "workspace.list", "workspace.readText"] };
      if (hasConsole !== undefined) host.capabilities = { packageAssets: { hasConsole } };
      window.fixture = {
        content, reads: 0, calls: [], blocked: [],
        show(visible) { host.visible = visible; changed({ ...host }); },
        changeProject(cwd) { host.cwd = cwd; changed({ ...host }); },
        update(patch) { Object.assign(host, patch); changed({ ...host }); },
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
          window.fixture.calls.push(method);
          if (method === "storage.get") {
            if (args.key.startsWith("activeTab.")) return "notes";
            if (args.key.startsWith("selectionAutoRefresh.")) return { format: "quant.selection-refresh/1", enabled: false };
            return null;
          }
          const f = window.fixture;
          const denied = () => Object.assign(new Error("EACCES: /private/PRIVATE_PATH/PRIVATE_BODY"), { code: "EACCES" });
          if (method === "workspace.list" && args.path === "portfolio") {
            if (f.fault === "list") throw denied();
            if (f.fault === "missing") return { entries: [] };
            return { entries: [{ kind: f.fault === "directory" ? "directory" : "file", path }] };
          }
          if (method === "workspace.list" && args.path === "data/news" && f.reference) {
            f.referenceChecks = (f.referenceChecks ?? 0) + 1;
            if (f.reference === "fail") throw denied();
            return { entries: [] };
          }
          if (method === "workspace.readText" && args.path === path) {
            if (f.fault === "read") throw denied();
            const { content, hold } = window.fixture;
            window.fixture.reads++;
            if (hold) await hold;
            return { content };
          }
          window.fixture.blocked.push(method);
          throw Error("Blocked fixture method");
        },
      };
    }, { path: NOTES_PATH, content: journal(), hasConsole, visible });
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

test("notes offers a selectable read-only panel CLI command without revealing the directory or running anything", () =>
  withResidentNotes(async (page, _resume, settle) => {
    const command = page.locator("#sources-notes-command");
    const selection = () => command.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd));
    const calls = () => page.evaluate(() => window.fixture.calls);
    await page.evaluate(() => {
      const blocked = () => { window.fixture.blocked.push("clipboard"); throw Error("clipboard disabled"); };
      Object.defineProperty(navigator, "clipboard", { value: { writeText: blocked, readText: blocked } });
      document.execCommand = blocked;
    });
    const before = await calls();
    assert.equal(await command.isVisible(), false);
    await page.click("#data-sources-open");
    assert.equal(await command.isVisible(), true, "the panel should offer the README's query for an open CLI");
    assert.match(await page.innerText("#notes-project-hint"), /数据源.*CLI/u);
    assert.match(await page.innerText("#sources-notes-example"), /面板 CLI.*只读.*5.*ID.*标题/su);
    assert.equal(await command.inputValue(), "notes --summary");
    assert.ok(await command.evaluate(el => el.readOnly && !el.form && el.scrollWidth <= el.clientWidth &&
      el.closest("dialog").scrollWidth <= el.closest("dialog").clientWidth + 1));
    await page.locator("#sources-project-check summary").press("Tab");
    assert.ok(await command.evaluate(el => el === document.activeElement));
    assert.equal(await selection(), "notes --summary");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await selection(), "");
    await command.click();
    assert.equal(await selection(), "notes --summary");
    await command.click();
    await settle();
    assert.equal(await selection(), "notes --summary");
    assert.equal(await page.textContent("#sources-project-path"), "");
    assert.doesNotMatch(await page.content(), /\/fixture\/notes/u);
    assert.deepEqual(await calls(), before);
    await page.keyboard.press("Escape");
    assert.equal(await selection(), "");
  }));

test("hidden notes preload without a CLI checks once per combined visible edge and preserves search focus", () =>
  withResidentNotes(async (page, _resume, settle) => {
    const update = async (...events) => {
      await page.evaluate(events => {
        for (const event of events) {
          if (typeof event === "boolean") window.fixture.show(event);
          else window.fixture.visibility(event);
        }
      }, events);
      await settle();
    };
    const reads = () => page.evaluate(() => window.fixture.reads);
    assert.equal(await page.isVisible("#notes-project-hint"), false);
    await update(true, true);
    assert.equal(await reads(), 2, "one preload and one visible check");
    await page.fill("#notes-filter-id", "beta");
    for (const [hidden, visible] of [[[false, "hidden", true], "visible"], [["hidden", false, "visible"], true]]) {
      const previous = await reads();
      await update(...hidden);
      assert.equal(await reads(), previous);
      await update(visible, true);
      assert.equal(await reads(), previous + 1);
      assert.equal(await page.evaluate(() => document.activeElement.id), "notes-filter-id");
      assert.equal(await page.inputValue("#notes-filter-id"), "beta");
      assert.doesNotMatch(await page.innerText("#notes-project-hint"), /CLI/u);
    }
    await page.click("#data-sources-open");
    assert.equal(await page.isVisible("#sources-notes-command"), false);
    assert.equal(await page.isVisible("#sources-project-check"), true);
  }, { hasConsole: false, visible: false }));

test("notes without a resident CLI keep project verification and local editing without console hints", () =>
  withResidentNotes(async (page, _resume, settle) => {
    const calls = () => page.evaluate(() => window.fixture.calls);
    const before = await calls();
    const hint = await page.innerText("#notes-project-hint");
    assert.match(hint, /核对项目目录/u);
    assert.doesNotMatch(hint, /CLI/u);
    await page.click("#notes-new");
    await page.fill("#notes-title", "未保存的草稿");
    await page.click("#data-sources-open");
    assert.equal(await page.isVisible("#sources-notes-command"), false);
    await page.locator("#sources-project-check summary").press("Enter");
    assert.equal(await page.innerText("#sources-project-path"), "/fixture/notes");
    assert.doesNotMatch(await page.innerText("#data-sources-dialog"), /CLI|:status|result\.project|notes --summary/u);
    await page.keyboard.press("Tab");
    assert.notEqual(await page.evaluate(() => document.activeElement.id), "sources-notes-command");
    await page.keyboard.press("Escape");
    await settle();
    assert.equal(await page.inputValue("#notes-title"), "未保存的草稿");
    await page.focus("#notes-title");
    await page.evaluate(() => {
      for (const hasConsole of [true, false])
        window.fixture.update({ capabilities: { packageAssets: { hasConsole } } });
    });
    assert.equal(await page.evaluate(() => document.activeElement.id), "notes-title");
    assert.equal(await page.inputValue("#notes-title"), "未保存的草稿");
    assert.deepEqual(await calls(), before);
  }, { hasConsole: false }));

test("losing the resident CLI clears the current selection without extra calls or closing project verification", () =>
  withResidentNotes(async (page, _resume, settle) => {
    const calls = () => page.evaluate(() => window.fixture.calls);
    const before = await calls();
    const command = page.locator("#sources-notes-command");
    const setAssets = packageAssets => page.evaluate(packageAssets =>
      window.fixture.update({ capabilities: { packageAssets } }), packageAssets);
    const cleared = async () => assert.ok(await command.evaluate(el =>
      el !== document.activeElement && el.selectionStart === el.selectionEnd && !window.getSelection().toString()));
    await page.click("#data-sources-open");
    await page.click("#sources-project-check summary");
    for (const restored of [{ hasConsole: true }, {}]) {
      await command.click();
      assert.equal(await command.evaluate(el => el.selectionEnd - el.selectionStart), "notes --summary".length);
      await setAssets({ hasConsole: false });
      await cleared();
      assert.equal(await command.isVisible(), false);
      assert.doesNotMatch(await page.innerText("#notes-project-hint"), /CLI/u);
      assert.doesNotMatch(await page.innerText("#data-sources-dialog"), /CLI|:status|result\.project/u);
      assert.equal(await page.isVisible("#sources-project-path"), true);
      assert.equal(await page.innerText("#sources-project-path"), "/fixture/notes");
      await setAssets(restored);
      await cleared();
      assert.equal(await command.isVisible(), true);
      assert.match(await page.innerText("#notes-project-hint"), /CLI/u);
      assert.match(await page.innerText("#sources-project-check"), /:status.*result\.project/su);
    }
    await settle();
    assert.deepEqual(await calls(), before);
  }, { hasConsole: true }));

test("the panel CLI hint distinguishes a new project from empty and unreadable journals without extra reads", () =>
  withResidentNotes(async (page, resume, settle) => {
    await page.evaluate(() => {
      window.fixture.fault = "missing";
      window.fixture.changeProject("/fixture/new");
    });
    await settle();
    const calls = () => page.evaluate(() => window.fixture.calls);
    const before = await calls();
    await page.click("#data-sources-open");
    const status = () => page.innerText("#sources-notes-example");
    assert.match(await status(), /FILE_NOT_FOUND.*不会创建.*保存第一条/su);
    assert.deepEqual(await calls(), before);
    assert.ok(await page.locator("#data-sources-dialog").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    const empty = serializeNotes(createEmptyNotes("2026-10-01T00:00:00Z"));
    await page.evaluate(() => { window.fixture.fault = ""; });
    await resume(empty);
    assert.match(await status(), /空笔记本.*total\s*=\s*0/su);
    assert.doesNotMatch(await status(), /FILE_NOT_FOUND|读取失败/u);
    await resume('{"PRIVATE_MARKER":');
    assert.match(await status(), /读取失败.*格式/su);
    assert.doesNotMatch(await status(), /PRIVATE_|FILE_NOT_FOUND|total\s*=\s*0|保存第一条/u);
    await page.evaluate(() => { window.fixture.fault = "read"; });
    await resume(journal());
    assert.match(await status(), /读取失败.*权限/su);
    assert.doesNotMatch(await status(), /PRIVATE_|FILE_NOT_FOUND|total\s*=\s*0|保存第一条/u);
    await page.evaluate(() => { window.fixture.fault = ""; });
    await resume(journal());
    assert.doesNotMatch(await status(), /读取失败|FILE_NOT_FOUND|total\s*=\s*0/u);
    assert.equal(await page.inputValue("#sources-notes-command"), "notes --summary");
  }));

test("the notes CLI command never keeps a selection across hidden or untrusted contexts", () =>
  withResidentNotes(async (page, _resume, settle) => {
    const command = page.locator("#sources-notes-command");
    const update = patch => page.evaluate(patch => window.fixture.update(patch), patch);
    const cleared = async () => assert.ok(await command.evaluate(el =>
      document.activeElement !== el && el.selectionStart === el.selectionEnd));
    await page.click("#data-sources-open");
    assert.equal(await command.isVisible(), true);
    for (const [off, on] of [[{ visible: false }, { visible: true }], [{ trusted: false }, { trusted: true }]]) {
      await command.click();
      assert.equal(await command.evaluate(el => el.selectionEnd - el.selectionStart), "notes --summary".length);
      await update(off);
      await cleared();
      assert.equal(await command.isVisible(), false);
      await command.evaluate(el => el.click());
      await cleared();
      await update(on);
      await settle();
      await cleared();
    }
    await command.click();
    await update({ cwd: "/fixture/other" });
    await settle();
    await cleared();
    await page.keyboard.press("Escape");
    await page.click("#data-sources-open");
    assert.equal(await command.isVisible(), true);
    assert.equal(await command.inputValue(), "notes --summary");
    assert.equal(await page.textContent("#sources-project-path"), "");
  }));

test("users can compare same-name note projects with CLI status only on request", () =>
  withResidentNotes(async (page, _resume, settle) => {
    const a = "/fixture/甲 组/研究";
    const b = "/fixture/乙组📚/研究";
    const project = page.locator("#sources-project-check");
    const value = page.locator("#sources-project-path");
    const toggle = project.locator("summary");
    const switchTo = async cwd => {
      await page.evaluate(cwd => window.fixture.changeProject(cwd), cwd);
      await settle();
      assert.equal(await page.textContent('[data-note-id="beta"] h3'), "同名");
    };
    await switchTo(a);
    const first = await page.innerText("#module-notes");
    assert.match(first, /数据源.*核对项目目录/u);
    await switchTo(b);
    assert.equal(await page.innerText("#module-notes"), first);
    assert.doesNotMatch(await page.content(), /甲 组|乙组/u);
    await page.click("#data-sources-open");
    assert.equal(await project.isVisible(), true, "the visible notes and their IDs are identical");
    assert.match(await project.textContent(), /:status.*result\.project/su);
    assert.equal(await value.textContent(), "");
    const reads = await page.evaluate(() => window.fixture.reads);
    await toggle.press("Enter");
    assert.equal(await value.textContent(), b);
    await toggle.press("Enter");
    assert.equal(await value.textContent(), "");
    await toggle.click();
    assert.equal(await value.textContent(), b);
    assert.equal(await page.evaluate(() => window.fixture.reads), reads);
    await switchTo(a);
    assert.equal(await value.textContent(), "");
    assert.equal(await project.evaluate(el => el.open), false);
    await toggle.click();
    assert.equal(await value.textContent(), a);
    await page.keyboard.press("Escape");
    await settle();
    assert.doesNotMatch(await page.content(), /甲 组|乙组/u);
  }));

test("project disclosure clears on hide, trust loss, same-path rebinding and dialog close", () =>
  withResidentNotes(async (page, _resume, settle) => {
    const cwd = '/fixture/PRIVATE_TEAM/带"引号\u202e方向\n' + "长路径".repeat(48) + "/研究";
    const project = page.locator("#sources-project-check");
    const toggle = project.locator("summary");
    const path = page.locator("#sources-project-path");
    const update = patch => page.evaluate(patch => window.fixture.update(patch), patch);
    const cleared = async () => {
      assert.equal(await project.evaluate(el => el.open), false);
      assert.doesNotMatch(await page.content(), /PRIVATE_TEAM/u);
    };
    const reveal = async () => {
      await toggle.click();
      assert.equal(await path.textContent(), JSON.stringify(cwd).replace("\u202e", "\\u202e"));
    };
    await update({ cwd });
    await settle();
    await page.click("#data-sources-open");
    await toggle.evaluate(el => el.click());
    await cleared();
    await reveal();
    assert.ok(await path.evaluate(el => [el, el.closest("dialog")].every(box => box.scrollWidth <= box.clientWidth + 1)));
    await update({ visible: false });
    await cleared();
    await update({ visible: true });
    await cleared();
    await reveal();
    await page.evaluate(() => window.fixture.visibility("hidden"));
    await cleared();
    await page.evaluate(() => window.fixture.visibility("visible"));
    await cleared();
    await reveal();
    await update({ executionId: "other-environment" });
    await cleared();
    await settle();
    await reveal();
    await update({ trusted: false });
    await cleared();
    assert.equal(await project.isVisible(), false);
    assert.equal(await page.locator("#notes-project-hint").isVisible(), false);
    await update({ trusted: true });
    await cleared();
    await reveal();
    assert.equal(await page.evaluate(() => {
      document.querySelector("#data-sources-dialog").close();
      return document.querySelector("#sources-project-path").textContent;
    }), "");
    await update({ cwd: null });
    await settle();
    await page.click("#data-sources-open");
    assert.equal(await page.locator("#sources-notes-command").isVisible(), false);
    assert.equal(await project.isVisible(), false);
    assert.equal(await page.locator("#notes-project-hint").isVisible(), false);
    await cleared();
  }));

test("a held project directory control cannot reveal a different or reauthorized context", () =>
  withResidentNotes(async (page, _resume, settle) => {
    await page.click("#data-sources-open");
    const project = page.locator("#sources-project-check");
    const toggle = project.locator("summary");
    const value = page.locator("#sources-project-path");
    const revealed = [];
    for (const input of ["mouse", "Space", "Enter"]) {
      const scope = { version: 1, environmentId: input, projectId: "sample", rootId: "root" };
      for (const [transition, changes] of [
        ["project", [{ cwd: "/fixture/" + input + "/研究" }]],
        ["same-path identity", [{ projectScope: scope }]],
        ["trust", [{ trusted: false }, { trusted: true }]],
        ["visibility", [{ visible: false }, { visible: true }]],
      ]) {
        await toggle.focus();
        if (input === "mouse") {
          await toggle.hover();
          await page.mouse.down();
        } else await page.keyboard.down(input);
        await page.evaluate(changes => {
          for (const patch of changes) window.fixture.update(patch);
        }, changes);
        await settle();
        if (input === "mouse") await page.mouse.up();
        else {
          await page.keyboard.down(input);
          await page.keyboard.up(input);
        }
        const open = await project.evaluate(el => el.open);
        if (open || await value.textContent()) revealed.push([input, transition]);
        if (open) await toggle.click();
      }
    }
    assert.deepEqual(revealed, []);
    await toggle.click();
    assert.equal(await value.textContent(), "/fixture/Enter/研究");
    await toggle.press("Space");
    assert.equal(await value.textContent(), "");
    await toggle.press("Enter");
    assert.equal(await value.textContent(), "/fixture/Enter/研究");
  }));

test("project directory distinguishes hidden controls from literal CLI escapes", () =>
  withResidentNotes(async (page, _resume, settle) => {
    const toggle = page.locator("#sources-project-check summary");
    const value = page.locator("#sources-project-path");
    await page.click("#data-sources-open");
    const displayed = [];
    for (const cwd of ["/fixture/甲\r组\t方向\u202e/研究", "/fixture/甲\\r组\\t方向\\u202e/研究"]) {
      await page.evaluate(cwd => window.fixture.changeProject(cwd), cwd);
      await settle();
      assert.equal(await value.textContent(), "");
      assert.equal(await page.evaluate(() => window.getSelection().toString()), "");
      await toggle.click();
      const text = await value.textContent();
      assert.doesNotMatch(text, /[\r\t\u202e]/u);
      assert.equal(text, JSON.stringify(cwd).replace("\u202e", "\\u202e"));
      assert.equal(JSON.parse(text), cwd);
      assert.equal(await page.evaluate(async () => (await window.codeshellPanel.getContext()).cwd), cwd);
      await value.evaluate(el => window.getSelection().selectAllChildren(el));
      assert.equal(await page.evaluate(() => window.getSelection().toString()), text);
      displayed.push(text);
    }
    assert.notEqual(displayed[0], displayed[1]);
    await page.evaluate(() => { window.fixture.show(false); window.fixture.show(true); });
    await settle();
    assert.equal(await value.textContent(), "");
    assert.equal(await page.evaluate(() => window.getSelection().toString()), "");
  }));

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

test("notes treat a directory at the journal path as unreadable and recover the same ID", () =>
  withResidentNotes(async (page, resume) => {
    await page.fill("#notes-filter-id", '"beta"');
    await page.fill("#notes-filter-tag", "本地");
    await page.evaluate(() => { window.fixture.fault = "directory"; });
    await resume(journal());
    assert.match(await page.textContent("#notes-live"), /读取失败.*上次读取/u);
    assert.equal(await page.isDisabled("#notes-save"), true);
    assert.equal(await page.locator(".note-card").getAttribute("data-note-id"), "beta");
    await page.evaluate(() => { window.fixture.fault = "missing"; });
    await resume(journal());
    assert.match(await page.textContent("#notes-live"), /还没有笔记/u);
    assert.equal(await page.locator(".note-card").count(), 0);
    await page.evaluate(() => { window.fixture.fault = ""; });
    await resume(journal("恢复后的记录", 2));
    assert.equal(await page.textContent(".note-card h3"), "恢复后的记录");
    assert.equal(await page.inputValue("#notes-filter-id"), '"beta"');
    assert.equal(await page.inputValue("#notes-filter-tag"), "本地");
    assert.equal(await page.isDisabled("#notes-save"), false);
  }));

test("notes errors never display project paths or keys from other entries during an ID lookup", () =>
  withResidentNotes(async (page, resume) => {
    await page.fill("#notes-filter-id", "beta");
    const bad = JSON.parse(journal());
    bad.entries[0]["PRIVATE_BODY.more"] = "bad";
    await resume(JSON.stringify(bad));
    const validation = await page.textContent("#notes-live");
    await page.evaluate(() => { window.fixture.fault = "read"; });
    await resume(journal());
    const access = await page.textContent("#notes-live");
    assert.doesNotMatch(validation + access, /PRIVATE_|\/private\//u);
    assert.match(validation, /unknown-field.*\$notes\.entries\[0\]/u);
    assert.match(access, /读取失败.*上次读取/u);
    assert.equal(await page.isDisabled("#notes-save"), true);
    await page.evaluate(() => { window.fixture.fault = ""; });
    await resume(journal());
    assert.equal(await page.isDisabled("#notes-save"), false);
    assert.equal(await page.locator(".note-card").getAttribute("data-note-id"), "beta");
  }));

test("notes never show a failed first read as an empty or previously filtered project", () =>
  withResidentNotes(async (page, resume, settle) => {
    await page.fill("#notes-filter-id", "not-here");
    await page.fill("#notes-filter-tag", "项目甲");
    assert.match(await page.textContent("#notes-empty"), /没有匹配/u);
    await page.evaluate(() => {
      window.fixture.fault = "list";
      window.fixture.changeProject("/fixture/second");
    });
    await settle();
    assert.match(await page.textContent("#notes-live"), /读取失败/u);
    assert.doesNotMatch(await page.textContent("#notes-count"), /0 条/u);
    assert.doesNotMatch(await page.textContent("#notes-live"), /PRIVATE_|\/private\//u);
    assert.equal(await page.inputValue("#notes-filter-id"), "");
    assert.equal(await page.inputValue("#notes-filter-tag"), "");
    assert.equal(await page.isDisabled("#notes-save"), true);
    await page.fill("#notes-filter-id", "beta");
    assert.match(await page.textContent("#notes-empty"), /重新读取/u);
    await page.evaluate(() => { window.fixture.fault = ""; });
    await resume(journal());
    assert.equal(await page.locator(".note-card").getAttribute("data-note-id"), "beta");
    assert.equal(await page.textContent(".note-card h3"), "同名");
  }));

test("notes retry an unavailable local reference without exposing the host error", () =>
  withResidentNotes(async (page, resume) => {
    const doc = createEmptyNotes("2026-10-01T00:00:00Z");
    doc.entries.push(createNote({ title: "合成关联", body: "正文", tags: [],
      links: [{ type: "news", newsItemId: "fixture", fingerprint: "fnv1a32:00000000" }] },
    { id: "beta", now: doc.updatedAt }));
    const content = serializeNotes(doc);
    await page.evaluate(() => { window.fixture.reference = "fail"; });
    await resume(content);
    const warning = await page.textContent("#notes-live");
    assert.match(warning, /部分关联暂不可核对/u);
    assert.equal(await page.isDisabled("#notes-save"), false);
    await page.evaluate(() => {
      const range = document.createRange();
      range.selectNodeContents(document.querySelector(".note-body"));
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
    });
    assert.equal(await page.evaluate(() => window.getSelection().toString()), "正文");
    await resume(content);
    assert.equal(await page.evaluate(() => window.getSelection().toString()), "正文");
    await page.evaluate(() => { window.fixture.reference = "missing"; });
    await resume(content);
    assert.doesNotMatch(await page.textContent("#notes-live"), /部分关联暂不可核对/u);
    assert.doesNotMatch(warning, /PRIVATE_|\/private\//u);
    assert.match(await page.textContent(".notes-resolved-link"), /原关联已不存在/u);
    await resume(content);
    assert.equal(await page.evaluate(() => window.fixture.referenceChecks), 3);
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

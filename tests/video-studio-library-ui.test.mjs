import {
  enterLegacyProduction,
  readSavedEditorDocument,
} from "./helpers/video-studio-editor-fixture.mjs";
import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { PNG } from "pngjs";
import { buildProject } from "../scripts/build-panels.mjs";
import { discoverProjects, selectProjects } from "../scripts/panel-projects.mjs";
import { installGenericMediaTaskMock } from "./helpers/video-studio-generic-task.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
let output;
const artifacts = resolve(root, "artifacts/video-studio");
const resources = new Map();
const errors = [];
let browser, server, url, directory;
let fixtures;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "video-studio-library-ui-"));
  const [project] = selectProjects(await discoverProjects(), "video-studio");
  const isolatedOutput = join(directory, "package");
  await buildProject({ ...project, output: isolatedOutput }, { log: false });
  output = join(isolatedOutput, "app");
  // Exercise the real background media restoration without adding a production test API.
  const main = join(output, "main.mjs");
  await writeFile(main, (await readFile(main, "utf8")) +
    `\nglobalThis.__libraryPressAudit = {
      restore: restoreManagedMedia, render, session: () => editorSession,
      pressed: () => Boolean(mediaActionPress),
      snapshot: () => ({
        scope: mediaActionScope(), editor: editorSession?.getState(),
        selected: [...selectedMedia], deferredRender: deferredMediaRender,
        press: mediaActionPress && {
          action: mediaActionPress.button.dataset.action,
          connected: mediaActionPress.button.isConnected,
          pointerId: mediaActionPress.pointerId, scope: mediaActionPress.scope
        },
        aiApplying, mediaImporting, projectSwitching, taskStarting,
        pendingDeletion: pendingMediaDeletion?.ids
      })
    };\n`);
  const video = join(directory, "library-source.mp4");
  const made = spawnSync(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=30:duration=6",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      video,
    ],
    { encoding: "utf8" },
  );
  assert.equal(made.status, 0, `The library fixture must be a real playable video: ${made.stderr}`);
  fixtures = [
    { name: "Library-Zulu.mp4", mimeType: "video/mp4", buffer: await readFile(video) },
    {
      name: "Library-Alpha.wav",
      mimeType: "audio/wav",
      buffer: await readFile(resolve(root, "tests/fixtures/static-tone.wav")),
    },
    {
      name: "Library-Bravo.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7m8AAAAASUVORK5CYII=",
        "base64",
      ),
    },
  ];
  for (const fixture of fixtures)
    resources.set(
      `/media/asset-${createHash("sha256").update(fixture.buffer).digest("hex")}`,
      fixture,
    );
  await mkdir(artifacts, { recursive: true });
  server = createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url || "/", "http://fixture").pathname;
      const asset = resources.get(pathname);
      const path = resolve(output, `.${pathname === "/" ? "/index.html" : pathname}`);
      if (!path.startsWith(output + sep)) {
        response.writeHead(403).end();
        return;
      }
      const bytes = asset?.buffer ?? (await readFile(path));
      const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Math.min(bytes.length - 1, Number(range[2])) : bytes.length - 1;
      if (start > end || start >= bytes.length) {
        response.writeHead(416).end();
        return;
      }
      response.writeHead(range ? 206 : 200, {
        "Content-Type":
          asset?.mimeType ??
          ({
            ".html": "text/html",
            ".css": "text/css",
            ".mjs": "text/javascript",
            ".mp3": "audio/mpeg",
          }[extname(path)] ||
            "application/octet-stream"),
        "Content-Length": end - start + 1,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        ...(range ? { "Content-Range": `bytes ${start}-${end}/${bytes.length}` } : {}),
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
      });
      response.end(bytes.subarray(start, end + 1));
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  url = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({
    headless: true,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
});

after(async () => {
  await browser?.close();
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  if (directory) await rm(directory, { recursive: true, force: true });
  assert.deepEqual(errors, [], "Library changes must not produce browser or CSP errors");
});

async function openPage(viewport = { width: 1440, height: 1000 }) {
  const page = await browser.newPage({ viewport });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && /Content Security Policy|Refused to/.test(message.text()))
      errors.push(message.text());
  });
  const installLibraryBridge = () => {
    window.__libraryTools = {};
    window.__libraryHostCalls = [];
    window.codeshellPanel = {
      getContext: async () => ({ cwd: "/isolated/library-ui", theme: "dark" }),
      registerTool(name, handler) {
        window.__libraryTools[name] = handler;
        return () => {};
      },
      on: () => () => {},
      async call(method, params = {}) {
        window.__libraryHostCalls.push({ method, params: structuredClone(params) });
        if (method === "media.status") return { persistent: false };
        if (method === "media.document.get")
          return JSON.parse(
            localStorage.getItem(`document:${params.key}`) ?? '{"revision":0,"data":null}',
          );
        if (method === "media.document.set") {
          if (params.key === "video-studio-current" && window.__libraryFailProjectSave)
            throw new Error("模拟素材删除保存失败");
          const previous = JSON.parse(
            localStorage.getItem(`document:${params.key}`) ?? '{"revision":0}',
          );
          if (previous.revision !== params.baseRevision)
            throw new Error("Document revision changed");
          const saved = { revision: previous.revision + 1, data: params.data };
          localStorage.setItem(`document:${params.key}`, JSON.stringify(saved));
          return saved;
        }
        if (method === "storage.get") return JSON.parse(localStorage.getItem(params.key) ?? "null");
        if (method === "storage.set") {
          localStorage.setItem(params.key, JSON.stringify(params.value));
          return true;
        }
        throw new Error(`Unexpected library Host call: ${method}`);
      },
    };
    // This fixture supplies resource storage and persistence. Browser decoders
    // exercise real media; no native source-proxy or waveform processor is installed.
    const readContext = window.codeshellPanel.getContext.bind(window.codeshellPanel);
    window.codeshellPanel.getContext = async () => {
      const context = await readContext();
      return {
        ...context,
        availableMethods: context.availableMethods.filter((method) => !method.startsWith("tasks.")),
      };
    };
  };
  await page.addInitScript({
    content: `(${installGenericMediaTaskMock.toString()})();(${installLibraryBridge.toString()})();`,
  });
  await page.goto(`${url}/?legacyWorkspace=1`);
  await ready(page);
  return page;
}
const ready = async (page) => {
  await enterLegacyProduction(page);
  await page.locator(".asset-list").waitFor();
  await page.waitForFunction(() => {
    if (!window.__libraryTools?.read_video_project) return false;
    const raw = JSON.parse(localStorage.getItem("document:video-studio-current") || "null")?.data;
    const stored = raw?.format === "video-studio-packed-document" ? raw.data : raw;
    const project = window.__libraryTools.read_video_project().project;
    return !stored || (project.id === stored.id && project.revision === stored.revision);
  });
};
const state = (page) => page.evaluate(() => window.__libraryTools.read_video_project());
const canonical = (page) => readSavedEditorDocument(page);
const selectedClipIds = (page) =>
  page
    .locator('[data-et-clip][aria-selected="true"]')
    .evaluateAll((elements) => elements.map((element) => element.dataset.etClip));
const saved = (page) =>
  page.waitForFunction(() => document.querySelector("#save-state")?.textContent === "已自动保存");
const visibleIds = (page) =>
  page
    .locator(".asset-list [data-asset]")
    .evaluateAll((cards) => cards.map((card) => card.dataset.asset));

async function demoPage(viewport) {
  const page = await openPage(viewport);
  await page.locator('[data-action="demo"]').first().click();
  await page.waitForFunction(() =>
    window.__libraryTools
      .read_video_project()
      .project.assets.some((asset) => asset.kind === "demo"),
  );
  await saved(page);
  return page;
}
async function mixedPage(viewport) {
  const page = await demoPage(viewport);
  await page.locator("#media-input").setInputFiles(fixtures);
  await page.waitForFunction(
    () =>
      window.__libraryTools
        .read_video_project()
        .project.assets.filter((asset) => asset.name.startsWith("Library-")).length === 3,
  );
  await saved(page);
  return page;
}

test("native Shift checkbox selection covers the visible range without changing the project", { timeout: 60_000 }, async () => {
  const page = await mixedPage();
  try {
    const before = await canonical(page);
    await page.locator("#asset-search").fill("Library-");
    const ids = await visibleIds(page);
    assert.equal(ids.length, 3);
    await page.locator(`[data-select-media="${ids[0]}"]`).click();
    await page.locator(`[data-select-media="${ids[2]}"]`).click({ modifiers: ["Shift"] });
    assert.deepEqual(await page.locator("[data-select-media]:checked").evaluateAll((items) => items.map((item) => item.dataset.selectMedia)), ids);
    assert.deepEqual(await canonical(page), before);
  } finally {
    await page.close();
  }
});

test("native Shift checkbox cancellation preserves hidden selections and works with keyboard activation", { timeout: 60_000 }, async () => {
  const page = await mixedPage();
  try {
    const before = await canonical(page);
    const hidden = (await state(page)).project.assets.find((asset) => asset.kind === "demo").id;
    await page.locator(`[data-select-media="${hidden}"]`).click();
    await page.locator("#asset-search").fill("Library-");
    const ids = await visibleIds(page);
    // A microtask during click must not erase the modifier before native input.
    await page.evaluate(() => document.querySelector("#studio").addEventListener("click", (event) => {
      if (event.target.matches("[data-select-media]")) queueMicrotask(() => { window.__rangeClickCheckpoint = true; });
    }, true));
    await page.locator(`[data-select-media="${ids[2]}"]`).click();
    await page.locator(`[data-select-media="${ids[0]}"]`).focus();
    await page.keyboard.press("Shift+Space");
    assert.deepEqual(new Set(await page.evaluate(() => __libraryPressAudit.snapshot().selected)), new Set([hidden, ...ids]));
    assert.equal(await page.evaluate(() => window.__rangeClickCheckpoint), true);
    await page.locator(`[data-select-media="${ids[0]}"]`).click({ modifiers: ["Shift"] });
    assert.deepEqual(await page.evaluate(() => __libraryPressAudit.snapshot().selected), [hidden]);
    assert.deepEqual(await canonical(page), before);
  } finally { await page.close(); }
});

for (const change of ["filter", "sort", "search", "generation"])
  test(`native Shift checkbox anchor is invalidated by a ${change} change`, { timeout: 60_000 }, async () => {
    const page = await mixedPage();
    try {
      await page.locator("#asset-search").fill("Library-");
      const ids = await visibleIds(page);
      await page.locator(`[data-select-media="${ids[0]}"]`).click();
      if (change === "generation") await page.evaluate(() => {
        const session = __libraryPressAudit.session();
        return session.replace(session.read());
      });
      else if (change === "search") {
        await page.locator("#asset-search").fill("Library-Bravo");
        await page.locator("#asset-search").fill("Library-");
      } else {
        const control = page.locator(`[data-media-${change}]`);
        await control.selectOption(change === "filter" ? "image" : "name");
        await control.selectOption(change === "filter" ? "all" : "original");
      }
      await page.locator(`[data-select-media="${ids[2]}"]`).click({ modifiers: ["Shift"] });
      assert.deepEqual(new Set(await page.evaluate(() => __libraryPressAudit.snapshot().selected)), new Set([ids[0], ids[2]]));
    } finally { await page.close(); }
  });

test("native Shift checkbox range keeps its anchor across view changes and rejects a stale click scope", { timeout: 60_000 }, async () => {
  const page = await mixedPage();
  try {
    await page.locator("#asset-search").fill("Library-");
    const ids = await visibleIds(page);
    await page.locator(`[data-select-media="${ids[0]}"]`).click();
    await page.locator('[data-action="media-view"][data-id="list"]').click();
    await page.locator(`[data-select-media="${ids[2]}"]`).click({ modifiers: ["Shift"] });
    assert.equal(await page.locator("[data-select-media]:checked").count(), 3);
    await page.locator('[data-action="clear-media-selection"]').click();
    await page.locator(`[data-select-media="${ids[0]}"]`).click();
    await page.evaluate((last) => {
      document.querySelector("#studio").addEventListener("click", function change(event) {
        if (event.target.dataset.selectMedia !== last) return;
        this.removeEventListener("click", change, true);
        window.__oldRangeCheckbox = event.target;
        const session = __libraryPressAudit.session();
        session.dispatch([{ type: "project.rename", name: "范围点击期间后台更新" }], session.getState().identity, "后台更新");
        __libraryPressAudit.render();
      }, true);
    }, ids[2]);
    await page.locator(`[data-select-media="${ids[2]}"]`).click({ modifiers: ["Shift"] });
    assert.equal(await page.evaluate(() => __oldRangeCheckbox.isConnected), false);
    assert.deepEqual(await page.evaluate(() => __libraryPressAudit.snapshot().selected), [ids[0]]);
    await page.evaluate(() => {
      __oldRangeCheckbox.checked = true;
      __oldRangeCheckbox.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.deepEqual(await page.evaluate(() => __libraryPressAudit.snapshot().selected), [ids[0]]);
    await page.locator(`[data-select-media="${ids[2]}"]`).click({ modifiers: ["Shift"] });
    assert.deepEqual(new Set(await page.evaluate(() => __libraryPressAudit.snapshot().selected)), new Set([ids[0], ids[2]]));
  } finally { await page.close(); }
});
async function menu(page, id) {
  await page.locator(`[data-action="media-menu"][data-id="${id}"]`).click();
  await page.locator("#media-context-menu").waitFor({ state: "visible" });
  return page.locator("#media-context-menu");
}
async function assertNoResourceDeletion(page) {
  const calls = await page.evaluate(() => [
    ...window.__libraryHostCalls,
    ...(window.__genericHostCalls || []),
  ]);
  assert.ok(
    !calls.some((call) =>
      /^(?:resources\.(?:delete|remove|references\.(?:delete|remove))|media\.assets\.(?:delete|remove)|workspace\.(?:delete|remove))$/.test(
        call.method,
      ),
    ),
    "Removing project entries must never delete managed resources or original files",
  );
}

async function observeLibraryDeletion(page) {
  // No layout reads or action replay: retain only the native events for this one fixture.
  await page.evaluate(() => {
    const events = (window.__libraryDeletionEvents = []);
    for (const type of ["pointerdown", "pointerup", "click", "pointercancel"])
      document.addEventListener(type, (event) => {
        if (!(event.target instanceof Element)) return;
        const button = event.target.closest?.("[data-action]");
        const record = {
          time: performance.now(), type, trusted: event.isTrusted,
          pointerId: event.pointerId, pointerType: event.pointerType,
          x: event.clientX, y: event.clientY, detail: event.detail,
          target: { tag: event.target.tagName, id: event.target.id, action: button?.dataset.action,
            connected: event.target.isConnected, controlConnected: button?.isConnected,
            disabled: button?.disabled, ariaDisabled: button?.getAttribute("aria-disabled") },
          state: __libraryPressAudit.snapshot(),
        };
        events.push(record);
        if (events.length > 80) events.shift();
        queueMicrotask(() => {
          record.connectedAfter = event.target.isConnected;
          record.controlConnectedAfter = button?.isConnected;
          record.defaultPrevented = event.defaultPrevented;
        });
      }, true);
  });
}

async function retainLibraryDeletionFailure(page, error) {
  const evidence = resolve(process.env.VIDEO_STUDIO_EXACT_EVIDENCE ??
    resolve(root, "artifacts/video-studio/exact-browser-duration"), "library-deletion");
  try {
    const receipt = await page.evaluate(() => ({
      events: window.__libraryDeletionEvents,
      state: __libraryPressAudit.snapshot(),
      assets: __libraryTools.read_video_project().project.assets,
      checked: [...document.querySelectorAll("[data-select-media]:checked")]
        .map((input) => input.dataset.selectMedia),
      buttons: [...document.querySelectorAll('.library-panel [data-action="select-media"],.library-panel [data-action="delete-media"]')]
        .map((button) => ({ action: button.dataset.action, connected: button.isConnected,
          disabled: button.disabled, ariaDisabled: button.getAttribute("aria-disabled"),
          bounds: button.getBoundingClientRect().toJSON() })),
      dialog: { open: document.querySelector("#media-delete-dialog")?.open,
        text: document.querySelector("#media-delete-dialog")?.textContent },
      toast: { text: document.querySelector("#toast")?.textContent,
        className: document.querySelector("#toast")?.className },
      save: document.querySelector("#save-state")?.textContent,
      writes: __libraryHostCalls.filter((call) => call.method === "media.document.set")
        .map(({ params }) => ({ key: params.key, baseRevision: params.baseRevision })),
      storedRevision: JSON.parse(localStorage.getItem("document:video-studio-current") ?? "null")?.revision,
    }));
    receipt.error = { message: error.message, stack: error.stack };
    receipt.driver = { node: process.version, platform: process.platform,
      arch: process.arch, chromium: browser.version() };
    await mkdir(evidence, { recursive: true });
    await writeFile(resolve(evidence, "receipt.json"), JSON.stringify(receipt, null, 2));
    console.error("Synthetic library deletion failure:", JSON.stringify({
      evidence, error: receipt.error.message, state: receipt.state,
      events: receipt.events?.slice(-12), assets: receipt.assets.map(({ id, name }) => ({ id, name })),
      checked: receipt.checked, dialog: receipt.dialog, toast: receipt.toast,
      save: receipt.save, writes: receipt.writes, storedRevision: receipt.storedRevision,
    }));
    await page.screenshot({ path: resolve(evidence, "screen.png"), fullPage: true });
  } catch (diagnosticError) {
    console.error("Could not retain synthetic library deletion diagnostics:", diagnosticError);
  }
}

test(
  "timeline menu deletes the pointed video segment, preserves assets and restores with one undo",
  { timeout: 60_000 },
  async () => {
    const page = await demoPage();
    try {
      const before = (await state(page)).project;
      const [first, second] = before.clips;
      await page.locator(`[data-et-clip="${first.id}"]`).click();
      const beforeMenu = await page.locator("[data-ew-seek]").inputValue();
      await page.locator(`[data-et-clip="${second.id}"]`).click({
        button: "right",
        position: { x: 20, y: 20 },
      });
      const context = page.locator("#timeline-context-menu");
      await context.waitFor({ state: "visible" });
      assert.deepEqual(await selectedClipIds(page), [second.id]);
      assert.equal(await page.locator("[data-ew-seek]").inputValue(), beforeMenu);
      assert.deepEqual((await state(page)).project, before);
      assert.match(await context.textContent(), /编辑可撤销/);
      await context.locator('[data-timeline-menu-action="remove"]').click();
      await saved(page);
      const changed = (await state(page)).project;
      assert.deepEqual(
        changed.clips.map((clip) => clip.id),
        before.clips.filter((clip) => clip.id !== second.id).map((clip) => clip.id),
        "A previously selected clip must never replace the right-click target",
      );
      assert.deepEqual(changed.assets, before.assets);
      for (const asset of before.assets)
        assert.equal(await page.locator(`[data-asset="${asset.id}"]`).count(), 1);
      await page.locator('[data-ew-action="undo"]').click();
      await saved(page);
      const undone = (await state(page)).project;
      for (const field of ["assets", "clips", "audioClips", "captions"])
        assert.deepEqual(undone[field], before[field]);
      await assertNoResourceDeletion(page);

      // A right-button gesture on a trim edge opens the menu without editing the source range.
      const edge = page.locator(`[data-et-clip="${second.id}"] [data-et-edge="right"]`);
      // Media restoration can redraw after undo; hover retries until the live edge is stable.
      await edge.hover();
      const rect = await edge.boundingBox();
      await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
      await page.mouse.down({ button: "right" });
      await page.mouse.move(rect.x - 60, rect.y + rect.height / 2, { steps: 3 });
      await page.mouse.up({ button: "right" });
      await context.waitFor({ state: "visible" });
      assert.deepEqual((await state(page)).project, undone);
      await page.keyboard.press("Escape");
      assert.equal(await context.count(), 0);
      assert.equal(
        await page
          .locator(`[data-et-clip="${second.id}"]`)
          .evaluate((element) => element === document.activeElement),
        true,
      );
    } finally {
      await page.close();
    }
  },
);

test(
  "timeline audio context menu supports keyboard deletion and undo inside a 390px viewport",
  { timeout: 60_000 },
  async () => {
    const page = await mixedPage({ width: 390, height: 844 });
    try {
      const audio = (await state(page)).project.assets.find(
        (asset) => asset.name === "Library-Alpha.wav",
      );
      // "+" would append after the narration, past what the old view shows; insert at 0 instead.
      await (await menu(page, audio.id)).locator('[data-action="insert-media-playhead"]').click();
      await saved(page);
      const before = await canonical(page),
        sequence = before.sequences[0];
      const audioClip = sequence.clips.find((clip) => clip.assetId === audio.id);
      assert.ok(audioClip);
      assert.equal(audioClip.start, 0, "插入到播放头 keeps the exact playhead position");
      const target = page.locator(`[data-et-clip="${audioClip.id}"]`);
      const context = page.locator("#timeline-context-menu");
      await page
        .locator(`[data-et-clip="${sequence.clips.find((clip) => clip.assetId !== audio.id).id}"]`)
        .focus();
      await target.click({ button: "right" });
      await context.waitFor({ state: "visible" });
      assert.deepEqual(await selectedClipIds(page), [audioClip.id]);
      await context.locator('[data-timeline-menu-action="cancel"]').click();
      assert.deepEqual(await canonical(page), before);

      for (const key of ["Shift+F10", "ContextMenu"]) {
        await target.focus();
        await page.keyboard.press(key);
        await context.waitFor({ state: "visible" });
        const bounds = await context.boundingBox();
        assert.ok(
          bounds.x >= 8 &&
            bounds.x + bounds.width <= 382 &&
            bounds.y >= 8 &&
            bounds.y + bounds.height <= 836,
        );
        assert.deepEqual(await selectedClipIds(page), [audioClip.id]);
        await page.keyboard.press("Escape");
        assert.equal(await target.evaluate((element) => element === document.activeElement), true);
      }
      await target.focus();
      await page.keyboard.press("Shift+F10");
      await context.waitFor({ state: "visible" });
      assert.equal(
        await context
          .locator('[data-timeline-menu-action="copy"]')
          .evaluate((element) => element === document.activeElement),
        true,
        "The expanded menu begins at its first available command",
      );
      await page.keyboard.press("End");
      await page.keyboard.press("ArrowUp");
      await page.screenshot({
        path: resolve(artifacts, "timeline-context-menu-390px.png"),
        fullPage: false,
      });
      assert.equal(
        await context
          .locator('[data-timeline-menu-action="remove"]')
          .evaluate((element) => element === document.activeElement),
        true,
      );
      await page.keyboard.press("Enter");
      await saved(page);
      const changed = await canonical(page);
      assert.deepEqual(
        changed.sequences[0].clips,
        sequence.clips.filter((clip) => clip.id !== audioClip.id),
      );
      assert.deepEqual(changed.assets, before.assets);
      await page.locator('[data-ew-action="undo"]').click();
      await saved(page);
      assert.deepEqual((await canonical(page)).sequences[0].clips, sequence.clips);
      await assertNoResourceDeletion(page);
    } finally {
      await page.close();
    }
  },
);

async function backgroundChangesWhileDeleting(page, assetId) {
  const before = await canonical(page);
  // Exercise the real edit/commit callback while the modal is mounted, as a
  // background publication would; no production implementation is replaced.
  // Find and click in one page task so a background render cannot detach the button in between.
  await page.locator(`[data-add-asset="${assetId}"]`).waitFor({ state: "attached" });
  await page.evaluate(
    (id) => document.querySelector(`[data-add-asset="${CSS.escape(id)}"]`).click(),
    assetId,
  );
  await page.waitForFunction(
    (count) =>
      window.__libraryTools.read_video_project({
        editor: { view: "project", path: "/sequences/0/clips" },
      }).page.total ===
      count + 1,
    before.sequences[0].clips.length,
  );
  await page.locator("#media-input").setInputFiles([fixtures[2]]);
  await page.waitForFunction(() =>
    window.__libraryTools
      .read_video_project()
      .project.assets.some((asset) => asset.name === "Library-Bravo.png"),
  );
  await saved(page);
  return (await state(page)).project;
}

test(
  "replaced or revision-stale timeline menus cannot delete another selection",
  { timeout: 60_000 },
  async () => {
    const page = await demoPage();
    try {
      const before = (await state(page)).project;
      const [first, second] = before.clips;
      await page.locator(`[data-et-clip="${first.id}"]`).click({ button: "right" });
      const staleRemove = await page
        .locator('[data-timeline-menu-action="remove"]')
        .elementHandle();
      await page.locator(`[data-et-clip="${second.id}"]`).click({ button: "right" });
      await staleRemove.evaluate((button) => button.click());
      assert.equal(await page.locator("#timeline-context-menu").isVisible(), true);
      assert.deepEqual((await state(page)).project, before);
      assert.deepEqual(await selectedClipIds(page), [second.id]);
      const replacedRemove = await page
        .locator('[data-timeline-menu-action="remove"]')
        .elementHandle();
      await page.locator("#project-name").evaluate((input) => {
        input.value = "后台更新工程名";
        input.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await saved(page);
      assert.equal(await page.locator("#timeline-context-menu").count(), 0);
      await replacedRemove.evaluate((button) => button.click());
      const after = (await state(page)).project;
      assert.equal(after.name, "后台更新工程名");
      assert.deepEqual(after.clips, before.clips);
      assert.deepEqual(after.assets, before.assets);
    } finally {
      await page.close();
    }
  },
);

test(
  "long timeline clips keep real covers through zoom, trimming and undo with fixed DOM size",
  { timeout: 60_000 },
  async () => {
    const page = await openPage();
    try {
      await page.locator("#media-input").setInputFiles(fixtures[0]);
      await page.waitForFunction(
        () => window.__libraryTools.read_video_project().project.assets.length === 1,
      );
      await saved(page);
      const asset = (await state(page)).project.assets[0];
      await page.locator(`[data-add-asset="${asset.id}"]`).click();
      await saved(page);
      const clip = (await state(page)).project.clips[0];
      const strip = page.locator(`[data-et-clip="${clip.id}"] .et-media-strip`);
      const zoom = async (value) => {
        await page.locator("[data-et-zoom]").evaluate((input, next) => {
          input.value = String(Math.log10(next));
          input.dispatchEvent(new Event("change", { bubbles: true }));
        }, value);
      };
      const coverReady = () =>
        page.waitForFunction((id) => {
          const canvas = document.querySelector(`[data-et-clip="${id}"] .et-media-strip`);
          if (!canvas || !canvas.width || !canvas.height || canvas.dataset.etMediaState !== "ready")
            return false;
          const pixels = canvas
            .getContext("2d")
            .getImageData(0, 0, canvas.width, canvas.height).data;
          let colorful = 0;
          for (let index = 0; index < pixels.length; index += 4)
            if (
              Math.max(pixels[index], pixels[index + 1], pixels[index + 2]) -
                Math.min(pixels[index], pixels[index + 1], pixels[index + 2]) >
              80
            )
              colorful++;
          return colorful > canvas.width * canvas.height * 0.05;
        }, clip.id);
      const assertCoveredTail = async () => {
        await coverReady();
        const pixels = PNG.sync.read(await strip.screenshot());
        assert.ok(pixels.width > 558, "The clip extends beyond the old eight-cover limit");
        let minimum = 255;
        let maximum = 0;
        // Source-time thumbnails now share one viewport-sized canvas. Keep the
        // original regression: media beyond the old eight-cover cutoff is decoded.
        for (let y = 5; y < 30; y++)
          for (let x = 4; x < 24; x++)
            for (let channel = 0; channel < 3; channel++) {
              const tail = pixels.data[(y * pixels.width + x + 528) * 4 + channel];
              minimum = Math.min(minimum, tail);
              maximum = Math.max(maximum, tail);
            }
        assert.ok(maximum - minimum > 60, "The tail visibly contains the decoded colorful cover");
        assert.equal(await strip.count(), 1);
        assert.equal(
          await strip.evaluate((element) => element.childElementCount),
          0,
          "Clip width does not allocate extra thumbnail elements",
        );
      };
      await zoom(100);
      await assertCoveredTail();
      await page.screenshot({
        path: resolve(artifacts, "timeline-cover-wide.png"),
        fullPage: true,
      });
      await zoom(12);
      await coverReady();
      const small = await strip.boundingBox();
      const actualScale = 10 ** Number(await page.locator("[data-et-zoom]").inputValue());
      assert.ok(small.width < 80, "Zooming out produces a narrow clip");
      assert.ok(
        Math.abs(small.width - 6 * actualScale) < 1,
        "The strip follows the actual logarithmic zoom control",
      );
      assert.equal(small.height, 32, "Source thumbnails retain their timeline strip height");
      assert.equal(await strip.count(), 1);
      await zoom(100);
      const edge = await page
        .locator(`[data-et-clip="${clip.id}"] [data-et-edge="right"]`)
        .boundingBox();
      await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
      await page.mouse.down();
      await page.mouse.move(edge.x + edge.width / 2 - 20, edge.y + edge.height / 2, { steps: 4 });
      await page.mouse.up();
      await saved(page);
      assert.equal((await state(page)).project.clips[0].outFrame, 174);
      await assertCoveredTail();
      await page.locator('[data-ew-action="undo"]').click();
      await saved(page);
      assert.equal((await state(page)).project.clips[0].outFrame, clip.outFrame);
      await assertCoveredTail();
    } finally {
      await page.close();
    }
  },
);

test(
  "used demo deletion supports cancellation, confirmation, undo and a durable reload",
  { timeout: 60_000 },
  async () => {
    const page = await demoPage();
    try {
      const before = (await state(page)).project;
      const asset = before.assets.find((item) => item.kind === "demo");
      assert.ok(before.clips.some((clip) => clip.assetId === asset.id));
      await (await menu(page, asset.id)).locator('[data-action="delete-media"]').click();
      const dialog = page.locator("#media-delete-dialog");
      await dialog.waitFor({ state: "visible" });
      assert.match(await dialog.textContent(), /片段|成片|时间轴/);
      await page.keyboard.press("Escape");
      assert.equal(await dialog.isVisible(), false);
      assert.deepEqual((await state(page)).project, before);
      await (await menu(page, asset.id)).locator('[data-action="delete-media"]').click();
      await dialog.locator('[data-action="confirm-delete-media"]').click();
      await page.waitForFunction(
        (id) =>
          !window.__libraryTools
            .read_video_project()
            .project.assets.some((asset) => asset.id === id),
        asset.id,
      );
      await saved(page);
      const removed = (await state(page)).project;
      assert.ok(!removed.clips.some((clip) => clip.assetId === asset.id));
      assert.equal(removed.assets.length, before.assets.length - 1);
      await page.locator('[data-ew-action="undo"]').click();
      await saved(page);
      assert.deepEqual((await state(page)).project.assets, before.assets);
      assert.deepEqual((await state(page)).project.clips, before.clips);
      await (await menu(page, asset.id)).locator('[data-action="delete-media"]').click();
      await dialog.locator('[data-action="confirm-delete-media"]').click();
      await saved(page);
      await page.reload();
      await ready(page);
      assert.ok(!(await state(page)).project.assets.some((item) => item.id === asset.id));
      assert.equal(await page.locator(`[data-select-media="${asset.id}"]`).count(), 0);
      await assertNoResourceDeletion(page);
    } finally {
      await page.close();
    }
  },
);

test(
  "large, small and list library views keep saved preferences across reload",
  { timeout: 60_000 },
  async () => {
    const page = await mixedPage();
    try {
      const before = (await state(page)).project;
      let largeCardWidth;
      for (const view of ["large", "small", "list"]) {
        await page.waitForFunction(
          () =>
            window.__libraryTools.read_video_project().missingAssetIds.length === 0 &&
            document.querySelectorAll(".asset-card.missing").length === 0,
        );
        await page.locator(`[data-action="media-view"][data-id="${view}"]`).click();
        assert.equal(await page.locator(".asset-list").getAttribute("data-view"), view);
        await page.locator(".asset-list [data-asset]").first().scrollIntoViewIfNeeded();
        const firstCard = await page.locator(".asset-list [data-asset]").nth(0).boundingBox();
        if (view === "large") largeCardWidth = firstCard.width;
        if (view === "small") {
          const secondCard = await page.locator(".asset-list [data-asset]").nth(1).boundingBox();
          assert.ok(
            firstCard.width < largeCardWidth * 0.6,
            "Small thumbnails are visibly narrower than large thumbnails",
          );
          assert.ok(
            Math.abs(firstCard.y - secondCard.y) < 1 && secondCard.x > firstCard.x,
            "The desktop small view places two cards in the same row",
          );
        }
        await page.screenshot({ path: resolve(artifacts, `library-${view}.png`), fullPage: true });
        await page.reload();
        await ready(page);
        await page.waitForFunction(
          (value) => document.querySelector(".asset-list")?.dataset.view === value,
          view,
        );
        assert.deepEqual(
          (await state(page)).project,
          before,
          "View preferences do not revise the video edit",
        );
      }
    } finally {
      await page.close();
    }
  },
);

test(
  "background edits preserve deletion review and require confirmation of the updated scope",
  { timeout: 60_000 },
  async () => {
    const page = await demoPage();
    try {
      const before = (await state(page)).project;
      const asset = before.assets.find((item) => item.kind === "demo");
      await (await menu(page, asset.id)).locator('[data-action="delete-media"]').click();
      const dialog = page.locator("#media-delete-dialog");
      await dialog.waitFor({ state: "visible" });
      const mountedDialog = await dialog.elementHandle();
      assert.match(await dialog.textContent(), /移除\s+1\s+个画面片段/);
      const changed = await backgroundChangesWhileDeleting(page, asset.id);
      assert.equal(
        await mountedDialog.evaluate((element) => element.isConnected && element.open),
        true,
        "A background commit keeps the same review dialog mounted",
      );
      assert.match(
        await dialog.textContent(),
        /移除\s+1\s+个画面片段/,
        "The displayed scope stays the one the user initially reviewed",
      );
      await dialog.locator('[data-action="confirm-delete-media"]').click();
      await page.waitForFunction(() =>
        document.querySelector("#toast")?.textContent?.includes("工程已更新"),
      );
      assert.equal(await dialog.isVisible(), true);
      assert.match(await dialog.textContent(), /移除\s+2\s+个画面片段/);
      assert.deepEqual(
        (await state(page)).project,
        changed,
        "The first confirmation refreshes the scope without deleting anything",
      );
      await dialog.locator('[data-action="confirm-delete-media"]').click();
      await dialog.waitFor({ state: "hidden" });
      await saved(page);
      const removed = (await state(page)).project;
      assert.ok(!removed.assets.some((item) => item.id === asset.id));
      assert.ok(
        (await canonical(page)).sequences.every(
          (sequence) =>
            !sequence.clips.some((clip) => clip.kind === "media" && clip.assetId === asset.id),
        ),
        "Deletion also removes the newly added overlay from the canonical sequence",
      );
      assert.ok(
        removed.assets.some((item) => item.name === "Library-Bravo.png"),
        "Content published during review survives the deletion",
      );
      assert.deepEqual(
        removed.clips.map((clip) => clip.id),
        changed.clips.filter((clip) => clip.assetId !== asset.id).map((clip) => clip.id),
      );
      await page.reload();
      await ready(page);
      assert.deepEqual((await state(page)).project, removed);
      await assertNoResourceDeletion(page);
    } finally {
      await page.close();
    }
  },
);

for (const dismissal of ["button", "Escape"]) {
  test(
    `cancelling deletion with ${dismissal} redraws background edits without removing media`,
    { timeout: 60_000 },
    async () => {
      const page = await demoPage();
      try {
        const before = (await state(page)).project;
        const beforeCanonical = await canonical(page);
        const asset = before.assets.find((item) => item.kind === "demo");
        await (await menu(page, asset.id)).locator('[data-action="delete-media"]').click();
        const dialog = page.locator("#media-delete-dialog");
        await dialog.waitFor({ state: "visible" });
        const changed = await backgroundChangesWhileDeleting(page, asset.id);
        const changedCanonical = await canonical(page);
        const imported = changed.assets.find((item) => item.name === "Library-Bravo.png");
        assert.equal(
          await page.locator(`[data-asset="${imported.id}"]`).count(),
          0,
          "Background commits defer library drawing until review ends",
        );
        if (dismissal === "Escape") await page.keyboard.press("Escape");
        else await dialog.locator('[data-action="close-dialog"]').last().click();
        await dialog.waitFor({ state: "hidden" });
        await page.locator(`[data-asset="${imported.id}"]`).waitFor();
        const added = changedCanonical.sequences[0].clips.filter(
          (clip) => !beforeCanonical.sequences[0].clips.some((previous) => previous.id === clip.id),
        );
        assert.equal(added.length, 1);
        assert.equal(await page.locator(`[data-et-clip="${added[0].id}"]`).isVisible(), true);
        assert.deepEqual(await canonical(page), changedCanonical);
        assert.deepEqual((await state(page)).project, changed);
        await assertNoResourceDeletion(page);
      } finally {
        await page.close();
      }
    },
  );
}

test(
  "type filtering and name or duration sorting apply to the visible selection only",
  { timeout: 60_000 },
  async () => {
    const page = await mixedPage();
    try {
      const project = (await state(page)).project;
      for (const kind of ["video", "audio", "image", "demo"]) {
        await page.locator("[data-media-filter]").selectOption(kind);
        const ids = await visibleIds(page);
        assert.ok(ids.length > 0);
        assert.ok(
          ids.every((id) => project.assets.find((asset) => asset.id === id)?.kind === kind),
          `The ${kind} filter must only show matching media`,
        );
      }
      await page.locator("[data-media-filter]").selectOption("all");
      await page.locator("#asset-search").fill("Library-");
      await page.locator("[data-media-sort]").selectOption("name");
      const named = project.assets
        .filter((asset) => asset.name.startsWith("Library-"))
        .sort((a, b) => a.name.localeCompare(b.name));
      assert.deepEqual(
        await visibleIds(page),
        named.map((asset) => asset.id),
      );
      await page.locator("[data-media-sort]").selectOption("duration");
      const durations = (await visibleIds(page)).map(
        (id) => project.assets.find((asset) => asset.id === id).durationFrames,
      );
      assert.deepEqual(
        durations,
        [...durations].sort((a, b) => b - a),
      );
      await page.locator("[data-media-sort]").selectOption("original");
      assert.deepEqual(
        await visibleIds(page),
        project.assets
          .filter((asset) => asset.name.startsWith("Library-"))
          .map((asset) => asset.id),
      );
      await page.locator('[data-action="select-media"]').click();
      const checked = await page
        .locator("[data-select-media]:checked")
        .evaluateAll((items) => items.map((item) => item.dataset.selectMedia));
      assert.deepEqual(new Set(checked), new Set(named.map((asset) => asset.id)));
      assert.deepEqual((await state(page)).project, project);
    } finally {
      await page.close();
    }
  },
);

test(
  "multi-select deletion includes images, preserves unrelated clips and never deletes the resources",
  { timeout: 60_000 },
  async () => {
    const page = await mixedPage();
    try {
      await observeLibraryDeletion(page);
      const before = (await state(page)).project;
      const imported = before.assets.filter((asset) => asset.name.startsWith("Library-"));
      assert.ok(imported.some((asset) => asset.kind === "image"));
      await page.locator("#asset-search").fill("Library-");
      await page.locator('[data-action="select-media"]').click();
      await page.locator('[data-action="delete-media"]').first().click();
      await page.waitForFunction(
        () =>
          !window.__libraryTools
            .read_video_project()
            .project.assets.some((asset) => asset.name.startsWith("Library-")),
      );
      await saved(page);
      assert.equal(
        await page.locator("#media-delete-dialog").isVisible(),
        false,
        "Unused assets do not need the used-clip confirmation",
      );
      const after = (await state(page)).project;
      assert.deepEqual(after.clips, before.clips);
      assert.deepEqual(after.audioClips, before.audioClips);
      assert.equal(after.assets.length, before.assets.length - imported.length);
      await page.reload();
      await ready(page);
      assert.ok(
        !(await state(page)).project.assets.some((asset) =>
          imported.some((item) => item.id === asset.id),
        ),
      );
      await assertNoResourceDeletion(page);
    } catch (error) {
      await retainLibraryDeletionFailure(page, error);
      throw error;
    } finally {
      await page.close();
    }
  },
);

async function pressLibraryAction(page, name) {
  const button = page.locator(`.library-panel [data-action="${name}"]`).first();
  await button.hover();
  const box = await button.boundingBox(), element = await button.elementHandle();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  return { box, element };
}

for (const name of ["select-media", "delete-media"])
  test(`a native ${name} click survives background media restoration without replaying the action`, async () => {
    const page = await mixedPage();
    try {
      const before = (await state(page)).project;
      await page.locator("#asset-search").fill("Library-");
      if (name === "delete-media") await page.locator('[data-action="select-media"]').click();
      const { element } = await pressLibraryAction(page, name);
      await page.evaluate(() => __libraryPressAudit.restore());
      assert.equal(await element.evaluate((button) => button.isConnected), true);
      await page.mouse.up();
      await page.waitForFunction(() => !__libraryPressAudit.pressed());
      if (name === "select-media") {
        assert.equal(await page.locator("[data-select-media]:checked").count(), 3);
        assert.deepEqual((await state(page)).project, before);
      } else {
        await page.waitForFunction(() => !__libraryTools.read_video_project().project.assets.some((asset) => asset.name.startsWith("Library-")));
        await saved(page);
        await page.locator('[data-ew-action="undo"]').click();
        await saved(page);
        assert.deepEqual((await state(page)).project.assets, before.assets);
        await assertNoResourceDeletion(page);
      }
    } finally { await page.close(); }
  });

for (const cancellation of ["Escape", "blur", "visibility", "pointercancel", "outside release"])
  test(`a ${cancellation} cancellation releases a deferred library render and consumes the old pointer click`, async () => {
    const page = await mixedPage();
    try {
      await page.locator("#asset-search").fill("Library-");
      const before = (await state(page)).project, { box, element } = await pressLibraryAction(page, "select-media");
      await page.evaluate(() => __libraryPressAudit.restore());
      if (cancellation === "Escape") await page.keyboard.press("Escape");
      else if (cancellation === "blur") await page.evaluate(() => window.dispatchEvent(new Event("blur")));
      else if (cancellation === "visibility") await page.evaluate(() => {
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        document.dispatchEvent(new Event("visibilitychange"));
        delete document.hidden;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      else if (cancellation === "pointercancel") await page.dispatchEvent(".library-panel", "pointercancel", { pointerId: 1, isPrimary: true });
      else await page.mouse.move(box.x + box.width + 200, box.y + box.height / 2);
      await page.mouse.up();
      await page.waitForFunction(() => !__libraryPressAudit.pressed());
      await page.waitForFunction((button) => !button.isConnected, element);
      assert.equal(await page.locator("[data-select-media]:checked").count(), 0);
      assert.deepEqual((await state(page)).project, before);
      await page.locator('[data-action="select-media"]').focus();
      await page.keyboard.press("Enter");
      assert.equal(await page.locator("[data-select-media]:checked").count(), 3);
    } finally { await page.close(); }
  });

for (const change of ["revision", "generation", "selection", "search", "filter"])
  test(`a library delete press cannot survive a ${change} scope change`, async () => {
    const page = await mixedPage();
    try {
      await page.locator("#asset-search").fill("Library-");
      await page.locator('[data-action="select-media"]').click();
      const { element } = await pressLibraryAction(page, "delete-media");
      await page.evaluate(() => __libraryPressAudit.restore());
      if (change === "revision") await page.evaluate(() => {
        const session = __libraryPressAudit.session();
        session.dispatch([{ type: "project.rename", name: "后台编辑" }], session.getState().identity, "后台编辑");
      });
      else if (change === "generation") await page.evaluate(() => {
        const session = __libraryPressAudit.session();
        return session.replace(session.read());
      });
      else if (change === "selection") await page.locator("[data-select-media]").first().evaluate((input) => {
        input.checked = false; input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      else if (change === "search") await page.locator("#asset-search").fill("Library-Bravo");
      else await page.locator("[data-media-filter]").selectOption("image");
      await page.evaluate(() => __libraryPressAudit.restore());
      const changed = (await state(page)).project;
      assert.equal(await element.evaluate((button) => button.isConnected), false);
      await page.mouse.up();
      await page.waitForFunction(() => !__libraryPressAudit.pressed());
      assert.deepEqual((await state(page)).project, changed);
      assert.equal(changed.assets.filter((asset) => asset.name.startsWith("Library-")).length, 3);
    } finally { await page.close(); }
  });

test("a native touch click survives a deferred library refresh and releases its press", async () => {
  const page = await mixedPage();
  try {
    await page.locator("#asset-search").fill("Library-");
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    const button = page.locator('[data-action="select-media"]');
    await button.hover();
    const box = await button.boundingBox();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
    assert.equal(await page.evaluate(() => __libraryPressAudit.pressed()), true);
    await page.evaluate(() => __libraryPressAudit.restore());
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForFunction(() => !__libraryPressAudit.pressed());
    assert.equal(await page.locator("[data-select-media]:checked").count(), 3);
  } finally { await page.close(); }
});

test("a native touch release without a delivered click cannot hold library rendering indefinitely", async () => {
  const page = await mixedPage();
  try {
    await page.locator("#asset-search").fill("Library-");
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    const button = page.locator('[data-action="select-media"]');
    await button.hover();
    const box = await button.boundingBox(), element = await button.elementHandle();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
    await page.evaluate(async () => {
      await __libraryPressAudit.restore();
      document.addEventListener("click", (event) => event.stopPropagation(), { capture: true, once: true });
    });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForFunction(() => !__libraryPressAudit.pressed());
    await page.waitForFunction((button) => !button.isConnected, element);
    assert.equal(await page.locator("[data-select-media]:checked").count(), 0);
    await button.click();
    assert.equal(await page.locator("[data-select-media]:checked").count(), 3);
  } finally { await page.close(); }
});

test(
  "failed project persistence leaves an unused image available for a safe deletion retry",
  { timeout: 60_000 },
  async () => {
    const page = await mixedPage();
    try {
      const before = (await state(page)).project;
      const image = before.assets.find((asset) => asset.kind === "image");
      await page.evaluate(() => {
        window.__libraryFailProjectSave = true;
      });
      await (await menu(page, image.id)).locator('[data-action="delete-media"]').click();
      await page.waitForFunction(() =>
        document.querySelector("#toast")?.textContent?.includes("模拟素材删除保存失败"),
      );
      assert.deepEqual((await state(page)).project, before);
      await page.evaluate(() => {
        window.__libraryFailProjectSave = false;
      });
      await (await menu(page, image.id)).locator('[data-action="delete-media"]').click();
      await page.waitForFunction(
        (id) =>
          !window.__libraryTools
            .read_video_project()
            .project.assets.some((asset) => asset.id === id),
        image.id,
      );
      await saved(page);
      await assertNoResourceDeletion(page);
    } finally {
      await page.close();
    }
  },
);

async function checkContextMenu(viewport, artifact) {
  const page = await mixedPage(viewport);
  try {
    await page.locator('[data-action="media-view"][data-id="list"]').click();
    await page.locator("[data-media-filter]").selectOption("video");
    const before = await state(page);
    const asset = before.project.assets.find((item) => item.kind === "video");
    const card = page.locator(`.asset-list [data-asset="${asset.id}"]`);
    await card.scrollIntoViewIfNeeded();
    const box = await card.boundingBox();
    await card.click({
      button: "right",
      position: { x: Math.max(2, box.width - 5), y: Math.max(2, box.height - 5) },
    });
    const popup = page.locator("#media-context-menu");
    await popup.waitFor({ state: "visible" });
    const bounds = await popup.boundingBox();
    assert.ok(
      bounds.x >= 0 &&
        bounds.y >= 0 &&
        bounds.x + bounds.width <= viewport.width + 1 &&
        bounds.y + bounds.height <= viewport.height + 1,
      "A pointer-opened menu stays inside the viewport",
    );
    assert.equal(
      await page.locator("#studio .workspace.editor-source-mode").count(),
      0,
      "Right-clicking must not switch or start the source preview",
    );
    // Narrow (≤900px) panels show the library in place of the preview; the menu must not swap it away.
    assert.equal(
      await page
        .locator(viewport.width > 900 ? "[data-ew-canvas]" : "#studio .library-panel")
        .isVisible(),
      true,
      "Right-clicking must not switch or start the source preview",
    );
    assert.deepEqual((await state(page)).project, before.project);
    assert.equal((await state(page)).playheadFrame, before.playheadFrame);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    await page.screenshot({ path: resolve(artifacts, artifact) });
    assert.equal(await popup.isVisible(), true, "The menu stays visible through browser painting");
    await page.keyboard.press("Escape");
    assert.equal(await popup.isVisible(), false);
    await menu(page, asset.id);
    await page.locator(".section-title h2").first().click();
    assert.equal(await popup.isVisible(), false);
    assert.equal(
      await page
        .locator(viewport.width > 900 ? "[data-ew-canvas]" : "#studio .library-panel")
        .isVisible(),
      true,
    );
    assert.equal(await page.locator("#studio .workspace.editor-source-mode").count(), 0);
    assert.deepEqual((await state(page)).project, before.project);
  } finally {
    await page.close();
  }
}

test(
  "desktop material context menus support Escape and outside clicks without preview side effects",
  { timeout: 60_000 },
  async () => {
    await checkContextMenu({ width: 1440, height: 1000 }, "library-menu-desktop.png");
  },
);

test(
  "material keyboard menus and deletion remain available beside the canonical timeline",
  { timeout: 60_000 },
  async () => {
    const page = await openPage();
    let releaseMedia;
    const mediaGate = new Promise((resolve) => {
      releaseMedia = resolve;
    });
    let markRequested;
    const mediaRequested = new Promise((resolve) => {
      markRequested = resolve;
    });
    await page.route("**/demo-narration.mp3", async (route) => {
      markRequested();
      await mediaGate;
      await route.continue();
    });
    try {
      await page.locator('[data-action="demo"]').first().click();
      await mediaRequested;
      await saved(page);
      const before = (await state(page)).project;
      const asset = before.assets.find((item) => item.kind === "demo");
      const card = page.locator(`.asset-list [data-asset="${asset.id}"]`);
      const popup = page.locator("#media-context-menu");
      await card.focus();
      const originalCard = await card.elementHandle();
      releaseMedia();
      await page.waitForFunction((element) => !element.isConnected, originalCard);
      assert.equal(
        await card.evaluate((element) => element === document.activeElement),
        true,
        "Finishing a background media restore preserves the focused material card",
      );
      for (const key of ["Shift+F10", "ContextMenu"]) {
        await card.focus();
        await page.keyboard.press(key);
        await popup.waitFor({ state: "visible" });
        await page.keyboard.press("Escape");
        await popup.waitFor({ state: "hidden" });
      }
      assert.equal(await page.locator("[data-ew-canvas]").isVisible(), true);
      await card.focus();
      await page.keyboard.press("Delete");
      const dialog = page.locator("#media-delete-dialog");
      await dialog.waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      assert.deepEqual((await state(page)).project, before);
      await card.focus();
      await page.keyboard.press("Backspace");
      await dialog.waitFor({ state: "visible" });
      await dialog.locator('[data-action="confirm-delete-media"]').click();
      await saved(page);
      assert.equal(
        (await canonical(page)).assets.some((item) => item.id === asset.id),
        false,
      );
      await page.locator('[data-ew-action="undo"]').click();
      await saved(page);
      assert.equal(
        (await canonical(page)).assets.some((item) => item.id === asset.id),
        true,
      );
      await assertNoResourceDeletion(page);
    } finally {
      releaseMedia();
      await page.close();
    }
  },
);

test(
  "390px material context menus stay within the viewport without starting playback",
  { timeout: 60_000 },
  async () => {
    await checkContextMenu({ width: 390, height: 844 }, "library-menu-mobile.png");
  },
);

test(
  "late media decoding and programmatic scroll keep an open context menu actionable",
  { timeout: 60_000 },
  async () => {
    const page = await openPage();
    let releaseMedia;
    const mediaGate = new Promise((resolve) => {
      releaseMedia = resolve;
    });
    let markRequested;
    const mediaRequested = new Promise((resolve) => {
      markRequested = resolve;
    });
    await page.route("**/demo-narration.mp3", async (route) => {
      markRequested();
      await mediaGate;
      await route.continue();
    });
    try {
      await page.locator('[data-action="demo"]').first().click();
      await mediaRequested;
      await saved(page);
      const before = (await state(page)).project;
      const asset = before.assets.find((item) => item.kind === "demo");
      const popup = await menu(page, asset.id);
      await page.locator(".library-panel").evaluate(async (element) => {
        element.dispatchEvent(new Event("scroll", { bubbles: true }));
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      assert.equal(await popup.isVisible(), true);
      const originalCard = await page.locator(`[data-asset="${asset.id}"]`).elementHandle();
      releaseMedia();
      // Real audio decoding finishes restoreManagedMedia, which redraws the library.
      await page.waitForFunction((element) => !element.isConnected, originalCard);
      assert.equal(await popup.isVisible(), true, "A completed media restore keeps the menu open");
      await popup.locator('[data-action="delete-media"]').click();
      await page.locator("#media-delete-dialog").waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      assert.deepEqual((await state(page)).project, before);
      await assertNoResourceDeletion(page);
    } finally {
      releaseMedia();
      await page.close();
    }
  },
);

test("native library search retains its editor across a background render between focus and text input", async () => {
  const page = await mixedPage();
  try {
    await page.evaluate(() => {
      const search = document.querySelector('#asset-search');
      window.__searchBefore = search;
      window.__searchFocusEvents = [];
      let once = false;
      document.addEventListener('focusin', event => {
        if (event.target.id !== 'asset-search' || once) return;
        once = true;
        queueMicrotask(() => {
          __libraryPressAudit.render();
          __searchFocusEvents.push({connected: search.isConnected, active: document.activeElement?.id});
        });
      });
    });
    await page.locator('#asset-search').fill('Library-');
    const receipt = await page.evaluate(() => ({events: __searchFocusEvents, value: document.querySelector('#asset-search').value, retained: __searchBefore === document.querySelector('#asset-search')}));
    await page.locator('[data-action="select-media"]').click();
    assert.equal(await page.locator('[data-select-media]:checked').count(), 3);
    assert.equal(receipt.value, "Library-");
    assert.deepEqual(receipt.events, [{ connected: true, active: "asset-search" }]);
    assert.equal(receipt.retained, true, 'Background presentation must keep the actual search input connected');
  } finally { await page.close(); }
});


test("native library search composition remains connected through full and media refreshes", async () => {
  const page = await mixedPage(), client = await page.context().newCDPSession(page);
  try {
    await page.locator('#asset-search').click();
    await page.evaluate(() => {
      __searchBefore = document.querySelector('#asset-search');
      __searchComposition = [];
      for (const name of ['compositionstart', 'compositionupdate', 'compositionend', 'input'])
        __searchBefore.addEventListener(name, event => __searchComposition.push({type: event.type, trusted: event.isTrusted, composing: event.isComposing}));
    });
    await client.send('Input.imeSetComposition', {text: '素材', selectionStart: 2, selectionEnd: 2});
    await page.evaluate(async () => { __libraryPressAudit.render(); await __libraryPressAudit.restore(); });
    assert.equal(await page.evaluate(() => __searchBefore.isConnected && document.activeElement === __searchBefore), true);
    await client.send('Input.imeSetComposition', {text: '素材片', selectionStart: 3, selectionEnd: 3});
    await client.send('Input.insertText', {text: '素材片'});
    assert.equal(await page.locator('#asset-search').inputValue(), '素材片');
    assert.equal(await page.evaluate(() => __searchBefore === document.querySelector('#asset-search')), true);
    const composition = await page.evaluate(() => __searchComposition);
    assert.ok(composition.some(event => event.type === 'compositionend'));
    assert.ok(composition.some(event => event.type === 'input' && event.trusted && event.composing), JSON.stringify(composition));
    assert.equal((await visibleIds(page)).length, 0);
    await page.locator('#asset-search').fill('Library-');
    await page.locator('[data-action="select-media"]').click();
    assert.equal(await page.locator('[data-select-media]:checked').count(), 3);
  } finally { await client.detach(); await page.close(); }
});

test("library search applies explicit filter clears and retains the live editor through view changes", async () => {
  const page = await mixedPage();
  try {
    await page.locator('#asset-search').fill('Library-');
    await page.evaluate(() => { __searchBefore = document.querySelector('#asset-search'); });
    await page.locator('[data-action="media-view"][data-id="list"]').click();
    assert.equal(await page.locator('[data-action="media-view"][data-id="list"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.evaluate(() => __searchBefore === document.querySelector('#asset-search')), true);
    await page.locator('#asset-search').fill('no-matching-library-item');
    await page.locator('#asset-search').focus();
    // An explicit action can clear the query while the search input still has focus.
    await page.evaluate(() => document.querySelector('[data-action="clear-media-filter"]').click());
    assert.equal(await page.locator('#asset-search').inputValue(), '');
    assert.equal((await visibleIds(page)).length, (await state(page)).project.assets.length);
    assert.equal(await page.evaluate(() => __searchBefore === document.querySelector('#asset-search')), true);
  } finally { await page.close(); }
});

test("a same-id project replacement retires the previous native library search editor", async () => {
  const page = await mixedPage();
  try {
    await page.locator('#asset-search').fill('Library-');
    const project = (await state(page)).project;
    project.name = 'Search generation replacement';
    await page.evaluate(() => { __searchBefore = document.querySelector('#asset-search'); });
    await page.locator('#project-input').setInputFiles({name: 'search-project.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(project))});
    await page.waitForFunction(() => __libraryTools.read_video_project().project.name === 'Search generation replacement');
    await saved(page);
    await page.waitForFunction(() => document.querySelector('#project-input').value === '');
    assert.equal(await page.evaluate(() => __searchBefore.isConnected), false);
    assert.equal(await page.evaluate(() => __searchBefore === document.querySelector('#asset-search')), false);
    assert.equal(await page.locator('#asset-search').inputValue(), "");
    await page.locator('#asset-search').fill('Library-');
    await page.locator('[data-action="select-media"]').click();
    assert.equal(await page.locator('[data-select-media]:checked').count(), 3);
  } finally { await page.close(); }
});

test("library keyword search recovers from combined filters and preserves sort, selection and project", async () => {
  const page = await mixedPage();
  try {
    // Exercise the default workspace as well as the compatibility view used by this fixture.
    await page.goto(url);
    await ready(page);
    const before = await canonical(page);
    const video = (await state(page)).project.assets.find((asset) => asset.kind === "video");
    const search = page.locator("#asset-search");
    const clear = page.locator('[data-action="clear-media-filter"]');
    await page.locator('[data-action="media-view"][data-id="list"]').click();
    await page.locator("[data-media-sort]").selectOption("name");
    await page.locator("[data-media-filter]").selectOption("video");
    await search.fill("  Ｚｕｌｕ   视频 Library  ");
    assert.deepEqual(await visibleIds(page), [video.id]);
    assert.equal(await clear.isVisible(), true);
    await page.locator(`[data-select-media="${video.id}"]`).check();
    await search.fill("图片");
    assert.equal(await page.getByText("没有匹配的素材", { exact: true }).isVisible(), true);
    assert.equal(await clear.count(), 1);
    await clear.click();
    assert.equal(await search.inputValue(), "");
    assert.equal(await search.evaluate(input => input === document.activeElement), true);
    assert.equal(await page.locator("[data-media-filter]").inputValue(), "all");
    assert.equal(await page.locator("[data-media-sort]").inputValue(), "name");
    assert.equal(await page.locator(".asset-list").getAttribute("data-view"), "list");
    assert.equal(await page.locator(`[data-select-media="${video.id}"]`).isChecked(), true);
    assert.deepEqual(await canonical(page), before);
  } finally { await page.close(); }
});

test("hidden library selections are disclosed and can be trimmed to the current results", async () => {
  const page = await mixedPage();
  try {
    const before = await canonical(page);
    const search = page.locator("#asset-search");
    await search.fill("Library-");
    await page.locator('[data-action="select-media"]').click();
    await search.fill("Bravo");
    assert.match(await page.locator(".media-selection-bar").innerText(), /2 份不在当前结果/);
    await page.locator('.media-selection-bar [data-action="delete-media"]').click();
    const dialog = page.locator("#media-delete-dialog");
    assert.equal(await dialog.isVisible(), true);
    assert.match(await dialog.innerText(), /2 份不在当前筛选结果/);
    assert.doesNotMatch(await dialog.innerText(), /这些素材正在工程中使用/);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(await canonical(page), before);
    await page.locator(".library-panel").screenshot({ path: resolve(artifacts, "library-filtered-selection.png") });
    await page.locator('[data-action="keep-visible-selection"]').click();
    await page.locator('[data-action="clear-media-filter"]').click();
    const checked = page.locator("[data-select-media]:checked");
    assert.equal(await checked.count(), 1);
    assert.equal(await checked.getAttribute("data-select-media"), (await state(page)).project.assets.find(asset => asset.name === "Library-Bravo.png").id);
    assert.deepEqual(await canonical(page), before);
  } finally { await page.close(); }
});

test("slash focuses library search on narrow screens and Escape respects active composition", async () => {
  const page = await mixedPage();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('button[data-narrow-panel="viewer"]').click();
    const search = page.locator("#asset-search");
    await page.keyboard.press("/");
    assert.equal(await search.evaluate(input => input === document.activeElement), true);
    await search.fill("Alpha");
    await page.keyboard.press("/");
    assert.equal(await search.inputValue(), "Alpha/");
    await search.dispatchEvent("keydown", { key: "Escape", isComposing: true, bubbles: true });
    assert.equal(await search.inputValue(), "Alpha/");
    await page.keyboard.press("Escape");
    assert.equal(await search.inputValue(), "");
    assert.equal(await search.evaluate(input => input === document.activeElement), true);
    assert.equal(await page.locator(".library-panel").evaluate(el => el.scrollWidth <= el.clientWidth), true);
  } finally { await page.close(); }
});

async function openLibraryDocument(page, project, beforeSwitch) {
  await page.locator("#project-input").setInputFiles({
    name: "synthetic-project.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(project)),
  });
  if (beforeSwitch) await beforeSwitch();
  await page.waitForFunction(
    (name) => __libraryTools.read_video_project().project.name === name &&
      document.querySelector("#project-input").value === "",
    project.name,
    { timeout: 10000 },
  );
  await saved(page);
}

test("library resume restores matching type preferences without hiding a replacement project", { timeout: 60_000 }, async () => {
  const page = await mixedPage();
  try {
    const filter = page.locator("[data-media-filter]");
    await page.locator('[data-action="media-view"][data-id="list"]').click();
    await page.locator("[data-media-sort]").selectOption("name");
    await filter.selectOption("image");
    await page.reload();
    await ready(page);
    assert.equal(await filter.inputValue(), "image");
    assert.equal((await visibleIds(page)).length, 1);
    await page.locator("[data-select-media]").check();
    await page.locator("#asset-search").fill("no result");
    const project = (await state(page)).project;
    project.id = "replacement-project";
    project.name = "Fresh library";
    await openLibraryDocument(page, project);
    assert.equal(await filter.inputValue(), "all");
    assert.equal(await page.locator("#asset-search").inputValue(), "");
    assert.equal(await page.locator(".media-selection-bar").count(), 0);
    assert.equal((await visibleIds(page)).length, project.assets.length);
    await page.reload();
    await ready(page);
    assert.equal(await filter.inputValue(), "all");
    assert.equal(await page.locator("[data-media-sort]").inputValue(), "name");
    assert.equal(await page.locator(".asset-list").getAttribute("data-view"), "list");
  } finally { await page.close(); }
});

test("library resume ignores another project's saved type and a filter that no longer matches", { timeout: 60_000 }, async () => {
  const page = await mixedPage();
  try {
    const filter = page.locator("[data-media-filter]");
    await filter.selectOption("image");
    const key = "video-studio-media-library-view-v1";
    await page.evaluate((key) => {
      const prefs = JSON.parse(localStorage.getItem(key));
      localStorage.setItem(key, JSON.stringify({ ...prefs, filterProjectId: "not-current" }));
    }, key);
    await page.reload();
    await ready(page);
    assert.equal(await filter.inputValue(), "all");
    await filter.selectOption("video");
    const current = (await state(page)).project;
    current.assets = current.assets.filter((asset) => asset.kind !== "video");
    current.name = "No playable originals";
    await openLibraryDocument(page, current);
    await filter.selectOption("video");
    assert.deepEqual(await visibleIds(page), []);
    await page.reload();
    await ready(page);
    assert.equal(await filter.inputValue(), "all");
    assert.equal((await visibleIds(page)).length, current.assets.length);
  } finally { await page.close(); }
});

test("library resume isolates drafts and scroll when the replacement uses the same id", { timeout: 60_000 }, async () => {
  const page = await mixedPage();
  try {
    const project = (await state(page)).project;
    project.name = "Updated file with the same id";
    await page.locator('.rail [data-tab="ai"]').click();
    await page.locator("#ai-prompt").fill("previous document only");
    await page.locator(`[data-clip="${project.clips[0].id}"]`).click();
    const trim = page.locator("#trim-out");
    const committed = await trim.inputValue();
    assert.notEqual(committed, "3");
    await trim.fill("3");
    await page.evaluate(() => __libraryPressAudit.render());
    assert.equal(await trim.inputValue(), "3", "ordinary refresh keeps the pending edit");
    await page.locator('.rail [data-tab="media"]').click();
    const panel = page.locator(".library-panel");
    const before = await panel.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      return element.scrollTop;
    });
    assert.ok(before > 0);
    await openLibraryDocument(page, project, async () => {
      const dialog = page.locator("#project-switch-dialog[open]");
      assert.match(await dialog.innerText(), /AI 制作输入框/);
      assert.notEqual((await state(page)).project.name, project.name);
      assert.equal(await dialog.getByRole("button", { name: "取消" })
        .evaluate((button) => button === document.activeElement), true);
      await dialog.getByRole("button", { name: "仍然切换" }).click();
    });
    assert.equal(await panel.evaluate((element) => element.scrollTop), 0);
    assert.equal(await trim.inputValue(), committed);
    assert.equal(await trim.evaluate((el) => el === document.activeElement), false);
    await page.locator('.rail [data-tab="ai"]').click();
    assert.equal(await page.locator("#ai-prompt").inputValue(), "");
  } finally { await page.close(); }
});

test("library keyboard filter and sorting keep focus and the active menu through a refresh", { timeout: 60_000 }, async () => {
  const page = await mixedPage();
  try {
    const before = await canonical(page);
    for (const selector of ["[data-media-filter]", "[data-media-sort]"]) {
      const control = page.locator(selector);
      await control.focus();
      await page.keyboard.press("Enter");
      await page.keyboard.press("ArrowDown");
      const previous = await control.elementHandle();
      await page.evaluate(() => __libraryPressAudit.render());
      assert.equal(await previous.evaluate((el) => el.isConnected && document.activeElement === el), true);
      await page.keyboard.press("Enter");
      assert.equal(await control.inputValue(), selector === "[data-media-filter]" ? "video" : "name");
      assert.equal(await control.evaluate((el) => document.activeElement === el), true);
      assert.equal(await page.locator(".panel-select-menu").count(), 0);
    }
    assert.deepEqual(await canonical(page), before);
  } finally { await page.close(); }
});

test("library keyboard reaches long filtered results at 390px without seeking or editing the timeline", { timeout: 60_000 }, async () => {
  const page = await mixedPage();
  try {
    const project = (await state(page)).project;
    project.name = "Browse a long library";
    project.assets.push(...Array.from({ length: 36 }, (_, index) => ({
      id: `still-${index}`, name: `Frame ${index}.png`, kind: "image",
      durationFrames: 60, width: 96, height: 54,
    })));
    await openLibraryDocument(page, project);
    await page.goto(url);
    await ready(page);
    await page.setViewportSize({ width: 390, height: 844 });
    const original = await canonical(page);
    const originalFrame = (await state(page)).playheadFrame;
    await page.locator('[data-action="media-view"][data-id="list"]').click();
    const search = page.locator("#asset-search");
    await search.fill("frame");
    const ids = await visibleIds(page);
    assert.equal(ids.length, 36);
    const focused = () => page.evaluate(() => document.activeElement?.dataset.asset);
    await search.dispatchEvent("keydown", { key: "ArrowDown", isComposing: true, bubbles: true });
    assert.equal(await search.evaluate((el) => el === document.activeElement), true);
    await page.keyboard.press("ArrowDown");
    assert.equal(await focused(), ids[0]);
    await page.keyboard.press("PageDown");
    assert.ok(ids.indexOf(await focused()) > 1);
    await page.keyboard.press("PageUp");
    assert.equal(await focused(), ids[0]);
    await page.keyboard.press("End");
    assert.equal(await focused(), ids.at(-1));
    await page.keyboard.press("Space");
    assert.equal(await focused(), ids.at(-1));
    assert.equal(await page.locator("[data-select-media]:checked").getAttribute("data-select-media"), ids.at(-1));
    assert.ok(await page.locator(".library-panel").evaluate((el) => {
      const box = el.getBoundingClientRect(), focused = document.activeElement.getBoundingClientRect();
      return el.scrollTop > 0 && focused.top >= box.top - 1 && focused.bottom <= box.bottom + 1;
    }));
    await page.evaluate(() => __libraryPressAudit.render());
    assert.equal(await focused(), ids.at(-1));
    await page.keyboard.press("ArrowLeft");
    assert.equal(await focused(), ids.at(-2));
    await page.keyboard.press("ArrowRight");
    assert.equal(await focused(), ids.at(-1));
    await page.keyboard.press("ArrowUp");
    assert.equal(await focused(), ids.at(-2));
    await page.keyboard.press("Home");
    assert.equal(await focused(), ids[0]);
    await page.keyboard.press("Escape");
    assert.equal(await search.evaluate(input => input === document.activeElement), true);
    assert.equal(await search.inputValue(), "frame");
    assert.equal((await state(page)).playheadFrame, originalFrame);
    assert.deepEqual(await canonical(page), original);
    await page.locator('[data-action="media-view"][data-id="small"]').click();
    await search.press("ArrowDown");
    const columns = await page.locator(".asset-list").evaluate((el) =>
      [...el.children].filter(card => card.offsetTop === el.firstElementChild.offsetTop).length);
    assert.ok(columns > 1);
    await page.keyboard.press("ArrowRight");
    assert.equal(await focused(), ids[1]);
    await page.keyboard.press("ArrowDown");
    assert.equal(await focused(), ids[1 + columns]);
    await page.keyboard.press("Enter");
    assert.equal(await page.locator(".workspace.editor-source-mode").count(), 1);
    assert.equal(await page.locator(".workspace").getAttribute("data-narrow-panel"), "viewer");
    assert.equal((await state(page)).playheadFrame, originalFrame);
    assert.deepEqual(await canonical(page), original);
  } finally { await page.close(); }
});

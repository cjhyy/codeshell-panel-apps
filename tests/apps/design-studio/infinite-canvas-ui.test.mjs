import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { normalizeDesignDocument, serializeDesignDocument } from "../../../apps/design-studio/app/document.mjs";
import { contrastRatio } from "../../../apps/design-studio/app/audit.mjs";
import { fixture, initialPath } from "./autosave-ui.fixture.mjs";
import { canvasCaseSource, infiniteViewport, board, shape } from "./infinite-canvas.fixture.mjs";
import { canvasPoint, viewport, frames, gpuActive } from "./fixtures/canvas-test-observations.mjs";

async function setup(t, options = {}) {
  const f = await fixture(t, {
    gpu: true,
    ...options,
    ...(process.env.DESIGN_STUDIO_INFINITE_OLD_ROOT ? { sourceRoot: process.env.DESIGN_STUDIO_INFINITE_OLD_ROOT } : {}),
  });
  await f.page.setViewportSize(infiniteViewport);
  await f.page.waitForFunction(() => Boolean(window.tools?.get_design_metadata));
  await frames(f.page);
  await gpuActive(f.page);
  return f;
}
const metadata = f => f.page.evaluate(() => window.tools.get_design_metadata());
const node = (f, id) => f.page.evaluate(id => window.tools.get_design_context({ node_id: id }).then(result => result.node), id);
async function saved(f) {
  await f.page.waitForFunction(() => document.querySelector("#save-state").textContent === "已保存", undefined, { timeout: 3500 });
}

test("new documents start on an infinite workspace with no global width or height controls", async t => {
  const f = await setup(t, { blank: true });
  assert.equal((await metadata(f)).canvas.mode, "infinite");
  assert.equal(await f.page.locator("#prop-canvas-width").isVisible(), false);
  assert.equal(await f.page.locator("#prop-canvas-height").isVisible(), false);
  assert.equal(await f.page.locator("#infinite-canvas-hint").isVisible(), true);
  assert.equal(await f.page.locator("#stage-wrap").getAttribute("data-canvas-mode"), "infinite");
  await f.page.setViewportSize({ width: 320, height: 568 });
  for (const colorScheme of ["dark", "light"]) {
    await f.page.emulateMedia({ colorScheme });
    const { background, text, hit } = await f.page.locator("#infinite-canvas-hint").evaluate(el => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return {
        background: style.backgroundColor === "rgba(0, 0, 0, 0)" ? getComputedStyle(el.parentElement).backgroundColor : style.backgroundColor,
        text: [style.color, getComputedStyle(el.querySelector("span")).color],
        hit: document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.id,
      };
    });
    const hex = rgb => "#" + Buffer.from(rgb.match(/\d+/g).map(Number)).toString("hex");
    for (const color of text)
      assert.ok(contrastRatio(hex(color), hex(background)) >= 4.5, `${colorScheme} hint ${color} on ${background}`);
    assert.equal(hit, "stage", "the hint must not intercept drawing gestures");
  }
  assert.deepEqual(f.errors, []);
});

test("legacy documents upgrade without wrapping or moving layers and the mode change can be undone", async t => {
  const original = canvasCaseSource({ infinite: false });
  const f = await setup(t, { initialSource: original });
  assert.equal((await metadata(f)).canvas.mode, undefined);
  await f.page.locator("#enable-infinite-canvas").click({ timeout: 1500 });
  await saved(f);
  const upgraded = JSON.parse(f.files.get(`/project/A:${initialPath}`));
  assert.equal(upgraded.canvas.mode, "infinite");
  assert.deepEqual(upgraded.pages, JSON.parse(original).pages);
  await f.page.locator(".brand").click(); await f.page.keyboard.press("Control+z");
  assert.equal((await metadata(f)).canvas.mode, undefined);
  await f.page.keyboard.press("Control+Shift+z"); await saved(f);
  await f.page.reload(); await f.page.waitForFunction(() => !document.querySelector(".workspace").inert);
  assert.equal((await metadata(f)).canvas.mode, "infinite");
  assert.deepEqual(JSON.parse(f.files.get(`/project/A:${initialPath}`)).pages, JSON.parse(original).pages);
  assert.deepEqual(f.errors, []);
});

test("independent artboards move with their children, save beyond the old boundary and fit distant positive and negative coordinates", async t => {
  const f = await setup(t, { initialSource: canvasCaseSource() });
  const start = await canvasPoint(f.page, { x: 55, y: 55 });
  const before = await viewport(f.page);
  await f.page.evaluate(() => {
    window.canvasGestureTrace = [];
    for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"])
      document.addEventListener(type, event => window.canvasGestureTrace.push({ type, target: event.target.id, x: event.clientX, y: event.clientY }), true);
  });
  await f.page.mouse.move(start.x, start.y); await f.page.mouse.down();
  await f.page.mouse.move(start.x + 80, start.y + 40, { steps: 4 }); await f.page.mouse.up();
  const moved = await node(f, "left-board"), child = await node(f, "left-child");
  assert.ok(Math.abs((moved.x - 40) - 80 / before.zoom) < 10, JSON.stringify({ moved, before, start, trace: await f.page.evaluate(() => window.canvasGestureTrace), metadata: await metadata(f) }));
  assert.equal(child.x - moved.x, 40); assert.equal(child.y - moved.y, 50);
  await f.page.locator("#prop-x").fill("-48000"); await f.page.locator("#prop-x").press("Tab");
  await f.page.locator("#prop-y").fill("-700"); await f.page.locator("#prop-y").press("Tab");
  await saved(f);
  const rightRow = f.page.locator("#layers-list [data-id='right-board']");
  await rightRow.click();
  await f.page.locator("#prop-x").fill("64000"); await f.page.locator("#prop-x").press("Tab");
  await saved(f);
  await f.page.locator("#zoom-value").click();
  const view = await viewport(f.page), box = await f.page.locator("#stage").boundingBox();
  for (const id of ["left-board", "right-board"]) {
    const b = await node(f, id);
    assert.ok(view.pan.x + b.x * view.zoom >= 0);
    assert.ok(view.pan.x + (b.x + b.width) * view.zoom <= box.width);
  }
  assert.ok(view.zoom < 0.1);
  assert.notEqual(await f.page.locator("#zoom-value").textContent(), "0%");
  await f.page.reload(); await f.page.waitForFunction(() => !document.querySelector(".workspace").inert);
  assert.equal((await node(f, "left-board")).x, -48000);
  assert.equal((await node(f, "right-board")).x, 64000);
  const audit = await f.page.evaluate(() => window.tools.validate_design());
  assert.equal(audit.issues.some(issue => ["layout.canvas-overflow", "layout.effect-canvas-overflow"].includes(issue.code)), false);
  assert.deepEqual(f.errors, []);
});

test("artboard screenshots retain negative-origin content and padding without allocating a world-sized bitmap", async t => {
  const f = await setup(t, { initialSource: canvasCaseSource({ far: true }) });
  const entire = await f.page.evaluate(() => window.tools.get_design_screenshot({ max_width: 1200 }));
  assert.ok(entire.bounds.x < 0 && entire.bounds.width > 100000);
  assert.ok(entire.width <= 1200 && entire.height <= 4096 && entire.width * entire.height <= 2_000_000);
  const shot = await f.page.evaluate(() => window.tools.get_design_screenshot({ node_id: "left-board", max_width: 320 }));
  assert.equal(shot.nodeId, "left-board");
  assert.ok(shot.bounds.x < -48000 && shot.bounds.y < -700);
  assert.ok(shot.width <= 320 && shot.width * shot.height <= 2_000_000);
  const color = await f.page.evaluate(async shot => {
    const image = new Image(); image.src = `data:${shot.mediaType};base64,${shot.data}`;
    await image.decode(); const c = document.createElement("canvas"); c.width = image.width; c.height = image.height;
    const ctx = c.getContext("2d"); ctx.drawImage(image, 0, 0);
    return [...ctx.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data];
  }, shot);
  assert.ok(Math.abs(color[0] - 226) < 10 && color[1] < 70 && color[2] < 70 && color[3] === 255, String(color));
  assert.deepEqual(f.errors, []);
});

function browserFitSource() {
  const frame = board("css-frame", -48000, -32000, "transparent", [
    shape("css-child", 9000, 9000, 80, 40, "#315fda"),
  ]);
  Object.assign(frame, { width: 600, height: 200, layout: "vertical", padding: 20, clipContent: false });
  return serializeDesignDocument(normalizeDesignDocument({ format: "codeshell.design", version: 3,
    name: "CSS fit geometry", canvas: { mode: "infinite", width: 800, height: 600, background: "#e8e8e8" },
    tokens: { colors: [] }, activePageId: "page-1", pages: [{ id: "page-1", name: "World", children: [frame] }] }));
}
async function browserFitFixture(t) {
  const sourceOverrides = new Map();
  if (process.env.DESIGN_STUDIO_RELEASE_FIT_OLD_APP_JS)
    sourceOverrides.set("app.js", await readFile(process.env.DESIGN_STUDIO_RELEASE_FIT_OLD_APP_JS, "utf8"));
  const f = await fixture(t, { initialSource: browserFitSource(), sourceOverrides });
  await f.page.setViewportSize(infiniteViewport);
  return f;
}
async function browserReady(page) {
  await page.waitForFunction(() => document.querySelector("#stage-wrap").dataset.browserActive === "true");
  await frames(page);
}
async function assertCssFitCentered(page) {
  const p = await canvasPoint(page, { x: -47940, y: -31960 }), bounds = await page.locator("#stage").boundingBox();
  assert(Math.abs(p.x - (bounds.x + bounds.width / 2)) < 1, `CSS child horizontal center: ${JSON.stringify({ p, bounds })}`);
  assert(Math.abs(p.y - (bounds.y + bounds.height / 2)) < 1, `CSS child vertical center: ${JSON.stringify({ p, bounds })}`);
}

test("browser fit uses measured CSS geometry for page and selection while retaining manual viewport edits", async t => {
  const f = await browserFitFixture(t), { page } = f;
  await page.locator("#renderer-mode").selectOption("browser"); await browserReady(page);
  await page.locator("#zoom-value").click(); await frames(page);
  await assertCssFitCentered(page);
  assert.equal((await node(f, "css-child")).x, 9000, "fit never publishes derived CSS geometry into the design");
  await page.locator("#layers-list [data-id='css-child']").click();
  await page.locator(".brand").click(); await page.keyboard.press("Shift+Digit2"); await frames(page);
  await assertCssFitCentered(page);
  const before = await viewport(page), stage = await page.locator("#stage").boundingBox();
  const p = { x: stage.x + stage.width / 2, y: stage.y + stage.height / 2 };
  await page.mouse.move(p.x, p.y); await page.mouse.down({ button: "middle" });
  await page.mouse.move(p.x + 37, p.y + 23); await page.mouse.up({ button: "middle" });
  const manual = await viewport(page);
  assert.equal(manual.pan.x, before.pan.x + 37); assert.equal(manual.pan.y, before.pan.y + 23);
  await page.locator("#prop-name").fill("Renamed after pan"); await page.locator("#prop-name").press("Tab");
  await browserReady(page);
  assert.deepEqual(await viewport(page), manual, "ordinary scene revisions preserve the user's viewport");
  assert.deepEqual(f.errors, []);
});

test("browser fit waits once for loading geometry and reopens at the measured world location", async t => {
  const f = await browserFitFixture(t), { page } = f;
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  await page.route("**/canvas/browser-renderer.mjs", async route => { enter(); await gate; await route.continue(); });
  await page.locator("#renderer-mode").selectOption("browser"); await entered;
  await page.locator("#zoom-value").click();
  release(); await browserReady(page); await assertCssFitCentered(page);
  await page.reload(); await browserReady(page); await assertCssFitCentered(page);
  assert.equal(await page.locator("#renderer-mode").inputValue(), "browser");
  assert.deepEqual(f.errors, []);
});

import { enterLegacyProduction } from "./helpers/video-studio-editor-fixture.mjs";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { buildProject } from "../scripts/build-panels.mjs";
import { discoverProjects, selectProjects } from "../scripts/panel-projects.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const sourceId = "asset-" + "b".repeat(64);
let output = resolve(root, "panels/video-studio/app"),
  buildDirectory,
  browser,
  server,
  url;

before(async () => {
  if (process.env.VIDEO_STUDIO_SKIP_BUILD !== "1") {
    const [project] = selectProjects(await discoverProjects(), "video-studio");
    buildDirectory = await mkdtemp(resolve(tmpdir(), "video-studio-preview-retry-"));
    const isolatedOutput = resolve(buildDirectory, "package");
    await buildProject({ ...project, output: isolatedOutput }, { log: false });
    output = resolve(isolatedOutput, "app");
  }
  server = createServer(async (request, response) => {
    const pathname = new URL(request.url, "http://localhost").pathname;
    const path = pathname.startsWith("/scoped-media/")
      ? resolve(output, "demo-narration.mp3")
      : resolve(output, "." + pathname.replace(/\/$/, "/index.html"));
    if (!path.startsWith(output + sep)) return response.writeHead(403).end();
    try {
      const bytes = await readFile(path);
      response.writeHead(200, {
        "Content-Type":
          {
            ".html": "text/html",
            ".mjs": "text/javascript",
            ".css": "text/css",
            ".mp3": "audio/mpeg",
          }[extname(path)] || "application/octet-stream",
        "Cache-Control": "no-store",
      });
      response.end(bytes);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({
    headless: true,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
});

after(async () => {
  await browser?.close();
  await new Promise((done) => (server ? server.close(done) : done()));
  if (buildDirectory) await rm(buildDirectory, { recursive: true, force: true });
});

test("a managed source whose first preview grant failed connects when the user previews it", async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript((sourceId) => {
    const documents = {
      "video-studio-current": {
        revision: 1,
        data: {
          schemaVersion: 1,
          id: "managed-preview-retry",
          name: "云端素材预览",
          revision: 0,
          width: 1280,
          height: 720,
          fps: 30,
          assets: [
            {
              id: "managed-source",
              mediaId: sourceId,
              name: "cloud-source.mp3",
              kind: "audio",
              durationFrames: 720,
            },
          ],
          clips: [],
          captions: [],
        },
      },
    };
    const storage = {};
    window.__previewCalls = 0;
    window.__media = [];
    const original = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args) {
      window.__media.push(this);
      return original.apply(this, args);
    };
    window.codeshellPanel = {
      getContext: async () => ({
        cwd: "/isolated/preview-retry",
        theme: "dark",
        availableMethods: [
          "media.document.get",
          "media.document.set",
          "media.document.versions",
          "resources.preview",
        ],
      }),
      registerTool: () => () => {},
      on: () => () => {},
      async call(method, args = {}) {
        if (method === "resources.preview") {
          // A transient Host transport failure on the first grant only.
          if (++window.__previewCalls === 1) throw new Error("模拟连接中断");
          return {
            asset: {
              id: args.assetId,
              name: "cloud-source.mp3",
              mimeType: "audio/mpeg",
              bytes: 1,
            },
            url: new URL(`/scoped-media/${args.assetId}`, location.href).href,
          };
        }
        if (method === "media.status") return { persistent: true };
        if (method === "storage.get") return structuredClone(storage[args.key] ?? null);
        if (method === "storage.set") {
          storage[args.key] = structuredClone(args.value);
          return true;
        }
        if (method === "media.document.get")
          return structuredClone(documents[args.key] ?? { revision: 0, data: null });
        if (method === "media.document.set") {
          const next = {
            revision: args.baseRevision + 1,
            data: structuredClone(args.data),
            label: args.label ?? "",
            updatedAt: Date.now(),
          };
          documents[args.key] = next;
          return structuredClone(next);
        }
        if (method === "media.document.versions") return { versions: [] };
        if (method === "media.jobs.list") return { jobs: [], total: 0 };
        return null;
      },
    };
  }, sourceId);
  try {
    await page.goto(`${url}/?legacyWorkspace=1`);
    await enterLegacyProduction(page);
    const card = page.locator('[data-preview-asset="managed-source"]');
    await card.waitFor({ state: "visible" });
    // The restore attempt hit the failed grant, so the source is not playable yet.
    await page.waitForFunction(() => window.__previewCalls >= 1);
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-preview-asset="managed-source"]')
          ?.textContent?.includes("素材待重连") === true,
    );
    await card.locator(".asset-thumbnail").click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-preview-asset="managed-source"]')
          ?.textContent?.includes("素材待重连") === false,
      undefined,
      { timeout: 15_000 },
    );
    await page.locator('.transport [data-action="play"]').click({ timeout: 10_000 });
    await page.waitForFunction(
      () =>
        window.__media.some(
          (media) =>
            media.tagName === "AUDIO" &&
            media.readyState >= 2 &&
            media.currentTime > 0.1 &&
            new URL(media.currentSrc).pathname.startsWith("/scoped-media/"),
        ),
      undefined,
      { timeout: 15_000 },
    );
    assert.ok(
      (await page.evaluate(() => window.__previewCalls)) >= 2,
      "preview must request a new grant",
    );
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { buildProject } from "../scripts/build-panels.mjs";
import { discoverProjects, selectProjects } from "../scripts/panel-projects.mjs";
import { installGenericMediaTaskMock } from "./helpers/video-studio-generic-task.mjs";
import { build as esbuild } from "esbuild";

const seed = {
  schemaVersion: 1,
  id: "editor-main-project",
  name: "旧工程迁移测试",
  revision: 7,
  width: 640,
  height: 360,
  fps: 30,
  timelineMode: "free",
  script: "保留原始文稿。",
  assets: [
    { id: "demo", name: "示例画面", kind: "demo", durationFrames: 300, width: 640, height: 360 },
  ],
  clips: [{ id: "picture", assetId: "demo", inFrame: 0, outFrame: 300, startFrame: 0, volume: 1 }],
  captions: [{ id: "caption", text: "原始字幕", startFrame: 0, endFrame: 60 }],
};
let browser, server, url, directory;
before(async () => {
  const [project] = selectProjects(await discoverProjects(), "video-studio");
  directory = await mkdtemp(resolve(tmpdir(), "video-editor-main-"));
  const isolatedOutput = resolve(directory, "package");
  await buildProject({ ...project, output: isolatedOutput }, { log: false });
  const output = resolve(isolatedOutput, "app");
  // Expose the bundled class only in this isolated test output for real-session read budgets.
  const modulePath = resolve(output, "main.mjs");
  await writeFile(modulePath, (await readFile(modulePath, "utf8")) +
    "\nglobalThis.__mainReadSession = EditorSession; globalThis.__mainReadAudit = { session: () => editorSession, project: () => structuredClone(project), remountWorkspace: async () => { const options = editorWorkspace.options; await editorWorkspace.dispose(); editorWorkspace = new EditorWorkspace(editorRoot, options); } }; globalThis.__mainAuditionAudit = { workspace: () => editorWorkspace, setTasks: (value) => { editorTasks = value; }, setSourcePreviews: (value) => { editorSourcePreviews = value; }, prepared: () => structuredClone(preparedNative), export: submitEditorExport };\n");
  server = createServer(async (request, response) => {
    const path = resolve(
      output,
      "." + new URL(request.url, "http://localhost").pathname.replace(/\/$/, "/index.html"),
    );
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
          }[extname(path)] ?? "application/octet-stream",
      });
      response.end(bytes);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function openPage(t, options = {}) {
  const context = await browser.newContext({
    viewport: options.viewport ?? { width: 1280, height: 960 },
    hasTouch: options.hasTouch ?? false,
  });
  const page = await context.newPage(),
    errors = [];
  page.setDefaultTimeout(7000);
  // Retain this synthetic fixture if its transient notice disappears before the assertion.
  // This only observes input/DOM; the original actions, assertions and timeouts stay intact.
  const spokenNoticeFixture = options.seed?.id === "spoken-leaving";
  if (spokenNoticeFixture)
    await page.addInitScript(() => {
      const events = (window.__spokenNoticeEvents = []);
      const record = (event) => {
        events.push({ time: performance.now(), projectId: window.__mainHost?.current().id, ...event });
        if (events.length > 200) events.shift();
      };
      for (const name of ["pointerdown", "pointerup", "click"])
        document.addEventListener(name, (event) => {
          const control = event.target.closest?.("[data-action],[data-tab]");
          if (control) record({ kind: name, action: control.dataset.action, tab: control.dataset.tab });
        }, true);
      new MutationObserver((changes) => {
        if (!changes.some((change) => {
          const node = change.target.nodeType === 1 ? change.target : change.target.parentElement;
          return node?.id === "toast" || node?.closest?.("#toast");
        })) return;
        const toast = document.querySelector("#toast");
        record({ kind: "toast", text: toast?.textContent, visible: toast?.classList.contains("visible") });
      }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    });
  page.on("pageerror", (error) => errors.push(error.message));
  page.fixtureMediaRequests = [];
  if (options.mediaResources)
    await page.route("**/media/*", async (route) => {
      const id = new URL(route.request().url()).pathname.split("/").at(-1);
      const media = options.mediaResources[id];
      if (!media) return route.fulfill({ status: 404 });
      page.fixtureMediaRequests.push(id);
      return route.fulfill({ status: 200, contentType: media.mimeType, body: media.bytes });
    });
  t.after(async () => {
    try {
      if (spokenNoticeFixture && !page.spokenNoticeCompleted) {
        const evidence = resolve(process.env.VIDEO_STUDIO_EXACT_EVIDENCE ??
          "artifacts/video-studio/exact-browser-duration", "spoken-notice-failure");
        await mkdir(evidence, { recursive: true });
        const receipt = await page.evaluate(() => ({
          events: window.__spokenNoticeEvents,
          current: window.__mainHost.current(),
          calls: window.__mainHost.calls.slice(-150),
          toast: { text: document.querySelector("#toast")?.textContent, className: document.querySelector("#toast")?.className },
          body: document.querySelector("#studio")?.innerText.slice(0, 12000),
        }));
        receipt.errors = [...errors];
        await writeFile(resolve(evidence, "receipt.json"), JSON.stringify(receipt, null, 2));
        await page.screenshot({ path: resolve(evidence, "screen.png"), fullPage: true });
        console.error("Synthetic spoken notice failure evidence:", evidence);
      }
    } catch (error) {
      console.error("Could not retain synthetic spoken notice diagnostics:", error);
    } finally {
      await context.close();
    }
    assert.deepEqual(errors, []);
  });
  // Voiceover jobs run through the real tasks/resources contract of the media task bridge.
  if (options.voiceover || options.automatic)
    await page.addInitScript(installGenericMediaTaskMock);
  await page.addInitScript(
    ({ seed, options }) => {
      const records = JSON.parse(localStorage.getItem("editor-main-host") ?? "null") ?? {
        "video-studio-current": [{ revision: 1, updatedAt: 1, label: "原始 V1", data: seed }],
        ...options.records,
      };
      const preferences = { ...options.preferences, ...JSON.parse(localStorage.getItem("editor-main-preferences") ?? "{}") };
      if (options.localQualityPreference !== undefined && localStorage.getItem("video-studio-preview-quality-v1") === null)
        localStorage.setItem("video-studio-preview-quality-v1", JSON.stringify(options.localQualityPreference));
      if (options.blockQualityLocalStorage || options.failQualityLocalWrite) {
        for (const name of ["getItem", "setItem"]) {
          const original = Storage.prototype[name];
          Storage.prototype[name] = function (key, ...args) {
            if (key === "video-studio-preview-quality-v1" && (options.blockQualityLocalStorage || name === "setItem"))
              throw new Error("浏览器偏好存储不可用");
            return original.call(this, key, ...args);
          };
        }
      }
      let failCurrent = false;
      const calls = [],
        attempted = [],
        tools = {},
        events = {};
      // These native fixtures model Host request admission too: a repeated key
      // retrieves the original receipt, including after a cold page reload.
      const nativeTasks = JSON.parse(localStorage.getItem("editor-main-native-tasks") ?? "{}");
      const pendingNativeTasks = new Map();
      const nativeScope = () => ({
        appId: window.__projectContext.appId ?? "video-studio",
        projectPath: window.__projectContext.cwd ?? "/isolated/editor-main",
        revision: window.__projectContext.capabilities?.tasks?.executionRevision ?? "editor-main-task-v1",
      });
      const sameNativeScope = (a, b, revision = true) => a?.appId === b.appId &&
        a.projectPath === b.projectPath && (!revision || a.revision === b.revision);
      const canonical = (value) => value === null || typeof value !== "object"
        ? JSON.stringify(value)
        : Array.isArray(value)
          ? `[${value.map((item) => canonical(item ?? null)).join(",")}]`
          : `{${Object.keys(value).filter((key) => value[key] !== undefined).sort()
            .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
      const validNativeKey = (key) => {
        if (typeof key !== "string" || !key || key.length > 160)
          throw Error("Invalid native fixture request key");
      };
      const nativeTask = (id) => {
        const record = nativeTasks[id], scope = nativeScope();
        if (!record || !sameNativeScope(record.scope, scope, false)) throw Error("Task not found");
        return { ...structuredClone(record.job), readOnly: !sameNativeScope(record.scope, scope) };
      };
      const findNativeTask = (key) => {
        validNativeKey(key);
        const scope = nativeScope();
        const found = Object.values(nativeTasks).find((record) =>
          sameNativeScope(record.scope, scope) && record.job.requestKey === key);
        return found ? nativeTask(found.job.id) : null;
      };
      const listNativeTasks = (args) => Object.values(nativeTasks)
        .filter((record) => sameNativeScope(record.scope, nativeScope(), false))
        .map((record) => nativeTask(record.job.id))
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(args.offset ?? 0, (args.offset ?? 0) + (args.limit ?? 50));
      const startNativeTask = async (input, create) => {
        const args = structuredClone(input), scope = nativeScope();
        if (args.requestKey !== undefined) validNativeKey(args.requestKey);
        if (!["manual", "retry"].includes(args.recovery)) throw Error("Invalid native fixture recovery");
        const digest = canonical({ entry: args.entry, input: args.input, recovery: args.recovery });
        const key = args.requestKey === undefined ? null : canonical([scope, args.requestKey]);
        const existing = key && Object.values(nativeTasks).find((record) =>
          sameNativeScope(record.scope, scope) && record.job.requestKey === args.requestKey);
        const pending = key && pendingNativeTasks.get(key);
        if (existing || pending) {
          if ((existing ?? pending).digest !== digest)
            throw Error("Native fixture request key already used for different input");
          return existing ? nativeTask(existing.job.id) : pending.result;
        }
        const result = Promise.resolve().then(create).then((value) => {
          const job = {
            ...value,
            entry: { name: args.entry },
            input: args.input,
            recovery: args.recovery,
            scope,
            ...(args.requestKey === undefined ? {} : { requestKey: args.requestKey }),
          };
          nativeTasks[job.id] = { scope, digest, job };
          localStorage.setItem("editor-main-native-tasks", JSON.stringify(nativeTasks));
          return nativeTask(job.id);
        });
        if (key) pendingNativeTasks.set(key, { digest, result });
        try { return await result; }
        finally { if (key && pendingNativeTasks.get(key)?.result === result) pendingNativeTasks.delete(key); }
      };
      const persist = () => {
        localStorage.setItem("editor-main-host", JSON.stringify(records));
        localStorage.setItem("editor-main-preferences", JSON.stringify(preferences));
      };
      persist();
      window.__mainHost = {
        calls,
        attempted,
        tools,
        events,
        preference: (key) => structuredClone(preferences[key]),
        current: () => {
          const value = records["video-studio-current"][0].data;
          return structuredClone(
            value.format === "video-studio-packed-document" ? value.data : value,
          );
        },
        records: () => structuredClone(records),
        fail: (value) => {
          failCurrent = value;
        },
        latestStorageRevision: () => records["video-studio-current"][0].revision,
      };
      window.__projectContext = structuredClone(options.projectContext ?? {});
      window.codeshellPanel = {
        getContext: async () => {
          // Tests can hold context discovery to keep a media import in progress.
          if (window.__holdContext)
            await new Promise((resolve) => (window.__releaseContext = resolve));
          return {
            cwd: "/isolated/editor-main",
            ...structuredClone(window.__projectContext),
            theme: "dark",
            visible: window.__projectContext.visible ?? true,
            capabilities: {
              ...structuredClone(window.__projectContext.capabilities),
              tasks: { executionRevision: nativeScope().revision },
              bridge: {
                maxCallsPerWindow: 10000,
                maxTransferCallsPerWindow: 10000,
                rateWindowMs: 1000,
              },
            },
            availableMethods: [
              "storage.get",
              "storage.set",
              ...(options.workspaceFiles
                ? ["workspace.list", "workspace.readText", "workspace.writeText"]
                : options.browserStorage ? []
                : ["media.document.get", "media.document.set", "media.document.versions"]),
              ...(options.nativeTasks
                ? ["tasks.start", "tasks.get", "tasks.list", "tasks.cancel", "resources.get"]
                : []),
              ...(options.fullNativeAccess
                ? [
                    "tasks.start",
                    "tasks.find",
                    "tasks.get",
                    "tasks.list",
                    "tasks.cancel",
                    "tasks.retry",
                    "resources.get",
                    "resources.read",
                    "resources.list",
                    "process.find",
                    "process.resolveEntry",
                    "process.spawn",
                    "process.cancel",
                    "filesystem.getKnownDirectory",
                  ]
                : []),
              ...(options.hostRecording
                ? [
                    "resources.recordAudio",
                    ...(options.hostRecording.videoCapabilities ? [
                      "resources.recordVideo.capabilities",
                      ...(options.hostRecording.videoCaptureAvailable === false ? [] : ["resources.recordVideo"]),
                    ] : []),
                    "resources.list",
                    "resources.get",
                    "resources.open",
                    "resources.read",
                    "tasks.start",
                    "tasks.find",
                    "tasks.get",
                    "tasks.list",
                    "tasks.cancel",
                    "tasks.retry",
                  ]
                : []),
              ...(options.translation
                ? ["agent.task.start", "agent.task.get", "agent.task.cancel"]
                : []),
            ],
          };
        },
        registerTool: (name, handler) => {
          tools[name] = handler;
          return () => {
            delete tools[name];
          };
        },
        on: (name, handler) => {
          (events[name] ??= []).push(handler);
          return () => {};
        },
        call: async (method, args = {}) => {
          calls.push({ method, args: structuredClone(args) });
          if (options.workspaceFiles && method === "workspace.list")
            return { truncated: false, entries: Object.keys(options.workspaceFiles)
              .filter((path) => path.startsWith(args.path + "/")).map((path) => ({ path })) };
          if (options.workspaceFiles && method === "workspace.readText")
            return structuredClone(options.workspaceFiles[args.path]);
          if (method === "tasks.find" && (options.fullNativeAccess || options.hostRecording))
            return findNativeTask(args.requestKey);
          if (options.hostRecording) {
            const asset = options.hostRecording.asset;
            if (method === "resources.recordVideo.capabilities") {
              if (options.holdVideoCapabilities)
                await new Promise((resolve) => { window.__releaseVideoCapabilities = resolve; });
              return options.hostRecording.videoCapabilities;
            }
            if (method === "resources.recordVideo") {
              localStorage.setItem("editor-main-recording", JSON.stringify(asset));
              return {
                asset,
                capture: { source: args.source, microphone: args.microphone, systemAudio: false },
              };
            }
            if (method === "resources.recordAudio") {
              localStorage.setItem("editor-main-recording", JSON.stringify(asset));
              return { asset };
            }
            if (method === "resources.list") {
              const stored = JSON.parse(localStorage.getItem("editor-main-recording") ?? "null");
              return { assets: stored ? [stored] : [], total: stored ? 1 : 0 };
            }
            if (method === "resources.get" && args.id === asset.id) return { asset };
            if (method === "resources.open") return { opened: true };
            if (method === "resources.preview") return { url: `/media/${asset.id}` };
            if (method === "resources.read")
              return {
                dataBase64: options.hostRecording.base64,
                totalBytes: asset.bytes,
                offset: 0,
                eof: true,
              };
            if (method === "tasks.list") return listNativeTasks(args);
            if (method === "tasks.get") return nativeTask(args.id);
            if (method === "tasks.start") {
              return startNativeTask(args, () => {
                const request = args.input.request;
                if (!["inspect", "status", "voices"].includes(request.action))
                  throw Error(`Unsupported recording fixture task ${request.action}`);
                const result =
                  request.action === "inspect"
                    ? {
                        assetId: asset.id,
                        inspection: options.hostRecording.inspection ?? {
                          kind: "audio",
                          durationSeconds: options.hostRecording.durationSeconds ?? 1,
                          hasAudio: true,
                        },
                      }
                    : request.action === "voices"
                      ? { available: false, models: [], voices: [] }
                      : {
                          persistent: true,
                          ffmpeg: { available: false },
                          transcription: { available: false },
                          tts: { available: false },
                          hyperframes: { available: false },
                        };
                const job = {
                  id: crypto.randomUUID(),
                  entry: { name: args.entry },
                  input: args.input,
                  status: "succeeded",
                  attempt: 1,
                  createdAt: Date.now(),
                  updatedAt: Date.now(),
                  result: { result },
                };
                (window.__recordingJobs ??= {})[job.id] = job;
                return job;
              });
            }
          }
          if (method === "tasks.list" && window.__productionReleased)
            window.__productionTaskLists = (window.__productionTaskLists ?? 0) + 1;
          if (options.exportHistory && method === "tasks.list")
            return options.exportHistory
              .slice(args.offset, args.offset + args.limit)
              .map(({ id, entry, status, createdAt }) => ({ id, entry, status, createdAt }));
          if (options.exportHistory && method === "tasks.get") {
            const found = options.exportHistory.find((job) => job.id === args.id);
            if (!found) throw Error("任务已不存在");
            return structuredClone(found);
          }
          if (method === "tasks.list" && (options.nativeTasks || options.fullNativeAccess))
            return options.fullNativeAccess ? listNativeTasks(args) : [];
          if (method === "tasks.start" && options.holdNativeStart)
            return startNativeTask(args, () => new Promise(() => {}));
          // The real Host copies each original inside tasks.start(stage-resources) and only
          // then returns a job; model a copy that is still running after a fresh status read.
          if (options.holdNativeCopy && method === "tasks.start") {
            return startNativeTask(args, () => {
              if (args.input.request.action !== "stage-status") return new Promise(() => {});
              const job = {
                id: `status-${crypto.randomUUID()}`,
                // "status" keeps the fresh status read running, as a slow hash of saved originals.
                status: options.holdNativeCopy === "status" ? "running" : "succeeded",
                attempt: 1,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                // A staging job's progress must never be shown as the preview percentage.
                progress: { stage: "prepare-video", fraction: 0.42 },
                result: { result: { resourceIds: [], chunks: [] } },
              };
              (window.__nativeJobs ??= {})[job.id] = job;
              return structuredClone(job);
            });
          }
          if (options.holdNativeCopy && method === "tasks.get")
            return nativeTask(args.id);
          if (method === "media.jobs.list" && options.fullNativeAccess) return { jobs: [] };
          if (method === "resources.get" && options.fullNativeAccess) {
            if (Object.keys(args).length !== 1 || typeof args.id !== "string")
              throw new Error("resources.get requires only id");
            return { asset: structuredClone(options.mediaMetadata[args.id]) };
          }
          if (method === "agent.task.start" && options.translation) {
            const rows = JSON.parse(args.prompt.split("Subtitle data: ")[1]);
            return {
              id: "caption-translation-main",
              status: "completed",
              result: {
                text: JSON.stringify(
                  rows.map((row) => ({ id: row.id, text: `Translation: ${row.text}` })),
                ),
              },
            };
          }
          if (options.automatic) {
            // A persistent media service and an agent task host; the agent itself is the test.
            const auto = (window.__autoHost ??= { starts: [] });
            if (method === "media.status")
              return {
                persistent: true,
                ffmpeg: { available: true },
                transcription: { available: false },
                hyperframes: { available: false },
                tts: { available: false },
              };
            if (method === "media.jobs.list") return { jobs: [], total: 0 };
            if (method === "agent.task.start") {
              auto.starts.push(structuredClone(args));
              return { id: `auto-task-${auto.starts.length}`, status: "running" };
            }
            if (method === "agent.task.get") return { id: args.id, status: "running" };
            if (method === "agent.task.cancel") return { id: args.id, status: "cancelled" };
          }
          if (options.voiceover) {
            const voice = (window.__voiceHost ??= { jobs: {}, requests: [] });
            if (method === "media.status")
              return {
                persistent: true,
                ffmpeg: { available: true },
                transcription: { available: false },
                hyperframes: { available: false },
                tts: { available: true, engine: "macos-say", defaultVoiceId: "tingting" },
              };
            if (method === "media.tts.voices")
              return {
                available: true,
                engine: "macos-say",
                defaultModelId: "macos-say",
                voices: [{ id: "tingting", name: "Tingting", language: "zh_CN" }],
                models: [
                  {
                    id: "macos-say",
                    name: "macOS 系统配音",
                    provider: "Apple",
                    available: true,
                    voices: [{ id: "tingting", name: "Tingting", language: "zh_CN" }],
                    defaultVoiceId: "tingting",
                  },
                ],
              };
            if (method === "media.tts") {
              voice.requests.push(structuredClone(args));
              const job = {
                id: "job-voice-replace",
                type: "tts",
                status: "queued",
                attempt: 1,
                createdAt: Date.now(),
                updatedAt: Date.now(),
              };
              voice.jobs[job.id] = job;
              return structuredClone(job);
            }
            if (method === "media.jobs.list")
              return { jobs: Object.values(voice.jobs), total: Object.keys(voice.jobs).length };
            if (method === "media.jobs.get") return structuredClone(voice.jobs[args.id]);
            if (method === "media.assets.get" && options.voiceover.assets?.[args.id])
              return { asset: structuredClone(options.voiceover.assets[args.id]) };
          }
          if (method === "storage.get") {
            if (options.holdLayout && args.key === "video-studio-workspace-layout-v1")
              await new Promise((resolve) => { window.__releaseLayout = resolve; });
            const saved = structuredClone(preferences[args.key] ?? null);
            if (args.key === "video-studio-preview-quality-v1") {
              if (options.failQualityStorage) throw new Error("Host偏好存储不可用");
              if (options.holdQualityLoad) await new Promise((resolve) => globalThis.releaseMainQualityLoad = resolve);
            }
            return saved;
          }
          if (method === "storage.set") {
            if (args.key === "video-studio-preview-quality-v1") {
              if (options.failQualityStorage || options.failQualityWritesOnly) throw new Error("Host偏好存储不可用");
              if (options.holdQualityWrites) await new Promise((resolve) => (globalThis.mainQualityWrites ??= []).push({ value: args.value, resolve }));
            }
            preferences[args.key] = structuredClone(args.value);
            persist();
            return true;
          }
          if (method === "media.document.get") {
            if (options.holdCurrent && args.key === "video-studio-current" && !window.__releaseCurrent)
              await new Promise((resolve) => { window.__releaseCurrent = resolve; });
            if (
              options.holdProductionInitialize &&
              !window.__productionReleased &&
              args.key === "video-studio-production"
            )
              await new Promise((resolve) => {
                window.__releaseProductionInitialize = () => {
                  window.__productionReleased = true;
                  resolve();
                };
              });
            if (options.failRead && args.key === "video-studio-current")
              throw Error("工程读取暂时失败");
            const found =
              args.revision === undefined
                ? records[args.key]?.[0]
                : records[args.key]?.find((value) => value.revision === args.revision);
            if (!found && args.revision !== undefined) throw Error("历史版本不存在");
            return structuredClone(found ?? { revision: 0, data: null });
          }
          if (method === "media.document.versions")
            return structuredClone(
              (records[args.key] ?? []).map(({ data, ...version }) => version),
            );
          if (method === "media.document.set") {
            attempted.push(structuredClone(args));
            if (failCurrent && args.key === "video-studio-current") throw Error("模拟磁盘保存失败");
            if ((records[args.key]?.[0].revision ?? 0) !== args.baseRevision)
              throw Error("Media document changed in another window");
            const receipt = {
              revision: args.baseRevision + 1,
              updatedAt: Date.now(),
              label: args.label,
            };
            records[args.key] = [
              { ...receipt, data: structuredClone(args.data) },
              ...(records[args.key] ?? []),
            ].slice(0, 20);
            persist();
            return receipt;
          }
          throw Error(`Host fixture does not implement ${method}`);
        },
      };
    },
    {
      seed: options.missingAudio
        ? {
            ...seed,
            assets: [
              ...seed.assets,
              { id: "missing-audio", name: "离线原声.wav", kind: "audio", durationFrames: 300 },
            ],
          }
        : (options.seed ?? seed),
      options: { ...options, mediaResources: undefined },
    },
  );
  if (options.parentEditor) {
    const parent = url + "/editor-host.html";
    await page.route(parent, (route) => route.fulfill({
      contentType: "text/html",
      body: `<style>body{display:flex;min-height:1300px;align-items:flex-start;margin:0}
        textarea{width:180px;height:300px;margin-top:120px} iframe{width:1280px;height:900px;border:none}</style>
        <textarea id="host-editor" aria-label="宿主编辑"></textarea><iframe name="studio" src="/"></iframe>`,
    }));
    await page.goto(parent);
    const frame = page.frame({ name: "studio" });
    await frame.locator("#editor-workspace").waitFor();
    await waitSaved(frame);
    await settle(frame);
    return frame;
  }
  await page.goto(url);
  if (options.holdVideoCapabilities || options.holdCurrent) return page;
  if (options.projectContext?.visible === false) {
    if (options.projectContext.trusted === true)
      await page.waitForFunction(() => performance.getEntriesByName("video-studio:project-preloaded").length);
    return page;
  }
  if (!options.failRead) {
    await page
      .locator("#editor-workspace")
      .waitFor({ state: "visible" })
      .catch(async (error) => {
        throw new Error(
          `${error.message}\n${(await page.locator("body").innerText()).slice(0, 8000)}`,
        );
      });
    await page.waitForFunction(() => window.__mainHost.tools.read_video_project);
    if (!options.browserStorage) await waitSaved(page);
    await settle(page);
  }
  return page;
}
const action = (page, name) => page.locator(`#editor-workspace [data-ew-action="${name}"]`);
async function clickEditorAction(page, name) {
  const control = action(page, name);
  if (!(await control.isVisible()))
    await control.locator("xpath=ancestor::details[1]").locator("summary").click();
  await control.click();
}
const oldAction = (page, name) => page.locator(`#studio [data-action="${name}"]`);
const settle = (page) =>
  page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
const saved = (page) => page.evaluate(() => window.__mainHost.current());
async function waitSaved(page) {
  await page.waitForFunction(
    () =>
      document.querySelector("[data-ew-save]")?.textContent === "已保存" &&
      window.__mainHost.current().schemaVersion === 2,
  );
  return saved(page);
}
async function property(page, label, value) {
  const field = page.getByLabel(label, { exact: true });
  await field.fill(String(value));
  await field.press("Tab");
  return waitSaved(page);
}
async function production(page, tab = "ai") {
  await page.locator(`#studio .rail [data-tab="${tab}"]`).click();
  await page.locator("#studio").waitFor({ state: "visible" });
}
async function returnEditor(page) {
  await page.locator('#studio .rail [data-tab="media"]').click();
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
}
const shapeFrom = (doc) =>
  doc.sequences.flatMap((sequence) => sequence.clips).find((clip) => clip.kind === "shape");

// Real built main, EditorSession, legacy adapter, IndexedDB-capable browser and media document CAS.
// The Host is a storage boundary fixture; no native engine or model is executed here.
test("main retains the original studio shell and material actions add canonical layers through the existing topbar", async (t) => {
  const page = await openPage(t, { nativeTasks: true });
  for (const selector of [
    "#studio .topbar",
    "#studio .rail",
    "#studio .library-panel",
    "#studio .workspace > #editor-workspace",
    "#editor-workspace .ew-tools",
    "#editor-workspace .ew-viewer",
    "#editor-workspace .ew-properties",
    "#editor-workspace [data-ew-timeline]",
  ])
    assert.equal(await page.locator(selector).isVisible(), true, `${selector} remains visible`);
  assert.deepEqual(await page.locator("#studio .rail [data-tab]").allTextContents(), [
    "素材",
    "粗剪",
    "录制",
    "口播",
    "字幕",
    "配音",
    "AI 制作",
    "任务",
  ]);
  assert.equal(await page.locator("#editor-workspace .ew-header").isVisible(), false);
  assert.equal(await page.locator("#editor-workspace .ew-library").isVisible(), false);
  assert.equal(await page.locator('[data-ew-action="production"]:visible').count(), 0);
  assert.equal(
    await page.locator("#studio .workspace").evaluate((node) => getComputedStyle(node).display),
    "grid",
  );
  assert.equal(
    await page.locator("#studio .topbar").evaluate((node) => getComputedStyle(node).display),
    "flex",
  );

  await page.locator("#project-name").fill("原工作台里的完整多轨工程");
  await page.locator("#project-name").press("Tab");
  const before = await waitSaved(page);
  assert.equal(before.name, "原工作台里的完整多轨工程");
  const sequenceBefore = before.sequences.find(
    (sequence) => sequence.id === before.activeSequenceId,
  );
  const originalIds = new Set(sequenceBefore.clips.map((clip) => clip.id));
  await page.locator('[data-add-asset="demo"]').click();
  const first = await waitSaved(page);
  await page.locator('[data-add-asset="demo"]').click();
  const second = await waitSaved(page);
  const sequence = second.sequences.find((sequence) => sequence.id === second.activeSequenceId);
  const inserted = sequence.clips.filter((clip) => !originalIds.has(clip.id));
  assert.equal(first.revision, before.revision + 1);
  assert.equal(second.revision, first.revision + 1);
  assert.equal(inserted.length, 2);
  const picture = sequenceBefore.clips.find((clip) => clip.id === "picture");
  assert.ok(inserted.every((clip) => clip.kind === "media" && clip.assetId === "demo"));
  assert.deepEqual(
    inserted.map((clip) => [clip.trackId, clip.start]),
    [
      [picture.trackId, picture.start + picture.duration],
      [picture.trackId, picture.start + picture.duration + inserted[0].duration],
    ],
    "Repeated material + continues the main picture track instead of covering it",
  );
  assert.equal(sequence.tracks.length, sequenceBefore.tracks.length, "No new track");
  for (const original of sequenceBefore.clips)
    assert.deepEqual(
      sequence.clips.find((clip) => clip.id === original.id),
      original,
    );
  assert.equal(
    await page.locator(`[data-et-clip="${inserted[1].id}"]`).getAttribute("aria-selected"),
    "true",
  );

  await oldAction(page, "export").click();
  const dialog = page.locator("#editor-workspace .ew-dialog[open]");
  await dialog.waitFor({ state: "visible" });
  assert.equal(await dialog.locator("h2").textContent(), "导出视频");
  assert.equal(
    await dialog.locator(`input[name="sequences"][value="${sequence.id}"]`).isChecked(),
    true,
  );
  await dialog.locator("[data-ew-close]").click();
  assert.deepEqual(
    await saved(page),
    second,
    "Opening canonical export from the original topbar does not edit the project",
  );
});

test("export history stays in the topbar across page changes and never covers the timeline at startup", async (t) => {
  const page = await openPage(t, { nativeTasks: true });
  const before = await waitSaved(page);
  const history = page.locator(".topbar .editor-export-jobs-trigger");
  const popover = page.getByRole("dialog", { name: "导出任务", exact: true });
  assert.equal(await history.count(), 1);
  assert.equal(await popover.isVisible(), false);
  assert.equal(await history.getAttribute("aria-expanded"), "false");
  await history.click();
  assert.equal(await popover.isVisible(), true);
  assert.equal(await popover.getByText("暂无导出任务", { exact: true }).isVisible(), true);
  await page.getByRole("button", { name: "关闭导出任务", exact: true }).press("Escape");
  assert.equal(await popover.isVisible(), false);
  for (const tab of ["jobs", "recording", "media"]) {
    await production(page, tab);
    assert.equal(await history.count(), 1);
    assert.equal(await history.isVisible(), true);
    assert.equal(await popover.isVisible(), false);
  }
  await history.click();
  await page.getByRole("button", { name: "关闭导出任务", exact: true }).press("Delete");
  assert.deepEqual(await saved(page), before, "Task controls must not edit the timeline");
  await page.getByRole("button", { name: "关闭导出任务", exact: true }).click();
});

test("the 任务 page lists video exports beside production tasks and opens their record", async (t) => {
  const exportJob = (id, status, extra = {}) => ({
    id,
    status,
    attempt: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    entry: { name: "editor-runtime", sha256: "e".repeat(64) },
    input: {
      request: { action: "render", sequenceId: "sequence-main", profile: { name: "自定义导出" } },
    },
    ...extra,
  });
  const page = await openPage(t, {
    nativeTasks: true,
    exportHistory: [
      exportJob("export-running", "running", { progress: { fraction: 0.4, message: "正在合成画面" } }),
      exportJob("export-failed", "failed", { error: { message: "磁盘空间不足" } }),
    ],
  });
  await production(page, "jobs");
  const exports = page.locator("#studio .export-job-list");
  await exports.locator("[data-export-job-id]").first().waitFor();
  const running = exports.locator('[data-export-job-id="export-running"]');
  assert.match(await running.textContent(), /视频导出 · 序列 ID：sequence-main · 自定义导出/);
  assert.match(await running.textContent(), /进行中/);
  assert.equal(await running.locator("progress").getAttribute("value"), "40");
  assert.match(
    await exports.locator('[data-export-job-id="export-failed"]').textContent(),
    /失败.*磁盘空间不足/s,
  );
  assert.match(await exports.textContent(), /序列 ID：sequence-main/);
  await running.getByRole("button", { name: "在导出记录中查看" }).click();
  const record = page.getByRole("dialog", { name: "导出任务", exact: true });
  assert.equal(await record.isVisible(), true);
  await page.getByRole("button", { name: "关闭导出任务", exact: true }).click();
});

test("main rail and original-source previews retain the mounted canonical canvas, timeline, selection and document", async (t) => {
  const page = await openPage(t);
  await clickEditorAction(page, "rectangle");
  const before = await property(page, "旋转（度）", 19);
  const shape = shapeFrom(before);
  await page.locator("[data-ew-seek]").fill("240000");
  await settle(page);
  const playhead = await page.locator("[data-ew-seek]").inputValue();
  await page.evaluate(() => {
    window.__mountedEditorNodes = [
      document.querySelector("#studio .workspace"),
      document.querySelector("#editor-workspace"),
      document.querySelector("[data-ew-canvas]"),
      document.querySelector("[data-ew-timeline]"),
    ];
  });
  for (const tab of ["ai", "transcript", "jobs", "recording"]) {
    await production(page, tab);
    assert.equal(await page.locator("#editor-workspace").isVisible(), true);
    assert.equal(await page.locator("#editor-workspace .ew-viewer").isVisible(), true);
    assert.equal(await page.locator("#editor-workspace [data-ew-timeline]").isVisible(), true);
    assert.equal(
      await page.locator(`#studio .rail [data-tab="${tab}"]`).getAttribute("aria-pressed"),
      "true",
    );
    await page.locator('[data-library-view="assets"]').click();
    assert.equal(await page.locator('[data-asset="demo"]').isVisible(), true);
    assert.equal(await page.locator("#editor-workspace [data-ew-timeline]").isVisible(), true);
    await page.locator('[data-library-view="feature"]').click();
    assert.deepEqual(await saved(page), before);
    await returnEditor(page);
    assert.equal(
      await page.locator(`[data-et-clip="${shape.id}"]`).getAttribute("aria-selected"),
      "true",
    );
    assert.equal(await page.getByLabel("旋转（度）", { exact: true }).inputValue(), "19");
    assert.equal(await page.locator("[data-ew-seek]").inputValue(), playhead);
  }
  await page.locator('[data-asset="demo"] .asset-thumbnail').click();
  assert.equal(await page.locator("#editor-workspace").isVisible(), true);
  assert.equal(await page.locator("#editor-workspace [data-ew-timeline]").isVisible(), true);
  assert.equal(await page.locator("#editor-workspace .ew-tools").isVisible(), true);
  assert.equal(await page.locator("#studio .timeline-panel").isVisible(), false);
  assert.equal(await page.locator("#editor-workspace .ew-viewer").isVisible(), false);
  // Browsing a source swaps only the monitor; the editor's inspector stays.
  assert.equal(await page.locator("#editor-workspace .ew-properties").isVisible(), true);
  assert.equal(await page.locator("#studio .inspector").isVisible(), false);
  assert.equal(
    await page.locator('#studio .viewer-panel[aria-label="原素材预览"]').isVisible(),
    true,
  );
  assert.equal(await page.locator("#studio #preview").isVisible(), true);
  assert.deepEqual(await saved(page), before);
  await page.locator(`[data-et-clip="${shape.id}"]`).click();
  assert.equal(await page.locator("#editor-workspace .ew-viewer").isVisible(), true);
  assert.equal(await page.locator("#editor-workspace .ew-properties").isVisible(), true);
  assert.equal(await page.locator("#studio .viewer-panel").isVisible(), false);
  assert.equal(await page.locator("#studio .timeline-panel").isVisible(), false);
  assert.equal(await page.locator("#studio .workspace.editor-source-mode").count(), 0);
  assert.equal(
    await page.locator(`[data-et-clip="${shape.id}"]`).getAttribute("aria-selected"),
    "true",
  );
  assert.deepEqual(
    await saved(page),
    before,
    "Returning through the canonical timeline is a view-only action",
  );
  await page.locator('[data-asset="demo"] .asset-thumbnail').click();
  await oldAction(page, "return-composition").click();
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  assert.equal(
    await page.locator(`[data-et-clip="${shape.id}"]`).getAttribute("aria-selected"),
    "true",
  );
  assert.deepEqual(await saved(page), before);
  assert.deepEqual(
    await page.evaluate(() => {
      const current = [
        document.querySelector("#studio .workspace"),
        document.querySelector("#editor-workspace"),
        document.querySelector("[data-ew-canvas]"),
        document.querySelector("[data-ew-timeline]"),
      ];
      return current.map(
        (node, index) => node.isConnected && node === window.__mountedEditorNodes[index],
      );
    }),
    [true, true, true, true],
  );
  await page.reload();
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  assert.deepEqual(await saved(page), before);
});

test("workspace dividers resize the fixed editor and keep their sizes across tabs and reload", async (t) => {
  const page = await openPage(t);
  const width = (selector) => page.locator(selector).evaluate((element) => element.getBoundingClientRect().width);
  const height = (selector) => page.locator(selector).evaluate((element) => element.getBoundingClientRect().height);
  const originalLibrary = await width(".library-panel");
  const originalTimeline = await height("[data-ew-timeline]");
  const divider = page.locator('[data-resize-pane="library"]');
  const bounds = await divider.boundingBox();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 60);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width / 2 + 64, bounds.y + 60, { steps: 4 });
  await page.mouse.up();
  assert.ok((await width(".library-panel")) >= originalLibrary + 50);
  await page.locator('[data-resize-pane="timeline"]').focus();
  await page.keyboard.press("ArrowUp");
  assert.ok((await height("[data-ew-timeline]")) >= originalTimeline + 10);
  const resizedLibrary = await width(".library-panel");
  const resizedTimeline = await height("[data-ew-timeline]");
  await production(page, "voiceover");
  assert.equal(await page.locator("[data-ew-timeline]").isVisible(), true);
  assert.ok(Math.abs((await width(".library-panel")) - resizedLibrary) <= 1);
  await page.reload();
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  assert.ok(Math.abs((await width(".library-panel")) - resizedLibrary) <= 1);
  assert.ok(Math.abs((await height("[data-ew-timeline]")) - resizedTimeline) <= 1);
});

test("main remembers an explicitly chosen preview quality across reopening without editing the project", async (t) => {
  const page = await openPage(t), before = await saved(page), quality = page.getByLabel("预览质量", { exact: true });
  assert.equal(await quality.inputValue(), "1");
  await quality.selectOption("0.25");
  await page.waitForFunction(() => document.querySelector("[data-ew-canvas]").width === 160);
  assert.deepEqual(await saved(page), before);
  await page.reload(); await page.locator("#editor-workspace").waitFor({ state: "visible" });
  await page.waitForFunction(() => document.querySelector("[data-ew-quality]").value === "0.25");
  assert.equal(await quality.inputValue(), "0.25");
  assert.deepEqual(await saved(page), before);
});

test("main serializes fast quality preference writes across remounts and the last manual value survives reload", async (t) => {
  const page = await openPage(t, { holdQualityWrites: true }), quality = page.getByLabel("预览质量", { exact: true });
  const before = await saved(page);
  await quality.selectOption("1"); await quality.selectOption("0.5");
  await page.evaluate(() => __mainReadAudit.remountWorkspace());
  await page.waitForFunction(() => document.querySelector("[data-ew-quality]").value === "0.5");
  await quality.selectOption("0.25");
  await page.waitForFunction(() => mainQualityWrites.length === 1);
  assert.deepEqual(await page.evaluate(() => mainQualityWrites.map((write) => write.value.value)), [1]);
  await page.evaluate(() => mainQualityWrites[0].resolve()); await page.waitForFunction(() => mainQualityWrites.length === 2);
  assert.deepEqual(await page.evaluate(() => mainQualityWrites.map((write) => write.value.value)), [1, 0.5]);
  await page.evaluate(() => mainQualityWrites[1].resolve()); await page.waitForFunction(() => mainQualityWrites.length === 3);
  await page.evaluate(() => mainQualityWrites[2].resolve());
  await page.waitForFunction(() => __mainHost.preference("video-studio-preview-quality-v1")?.value === 0.25);
  await page.reload(); await page.locator("#editor-workspace").waitFor({ state: "visible" });
  await page.waitForFunction(() => document.querySelector("[data-ew-quality]").value === "0.25");
  assert.deepEqual(await saved(page), before);
});

test("a late saved quality never pauses already started main playback", async (t) => {
  const page = await openPage(t, { holdQualityLoad: true, preferences: { "video-studio-preview-quality-v1": 0.25 } });
  await action(page, "play").click(); await page.waitForFunction(() => document.querySelector('[data-ew-action="play"]').getAttribute("aria-label") === "暂停");
  await page.evaluate(() => releaseMainQualityLoad()); await settle(page);
  assert.equal(await page.getByLabel("预览质量", { exact: true }).inputValue(), "1");
  assert.equal(await action(page, "play").getAttribute("aria-label"), "暂停");
  assert.equal(await page.locator("[data-ew-canvas]").evaluate((canvas) => canvas.width), 640);
});

test("main quality preferences fall back to browser storage and remain editable if both stores fail", async (t) => {
  const page = await openPage(t, { failQualityStorage: true });
  await page.getByLabel("预览质量", { exact: true }).selectOption("0.5");
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("video-studio-preview-quality-v1"))?.value === 0.5);
  await page.reload(); await page.locator("#editor-workspace").waitFor({ state: "visible" });
  await page.waitForFunction(() => document.querySelector("[data-ew-quality]").value === "0.5");
  const failed = await openPage(t, { failQualityStorage: true, blockQualityLocalStorage: true });
  await failed.getByLabel("预览质量", { exact: true }).selectOption("0.25");
  await failed.waitForFunction(() => document.querySelector("[data-ew-canvas]").width === 160);
  const name = failed.locator("#project-name");
  await name.fill("偏好失败后继续剪辑"); await name.press("Tab");
  await waitSaved(failed); assert.equal((await saved(failed)).name, "偏好失败后继续剪辑");
});

test("a failed Host preference write cannot make its older readable value defeat a newer browser choice", async (t) => {
  const page = await openPage(t, { failQualityWritesOnly: true, preferences: { "video-studio-preview-quality-v1": 1 } });
  const before = await saved(page);
  await page.getByLabel("预览质量", { exact: true }).selectOption("0.5");
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("video-studio-preview-quality-v1"))?.value === 0.5);
  assert.equal(await page.evaluate(() => __mainHost.preference("video-studio-preview-quality-v1")), 1);
  await page.reload(); await page.locator("#editor-workspace").waitFor({ state: "visible" });
  await page.waitForFunction(() => document.querySelector("[data-ew-quality]").value === "0.5");
  assert.deepEqual(await saved(page), before);
});

test("a failed browser preference write cannot make its older value defeat a newer Host choice", async (t) => {
  const page = await openPage(t, { failQualityLocalWrite: true, localQualityPreference: { value: 0.25, updatedAt: 1 } });
  await page.waitForFunction(() => document.querySelector("[data-ew-quality]").value === "0.25");
  await page.getByLabel("预览质量", { exact: true }).selectOption("0.5");
  await page.waitForFunction(() => __mainHost.preference("video-studio-preview-quality-v1")?.value === 0.5);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("video-studio-preview-quality-v1")).value), 0.25);
  await page.reload(); await page.locator("#editor-workspace").waitFor({ state: "visible" });
  await page.waitForFunction(() => document.querySelector("[data-ew-quality]").value === "0.5");
});

test("quality records validate both value and clock before competing with a valid legacy preference", async (t) => {
  for (const record of [{ value: 0.5, updatedAt: "later" }, { value: 0, updatedAt: 99999 }, { value: 0.5, updatedAt: -1 }, { value: 0.5, updatedAt: NaN }, { value: 0.5, updatedAt: Number.MAX_SAFE_INTEGER }]) {
    const page = await openPage(t, { preferences: { "video-studio-preview-quality-v1": record }, localQualityPreference: 0.25 });
    await page.waitForFunction(() => document.querySelector("[data-ew-quality]").value === "0.25");
  }
});

test("a delayed valid preference with a later clock cannot defeat a manual choice after reload", async (t) => {
  const updatedAt = Date.now() + 60000;
  const page = await openPage(t, { holdQualityLoad: true, preferences: { "video-studio-preview-quality-v1": { value: 0.5, updatedAt } } });
  await page.getByLabel("预览质量", { exact: true }).selectOption("0.25");
  await page.evaluate(() => releaseMainQualityLoad());
  await page.waitForFunction((stamp) => __mainHost.preference("video-studio-preview-quality-v1")?.updatedAt > stamp, updatedAt);
  assert.equal(await page.getByLabel("预览质量", { exact: true }).inputValue(), "0.25");
  await page.reload(); await page.locator("#editor-workspace").waitFor({ state: "visible" });
  await page.evaluate(() => releaseMainQualityLoad());
  await page.waitForFunction(() => document.querySelector("[data-ew-quality]").value === "0.25");
});

test("native editor fixture finds durable request receipts and isolates projects and execution revisions", async (t) => {
  const page = await openPage(t, { fullNativeAccess: true, holdNativeCopy: true });
  const input = {
    entry: "editor-runtime",
    requestKey: "editor-main-native-protocol",
    input: { request: { action: "stage-status", documentHash: "a".repeat(64) } },
    recovery: "retry",
  };
  const admitted = await page.evaluate(async (input) => {
    const [first, duplicate] = await Promise.all([
      window.codeshellPanel.call("tasks.start", input),
      window.codeshellPanel.call("tasks.start", structuredClone(input)),
    ]);
    return { first, duplicate, found: await window.codeshellPanel.call("tasks.find", {
      requestKey: input.requestKey,
    }) };
  }, input);
  assert.equal(admitted.first.status, "succeeded");
  assert.equal(admitted.duplicate.id, admitted.first.id, "Concurrent admission reuses the original receipt");
  assert.equal(admitted.found.id, admitted.first.id, "find returns the admitted task");
  assert.equal(admitted.found.requestKey, input.requestKey);
  assert.deepEqual(admitted.found.input, input.input);
  assert.equal(admitted.found.recovery, input.recovery);
  await assert.rejects(page.evaluate((input) => window.codeshellPanel.call("tasks.start", {
    ...input,
    input: { request: { ...input.input.request, documentHash: "b".repeat(64) } },
  }), input), /request key already used for different input/);

  await page.evaluate(() => { window.__projectContext = { cwd: "/isolated/other-editor-main" }; });
  assert.equal(await page.evaluate((requestKey) => window.codeshellPanel.call("tasks.find", {
    requestKey,
  }), input.requestKey), null, "Another project cannot find this receipt");
  await assert.rejects(page.evaluate((id) => window.codeshellPanel.call("tasks.get", { id }),
    admitted.first.id), /Task not found/);
  const otherProject = await page.evaluate((input) => window.codeshellPanel.call("tasks.start", input), input);
  assert.notEqual(otherProject.id, admitted.first.id, "The other project owns a separate admission");

  await page.evaluate(() => {
    window.__projectContext = { capabilities: { tasks: { executionRevision: "editor-main-task-v2" } } };
  });
  assert.equal(await page.evaluate((requestKey) => window.codeshellPanel.call("tasks.find", {
    requestKey,
  }), input.requestKey), null, "Another execution revision cannot find this receipt");
  const retained = await page.evaluate((id) => window.codeshellPanel.call("tasks.get", { id }), admitted.first.id);
  assert.equal(retained.id, admitted.first.id);
  assert.equal(retained.readOnly, true, "The retained old revision remains readable");
  const newRevision = await page.evaluate((input) => window.codeshellPanel.call("tasks.start", input), input);
  assert.notEqual(newRevision.id, admitted.first.id, "The new revision owns a separate admission");

  await page.reload();
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  const reopened = await page.evaluate(async (input) => ({
    found: await window.codeshellPanel.call("tasks.find", { requestKey: input.requestKey }),
    duplicate: await window.codeshellPanel.call("tasks.start", input),
  }), input);
  assert.equal(reopened.found.id, admitted.first.id, "Cold reopening retains the original receipt");
  assert.equal(reopened.found.readOnly, false);
  assert.equal(reopened.duplicate.id, admitted.first.id, "Cold reopening does not execute the request again");
  const newAdmission = await page.evaluate((input) => window.codeshellPanel.call("tasks.start", {
    ...input, requestKey: `${input.requestKey}-after-reload`,
  }), input);
  assert.notEqual(newAdmission.id, admitted.first.id, "New admissions cannot overwrite retained task IDs");
  assert.equal((await page.evaluate((requestKey) => window.codeshellPanel.call("tasks.find", {
    requestKey,
  }), input.requestKey)).id, admitted.first.id);
});

test("saved video and audio reopen without starting native proxies, waveforms or voice probes", async (t) => {
  const videoPath = resolve(directory, "quiet-startup.mp4");
  await promisify(execFile)("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=160x90:r=30:d=2",
    "-an",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    videoPath,
  ]);
  const video = await readFile(videoPath),
    audio = await readFile(new URL("./fixtures/static-tone.wav", import.meta.url));
  const resourceId = (bytes) => `asset-${createHash("sha256").update(bytes).digest("hex")}`;
  const videoId = resourceId(video),
    audioId = resourceId(audio);
  const original = {
    ...seed,
    id: "saved-real-media",
    name: "已保存的视频与旁白",
    assets: [
      {
        id: "saved-video",
        name: "画面.mp4",
        kind: "video",
        durationFrames: 60,
        width: 160,
        height: 90,
        mediaId: videoId,
        mimeType: "video/mp4",
        size: video.length,
      },
      {
        id: "saved-audio",
        name: "旁白.wav",
        kind: "audio",
        durationFrames: 60,
        mediaId: audioId,
        mimeType: "audio/wav",
        size: audio.length,
      },
    ],
    clips: [
      {
        id: "saved-picture",
        assetId: "saved-video",
        inFrame: 0,
        outFrame: 60,
        startFrame: 0,
        volume: 1,
      },
    ],
    audioClips: [
      {
        id: "saved-voice",
        assetId: "saved-audio",
        inFrame: 0,
        outFrame: 60,
        startFrame: 0,
        volume: 1,
      },
    ],
  };
  const page = await openPage(t, {
    seed: original,
    fullNativeAccess: true,
    holdNativeStart: true,
    mediaMetadata: {
      [videoId]: {
        id: videoId,
        sha256: videoId.slice(6),
        bytes: video.length,
        mimeType: "video/mp4",
        name: "画面.mp4",
        createdAt: 1,
      },
      [audioId]: {
        id: audioId,
        sha256: audioId.slice(6),
        bytes: audio.length,
        mimeType: "audio/wav",
        name: "旁白.wav",
        createdAt: 1,
      },
    },
    mediaResources: {
      [videoId]: { mimeType: "video/mp4", bytes: video },
      [audioId]: { mimeType: "audio/wav", bytes: audio },
    },
  });
  const verifyQuietRestore = async () => {
    await page.locator("#editor-workspace").waitFor({ state: "visible" });
    await page.waitForFunction(() =>
      window.__mainHost.calls.some((call) => call.method === "tasks.list"),
    );
    await waitSaved(page);
    await page.waitForFunction(
      () => document.querySelectorAll("canvas[data-et-media-state]").length >= 2,
    );
    assert.ok(page.fixtureMediaRequests.includes(videoId), "Saved video is opened in the browser");
    assert.ok(page.fixtureMediaRequests.includes(audioId), "Saved audio is opened in the browser");
    await settle(page);
    const nativeCalls = await page.evaluate(() =>
      window.__mainHost.calls.filter((call) =>
        ["tasks.start", "process.spawn"].includes(call.method),
      ),
    );
    assert.deepEqual(nativeCalls, [], "Opening a saved project must not request native execution");
    const document = await saved(page);
    assert.equal(document.id, original.id);
    assert.equal(document.revision, original.revision);
    assert.deepEqual(
      document.assets.map((asset) => asset.resourceId),
      [videoId, audioId],
    );
    assert.equal(
      document.sequences
        .flatMap((sequence) => sequence.clips)
        .filter((clip) => clip.kind === "media").length,
      2,
    );
    return document;
  };
  const restored = await verifyQuietRestore();
  page.fixtureMediaRequests.length = 0;
  await page.reload();
  assert.deepEqual(await verifyQuietRestore(), restored);
  await page.locator('[data-ew-action="play"]').click();
  await page.waitForFunction(() =>
    window.__mainHost.calls.some((call) => call.method === "tasks.start"),
  );
  await settle(page);
  assert.deepEqual(
    await page.evaluate(() => window.__mainHost.calls
      .filter((call) => call.method === "tasks.start")
      .map((call) => call.args.input.request.action)),
    ["stage-status"],
    "Optional timeline media must not duplicate source preparation while Play is still preparing",
  );
  assert.deepEqual(await saved(page), restored, "Starting preview never changes the saved edit");
});

async function openCopyWait(t, holdNativeCopy) {
  const videoPath = resolve(directory, "copy-wait.mp4");
  await promisify(execFile)("ffmpeg", [
    ...["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi"],
    ...["-i", "color=c=green:s=160x90:r=30:d=1", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p"],
    videoPath,
  ]);
  const video = await readFile(videoPath),
    videoId = `asset-${createHash("sha256").update(video).digest("hex")}`;
  const page = await openPage(t, {
    seed: {
      ...seed,
      id: "copy-wait",
      assets: [
        {
          id: "copied-video",
          name: "大原片.mp4",
          kind: "video",
          durationFrames: 30,
          width: 160,
          height: 90,
          mediaId: videoId,
          mimeType: "video/mp4",
          size: video.length,
        },
      ],
      clips: [
        { id: "copied", assetId: "copied-video", inFrame: 0, outFrame: 30, startFrame: 0, volume: 1 },
      ],
      captions: [],
    },
    fullNativeAccess: true,
    holdNativeCopy,
    mediaMetadata: {
      [videoId]: {
        id: videoId,
        sha256: videoId.slice(6),
        bytes: video.length,
        mimeType: "video/mp4",
        name: "大原片.mp4",
        createdAt: 1,
      },
    },
    mediaResources: { [videoId]: { mimeType: "video/mp4", bytes: video } },
  });
  await page.locator('[data-ew-action="play"]').click();
  return page;
}
test("a running staging job's progress is never shown as the fast-preview percentage", async (t) => {
  const page = await openCopyWait(t, "status");
  await page.waitForFunction(() =>
    window.__mainHost.calls.filter((call) => call.method === "tasks.get").length >= 2,
  );
  const status = await page.locator("[data-ew-preview-error]").textContent();
  assert.match(status, /正在读取和校验视频素材/);
  assert.doesNotMatch(status, /快速预览|42%/);
  await page.locator('[data-ew-action="play"]').click();
});
test("Play reports original admission separately from preview frame generation", async (t) => {
  const page = await openCopyWait(t, true);
  await page.waitForFunction(() =>
    window.__mainHost.calls.some(
      (call) =>
        call.method === "tasks.start" && call.args.input.request.action === "stage-resources",
    ),
  );
  await settle(page);
  const status = await page.locator("[data-ew-preview-error]").textContent();
  assert.match(status, /正在读取和校验原始素材 · 已就绪 0\/1/);
  assert.match(status, /首次校验较大素材/);
  assert.doesNotMatch(status, /快速预览|42%/);
  await page.locator('[data-ew-action="play"]').click();
  assert.equal(await page.locator("[data-ew-preview-error]").isVisible(), false);
});
test("main restores 0.5.16 multitrack without the optional old demo upgrade blocking task setup", async (t) => {
  const original = JSON.parse(
    await readFile(new URL("./fixtures/video-studio/project-0.5.16.json", import.meta.url), "utf8"),
  );
  const page = await openPage(t, { seed: original, nativeTasks: true });
  const doc = await waitSaved(page);
  assert.equal(doc.schemaVersion, 2);
  assert.equal(doc.id, original.id);
  assert.equal(doc.revision, original.revision);
  assert.equal(doc.sequences[0].magneticTrackId, "video-main");
  assert.equal(
    doc.sequences[0].clips.filter((clip) => clip.kind === "media").length,
    original.clips.length + original.audioClips.length,
  );
  assert.equal(
    await page.evaluate(() => window.__mainHost.calls.some((call) => call.method === "tasks.list")),
    true,
  );
  const backup = await page.evaluate(
    () =>
      Object.entries(window.__mainHost.records()).find(([key]) =>
        key.startsWith("video-studio-legacy-"),
      )?.[1][0].data.data,
  );
  assert.deepEqual(backup, original);
  await clickEditorAction(page, "rectangle");
  const edited = await waitSaved(page);
  assert.ok(shapeFrom(edited));
  await page.reload();
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  assert.deepEqual(await saved(page), edited);
});
test("main migrates V1, preserves its exact backup, and retains v2 properties through 字幕 page edits and reload", async (t) => {
  const page = await openPage(t);
  await clickEditorAction(page, "rectangle");
  let doc = await waitSaved(page);
  assert.equal(doc.schemaVersion, 2);
  assert.equal(doc.revision, seed.revision + 1);
  const backup = await page.evaluate(
    () =>
      Object.entries(window.__mainHost.records()).find(([key]) =>
        key.startsWith("video-studio-legacy-"),
      )?.[1][0].data.data,
  );
  assert.deepEqual(backup, seed, "Migration preserves exact old JSON, including omissions");
  doc = await property(page, "水平位置（%）", 27);
  doc = await property(page, "旋转（度）", 17);
  const shape = shapeFrom(doc);
  assert.equal(shape.transform.x, 0.27);
  assert.equal(shape.transform.rotation, 17);
  const revision = doc.revision;
  await production(page);
  await page.locator('#studio [data-tab="transcript"]').click();
  const panel = page.locator("#studio .library-panel .editor-captions");
  await panel.getByLabel("新字幕文字", { exact: true }).fill("字幕页添加的新字幕");
  await panel.getByRole("button", { name: "在播放头添加字幕", exact: true }).click();
  const added = (d) =>
    d.sequences
      .flatMap((s) => s.clips)
      .filter((c) => c.kind === "text" && c.text === "字幕页添加的新字幕");
  await page.waitForFunction(
    () =>
      window.__mainHost
        .current()
        .sequences.some((s) => s.clips.some((c) => c.text === "字幕页添加的新字幕")),
  );
  doc = await waitSaved(page);
  assert.equal(doc.revision, revision + 1, "Adding a caption dispatches exactly once");
  assert.deepEqual(shapeFrom(doc), shape);
  assert.equal(added(doc).length, 1);
  const row = panel.locator(`[data-caption-id="${added(doc)[0].id}"]`);
  await row.getByLabel("开始（秒）").fill("2");
  await row.getByLabel("结束（秒）").fill("3");
  assert.deepEqual(
    await row.locator("input[type=number]").evaluateAll((inputs) =>
      inputs.map((input) => input.checkValidity()),
    ),
    [true, true],
    "Whole seconds must pass the real input constraints",
  );
  await row.getByRole("button", { name: "保存时间", exact: true }).click();
  await page.waitForFunction(
    () =>
      window.__mainHost
        .current()
        .sequences.some((s) =>
          s.clips.some((c) => c.text === "字幕页添加的新字幕" && c.start === 480000),
        ),
  );
  doc = await waitSaved(page);
  assert.equal(doc.revision, revision + 2, "The timing edit is its own single step");
  assert.deepEqual(
    [added(doc)[0].start, added(doc)[0].duration],
    [480000, 240000],
  );
  await returnEditor(page);
  await clickEditorAction(page, "undo");
  doc = await waitSaved(page);
  assert.equal(added(doc)[0].start, 0, "Undo restores the caption at the playhead");
  await clickEditorAction(page, "undo");
  doc = await waitSaved(page);
  assert.deepEqual(shapeFrom(doc), shape);
  assert.equal(added(doc).length, 0);
  await clickEditorAction(page, "redo");
  await clickEditorAction(page, "redo");
  doc = await waitSaved(page);
  assert.equal(added(doc)[0].start, 480000);
  await page.reload();
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  assert.deepEqual(await saved(page), doc);
  await page.locator(`[data-et-clip="${shape.id}"]`).click();
  assert.equal(await page.getByLabel("水平位置（%）", { exact: true }).inputValue(), "27");
  assert.equal(await page.getByLabel("旋转（度）", { exact: true }).inputValue(), "17");
});

test("main save failure retains advanced edits and retries without a duplicate commit", async (t) => {
  const page = await openPage(t);
  await clickEditorAction(page, "ellipse");
  const before = await waitSaved(page),
    shape = shapeFrom(before);
  await page.evaluate(() => window.__mainHost.fail(true));
  const input = page.getByLabel("水平缩放（%）", { exact: true });
  await input.fill("45");
  await input.press("Tab");
  await page.waitForFunction(
    () => document.querySelector("[data-ew-save]").textContent === "保存失败",
  );
  assert.deepEqual(await saved(page), before);
  assert.equal(await input.inputValue(), "45");
  await page.evaluate(() => window.__mainHost.fail(false));
  await clickEditorAction(page, "retry-save");
  const after = await waitSaved(page);
  assert.equal(after.revision, before.revision + 1);
  assert.equal(shapeFrom(after).transform.scaleX, 0.45);
  assert.equal(shapeFrom(after).id, shape.id);
  await clickEditorAction(page, "undo");
  assert.deepEqual(shapeFrom(await waitSaved(page)), shape);
});

test("main restores a same-ID historical v2 document with monotonic revision and preserved properties", async (t) => {
  const page = await openPage(t);
  await clickEditorAction(page, "rectangle");
  await waitSaved(page);
  const target = await property(page, "水平位置（%）", 37);
  const targetStorageRevision = await page.evaluate(() =>
    window.__mainHost.latestStorageRevision(),
  );
  const changed = await property(page, "水平位置（%）", 64);
  await production(page);
  await oldAction(page, "versions").first().click();
  await page.locator(`[data-version="${targetStorageRevision}"]`).click();
  await page
    .waitForFunction(
      (previous) =>
        window.__mainHost.current().revision > previous &&
        window.__mainHost
          .current()
          .sequences.some((s) => s.clips.some((c) => c.kind === "shape" && c.transform.x === 0.37)),
      changed.revision,
    )
    .catch(async (error) => {
      throw new Error(
        error.message +
          "\n" +
          JSON.stringify(
            await page.evaluate(() => ({
              toast: document.querySelector("#toast").textContent,
              revision: window.__mainHost.current().revision,
              calls: window.__mainHost.calls
                .slice(-8)
                .map(({ method, args }) => ({ method, key: args.key, revision: args.revision })),
            })),
          ),
      );
    });
  const restored = await saved(page);
  assert.equal(restored.id, target.id);
  assert.ok(restored.revision > changed.revision);
  assert.deepEqual(shapeFrom(restored), shapeFrom(target));
  await page.reload();
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  assert.deepEqual(await saved(page), restored);
});

/** Exercise the bundled CLI against a private directory, with no desktop storage or credentials. */
async function cliExchangeProject({ name = "CLI 工作副本", output = "exports/to-panel.json" } = {}) {
  const folder = await mkdtemp(resolve(directory, "exchange-"));
  const cli = resolve(directory, "package/app/tools/video-studio.mjs");
  async function run(command, input) {
    const args = [cli, command, "--project", folder];
    if (input) {
      const file = resolve(folder, "request.json");
      await writeFile(file, JSON.stringify(input));
      args.push("--input-file", file);
    }
    const { stdout } = await promisify(execFile)(process.execPath, args, {
      cwd: folder,
      env: { HOME: folder, PATH: "" },
      timeout: 15000,
    });
    const receipt = JSON.parse(stdout);
    assert.equal(receipt.ok, true);
    return receipt.result;
  }
  const initial = await run("init", {
    name,
    frameRate: { numerator: 30000, denominator: 1001 },
  });
  await run("export", { output, expectedRevision: initial.revision });
  return { run, initial, file: resolve(folder, output), slot: resolve(folder, "video-studio-cli.json") };
}

async function chooseProjectJSON(page) {
  const choosing = page.waitForEvent("filechooser");
  await oldAction(page, "open-project").click();
  return choosing;
}

/** Two real pages share the same IndexedDB storage. Each session keeps its own history. */
async function sharedStudioWindows(t) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const errors = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  const open = async () => {
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url);
    await page.locator("#editor-workspace").waitFor({ state: "attached" });
    return page;
  };
  return { context, open };
}
const windowState = (page) => page.evaluate(() => __mainReadAudit.session().getState());
const windowDocument = (page) => page.evaluate(() => __mainReadAudit.session().read());
const waitForSaveState = (page, expected) =>
  page.waitForFunction((value) => __mainReadAudit.session().getState().saveState === value, expected);

test("shared studio windows opening empty storage can create only one current document", async (t) => {
  const { context, open } = await sharedStudioWindows(t);
  // Let both pages read revision zero before either autosave timer fires.
  const now = Date.now();
  await context.clock.install({ time: new Date(now) });
  await context.clock.pauseAt(new Date(now + 8000));
  const windows = [await open(), await open()];
  for (const page of windows) {
    assert.equal((await windowState(page)).storageRevision, 0);
    assert.equal(await page.locator("#save-state").textContent(), "等待保存");
  }
  await context.clock.runFor(500);
  await context.clock.resume();
  const results = [];
  for (const page of windows) {
    await page.waitForFunction(() =>
      ["saved", "conflict"].includes(__mainReadAudit.session().getState().saveState));
    results.push(await windowState(page));
  }
  assert.deepEqual(results.map((state) => state.saveState).sort(), ["conflict", "saved"]);
  const winner = windows[results.findIndex((state) => state.saveState === "saved")];
  const loser = windows[results.findIndex((state) => state.saveState === "conflict")];
  assert.equal((await windowState(winner)).storageRevision, 1);
  assert.equal(await winner.locator("[data-save-conflict]").isVisible(), false);
  assert.equal(await loser.locator("[data-save-conflict]").isVisible(), true);
  assert.deepEqual(await windowDocument(await open()), await windowDocument(winner));
});

test("shared studio windows protect pending edits and offer a local backup after a CLI handoff conflict", async (t) => {
  const { file, run, initial } = await cliExchangeProject();
  const { open } = await sharedStudioWindows(t);
  const a = await open();
  await waitForSaveState(a, "saved");
  await oldAction(a, "projects").click();
  await (await chooseProjectJSON(a)).setFiles(file);
  await a.waitForFunction((id) =>
    __mainReadAudit.session().getState().identity.documentId === id &&
    document.querySelector("#project-input").value === "", initial.id);
  const b = await open();
  assert.deepEqual(await windowDocument(a), await windowDocument(b));
  const base = (await windowState(a)).storageRevision;
  assert.equal((await windowState(b)).storageRevision, base);
  const name = b.locator("#project-name");
  const leavingBlocked = (page) => page.evaluate(() =>
    !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  await name.focus();
  assert.equal(await leavingBlocked(b), false);
  await name.fill("本窗口的修改");
  assert.equal((await windowState(b)).dirty, false, "A rename is committed only on change");
  assert.equal(await leavingBlocked(b), true, "Keep a focused rename before it reaches the session");
  const pending = await a.evaluate(() => {
    const session = __mainReadAudit.session();
    for (const name of ["快速改名", "已保存的修改"])
      session.dispatch([{ type: "project.rename", name }], session.getState().identity, "改名");
    const leaving = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leaving);
    return { prevented: leaving.defaultPrevented, state: session.getState().saveState };
  });
  await waitForSaveState(a, "saved");
  assert.equal((await windowState(a)).storageRevision, base + 1, "The rapid edits share one save");
  assert.equal(await leavingBlocked(a), false);
  await name.press("Tab");
  await waitForSaveState(b, "conflict");
  assert.equal((await windowState(b)).dirty, true);
  assert.deepEqual(pending, { prevented: true, state: "pending" });
  await name.fill("本窗口继续修改");
  await name.press("Tab");
  const local = await windowDocument(b);
  const durable = await windowDocument(a);
  assert.equal(local.revision, durable.revision);
  assert.equal(local.name, "本窗口继续修改");
  assert.equal(durable.name, "已保存的修改");
  await oldAction(b, "projects").click();
  await (await chooseProjectJSON(b)).setFiles(file);
  await b.waitForFunction(() => document.querySelector("#project-input").value === "");
  assert.match(await b.locator('#plan-dialog [role="alert"]').innerText(), /冲突/);
  await b.keyboard.press("Escape");
  const alert = b.locator("[data-save-conflict]");
  assert.equal(await alert.isVisible(), true);
  assert.match(await alert.innerText(), /版本冲突.*自动保存.*JSON（不含素材）/);
  assert.equal(await alert.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  const downloading = b.waitForEvent("download");
  await alert.getByRole("button", { name: "备份本窗口" }).click();
  assert.deepEqual(JSON.parse(await readFile(await (await downloading).path(), "utf8")), local);
  assert.deepEqual(await windowDocument(await open()), durable);
  assert.equal((await run("inspect")).revision, initial.revision);
  const warned = b.waitForEvent("dialog");
  await b.close({ runBeforeUnload: true });
  const prompt = await warned;
  assert.equal(prompt.type(), "beforeunload");
  await prompt.dismiss();
  assert.deepEqual(await windowDocument(b), local);
});

test("CLI exchange distinguishes panel autosave from the CLI file before and after switching", async (t) => {
  const { file, run, initial, slot } = await cliExchangeProject();
  const original = await readFile(slot);
  const page = await openPage(t, {
    viewport: { width: 320, height: 640 },
    records: { "video-studio-current": null },
  });
  const open = oldAction(page, "projects");
  assert.match(await open.getAttribute("title"), /JSON.*CLI/);
  await open.press("Enter");
  const dialog = page.locator("#plan-dialog[open]");
  const section = dialog.getByRole("region", { name: "工程 JSON" });
  const checkCollapsed = async () => {
    assert.equal(await section.locator("details").evaluate((el) => el.open), false);
    assert.match(await section.innerText(), /面板和 CLI 分开保存.*JSON 不含原素材/);
  };
  await checkCollapsed();
  const chooser = await chooseProjectJSON(page);
  await chooser.setFiles(file);
  await page.waitForFunction((id) => __mainHost.current().id === id, initial.id);
  await waitSaved(page);
  await page.locator("#project-name").fill("仅在面板里编辑");
  await page.locator("#project-name").press("Tab");
  const current = await waitSaved(page);
  await cyclePanelVisibility(page);
  await open.press("Enter");
  await checkCollapsed();
  assert.match(await section.getByRole("status").innerText(), /面板工程.*仅在面板里编辑.*已自动保存/);
  await section.locator("summary").press("Enter");
  const help = await section.innerText();
  assert.match(help, /只读 CLI 工程.*video-studio-cli\.json.*不会读取面板自动保存/);
  assert.equal(await section.getByRole("textbox", { name: "常驻 CLI 只读命令" }).inputValue(), "overview");
  assert.match(help, /核对目录和版本.*init/);
  assert.match(help, /export.*打开工程 JSON/);
  assert.match(help, /下载当前工程 JSON.*import.*替换 CLI 工程.*documentFile.*expectedRevision.*result\.revision/);
  assert.equal(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  const cli = await run("overview");
  assert.equal(current.name, "仅在面板里编辑");
  assert.equal(cli.name, initial.name);
  assert.equal(cli.revision, initial.revision);
  assert.deepEqual(await readFile(slot), original);
});

test("Desktop without a console keeps independent JSON exchange and omits resident CLI prompts", async (t) => {
  const page = await openPage(t, {
    viewport: { width: 320, height: 480 },
    projectContext: { host: "desktop", trusted: true, capabilities: { packageAssets: { hasConsole: false } } },
  });
  const original = await waitSaved(page);
  const opener = oldAction(page, "projects");
  const dialog = page.locator("#plan-dialog[open]");
  await cyclePanelVisibility(page);
  assert.doesNotMatch(await opener.getAttribute("title"), /常驻|CLI/);
  await page.addStyleTag({ content: "#plan-dialog, #plan-dialog * { font-size: 24px !important }" });
  await opener.press("Enter");
  const help = dialog.locator(".project-json details");
  const summary = help.locator("summary");
  await summary.press("Enter");
  await settle(page);
  assert.match(await summary.innerText(), /独立/);
  assert.doesNotMatch(await dialog.innerText(), /常驻|复制到 CLI|panel console/);
  assert.equal(await help.locator("input").count(), 0);
  const text = await help.innerText();
  assert.match(text, /video-studio\.mjs.*video-studio-cli\.json.*面板自动保存/);
  assert.match(text, /overview.*核对目录和版本/);
  assert.ok(text.includes(original.id));
  assert.match(text, /result\.id[\s\S]*export[\s\S]*import.*expectedRevision.*result\.revision/);
  assert.equal(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  await page.keyboard.press("Shift+Tab");
  assert.equal(await oldAction(page, "open-project").evaluate((el) => el === document.activeElement), true);

  const writes = await page.evaluate(() => __mainHost.attempted.length);
  const other = { ...original, id: "other-standalone-project" };
  await (await chooseProjectJSON(page)).setFiles({
    name: "其他工程.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(other)),
  });
  const confirm = page.locator("#project-switch-dialog[open]");
  await confirm.waitFor();
  const message = await confirm.innerText();
  assert.ok(message.includes(original.id) && message.includes(other.id));
  assert.doesNotMatch(message, /CLI|常驻|panel console/);
  assert.equal(await page.locator(":focus").innerText(), "取消");
  await page.keyboard.press("Enter");
  await confirm.waitFor({ state: "detached" });
  assert.equal(await oldAction(page, "open-project").evaluate((el) => el === document.activeElement), true);
  const downloading = page.waitForEvent("download");
  await oldAction(page, "download-current-project").click();
  assert.deepEqual(JSON.parse(await readFile(await (await downloading).path(), "utf8")), original);
  assert.equal(await page.evaluate(() => __mainHost.attempted.length), writes);
  await page.keyboard.press("Escape");
  assert.equal(await opener.evaluate((el) => el === document.activeElement), true);
});

test("resident CLI overview is selectable at 320px without executing or copying anything", async (t) => {
  const page = await openPage(t, {
    viewport: { width: 320, height: 480 },
    hasTouch: true,
    projectContext: { cwd: "/isolated/PRIVATE_PATH", capabilities: { packageAssets: { hasConsole: true } } },
  });
  const original = await saved(page);
  const open = oldAction(page, "projects");
  const dialog = page.locator("#plan-dialog[open]");
  const help = dialog.locator(".project-json details");
  assert.match(await open.getAttribute("title"), /常驻 CLI/);
  const command = help.getByRole("textbox", { name: "常驻 CLI 只读命令" });
  const selected = () => command.evaluate((el) => [
    el === document.activeElement, el.readOnly, el.value, el.selectionStart, el.selectionEnd,
  ]);
  const full = [true, true, "overview", 0, 8];
  const pickers = [];
  page.on("filechooser", () => pickers.push("picker"));
  page.on("download", () => pickers.push("download"));
  await open.press("Enter");
  await dialog.waitFor();
  const actions = () => page.evaluate(() => ({
    calls: __mainHost.calls.length, writes: __mainHost.attempted.length,
    contexts: window.__cliProbe.contexts, clipboard: window.__cliProbe.clipboard,
  }));
  await page.evaluate(() => {
    const probe = window.__cliProbe = { contexts: 0, clipboard: 0 };
    const get = codeshellPanel.getContext;
    codeshellPanel.getContext = () => { probe.contexts++; return get(); };
    const unexpected = async () => { probe.clipboard++; };
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: unexpected, readText: unexpected, write: unexpected, read: unexpected },
    });
    document.execCommand = () => { probe.clipboard++; return false; };
  });
  const initial = await actions();
  await help.locator("summary").press("Enter");
  await settle(page);
  assert.equal(await command.count(), 1, "A selectable command must be reachable without a file picker");
  assert.match(await help.locator("summary").innerText(), /常驻 CLI.*只读/);
  assert.doesNotMatch(await help.innerText(), /PRIVATE_PATH/);
  await page.keyboard.press("Tab");
  assert.deepEqual(await selected(), full);
  // Synthetic copy shortcuts have no browser clipboard action.
  assert.equal(await command.evaluate((el) => ["ctrlKey", "metaKey"].every((modifier) =>
    el.dispatchEvent(new KeyboardEvent("keydown", {
      key: "c", code: "KeyC", [modifier]: true, bubbles: true, cancelable: true,
    })))), true);
  for (const gesture of ["click", "tap"]) {
    for (const x of [34, 66]) {
      await command[gesture]({ position: { x, y: 16 } });
      await settle(page);
      assert.deepEqual(await selected(), full, gesture + " selects exactly the one-line command");
    }
  }
  const box = await command.boundingBox();
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  const [, , , start, end] = await selected();
  assert.ok(start > 0 && start < end && end < 8, "Dragging selects just the requested text");
  await command.click();
  await settle(page);
  assert.deepEqual(await selected(), full);
  // Space can start a native dialog scroll. Finish the coordinate-based drag first.
  for (const key of ["Enter", "Space", "Delete", "Backspace", "/", "?"]) await page.keyboard.press(key);
  assert.deepEqual(await selected(), full);
  assert.deepEqual(await actions(), initial);
  assert.deepEqual(pickers, []);
  assert.deepEqual(await saved(page), original);
  assert.equal(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  await cyclePanelVisibility(page, 2);
  assert.deepEqual(await selected(), full);
  await page.keyboard.press("Escape");
  assert.equal(await open.evaluate((el) => el === document.activeElement), true);
  await oldAction(page, "new").click();
  await page.waitForFunction((id) => __mainHost.current().id !== id, original.id);
  await waitSaved(page);
  await open.click();
  await help.locator("summary").tap();
  await command.tap();
  assert.deepEqual(await selected(), full);
  assert.deepEqual(pickers, []);
});

for (const [width, height, font] of [[320, 480, 12], [320, 480, 24], [390, 640, 24]]) {
  test(`CLI help and retry stay in view at ${width}x${height} with ${font}px text`, async (t) => {
    const page = await openPage(t, {
      viewport: { width, height },
      seed: { ...seed, name: "旧版本工程".repeat(23) },
    });
    const original = await saved(page);
    await oldAction(page, "new").click();
    await page.waitForFunction((id) => __mainHost.current().id !== id, original.id);
    const current = await waitSaved(page);
    if (font > 12)
      await page.addStyleTag({ content: `#plan-dialog, #plan-dialog * { font-size: ${font}px !important }` });
    const opener = oldAction(page, "projects");
    const dialog = page.locator("#plan-dialog[open]");
    const download = oldAction(page, "download-current-project");
    const file = oldAction(page, "open-project");
    const summary = dialog.locator("summary");
    const focused = (control) => control.evaluate((el) => el === document.activeElement);
    // Avoid Playwright's automatic scroll into view before a locator click or press.
    const visible = (control) => control.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const clip = el.closest("dialog").getBoundingClientRect();
      return box.top >= clip.top && box.bottom <= clip.bottom && box.left >= clip.left &&
        box.right <= clip.right && el.contains(document.elementFromPoint(
          box.left + box.width / 2, box.top + box.height / 2,
        ));
    });
    await opener.press("Enter");
    await dialog.waitFor();
    for (const control of [dialog.locator(".recent-project"), download, file, summary]) {
      await page.keyboard.press("Tab");
      assert.ok(await focused(control));
      if (control === download) {
        assert.ok(await visible(dialog.getByRole("status")), "Check the panel revision before saving a copy");
        assert.ok(await visible(download));
      }
    }
    await page.keyboard.press("Enter");
    await settle(page);
    assert.ok(await visible(dialog.locator("details p").first()), "Opening help reveals the first paragraph");
    assert.equal(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
    const example = dialog.getByRole("textbox", { name: "常驻 CLI 只读命令" });
    await page.keyboard.press("Tab");
    assert.ok(await focused(example));
    assert.ok(await visible(example));
    assert.ok(await visible(dialog.locator("#project-cli-hint")), "The selection hint stays with the command");
    assert.equal(await example.evaluate((el) =>
      el.scrollWidth <= el.clientWidth && el.value.slice(el.selectionStart, el.selectionEnd) === "overview"), true);
    await page.keyboard.press("Shift+Tab");
    assert.ok(await focused(summary));
    await page.keyboard.press("End");
    await page.waitForFunction(() => {
      const el = document.querySelector("#plan-dialog");
      return el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
    });
    await cyclePanelVisibility(page, 2);
    assert.ok(await focused(summary));
    assert.ok(await visible(dialog.locator("details p").last()));
    // Let Chromium install file chooser interception before the trusted keypress.
    const choosing = page.waitForEvent("filechooser");
    await page.keyboard.press("Shift+Tab");
    assert.ok(await focused(file));
    await page.keyboard.press("Enter");
    await (await choosing).setFiles({
      name: "bad.json", mimeType: "application/json", buffer: Buffer.from("{"),
    });
    const error = dialog.getByRole("alert");
    await error.waitFor();
    assert.match(await error.innerText(), /JSON/);
    assert.ok(await visible(error), "File errors are visible beside the retry action");
    assert.ok(await focused(file));
    assert.ok(await visible(file));
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.ok(await focused(opener));
    await page.keyboard.press("Enter");
    await dialog.waitFor();
    assert.ok(await focused(dialog.locator('[data-action="close-dialog"]')));
    assert.equal(await dialog.locator("details").evaluate((el) => el.open), false);
    assert.equal(await dialog.getByRole("alert").count(), 0);
    assert.deepEqual(await saved(page), current);
  });
}

test("CLI exchange preserves a desktop edit made while the JSON file chooser was open", async (t) => {
  const { file, run, initial } = await cliExchangeProject();
  const page = await openPage(t);
  await oldAction(page, "projects").click();
  const chooser = await chooseProjectJSON(page);
  const writes = await page.evaluate(async () => {
    const session = __mainReadAudit.session();
    session.dispatch([{ type: "project.rename", name: "选择文件期间的改动" }],
      session.getState().identity, "后台改名");
    await session.flush();
    return __mainHost.attempted.length;
  });
  const changed = await saved(page);
  assert.equal(changed.name, "选择文件期间的改动");
  await chooser.setFiles(file);
  await page.waitForFunction(() => document.querySelector("#project-input").value === "");
  assert.deepEqual(await saved(page), changed, "A stale file picker must not replace the edited document");
  assert.equal(await page.evaluate(() => __mainHost.attempted.length), writes);
  assert.equal((await run("inspect")).revision, initial.revision);
  const dialog = page.locator("#plan-dialog[open]");
  assert.match(await dialog.locator('[role="alert"]').innerText(), /工程已变化.*重新选择/);
  assert.match(await dialog.locator('[role="status"]').innerText(), /选择文件期间的改动.*已自动保存/);
  assert.equal(await oldAction(page, "open-project").evaluate((el) => el === document.activeElement), true);
  const fresh = await chooseProjectJSON(page);
  await fresh.setFiles(file);
  await page.waitForFunction((id) => __mainHost.current().id === id, initial.id);
  assert.equal((await waitSaved(page)).name, initial.name);
});

async function holdProjectFile(page, file) {
  const picker = await chooseProjectJSON(page);
  await page.evaluate(() => {
    window.__finishProjectRead = undefined;
    const text = File.prototype.text;
    File.prototype.text = async function () {
      File.prototype.text = text;
      await new Promise((resolve) => { window.__finishProjectRead = resolve; });
      return text.call(this);
    };
  });
  await picker.setFiles(file);
  await page.waitForFunction(() => !!window.__finishProjectRead);
}

async function holdProjectRead(page, original) {
  await holdProjectFile(page, {
    name: "late.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ ...original, name: "迟到的替换" })),
  });
}

test("CLI exchange explains a lost file and accepts a retry in the same Host project", async (t) => {
  const page = await openPage(t, {
    projectContext: {
      sessionId: "chat-a",
      projectScope: { version: 1, environmentId: "env", projectId: "project", rootId: "a" },
    },
  });
  const original = await saved(page);
  const file = resolve(directory, "disappearing-project.json");
  const replacement = { ...original, name: "重新选择成功" };
  await writeFile(file, JSON.stringify(replacement));
  await oldAction(page, "projects").click();
  await holdProjectFile(page, file);
  await rm(file);
  await page.evaluate(() => __finishProjectRead());
  await page.waitForFunction(() => !document.querySelector("#project-input").value);
  assert.deepEqual(await saved(page), original);
  assert.match(await page.locator('#plan-dialog [role="alert"]').innerText(), /读取.*权限.*重新选择/);
  assert.equal(await oldAction(page, "open-project").evaluate((el) => el === document.activeElement), true);
  await writeFile(file, JSON.stringify(replacement));
  const picker = await chooseProjectJSON(page);
  await page.evaluate(() => {
    __projectContext.sessionId = "chat-b";
    for (const listener of __mainHost.events["context.changed"]) listener({ sessionId: "chat-b" });
  });
  await picker.setFiles(file);
  await page.waitForFunction((name) => __mainHost.current().name === name, replacement.name);
});

test("CLI exchange rejects a late file before asking to discard drafts after a Host project change", async (t) => {
  const page = await openPage(t, {
    projectContext: { projectScope: { version: 1, environmentId: "env", projectId: "project", rootId: "a" } },
  });
  const original = await saved(page);
  await production(page);
  await page.locator("#ai-prompt").fill("保留原稿");
  await oldAction(page, "projects").click();
  await holdProjectRead(page, original);
  const writes = await page.evaluate(() => {
    const before = __mainHost.attempted.length;
    const scope = __projectContext.projectScope;
    for (const rootId of ["b", "a"]) {
      __projectContext.projectScope = { ...scope, rootId };
      for (const listener of __mainHost.events["context.changed"])
        listener({ projectScope: __projectContext.projectScope });
    }
    __finishProjectRead();
    return before;
  });
  await page.waitForFunction(() =>
    document.querySelector("#project-switch-dialog[open]") || !document.querySelector("#project-input").value);
  assert.equal(await page.locator("#project-switch-dialog").count(), 0);
  assert.match(await page.locator('#plan-dialog [role="alert"]').innerText(), /重新打开视频面板/);
  assert.equal(await oldAction(page, "open-project").evaluate((el) => el === document.activeElement), true);
  assert.equal(await page.locator("#ai-prompt").inputValue(), "保留原稿");
  assert.equal(await page.evaluate(() => __mainHost.attempted.length), writes);
  assert.deepEqual(await saved(page), original);
});

for (const when of ["while reading JSON", "during a local write"]) {
  test("CLI exchange keeps existing IndexedDB archives after losing Host access " + when, async (t) => {
    const page = await openPage(t, { browserStorage: true });
    const active = () => page.evaluate(() => __mainReadAudit.session().read());
    const first = await active();
    // A populated archive no longer needs a legacy storage.get on each switch.
    await oldAction(page, "new").click();
    await page.waitForFunction((id) => __mainReadAudit.session().read().id !== id, first.id);
    const current = await active();
    await oldAction(page, "projects").click();
    await holdProjectRead(page, first);
    await page.evaluate((late) => {
      const revoke = () => {
        window.__lostAccess = true;
        for (const listener of __mainHost.events["context.changed"])
          listener(late ? { availableMethods: [] } : { cwd: "/isolated/replaced" });
      };
      if (late) {
        const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key) {
          const request = get.call(this, key);
          if (this.name === "documents" && this.transaction.mode === "readwrite" &&
              key === JSON.stringify(["/isolated/editor-main", "video-studio-current"])) {
            IDBObjectStore.prototype.get = get;
            request.addEventListener("success", revoke, { once: true });
          }
          return request;
        };
      } else revoke();
      __finishProjectRead();
    }, when === "during a local write");
    await page.waitForFunction(() => !document.querySelector("#project-input").value);
    assert.equal(await page.evaluate(() => window.__lostAccess), true);
    assert.equal((await active()).id, current.id);
    assert.match(await page.locator('#plan-dialog [role="alert"]').innerText(), /重新打开视频面板/);
    await page.reload();
    await page.locator("#editor-workspace").waitFor();
    assert.deepEqual(await active(), current, "The original IndexedDB document must survive reopening");
    await oldAction(page, "projects").click();
    await page.locator(`#plan-dialog[open] [data-project="${first.id}"]`).waitFor();
  });
}

// Desktop publishes the full context on rebind. Its manifest-derived methods
// stay present even when the trusted workspace gate changes.
async function desktopTrust(page, ...states) {
  await page.evaluate(async (states) => {
    for (const trusted of states) {
      window.__projectContext.trusted = trusted;
      const context = await window.codeshellPanel.getContext();
      for (const listener of window.__mainHost.events["context.changed"]) listener(context);
    }
  }, states);
}

test("CLI exchange rejects a file picked before Desktop trust was withdrawn and restored", async (t) => {
  const page = await openPage(t, { projectContext: { host: "desktop", trusted: true } });
  const original = await saved(page);
  await oldAction(page, "projects").click();
  await holdProjectRead(page, original);
  const writes = await page.evaluate(() => __mainHost.attempted.length);
  await desktopTrust(page, false, true);
  await page.evaluate(() => __finishProjectRead());
  await page.waitForFunction(() => !document.querySelector("#project-input").value);
  assert.equal(await page.evaluate(() => __mainHost.attempted.length), writes);
  assert.deepEqual(await saved(page), original);
  assert.match(await page.locator('#plan-dialog [role="alert"]').innerText(), /信任.*重新/);
  const chooser = await chooseProjectJSON(page);
  await desktopTrust(page, false);
  await chooser.setFiles({ name: "blocked.json", mimeType: "application/json", buffer: Buffer.from("{}") });
  await page.waitForFunction(() => !document.querySelector("#project-input").value);
  assert.match(await page.locator('#plan-dialog [role="alert"]').innerText(), /未受信任/);
  await desktopTrust(page, true);
  await holdProjectRead(page, original);
  await desktopTrust(page, true);
  await page.evaluate(() => __finishProjectRead());
  await page.waitForFunction(() => __mainHost.current().name === "迟到的替换");
});

test("CLI exchange rechecks Desktop trust after reading the latest document for a replacement", async (t) => {
  const page = await openPage(t, { projectContext: { host: "desktop", trusted: true } });
  const before = await saved(page);
  await oldAction(page, "projects").click();
  await holdProjectRead(page, before);
  const writes = await page.evaluate(() => {
    const call = window.codeshellPanel.call;
    window.codeshellPanel.call = async (method, args) => {
      const value = await call(method, args);
      if (method === "media.document.get" && args.key === "video-studio-current") {
        window.codeshellPanel.call = call;
        await new Promise((resolve) => { window.__resumeRead = resolve; });
      }
      return value;
    };
    __finishProjectRead();
    return __mainHost.latestStorageRevision();
  });
  await page.waitForFunction(() => !!window.__resumeRead);
  await desktopTrust(page, false, true);
  await page.evaluate(() => __resumeRead());
  await page.waitForFunction(() => !document.querySelector("#project-input").value);
  assert.equal(await page.evaluate(() => __mainHost.latestStorageRevision()), writes);
  assert.deepEqual(await saved(page), before);
  assert.match(await page.locator('#plan-dialog [role="alert"]').innerText(), /信任.*重新/);
});

for (const target of ["backup export", "history restore"]) {
  test("Desktop trust changes fence a delayed " + target + " and allow a fresh choice", async (t) => {
    const page = await openPage(t, { projectContext: { host: "desktop", trusted: true } });
    const before = await saved(page);
    const version = await page.evaluate(() => __mainHost.latestStorageRevision());
    await clickEditorAction(page, "rectangle");
    const edited = await waitSaved(page);
    await production(page);
    await oldAction(page, "versions").first().click();
    const exporting = target === "backup export";
    const button = page.locator(exporting ? "[data-upgrade-export]" : `[data-version="${version}"]`);
    await button.waitFor();
    await page.setViewportSize({ width: 390, height: 480 });
    const writes = await page.evaluate((exporting) => {
      const call = window.codeshellPanel.call;
      window.codeshellPanel.call = async (method, args) => {
        const value = await call(method, args);
        if (method === "media.document.get" && (exporting
          ? args.key.startsWith("video-studio-legacy-")
          : args.key === "video-studio-current" && args.revision !== undefined)) {
          window.codeshellPanel.call = call;
          await new Promise((resolve) => { window.__resumeRead = resolve; });
        }
        return value;
      };
      window.__downloads = [];
      document.addEventListener("click", (event) => {
        if (event.target instanceof HTMLAnchorElement && event.target.download) {
          window.__downloads.push(event.target.download);
          event.preventDefault();
        }
      }, true);
      return __mainHost.attempted.length;
    }, exporting);
    await button.click();
    await page.waitForFunction(() => !!window.__resumeRead);
    await desktopTrust(page, false, true);
    await page.evaluate(() => __resumeRead());
    await page.waitForFunction(() =>
      !document.querySelector('#plan-dialog[open] [data-version]:disabled'));
    assert.deepEqual(await page.evaluate(() => __downloads), []);
    assert.equal(await page.evaluate(() => __mainHost.attempted.length), writes);
    assert.deepEqual(await saved(page), edited);
    assert.match(await page.locator("#toast").textContent(), /信任.*重新/);
    const feedback = page.locator('#plan-dialog[open] [role="alert"]');
    assert.equal(await feedback.count(), 1, "The modal covers the toast on a short screen");
    assert.match(await feedback.innerText(), /信任.*重新/);
    assert.equal(await button.evaluate((node) => document.activeElement === node), true);
    assert.equal(await feedback.evaluate((node) => {
      const box = node.getBoundingClientRect(), dialog = node.closest("dialog").getBoundingClientRect();
      return box.top >= dialog.top && box.bottom <= dialog.bottom;
    }), true);
    await button.click();
    if (exporting) {
      await page.waitForFunction(() => __downloads.length === 1);
      assert.match(await page.evaluate(() => __downloads[0]), /before-upgrade\.video-project\.json$/);
    } else {
      await page.waitForFunction((r) => __mainHost.current().revision > r, edited.revision);
      assert.deepEqual((await saved(page)).sequences, before.sequences);
    }
  });
}

test("CLI exchange ignores a pending read after closing and reopening the project dialog", async (t) => {
  const page = await openPage(t);
  const original = await saved(page);
  await oldAction(page, "projects").click();
  await holdProjectRead(page, original);
  await page.keyboard.press("Escape");
  await oldAction(page, "projects").click();
  await page.evaluate(() => window.__finishProjectRead());
  await page.waitForFunction(() => document.querySelector("#project-input").value === "");
  assert.deepEqual(await saved(page), original);
  assert.equal(await page.locator("#plan-dialog[open]").count(), 1);
  assert.equal(await page.locator('#plan-dialog [role="alert"]').isVisible(), false);
});

test("CLI exchange distinguishes same-named files and projects before saving a replacement", async (t) => {
  const filename = "演示  一版 & 中文.json";
  const options = { name: "春夏 计划", output: "作品 导出/" + filename };
  const a = await cliExchangeProject(options);
  const b = await cliExchangeProject(options);
  assert.notEqual(a.initial.id, b.initial.id);
  assert.equal(a.initial.documentRevision, b.initial.documentRevision);
  const page = await openPage(t, { viewport: { width: 320, height: 480 } });
  const projects = oldAction(page, "projects");
  await projects.click();
  await (await chooseProjectJSON(page)).setFiles(a.file);
  await page.waitForFunction((id) => __mainHost.current().id === id, a.initial.id);
  const original = await waitSaved(page);
  await projects.click();
  const writes = await page.evaluate(() => __mainHost.attempted.length);
  await (await chooseProjectJSON(page)).setFiles([]);
  await settle(page);
  assert.equal(await page.evaluate(() => __mainHost.attempted.length), writes);
  assert.deepEqual(await saved(page), original);
  await (await chooseProjectJSON(page)).setFiles(b.file);
  await page.waitForFunction(() => document.querySelector("#project-switch-dialog[open]") ||
    !document.querySelector("#project-input").value);
  const confirm = page.locator("#project-switch-dialog[open]");
  assert.equal(await confirm.count(), 1, "The project names, filenames and document revisions all match");
  assert.match(await confirm.innerText(), /同名/);
  assert.equal(await confirm.locator("[data-project-file]").textContent(), filename);
  const details = await confirm.innerText();
  assert.ok(details.includes(a.initial.id) && details.includes(b.initial.id));
  assert.ok(!details.includes(directory), "The file picker only exposes a basename");
  assert.equal(await confirm.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  assert.equal(await page.locator(":focus").innerText(), "取消");
  const scale = await page.addStyleTag({
    content: "#project-switch-dialog, #project-switch-dialog * { font-size: 24px !important }",
  });
  assert.ok(await confirm.evaluate((el) => el.scrollWidth <= el.clientWidth &&
    [...el.querySelectorAll("button")].every((button) => {
      const box = button.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight;
    })));
  await page.keyboard.press("Shift+Tab");
  assert.equal(await page.evaluate(() => document.activeElement.id), "project-switch-details");
  await page.keyboard.press("Tab");
  assert.equal(await page.locator(":focus").innerText(), "取消");
  await scale.evaluate((node) => node.remove());
  await cyclePanelVisibility(page, 2);
  await page.keyboard.press("Enter");
  await confirm.waitFor({ state: "detached" });
  assert.equal(await oldAction(page, "open-project").evaluate((el) => el === document.activeElement), true);
  assert.equal(await page.evaluate(() => __mainHost.attempted.length), writes);
  assert.deepEqual(await saved(page), original);

  await (await chooseProjectJSON(page)).setFiles(b.file);
  await confirm.getByRole("button", { name: "仍然切换" }).click();
  await page.waitForFunction((id) => __mainHost.current().id === id, b.initial.id);
  await waitSaved(page);
  await clickEditorAction(page, "rectangle");
  const edited = await waitSaved(page);
  assert.equal(edited.id, b.initial.id);
  assert.equal(edited.revision, b.initial.documentRevision + 1);
  await projects.click();
  const dialog = page.locator("#plan-dialog[open]");
  await dialog.locator("summary").press("Enter");
  const help = await dialog.locator("details").innerText();
  assert.ok(help.includes(b.initial.id) && !help.includes(a.initial.id));
  assert.match(help, /expectedRevision.*目标 CLI.*result\.revision.*字符串/);
  const pending = page.waitForEvent("download");
  await oldAction(page, "download-current-project").click();
  const exported = await pending;
  assert.equal(exported.suggestedFilename(), options.name + ".video-project.json");
  const documentFile = await exported.path();
  assert.deepEqual(JSON.parse(await readFile(documentFile, "utf8")), edited);
  await assert.rejects(
    b.run("import", { documentFile, expectedRevision: edited.revision }),
    (error) => JSON.parse(error.stdout).error.code === "INVALID_INPUT",
  );
  for (const cli of [a, b]) assert.equal((await cli.run("overview")).revision, cli.initial.revision);

  // Returning to the old CLI export would otherwise remove the panel edit
  // and assign the now-empty sequence a higher document revision.
  await (await chooseProjectJSON(page)).setFiles(b.file);
  await page.waitForFunction(() => document.querySelector("#project-switch-dialog[open]") ||
    !document.querySelector("#project-input").value);
  assert.equal(await confirm.count(), 1);
  assert.match(await confirm.innerText(), /修订号较小/);
  assert.match(await confirm.innerText(), /文件工程 ID · 文档修订 0/);
  assert.match(await confirm.innerText(), /当前面板 ID · 文档修订 1/);
  await page.keyboard.press("Escape");
  await confirm.waitFor({ state: "detached" });
  assert.deepEqual(await saved(page), edited);
});

test("a blank untitled studio opens a namesake backup without a redundant prompt", async (t) => {
  const page = await openPage(t, { records: { "video-studio-current": null } });
  const previous = await saved(page);
  const target = { ...previous, id: "restored-project" };
  await oldAction(page, "projects").click();
  await (await chooseProjectJSON(page)).setFiles({
    name: "未命名项目.video-project.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(target)),
  });
  await page.waitForFunction(() => document.querySelector("#project-switch-dialog[open]") ||
    !document.querySelector("#project-input").value);
  assert.deepEqual(await saved(page), target);
});

test("CLI exchange round-trips a 390px desktop backup without implicit writes to the CLI slot", async (t) => {
  const { file, run, initial, slot } = await cliExchangeProject();
  const page = await openPage(t, { viewport: { width: 390, height: 844 } });
  const original = await saved(page);
  await oldAction(page, "projects").click();
  const dialog = page.locator("#plan-dialog[open]");
  const invalid = await chooseProjectJSON(page);
  await invalid.setFiles({ name: "bad.json", mimeType: "application/json", buffer: Buffer.from("{") });
  await page.waitForFunction(() => document.querySelector("#project-input").value === "");
  assert.deepEqual(await saved(page), original);
  assert.match(await dialog.locator('[role="alert"]').innerText(), /JSON/);
  const fresh = await chooseProjectJSON(page);
  await fresh.setFiles(file);
  await page.waitForFunction((id) => __mainHost.current().id === id, initial.id);
  const opened = await waitSaved(page);
  assert.deepEqual(opened, JSON.parse(await readFile(file, "utf8")));
  await page.locator("#project-name").fill("面板编辑的版本");
  await page.locator("#project-name").press("Tab");
  const edited = await waitSaved(page);
  assert.equal(edited.name, "面板编辑的版本");
  assert.equal(edited.revision, opened.revision + 1);
  await oldAction(page, "projects").click();
  assert.match(await dialog.innerText(), /面板编辑的版本.*修订 1.*已自动保存/);
  await dialog.locator("summary").press("Enter");
  assert.match(await dialog.innerText(), /expectedRevision/);
  assert.equal(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  assert.equal(await dialog.locator(".project-json .dialog-actions button").evaluateAll(
    (buttons) => buttons.length === 2 && buttons.every((el) => {
      const box = el.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight;
    }),
  ), true);
  const pending = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "下载当前工程 JSON" }).click();
  const backup = await (await pending).path();
  assert.deepEqual(JSON.parse(await readFile(backup, "utf8")), edited);
  const inspected = await run("inspect");
  assert.equal(inspected.revision, initial.revision);
  assert.equal(inspected.name, initial.name);
  await run("import", { documentFile: backup, expectedRevision: inspected.revision });
  await assert.rejects(
    run("import", { documentFile: file, expectedRevision: inspected.revision }),
    (error) => error.code === 3 && JSON.parse(error.stdout).error.code === "REVISION_CONFLICT",
  );
  assert.deepEqual(JSON.parse(await readFile(slot, "utf8")), edited);
  assert.deepEqual(await saved(page), edited);
});

test("main rejects a failed restore without replacing its current document", async (t) => {
  const page = await openPage(t);
  await clickEditorAction(page, "rectangle");
  const current = await property(page, "水平位置（%）", 31);
  const incoming = structuredClone(current);
  incoming.revision = 0;
  incoming.name = "不得激活的版本";
  shapeFrom(incoming).transform.x = 0.88;
  await page.evaluate(() => window.__mainHost.fail(true));
  await page.locator("#project-input").setInputFiles({
    name: "restore.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(incoming)),
  });
  await page.waitForFunction(() =>
    document.querySelector("#toast").textContent.includes("模拟磁盘保存失败"),
  );
  assert.deepEqual(await saved(page), current);
  assert.equal(await page.locator("#project-name").inputValue(), current.name);
  await page.locator(`[data-et-clip="${shapeFrom(current).id}"]`).click();
  assert.equal(await page.getByLabel("水平位置（%）", { exact: true }).inputValue(), "31");
});

test("main initial read failure never writes an empty replacement over unreadable data", async (t) => {
  const page = await openPage(t, { failRead: true });
  await page.waitForFunction(() =>
    document.querySelector("#toast").textContent.includes("原有工程无法恢复"),
  );
  assert.equal(await page.locator("#editor-workspace").count(), 0);
  assert.deepEqual(await saved(page), seed);
  assert.equal(
    await page.evaluate(
      () => window.__mainHost.attempted.filter((c) => c.key === "video-studio-current").length,
    ),
    0,
  );
  assert.equal(await page.locator("#save-state").textContent(), "恢复失败");
});

test("manual legacy rough-cut markers and assembly preserve an advanced layer and remain single-step undoable", async (t) => {
  // Range editing of an offline source is supported; source decoding is outside this metadata test.
  const page = await openPage(t, { missingAudio: true });
  await clickEditorAction(page, "rectangle");
  const before = await property(page, "旋转（度）", 23),
    shape = shapeFrom(before);
  await production(page);
  await page.locator('#studio [data-tab="roughcut"]').click();
  await page.locator("#roughcut-source").selectOption("missing-audio");
  await page.locator("#roughcut-in").fill("00:00:01:00");
  await page.locator("#roughcut-in").press("Tab");
  await page.locator("#roughcut-out").fill("00:00:03:00");
  await page.locator("#roughcut-out").press("Tab");
  await page.locator('[data-roughcut-field="name"]').fill("保留中间两秒");
  await oldAction(page, "roughcut-save").click();
  await page.waitForFunction(
    (revision) => window.__mainHost.current().revision > revision,
    before.revision,
  );
  const marked = await waitSaved(page);
  assert.equal(marked.revision, before.revision + 1);
  assert.deepEqual(shapeFrom(marked), shape);
  assert.deepEqual(
    marked.production.roughCuts.map(({ assetId, inFrame, outFrame, name }) => ({
      assetId,
      inFrame,
      outFrame,
      name,
    })),
    [{ assetId: "missing-audio", inFrame: 30, outFrame: 90, name: "保留中间两秒" }],
  );
  await oldAction(page, "roughcut-append").click();
  await page.waitForFunction(
    (revision) => window.__mainHost.current().revision > revision,
    marked.revision,
  );
  const assembled = await waitSaved(page);
  assert.equal(assembled.revision, marked.revision + 1);
  const audio = assembled.sequences
    .flatMap((s) => s.clips)
    .find((c) => c.kind === "media" && c.assetId === "missing-audio");
  assert.ok(audio);
  assert.equal(audio.duration, 480000);
  assert.deepEqual(audio.timeMap.points, [
    { time: 0, source: 240000 },
    { time: 480000, source: 720000 },
  ]);
  assert.deepEqual(shapeFrom(assembled), shape);
  await returnEditor(page);
  await clickEditorAction(page, "undo");
  const undone = await waitSaved(page);
  assert.deepEqual(undone.sequences, marked.sequences);
  assert.deepEqual(undone.production, marked.production);
});

test("main exposes canonical agent edits with exact frame rate, durable save and shared undo", async (t) => {
  const page = await openPage(t);
  const result = await page.evaluate(async () => {
    const tools = window.__mainHost.tools;
    const current = tools.read_video_project({ editor: { view: "project" } });
    const saved = window.__mainHost.current();
    const sequenceId = tools.read_video_project({
      editor: { view: "project", path: "/activeSequenceId" },
    }).page.value;
    const result = await tools.apply_video_edit({
      editor: {
        identity: current.identity,
        label: "AI 更新帧率与工程名称",
        steps: [
          {
            kind: "operations",
            operations: [
              {
                type: "sequence.update",
                sequenceId,
                patch: { frameRate: { numerator: 30000, denominator: 1001 } },
              },
              { type: "project.rename", name: "精确 NTSC 工程" },
            ],
          },
        ],
      },
    });
    return {
      registered: Object.keys(tools),
      previous: current.identity,
      result,
      frameRate: tools.read_video_project({
        editor: { view: "project", identity: result.identity, path: "/sequences/0/frameRate" },
      }),
      document: window.__mainHost.current(),
    };
  });
  for (const name of ["read_video_project", "apply_video_edit", "render_video_project"])
    assert.ok(result.registered.includes(name));
  assert.equal(result.result.identity.revision, result.previous.revision + 1);
  assert.equal(result.document.name, "精确 NTSC 工程");
  assert.deepEqual(result.document.sequences[0].frameRate, { numerator: 30000, denominator: 1001 });
  assert.equal(result.frameRate.timebase, 240000);
  assert.deepEqual(
    result.frameRate.page.entries.map(({ key, value }) => [key, value]),
    [
      ["numerator", 30000],
      ["denominator", 1001],
    ],
  );
  assert.equal(await page.locator("#project-name").inputValue(), "精确 NTSC 工程");
  await clickEditorAction(page, "undo");
  const restored = await waitSaved(page);
  assert.equal(restored.name, seed.name);
  assert.deepEqual(restored.sequences[0].frameRate, { numerator: 30, denominator: 1 });
  await clickEditorAction(page, "redo");
  await waitSaved(page);
  await page.reload();
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  assert.equal((await saved(page)).name, "精确 NTSC 工程");
});

test("main agent candidate save failure leaves canonical state unchanged and requires a fresh identity after manual edits", async (t) => {
  const page = await openPage(t);
  const before = await saved(page);
  const result = await page.evaluate(async () => {
    const tools = window.__mainHost.tools,
      identity = tools.read_video_project({ editor: { view: "project" } }).identity;
    const request = {
      identity,
      label: "AI 候选",
      steps: [{ kind: "operations", operations: [{ type: "project.rename", name: "未保存候选" }] }],
    };
    window.__mainHost.fail(true);
    let message;
    try {
      await tools.apply_video_edit({ editor: request });
    } catch (error) {
      message = String(error);
    }
    window.__mainHost.fail(false);
    return { message, identity, state: tools.read_video_project({ editor: { view: "project" } }) };
  });
  assert.match(result.message, /模拟磁盘保存失败/);
  assert.deepEqual(result.state.identity, result.identity);
  assert.deepEqual(await saved(page), before);
  assert.equal(await page.locator("#project-name").inputValue(), seed.name);
  await clickEditorAction(page, "rectangle");
  const edited = await waitSaved(page);
  const stale = await page.evaluate(async (identity) => {
    try {
      await window.__mainHost.tools.apply_video_edit({
        editor: {
          identity,
          label: "旧候选",
          steps: [
            { kind: "operations", operations: [{ type: "project.rename", name: "过期覆盖" }] },
          ],
        },
      });
      return "accepted";
    } catch (error) {
      return String(error);
    }
  }, result.identity);
  assert.match(stale, /版本已变化/);
  assert.deepEqual(await saved(page), edited);
});

test("main subtitle workbench reviews SRT, retries failed durable save, and shares undo and reload", async (t) => {
  const page = await openPage(t),
    before = await saved(page);
  await clickEditorAction(page, "captions");
  const dialog = page.getByRole("region", { name: "字幕工作台" });
  await dialog.waitFor({ state: "visible" });
  assert.equal(
    await page.locator('#studio .rail [data-tab="transcript"]').getAttribute("aria-pressed"),
    "true",
    "更多工具 → 语音字幕 opens the shared 字幕 page",
  );
  assert.equal(await page.locator("dialog.editor-captions").count(), 0);
  assert.equal(await dialog.getByRole("button", { name: "生成所选声音字幕" }).isDisabled(), true);
  assert.equal(await dialog.getByRole("button", { name: "预览翻译" }).isDisabled(), true);
  await dialog.locator("[data-caption-srt-input]").setInputFiles({
    name: "字幕.srt",
    mimeType: "application/x-subrip",
    buffer: Buffer.from("1\n00:00:03,123 --> 00:00:04,987\n新导入字幕\n"),
  });
  await dialog.locator(".ec-candidate").filter({ hasText: "新导入字幕" }).waitFor();
  assert.deepEqual(await saved(page), before);
  await page.evaluate(() => window.__mainHost.fail(true));
  await dialog.getByRole("button", { name: "应用预览", exact: true }).click();
  await dialog.locator(".ec-status").filter({ hasText: "模拟磁盘保存失败" }).waitFor();
  assert.deepEqual(await saved(page), before);
  assert.equal(
    await dialog.getByRole("button", { name: "应用预览", exact: true }).isEnabled(),
    true,
  );
  await page.evaluate(() => window.__mainHost.fail(false));
  await dialog.getByRole("button", { name: "应用预览", exact: true }).click();
  await dialog.locator(".ec-status").filter({ hasText: "字幕已保存" }).waitFor();
  const changed = await waitSaved(page),
    imported = changed.sequences[0].clips.find((clip) => clip.text === "新导入字幕");
  assert.equal(imported.start, 749520);
  assert.equal(imported.duration, 447360);
  await returnEditor(page);
  await clickEditorAction(page, "undo");
  assert.equal(
    (await waitSaved(page)).sequences[0].clips.some((clip) => clip.text === "新导入字幕"),
    false,
  );
  await clickEditorAction(page, "redo");
  await waitSaved(page);
  await page.reload();
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  await clickEditorAction(page, "captions");
  assert.deepEqual(
    await page
      .getByRole("region", { name: "字幕工作台" })
      .getByRole("textbox", { name: "字幕文字", exact: true })
      .evaluateAll((inputs) => inputs.map((input) => input.value)),
    ["原始字幕", "新导入字幕"],
  );
  assert.equal(
    (await saved(page)).sequences[0].clips.find((clip) => clip.text === "新导入字幕").start,
    749520,
  );
});

test("main translation preview uses the Host model and applies bilingual subtitles only after review", async (t) => {
  const page = await openPage(t, { translation: true }),
    before = await saved(page);
  await clickEditorAction(page, "captions");
  const dialog = page.getByRole("region", { name: "字幕工作台" });
  await dialog.getByRole("button", { name: "预览翻译", exact: true }).click();
  await dialog.locator(".ec-candidate").filter({ hasText: "Translation: 原始字幕" }).waitFor();
  assert.deepEqual(await saved(page), before);
  const requests = await page.evaluate(() =>
    window.__mainHost.calls.filter((call) => call.method === "agent.task.start"),
  );
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].args.toolNames, []);
  await dialog.getByRole("button", { name: "应用预览", exact: true }).click();
  await dialog.locator(".ec-status").filter({ hasText: "字幕已保存" }).waitFor();
  const result = await waitSaved(page),
    caption = result.sequences[0].clips.find((clip) => clip.kind === "text");
  assert.equal(caption.text, "原始字幕\nTranslation: 原始字幕");
  await page.screenshot({ path: "/tmp/video-studio-caption-workbench-main.png", fullPage: true });
  await clickEditorAction(page, "undo");
  assert.equal(
    (await waitSaved(page)).sequences[0].clips.find((clip) => clip.kind === "text").text,
    "原始字幕",
  );
});

const T = 240000;
const visual = () => ({
  transform: {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
    opacity: 1,
    flipX: false,
    flipY: false,
    fit: "contain",
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
  },
  color: {
    exposure: 0,
    brightness: 0,
    contrast: 1,
    saturation: 1,
    temperature: 0,
    tint: 0,
    hue: 0,
    curves: [],
    hsl: [],
  },
  blendMode: "normal",
});
const track = (id, kind, name) => ({
  id,
  kind,
  name,
  locked: false,
  hidden: false,
  muted: false,
  volume: 1,
  pan: 0,
});
const picture = (id, trackId, start, duration) => ({
  id,
  trackId,
  start,
  duration,
  label: id,
  kind: "media",
  assetId: "camera",
  ...visual(),
  audio: { volume: 1, pan: 0, fadeIn: 0, fadeOut: 0, pitchSemitones: 0, preservePitch: true },
  timeMap: {
    points: [
      { time: 0, source: 0 },
      { time: duration, source: duration },
    ],
  },
});
/** Real footage: off-frame source length and placement plus a second picture track. */
const realMediaSeed = {
  schemaVersion: 2,
  timebase: T,
  id: "caption-real-media",
  name: "实拍字幕",
  revision: 3,
  activeSequenceId: "main",
  exportProfiles: [],
  assets: [
    { id: "camera", name: "实拍画面", kind: "demo", duration: 10_000_123, width: 640, height: 360 },
  ],
  sequences: [
    {
      id: "main",
      name: "主时间线",
      width: 640,
      height: 360,
      frameRate: { numerator: 30000, denominator: 1001 },
      background: "#000000",
      timelineMode: "free",
      tracks: [
        track("v1", "video", "画面"),
        track("v2", "video", "画中画"),
        track("t1", "text", "字幕"),
      ],
      clips: [
        picture("camera-main", "v1", 1_234_567, 10_000_123),
        picture("camera-overlay", "v2", 0, 2_400_011),
        {
          id: "existing-caption",
          trackId: "t1",
          start: 2_000_001,
          duration: 500_003,
          label: "字幕",
          kind: "text",
          role: "subtitle",
          text: "实拍里的现有字幕",
          style: {
            layout: "box",
            fontFamily: "system-ui",
            fontSize: 48,
            fontWeight: 600,
            italic: false,
            color: "#ffffff",
            strokeColor: "#000000",
            strokeWidth: 0,
            background: "#00000000",
            backgroundRadius: 0,
            padding: 0,
            align: "center",
            lineHeight: 1.4,
            letterSpacing: 0,
            maxWidth: 0.85,
            highlightColor: "#ffe46b",
            shadow: { color: "#00000000", blur: 0, x: 0, y: 0 },
            animation: "none",
          },
          words: [],
          ...visual(),
        },
      ],
      transitions: [],
      markers: [],
    },
  ],
};
test("composition shortcut help matches the active editor and cut navigation preserves off-frame edges", async (t) => {
  const page = await openPage(t, { seed: realMediaSeed });
  const before = await waitSaved(page),
    timeline = page.locator("[data-ew-timeline]"),
    time = page.locator("[data-ew-seek]");
  await timeline.focus();
  await page.keyboard.press("Home");
  await page.waitForFunction(() => Number(document.querySelector("[data-ew-seek]").value) === 0);
  for (const boundary of [1_234_567, 2_000_001, 2_400_011]) {
    await page.keyboard.press("ArrowDown");
    await page.waitForFunction((expected) => Number(document.querySelector("[data-ew-seek]").value) === expected, boundary);
    assert.equal(Number(await time.inputValue()), boundary, "Navigation must not snap before the new clip's actual start");
  }
  await page.keyboard.press("?");
  const dialog = page.locator(".shortcuts-dialog");
  await dialog.waitFor({ state: "visible" });
  assert.match(await dialog.innerText(), /10 帧/);
  assert.match(await dialog.innerText(), /跨轨/);
  assert.match(await dialog.innerText(), /临时关闭吸附/);
  assert.match(await dialog.innerText(), /Alt/);
  assert.match(await dialog.innerText(), /以鼠标位置缩放/);
  assert.match(await dialog.innerText(), /横向滚动时间轴/);
  assert.match(await dialog.innerText(), /复制 \/ 剪切 \/ 粘贴 \/ 原位复制/);
  assert.match(await dialog.innerText(), /Ctrl C · X · V · D/);
  assert.match(await dialog.innerText(), /粘贴从播放头开始，跨序列按第 N 条同类轨道对应/);
  assert.match(await dialog.innerText(), /原位复制会为副本新建平行轨/);
  assert.match(await dialog.innerText(), /打开点标记 \/ 所选片段范围草稿/);
  assert.match(await dialog.innerText(), /M \/ Shift \+ M/);
  assert.match(await dialog.innerText(), /裁头保留右侧 \/ 裁尾保留左侧/);
  assert.match(await dialog.innerText(), /Q \/ W/);
  assert.doesNotMatch(await dialog.innerText(), /5 秒|切换磁吸/);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await timeline.getByRole("button", { name: "剪辑快捷键", exact: true }).click();
  await dialog.waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  await page.locator('[data-et-track-name="v1"]').focus();
  await page.keyboard.press("?");
  assert.equal(await dialog.count(), 0, "Typing a question mark must not open shortcut help");
  assert.deepEqual(await saved(page), before);
});

test("composition marker shortcut reveals its draft in the narrow inspector panel", async (t) => {
  const page = await openPage(t, { seed: realMediaSeed, viewport: { width: 390, height: 844 } }), before = await waitSaved(page);
  assert.equal(await page.locator(".workspace").getAttribute("data-narrow-panel"), "viewer");
  await page.locator("[data-ew-timeline]").focus(); await page.keyboard.press("m");
  assert.equal(await page.getByLabel("标记名称", { exact: true }).isVisible(), true);
  assert.equal(await page.locator(".workspace").getAttribute("data-narrow-panel"), "inspector");
  assert.equal(await page.locator('button[data-narrow-panel="inspector"]').getAttribute("aria-pressed"), "true");
  assert.equal(await page.getByLabel("标记名称", { exact: true }).evaluate((node) => document.activeElement === node), true);
  assert.deepEqual(await saved(page), before);
});

/** Five tracks with clips: two pictures, captions and two sound tracks, as a docked panel shows them. */
const denseSeed = {
  ...realMediaSeed,
  id: "dense-layout",
  name: "一个名字很长、在窄面板里也要保持可见的多轨工程",
  assets: [
    ...realMediaSeed.assets,
    { id: "room", name: "现场声.wav", kind: "audio", duration: 10_000_123 },
    { id: "music", name: "音乐.wav", kind: "audio", duration: 10_000_123 },
  ],
  sequences: [
    {
      ...realMediaSeed.sequences[0],
      tracks: [
        ...realMediaSeed.sequences[0].tracks,
        track("a1", "audio", "现场声"),
        track("a2", "audio", "音乐"),
      ],
      clips: [
        ...realMediaSeed.sequences[0].clips,
        { ...picture("room-clip", "a1", 0, 2_400_011), assetId: "room" },
        { ...picture("music-clip", "a2", 0, 2_400_011), assetId: "music" },
      ],
    },
  ],
};
const rectOf = (page, selector) =>
  page.locator(selector).first().evaluate((element) => element.getBoundingClientRect().toJSON());
const inside = (inner, outer, slack = 0.5) =>
  inner.top >= outer.top - slack &&
  inner.bottom <= outer.bottom + slack &&
  inner.left >= outer.left - slack &&
  inner.right <= outer.right + slack;
const overlaps = (a, b) =>
  a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
const pageOverflow = (page) =>
  page.evaluate(() => ({
    width: document.documentElement.scrollWidth - innerWidth,
    height: document.documentElement.scrollHeight - innerHeight,
  }));

test("a docked 1280×900 workspace shows five tracks, reachable add-track buttons, the first media card and marked dividers", async (t) => {
  const page = await openPage(t, { seed: denseSeed, viewport: { width: 1280, height: 900 } });
  const viewport = { top: 0, left: 0, right: 1280, bottom: 900 };
  const body = await rectOf(page, "#editor-workspace .et-body");
  const heads = await page
    .locator("#editor-workspace [data-track-head]")
    .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().toJSON()));
  assert.equal(heads.length, 5);
  assert.equal(
    heads.filter((head) => inside(head, body) && inside(head, viewport)).length,
    5,
    `Every track row fits the default timeline: ${JSON.stringify({ body, heads })}`,
  );
  const add = page.getByRole("group", { name: "添加轨道", exact: true }).locator("button");
  assert.deepEqual(await add.allTextContents(), ["新建画面轨", "新建声音轨", "新建文字轨"]);
  for (const button of await add.all()) {
    const box = await button.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return { ...rect.toJSON(), hit: element.contains(hit) };
    });
    assert.ok(inside(box, body) && inside(box, viewport) && box.hit, JSON.stringify(box));
  }
  // More tracks than fit still leave the add buttons in the sticky track corner.
  for (let index = 0; index < 3; index++) {
    await page.locator('[data-et-action="track-audio"]').click();
    await waitSaved(page);
  }
  await page.locator("#editor-workspace .et-body").evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await settle(page);
  const scrolled = await page
    .locator('[data-et-action="track-text"]')
    .evaluate((element) => element.getBoundingClientRect().toJSON());
  assert.ok(inside(scrolled, await rectOf(page, "#editor-workspace .et-body")), JSON.stringify(scrolled));

  const library = await rectOf(page, "#studio .library-panel");
  const card = await rectOf(page, "#studio .library-panel .asset-card");
  assert.ok(inside(card, library), `The first media card shows without scrolling: ${JSON.stringify({ card, library })}`);

  for (const [pane, cursor] of [
    ["library", "col-resize"],
    ["inspector", "col-resize"],
    ["timeline", "row-resize"],
  ]) {
    const divider = page.locator(`[data-resize-pane="${pane}"]`);
    const look = await divider.evaluate((element) => {
      const grip = getComputedStyle(element, "::before");
      return {
        cursor: getComputedStyle(element).cursor,
        grip: grip.backgroundColor,
        width: parseFloat(grip.width),
        height: parseFloat(grip.height),
        title: element.title,
      };
    });
    assert.equal(look.cursor, cursor);
    assert.notEqual(look.grip, "rgba(0, 0, 0, 0)", `${pane} divider shows a grip at rest`);
    assert.ok(look.width >= 3 && look.height >= 3, JSON.stringify(look));
    assert.match(look.title, /双击恢复默认/);
    await divider.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    assert.equal(await divider.evaluate((element) => element.matches(":focus-visible")), true);
    assert.notEqual(
      await divider.evaluate((element) => getComputedStyle(element).outlineStyle),
      "none",
      `${pane} divider shows a keyboard focus ring`,
    );
  }
  assert.deepEqual(await pageOverflow(page), { width: 0, height: 0 });
});

for (const width of [600, 800])
test(`a narrow ${width}×900 panel keeps preview and timeline on the first screen and switches library and inspector`, async (t) => {
  const page = await openPage(t, { seed: denseSeed, viewport: { width, height: 900 } });
  const screen = { top: 0, left: 0, right: width, bottom: 900 };
  const viewer = await rectOf(page, "#editor-workspace .ew-viewer");
  const timeline = await rectOf(page, "#editor-workspace [data-ew-timeline]");
  const status = await rectOf(page, "#studio .statusbar");
  const player = await rectOf(page, "#editor-workspace .ew-player");
  const tools = await rectOf(page, "#editor-workspace .ew-tools");
  assert.ok(inside(viewer, screen) && viewer.height >= 200, JSON.stringify(viewer));
  assert.ok(inside(timeline, screen) && timeline.height >= 220, JSON.stringify(timeline));
  assert.ok(!overlaps(status, timeline), `Status bar covers the timeline: ${JSON.stringify({ status, timeline })}`);
  assert.ok(!overlaps(player, timeline) && !overlaps(player, tools), JSON.stringify({ player, tools }));
  const clipBox = await rectOf(page, '[data-et-clip="camera-main"]');
  assert.ok(clipBox.top >= timeline.top && clipBox.bottom <= screen.bottom, JSON.stringify(clipBox));
  const name = await rectOf(page, "#project-name");
  assert.ok(inside(name, screen) && name.width >= 80, `Project name stays visible: ${JSON.stringify(name)}`);
  assert.equal(await page.locator("#studio .library-panel").isVisible(), false);
  assert.equal(await page.locator("#editor-workspace .ew-properties").isVisible(), false);
  assert.deepEqual(await pageOverflow(page), { width: 0, height: 0 });

  await page.locator('[data-et-clip="camera-main"]').click();
  const inspectorToggle = page.getByRole("button", { name: "属性", exact: true });
  await inspectorToggle.click();
  assert.equal(await inspectorToggle.getAttribute("aria-pressed"), "true");
  const inspector = await rectOf(page, "#editor-workspace .ew-properties");
  assert.ok(inside(inspector, screen) && inspector.height >= 200, JSON.stringify(inspector));
  assert.ok(!overlaps(inspector, await rectOf(page, "#editor-workspace [data-ew-timeline]")));
  const saved = await property(page, "水平位置（%）", 20);
  assert.equal(saved.sequences[0].clips.find((clip) => clip.id === "camera-main").transform.x, 0.2);

  await page.getByRole("button", { name: "素材", exact: true }).first().click();
  assert.equal(await page.locator("#studio .library-panel").isVisible(), true);
  assert.equal(await page.locator("#editor-workspace .ew-properties").isVisible(), false);
  assert.ok(inside(await rectOf(page, "#studio .library-panel .asset-card"), screen));
  // Folder import notes open from a visible toggle, not only a hover tooltip.
  const help = page.locator("#studio .library-panel .folder-help");
  assert.equal(await help.locator("p").first().isVisible(), false);
  await help.locator("summary").click();
  assert.equal(await help.locator("p").first().isVisible(), true);
  assert.ok(inside(await rectOf(page, "#studio .library-panel .folder-help p"), screen));
  await help.locator("summary").click();
  assert.equal(await help.locator("p").first().isVisible(), false);
  await page.locator("#studio .narrow-switch").getByRole("button", { name: "画面", exact: true }).click();
  assert.equal(await page.locator("#editor-workspace .ew-viewer").isVisible(), true);
  assert.equal(await page.locator("#studio .library-panel").isVisible(), false);

  // A rail page opens its controls in the side panel.
  await page.locator('#studio .rail [data-tab="transcript"]').click();
  assert.equal(await page.locator("#studio .library-panel").isVisible(), true);
  assert.equal(await page.locator("#editor-workspace [data-ew-timeline]").isVisible(), true);
  await returnEditor(page);

  for (const [size, height] of [
    [360, 800],
    [900, 900],
    [width, 900],
  ]) {
    await page.setViewportSize({ width: size, height });
    await settle(page);
    assert.deepEqual(await pageOverflow(page), { width: 0, height: 0 }, `${size}px`);
    assert.equal(await page.locator("#studio .narrow-switch").isVisible(), true, `${size}px`);
    const narrowTimeline = await rectOf(page, "#editor-workspace [data-ew-timeline]");
    assert.ok(narrowTimeline.top < height && narrowTimeline.bottom <= height + 0.5, `${size}px`);
    assert.ok(!overlaps(await rectOf(page, "#studio .statusbar"), narrowTimeline), `${size}px`);
    assert.ok(inside(await rectOf(page, "#editor-workspace .ew-viewer"), { top: 0, left: 0, right: size, bottom: height }));
    if (size === 360) {
      const column = await rectOf(page, "#editor-workspace .et-track-heads");
      assert.ok(
        column.width <= narrowTimeline.width * 0.4,
        `Track names take ${column.width}px of a ${narrowTimeline.width}px timeline`,
      );
      // Switches and order stay reachable in the slim track column.
      for (const name of ["锁定画面", "隐藏画面", "静音画面", "上移画面"]) {
        const control = await page.getByRole("button", { name, exact: true }).evaluate((element) => element.getBoundingClientRect().toJSON());
        assert.ok(inside(control, column), `${name}: ${JSON.stringify(control)}`);
      }
    }
  }
  // The full three-column workspace returns once it fits.
  await page.setViewportSize({ width: 1024, height: 900 });
  await settle(page);
  assert.equal(await page.locator("#studio .narrow-switch").isVisible(), false);
  for (const selector of ["#studio .library-panel", "#editor-workspace .ew-viewer", "#editor-workspace .ew-properties"])
    assert.equal(await page.locator(selector).isVisible(), true, selector);
  assert.deepEqual(await pageOverflow(page), { width: 0, height: 0 });
});

test("字幕 page edits real off-frame multitrack footage without the old view, and 语音字幕 shows the same rows", async (t) => {
  const page = await openPage(t, { seed: realMediaSeed });
  await page.evaluate(() => {
    window.__toasts = [];
    new MutationObserver(() => window.__toasts.push(document.querySelector("#toast").textContent)).observe(
      document.querySelector("#toast"),
      { childList: true, characterData: true, subtree: true },
    );
  });
  await page.locator('#studio .rail [data-tab="transcript"]').click();
  const panel = page.locator("#studio .library-panel #caption-panel-host > .editor-captions");
  await panel.waitFor({ state: "visible" });
  const texts = () =>
    panel
      .getByRole("textbox", { name: "字幕文字", exact: true })
      .evaluateAll((inputs) => inputs.map((input) => input.value));
  assert.deepEqual(await texts(), ["实拍里的现有字幕"]);
  assert.match(await page.locator(".statusbar").innerText(), /1 条字幕/);
  await panel.getByLabel("新字幕文字", { exact: true }).fill("播放头新字幕");
  await panel.getByRole("button", { name: "在播放头添加字幕", exact: true }).click();
  await page.waitForFunction(() =>
    window.__mainHost.current().sequences[0].clips.some((clip) => clip.text === "播放头新字幕"),
  );
  await panel.locator("[data-caption-srt-input]").setInputFiles({
    name: "实拍.srt",
    mimeType: "application/x-subrip",
    buffer: Buffer.from("1\n00:00:07,001 --> 00:00:08,002\n导入的实拍字幕\n"),
  });
  await panel.locator(".ec-candidate").filter({ hasText: "导入的实拍字幕" }).waitFor();
  await panel.getByRole("button", { name: "应用预览", exact: true }).click();
  await panel.locator(".ec-status").filter({ hasText: "字幕已保存" }).waitFor();
  const doc = await waitSaved(page),
    clips = doc.sequences[0].clips;
  assert.equal(clips.find((clip) => clip.id === "existing-caption").start, 2_000_001);
  assert.equal(clips.find((clip) => clip.text === "导入的实拍字幕").start, 1_680_240);
  assert.equal(clips.find((clip) => clip.id === "camera-main").start, 1_234_567);
  assert.equal(clips.filter((clip) => clip.kind === "media").length, 2);
  assert.deepEqual(await texts(), ["播放头新字幕", "导入的实拍字幕", "实拍里的现有字幕"]);
  await panel.getByRole("button", { name: "全选字幕", exact: true }).click();
  const downloadPromise = page.waitForEvent("download");
  await panel.getByRole("button", { name: "导出所选 SRT", exact: true }).click();
  const download = await downloadPromise;
  const srt = await readFile(await download.path(), "utf8");
  assert.match(srt, /00:00:08,333 --> 00:00:10,417\n实拍里的现有字幕/);
  assert.match(srt, /00:00:07,001 --> 00:00:08,002\n导入的实拍字幕/);
  assert.match(await page.locator(".statusbar").innerText(), /3 条字幕/);
  await returnEditor(page);
  await clickEditorAction(page, "captions");
  assert.equal(
    await page.locator('#studio .rail [data-tab="transcript"]').getAttribute("aria-pressed"),
    "true",
  );
  assert.deepEqual(await texts(), ["播放头新字幕", "导入的实拍字幕", "实拍里的现有字幕"]);
  assert.equal(await page.locator(".editor-captions").count(), 1, "One shared caption panel");
  const toasts = await page.evaluate(() => window.__toasts.join("\n"));
  assert.doesNotMatch(toasts, /旧视图|失败|无效|不能/);
});

test("口播 page cuts a pause from real off-frame multitrack media on the editor document", async (t) => {
  const audio = await readFile(new URL("./fixtures/static-tone.wav", import.meta.url));
  const voiceId = `asset-${createHash("sha256").update(audio).digest("hex")}`;
  const talk = 10 * T + 1234;
  const spokenSeed = {
    ...realMediaSeed,
    id: "spoken-real-media",
    name: "实拍口播",
    assets: [
      ...realMediaSeed.assets,
      { id: "voice", name: "实拍口播.wav", kind: "audio", duration: talk, resourceId: voiceId },
    ],
    sequences: [
      {
        ...realMediaSeed.sequences[0],
        tracks: [...realMediaSeed.sequences[0].tracks, track("a1", "audio", "口播")],
        clips: [
          ...realMediaSeed.sequences[0].clips,
          {
            ...picture("voice-clip", "a1", 0, talk),
            assetId: "voice",
          },
        ],
      },
    ],
  };
  const page = await openPage(t, {
    seed: spokenSeed,
    fullNativeAccess: true,
    holdNativeStart: true,
    mediaMetadata: {
      [voiceId]: {
        id: voiceId,
        sha256: voiceId.slice(6),
        bytes: audio.length,
        mimeType: "audio/wav",
        name: "实拍口播.wav",
        createdAt: 1,
      },
    },
    mediaResources: { [voiceId]: { mimeType: "audio/wav", bytes: audio } },
    // Finished preparation: real detector silence, no transcript yet.
    records: {
      [`video-studio-prepared-${voiceId}`]: [
        {
          revision: 1,
          updatedAt: 1,
          label: "准备完成",
          data: { assetId: voiceId, silence: { intervals: [{ start: 2, end: 4 }] } },
        },
      ],
    },
  });
  await page.evaluate(() => {
    window.__toasts = [];
    new MutationObserver(() => window.__toasts.push(document.querySelector("#toast").textContent)).observe(
      document.querySelector("#toast"),
      { childList: true, characterData: true, subtree: true },
    );
  });
  // The production controller is ready once the media service has restored its saved tasks.
  await page.waitForFunction(() =>
    // It reads its saved task bindings once the media service reports itself available.
    window.__mainHost.calls.some(
      (call) => call.method === "media.document.get" && call.args.key === "video-studio-production",
    ),
  );
  const before = await saved(page);
  await page.locator('#studio .rail [data-tab="spoken"]').click();
  const panel = page.locator("#studio .library-panel");
  await panel.locator("#spoken-asset").waitFor({ state: "visible" });
  assert.deepEqual(await panel.locator("#spoken-asset option").allTextContents(), ["实拍口播.wav"]);
  await panel.getByRole("button", { name: "读取已有结果", exact: true }).click();
  await panel.locator(".spoken-candidate").first().waitFor();
  await panel.getByRole("button", { name: "勾选长停顿", exact: true }).click();
  assert.match(await panel.locator("#spoken-selection").textContent(), /1 项.*1\.67 秒/);
  await panel.getByRole("button", { name: "应用所选删减", exact: true }).click();
  await page.waitForFunction(
    (revision) => window.__mainHost.current().revision > revision,
    before.revision,
  );
  const after = await waitSaved(page);
  assert.equal(await panel.getByRole("alert").count(), 0);
  const clips = after.sequences[0].clips,
    removed = 2 * T - 80000;
  const voice = clips
    .filter((clip) => clip.trackId === "a1")
    .sort((a, b) => a.start - b.start)
    .map((clip) => [clip.start, clip.start + clip.duration, clip.timeMap.points[0].source]);
  assert.deepEqual(voice, [
    [0, 2 * T + 40000, 0],
    [2 * T + 40000, talk - removed, 4 * T - 40000],
  ]);
  // The whole program loses the pause: the overlay is cut, later picture and text move up.
  assert.equal(clips.find((clip) => clip.id === "camera-main").start, 1_234_567 - removed);
  assert.equal(clips.find((clip) => clip.id === "existing-caption").start, 2_000_001 - removed);
  assert.deepEqual(
    clips
      .filter((clip) => clip.trackId === "v2")
      .sort((a, b) => a.start - b.start)
      .map((clip) => [clip.start, clip.start + clip.duration]),
    [
      [0, 2 * T + 40000],
      [2 * T + 40000, 2_400_011 - removed],
    ],
  );
  const toasts = await page.evaluate(() => window.__toasts.join("\n"));
  assert.match(toasts, /已删去 1\.67 秒/);
  assert.doesNotMatch(toasts, /旧视图|失败|无效/);
  await panel.getByRole("button", { name: "撤销上次编辑", exact: true }).click();
  await page.waitForFunction(
    () =>
      window.__mainHost.current().sequences[0].clips.filter((c) => c.trackId === "a1").length === 1,
  );
});

test("粗剪 加入成片 places real off-frame media at the playhead of a multitrack project in order, one undo each", async (t) => {
  const take = 10 * T + 1234,
    at = 90 * 8008; // A whole 29.97 fps frame, so the playhead is not snapped.
  const roughSeed = {
    ...realMediaSeed,
    id: "rough-cut-real-media",
    name: "实拍粗剪",
    assets: [
      ...realMediaSeed.assets,
      { id: "take", name: "实拍原片.mp4", kind: "video", duration: take, width: 640, height: 360 },
    ],
    production: {
      roughCuts: [
        { id: "keep-tail", assetId: "take", inFrame: 30, outFrame: 300, name: "保留结尾", enabled: true },
      ],
    },
  };
  const page = await openPage(t, { seed: roughSeed });
  await page.evaluate(() => {
    window.__toasts = [];
    new MutationObserver(() => window.__toasts.push(document.querySelector("#toast").textContent)).observe(
      document.querySelector("#toast"),
      { childList: true, characterData: true, subtree: true },
    );
  });
  await page.locator("[data-ew-seek]").fill(String(at));
  const before = await saved(page);
  await page.locator('#studio .rail [data-tab="roughcut"]').click();
  await page.locator("#roughcut-source").selectOption("take");
  const anchor = page.locator('.roughcut-batch [data-roughcut-field="append-anchor"]');
  assert.equal(await anchor.inputValue(), "end", "成片末尾 is the default");
  await anchor.selectOption("playhead");
  await oldAction(page, "roughcut-append").click();
  await page.waitForFunction(
    (revision) => window.__mainHost.current().revision > revision,
    before.revision,
  );
  const placed = await waitSaved(page);
  assert.equal(placed.revision, before.revision + 1, "The whole placement is one edit");
  const sequence = placed.sequences[0];
  const added = sequence.clips.filter((clip) => clip.assetId === "take");
  assert.equal(added.length, 1);
  assert.equal(added[0].start, at, "The cut lands at the composition playhead");
  assert.equal(added[0].duration, take - 30 * 8000);
  assert.deepEqual(added[0].timeMap.points, [
    { time: 0, source: 30 * 8000 },
    { time: take - 30 * 8000, source: take },
  ]);
  assert.ok(
    !["v1", "v2"].includes(added[0].trackId),
    "Occupied picture tracks are never overlapped; a free track is added",
  );
  for (const id of ["camera-main", "camera-overlay", "existing-caption"])
    assert.deepEqual(
      sequence.clips.find((clip) => clip.id === id),
      before.sequences[0].clips.find((clip) => clip.id === id),
    );
  assert.deepEqual(placed.production.roughCuts, before.production.roughCuts);
  assert.equal(added[0].label, "保留结尾", "The placed clip carries the cut's name");
  // 粗剪 stays open for the next cut; 查看成片 shows the new clip selected, playhead after the run.
  const end = at + take - 30 * 8000;
  const notice = page.locator("#studio .roughcut-placed");
  await notice.waitFor({ state: "visible" });
  assert.match(await notice.textContent(), /已按列表顺序加入 1 个视频片段/);
  assert.equal(await page.locator("#roughcut-source").isVisible(), true, "Still on 粗剪");
  assert.equal(
    await page.locator('#studio .rail [data-tab="roughcut"]').getAttribute("aria-pressed"),
    "true",
  );
  await notice.getByRole("button", { name: "查看成片", exact: true }).click();
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  assert.equal(
    await page.locator('#studio .rail [data-tab="media"]').getAttribute("aria-pressed"),
    "true",
  );
  assert.equal(
    await page.locator(`[data-et-clip="${added[0].id}"]`).getAttribute("aria-selected"),
    "true",
  );
  assert.equal(await page.locator("[data-ew-seek]").inputValue(), String(end));

  // A second 加入 continues after the first, even after marker saves in between.
  await page.locator('#studio .rail [data-tab="roughcut"]').click();
  await page.locator("#roughcut-source").selectOption("take");
  assert.equal(await anchor.inputValue(), "playhead", "The last choice is remembered");
  let revision = (await saved(page)).revision;
  await page.locator('[data-roughcut-field="enabled"][data-cut-id="keep-tail"]').uncheck();
  await page.waitForFunction((value) => window.__mainHost.current().revision > value, revision);
  await page.locator("#roughcut-in").fill("00:00:01:00");
  await page.locator("#roughcut-in").press("Tab");
  await page.locator("#roughcut-out").fill("00:00:02:00");
  await page.locator("#roughcut-out").press("Tab");
  await page.locator('[data-roughcut-field="name"]').fill("第二段");
  revision = (await saved(page)).revision;
  await oldAction(page, "roughcut-save").click();
  await page.waitForFunction((value) => window.__mainHost.current().revision > value, revision);
  revision = (await waitSaved(page)).revision;
  await oldAction(page, "roughcut-append").click();
  await page.waitForFunction((value) => window.__mainHost.current().revision > value, revision);
  const afterSecond = await waitSaved(page);
  assert.equal(afterSecond.revision, revision + 1);
  const twice = afterSecond.sequences[0];
  const second = twice.clips.find(
    (clip) => clip.assetId === "take" && clip.id !== added[0].id,
  );
  assert.equal(second.start, end, "The next placement follows the previous one");
  assert.equal(second.duration, 30 * 8000);
  assert.equal(second.label, "第二段");
  for (const a of twice.clips)
    for (const b of twice.clips)
      if (a.id < b.id && a.trackId === b.trackId)
        assert.ok(a.start + a.duration <= b.start || b.start + b.duration <= a.start);
  await returnEditor(page);
  await clickEditorAction(page, "undo");
  const undone = await waitSaved(page);
  assert.deepEqual(undone.sequences, placed.sequences, "One undo removes one placement");
  assert.equal(undone.production.roughCuts.length, 2, "Undo keeps the saved marks");
  // The placement result is the 粗剪 notice above; nothing technical or failed was announced.
  const toasts = await page.evaluate(() => window.__toasts.join("\n"));
  assert.doesNotMatch(toasts, /旧视图|失败|无效|不能/);
});

test("配音 replaces a generated voice on a second audio track of real off-frame footage in place, one undo", async (t) => {
  const voiceLength = 3 * T + 777,
    oldVoice = `asset-${"d".repeat(64)}`,
    newVoice = `asset-${"e".repeat(64)}`,
    speech = { text: "原来的配音文案。", voiceId: "tingting", engine: "macos-say", modelId: "macos-say", rate: 1 };
  const voiceSeed = {
    ...realMediaSeed,
    id: "voiceover-real-media",
    name: "实拍配音",
    assets: [
      ...realMediaSeed.assets,
      { id: "room", name: "现场声.wav", kind: "audio", duration: 10_000_123 },
      { id: "voice", name: "配音.wav", kind: "audio", duration: voiceLength, resourceId: oldVoice, fingerprint: "d".repeat(64), metadata: { speech } },
    ],
    sequences: [
      {
        ...realMediaSeed.sequences[0],
        tracks: [
          ...realMediaSeed.sequences[0].tracks,
          track("a1", "audio", "现场声"),
          track("a2", "audio", "配音"),
        ],
        clips: [
          ...realMediaSeed.sequences[0].clips,
          { ...picture("room-clip", "a1", 0, 10_000_123), assetId: "room" },
          {
            ...picture("voice-clip", "a2", 1_234_567, voiceLength),
            assetId: "voice",
            audio: { volume: 0.6, pan: -0.2, fadeIn: 8000, fadeOut: 16000, pitchSemitones: 0, preservePitch: true },
          },
        ],
      },
    ],
  };
  const page = await openPage(t, {
    seed: voiceSeed,
    voiceover: {
      assets: {
        [oldVoice]: { id: oldVoice, sha256: "d".repeat(64), bytes: 44, mimeType: "audio/wav", name: "配音.wav", createdAt: 1 },
      },
    },
  });
  await page.evaluate(() => {
    window.__toasts = [];
    new MutationObserver(() => window.__toasts.push(document.querySelector("#toast").textContent)).observe(
      document.querySelector("#toast"),
      { childList: true, characterData: true, subtree: true },
    );
  });
  const before = await saved(page);
  await page.locator('[data-et-clip="voice-clip"]').click();
  const edit = page
    .locator("#editor-workspace")
    .getByRole("button", { name: "修改文案 / 重新配音", exact: true });
  await edit.click();
  assert.equal(await page.locator("#voiceover-text").inputValue(), speech.text);
  await page.waitForFunction(() => document.querySelector("#voiceover-voice")?.value === "tingting");
  await page.locator("#voiceover-text").fill("修改后的配音文案。");
  await page.getByRole("button", { name: "重新生成并替换配音", exact: true }).click();
  await page.waitForFunction(() => window.__voiceHost?.requests.length === 1);
  assert.equal(await page.evaluate(() => window.__voiceHost.requests[0].text), "修改后的配音文案。");
  const binding = await page.evaluate(
    () =>
      Object.values(window.__mainHost.records()["video-studio-production"][0].data.bindings).find(
        (item) => item.purpose === "tts",
      ),
  );
  assert.deepEqual(binding.replaceTarget, {
    sequenceId: "main",
    clipId: "voice-clip",
    trackId: "a2",
    assetId: "voice",
    start: 1_234_567,
    duration: voiceLength,
    timeMap: {
      points: [
        { time: 0, source: 0 },
        { time: voiceLength, source: voiceLength },
      ],
    },
  });
  assert.deepEqual((await saved(page)).sequences, before.sequences, "Nothing changes until the voice is ready");
  await page.evaluate(
    ({ newVoice, seconds }) => {
      const job = window.__voiceHost.jobs["job-voice-replace"];
      Object.assign(job, {
        status: "succeeded",
        updatedAt: Date.now(),
        result: {
          asset: { id: newVoice, sha256: newVoice.slice(6), name: "新配音.wav", mimeType: "audio/wav", bytes: 384044, createdAt: 2 },
          inspection: { kind: "audio", durationSeconds: seconds, audio: { sampleRate: 48000, channels: 1 } },
          speech: { text: "修改后的配音文案。", voiceId: "tingting", engine: "macos-say", modelId: "macos-say", rate: 1 },
        },
      });
      for (const listener of window.__mainHost.events["media.job.changed"] ?? []) listener(structuredClone(job));
    },
    { newVoice, seconds: voiceLength / T },
  );
  await page.waitForFunction(
    () =>
      window.__mainHost.current().sequences[0].clips.find((clip) => clip.id === "voice-clip").assetId !==
      "voice",
    undefined,
    { timeout: 15000 },
  );
  const replaced = await waitSaved(page);
  assert.equal(replaced.revision, before.revision + 1, "The replacement is one edit");
  const replacedClip = replaced.sequences[0].clips.find((clip) => clip.id === "voice-clip");
  const asset = replaced.assets.find((item) => item.id === replacedClip.assetId);
  assert.equal(asset.resourceId, newVoice);
  assert.equal(asset.duration, voiceLength);
  assert.deepEqual(
    { ...replacedClip, assetId: "voice" },
    before.sequences[0].clips.find((clip) => clip.id === "voice-clip"),
    "Same clip identity, exact ticks, volume, pan and fades",
  );
  for (const clip of before.sequences[0].clips.filter((clip) => clip.id !== "voice-clip"))
    assert.deepEqual(replaced.sequences[0].clips.find((item) => item.id === clip.id), clip);
  assert.ok(replaced.assets.some((item) => item.id === "voice"), "The old voice stays in the library");
  const toasts = await page.evaluate(() => window.__toasts.join("\n"));
  assert.match(toasts, /已替换配音/);
  assert.doesNotMatch(toasts, /移动、裁剪或删除|未自动替换|未替换|失败|无效/);
  await returnEditor(page);
  await clickEditorAction(page, "undo");
  await page.waitForFunction(
    () =>
      window.__mainHost.current().sequences[0].clips.find((clip) => clip.id === "voice-clip").assetId ===
      "voice",
  );
  const undone = await waitSaved(page);
  assert.deepEqual(undone.sequences, before.sequences, "One undo restores the original voice");
});

test("an asset change on the 字幕 page never rewrites the panel in place and keeps unsaved text", async (t) => {
  const page = await openPage(t);
  await page.locator('#studio .rail [data-tab="transcript"]').click();
  const draft = page.getByLabel("新字幕文字", { exact: true });
  await draft.fill("还没添加的字幕");
  await draft.focus();
  // Rewriting .library-panel in place empties #caption-panel-host until something re-renders;
  // background imports and job results defer that re-render while their save is pending.
  await page.evaluate(() => {
    window.__rewrites = 0;
    new MutationObserver((records) => (window.__rewrites += records.length)).observe(
      document.querySelector("#studio .library-panel"),
      { childList: true },
    );
  });
  await page.evaluate(async () => {
    const tools = window.__mainHost.tools,
      current = tools.read_video_project({ editor: { view: "project" } });
    await tools.apply_video_edit({
      editor: {
        identity: current.identity,
        label: "改素材名",
        steps: [
          {
            kind: "operations",
            operations: [{ type: "asset.update", assetId: "demo", patch: { name: "改名的画面" } }],
          },
        ],
      },
    });
  });
  const doc = await waitSaved(page);
  assert.equal(doc.assets[0].name, "改名的画面");
  assert.equal(await page.evaluate(() => window.__rewrites), 0);
  assert.equal(
    await page.locator("#studio .library-panel #caption-panel-host > .editor-captions").count(),
    1,
  );
  assert.equal(await draft.inputValue(), "还没添加的字幕");
  assert.equal(await draft.evaluate((node) => node === document.activeElement), true);
});

test("main mounts sequence management into the shared project, copy and rename survive reload", async (t) => {
  const page = await openPage(t);
  await clickEditorAction(page, "sequences");
  const section = page.getByRole("region", { name: "序列与复合片段" });
  await section.getByRole("textbox", { name: "副本名称", exact: true }).fill("短视频副本");
  await section.getByRole("button", { name: "复制完整序列", exact: true }).click();
  await page.waitForFunction(() => window.__mainHost.current().sequences?.length === 2);
  await waitSaved(page);
  assert.equal(await page.locator("[data-ew-sequence] option:checked").textContent(), "短视频副本");
  await section.getByRole("textbox", { name: "序列名称", exact: true }).fill("独立短版");
  await section.getByRole("button", { name: "重命名序列", exact: true }).click();
  await page.waitForFunction(() =>
    window.__mainHost.current().sequences?.some((seq) => seq.name === "独立短版"),
  );
  await waitSaved(page);
  await page.reload();
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  const result = await saved(page);
  assert.equal(result.sequences.length, 2);
  assert.equal(result.sequences.find((seq) => seq.id === result.activeSequenceId).name, "独立短版");
  assert.notDeepEqual(
    result.sequences[0].clips.map((clip) => clip.id),
    result.sequences[1].clips.map((clip) => clip.id),
  );
});

test("main mounts the open-format sync dialog with its bundled styles and never replaces on open", async (t) => {
  const page = await openPage(t, { nativeTasks: true }),
    before = await saved(page);
  await clickEditorAction(page, "sync-project");
  const dialog = page.getByRole("dialog", { name: "工程同步", exact: true });
  await dialog.waitFor({ state: "visible" });
  assert.match(await dialog.innerText(), /\.mimiproject/);
  const style = await dialog.evaluate((element) => ({
    width: element.getBoundingClientRect().width,
    maxWidth: getComputedStyle(element).maxWidth,
    classes: element.className,
  }));
  assert.equal(style.classes, "editor-sync-dialog");
  assert.notEqual(style.maxWidth, "none");
  assert.ok(style.width > 500 && style.width < 1280);
  assert.deepEqual(await saved(page), before);
  assert.equal(
    (
      await page.evaluate(() =>
        window.__mainHost.calls.filter((call) => call.method === "tasks.start"),
      )
    ).length,
    0,
  );
  assert.ok(await page.locator('link[href="./main.css"]').count());
});

test("main exposes sync through its existing AI tool and reports missing transport without editing", async (t) => {
  const page = await openPage(t, { nativeTasks: true }),
    before = await saved(page);
  const result = await page.evaluate(async () => {
    const tools = window.__mainHost.tools,
      identity = tools.read_video_project({ editor: { view: "project" } }).identity;
    const state = await tools.apply_video_edit({
      editor: { identity, sync: { action: "status" } },
    });
    const accepted = await tools.apply_video_edit({
      editor: {
        identity,
        sync: { action: "connect", requestId: "486e638f-78ab-47da-bc34-b4874970a936" },
      },
    });
    return { state, accepted };
  });
  assert.equal(result.state.sync.connected, false);
  assert.equal(result.accepted.sync.accepted, true);
  assert.ok(result.accepted.sync.operationId);
  await page.waitForFunction(async () => {
    const tools = window.__mainHost.tools,
      identity = tools.read_video_project({ editor: { view: "project" } }).identity;
    const state = await tools.apply_video_edit({
      editor: { identity, sync: { action: "status" } },
    });
    return state.sync.operation?.status === "failed";
  });
  assert.deepEqual(await saved(page), before);
});

test("main lazily opens multicam monitoring, keeps it beside AI 制作 and releases it when closed", async (t) => {
  const page = await openPage(t),
    before = await saved(page);
  assert.equal(await page.getByRole("region", { name: "多机位剪辑", exact: true }).count(), 0);
  await clickEditorAction(page, "multicam");
  const section = page.getByRole("region", { name: "多机位剪辑", exact: true });
  await section.waitFor({ state: "visible" });
  assert.match(await section.innerText(), /创建机位组/);
  await page.screenshot({ path: "/tmp/video-studio-multicam-main.png", fullPage: true });
  // The one inspector stays in AI 制作, so the open multicam section does too.
  await production(page);
  assert.equal(await section.isVisible(), true);
  await returnEditor(page);
  assert.equal(await section.isVisible(), true);
  await clickEditorAction(page, "multicam");
  assert.equal(await section.isVisible(), false);
  assert.deepEqual(await saved(page), before);
});

test("AI 制作 rule drafts and imported plans review and apply on real off-frame multitrack footage", async (t) => {
  const planSeed = { ...realMediaSeed, id: "plan-real-media", name: "实拍方案" };
  const page = await openPage(t, { seed: planSeed });
  const watchToasts = () =>
    page.evaluate(() => {
      window.__toasts = [];
      new MutationObserver(() =>
        window.__toasts.push(document.querySelector("#toast").textContent),
      ).observe(document.querySelector("#toast"), {
        childList: true,
        characterData: true,
        subtree: true,
      });
    });
  await watchToasts();
  const before = await saved(page);
  await production(page);
  const card = page.locator("#proposal-panel .proposal-card");
  const quick = page.getByRole("button", { name: "创建规则草案", exact: true });
  assert.equal(await quick.isDisabled(), false, "Real footage on the main track can be drafted");
  await quick.click();
  await card.waitFor({ state: "visible" });
  assert.match(await card.innerText(), /15 秒精简版/);
  assert.match(await card.innerText(), /46\.81s/, "The review shows the current sequence end");
  assert.match(await card.innerText(), /15\.0\ds/, "…and the frame-snapped end after applying");
  assert.match(await card.innerText(), /保留「camera-main」/);
  assert.equal(
    await card.locator(".proposal-tracks").count(),
    0,
    "No track changes its clip count, so none is listed",
  );
  assert.deepEqual(await saved(page), before, "Reviewing does not edit the project");
  await page.getByRole("button", { name: "应用方案", exact: true }).click();
  await page.waitForFunction(
    (revision) => window.__mainHost.current().revision > revision,
    before.revision,
  );
  const trimmed = await waitSaved(page);
  assert.equal(trimmed.revision, before.revision + 1, "The whole draft is one edit");
  const clips = (doc) => Object.fromEntries(doc.sequences[0].clips.map((clip) => [clip.id, clip]));
  assert.equal(clips(trimmed)["camera-main"].start, 1_234_567);
  assert.equal(clips(trimmed)["camera-main"].duration, 3_603_600 - 1_234_567);
  for (const id of ["camera-overlay", "existing-caption"])
    assert.deepEqual(clips(trimmed)[id], clips(before)[id]);
  assert.equal(await card.count(), 0, "The applied draft leaves the review");
  await returnEditor(page);
  await clickEditorAction(page, "undo");
  assert.deepEqual((await waitSaved(page)).sequences, before.sequences, "One undo restores");
  await clickEditorAction(page, "redo");
  await waitSaved(page);
  await page.reload();
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  assert.deepEqual((await saved(page)).sequences, trimmed.sequences, "The draft survives reload");
  await watchToasts();

  // An imported plan in the editor format goes through the same review and single undo.
  const beforeImport = await saved(page);
  await production(page);
  await oldAction(page, "paste-plan").click();
  await page.locator("#plan-json").fill(
    JSON.stringify({
      title: "去掉画中画",
      explanation: "只保留主画面",
      editor: { steps: [{ kind: "remove", sequenceId: "main", clipIds: ["camera-overlay"] }] },
    }),
  );
  await oldAction(page, "load-plan").click();
  await card.waitFor({ state: "visible" });
  assert.match(await card.innerText(), /去掉画中画/);
  assert.match(await card.innerText(), /删除「camera-overlay」/);
  assert.match(await card.innerText(), /画中画\s*1\s*→\s*0/);
  assert.doesNotMatch(await card.locator(".proposal-tracks").innerText(), /画面\s*1/);
  await page.getByRole("button", { name: "应用方案", exact: true }).click();
  await page.waitForFunction(
    (revision) => window.__mainHost.current().revision > revision,
    beforeImport.revision,
  );
  const imported = await waitSaved(page);
  assert.equal(imported.revision, beforeImport.revision + 1);
  assert.equal(clips(imported)["camera-overlay"], undefined);
  assert.deepEqual(clips(imported)["camera-main"], clips(beforeImport)["camera-main"]);
  await returnEditor(page);
  await clickEditorAction(page, "undo");
  assert.deepEqual((await waitSaved(page)).sequences, beforeImport.sequences);

  // A plan made before another edit is marked stale and cannot be applied.
  await production(page);
  await oldAction(page, "paste-plan").click();
  await page.locator("#plan-json").fill(
    JSON.stringify({
      title: "过期方案",
      editor: { steps: [{ kind: "remove", sequenceId: "main", clipIds: ["camera-overlay"] }] },
    }),
  );
  await oldAction(page, "load-plan").click();
  await card.waitFor({ state: "visible" });
  await page.evaluate(async () => {
    const tools = window.__mainHost.tools;
    const current = tools.read_video_project({ editor: { view: "project" } });
    await tools.apply_video_edit({
      editor: {
        identity: current.identity,
        label: "改名",
        steps: [{ kind: "operations", operations: [{ type: "project.rename", name: "改过的名字" }] }],
      },
    });
  });
  await card.locator(".conflict").waitFor({ state: "visible" });
  const apply = page.getByRole("button", { name: "应用方案", exact: true });
  assert.equal(await apply.isDisabled(), true);
  const staleBefore = await waitSaved(page);
  await apply.evaluate((button) => {
    button.disabled = false;
    button.click();
  });
  await page.waitForFunction(() => window.__toasts.some((text) => /过期/.test(text)));
  assert.deepEqual(await saved(page), staleBefore, "A stale plan never applies");
  const toasts = await page.evaluate(() => window.__toasts.join("\n"));
  assert.doesNotMatch(toasts, /旧视图/);
});

test("AI 制作 keeps the editor's one inspector instead of the old page's clip controls", async (t) => {
  const page = await openPage(t, { seed: { ...realMediaSeed, id: "one-inspector" } });
  const before = await saved(page);
  await page.locator('[data-et-clip="camera-main"]').click();
  await production(page);
  assert.equal(await page.locator("#editor-workspace .ew-properties").isVisible(), true);
  assert.equal(await page.locator("#studio .inspector").isVisible(), false);
  assert.equal(await page.locator("#trim-out").isVisible(), false);
  assert.equal(await page.getByRole("button", { name: "应用裁剪", exact: true }).isVisible(), false);
  assert.equal(
    await page.locator('[data-et-clip="camera-main"]').getAttribute("aria-selected"),
    "true",
    "Switching to AI 制作 keeps the editor selection",
  );
  await returnEditor(page);
  assert.equal(await page.locator("#editor-workspace .ew-properties").isVisible(), true);
  assert.deepEqual(await saved(page), before);
});

test("real off-frame multitrack footage shows plain wording, its real frame rate and one AI request", async (t) => {
  const page = await openPage(t, { seed: { ...realMediaSeed, id: "plain-copy-real-media" } });
  const internal = /旧视图|新版时间线|浏览器演示|旧流程|Host\b/;
  for (const tab of ["media", "roughcut", "recording", "spoken", "transcript", "voiceover", "ai", "jobs"]) {
    await production(page, tab);
    await settle(page);
    const text = await page.locator("body").innerText();
    assert.doesNotMatch(text, internal, `The ${tab} page`);
    // Eyebrows, badges and media types read in Chinese; format names (MP4, SRT) may stay.
    assert.doesNotMatch(
      text,
      /\b(?:SOURCE|PREVIEW|A LITTLE HELP|RECORD|VOICEOVER|PRODUCTION|VIDEO|AUDIO|IMAGE|READY TO SHARE|CREATE A SCENE)\b/,
      `The ${tab} page`,
    );
  }
  // Connected without persistent media storage: one request button, and the rule draft stays.
  await production(page, "ai");
  assert.equal(await page.locator('#studio [data-action="ask-ai"]').count(), 1);
  assert.equal(
    await page.getByRole("button", { name: "创建规则草案", exact: true }).isVisible(),
    true,
  );
  // The header reads the active sequence's frame rate, not the old fixed 30 fps.
  await returnEditor(page);
  await page.locator('[data-asset="camera"] .asset-thumbnail').click();
  const heading = page.locator('#studio .viewer-panel[aria-label="原素材预览"] .panel-heading');
  await heading.waitFor({ state: "visible" });
  assert.match(await heading.innerText(), /29\.97 fps/);
  assert.doesNotMatch(await heading.innerText(), /\b30 fps/);
});


/** A saved automatic run that is waiting on its agent: the request token the agent was given. */
const automaticRun = (projectId, mode) => ({
  "video-studio-production": [
    {
      revision: 1,
      updatedAt: 1,
      label: "制作任务进度",
      data: {
        schemaVersion: 1,
        bindings: {},
        auto: {
          projectId,
          runId: `run-${mode}`,
          prompt: "把这段实拍做成成片",
          mode,
          phase: "agent",
          attempts: 1,
          startedAt: 1,
          requestToken: `request-${mode}`,
          taskId: `auto-task-${mode}`,
          message: "正在制作",
        },
      },
    },
  ],
});
const renameStep = (name) => [
  { kind: "operations", operations: [{ type: "project.rename", name }] },
];
async function editorEdit(page, editor) {
  return page.evaluate(async (editor) => {
    const tools = window.__mainHost.tools;
    const identity = tools.read_video_project({ editor: { view: "project" } }).identity;
    try {
      return { result: await tools.apply_video_edit({ editor: { identity, ...editor } }) };
    } catch (error) {
      return { error: error.message };
    }
  }, editor);
}

test("automatic production edits real multitrack footage through the editor with its request grant", async (t) => {
  const autoSeed = { ...realMediaSeed, id: "auto-real-media", name: "自动实拍" };
  const page = await openPage(t, { seed: autoSeed, automatic: true });
  await production(page);
  await page.locator("#ai-prompt").fill("把这段实拍做成一分钟成片");
  await page.getByRole("button", { name: "开始全流程制作", exact: true }).click();
  await page.waitForFunction(() => window.__mainHost.tools.read_video_project().requestToken);
  const start = await page.evaluate(() => window.__autoHost.starts[0]);
  assert.equal(start.skill, "video-studio:video-workflow");
  assert.ok(start.skills.includes("video-studio:editor-v2"), JSON.stringify(start.skills));
  assert.match(start.prompt, /editor\.grant/);
  assert.match(start.prompt, /render_video_project/);

  const read = await page.evaluate(() => {
    const tools = window.__mainHost.tools;
    return {
      legacy: tools.read_video_project(),
      editor: tools.read_video_project({ editor: { view: "project" } }).identity,
    };
  });
  assert.equal(read.legacy.legacyView.sequenceId, "main");
  assert.equal(read.legacy.legacyView.timelineComplete, false);
  assert.equal(read.legacy.legacyView.renderSafe, false);
  assert.ok(read.legacy.legacyView.restrictionCount >= 3);
  assert.ok(
    read.legacy.legacyView.restrictions.some(
      (item) => item.clipId === "camera-overlay" && item.excluded,
    ),
  );
  assert.deepEqual(read.legacy.editorIdentity, read.editor);
  const token = read.legacy.requestToken,
    grant = { projectId: autoSeed.id, requestToken: token };

  const before = await saved(page);
  const locked = await editorEdit(page, { label: "无授权", steps: renameStep("不应保存") });
  assert.match(locked.error, /自动制作正在处理/);
  for (const stale of [
    { ...grant, requestToken: "an-old-request" },
    { ...grant, projectId: "another-project" },
  ]) {
    const rejected = await editorEdit(page, {
      label: "过期授权",
      steps: renameStep("不应保存"),
      grant: stale,
    });
    assert.match(rejected.error, /不属于当前自动制作请求/);
  }
  assert.deepEqual(await saved(page), before, "Rejected edits never save");

  const granted = await editorEdit(page, {
    label: "自动去掉画中画",
    steps: [{ kind: "remove", sequenceId: "main", clipIds: ["camera-overlay"] }],
    grant,
  });
  assert.equal(granted.error, undefined);
  assert.equal(granted.result.applied, true);
  const edited = await waitSaved(page);
  assert.equal(edited.revision, before.revision + 1);
  const ids = (doc) => doc.sequences[0].clips.map((clip) => clip.id);
  assert.deepEqual(ids(edited), ["camera-main", "existing-caption"]);

  // The general editor stays locked for manual work during the run.
  await returnEditor(page);
  await page.locator('[data-add-asset="camera"]').click();
  await page.waitForFunction(() =>
    /自动制作正在处理/.test(document.querySelector("#toast")?.textContent ?? ""),
  );
  assert.deepEqual(await saved(page), edited);

  // Old-format automatic edits on real footage go through the translator, not the old view.
  const legacy = await page.evaluate(async () => {
    const tools = window.__mainHost.tools;
    const current = tools.read_video_project();
    try {
      return {
        result: await tools.apply_video_edit({
          projectId: current.project.id,
          requestToken: current.requestToken,
          baseRevision: current.project.revision,
          title: "删掉主画面",
          operations: [{ type: "remove", clipId: "camera-main" }],
        }),
      };
    } catch (error) {
      return { error: error.message };
    }
  });
  assert.equal(legacy.error, undefined);
  assert.equal(legacy.result.applied, true);
  const removed = await waitSaved(page);
  assert.deepEqual(ids(removed), ["existing-caption"]);
  assert.equal(removed.revision, edited.revision + 1);

  // The clipboard carries the same grant: copy, then paste as one saved edit.
  const copied = await editorEdit(page, {
    clipboard: { action: "copy", sequenceId: "main", clipIds: ["existing-caption"] },
    grant,
  });
  assert.equal(copied.error, undefined);
  const pasted = await editorEdit(page, {
    clipboard: {
      action: "paste",
      sequenceId: "main",
      clipboardId: copied.result.clipboard.clipboardId,
      at: 3 * T,
    },
    grant,
  });
  assert.equal(pasted.error, undefined);
  assert.equal(pasted.result.addedClipCount, 1);
  const withPaste = await waitSaved(page);
  assert.equal(withPaste.revision, removed.revision + 1);
  assert.equal(withPaste.sequences[0].clips.length, 2);
  assert.equal(
    withPaste.sequences[0].clips.find((clip) => clip.id === pasted.result.addedClipIds[0].clipId)
      .start,
    3 * T,
  );

  // The host cancels the agent task: the run ends and its grant stops working.
  await page.evaluate(() =>
    window.__mainHost.events["agent.task.changed"].forEach((handler) =>
      handler({ id: "auto-task-1", status: "cancelled" }),
    ),
  );
  await page.waitForFunction(() => !window.__mainHost.tools.read_video_project().requestToken);
  const afterCancel = await editorEdit(page, {
    label: "取消后",
    steps: renameStep("不应保存"),
    grant,
  });
  assert.match(afterCancel.error, /不属于当前自动制作请求/);
  assert.deepEqual(await saved(page), withPaste);
});

test("automatic initialization never opens editor edits, even with its own grant", async (t) => {
  const autoSeed = { ...realMediaSeed, id: "auto-init-media", name: "初始化实拍" };
  const page = await openPage(t, {
    seed: autoSeed,
    automatic: true,
    records: automaticRun(autoSeed.id, "initialize"),
  });
  await page.waitForFunction(
    () => window.__mainHost.tools.read_video_project().requestToken === "request-initialize",
  );
  const before = await saved(page);
  const rejected = await editorEdit(page, {
    label: "初始化改名",
    steps: renameStep("不应保存"),
    grant: { projectId: autoSeed.id, requestToken: "request-initialize" },
  });
  assert.match(rejected.error, /初始化/);
  assert.deepEqual(await saved(page), before);
});

const narrationScript = "先看拍到的实拍画面。\n再说清楚想表达的事。\n最后留下完整的结尾。";
const reviewSheet = {
  stage: "review",
  brief: "用实拍画面先做草稿，确认后由本人配音。",
  outline: "先看画面，再讲想法，保留完整结尾。",
  sources: [],
  nextSteps: ["用户确认草稿后录音，再按真实转写完成字幕与画面"],
  blockers: [],
};
async function legacyEdit(page, operations, title = "自动制作修改") {
  return page.evaluate(
    async ({ operations, title }) => {
      const tools = window.__mainHost.tools;
      const current = tools.read_video_project();
      try {
        return {
          result: await tools.apply_video_edit({
            projectId: current.project.id,
            requestToken: current.requestToken,
            baseRevision: current.project.revision,
            title,
            operations,
          }),
        };
      } catch (error) {
        return { error: error.message };
      }
    },
    { operations, title },
  );
}
async function watchToasts(page) {
  await page.evaluate(() => {
    window.__toasts = [];
    new MutationObserver(() =>
      window.__toasts.push(document.querySelector("#toast").textContent),
    ).observe(document.querySelector("#toast"), {
      childList: true,
      characterData: true,
      subtree: true,
    });
  });
}
const draftIds = (doc) => doc.production.narration.draftCaptionIds;

test("an automatic draft on real footage saves the script, temporary captions and review on the editor document", async (t) => {
  const autoSeed = {
    ...realMediaSeed,
    id: "auto-draft-media",
    name: "草稿实拍",
    production: { narration: { phase: "draft", captionBasis: "draft", draftCaptionIds: [] } },
  };
  const page = await openPage(t, {
    seed: autoSeed,
    automatic: true,
    records: automaticRun(autoSeed.id, "draft"),
  });
  await page.waitForFunction(
    () => window.__mainHost.tools.read_video_project().requestToken === "request-draft",
  );
  const before = await saved(page);
  const scripted = await page.evaluate(async (text) => {
    const tools = window.__mainHost.tools;
    const current = tools.read_video_project();
    try {
      return {
        result: await tools.set_video_script({
          projectId: current.project.id,
          requestToken: current.requestToken,
          baseRevision: current.project.revision,
          text,
          finish: false,
        }),
      };
    } catch (error) {
      return { error: error.message };
    }
  }, narrationScript);
  assert.equal(scripted.error, undefined);
  const drafted = await waitSaved(page);
  assert.equal(drafted.revision, before.revision + 1, "Script and drafts are one save");
  assert.equal(drafted.production.script, narrationScript);
  assert.equal(drafted.production.narration.phase, "draft");
  const clips = (doc) => doc.sequences[0].clips;
  const drafts = clips(drafted).filter((clip) => draftIds(drafted).includes(clip.id));
  assert.deepEqual(
    drafts.map((clip) => clip.text),
    narrationScript.split("\n"),
  );
  assert.ok(drafts.every((clip) => clip.id.startsWith("draft-narration-")));
  const end = Math.max(...clips(before).map((clip) => clip.start + clip.duration));
  assert.equal(Math.max(...drafts.map((clip) => clip.start + clip.duration)), end);
  assert.deepEqual(
    clips(drafted).filter((clip) => clip.kind !== "text" || clip.role !== "subtitle"),
    clips(before).filter((clip) => clip.kind !== "text" || clip.role !== "subtitle"),
    "The picture and titles stay exact",
  );

  // An old-format temporary caption with a new ID, and a granted editor subtitle, both join
  // the drafts; old-format picture edits on real footage apply on the editor document.
  const legacy = await legacyEdit(page, [
    {
      type: "caption",
      caption: { id: "draft-narration-9", startFrame: 30, endFrame: 60, text: "补一句临时字幕" },
    },
    { type: "remove", clipId: "camera-main" },
  ]);
  assert.equal(legacy.error, undefined);
  const grant = { projectId: autoSeed.id, requestToken: "request-draft" };
  const granted = await editorEdit(page, {
    label: "草稿说明字幕",
    steps: [
      { kind: "captions", sequenceId: "main", action: { kind: "add", text: "编辑器加的字幕", start: 3 * T, end: 4 * T } },
    ],
    grant,
  });
  assert.equal(granted.error, undefined);
  const extended = await waitSaved(page);
  const added = granted.result.addedClipIds[0].clipId;
  assert.ok(draftIds(extended).includes("draft-narration-9"), JSON.stringify(draftIds(extended)));
  assert.ok(draftIds(extended).includes(added));
  assert.equal(clips(extended).find((clip) => clip.id === "draft-narration-9").start, 30 * 8000);
  assert.equal(clips(extended).some((clip) => clip.id === "camera-main"), false);

  // A storage failure is reported as itself, not as an old-view limitation.
  await page.evaluate(() => window.__mainHost.fail(true));
  const failed = await legacyEdit(page, [{ type: "settings", name: "草稿新名字" }], "草稿改名");
  assert.match(failed.error, /模拟磁盘保存失败/);
  assert.doesNotMatch(failed.error, /editor 分支|旧格式|旧视图/);
  await page.evaluate(() => window.__mainHost.fail(false));

  const completed = await legacyEdit(page, [{ type: "workflow", workflow: reviewSheet }], "提交草稿审阅");
  assert.equal(completed.error, undefined);
  const review = await waitSaved(page);
  assert.equal(review.production.narration.phase, "review");
  assert.equal(review.production.narration.captionBasis, "draft");
  assert.equal(review.production.workflow.stage, "review");
  await page.waitForFunction(() => !window.__mainHost.tools.read_video_project().requestToken);
  assert.equal(
    await page.evaluate(
      () => window.__mainHost.records()["video-studio-production"][0].data.auto.phase,
    ),
    "done",
  );

  // The temporary captions are visible on the 字幕 page, marked as such.
  await page.locator('#studio .rail [data-tab="transcript"]').click();
  const panel = page.locator("#studio .library-panel #caption-panel-host > .editor-captions");
  await panel.waitFor({ state: "visible" });
  for (const id of draftIds(review))
    assert.equal(
      await panel.locator(`[data-caption-id="${id}"] .ec-badge`).textContent(),
      "临时字幕",
      id,
    );
  assert.equal(
    await panel.locator('[data-caption-id="existing-caption"] .ec-badge').count(),
    0,
  );
});

/** The editor narration planners, so a seed is confirmed exactly as the panel would. */
async function editorNarrationModule() {
  const out = await esbuild({
    stdin: {
      contents: [
        'export * from "./apps/video-studio/src/editor/narration-edits.ts";',
        'export { applyEditorOperations } from "./apps/video-studio/src/editor/operations.ts";',
        'export { validateEditorDocument } from "./apps/video-studio/src/editor/validation.ts";',
      ].join("\n"),
      resolveDir: resolve("."),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    logLevel: "silent",
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`
  );
}
const takeId = `asset-${"f".repeat(64)}`;
const takeLength = 6 * T + 777;
const takeAsset = { id: "take", name: "本人录音.wav", kind: "audio", duration: takeLength, resourceId: takeId };
const retakeAsset = { id: "retake", name: "重录口播.wav", kind: "audio", duration: 5 * T + 123 };
function narrationSeed(id, extraClips = []) {
  return {
    ...realMediaSeed,
    id,
    name: "实拍本人口播",
    assets: [...realMediaSeed.assets, takeAsset, retakeAsset],
    sequences: [
      {
        ...realMediaSeed.sequences[0],
        tracks: [...realMediaSeed.sequences[0].tracks, track("a1", "audio", "口播")],
        clips: [...realMediaSeed.sequences[0].clips, ...extraClips],
      },
    ],
    production: {
      script: "旧的草稿文案。",
      narration: { phase: "review", captionBasis: "draft", draftCaptionIds: [] },
    },
  };
}
const takeClip = (id, start) => ({ ...picture(id, "a1", start, takeLength), assetId: "take" });

/** The old-view approval digest, so a seed carries an approval as older versions saved it. */
async function narrationModule() {
  const out = await esbuild({
    entryPoints: [resolve("apps/video-studio/src/narration.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    logLevel: "silent",
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`
  );
}

test("a recorded narration run accepts only granted edits that keep the recording valid", async (t) => {
  const { narrationFingerprint } = await narrationModule();
  const script = "按确认稿录好的口播。";
  const draft = {
    ...seed,
    id: "auto-narration",
    name: "本人口播",
    script,
    assets: [
      ...seed.assets,
      { id: "own-take", name: "本人录音.wav", kind: "audio", durationFrames: 300 },
    ],
    audioClips: [
      { id: "own-take-clip", assetId: "own-take", inFrame: 0, outFrame: 300, startFrame: 0, volume: 1 },
    ],
    narration: { phase: "review", captionBasis: "draft", draftCaptionIds: ["caption"] },
  };
  // Confirmed and recorded as older versions saved it: a digest of the 30 fps view.
  const narrated = {
    ...draft,
    revision: draft.revision + 2,
    narration: {
      phase: "recorded",
      captionBasis: "draft",
      draftCaptionIds: ["caption"],
      approvedScript: script,
      approvedFingerprint: await narrationFingerprint(draft),
      recordingAssetId: "own-take",
    },
  };
  const page = await openPage(t, {
    seed: narrated,
    automatic: true,
    records: automaticRun(narrated.id, "narration"),
  });
  await page.waitForFunction(
    () => window.__mainHost.tools.read_video_project().requestToken === "request-narration",
  );
  const before = await saved(page);
  assert.equal(before.production.narration.phase, "recorded");
  const sequence = before.sequences.find((item) => item.id === before.activeSequenceId);
  const grant = { projectId: narrated.id, requestToken: "request-narration" };
  const resized = await editorEdit(page, {
    label: "改成竖屏",
    steps: [
      {
        kind: "operations",
        operations: [
          {
            type: "sequence.update",
            sequenceId: sequence.id,
            patch: { width: 360, height: 640 },
          },
        ],
      },
    ],
    grant,
  });
  assert.match(resized.error, /已确认的草稿与本人录音失效/);
  assert.deepEqual(await saved(page), before, "The refused edit never saves");
  const picture = sequence.clips.find((clip) => clip.kind === "media" && clip.assetId === "demo");
  const turned = await editorEdit(page, {
    label: "画面微调",
    steps: [
      {
        kind: "operations",
        operations: [
          {
            type: "clip.update",
            sequenceId: sequence.id,
            clipId: picture.id,
            patch: { transform: { ...picture.transform, rotation: 3 } },
          },
        ],
      },
    ],
    grant,
  });
  assert.equal(turned.error, undefined);
  const after = await waitSaved(page);
  assert.equal(after.revision, before.revision + 1);
  assert.deepEqual(after.production.narration, before.production.narration);
});

test("a recorded narration run on real footage places the take with its grant, aligns real captions and may export", async (t) => {
  const N = await editorNarrationModule();
  const apply = (doc, operations) => N.applyEditorOperations(doc, operations, doc.revision);
  let seedDoc = N.validateEditorDocument(narrationSeed("narration-real-run"));
  seedDoc = apply(seedDoc, N.planNarrationScript(seedDoc, "main", narrationScript));
  seedDoc = apply(seedDoc, await N.planApproveNarration(seedDoc));
  seedDoc = apply(seedDoc, await N.planBindNarrationRecording(seedDoc, "take"));
  const transcript = [
    { start: 0.5, end: 2, text: "先看拍到的实拍画面。" },
    { start: 2.5, end: 4, text: "再说清楚想表达的事。" },
    { start: 4.5, end: 6, text: "最后留下完整的结尾。" },
  ];
  const page = await openPage(t, {
    seed: seedDoc,
    automatic: true,
    records: {
      ...automaticRun(seedDoc.id, "narration"),
      // The take's finished preparation, with its real transcript, as the media service saved it.
      [`video-studio-prepared-${takeId}`]: [
        {
          revision: 1,
          updatedAt: 1,
          label: "素材准备",
          data: { assetId: takeId, transcription: { source: "asr", segments: transcript } },
        },
      ],
    },
  });
  await page
    .waitForFunction(
      () => window.__mainHost.tools.read_video_project().requestToken === "request-narration",
    )
    .catch(async (error) => {
      throw new Error(
        `${error.message}\n${JSON.stringify(
          await page.evaluate(() => window.__mainHost.records()["video-studio-production"][0].data.auto),
        )}`,
      );
    });
  const before = await saved(page);
  assert.equal(before.production.narration.phase, "recorded");
  const grant = { projectId: seedDoc.id, requestToken: "request-narration" };
  const placed = await editorEdit(page, {
    label: "放入本人录音",
    steps: [
      {
        kind: "operations",
        operations: [{ type: "clip.add", sequenceId: "main", clip: takeClip("take-clip", 1_234_567) }],
      },
    ],
    grant,
  });
  assert.equal(placed.error, undefined);
  const checkpoint = await waitSaved(page);
  assert.equal(checkpoint.revision, before.revision + 1);
  const state = checkpoint.production.narration;
  assert.equal(state.phase, "recorded");
  assert.equal(state.approvedFingerprint, before.production.narration.approvedFingerprint);
  assert.match(state.alignmentFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(state.fingerprintBasis, "editor");

  const completed = await legacyEdit(page, [{ type: "workflow", workflow: reviewSheet }], "提交真实对齐");
  assert.equal(completed.error, undefined);
  const aligned = await waitSaved(page);
  assert.equal(aligned.production.narration.phase, "aligned");
  assert.equal(aligned.production.narration.captionBasis, "recording");
  const captions = aligned.sequences[0].clips.filter(
    (clip) => clip.kind === "text" && clip.role === "subtitle",
  );
  const recorded = captions
    .filter((clip) => clip.sourceBinding?.provenance?.assetId === "take")
    .sort((a, b) => a.start - b.start);
  assert.deepEqual(
    recorded.map((clip) => [clip.start, clip.start + clip.duration, clip.text]),
    transcript.map((segment) => [
      1_234_567 + segment.start * T,
      1_234_567 + segment.end * T,
      segment.text,
    ]),
  );
  assert.equal(
    captions.some((clip) => before.production.narration.draftCaptionIds.includes(clip.id)),
    false,
    "Temporary captions are replaced",
  );
  assert.ok(captions.some((clip) => clip.id === "existing-caption"));
  assert.equal(
    aligned.sequences[0].clips.find((clip) => clip.id === "take-clip").duration,
    takeLength,
  );
  const receipt = await page.evaluate(async () => {
    const tools = window.__mainHost.tools;
    const current = tools.read_video_project();
    try {
      return await tools.render_video_project({
        projectId: current.project.id,
        requestToken: current.requestToken,
        baseRevision: current.project.revision,
      });
    } catch (error) {
      return { error: error.message };
    }
  });
  assert.equal(receipt.error, undefined);
  assert.equal(receipt.accepted, true, "The aligned narration may be exported");
});

test("本人口播 panel actions save, confirm, choose and replace a take on real off-frame footage", async (t) => {
  const page = await openPage(t, {
    seed: narrationSeed("narration-real-panel", [takeClip("take-clip", 1_234_567)]),
  });
  await watchToasts(page);
  await production(page, "ai");
  await page.locator("#narration-script").fill(narrationScript);
  await page.locator('[data-action="save-narration-script"]').click();
  await page.waitForFunction(
    (text) => window.__mainHost.current().production?.script === text,
    narrationScript,
  );
  const drafted = await waitSaved(page);
  assert.equal(drafted.production.narration.phase, "review");
  const drafts = drafted.sequences[0].clips.filter((clip) =>
    drafted.production.narration.draftCaptionIds.includes(clip.id),
  );
  assert.deepEqual(
    drafts.map((clip) => clip.text),
    narrationScript.split("\n"),
  );

  await page.locator('[data-action="approve-draft"]').click();
  await page.locator("#recording-script").waitFor();
  assert.equal(await page.locator("#recording-script").inputValue(), narrationScript);
  const approved = await waitSaved(page);
  assert.equal(approved.production.narration.phase, "approved");
  assert.equal(approved.production.narration.fingerprintBasis, "editor");
  assert.match(approved.production.narration.approvedFingerprint, /^[a-f0-9]{64}$/);

  await production(page, "ai");
  await page.locator("#narration-recording-asset").selectOption("take");
  await page.locator('[data-action="bind-narration-recording"]').click();
  await page.waitForFunction(
    () => window.__mainHost.current().production?.narration?.recordingAssetId === "take",
  );
  const bound = await waitSaved(page);
  assert.equal(bound.production.narration.phase, "recorded");

  await page.locator("#narration-recording-asset").selectOption("retake");
  await page.locator('[data-action="bind-narration-recording"]').click();
  await page.waitForFunction(
    () => window.__mainHost.current().production?.narration?.recordingAssetId === "retake",
  );
  const replaced = await waitSaved(page);
  const state = replaced.production.narration;
  assert.equal(state.phase, "recorded");
  assert.equal(state.approvedFingerprint, approved.production.narration.approvedFingerprint);
  assert.match(state.alignmentFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(
    replaced.sequences[0].clips.some((clip) => clip.kind === "media" && clip.assetId === "take"),
    false,
    "The previous take no longer plays under the replacement",
  );
  assert.ok(replaced.assets.some((asset) => asset.id === "take"), "Both takes stay in the library");
  assert.equal(replaced.sequences[0].clips.find((clip) => clip.id === "camera-main").start, 1_234_567);
  const toasts = await page.evaluate(() => window.__toasts.join("\n"));
  assert.doesNotMatch(toasts, /失败|无效|旧视图|重新确认/);
});

test("an old confirmation the editor cannot verify explains itself and returns to review", async (t) => {
  const seed = narrationSeed("narration-old-approval");
  seed.production = {
    script: "旧工程确认过的文案。",
    narration: {
      phase: "approved",
      captionBasis: "draft",
      draftCaptionIds: [],
      approvedScript: "旧工程确认过的文案。",
      approvedFingerprint: "a".repeat(64),
    },
  };
  const page = await openPage(t, { seed });
  await production(page, "ai");
  const issue = page.locator(".narration-approval-issue");
  await issue.waitFor();
  assert.match(await issue.innerText(), /工程已变化，请重新确认文稿/);
  await page.locator('[data-action="return-narration-review"]').click();
  await page.waitForFunction(
    () => window.__mainHost.current().production?.narration?.phase === "review",
  );
  const reviewed = await waitSaved(page);
  assert.equal(reviewed.production.narration.approvedFingerprint, undefined);
  assert.equal(reviewed.production.script, "旧工程确认过的文案。");
  await page.locator('[data-action="approve-draft"]').waitFor();
  assert.equal(await page.locator('[data-action="approve-draft"]').isDisabled(), false);
  assert.equal(await issue.count(), 0);
});

test("the status bar counts the editor sequence's clips apart from its captions, also after reload", async (t) => {
  const page = await openPage(t, { seed: realMediaSeed });
  const counts = async () => ({
    clips: await page.locator("[data-studio-clip-count]").textContent(),
    captions: await page.locator("[data-studio-caption-count]").textContent(),
  });
  assert.deepEqual(await counts(), { clips: "2", captions: "1" });
  await page.reload();
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  await waitSaved(page);
  assert.deepEqual(await counts(), { clips: "2", captions: "1" });
  await clickEditorAction(page, "rectangle");
  await waitSaved(page);
  await page.waitForFunction(
    () => document.querySelector("[data-studio-clip-count]")?.textContent === "3",
  );
  assert.equal((await counts()).captions, "1");
});

test("one undo and redo set stays visible, and version history does not look like undo", async (t) => {
  const page = await openPage(t);
  const visible = (name) =>
    page.locator(`[data-action="${name}"]:visible, [data-ew-action="${name}"]:visible`).count();
  assert.equal(await visible("undo"), 1);
  assert.equal(await visible("redo"), 1);
  const undoGlyph = await action(page, "undo").locator("svg").innerHTML();
  const versions = oldAction(page, "versions");
  assert.equal(await versions.isVisible(), true);
  assert.notEqual(await versions.locator("svg").innerHTML(), undoGlyph);
  await page.locator('[data-asset="demo"] .asset-thumbnail').click();
  await page.locator('#studio .viewer-panel[aria-label="原素材预览"]').waitFor();
  assert.equal(await visible("undo"), 1, "Source preview keeps only the editor's undo");
  assert.equal(await visible("redo"), 1);
  assert.equal(
    await action(page, "undo").getAttribute("title"),
    "撤销（没有可撤销的操作）",
    "A disabled undo says why",
  );
});

async function cyclePanelVisibility(page, count = 1) {
  await page.evaluate((count) => {
    for (let i = 0; i < count; i++)
      for (const visible of [false, false, true, true])
        for (const listener of window.__mainHost.events["context.changed"] ?? [])
          listener({ visible });
  }, count);
  await settle(page);
}

async function setResidentVisibility(page, visible) {
  await page.evaluate((visible) => {
    window.__projectContext.visible = visible;
    for (const listener of window.__mainHost.events["context.changed"] ?? [])
      listener({ visible });
  }, visible);
}

async function verifyFirstSpace(page, onPlaying) {
  assert.equal(await page.locator("#editor-workspace").isVisible(), true);
  await page.keyboard.press("Space");
  await page.waitForFunction(() =>
    document.querySelector('[data-ew-action="play"]')?.getAttribute("aria-label") === "暂停");
  await onPlaying?.();
  await page.keyboard.press("Space");
  await page.waitForFunction(() =>
    document.querySelector('[data-ew-action="play"]')?.getAttribute("aria-label") === "播放");
}

test("hidden resident studio reads the actual timeline once and shows it before recording discovery", async (t) => {
  const page = await openPage(t, {
    seed: realMediaSeed,
    projectContext: { host: "desktop", trusted: true, visible: false },
    holdVideoCapabilities: true,
    hostRecording: {
      asset: { id: "unused" },
      videoCapabilities: {
        camera: true, screen: false, microphone: true, systemAudio: false,
        maxDurationSeconds: 1200, maxBytes: 200 * 1024 * 1024,
      },
    },
  });
  await page.waitForFunction(() => performance.getEntriesByName("video-studio:project-preloaded").length);
  assert.equal(await page.locator("#editor-workspace").count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
  const reads = () => page.evaluate(() => __mainHost.calls.filter(({ method, args }) =>
    method === "media.document.get" && args.key === "video-studio-current").length);
  assert.equal(await reads(), 1);
  assert.deepEqual(await page.evaluate(() => __mainHost.calls.filter(({ method }) =>
    !["media.document.get", "storage.get"].includes(method))), []);
  await setResidentVisibility(page, true);
  await page.waitForFunction(() => !!window.__releaseVideoCapabilities);
  assert.equal(await page.locator("#project-name").inputValue(), realMediaSeed.name);
  assert.equal(await page.locator('[data-et-clip="camera-main"]').count(), 1);
  await verifyFirstSpace(page);
  await page.evaluate(() => window.__releaseVideoCapabilities());
  await cyclePanelVisibility(page, 2);
  assert.equal(await reads(), 1);
  assert.deepEqual(await saved(page), realMediaSeed);
});

test("hidden resident studio reads a workspace index and its timeline part once before opening", async (t) => {
  const bytes = Buffer.from(JSON.stringify(realMediaSeed));
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const sha256 = hash(bytes), key = "video-studio-current";
  const files = {
    [`video-studio-data/documents/indexes/${key}/index.json`]: JSON.stringify({
      format: "video-studio-workspace-document", version: 1, key,
      entries: [{ revision: 1, updatedAt: 1, label: "fixture", sha256, bytes: bytes.length, parts: [sha256] }],
    }),
    [`video-studio-data/documents/parts/${sha256}.txt`]: bytes.toString("base64"),
  };
  const page = await openPage(t, {
    projectContext: { host: "desktop", trusted: true, visible: false },
    workspaceFiles: Object.fromEntries(Object.entries(files).map(([path, content]) =>
      [path, { path, content, revision: "sha256:" + hash(content) }])),
  });
  const reads = () => page.evaluate(() => __mainHost.calls.filter(({ method }) =>
    method === "workspace.readText").map(({ args }) => args.path));
  assert.deepEqual(await reads(), Object.keys(files));
  assert.deepEqual(await page.evaluate(() => __mainHost.calls.filter(({ method }) =>
    !["workspace.list", "workspace.readText", "storage.get"].includes(method))), []);
  await notifyResidentDesktop(page, true);
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  assert.equal(await page.locator("#project-name").inputValue(), realMediaSeed.name);
  assert.deepEqual(await reads(), Object.keys(files));
});

test("hidden resident studio accepts the first Space while production tasks are restoring", async (t) => {
  const page = await openPage(t, {
    seed: realMediaSeed, projectContext: { trusted: true, visible: false },
    fullNativeAccess: true, holdProductionInitialize: true, holdLayout: true,
  });
  await page.waitForFunction(() => !!window.__releaseProductionInitialize && !!window.__releaseLayout);
  const before = await saved(page);
  assert.equal(await page.locator("#editor-workspace").isVisible(), false);
  assert.deepEqual(await page.evaluate(() => window.__mainHost.calls.filter(({ method }) =>
    !["media.document.get", "storage.get"].includes(method))), []);
  await setResidentVisibility(page, true);
  await verifyFirstSpace(page, async () => {
    await page.evaluate(() => { window.__releaseLayout(); window.__releaseProductionInitialize(); });
    await page.waitForFunction(() => window.__productionTaskLists >= 1);
    assert.equal(await page.locator('[data-ew-action="play"]').getAttribute("aria-label"), "暂停");
  });
  assert.equal(await page.evaluate(() => __mainHost.calls.filter(({ method, args }) =>
    method === "media.document.get" && args.key === "video-studio-production").length), 1);
  assert.deepEqual(await saved(page), before);
});

test("hidden resident studio ignores task events and agent requests until a same-project session opens", async (t) => {
  const page = await openPage(t, {
    seed: realMediaSeed, fullNativeAccess: true,
    projectContext: { host: "desktop", trusted: true, visible: false, sessionId: null,
      projectScope: { version: 1, environmentId: "test", projectId: "one", rootId: "local" } },
  });
  const before = await page.evaluate(() => __mainHost.calls);
  await page.evaluate(() => {
    for (const listener of __mainHost.events["tasks.changed"])
      listener({ id: "finished-before-open", status: "succeeded", sequence: 1 });
  });
  await assert.rejects(page.evaluate(() => __mainHost.tools.read_video_project()), /请先打开视频工作台/);
  await settle(page);
  assert.deepEqual(await page.evaluate(() => __mainHost.calls), before);
  await page.evaluate(() => { __projectContext.sessionId = "new-session"; });
  await notifyResidentDesktop(page, true);
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  assert.equal(await page.locator("#project-name").inputValue(), realMediaSeed.name);
  assert.equal(await page.evaluate(() => __mainHost.calls.filter(({ method, args }) =>
    method === "media.document.get" && args.key === "video-studio-current").length), 1);
});

test("hidden resident studio defers migration until first use and never publishes an unobserved edit", async (t) => {
  const page = await openPage(t, {
    projectContext: { trusted: true, visible: false }, fullNativeAccess: true,
  });
  // No writable session can enqueue the legacy autosave while the guest is hidden.
  assert.equal(await page.evaluate(() => !!__mainReadAudit.session()), false);
  assert.deepEqual(await saved(page), seed);
  assert.deepEqual(await page.evaluate(() => __mainHost.calls.filter(({ method }) =>
    !["media.document.get", "storage.get"].includes(method))), []);
  await notifyResidentDesktop(page, true);
  assert.equal((await waitSaved(page)).revision, seed.revision);
  assert.equal(await page.evaluate(() => __mainHost.attempted.filter(({ key }) =>
    key === "video-studio-current").length), 1);
});

for (const action of ["same-path rebind", "revoked then restored trust"])
  test("hidden resident studio rejects a prepared timeline after " + action, async (t) => {
    const page = await openPage(t, {
      seed: realMediaSeed,
      projectContext: { host: "desktop", trusted: true, visible: false,
        projectScope: { version: 1, environmentId: "test", projectId: "one", rootId: "local" } },
    });
    if (action === "same-path rebind") {
      await page.evaluate(() => { __projectContext.projectScope.projectId = "two"; });
      await notifyResidentDesktop(page, false);
    } else await desktopTrust(page, false, true);
    await notifyResidentDesktop(page, true);
    await page.waitForFunction(() => document.querySelector("#save-state")?.textContent === "恢复失败");
    assert.equal(await page.locator("#editor-workspace").count(), 0);
    assert.doesNotMatch(await page.locator("#studio").innerText(), /实拍字幕/);
    assert.deepEqual(await page.evaluate(() => __mainHost.attempted), []);
  });

test("hidden resident studio stops fallback reads when trust changes mid-request", async (t) => {
  const page = await openPage(t, {
    records: { "video-studio-current": [] }, holdCurrent: true,
    projectContext: { host: "desktop", trusted: true, visible: false },
  });
  await page.waitForFunction(() => !!window.__releaseCurrent);
  await desktopTrust(page, false, true);
  await page.evaluate(() => window.__releaseCurrent());
  await notifyResidentDesktop(page, true);
  await page.waitForFunction(() => document.querySelector("#save-state")?.textContent === "恢复失败");
  assert.equal(await page.evaluate(() => __mainHost.calls.some(({ args }) =>
    args.key === "video-studio-project-v1")), false);
  assert.deepEqual(await page.evaluate(() => __mainHost.attempted), []);
});

test("hidden resident studio shares a pending project read with the first visible tab", async (t) => {
  const page = await openPage(t, {
    seed: realMediaSeed, projectContext: { trusted: true, visible: false }, holdCurrent: true,
  });
  await page.waitForFunction(() => !!window.__releaseCurrent);
  await setResidentVisibility(page, true);
  await page.evaluate(() => window.__releaseCurrent());
  await waitSaved(page);
  assert.equal(await page.evaluate(() => __mainHost.calls.filter(({ method, args }) =>
    method === "media.document.get" && args.key === "video-studio-current").length), 1);
  assert.equal(await page.locator("#project-name").inputValue(), realMediaSeed.name);
});

test("hidden resident studio never reads an untrusted project", async (t) => {
  const page = await openPage(t, {
    projectContext: { host: "desktop", trusted: false, visible: false }, fullNativeAccess: true,
  });
  await notifyResidentDesktop(page, true);
  await page.waitForFunction(() => document.querySelector("#save-state")?.textContent === "恢复失败");
  assert.deepEqual(await page.evaluate(() => __mainHost.calls), []);
});

test("hidden resident studio ignores source shortcuts without playing or undoing a saved edit", async (t) => {
  const page = await openPage(t);
  const original = await saved(page);
  const name = page.locator("#project-name");
  await name.fill("已保存的新名字");
  await name.press("Tab");
  const renamed = await waitSaved(page);
  assert.equal(renamed.name, "已保存的新名字");
  await page.locator('[data-asset="demo"] .asset-thumbnail').click();
  const position = page.locator("[data-source-scrub]");
  await position.waitFor();
  await page.evaluate(() => {
    document.activeElement.blur();
    window.__handledKeys = [];
    window.addEventListener("keydown", (event) => {
      if (event.defaultPrevented) window.__handledKeys.push(event.code);
    });
  });
  await setResidentVisibility(page, false);
  // A Host tab switch can precede browser visibility and focus changes.
  assert.equal(await page.evaluate(() => document.hidden), false);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Space");
  // Use native undo on every platform. Chromium can refocus the last edited
  // field even when this shortcut was delivered to the document body.
  await page.keyboard.press("ControlOrMeta+z");
  await page.evaluate(() => window.__mainReadAudit.session().flush());
  assert.deepEqual(await saved(page), renamed);
  assert.equal(await name.inputValue(), renamed.name);
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
  assert.equal(await position.inputValue(), "0");
  assert.deepEqual(await page.evaluate(() => window.__handledKeys), []);
  await setResidentVisibility(page, true);
  await cyclePanelVisibility(page, 3);
  await page.keyboard.press("ArrowRight");
  assert.equal(await position.inputValue(), "1");
  await page.keyboard.press("Control+z");
  const undone = await waitSaved(page);
  assert.equal(undone.name, original.name);
  assert.equal(undone.revision, renamed.revision + 1);
});

test("hidden resident studio blocks native redo and preserves the field history on return", async (t) => {
  const page = await openPage(t);
  const original = await saved(page);
  const name = page.locator("#project-name");
  await name.fill("待确认的名字");
  await page.keyboard.press("ControlOrMeta+z");
  assert.equal(await name.inputValue(), original.name);
  await setResidentVisibility(page, false);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  assert.equal(await name.inputValue(), original.name);
  await setResidentVisibility(page, true);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  assert.equal(await name.inputValue(), "待确认的名字");
  assert.deepEqual(await saved(page), original);
});

test("hidden resident studio leaves focus alone until the first visible library shortcut", async (t) => {
  const page = await openPage(t, { records: { "video-studio-current": null } });
  await setResidentVisibility(page, false);
  await page.keyboard.press("?");
  assert.equal(await page.locator("dialog[open]").count(), 0);
  await page.keyboard.press("/");
  assert.equal(await page.locator("#asset-search:focus").count(), 0);
  await setResidentVisibility(page, true);
  await page.keyboard.press("/");
  assert.equal(await page.locator("#asset-search:focus").count(), 1);
});

// A real hidden interval lets Chromium blur controls when their ancestor becomes
// display:none. Synchronous hide/show in a single JS task can skip that step.
async function notifyResidentDesktop(page, visible) {
  await page.evaluate(async (visible) => {
    __projectContext.visible = visible;
    const context = await codeshellPanel.getContext();
    for (const listener of __mainHost.events["context.changed"]) listener(structuredClone(context));
  }, visible);
  await settle(page);
}

// The desktop can change tabs while the webview remains visible to Chromium.
// Real presses are necessary here because the browser generates the final click.
for (const input of ["mouse", "Space"]) {
  test(`resident studio discards a suspended ${input} press without consuming the next button activation`, async (t) => {
    const page = await openPage(t, { projectContext: { host: "desktop", trusted: true } });
    const original = await saved(page);
    await page.evaluate(() => {
      window.__actions = [];
      HTMLAnchorElement.prototype.click = function () { __actions.push("download"); };
      const click = HTMLInputElement.prototype.click;
      HTMLInputElement.prototype.click = function () {
        if (this.type === "file") __actions.push("choose");
        else click.call(this);
      };
    });
    const actions = () => page.evaluate(() => __actions);
    const press = async (button) => {
      if (input === "mouse") {
        await button.hover();
        await page.mouse.down();
      } else {
        await button.focus();
        await page.keyboard.down(input);
      }
    };
    const release = () => input === "mouse" ? page.mouse.up() : page.keyboard.up(input);
    const download = oldAction(page, "save-project");
    await press(download);
    for (const visible of [false, false, true, true]) await notifyResidentDesktop(page, visible);
    assert.equal(await page.evaluate(() => document.hidden), false);
    await release();
    assert.deepEqual(await actions(), [], "A retained toolbar button must not activate on return");
    await press(download);
    await notifyResidentDesktop(page, true);
    await release();
    assert.deepEqual(await actions(), ["download"], "An unchanged context keeps the deliberate press");

    const choose = oldAction(page, "import");
    await press(choose);
    await notifyResidentDesktop(page, false);
    await release();
    assert.deepEqual(await actions(), ["download"], "A hidden button must not open a picker");
    await notifyResidentDesktop(page, true);
    await choose.click();
    await download.press("Space");
    await download.press("Enter");
    assert.deepEqual(await actions(), ["download", "choose", "download", "download"]);

    const select = oldAction(page, "select-media");
    const selected = page.locator('[data-select-media="demo"]');
    await press(select);
    await cyclePanelVisibility(page);
    await release();
    assert.equal(await selected.isChecked(), false);
    await select.click();
    assert.equal(await selected.isChecked(), true);
    assert.deepEqual(await saved(page), original);
  });
}

async function framedStudio(t) {
  const frame = await openPage(t, {
    parentEditor: true, viewport: { width: 1520, height: 946 },
    projectContext: { visible: true, host: "desktop", trusted: true },
  });
  const page = frame.page();
  return { frame, page, host: page.locator("#host-editor") };
}

test("resident studio resumed alongside a focused host preserves the inspector without redirecting typing", async (t) => {
  const { frame, page, host } = await framedStudio(t);
  const original = await saved(frame);
  await frame.locator('[data-et-clip="picture"]').click();
  const field = frame.getByLabel("片段名称", { exact: true });
  await field.fill("待确认的名称");
  await field.evaluate((el) => el.setSelectionRange(1, 3, "backward"));
  await notifyResidentDesktop(frame, false);
  await host.click();
  await page.keyboard.insertText("宿主");
  await page.evaluate(() => scrollTo(0, 72));
  const scroll = await page.evaluate(() => scrollY);
  for (const visible of [true, true, false, true]) await notifyResidentDesktop(frame, visible);
  assert.equal(await page.evaluate(() => scrollY), scroll);
  await page.keyboard.insertText("继续输入");
  assert.equal(await host.inputValue(), "宿主继续输入");
  assert.equal(await page.evaluate(() => scrollY), scroll);
  assert.equal(await field.inputValue(), "待确认的名称");
  assert.deepEqual(await windowDocument(frame), original);
  await field.click();
  await page.keyboard.press("Tab");
  await frame.waitForFunction(() => __mainHost.current().sequences[0].clips
    .find((clip) => clip.id === "picture").label === "待确认的名称");
  assert.equal((await waitSaved(frame)).revision, original.revision + 1);
});

test("resident studio leaves host focus and a track draft intact during a background redraw", async (t) => {
  const { frame, page, host } = await framedStudio(t);
  const original = await saved(frame);
  const field = frame.locator("[data-et-track-name]").first();
  await field.fill("新的轨道名称");
  await notifyResidentDesktop(frame, false);
  await host.click();
  for (const visible of [true, true, false, true]) await notifyResidentDesktop(frame, visible);
  await page.keyboard.type("Host");
  assert.equal(await host.inputValue(), "Host");
  assert.equal(await field.inputValue(), "新的轨道名称");
  assert.deepEqual(await windowDocument(frame), original);
  await field.click();
  await page.keyboard.press("Tab");
  await frame.waitForFunction(() => __mainHost.current().sequences[0].tracks
    .some((track) => track.name === "新的轨道名称"));
  assert.equal((await waitSaved(frame)).revision, original.revision + 1);
});

test("resident studio never publishes unfinished IME text on a real hide or a switch to the host", async (t) => {
  const { frame, page, host } = await framedStudio(t);
  const cdp = await page.context().newCDPSession(page);
  const original = await saved(frame);
  await frame.locator('[data-et-clip="picture"]').click();
  const field = frame.getByLabel("片段名称", { exact: true });
  for (const leave of ["host", "hide"]) {
    await beginChineseInput(cdp, field, "pianduan");
    assert.equal(await field.inputValue(), "pianduan");
    if (leave === "hide") await notifyResidentDesktop(frame, false);
    await host.click();
    await page.keyboard.insertText("文字");
    await notifyResidentDesktop(frame, true);
    assert.equal(await frame.evaluate(() => document.hidden), false);
    assert.equal(await field.inputValue(), "示例画面");
    assert.deepEqual(await windowDocument(frame), original);
    assert.equal(await host.evaluate((el) => el === document.activeElement), true);
  }
  await beginChineseInput(cdp, field, "pianduan");
  await cdp.send("Input.insertText", { text: "已确认" });
  await host.click();
  await frame.waitForFunction(() => __mainHost.current().sequences[0].clips
    .find((clip) => clip.id === "picture").label === "已确认");
  assert.equal((await waitSaved(frame)).revision, original.revision + 1);
});

test("resident studio can still confirm text typed before a suspended IME candidate", async (t) => {
  const { frame, page, host } = await framedStudio(t);
  const cdp = await page.context().newCDPSession(page);
  const original = await saved(frame);
  await frame.locator('[data-et-clip="picture"]').click();
  const field = frame.getByLabel("片段名称", { exact: true });
  for (const [index, leave] of ["host", "hide"].entries()) {
    const label = "等待确认" + index;
    await field.fill(label);
    await beginChineseInput(cdp, field, "pianduan");
    if (leave === "hide") await notifyResidentDesktop(frame, false);
    await host.click();
    await notifyResidentDesktop(frame, true);
    assert.equal(await field.inputValue(), label);
    assert.equal((await windowDocument(frame)).revision, original.revision + index);
    await field.click();
    await page.keyboard.press("Tab");
    await settle(frame);
    const after = await waitSaved(frame);
    assert.equal(after.sequences[0].clips.find((clip) => clip.id === "picture").label, label);
    assert.equal(after.revision, original.revision + index + 1);
  }
});

test("resident desktop suspends an inspector edit without committing it and resumes exactly once", async (t) => {
  const page = await openPage(t, { projectContext: { host: "desktop", trusted: true, visible: false } });
  await notifyResidentDesktop(page, false);
  await notifyResidentDesktop(page, true);
  const original = await waitSaved(page);
  const writes = () => page.evaluate(() => __mainHost.attempted.length);
  const initial = await writes();
  await page.locator('[data-et-clip="picture"]').click();
  const name = page.getByLabel("片段名称", { exact: true });
  await name.fill("等待手动确认");
  await name.evaluate((el) => el.setSelectionRange(2, 4, "backward"));
  const live = await name.elementHandle();
  for (let i = 0; i < 2; i++) {
    await notifyResidentDesktop(page, false);
    await notifyResidentDesktop(page, false);
    assert.equal(await page.locator("#editor-workspace").isVisible(), false);
    assert.equal(await page.getByRole("textbox", { name: "片段名称" }).count(), 0);
    assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
    await page.keyboard.type("XYZ");
    assert.equal((await windowState(page)).dirty, false);
    assert.deepEqual(await windowDocument(page), original);
    await notifyResidentDesktop(page, true);
    await notifyResidentDesktop(page, true);
    assert.deepEqual(await live.evaluate((el) =>
      [el === document.activeElement, el.value, el.selectionStart, el.selectionEnd, el.selectionDirection]),
    [true, "等待手动确认", 2, 4, "backward"]);
  }
  await page.keyboard.press("Escape");
  await settle(page);
  assert.equal(await writes(), initial);
  assert.deepEqual(await windowDocument(page), original);

  // Tab must still commit an untouched resumed number field.
  const position = page.getByLabel("水平位置（%）", { exact: true });
  await position.fill("24");
  await notifyResidentDesktop(page, false);
  await notifyResidentDesktop(page, true);
  assert.equal(await position.evaluate((el) => el === document.activeElement), true);
  assert.deepEqual(await windowDocument(page), original);
  await page.keyboard.press("Tab");
  await page.waitForFunction(() => __mainHost.current().sequences[0].clips.find((c) => c.id === "picture").transform.x === 0.24);
  assert.equal((await waitSaved(page)).revision, original.revision + 1);
  assert.equal(await writes(), initial + 1);
});

test("resident desktop resumes a sequence dialog selection but never restores focus across access changes", async (t) => {
  const page = await openPage(t, { projectContext: { host: "desktop", trusted: true, visible: false } });
  await notifyResidentDesktop(page, true);
  const original = await waitSaved(page);
  await clickEditorAction(page, "sequence-settings");
  const field = page.locator(".ew-dialog[open] [name=name]");
  await field.fill("序列初稿名称");
  await field.evaluate((el) => el.setSelectionRange(2, 4));
  await notifyResidentDesktop(page, false);
  assert.equal(await field.isVisible(), false);
  assert.equal(await field.evaluate((el) => el === document.activeElement), false);
  await page.keyboard.insertText("不应写入");
  assert.equal(await field.inputValue(), "序列初稿名称");
  await notifyResidentDesktop(page, true);
  assert.equal(await field.evaluate((el) => el === document.activeElement), true);
  await page.keyboard.insertText("更新");
  assert.equal(await field.inputValue(), "序列更新名称");
  await notifyResidentDesktop(page, false);
  await desktopTrust(page, false, true);
  await notifyResidentDesktop(page, true);
  assert.equal(await field.evaluate((el) => el === document.activeElement), false);
  await page.keyboard.press("Escape");
  assert.deepEqual(await windowDocument(page), original);
});

test("resident desktop keeps a track name through redraws and commits continued typing once", async (t) => {
  const page = await openPage(t, { projectContext: { host: "desktop", trusted: true, visible: false } });
  await notifyResidentDesktop(page, true);
  const original = await waitSaved(page);
  const input = page.locator("[data-et-track-name]").first();
  const trackId = await input.getAttribute("data-et-track-name");
  await input.fill("绘制中的名称");
  await input.evaluate((el) => el.setSelectionRange(0, 3));
  for (let i = 0; i < 2; i++) {
    await notifyResidentDesktop(page, false);
    await notifyResidentDesktop(page, true);
  }
  assert.deepEqual(await windowDocument(page), original);
  assert.deepEqual(await input.evaluate((el) => [el === document.activeElement, el.value, el.selectionStart, el.selectionEnd]),
    [true, "绘制中的名称", 0, 3]);
  await page.keyboard.insertText("完成");
  await page.keyboard.press("Tab");
  await page.waitForFunction((id) =>
    __mainHost.current().sequences[0].tracks.find((track) => track.id === id).name === "完成的名称", trackId);
  assert.equal((await waitSaved(page)).revision, original.revision + 1);
});

test("resident desktop never steals focus from another control or a replacement editor generation", async (t) => {
  const page = await openPage(t, { projectContext: { host: "desktop", trusted: true } });
  await clickEditorAction(page, "sequences");
  const field = page.getByRole("textbox", { name: "序列名称", exact: true });
  await field.fill("留在原页");
  await notifyResidentDesktop(page, false);
  const opener = oldAction(page, "projects");
  await opener.focus();
  await notifyResidentDesktop(page, true);
  assert.equal(await opener.evaluate((el) => el === document.activeElement), true);
  await field.fill("仅旧版草稿");
  await notifyResidentDesktop(page, false);
  await page.evaluate(async () => {
    const session = __mainReadAudit.session();
    await session.replace({ ...session.read(), name: "同 ID 新一版" });
  });
  const replaced = await windowDocument(page);
  await notifyResidentDesktop(page, true);
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
  await page.keyboard.insertText("迟到输入");
  await settle(page);
  assert.deepEqual(await windowDocument(page), replaced);
});

async function beginChineseInput(cdp, field, text) {
  await field.evaluate((el) => {
    el.focus();
    el.select();
  });
  await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
}

test("resident studio retires a pending deletion when new source bytes reuse an asset ID", async (t) => {
  const page = await openPage(t);
  const card = page.locator('[data-asset="demo"]');
  const dialog = page.locator("#media-delete-dialog[open]");
  const confirm = dialog.locator('[data-action="confirm-delete-media"]');
  const review = async () => {
    await card.focus();
    await page.keyboard.press("Delete");
    await dialog.waitFor({ state: "visible" });
  };
  await review();
  await page.evaluate(async () => {
    const session = __mainReadAudit.session();
    session.dispatch([{ type: "asset.update", assetId: "demo", patch: { fingerprint: "b".repeat(64) } }],
      session.getState().identity, "更换源素材内容");
    await session.flush();
  });
  await cyclePanelVisibility(page);
  const replaced = await waitSaved(page);
  await confirm.click();
  assert.equal(await dialog.count(), 0, "Reviewing the old asset must not arm deletion of the new one");
  assert.equal(await card.locator("[data-select-media]").isChecked(), false);
  assert.deepEqual(await saved(page), replaced);

  // Restoring the same IDs, source and revision is still a different open document.
  await review();
  await page.evaluate(async () => {
    const session = __mainReadAudit.session();
    await session.replace({ ...session.read(), name: "另一个版本" });
  });
  await cyclePanelVisibility(page);
  const restored = await waitSaved(page);
  await confirm.click();
  assert.equal(await dialog.count(), 0);
  assert.deepEqual(await saved(page), restored);

  // An unrelated edit still lets the user review the updated scope and confirm it.
  await review();
  await page.evaluate(async () => {
    const session = __mainReadAudit.session();
    session.dispatch([{ type: "project.rename", name: "改名" }], session.getState().identity, "改工程名");
    await session.flush();
  });
  await confirm.click();
  assert.equal(await dialog.count(), 1);
  assert.equal((await saved(page)).assets.length, 1);
  await confirm.click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal((await waitSaved(page)).assets.length, 0);
});

test("resident studio keeps the caption page's asset switch focused and usable after resume", async (t) => {
  const page = await openPage(t);
  await production(page, "transcript");
  const draft = page.getByLabel("新字幕文字", { exact: true });
  await draft.fill("切到素材前的草稿");
  const assets = page.locator('[data-library-view="assets"]');
  await assets.focus();
  await cyclePanelVisibility(page, 2);
  assert.equal(await assets.evaluate((node) => document.activeElement === node), true);
  await page.keyboard.press("Enter");
  await page.locator('[data-asset="demo"]').waitFor({ state: "visible" });
  await page.locator('[data-library-view="feature"]').click();
  assert.equal(await draft.inputValue(), "切到素材前的草稿");
});

test("resident studio preserves native Chinese composition across caption and voice draft refreshes", async (t) => {
  const page = await openPage(t);
  const cdp = await page.context().newCDPSession(page);
  const before = await saved(page);
  for (const [tab, selector] of [
    ["transcript", '[aria-label="新字幕文字"]'],
    ["transcript", '[aria-label="查找字幕文字"]'],
    ["transcript", '[aria-label="字幕文字"]'],
    ["voiceover", "#voiceover-text"],
    ["ai", "#ai-prompt"],
  ]) {
    await production(page, tab);
    const field = page.locator(selector);
    await beginChineseInput(cdp, field, "zimu");
    await cyclePanelVisibility(page, 2);
    await cdp.send("Input.insertText", { text: "字幕" });
    assert.equal(await field.inputValue(), "字幕", selector);
    assert.equal(await field.evaluate((el) => el === document.activeElement), true);
  }
  assert.deepEqual(await saved(page), before);
  await production(page, "transcript");
  await page.getByRole("button", { name: "保存文字", exact: true }).click();
  await page.waitForFunction(() => __mainHost.current().sequences[0].clips.some((clip) => clip.text === "字幕"));
  assert.equal((await waitSaved(page)).revision, before.revision + 1);
});

test("resident studio saves only committed Chinese text to the voice preparation draft", async (t) => {
  const page = await openPage(t, { voiceover: {} });
  const cdp = await page.context().newCDPSession(page);
  await production(page);
  await page.locator("#voice-prep-model").selectOption("audio8-tts");
  const key = "video-studio-voice-preparation-" + seed.id;
  const writes = () => page.evaluate((key) => __mainHost.calls
    .filter(({ method, args }) => method === "storage.set" && args.key === key)
    .map(({ args }) => args.value.selection.sampleText), key);
  await page.waitForFunction((key) => __mainHost.preference(key)?.selection, key);
  const before = await writes();
  const sample = page.locator("#voice-prep-sample");
  await beginChineseInput(cdp, sample, "zhongwen");
  await cyclePanelVisibility(page, 2);
  assert.deepEqual(await writes(), before, "Do not store preedit text on input or resume");
  await cdp.send("Input.insertText", { text: "中文" });
  await sample.press("Tab");
  await settle(page);
  assert.deepEqual(await writes(), [...before, "中文"]);
  assert.equal(await sample.inputValue(), "中文");

  await sample.focus();
  await sample.evaluate((el) => el.setSelectionRange(el.value.length, el.value.length));
  await cdp.send("Input.imeSetComposition", { text: "quxiao", selectionStart: 6, selectionEnd: 6 });
  await cyclePanelVisibility(page);
  await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
  await settle(page);
  assert.equal(await sample.inputValue(), "中文");
  assert.deepEqual(await writes(), [...before, "中文"]);
  await page.keyboard.insertText("完成");
  await sample.press("Tab");
  await settle(page);
  assert.deepEqual(await writes(), [...before, "中文", "中文完成"]);
  assert.deepEqual(await page.evaluate(() => __voiceHost.requests), []);
});

test("resident studio never transfers a pending transcript to the next voice recording", async (t) => {
  const references = ["a", "b"].map((id) => ({
    id, name: "录音" + id, kind: "audio", durationFrames: 300,
    mediaId: "asset-" + id.repeat(64), mimeType: "audio/mpeg",
  }));
  const page = await openPage(t, {
    seed: { ...seed, assets: [...seed.assets, ...references] },
    voiceover: {},
  });
  const cdp = await page.context().newCDPSession(page);
  await production(page);
  await page.locator("#voice-prep-model").selectOption("audio8-tts");
  const reference = page.locator("#voice-prep-reference");
  const transcript = page.locator("#voice-prep-transcript");
  await reference.selectOption("a");
  await transcript.fill("第一段录音");
  await cyclePanelVisibility(page);
  await beginChineseInput(cdp, transcript, "diyi");
  await reference.selectOption("b");
  await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
  await cyclePanelVisibility(page);
  assert.equal(await transcript.inputValue(), "");
  const writes = () => page.evaluate((key) => __mainHost.calls
    .filter(({ method, args }) => method === "storage.set" && args.key === key &&
      args.value.selection?.referenceAssetId === "b")
    .map(({ args }) => args.value.selection.referenceText), "video-studio-voice-preparation-" + seed.id);
  assert.deepEqual(await writes(), [""]);
  await beginChineseInput(cdp, transcript, "dier");
  await cyclePanelVisibility(page);
  await cdp.send("Input.insertText", { text: "第二段录音" });
  await transcript.press("Tab");
  await settle(page);
  assert.deepEqual(await writes(), ["", "第二段录音"]);
  assert.deepEqual(await page.evaluate(() => __voiceHost.requests), []);
});

test("resident studio restores selected text when an IME replacement is cancelled", async (t) => {
  const page = await openPage(t, { voiceover: {} });
  const cdp = await page.context().newCDPSession(page);
  for (const [tab, selector] of [
    ["media", "#project-name"],
    ["media", "#asset-search"],
    ["transcript", '[aria-label="字幕文字"]'],
    ["transcript", '[aria-label="查找字幕文字"]'],
    ["voiceover", "#voiceover-text"],
    ["voiceover", "#voice-prep-sample"],
    ["ai", "#ai-prompt"],
  ]) {
    await production(page, tab);
    if (selector === "#voice-prep-sample")
      await page.locator("#voice-prep-model").selectOption("audio8-tts");
    const field = page.locator(selector);
    await field.fill("保留原稿。");
    await field.evaluate((el) => el.setSelectionRange(2, 4, "backward"));
    await cdp.send("Input.imeSetComposition", { text: "xin", selectionStart: 3, selectionEnd: 3 });
    await cyclePanelVisibility(page);
    await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
    await cyclePanelVisibility(page);
    assert.deepEqual(await field.evaluate((el) => [
      el.value, el.selectionStart, el.selectionEnd, el.selectionDirection,
    ]), ["保留原稿。", 2, 4, "backward"], selector);
    if (selector === "#voice-prep-sample") {
      const samples = await page.evaluate((key) => __mainHost.calls
        .filter(({ method, args }) => method === "storage.set" && args.key === key)
        .map(({ args }) => args.value.selection.sampleText), "video-studio-voice-preparation-" + seed.id);
      assert.equal(samples.at(-1), "保留原稿。");
      assert.equal(samples.includes("保留。"), false);
    }
    await cdp.send("Input.imeSetComposition", { text: "xin", selectionStart: 3, selectionEnd: 3 });
    await cdp.send("Input.insertText", { text: "新稿" });
    assert.equal(await field.inputValue(), "保留新稿。", selector);
  }
  assert.deepEqual(await page.evaluate(() => __voiceHost.requests), []);
});

test("resident studio keeps IME candidate keys from saving a clip name before confirmation", async (t) => {
  const page = await openPage(t);
  const cdp = await page.context().newCDPSession(page);
  await page.locator('[data-et-clip="picture"]').click();
  const field = page.getByLabel("片段名称", { exact: true });
  const before = await waitSaved(page);
  await beginChineseInput(cdp, field, "pianduan");
  await cyclePanelVisibility(page);
  for (const key of ["Enter", "Escape"]) {
    await field.dispatchEvent("keydown", { key, code: key, keyCode: 229, isComposing: false, bubbles: true });
    assert.equal(await field.evaluate((el) => el === document.activeElement), true);
    assert.deepEqual(await waitSaved(page), before);
  }
  await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
  assert.equal(await field.inputValue(), "示例画面");
  await cdp.send("Input.imeSetComposition", { text: "pianduan", selectionStart: 8, selectionEnd: 8 });
  await cdp.send("Input.insertText", { text: "片段" });
  await field.press("Enter");
  const after = await waitSaved(page);
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.sequences[0].clips.find((clip) => clip.id === "picture").label, "片段");
});

test("resident studio leaves IME keyCode 229 to the candidate window in media and caption searches", async (t) => {
  const page = await openPage(t);
  const cdp = await page.context().newCDPSession(page);
  for (const [tab, selector, value, keys] of [
    ["media", "#asset-search", "示例", ["Escape", "ArrowDown"]],
    ["transcript", '[aria-label="查找字幕文字"]', "原始", ["Enter"]],
  ]) {
    await production(page, tab);
    const field = page.locator(selector);
    await beginChineseInput(cdp, field, value);
    for (const key of keys) {
      await field.dispatchEvent("keydown", { key, code: key, keyCode: 229, isComposing: false, bubbles: true });
      await settle(page);
      assert.equal(await field.inputValue(), value);
      assert.equal(await field.evaluate((el) => el === document.activeElement), true);
    }
    await cdp.send("Input.insertText", { text: value });
    await field.press(tab === "media" ? "ArrowDown" : "Enter");
    await page.locator(tab === "media" ? '[data-asset="demo"]:focus' : '[aria-label="字幕文字"]:focus').waitFor();
  }
});

test("resident studio preserves an unfinished rename and commits it once after repeated visibility changes", async (t) => {
  const page = await openPage(t);
  const name = page.locator("#project-name");
  const before = await saved(page);
  const metrics = () => page.evaluate(() => ({
    listeners: Object.fromEntries(Object.entries(__mainHost.events).map(([key, entries]) => [key, entries.length])),
    writes: __mainHost.attempted.filter((item) => item.key === "video-studio-current").length,
  }));
  const initial = await metrics();
  await name.fill("剪辑中的草稿");
  await name.evaluate((el) => el.setSelectionRange(1, 4, "backward"));
  const live = await name.elementHandle();
  await cyclePanelVisibility(page, 6);
  assert.deepEqual(await metrics(), initial);
  assert.deepEqual(await saved(page), before);
  assert.equal(await name.inputValue(), "剪辑中的草稿");
  assert.deepEqual(await live.evaluate((el) => [
    el.isConnected, document.activeElement === el, el.selectionStart, el.selectionEnd, el.selectionDirection,
  ]), [true, true, 1, 4, "backward"]);
  await page.keyboard.press("Tab");
  await page.waitForFunction(() => __mainHost.current().name === "剪辑中的草稿");
  await waitSaved(page);
  assert.deepEqual(await metrics(), { ...initial, writes: initial.writes + 1 });
});

// Read the live scroller directly. A locator click would scroll an off-screen tab back into view.
const activeStudioPage = (page) =>
  page.locator('.rail-top [aria-pressed="true"]').evaluate((button) => {
    const box = button.getBoundingClientRect();
    return {
      tab: button.dataset.tab,
      focused: document.activeElement === button,
      visible: box.left >= 0 && box.right <= innerWidth &&
        button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)),
    };
  });

test("switching a recent project keeps the current page visible on a narrow studio", async (t) => {
  const page = await openPage(t, { viewport: { width: 320, height: 680 } });
  const first = await saved(page);
  await oldAction(page, "new").click();
  await page.waitForFunction((id) => __mainHost.current().id !== id, first.id);
  const second = await waitSaved(page);
  await production(page, "jobs");
  await oldAction(page, "projects").press("Enter");
  await page.locator("#plan-dialog[open] .recent-project").press("Enter");
  await page.waitForFunction((id) => __mainHost.current().id === id, first.id);
  await waitSaved(page);
  await cyclePanelVisibility(page);
  assert.deepEqual(await activeStudioPage(page), { tab: "jobs", focused: false, visible: true });
  assert.equal(await oldAction(page, "projects").evaluate((el) => el === document.activeElement), true);
  await page.keyboard.press("Enter");
  await page.locator(`#plan-dialog[open] [data-project="${second.id}"]`).waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await oldAction(page, "projects").evaluate((el) => el === document.activeElement), true);
  assert.equal((await saved(page)).id, first.id);
});

for (const width of [320, 390]) {
  test(`narrow studio keeps keyboard navigation on the chosen page at ${width}px`, async (t) => {
    const page = await openPage(t, { viewport: { width, height: 680 } });
    const original = await saved(page);
    await page.locator('.rail-top [data-tab="ai"]').focus();
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.tab), "jobs");
    await page.keyboard.press("Enter");
    await cyclePanelVisibility(page, 2);
    assert.deepEqual(await activeStudioPage(page), { tab: "jobs", focused: true, visible: true });
    await page.keyboard.press("Shift+Tab");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.tab), "ai");
    await page.keyboard.press("Enter");
    await settle(page);
    assert.deepEqual(await activeStudioPage(page), { tab: "ai", focused: true, visible: true });
    assert.deepEqual(await saved(page), original);
  });
}

test("resident studio honors the first project picker click that commits a rename", async (t) => {
  const page = await openPage(t);
  await page.locator("#project-name").fill("现在打开最近工程");
  await oldAction(page, "projects").click();
  await page.waitForFunction(() => __mainHost.current().name === "现在打开最近工程");
  assert.equal(await page.locator("#plan-dialog[open]").count(), 1);
});

test("resident studio never commits an old rename to a replacement with the same id", async (t) => {
  const page = await openPage(t);
  const original = await saved(page);
  const name = page.locator("#project-name");
  await name.fill("previous native editor");
  const previous = await name.elementHandle();
  await page.locator("#project-input").setInputFiles({
    name: "replacement.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ ...seed, name: "Replacement" })),
  });
  await page.waitForFunction(() => document.querySelector("#project-name")?.value === "Replacement");
  assert.equal(await previous.evaluate((el) => el.isConnected), false);
  await cyclePanelVisibility(page);
  const restored = await waitSaved(page);
  assert.equal(restored.id, original.id);
  assert.equal(restored.name, "Replacement");
  assert.equal(await name.inputValue(), "Replacement");
  assert.equal(await name.evaluate((el) => el === document.activeElement), false);
});

async function holdProjectDialogRead(page, action) {
  await page.evaluate((key) => {
    const call = window.codeshellPanel.call;
    window.codeshellPanel.call = async (method, args) => {
      if (method !== "media.document.get" || args.key !== key) return call(method, args);
      window.codeshellPanel.call = call;
      const response = await call(method, args);
      await new Promise((resolve) => { window.__releaseDialogRead = resolve; });
      return response;
    };
  }, action === "projects" ? "video-studio-recent-v2" : "video-studio-upgrade-backups");
  await oldAction(page, action).first().click();
  await page.waitForFunction(() => !!window.__releaseDialogRead);
}

for (const action of ["projects", "versions"]) {
  test(`a delayed ${action} read cannot replace an active plan draft after resume`, async (t) => {
    const page = await openPage(t);
    await production(page);
    await holdProjectDialogRead(page, action);
    await oldAction(page, "paste-plan").click();
    const input = page.locator("#plan-json");
    const text = '{"title": "还在编辑"';
    await input.fill(text);
    await input.evaluate((el) => el.setSelectionRange(2, 7, "backward"));
    const editor = await input.elementHandle();
    await cyclePanelVisibility(page);
    await page.evaluate(() => window.__releaseDialogRead());
    await settle(page);
    assert.equal(await page.locator("#plan-dialog[open] h2").textContent(), "导入剪辑方案");
    assert.deepEqual(await editor.evaluate((el) => [
      el === document.activeElement, el.value, el.selectionStart, el.selectionEnd, el.selectionDirection,
    ]), [true, text, 2, 7, "backward"]);
  });
}

test("closing newer history cancels a delayed recent projects dialog but permits retry", async (t) => {
  const page = await openPage(t);
  await holdProjectDialogRead(page, "projects");
  await oldAction(page, "versions").first().click();
  const dialog = page.locator("#plan-dialog[open]");
  await dialog.getByRole("heading", { name: "工程历史版本" }).waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.evaluate(() => window.__releaseDialogRead());
  await settle(page);
  assert.equal(await dialog.count(), 0);
  await oldAction(page, "projects").click();
  await dialog.getByRole("heading", { name: "最近工程" }).waitFor();
});

test("a delayed recent projects read cannot reopen over a same-id replacement", async (t) => {
  const page = await openPage(t);
  await holdProjectDialogRead(page, "projects");
  await page.locator("#project-input").setInputFiles({
    name: "replacement.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ ...seed, name: "新工程" })),
  });
  await page.waitForFunction(() => document.querySelector("#project-name")?.value === "新工程");
  const current = await waitSaved(page);
  assert.equal(current.id, seed.id);
  await page.evaluate(() => window.__releaseDialogRead());
  await settle(page);
  assert.equal(await page.locator("#plan-dialog[open]").count(), 0);
  assert.deepEqual(await saved(page), current);
});

test("resident studio keeps a live plan import dialog across tab and host visibility changes", async (t) => {
  const page = await openPage(t);
  const original = await saved(page);
  await production(page);
  await oldAction(page, "paste-plan").click();
  const input = page.locator("#plan-json");
  const text = '{"title": "正在编辑"';
  await input.fill(text);
  const editor = await input.elementHandle();
  await cyclePanelVisibility(page, 3);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  assert.equal(await page.locator("#plan-dialog[open]").count(), 1);
  assert.equal(await editor.evaluate((el) => el.isConnected && el === document.activeElement), true);
  assert.equal(await input.inputValue(), text);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#plan-dialog[open]").count(), 0);
  assert.deepEqual(await saved(page), original);
});

test("resident studio keeps prompt focus and selection across resume", async (t) => {
  const page = await openPage(t);
  await production(page);
  const input = page.locator("#ai-prompt");
  await input.fill("第一个片段\n下一段");
  await input.evaluate((el) => el.setSelectionRange(1, 3, "backward"));
  const editor = await input.elementHandle();
  await cyclePanelVisibility(page, 3);
  assert.deepEqual(await editor.evaluate((el) => [
    el.isConnected, document.activeElement === el, el.selectionStart, el.selectionEnd, el.selectionDirection,
  ]), [true, true, 1, 3, "backward"]);
  await page.keyboard.insertText("二个");
  assert.equal(await input.inputValue(), "第二个片段\n下一段");
});

test("resident studio confirms discarding unsaved AI instructions when creating an empty project", async (t) => {
  const page = await openPage(t);
  const original = await saved(page);
  await production(page);
  const input = page.locator("#ai-prompt");
  await input.fill("还未提交的剪辑要求");
  await oldAction(page, "new").click();
  const dialog = page.locator("#plan-dialog[open]");
  assert.equal(await dialog.count(), 1);
  assert.match(await dialog.textContent(), /AI.*不会.*归档/);
  await cyclePanelVisibility(page);
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  assert.deepEqual(await saved(page), original);
  assert.equal(await input.inputValue(), "还未提交的剪辑要求");
  await oldAction(page, "new").click();
  await dialog.getByRole("button", { name: "仍然新建", exact: true }).click();
  await page.waitForFunction((id) => __mainHost.current().id !== id, original.id);
  await waitSaved(page);
  await production(page);
  assert.equal(await input.inputValue(), "");
});

test("resident studio preserves the narration editor on return and offers to keep an unsaved script", async (t) => {
  const page = await openPage(t, { seed: narrationSeed("resident-narration") });
  await production(page);
  const original = await saved(page);
  const input = page.locator("#narration-script");
  await input.fill("保留这段尚未保存的文稿");
  await input.evaluate((el) => el.setSelectionRange(0, 4));
  const live = await input.elementHandle();
  await cyclePanelVisibility(page);
  assert.equal(await live.evaluate((el) => el.isConnected && el === document.activeElement), true);
  await page.keyboard.insertText("继续编辑");
  await oldAction(page, "new").click();
  const dialog = page.locator("#plan-dialog[open]");
  assert.match(await dialog.textContent(), /尚未保存的口播文稿/);
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(await input.inputValue(), "继续编辑尚未保存的文稿");
  assert.deepEqual(await saved(page), original);
});

test("resident studio lets a keyboard user cancel opening a recent project without losing AI instructions", async (t) => {
  const page = await openPage(t, {
    seed: { ...seed, name: "很长的旧工程名".repeat(18) },
    viewport: { width: 390, height: 760 },
  });
  const first = await saved(page);
  await oldAction(page, "new").click();
  await page.waitForFunction((id) => __mainHost.current().id !== id, first.id);
  const current = await waitSaved(page);
  await production(page);
  const prompt = page.locator("#ai-prompt");
  await prompt.fill("先保留原声，再调整开场");
  await oldAction(page, "projects").click();
  const recent = page.locator("#plan-dialog[open] .recent-project");
  await holdProjectRead(page, current);
  await recent.press("Enter");
  const dialog = page.locator("#project-switch-dialog[open]");
  assert.match(await dialog.innerText(), /AI.*不会.*归档/);
  assert.equal(await dialog.locator("bdi").textContent(), first.name);
  await page.evaluate(() => window.__finishProjectRead());
  await cyclePanelVisibility(page, 3);
  assert.equal(await dialog.count(), 1, "A late JSON read must not stack another confirmation");
  assert.equal(await page.locator("#project-input").inputValue(), "");
  assert.deepEqual(await saved(page), current);
  assert.equal(await page.locator(":focus").innerText(), "取消");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  assert.equal(await recent.evaluate((el) => el === document.activeElement), true);
  await page.keyboard.press("Escape");
  assert.equal(await prompt.inputValue(), "先保留原声，再调整开场");
  assert.deepEqual(await saved(page), current);
  await oldAction(page, "projects").click();
  await recent.press("Enter");
  await page.evaluate(() => __mainHost.fail(true));
  await dialog.getByRole("button", { name: "仍然切换" }).click();
  const error = page.locator('#plan-dialog [role="alert"]');
  await error.waitFor();
  assert.match(await error.innerText(), /保存失败/);
  assert.equal(await recent.evaluate((el) => el === document.activeElement), true);
  assert.equal(await prompt.inputValue(), "先保留原声，再调整开场");
  assert.deepEqual(await saved(page), current);
  await page.evaluate(() => __mainHost.fail(false));
  await page.keyboard.press("Enter");
  await dialog.getByRole("button", { name: "仍然切换" }).click();
  await page.waitForFunction((id) => __mainHost.current().id === id, first.id);
  assert.deepEqual(await waitSaved(page), first);
});

test("resident studio retains a narration draft until the user confirms a valid CLI handoff", async (t) => {
  const { initial, file } = await cliExchangeProject();
  const page = await openPage(t, {
    seed: { ...narrationSeed("handoff-draft"), name: "本地口播工程".repeat(20) },
    viewport: { width: 390, height: 760 },
  });
  const original = await saved(page);
  await production(page);
  const script = page.locator("#narration-script");
  await script.fill("这版还在修改，请保留");
  await oldAction(page, "projects").click();
  await (await chooseProjectJSON(page)).setFiles({
    name: "bad.json", mimeType: "application/json", buffer: Buffer.from("{"),
  });
  await page.locator('#plan-dialog [role="alert"]').waitFor();
  await cyclePanelVisibility(page);
  const open = oldAction(page, "open-project");
  assert.equal(await open.evaluate((el) => el === document.activeElement), true);
  await (await chooseProjectJSON(page)).setFiles(file);
  const dialog = page.locator("#project-switch-dialog[open]");
  assert.match(await dialog.innerText(), /尚未保存的口播文稿/);
  assert.equal(await dialog.locator("[data-project-file]").textContent(), "to-panel.json");
  assert.ok((await dialog.innerText()).includes(initial.id));
  assert.deepEqual(await saved(page), original);
  await cyclePanelVisibility(page);
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "detached" });
  assert.equal(await open.evaluate((el) => el === document.activeElement), true);
  assert.equal(await script.inputValue(), "这版还在修改，请保留");
  assert.deepEqual(await saved(page), original);
  await (await chooseProjectJSON(page)).setFiles(file);
  await dialog.getByRole("button", { name: "仍然切换" }).click();
  await page.waitForFunction((id) => __mainHost.current().id === id, initial.id);
  assert.deepEqual(await waitSaved(page), JSON.parse(await readFile(file, "utf8")));
});

test("narrow studio keeps project controls visible before scrolling and opens CLI JSON above a long archive", async (t) => {
  const { file, initial } = await cliExchangeProject();
  const page = await openPage(t, {
    viewport: { width: 320, height: 640 },
    records: { "video-studio-current": null },
    fullNativeAccess: true,
  });
  const name = page.locator("#project-name");
  const open = oldAction(page, "projects");
  const create = oldAction(page, "new");
  // Playwright normally scrolls before a click, masking an off-screen shortcut.
  const inView = (control) => control.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.left >= 0 && box.right <= innerWidth &&
      box.top >= 0 && box.bottom <= innerHeight &&
      el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
  });
  for (const width of [320, 360, 390, 420]) {
    await page.setViewportSize({ width, height: 640 });
    await settle(page);
    for (const control of [name, open, create, page.locator("#save-state"), oldAction(page, "export")])
      assert.ok(await inView(control), `${width}px: ${control} should be reachable immediately`);
    assert.equal(await open.innerText(), "打开工程");
    assert.equal((await create.innerText()).trim(), "新建工程");
  }
  await page.setViewportSize({ width: 320, height: 640 });
  const first = await saved(page);
  for (let i = 1; i <= 5; i++) {
    const current = await saved(page);
    await name.fill(`本地工程 ${i} · 编辑中的长标题和片尾管理`);
    await name.press("Tab");
    assert.equal(await open.evaluate((el) => document.activeElement === el), true);
    await page.keyboard.press("Tab");
    assert.equal(await create.evaluate((el) => document.activeElement === el), true);
    await page.keyboard.press("Enter");
    await page.waitForFunction((id) => __mainHost.current().id !== id, current.id);
    await waitSaved(page);
  }
  await open.click();
  const recent = page.locator("#plan-dialog[open] .recent-projects");
  assert.equal(await page.locator("#plan-dialog[open] h2 .count-badge").innerText(), "5");
  assert.equal(await recent.locator("[data-project]").count(), 5);
  assert.ok(await recent.evaluate((el) => el.scrollHeight > el.clientHeight));
  await recent.getByRole("button", { name: /本地工程 1/ }).click();
  await page.waitForFunction((id) => __mainHost.current().id === id, first.id);
  assert.match((await waitSaved(page)).name, /本地工程 1/);
  await open.click();
  const dialog = page.locator("#plan-dialog[open]");
  assert.ok(await inView(dialog.locator("summary")));
  await dialog.locator("summary").press("Enter");
  for (const command of ["download-current-project", "open-project"])
    assert.ok(await inView(oldAction(page, command)));
  await (await chooseProjectJSON(page)).setFiles(file);
  await page.waitForFunction((id) => __mainHost.current().id === id, initial.id);
  assert.deepEqual(await waitSaved(page), JSON.parse(await readFile(file, "utf8")));
  assert.ok(await inView(open));
});

test("resident studio exposes import directly for an empty 390px project on open and on return", async (t) => {
  const page = await openPage(t, {
    viewport: { width: 390, height: 844 },
    records: { "video-studio-current": null },
  });
  const button = page.locator('.library-panel [data-action="import"]');
  const original = await saved(page);
  assert.equal(original.name, "未命名项目");
  assert.deepEqual(original.assets, []);
  assert.equal(await button.isVisible(), true);
  await page.reload();
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  assert.deepEqual(await waitSaved(page), original);
  assert.equal(await button.isVisible(), true);
  await page.locator('button[data-narrow-panel="viewer"]').click();
  await cyclePanelVisibility(page);
  assert.equal(await button.isVisible(), false, "An explicit panel choice survives resume");
  await oldAction(page, "new").click();
  await page.waitForFunction((id) => __mainHost.current().id !== id, original.id);
  await settle(page);
  assert.equal(await button.isVisible(), true);
  assert.equal(await page.locator('.library-panel [data-action="demo"]').isVisible(), true);
});

test("新建工程 is labeled, opens at once when safe and asks in the page before leaving unsaved work", async (t) => {
  const page = await openPage(t);
  const create = oldAction(page, "new");
  assert.equal((await create.innerText()).trim(), "新建工程");
  assert.match(await create.getAttribute("title"), /新建工程/);
  const original = await saved(page);
  const dialogs = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  await page.evaluate(() => window.__mainHost.fail(true));
  await page.locator("#project-name").fill("还没保存的名字");
  await page.locator("#project-name").press("Tab");
  await page.waitForFunction(
    () => document.querySelector("#save-state")?.textContent === "保存失败",
  );
  await create.click();
  const confirm = page.locator("#plan-dialog[open]");
  await confirm.waitFor();
  assert.match(await confirm.textContent(), /未保存的修改/);
  assert.equal(
    await page.locator(`#${await confirm.getAttribute("aria-labelledby")}`).textContent(),
    "新建工程？",
  );
  assert.equal(
    await confirm
      .getByRole("button", { name: "取消", exact: true })
      .evaluate((node) => node === document.activeElement),
    true,
    "The safe choice has focus",
  );
  await confirm.getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(await page.locator("#plan-dialog[open]").count(), 0);
  assert.equal(await page.locator("#project-name").inputValue(), "还没保存的名字");
  assert.equal((await saved(page)).id, original.id);
  await page.evaluate(() => window.__mainHost.fail(false));
  await create.click();
  await confirm.getByRole("button", { name: "仍然新建", exact: true }).click();
  await page.waitForFunction((id) => window.__mainHost.current().id !== id, original.id);
  const next = await waitSaved(page);
  assert.equal(next.name, "未命名项目");
  assert.equal(await page.locator("#plan-dialog[open]").count(), 0);
  // A saved project with no running work opens the next one without asking.
  await create.click();
  await page.waitForFunction((id) => window.__mainHost.current().id !== id, next.id);
  assert.equal(await page.locator("#plan-dialog[open]").count(), 0);
  assert.deepEqual(dialogs, [], "No browser confirm dialog is used");
});

test("a new project's sequence takes the project name given at creation, existing sequences keep theirs", async (t) => {
  const page = await openPage(t);
  await page.locator("#project-name").fill("已有工程改名");
  await page.locator("#project-name").press("Tab");
  let doc = await waitSaved(page);
  assert.equal(doc.name, "已有工程改名");
  assert.equal(doc.sequences[0].name, "旧工程迁移测试", "An existing sequence keeps its name");
  await oldAction(page, "new").click();
  await page.waitForFunction((id) => window.__mainHost.current().id !== id, doc.id);
  doc = await waitSaved(page);
  assert.equal(doc.sequences[0].name, "未命名项目");
  await page.locator("#project-name").fill("周末探店");
  await page.locator("#project-name").press("Tab");
  await page.waitForFunction(() => window.__mainHost.current().name === "周末探店");
  doc = await waitSaved(page);
  assert.equal(doc.sequences[0].name, "周末探店");
  assert.equal(
    await page.locator("[data-ew-sequence] option:checked").textContent(),
    "周末探店",
  );
  await clickEditorAction(page, "rectangle");
  await waitSaved(page);
  await page.locator("#project-name").fill("加入画面后再改名");
  await page.locator("#project-name").press("Tab");
  await page.waitForFunction(() => window.__mainHost.current().name === "加入画面后再改名");
  doc = await waitSaved(page);
  assert.equal(doc.sequences[0].name, "周末探店", "Once edited, the sequence name is its own");
});

test("leaving a project clears its 口播 analysis and old notices", async (t) => {
  const audio = await readFile(new URL("./fixtures/static-tone.wav", import.meta.url));
  const voiceId = `asset-${createHash("sha256").update(audio).digest("hex")}`;
  const talk = 10 * T + 1234;
  const page = await openPage(t, {
    seed: {
      ...realMediaSeed,
      id: "spoken-leaving",
      name: "离开前的口播",
      assets: [
        ...realMediaSeed.assets,
        { id: "voice", name: "口播.wav", kind: "audio", duration: talk, resourceId: voiceId },
      ],
      sequences: [
        {
          ...realMediaSeed.sequences[0],
          tracks: [...realMediaSeed.sequences[0].tracks, track("a1", "audio", "口播")],
          clips: [
            ...realMediaSeed.sequences[0].clips,
            { ...picture("voice-clip", "a1", 0, talk), assetId: "voice" },
          ],
        },
      ],
    },
    fullNativeAccess: true,
    holdNativeStart: true,
    mediaMetadata: {
      [voiceId]: {
        id: voiceId,
        sha256: voiceId.slice(6),
        bytes: audio.length,
        mimeType: "audio/wav",
        name: "口播.wav",
        createdAt: 1,
      },
    },
    mediaResources: { [voiceId]: { mimeType: "audio/wav", bytes: audio } },
    records: {
      [`video-studio-prepared-${voiceId}`]: [
        {
          revision: 1,
          updatedAt: 1,
          label: "准备完成",
          data: { assetId: voiceId, silence: { intervals: [{ start: 2, end: 4 }] } },
        },
      ],
    },
  });
  await page.waitForFunction(() =>
    // It reads its saved task bindings once the media service reports itself available.
    window.__mainHost.calls.some(
      (call) => call.method === "media.document.get" && call.args.key === "video-studio-production",
    ),
  );
  const before = await saved(page);
  await page.locator('#studio .rail [data-tab="spoken"]').click();
  const panel = page.locator("#studio .library-panel");
  await panel.getByRole("button", { name: "读取已有结果", exact: true }).click();
  await panel.locator(".spoken-candidate").first().waitFor();
  assert.match(await panel.textContent(), /尚无文稿/);
  await oldAction(page, "new").click();
  await page.waitForFunction((id) => window.__mainHost.current().id !== id, before.id);
  await waitSaved(page);
  await settle(page);
  const text = await panel.textContent();
  assert.doesNotMatch(text, /尚无文稿|工程已更新|长停顿/);
  assert.equal(await panel.locator(".spoken-candidate").count(), 0);

  const toast = page.locator("#toast");
  await page.locator('#studio .rail [data-tab="media"]').click();
  await page.locator('#studio [data-action="demo"]:visible').first().click();
  await page.waitForFunction(() => document.querySelector("#toast.visible")?.textContent);
  const demoId = (await waitSaved(page)).id;
  await oldAction(page, "new").click();
  await page.waitForFunction((id) => window.__mainHost.current().id !== id, demoId);
  assert.equal(await toast.textContent(), "", "A notice about the old project leaves with it");
  assert.equal(await toast.evaluate((node) => node.classList.contains("visible")), false);
  await page.locator('#studio [data-action="demo"]:visible').first().click();
  await page.waitForFunction(() => document.querySelector("#toast.visible")?.textContent);
  await page.waitForFunction(() => !document.querySelector("#toast.visible"), undefined, {
    timeout: 8000,
  });
  await page.waitForFunction(() => document.querySelector("#toast").textContent === "", undefined, {
    timeout: 2000,
  });
  page.spokenNoticeCompleted = true;
});

test("disabled production buttons say why instead of staying silent", async (t) => {
  const page = await openPage(t);
  const reason = (name) =>
    page.locator(`#studio [data-action="${name}"]`).first().evaluate((node) => ({
      disabled: node.disabled || node.getAttribute("aria-disabled") === "true",
      title: node.getAttribute("title") ?? "",
    }));
  const announced = (name) =>
    page.locator(`#studio [data-action="${name}"]`).first().evaluate((node) => ({
      focusable: !node.disabled,
      ariaDisabled: node.getAttribute("aria-disabled"),
      description: document.getElementById(node.getAttribute("aria-describedby") ?? "")
        ?.textContent,
    }));
  await production(page, "ai");
  for (const name of ["ask-draft", "initialize-video"]) {
    const value = await reason(name);
    assert.equal(value.disabled, true, name);
    assert.match(value.title, /CodeShell 桌面/, name);
  }
  const draft = await announced("ask-draft");
  assert.equal(draft.focusable, true);
  assert.equal(draft.ariaDisabled, "true");
  assert.match(draft.description, /CodeShell 桌面/);
  assert.equal((await reason("quick-plan")).disabled, false);
  assert.equal((await reason("quick-plan")).title, "", "An enabled button needs no reason");
  const before = await saved(page);
  await oldAction(page, "new").click();
  await page.waitForFunction((id) => window.__mainHost.current().id !== id, before.id);
  await waitSaved(page);
  assert.deepEqual(await reason("quick-plan"), {
    disabled: true,
    title: "主画面轨上还没有片段，先把素材加入时间轴",
  });
  assert.deepEqual(await reason("export"), {
    disabled: true,
    title: "时间轴上还没有片段，先加入素材再导出",
  });
  assert.deepEqual(await announced("export"), {
    focusable: true,
    ariaDisabled: "true",
    description: "时间轴上还没有片段，先加入素材再导出",
  });
  await oldAction(page, "export").focus();
  await page.keyboard.press("Enter");
  await settle(page);
  assert.equal(await page.locator("dialog[open]").count(), 0, "Unavailable export does nothing");
  assert.equal(await page.locator("#toast.visible").count(), 0);
  await production(page, "spoken");
  for (const name of ["spoken-prepare", "spoken-analyze"]) {
    const value = await reason(name).catch(() => null);
    if (!value) continue;
    assert.equal(value.disabled, true, name);
    assert.match(value.title, /先把口播素材加入时间轴/, name);
  }
  const undo = await reason("spoken-undo");
  if (undo.disabled) assert.equal(undo.title, "没有可撤销的编辑");
});

test("新建工程 waits for an import in progress and offers only 知道了", async (t) => {
  const page = await openPage(t);
  const before = await saved(page);
  await page.evaluate(() => (window.__holdContext = true));
  await page
    .locator("#media-input")
    .setInputFiles(fileURLToPath(new URL("./fixtures/static-tone.wav", import.meta.url)));
  await page.waitForFunction(() => typeof window.__releaseContext === "function");
  await oldAction(page, "new").click();
  const dialog = page.locator("#plan-dialog[open]");
  await dialog.waitFor();
  assert.match(await dialog.textContent(), /素材正在导入/);
  assert.equal(await dialog.getByRole("button", { name: "仍然新建" }).count(), 0);
  const ok = dialog.getByRole("button", { name: "知道了", exact: true });
  assert.equal(await ok.evaluate((node) => node === document.activeElement), true);
  const labelledBy = await dialog.getAttribute("aria-labelledby");
  assert.equal(await page.locator(`#${labelledBy}`).evaluate((node) => node.tagName), "H2");
  await ok.click();
  assert.equal(await page.locator("#plan-dialog[open]").count(), 0);
  assert.equal((await saved(page)).id, before.id);
  await page.evaluate(() => {
    window.__holdContext = false;
    window.__releaseContext();
  });
});

test("main exposes persistent upgrade backups, exports exact old JSON and restores after normal history expires", async (t) => {
  const page = await openPage(t);
  await clickEditorAction(page, "rectangle");
  const edited = await waitSaved(page);
  await page.evaluate(async () => {
    const host = window.__mainHost;
    for (let i = 0; i < 23; i++) {
      const latest = host.records()["video-studio-current"][0];
      await window.codeshellPanel.call("media.document.set", {
        key: "video-studio-current",
        data: latest.data,
        baseRevision: latest.revision,
        label: "后续持久保存",
      });
    }
  });
  await page.reload();
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  await production(page);
  await oldAction(page, "versions").first().click();
  assert.equal(await page.locator('[data-version="1"]').count(), 0);
  if (process.env.VIDEO_STUDIO_BACKUP_SCREENSHOT)
    await page.locator("#plan-dialog").screenshot({ path: process.env.VIDEO_STUDIO_BACKUP_SCREENSHOT });
  const exportButton = page.getByRole("button", { name: "导出原格式", exact: true });
  const downloading = page.waitForEvent("download");
  await exportButton.click();
  const exported = await downloading;
  assert.deepEqual(JSON.parse(await readFile(await exported.path(), "utf8")), seed);
  assert.match(exported.suggestedFilename(), /before-upgrade\.video-project\.json$/);
  assert.deepEqual(await saved(page), edited);
  await page.getByRole("button", { name: "恢复为当前工程", exact: true }).click();
  await page.waitForFunction(() =>
    document.querySelector("#toast").textContent.includes("已从升级前备份恢复工程"),
  );
  const restored = await saved(page);
  assert.equal(restored.schemaVersion, 2);
  assert.equal(restored.id, seed.id);
  assert.equal(
    restored.sequences.flatMap((sequence) => sequence.clips).some((clip) => clip.kind === "shape"),
    false,
  );
  const archived = await page.evaluate(() => {
    const records = window.__mainHost.records(),
      index = records["video-studio-recent-v2"][0].data;
    return records[index.entries[0].snapshotKey][0].data.data;
  });
  assert.deepEqual(archived, edited, "current edits are archived before old data is restored");
  await page.reload();
  await page.locator("#editor-workspace").waitFor({ state: "visible" });
  assert.deepEqual(await saved(page), restored);
});

test("main backup restore write failure retains current edits and permits an explicit retry", async (t) => {
  const page = await openPage(t);
  await clickEditorAction(page, "ellipse");
  const edited = await waitSaved(page);
  await production(page);
  await oldAction(page, "versions").first().click();
  await page.evaluate(() => window.__mainHost.fail(true));
  await page.getByRole("button", { name: "恢复为当前工程", exact: true }).click();
  await page.waitForFunction(() =>
    document.querySelector("#toast").textContent.includes("模拟磁盘保存失败"),
  );
  assert.deepEqual(await saved(page), edited);
  await page.evaluate(() => window.__mainHost.fail(false));
  await page.getByRole("button", { name: "恢复为当前工程", exact: true }).click();
  await page.waitForFunction(() =>
    document.querySelector("#toast").textContent.includes("已从升级前备份恢复工程"),
  );
  assert.equal(
    (await saved(page)).sequences
      .flatMap((sequence) => sequence.clips)
      .some((clip) => clip.kind === "shape"),
    false,
  );
});

test("closing the history dialog while backup bytes are loading prevents a late restore", async (t) => {
  const page = await openPage(t);
  await clickEditorAction(page, "rectangle");
  const edited = await waitSaved(page);
  await production(page);
  await oldAction(page, "versions").first().click();
  await page.evaluate(() => {
    const call = window.codeshellPanel.call;
    window.codeshellPanel.call = async (method, args) => {
      if (method === "media.document.get" && args.key.startsWith("video-studio-legacy-"))
        await new Promise((resolve) => (window.__releaseBackup = resolve));
      return call(method, args);
    };
  });
  await page.getByRole("button", { name: "恢复为当前工程", exact: true }).click();
  await page.waitForFunction(() => !!window.__releaseBackup);
  await page.locator('#plan-dialog [data-action="close-dialog"]').click();
  await page.evaluate(() => window.__releaseBackup());
  await page.waitForFunction(() =>
    document.querySelector("#toast").textContent.includes("窗口已变化"),
  );
  assert.deepEqual(await saved(page), edited);
});

test("late production initialization keeps an already opened history recovery dialog", async (t) => {
  const page = await openPage(t, { fullNativeAccess: true, holdProductionInitialize: true });
  await page.waitForFunction(() => !!window.__releaseProductionInitialize);
  await oldAction(page, "versions").first().click();
  const dialog = page.locator("#plan-dialog[open]");
  await dialog.getByRole("button", { name: "恢复为当前工程", exact: true }).waitFor();
  await page.evaluate(() => {
    window.__historyDialog = document.querySelector("#plan-dialog");
    window.__releaseProductionInitialize();
  });
  await page.waitForFunction(() => window.__productionTaskLists >= 1);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  assert.equal(
    await page.evaluate(
      () => window.__historyDialog === document.querySelector("#plan-dialog") && window.__historyDialog.open,
    ),
    true,
  );
  const downloading = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "导出原格式", exact: true }).click();
  assert.deepEqual(JSON.parse(await readFile(await (await downloading).path(), "utf8")), seed);
  await dialog.getByRole("button", { name: "恢复为当前工程", exact: true }).click();
  await page.waitForFunction(() =>
    document.querySelector("#toast").textContent.includes("已从升级前备份恢复工程"),
  );
});

test("cloud recording survives editor save failure and reopening, then attaches once through native inspection", async (t) => {
  const path = resolve(directory, "recording-main.wav");
  await promisify(execFile)("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-af",
    "atrim=end_sample=10003",
    "-c:a",
    "pcm_s16le",
    path,
  ]);
  const bytes = await readFile(path);
  const asset = {
    id: `asset-${createHash("sha256").update(bytes).digest("hex")}`,
    name: "recording.wav",
    mimeType: "audio/wav",
    bytes: bytes.length,
    createdAt: 1,
  };
  const page = await openPage(t, {
    holdProductionInitialize: true,
    hostRecording: { asset, base64: bytes.toString("base64"), durationSeconds: 10003 / 48000 },
    mediaResources: { [asset.id]: { mimeType: asset.mimeType, bytes } },
  });
  await production(page, "recording");
  assert.equal(await page.locator("#recording-mode").count(), 0);
  await oldAction(page, "rec-host-start").click();
  const row = page.locator(`[data-recording-resource="${asset.id}"]`);
  await row.waitFor();
  await page.evaluate(() => window.__mainHost.fail(true));
  await row.getByRole("button", { name: "保存到素材库", exact: true }).click();
  await page.waitForFunction(() => !!window.__releaseProductionInitialize);
  assert.equal((await saved(page)).assets.some((a) => a.resourceId === asset.id), false);
  await page.evaluate(() => window.__releaseProductionInitialize());
  await page
    .getByRole("alert")
    .filter({ hasText: "模拟磁盘保存失败" })
    .waitFor()
    .catch(async (e) => {
      throw Error(`${e.message}\n${await page.locator("body").innerText()}`);
    });
  assert.equal(
    (await saved(page)).assets.some((a) => a.resourceId === asset.id),
    false,
  );
  await row.getByRole("button", { name: "打开／下载音频", exact: true }).click();
  assert.equal(
    await page.evaluate(
      () => window.__mainHost.calls.filter((c) => c.method === "resources.open").length,
    ),
    1,
  );
  await page.reload();
  await waitSaved(page);
  await production(page, "recording");
  await oldAction(page, "rec-host-refresh").click();
  await row.waitFor();
  await page.locator("#host-recording-name").fill("保留的本人录音");
  await row.getByRole("button", { name: "保存到素材库", exact: true }).click();
  await page.waitForFunction(() => !!window.__releaseProductionInitialize);
  await page.evaluate(() => window.__releaseProductionInitialize());
  await page.waitForFunction(
    (id) => window.__mainHost.current().assets.some((a) => a.resourceId === id),
    asset.id,
  );
  await page.getByText("录音已加入本工程素材库。", { exact: true }).waitFor();
  await row.getByRole("button", { name: "保存到素材库", exact: true }).click();
  await page.getByText("录音已加入本工程素材库。", { exact: true }).waitFor();
  assert.equal((await saved(page)).assets.filter((a) => a.resourceId === asset.id).length, 1);
  assert.equal((await saved(page)).assets.find((a) => a.resourceId === asset.id).duration, 50015);
  assert.equal(
    (await saved(page)).assets.find((a) => a.resourceId === asset.id).name,
    "保留的本人录音",
  );
  assert.equal(
    await page.evaluate(
      () =>
        window.__mainHost.calls.filter(
          (c) => c.method === "resources.recordAudio" || c.method.startsWith("resources.upload."),
        ).length,
    ),
    0,
  );
  await returnEditor(page);
  await page.reload();
  await waitSaved(page);
  assert.equal((await saved(page)).assets.filter((a) => a.resourceId === asset.id).length, 1);
  assert.equal((await saved(page)).assets.find((a) => a.resourceId === asset.id).duration, 50015);
});

test("cloud camera records a durable video and publishes real checked media into editor once", async (t) => {
  const path = resolve(directory, "camera-main.webm");
  await promisify(execFile)("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x240:rate=29:duration=1.03",
    "-c:v",
    "libvpx",
    "-an",
    path,
  ]);
  const { stdout } = await promisify(execFile)("ffprobe", [
    "-v",
    "error",
    "-show_streams",
    "-show_format",
    "-of",
    "json",
    path,
  ]);
  const probe = JSON.parse(stdout),
    stream = probe.streams.find((s) => s.codec_type === "video");
  const inspection = {
    kind: "video",
    durationSeconds: Number(probe.format.duration),
    hasAudio: false,
    video: { width: stream.width, height: stream.height },
  };
  const bytes = await readFile(path);
  const asset = {
    id: `asset-${createHash("sha256").update(bytes).digest("hex")}`,
    name: "camera.webm",
    mimeType: "video/webm",
    bytes: bytes.length,
    createdAt: 1,
  };
  const page = await openPage(t, {
    hostRecording: {
      asset,
      base64: bytes.toString("base64"),
      inspection,
      videoCapabilities: {
        camera: true,
        screen: false,
        microphone: true,
        systemAudio: false,
        maxDurationSeconds: 1200,
        maxBytes: 200 * 1024 * 1024,
      },
    },
    mediaResources: { [asset.id]: { mimeType: asset.mimeType, bytes } },
  });
  await production(page, "recording");
  assert.equal(await oldAction(page, "rec-host-mode:screen").count(), 0);
  await oldAction(page, "rec-host-mode:camera").click();
  await oldAction(page, "rec-host-start").click();
  const row = page.locator(`[data-recording-resource="${asset.id}"]`);
  await row.waitFor();
  assert.equal(
    (await saved(page)).assets.some((a) => a.resourceId === asset.id),
    false,
  );
  await row.getByRole("button", { name: "保存到素材库", exact: true }).click();
  await page.getByText("视频已加入本工程素材库。", { exact: true }).waitFor();
  const imported = (await saved(page)).assets.find((a) => a.resourceId === asset.id);
  assert.equal(imported.kind, "video");
  assert.equal(imported.width, 320);
  assert.equal(imported.height, 240);
  const exactDuration = Math.round(inspection.durationSeconds * 240000);
  assert.notEqual(exactDuration % 8000, 0, "the real captured video must exercise a duration outside the old frame grid");
  assert.equal(imported.duration, exactDuration);
  await row.getByRole("button", { name: "保存到素材库", exact: true }).click();
  await page.getByText("视频已加入本工程素材库。", { exact: true }).waitFor();
  assert.equal((await saved(page)).assets.filter((a) => a.resourceId === asset.id).length, 1);
  assert.equal(
    await page.evaluate(
      () => window.__mainHost.calls.filter((c) => c.method === "resources.recordVideo").length,
    ),
    1,
  );
  await returnEditor(page);
  await page.reload();
  await waitSaved(page);
  assert.equal((await saved(page)).assets.filter((a) => a.resourceId === asset.id).length, 1);
  assert.equal((await saved(page)).assets.find((a) => a.resourceId === asset.id).duration, exactDuration);
});

test("a device without capture support recovers and attaches an existing real project video", async (t) => {
  const path = resolve(directory, "recovered-video-main.webm");
  await promisify(execFile)("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
    "testsrc2=size=320x240:rate=30:duration=1", "-c:v", "libvpx", "-an", path,
  ]);
  const { stdout } = await promisify(execFile)("ffprobe", [
    "-v", "error", "-show_streams", "-show_format", "-of", "json", path,
  ]);
  const probe = JSON.parse(stdout),
    stream = probe.streams.find((s) => s.codec_type === "video"),
    bytes = await readFile(path);
  const asset = {
    id: `asset-${createHash("sha256").update(bytes).digest("hex")}`,
    name: "saved-on-another-device.webm",
    mimeType: "video/webm",
    bytes: bytes.length,
    createdAt: 1,
  };
  const page = await openPage(t, {
    hostRecording: {
      asset,
      base64: bytes.toString("base64"),
      inspection: {
        kind: "video",
        durationSeconds: Number(probe.format.duration),
        hasAudio: false,
        video: { width: stream.width, height: stream.height },
      },
      videoCaptureAvailable: false,
      videoCapabilities: {
        camera: false,
        screen: false,
        microphone: false,
        systemAudio: false,
        maxDurationSeconds: 1200,
        maxBytes: 200 * 1024 * 1024,
      },
    },
    mediaResources: { [asset.id]: { mimeType: asset.mimeType, bytes } },
  });
  await page.evaluate((asset) => {
    localStorage.setItem("editor-main-recording", JSON.stringify(asset));
  }, asset);
  await production(page, "recording");
  assert.equal(await oldAction(page, "rec-host-mode:camera").count(), 0);
  assert.equal(await oldAction(page, "rec-host-mode:screen").count(), 0);
  assert.equal(await oldAction(page, "rec-host-start").isDisabled(), true);
  await oldAction(page, "rec-host-refresh").click();
  const row = page.locator(`[data-recording-resource="${asset.id}"]`);
  await row.waitFor();
  assert.equal((await saved(page)).assets.some((a) => a.resourceId === asset.id), false);
  await row.getByRole("button", { name: "保存到素材库", exact: true }).click();
  await page.getByText("视频已加入本工程素材库。", { exact: true }).waitFor();
  const imported = (await saved(page)).assets.find((a) => a.resourceId === asset.id);
  assert.equal(imported.kind, "video");
  assert.equal(imported.width, stream.width);
  assert.equal(imported.height, stream.height);
  assert.equal(imported.duration, 240000);
  assert.equal(
    await page.evaluate(() => window.__mainHost.calls.some((c) =>
      c.method === "resources.recordVideo" || c.method === "resources.recordAudio" ||
      c.method.startsWith("resources.upload."),
    )),
    false,
  );
});

test("cloud camera inspection preserves a real non-frame video duration once across cold reopening", async (t) => {
  const path = resolve(directory, "fractional-camera-main.webm");
  await promisify(execFile)("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
    "testsrc2=size=320x240:rate=30000/1001", "-frames:v", "7", "-c:v", "libvpx", "-an", path,
  ]);
  const { stdout } = await promisify(execFile)("ffprobe", [
    "-v", "error", "-count_frames", "-show_streams", "-show_format", "-of", "json", path,
  ]);
  const probe = JSON.parse(stdout), stream = probe.streams.find((s) => s.codec_type === "video");
  assert.equal(Number(stream.nb_read_frames), 7, "The inspection uses actual seven-frame bytes");
  const duration = Math.round(Number(probe.format.duration) * T);
  assert.notEqual(duration % (T / 30), 0, "The actual container inspection is not a 30fps frame boundary");
  const bytes = await readFile(path);
  const asset = {
    id: `asset-${createHash("sha256").update(bytes).digest("hex")}`,
    name: "fractional-camera.webm", mimeType: "video/webm", bytes: bytes.length, createdAt: 1,
  };
  const page = await openPage(t, {
    hostRecording: {
      asset, base64: bytes.toString("base64"),
      inspection: {
        kind: "video", durationSeconds: Number(probe.format.duration), hasAudio: false,
        video: { width: stream.width, height: stream.height },
      },
      videoCapabilities: {
        camera: true, screen: false, microphone: true, systemAudio: false,
        maxDurationSeconds: 1200, maxBytes: 200 * 1024 * 1024,
      },
    },
    mediaResources: { [asset.id]: { mimeType: asset.mimeType, bytes } },
  });
  await production(page, "recording");
  await oldAction(page, "rec-host-mode:camera").click();
  await oldAction(page, "rec-host-start").click();
  const row = page.locator(`[data-recording-resource="${asset.id}"]`);
  await row.getByRole("button", { name: "保存到素材库", exact: true }).click();
  await page.getByText("视频已加入本工程素材库。", { exact: true }).waitFor();
  let doc = await waitSaved(page);
  const readAsset = (doc) => doc.assets.filter((item) => item.resourceId === asset.id);
  assert.equal(readAsset(doc).length, 1);
  assert.equal(readAsset(doc)[0].duration, duration);
  assert.equal(readAsset(doc)[0].kind, "video");
  assert.equal(readAsset(doc)[0].width, 320);
  assert.equal(readAsset(doc)[0].height, 240);
  await row.getByRole("button", { name: "保存到素材库", exact: true }).click();
  await page.getByText("视频已加入本工程素材库。", { exact: true }).waitFor();
  assert.equal(readAsset(await waitSaved(page)).length, 1);
  assert.equal(await page.evaluate(() => window.__mainHost.calls.filter((call) =>
    call.method === "resources.recordVideo").length), 1);
  await page.reload();
  doc = await waitSaved(page);
  assert.equal(readAsset(doc).length, 1);
  assert.equal(readAsset(doc)[0].duration, duration);
  await production(page, "recording");
  await oldAction(page, "rec-host-refresh").click();
  await row.getByRole("button", { name: "保存到素材库", exact: true }).click();
  await page.getByText("视频已加入本工程素材库。", { exact: true }).waitFor();
  assert.deepEqual(readAsset(await waitSaved(page)), readAsset(doc));
  assert.equal(await page.evaluate(() => window.__mainHost.calls.filter((call) =>
    call.method === "resources.recordVideo" || call.method === "resources.recordAudio").length), 0,
  "Cold recovery only attaches the saved resource, without another capture");
  const evidence = resolve(process.env.VIDEO_STUDIO_EXACT_EVIDENCE ??
    "artifacts/video-studio/exact-browser-duration");
  await mkdir(evidence, { recursive: true });
  await writeFile(resolve(evidence, "native-fractional-camera.webm"), bytes);
  await writeFile(resolve(evidence, "native-fractional-camera.json"), JSON.stringify({
    kind: "synthetic controlled Host inspection, not a real camera or installed Host",
    sourceSha256: asset.id.slice(6), probe, ticks: duration, imported: readAsset(doc)[0],
    captureCallsBeforeCold: 1, captureCallsAfterCold: 0,
  }, null, 2));
});


test("stable project scope keeps actual editor saves across chat selection and fences root changes", async (t) => {
  const page = await openPage(t, {
    viewport: { width: 390, height: 844 },
    projectContext: {
      appId: "video-studio", host: "hub", sessionId: "session-a",
      projectScope: { version: 1, environmentId: "host-a", projectId: "project-a", rootId: "root-a" },
    },
  });
  await page.evaluate(() => {
    window.__projectContext.sessionId = "session-b";
    for (const listener of window.__mainHost.events["context.changed"] ?? [])
      listener({ sessionId: "session-b" });
  });
  await page.locator("#project-name").fill("换会话后仍保存到同一项目");
  await page.locator("#project-name").press("Tab");
  await page.waitForFunction(() => window.__mainHost.current().name === "换会话后仍保存到同一项目");
  await waitSaved(page);
  const stored = await saved(page);
  const evidence = resolve("artifacts/video-studio/project-scope");
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: resolve(evidence, "stable-project-390.png"), fullPage: true });
  await page.evaluate(() => {
    const original = structuredClone(window.__projectContext.projectScope);
    window.__projectContext.projectScope.rootId = "root-b";
    for (const listener of window.__mainHost.events["context.changed"] ?? [])
      listener({ projectScope: structuredClone(window.__projectContext.projectScope) });
    window.__projectContext.projectScope = original;
    for (const listener of window.__mainHost.events["context.changed"] ?? [])
      listener({ projectScope: original });
    window.__mainHost.calls.length = 0;
  });
  const outcome = await page.evaluate(async () => {
    try {
      await window.__mainHost.tools.read_video_project({});
      return { accepted: true };
    } catch (error) { return { error: error.message }; }
  });
  assert.match(outcome.error, /重新打开视频面板/);
  assert.deepEqual(await saved(page), stored);
  assert.deepEqual(await page.evaluate(() => window.__mainHost.calls), []);
});


test("main freezes distinguishable sequence export titles through range export, later renames and reload", async (t) => {
  const page = await openPage(t, { automatic: true });
  await waitSaved(page);
  const projectName = '批量工程 <项目>&"',
    firstName = '横屏 <正式>&"',
    secondName = '竖屏 <社交>&"';
  await page.locator("#project-name").fill(projectName);
  await page.locator("#project-name").press("Tab");
  await waitSaved(page);
  const dialog = page.locator("#editor-workspace .ew-dialog[open]");
  await clickEditorAction(page, "sequence-settings");
  await dialog.locator('[name="name"]').fill(firstName);
  await dialog.locator('[type="submit"]').click();
  await dialog.waitFor({ state: "detached" });
  await page.locator('[data-ew-action="new-sequence"]').click();
  await dialog.locator('[name="name"]').fill(secondName);
  await dialog.locator('[name="width"]').fill("360");
  await dialog.locator('[name="height"]').fill("640");
  await dialog.locator('[type="submit"]').click();
  await dialog.waitFor({ state: "detached" });
  await page.locator('[data-add-asset="demo"]').click();
  await waitSaved(page);
  await oldAction(page, "export").click();
  await dialog.locator('[name="custom"]').uncheck();
  await dialog.locator('[name="profiles"][value="landscape-1080p"]').check();
  const choices = dialog.locator('[name="sequences"]');
  for (let index = 0; index < (await choices.count()); index++) await choices.nth(index).check();
  await dialog.locator('[type="submit"]').click();
  await page.waitForFunction(() => window.__editorRenderRequests.length === 2);
  await dialog.waitFor({ state: "detached" });
  const submitted = await page.evaluate(() => window.__editorRenderRequests);
  assert.equal(new Set(submitted.map((item) => item.request.sequenceId)).size, 2);
  assert.deepEqual(
    submitted.map((item) => item.request.profile.name),
    ["横屏 1080p", "横屏 1080p"],
  );
  const titles = page.locator(".editor-export-job-list section strong");
  assert.deepEqual(
    (await titles.allTextContents()).sort(),
    [
      `${projectName} · ${firstName} · 横屏 1080p`,
      `${projectName} · ${secondName} · 横屏 1080p`,
    ].sort(),
  );
  await page.getByRole("button", { name: "关闭导出任务", exact: true }).click();
  await page.locator('[data-ew-action="marker"]').click();
  await page.getByRole("button", { name: "添加范围", exact: true }).click();
  await page.getByLabel("开始（秒）", { exact: true }).fill("0.3336875");
  await page.getByLabel("结束（秒）", { exact: true }).fill("1.3346875");
  await page.getByLabel("标记名称", { exact: true }).fill("审核范围");
  await page.getByRole("button", { name: "添加标记", exact: true }).click();
  const beforeRange = await waitSaved(page),
    current = beforeRange.sequences.find((item) => item.id === beforeRange.activeSequenceId);
  await oldAction(page, "export").click();
  await dialog.locator('[name="range"]').selectOption(current.markers[0].id);
  await dialog.locator('[name="presetName"]').fill("审核版");
  await dialog.locator('[type="submit"]').click();
  await page.waitForFunction(() => window.__editorRenderRequests.length === 3);
  await dialog.waitFor({ state: "detached" });
  const rangeTitle = `${projectName} · ${secondName} · 0.333688–1.334688 秒 · 审核版`;
  assert.ok((await titles.allTextContents()).includes(rangeTitle));
  const frozen = await titles.allTextContents();
  assert.equal(
    await page.locator(".editor-export-job-list img,.editor-export-job-list script").count(),
    0,
  );
  await page.getByRole("button", { name: "关闭导出任务", exact: true }).click();
  await page.locator("#project-name").fill("继续编辑工程");
  await page.locator("#project-name").press("Tab");
  await waitSaved(page);
  await clickEditorAction(page, "sequence-settings");
  await dialog.locator('[name="name"]').fill("继续编辑序列");
  await dialog.locator('[type="submit"]').click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(await titles.allTextContents(), frozen);
  await page.reload();
  await waitSaved(page);
  await page.waitForFunction(
    () => document.querySelectorAll(".editor-export-job-list section").length === 3,
  );
  assert.deepEqual((await titles.allTextContents()).sort(), [...frozen].sort());
  assert.equal(
    await page.evaluate(() => window.__editorRenderRequests.length),
    0,
    "Reload never submits duplicates",
  );
});


for (const editing of ["project-name", "inspector"]) test(`save-status notifications avoid repeated full-project reads after ${editing}`, async (t) => {
  const page = await openPage(t), before = await saved(page);
  await page.evaluate(() => {
    const original = __mainReadSession.prototype.read;
    globalThis.mainReadCalls = [];
    __mainReadSession.prototype.read = function () {
      mainReadCalls.push({ identity: this.getState().identity, stack: new Error().stack });
      return original.call(this);
    };
  });
  if (editing === "project-name") {
    await page.locator("#project-name").fill("通知仍只更新保存状态");
    await page.locator("#project-name").press("Tab");
  } else {
    await page.locator('[data-et-clip="picture"]').click();
    await page.evaluate(() => { mainReadCalls.length = 0; });
    await page.getByLabel("水平位置（%）", { exact: true }).fill("25");
    await page.getByLabel("水平位置（%）", { exact: true }).press("Tab");
  }
  const after = await waitSaved(page); await settle(page);
  const counts = await page.evaluate(() => Object.fromEntries(
    ["synchronizeLegacyView", "editorStatusClipCount", "editorCaptionList"].map((name) =>
      [name, mainReadCalls.filter((call) => call.stack.includes(name)).length]),
  ));
  console.log("Main shell project-read budget:", counts);
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.name, editing === "project-name" ? "通知仍只更新保存状态" : before.name);
  if (editing === "inspector") assert.equal(after.sequences[0].clips.find((clip) => clip.id === "picture").transform.x, 0.25);
  // Renaming also redraws the original shell once; an inspector edit only updates its document status.
  assert.deepEqual(counts, { synchronizeLegacyView: 1, editorStatusClipCount: Number(editing === "project-name"), editorCaptionList: Number(editing === "project-name") });
  assert.equal(await page.locator("[data-studio-clip-count]").textContent(), "1");
  assert.equal(await page.locator("[data-studio-caption-count]").textContent(), "1");
  assert.equal(await page.locator("#save-state").textContent(), "已自动保存");
});

async function mainAuditCounts(page) {
  return page.evaluate(() => ({
    name: document.querySelector("#project-name").value,
    revision: document.querySelector("#revision").textContent,
    clips: document.querySelector("[data-studio-clip-count]").textContent,
    captions: document.querySelector("[data-studio-caption-count]").textContent,
    exportDisabled: document.querySelector('.topbar [data-action="export"]').getAttribute("aria-disabled"),
    save: document.querySelector("#save-state").textContent,
    error: document.querySelector("#save-state").title,
  }));
}
test("main durable phase preserves old counters until the committed document becomes visible", async (t) => {
  const page = await openPage(t), before = await saved(page), original = await mainAuditCounts(page);
  await page.evaluate(() => {
    const call = codeshellPanel.call;
    codeshellPanel.call = async (method, args) => {
      if (method === "media.document.set" && args.key === "video-studio-current") {
        codeshellPanel.call = call;
        await new Promise((resolve) => globalThis.releaseMainAuditWrite = resolve);
      }
      return call(method, args);
    };
    const session = __mainReadAudit.session(), doc = session.read(), seq = doc.sequences.find((s) => s.id === doc.activeSequenceId);
    globalThis.mainAuditCommit = session.dispatchDurable([{ type: "clip.remove", sequenceId: seq.id, clipIds: seq.clips.map((c) => c.id) }], session.getState().identity, "审核删除片段");
  });
  await page.waitForFunction(() => !!globalThis.releaseMainAuditWrite);
  const held = await mainAuditCounts(page);
  assert.equal(held.save, "保存中…"); assert.equal(held.revision, original.revision);
  assert.equal(held.clips, "1"); assert.equal(held.captions, "1");
  assert.equal(held.exportDisabled, original.exportDisabled);
  assert.equal(await page.evaluate(() => __mainReadAudit.session().getState().phase), "committing");
  await page.evaluate(async () => { releaseMainAuditWrite(); await mainAuditCommit; });
  const after = await waitSaved(page); await settle(page);
  const committed = await mainAuditCounts(page);
  assert.equal(after.revision, before.revision + 1);
  assert.equal(committed.clips, "0"); assert.equal(committed.captions, "0");
  assert.equal(committed.exportDisabled, "true");
  assert.equal(committed.revision, `rev ${after.revision}`);
});
test("main synchronous read reentry cannot publish the outer stale document", async (t) => {
  const page = await openPage(t), before = await saved(page);
  await page.evaluate(() => {
    const session = __mainReadAudit.session(), read = session.read;
    session.read = function () {
      const doc = read.call(this);
      if (new Error().stack.includes("synchronizeLegacyView")) {
        session.read = read;
        const seq = doc.sequences.find((s) => s.id === doc.activeSequenceId), clip = seq.clips.find((c) => c.kind === "media");
        session.dispatch([{ type: "project.rename", name: "审核最终同期工程" }, { type: "clip.add", sequenceId: seq.id, clip: {...structuredClone(clip), id: "audit-tail", start: clip.start + clip.duration} }], session.getState().identity, "审核同步新版本");
      }
      return doc;
    };
    session.dispatch([{ type: "project.rename", name: "不得晚写的外层旧名" }], session.getState().identity, "审核外层版本");
  });
  const after = await waitSaved(page); await settle(page);
  assert.equal(after.revision, before.revision + 2);
  const state = await mainAuditCounts(page);
  assert.equal(state.name, "审核最终同期工程"); assert.equal(state.clips, "2"); assert.equal(state.captions, "1");
  assert.equal(state.revision, `rev ${after.revision}`);
  assert.equal(await page.evaluate(() => __mainReadAudit.project().name), after.name);
});


test("main downloads the current applied composition PNG at the selected viewer quality",async(t)=>{
  const page=await openPage(t),before=await saved(page);
  await page.getByLabel("预览质量",{exact:true}).selectOption("0.5");
  const downloading=page.waitForEvent("download");await page.getByRole("button",{name:"保存已应用画面 PNG",exact:true}).click();
  const download=await downloading,bytes=await readFile(await download.path());
  assert.deepEqual([...bytes.subarray(0,8)],[137,80,78,71,13,10,26,10]);
  assert.equal(bytes.readUInt32BE(16),320);assert.equal(bytes.readUInt32BE(20),180);
  assert.match(download.suggestedFilename(),/_t0_320x180\.png$/);assert.deepEqual(await saved(page),before);
  assert.equal(await page.getByLabel("预览质量",{exact:true}).inputValue(),"0.5");
});

for (const width of [280, 390]) test(`composition text double click reveals and focuses saved wording at ${width}px`, async (t) => {
  const page = await openPage(t, { seed: realMediaSeed, viewport: { width, height: 844 } });
  const before = await waitSaved(page), caption = page.locator('[data-et-clip="existing-caption"]');
  await page.locator("[data-ew-timeline]").focus(); await page.keyboard.press("Shift+Z");
  await caption.scrollIntoViewIfNeeded(); await caption.click();
  await page.locator("[data-ew-timeline]").focus(); await page.keyboard.press("Shift+F");
  await caption.dblclick(); await settle(page);
  const field = page.getByLabel("文字内容（保留换行）", { exact: true });
  assert.equal(await field.isVisible(), true); assert.equal(await field.inputValue(), "实拍里的现有字幕");
  assert.equal(await field.evaluate((node) => document.activeElement === node), true);
  assert.equal(await page.locator(".workspace").getAttribute("data-narrow-panel"), "inspector");
  assert.equal(await page.getByRole("tab", { name: "文字", exact: true }).getAttribute("aria-selected"), "true");
  assert.equal(await field.evaluate((node) => { const box = node.getBoundingClientRect(); return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight; }), true);
  assert.deepEqual(await saved(page), before);
  await page.screenshot({ path: `/tmp/video-studio-text-double-click-${width}.png` });
});

test("main export entry preserves invalid inspector draft from the native Main topbar", async (t) => {
  const page = await openPage(t, { nativeTasks: true });
  await page.locator('[data-et-clip="picture"]').click();
  const field=page.getByLabel("不透明度（%）",{exact:true}); await field.fill("101");
  await oldAction(page,"export").click();
  assert.equal(await field.inputValue(),"101");
  assert.equal(await field.evaluate(node=>node===document.activeElement),true);
  assert.equal(await page.locator('dialog[open]').count(),0);
});


test("main export entry saves the focused valid Inspector value once before opening", async (t) => {
  const page=await openPage(t,{nativeTasks:true}); await page.locator('[data-et-clip="picture"]').click();
  const before=await page.evaluate(()=>__mainReadAudit.session().read());
  await page.getByLabel("不透明度（%）",{exact:true}).fill("60");await oldAction(page,"export").click();
  await page.locator('dialog[open]').waitFor();const after=await page.evaluate(()=>__mainReadAudit.session().read());
  assert.equal(after.revision,before.revision+1);assert.equal(after.sequences[0].clips.find(c=>c.id==="picture").transform.opacity,0.6);
  await page.locator('[data-ew-close]').click();await page.locator('[data-ew-action="undo"]').click();await settle(page);
  assert.deepEqual((await page.evaluate(()=>__mainReadAudit.session().read())).sequences,before.sequences);
});
test("main export entry does not force native Inspector composition to finish",async(t)=>{
  const page=await openPage(t,{nativeTasks:true});await page.locator('[data-et-clip="picture"]').click();
  await page.getByRole("button",{name:"添加文字",exact:true}).click();
  const field=page.getByLabel("文字内容（保留换行）",{exact:true});await field.focus();await field.evaluate(node=>{node.select();globalThis.mainExportImeEnds=[];node.addEventListener("compositionend",e=>mainExportImeEnds.push(e.data));});
  const before=await page.evaluate(()=>__mainReadAudit.session().read()),cdp=await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition",{text:"导出中文草稿",selectionStart:6,selectionEnd:6});await oldAction(page,"export").click();
  assert.equal(await field.inputValue(),"导出中文草稿");assert.equal(await field.evaluate(node=>node===document.activeElement),true);
  assert.deepEqual(await page.evaluate(()=>mainExportImeEnds),[]);assert.equal(await page.locator('dialog[open]').count(),0);
  assert.match(await page.locator("#toast").textContent(),/完成文字输入后再导出/);
  assert.deepEqual(await page.evaluate(()=>__mainReadAudit.session().read()),before);
});

test("main keeps full, solo and unit-gain audition snapshots isolated from exports and aborted generations", async (t) => {
  const original = structuredClone(denseSeed);
  original.id = "audition-cache-main";
  original.assets = original.assets.filter((asset) => asset.kind === "audio").map((asset) => ({ ...asset, duration: T }));
  original.sequences[0].clips = [
    { ...picture("room-clip", "a1", 0, T), assetId: "room", audio: { ...picture("room-clip", "a1", 0, T).audio, volume: .4 } },
    { ...picture("music-clip", "a2", 0, T), assetId: "music", audio: { ...picture("music-clip", "a2", 0, T).audio, volume: .7 } },
  ];
  const page = await openPage(t, { seed: original, nativeTasks: true });
  const result = await page.evaluate(async () => {
    const audit = __mainAuditionAudit, workspace = audit.workspace(), session = __mainReadAudit.session(),
      full = session.read(), sequenceId = full.activeSequenceId, calls = [], exports = [], waves = new Map();
    const context = codeshellPanel.getContext.bind(codeshellPanel), call = codeshellPanel.call.bind(codeshellPanel);
    codeshellPanel.getContext = async () => {
      const current = await context();
      return { ...current, availableMethods: [...current.availableMethods, "resources.read"] };
    };
    codeshellPanel.call = (method, args) => {
      if (method !== "resources.read") return call(method, args);
      const wave = waves.get(args.assetId), part = wave.subarray(args.offset, args.offset + args.length);
      return Promise.resolve({ assetId: args.assetId, offset: args.offset, totalBytes: wave.length,
        dataBase64: btoa(String.fromCharCode(...part)), eof: args.offset + part.length === wave.length });
    };
    let hold = false, release, heldSignal;
    const prepare = async (doc, seq, options) => {
      const index = calls.length + 1, hash = index.toString(16).padStart(64, "0"), id = `asset-${hash}`;
      calls.push({ document: structuredClone(doc), snapshot: options.snapshot?.documentHash });
      const level = doc.sequences.find((item) => item.id === seq).clips.reduce((sum, clip) => {
        const track = doc.sequences.find((item) => item.id === seq).tracks.find((item) => item.id === clip.trackId);
        return sum + (track.muted ? 0 : clip.audio.volume * track.volume);
      }, 0) / 10;
      const wave = new Uint8Array(44 + 48000 * 8), view = new DataView(wave.buffer), text = (at, value) => {
        for (let i = 0; i < value.length; i++) wave[at + i] = value.charCodeAt(i);
      };
      text(0, "RIFF"); view.setUint32(4, wave.length - 8, true); text(8, "WAVEfmt ");
      view.setUint32(16, 16, true); view.setUint16(20, 3, true); view.setUint16(22, 2, true);
      view.setUint32(24, 48000, true); view.setUint32(28, 384000, true); view.setUint16(32, 8, true); view.setUint16(34, 32, true);
      text(36, "data"); view.setUint32(40, wave.length - 44, true);
      for (let at = 44; at < wave.length; at += 4) view.setFloat32(at, level, true);
      waves.set(id, wave);
      const result = { snapshot: { documentHash: hash, sequenceId: seq },
        preparedAudio: { documentHash: hash, sequenceId: seq, assetId: id, recipeHash: hash },
        audioResource: { id, bytes: wave.length, mimeType: "audio/wav", sha256: hash },
        sampleCount: 48000, peak: level, samplesOverFullScale: 0 };
      if (hold) { heldSignal = options.signal; await new Promise((resolve) => { release = resolve; }); }
      return result;
    };
    audit.setTasks({ dispose() {}, prepareAudioForPreview: prepare, startExport: async (doc, seq, profile, options) => {
      exports.push({ document: structuredClone(doc), snapshot: options.snapshot?.documentHash,
        audio: options.preparedAudio?.documentHash });
      return { snapshot: { documentHash: "e".repeat(64), sequenceId: seq },
        job: { id: `audition-export-${exports.length}`, status: "succeeded", attempt: 1,
          createdAt: Date.now(), updatedAt: Date.now(), entry: { name: "editor-runtime" }, input: {} } };
    } });
    const run = (doc, purpose) => workspace.options.prepareAudio(doc, sequenceId, new AbortController().signal, undefined, purpose);
    const solo = structuredClone(full), unit = structuredClone(full);
    solo.sequences[0].tracks.find((track) => track.id === "a2").muted = true;
    for (const clip of unit.sequences[0].clips) clip.audio.volume = clip.id === "room-clip" ? 1 : 0;
    const values = [];
    for (const [doc, purpose] of [[full], [full], [solo, "audition"], [solo, "audition"], [unit, "audition"]]) {
      const prepared = await run(doc, purpose); values.push(prepared.buffer.getChannelData(0)[0]);
    }
    const profile = { id: "audit", name: "审核", width: 640, height: 360, frameRate: { numerator: 30, denominator: 1 },
      container: "mp4", videoCodec: "h264", audioCodec: "aac", quality: { mode: "quality", value: 62 },
      audioBitrate: 192000, sampleRate: 48000, includeCaptions: true };
    await audit.export(full, sequenceId, profile);
    await run(full);
    await audit.export(full, sequenceId, profile);
    const cached = audit.prepared(), identity = session.getState().identity;
    hold = true;
    const playback = workspace.togglePlayback();
    while (!release) await new Promise((resolve) => setTimeout(resolve, 0));
    await session.replace({ ...full, id: "audition-other-project" });
    await session.replace(full);
    const aborted = heldSignal.aborted;
    release(); await playback;
    return { values, snapshots: calls.slice(0, 6).map((item) => item.snapshot), exports,
      variants: calls.slice(0, 5).map((item) => [item.document.id, item.document.revision]),
      original: full, after: session.read(), cached, afterLate: audit.prepared(), aborted,
      generationChanged: session.getState().identity.generation !== identity.generation, playing: workspace.playing };
  });
  assert.deepEqual(result.snapshots, [undefined, "1".padStart(64, "0"), undefined, "3".padStart(64, "0"), undefined, undefined]);
  for (const [index, value] of [.11, .11, .04, .04, .1].entries()) assert.ok(Math.abs(result.values[index] - value) < 1e-6);
  assert.ok(result.variants.every(([id, revision]) => id === result.original.id && revision === result.original.revision));
  assert.equal(result.exports[0].snapshot, undefined, "An audition snapshot is never used for the original export");
  assert.equal(result.exports[0].audio, undefined);
  assert.equal(result.exports[1].snapshot, "6".padStart(64, "0"));
  assert.equal(result.exports[1].audio, "6".padStart(64, "0"));
  assert.ok(result.exports.every((item) => JSON.stringify(item.document) === JSON.stringify(result.original)));
  assert.ok(result.aborted && result.generationChanged);
  assert.equal(result.playing, false);
  assert.deepEqual(result.afterLate, result.cached, "Late preparation from the old generation cannot replace the cache");
  assert.deepEqual(result.after, result.original, "Same-id/revision reopen and audition do not change the saved mix");
});

test("main first solo playback corrects dimensions and continues the same play intent without saving solo mutes", async (t) => {
  const initial = structuredClone(realMediaSeed);
  initial.id = "solo-source-dimensions";
  initial.assets[0].kind = "video";
  initial.assets[0].duration = T;
  initial.sequences[0].clips = initial.sequences[0].clips.filter((clip) => clip.kind === "media")
    .map((clip) => ({ ...clip, start: 0, duration: T,
      timeMap: { points: [{ time: 0, source: 0 }, { time: T, source: T }] } }));
  const page = await openPage(t, { seed: initial, nativeTasks: true });
  await page.evaluate(() => {
    const audit = __mainAuditionAudit;
    globalThis.__soloDimensions = { before: __mainReadAudit.session().read(), cached: audit.prepared(), videos: [], audioCalls: 0, playCalls: 0 };
    const workspace = audit.workspace();
    workspace.preview.seek = async () => {};
    workspace.preview.play = async (audio) => {
      if (audio.revision !== __mainReadAudit.session().read().revision) throw new Error("Stale playback identity");
      __soloDimensions.playCalls++;
      workspace.preview.isPlaying = true;
    };
    const wave = new Uint8Array(44 + 48000 * 8), view = new DataView(wave.buffer);
    const text = (at, value) => { for (let i = 0; i < value.length; i++) wave[at + i] = value.charCodeAt(i); };
    text(0, "RIFF"); view.setUint32(4, wave.length - 8, true); text(8, "WAVEfmt ");
    view.setUint32(16, 16, true); view.setUint16(20, 3, true); view.setUint16(22, 2, true);
    view.setUint32(24, 48000, true); view.setUint32(28, 384000, true); view.setUint16(32, 8, true); view.setUint16(34, 32, true);
    text(36, "data"); view.setUint32(40, wave.length - 44, true);
    const hash = "a".repeat(64), id = `asset-${hash}`;
    const context = codeshellPanel.getContext.bind(codeshellPanel), call = codeshellPanel.call.bind(codeshellPanel);
    codeshellPanel.getContext = async () => {
      const value = await context(); return { ...value, availableMethods: [...value.availableMethods, "resources.read"] };
    };
    codeshellPanel.call = (method, args) => {
      if (method !== "resources.read" || args.assetId !== id) return call(method, args);
      const part = wave.subarray(args.offset, args.offset + args.length);
      return Promise.resolve({ assetId: id, offset: args.offset, totalBytes: wave.length,
        dataBase64: btoa(String.fromCharCode(...part)), eof: args.offset + part.length === wave.length });
    };
    audit.setTasks({
      dispose() {},
      async prepareVideoForPreview(doc, sequenceId, options) {
        __soloDimensions.videos.push({ document: structuredClone(doc), snapshot: options.snapshot });
        return { snapshot: { documentHash: "d".repeat(64), sequenceId }, sources: [{
          assetId: "camera", recipe: { width: 1280, height: 720 }, proxy: { id: `asset-${"d".repeat(64)}` },
        }] };
      },
      async prepareAudioForPreview(doc, sequenceId, options) {
        __soloDimensions.audioCalls++;
        __soloDimensions.audioDocument = structuredClone(doc);
        if (doc.assets[0].width !== 1280 || options.snapshot) throw new Error("Audio requires a corrected snapshot");
        return { snapshot: { documentHash: hash, sequenceId },
          preparedAudio: { documentHash: hash, sequenceId, assetId: id, recipeHash: hash },
          audioResource: { id, bytes: wave.length, mimeType: "audio/wav", sha256: hash },
          sampleCount: 48000, peak: 0, samplesOverFullScale: 0 };
      },
    });
  });
  await page.getByRole("button", { name: "独轨试听画面", exact: true }).click();
  await page.evaluate(() => __mainAuditionAudit.workspace().togglePlayback());
  const durable = await waitSaved(page), result = await page.evaluate(() => ({
    ...__soloDimensions, after: __mainReadAudit.session().read(), prepared: __mainAuditionAudit.prepared(),
    playing: __mainAuditionAudit.workspace().playing, toast: document.querySelector("#toast").textContent,
  }));
  assert.equal(result.videos.length, 1);
  assert.equal(result.videos[0].document.sequences[0].tracks.find((track) => track.id === "v2").muted, true);
  assert.equal(result.videos[0].snapshot, undefined);
  assert.equal(result.after.assets[0].width, 1280);
  assert.equal(result.after.assets[0].height, 720);
  assert.equal(result.after.revision, result.before.revision + 1);
  assert.deepEqual(result.after.sequences, result.before.sequences, "Solo's temporary mutes are never saved with the source correction");
  assert.deepEqual(durable, result.after);
  assert.equal(result.audioCalls, 1);
  assert.equal(result.audioDocument.revision, result.after.revision);
  assert.equal(result.audioDocument.sequences[0].tracks.find((track) => track.id === "v2").muted, true);
  assert.match(result.prepared.key, /:audition:/, "Solo preparation remains separate from canonical export receipts");
  assert.equal(result.playCalls, 1);
  assert.equal(result.playing, true);
  assert.doesNotMatch(result.toast, /再次点击播放/);
});

test("main late solo source dimensions cannot correct a same-id reopened successor", async (t) => {
  const initial = structuredClone(realMediaSeed);
  initial.id = "solo-late-dimensions";
  initial.assets[0].kind = "video";
  const page = await openPage(t, { seed: initial, nativeTasks: true });
  await page.evaluate(() => {
    const audit = __mainAuditionAudit;
    globalThis.__soloLateDimensions = { before: __mainReadAudit.session().read(), cached: audit.prepared(), audioCalls: 0 };
    audit.setTasks({
      dispose() {},
      async prepareVideoForPreview(doc, sequenceId, options) {
        __soloLateDimensions.signal = options.signal;
        await new Promise((resolve) => { __soloLateDimensions.release = resolve; });
        return { snapshot: { documentHash: "e".repeat(64), sequenceId }, sources: [{
          assetId: "camera", recipe: { width: 1280, height: 720 }, proxy: { id: `asset-${"e".repeat(64)}` },
        }] };
      },
      async prepareAudioForPreview() { __soloLateDimensions.audioCalls++; throw new Error("Cancelled preparation cannot mix audio"); },
    });
  });
  await page.getByRole("button", { name: "独轨试听画面", exact: true }).click();
  await page.evaluate(() => { __soloLateDimensions.playback = __mainAuditionAudit.workspace().togglePlayback(); });
  await page.waitForFunction(() => Boolean(__soloLateDimensions.release));
  const result = await page.evaluate(async () => {
    const state = __soloLateDimensions, session = __mainReadAudit.session(), generation = session.getState().identity.generation;
    await session.replace({ ...state.before, id: "solo-replacement-project" });
    await session.replace(state.before);
    const successor = session.read(), aborted = state.signal.aborted;
    state.release(); await state.playback;
    return { successor, after: session.read(), aborted, generationChanged: session.getState().identity.generation !== generation,
      audioCalls: state.audioCalls, cached: state.cached, prepared: __mainAuditionAudit.prepared(),
      playing: __mainAuditionAudit.workspace().playing };
  });
  assert.ok(result.aborted && result.generationChanged);
  assert.equal(result.after.assets[0].width, 640);
  assert.equal(result.after.assets[0].height, 360);
  assert.deepEqual(result.after, result.successor, "The old video result cannot dispatch even when document id and revision match again");
  assert.equal(result.audioCalls, 0);
  assert.deepEqual(result.prepared, result.cached);
  assert.equal(result.playing, false);
});


for (const boundary of ["cancel", "seek"]) test(`main ${boundary} during video preparation discards late source dimensions`, async (t) => {
  const initial = structuredClone(realMediaSeed);
  initial.id = `cancelled-video-dimensions-${boundary}`;
  initial.assets[0].kind = "video";
  const page = await openPage(t, { seed: initial, nativeTasks: true });
  const before = await waitSaved(page);
  await page.evaluate(() => {
    const audit = __mainAuditionAudit;
    globalThis.__cancelledVideoDimensions = { audioCalls: 0, cached: audit.prepared() };
    audit.setTasks({
      dispose() {},
      async prepareVideoForPreview(doc, sequenceId, options) {
        __cancelledVideoDimensions.signal = options.signal;
        await new Promise((resolve) => { __cancelledVideoDimensions.release = resolve; });
        return { snapshot: { documentHash: "c".repeat(64), sequenceId }, sources: [{
          assetId: "camera", recipe: { width: 1280, height: 720 }, proxy: { id: `asset-${"c".repeat(64)}` },
        }] };
      },
      async prepareAudioForPreview() {
        __cancelledVideoDimensions.audioCalls++;
        throw new Error("Cancelled playback cannot prepare its audio");
      },
    });
    __cancelledVideoDimensions.playback = audit.workspace().togglePlayback();
  });
  await page.waitForFunction(() => Boolean(__cancelledVideoDimensions.release));
  const result = await page.evaluate(async (boundary) => {
    const state = __cancelledVideoDimensions, workspace = __mainAuditionAudit.workspace();
    if (boundary === "cancel") await workspace.togglePlayback();
    else await workspace.seek(8000, true);
    const aborted = state.signal.aborted;
    state.release();
    await state.playback;
    return { aborted, audioCalls: state.audioCalls, cached: state.cached,
      prepared: __mainAuditionAudit.prepared(), after: __mainReadAudit.session().read(),
      playing: workspace.playing, preparing: Boolean(workspace.preparing), time: workspace.getPlayhead() };
  }, boundary);
  assert.ok(result.aborted);
  assert.equal(result.audioCalls, 0);
  assert.equal(result.playing, false);
  assert.equal(result.preparing, false);
  if (boundary === "seek") assert.equal(result.time, 8000);
  assert.deepEqual(result.prepared, result.cached, "Late video work cannot publish a cache after its owner was cancelled");
  assert.deepEqual(result.after, before, "Late dimension correction cannot change the saved document");
  assert.deepEqual(await waitSaved(page), before);
});

test("main reuses prepared video sources after picture edits and invalidates changed source or generation", async (t) => {
  const initial = structuredClone(realMediaSeed);
  initial.id = "video-source-content-cache";
  initial.assets[0].kind = "video";
  const page = await openPage(t, { seed: initial, nativeTasks: true });
  await waitSaved(page);
  const result = await page.evaluate(async () => {
    const audit = __mainAuditionAudit, session = __mainReadAudit.session(), workspace = audit.workspace();
    const videoCalls = [], audioCalls = [], counts = [];
    audit.setTasks({
      dispose() {},
      async prepareVideoForPreview(doc, sequenceId, options) {
        videoCalls.push({ document: structuredClone(doc), snapshot: options.snapshot?.documentHash });
        return { snapshot: { documentHash: "f".repeat(64), sequenceId }, sources: [{
          assetId: "camera", recipe: { width: 640, height: 360 }, proxy: { id: `asset-${"f".repeat(64)}` },
        }] };
      },
      async prepareAudioForPreview(doc) {
        audioCalls.push({ revision: doc.revision, fingerprint: doc.assets[0].fingerprint });
        // Stop at the audio boundary: this assertion is about the production provider's
        // video work and does not require a synthetic decoder or native audio artifact.
        throw new Error("video-cache-audio-boundary");
      },
    });
    const run = async () => {
      const doc = session.read();
      try { await workspace.options.prepareAudio(doc, doc.activeSequenceId, new AbortController().signal); }
      catch (error) { if (error.message !== "video-cache-audio-boundary") throw error; }
      counts.push(videoCalls.length);
    };
    await run();
    session.dispatch([{ type: "clip.update", sequenceId: "main", clipId: "camera-main",
      patch: { transform: { ...session.read().sequences[0].clips.find((clip) => clip.id === "camera-main").transform, x: .15 } } }],
      session.getState().identity, "移动已准备的画面");
    await run();
    session.dispatch([{ type: "asset.update", assetId: "camera", patch: { fingerprint: "b".repeat(64) } }],
      session.getState().identity, "更换源素材内容");
    await run();
    const current = session.read(), generation = session.getState().identity.generation;
    await session.replace({ ...current, id: "source-cache-other-project" });
    await session.replace(current);
    await run();
    return { counts, videoCalls, audioCalls, generationChanged: session.getState().identity.generation !== generation,
      after: session.read(), current };
  });
  assert.deepEqual(result.counts, [1, 1, 2, 3], "Picture edits reuse sources; changed bytes and reopened generations require verification");
  assert.equal(result.audioCalls.length, 4);
  assert.equal(result.videoCalls[0].document.assets[0].fingerprint, undefined);
  assert.equal(result.videoCalls[1].document.assets[0].fingerprint, "b".repeat(64));
  assert.ok(result.generationChanged);
  assert.deepEqual(result.after, result.current, "Preparation never changes the applied edit");
});

for (const opening of ["demo", "video"]) test(`main prepares only visible ${opening} opening and plays while later video warms`, async (t) => {
  const initial = structuredClone(realMediaSeed);
  initial.id = `opening-before-later-video-${opening}`;
  initial.assets[0] = { ...initial.assets[0], kind: opening, duration: T,
    ...(opening === "video" ? { resourceId: `asset-${"1".repeat(64)}` } : {}) };
  initial.assets.push({ id: "later", name: "稍后的4K素材", kind: "video", duration: T,
    width: 3840, height: 2160, resourceId: `asset-${"2".repeat(64)}` });
  initial.sequences[0].clips = [picture("opening", "v1", 0, T),
    { ...picture("later-clip", "v1", T, T), assetId: "later" }];
  const page = await openPage(t, { seed: initial, nativeTasks: true });
  await waitSaved(page);
  const result = await page.evaluate(async () => {
    const audit = __mainAuditionAudit, workspace = audit.workspace(), before = __mainReadAudit.session().read(),
      videos = [], warm = [], hash = "a".repeat(64), id = `asset-${hash}`;
    const wave = new Uint8Array(44 + 96000 * 8), view = new DataView(wave.buffer),
      text = (at, value) => { for (let i = 0; i < value.length; i++) wave[at + i] = value.charCodeAt(i); };
    text(0, "RIFF"); view.setUint32(4, wave.length - 8, true); text(8, "WAVEfmt ");
    view.setUint32(16, 16, true); view.setUint16(20, 3, true); view.setUint16(22, 2, true);
    view.setUint32(24, 48000, true); view.setUint32(28, 384000, true); view.setUint16(32, 8, true); view.setUint16(34, 32, true);
    text(36, "data"); view.setUint32(40, wave.length - 44, true);
    const call = codeshellPanel.call.bind(codeshellPanel), context = codeshellPanel.getContext.bind(codeshellPanel);
    codeshellPanel.getContext = async () => {
      const value = await context(); return { ...value, availableMethods: [...value.availableMethods, "resources.read"] };
    };
    codeshellPanel.call = (method, args) => {
      if (method !== "resources.read" || args.assetId !== id) return call(method, args);
      const part = wave.subarray(args.offset, args.offset + args.length);
      return Promise.resolve({ assetId: id, offset: args.offset, totalBytes: wave.length,
        dataBase64: btoa(String.fromCharCode(...part)), eof: args.offset + part.length === wave.length });
    };
    audit.setSourcePreviews({ prepare(asset) { warm.push(asset.id); return new Promise(() => {}); }, dispose() {} });
    audit.setTasks({
      dispose() {},
      async prepareVideoForPreview(doc, sequenceId, options) {
        videos.push(options.assetIds);
        return { snapshot: { documentHash: hash, sequenceId }, sources: options.assetIds.map((assetId) => ({
          assetId, recipe: { width: 640, height: 360 }, proxy: { id: `asset-${hash}` },
        })) };
      },
      async prepareAudioForPreview(doc, sequenceId) {
        return { snapshot: { documentHash: hash, sequenceId },
          preparedAudio: { documentHash: hash, sequenceId, assetId: id, recipeHash: hash },
          audioResource: { id, bytes: wave.length, mimeType: "audio/wav", sha256: hash },
          sampleCount: 96000, peak: 0, samplesOverFullScale: 0 };
      },
    });
    workspace.preview.seek = async () => {};
    workspace.preview.play = async (audio) => {
      if (audio.buffer.length !== 96000) throw new Error("The complete exact mix remains required");
      workspace.preview.isPlaying = true;
    };
    await workspace.togglePlayback();
    return { videos, warm, playing: workspace.playing, preparing: Boolean(workspace.preparing),
      before, after: __mainReadAudit.session().read() };
  });
  assert.deepEqual(result.videos, opening === "video" ? [["camera"]] : []);
  assert.deepEqual(result.warm, ["later"], "Later source preparation starts without blocking this play request");
  assert.equal(result.playing, true);
  assert.equal(result.preparing, false);
  assert.deepEqual(result.after, result.before, "Optional background work cannot change the user's timeline");
});

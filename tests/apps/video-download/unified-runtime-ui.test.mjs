import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { openDetails } from "./navigation.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
// During parallel integration the application may be served from the task's
// integration checkout; normal repository checks use this checkout's own app.
const appDirectory = resolve(
  process.env.VIDEO_DOWNLOAD_UI_APP_DIRECTORY || resolve(root, "apps/video-download/app"),
);
const chatId = "12345678-1234-4567-8901-123456789abc";
const hostId = "12345678-1234-4567-8901-123456789def";
const videoUrl = "https://www.youtube.com/watch?v=shared-fixture";
let server, browser, baseUrl;

before(async () => {
  server = createServer(async (request, response) => {
    const pathname = new URL(request.url, "http://localhost").pathname;
    const path = resolve(appDirectory, `.${pathname.replace(/\/$/, "/index.html")}`);
    if (!path.startsWith(appDirectory + sep)) return response.writeHead(403).end();
    try {
      const body = await readFile(path);
      response
        .writeHead(200, {
          "Content-Type":
            {
              ".html": "text/html",
              ".js": "text/javascript",
              ".mjs": "text/javascript",
              ".css": "text/css",
              ".png": "image/png",
            }[extname(path)] || "application/octet-stream",
        })
        .end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); done(); });
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser?.close();
  if (server) await new Promise((done) => server.close(done));
});

async function openPanel(
  t,
  {
    width = 1100,
    height = 1000,
    denyNode = false,
    startupFault = null,
    waitForReady = true,
    initiallyHidden = false,
    embedded = false,
    projectCases = {},
  } = {},
) {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await context.route("**/*", (route) => {
    if (
      route
        .request()
        .url()
        .startsWith(baseUrl + "/")
    )
      return route.continue();
    errors.push(`Unexpected external request: ${route.request().url()}`);
    return route.abort();
  });
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, [], "The real panel must not throw or contact external services");
  });
  await page.addInitScript(
    ({ chatId, hostId, videoUrl, denyNode, startupFault, initiallyHidden, projectCases }) => {
      const handlers = {},
        processes = new Map();
      let nextProcess = 0,
        nextJob = 0;
      const originalInterval = window.setInterval.bind(window);
      // Exercise normal polling while keeping this offline integration gate short.
      window.setInterval = (callback, delay, ...args) =>
        originalInterval(callback, delay === 5000 ? 300 : delay, ...args);
      window.__calls = [];
      window.__denyNode = denyNode;
      window.__serviceCalls = [];
      window.__environmentCalls = [];
      window.__tools = {};
      window.__jobs = JSON.parse(localStorage.getItem("fixture.shared.jobs") || "{}");
      window.__queue = JSON.parse(
        localStorage.getItem("fixture.shared.queue") ||
          '{"revision":0,"paused":false,"maxConcurrent":2,"active":0}',
      );
      window.__hostJobs = JSON.parse(localStorage.getItem("fixture.host.jobs") || "{}");
      window.__hostQueue = { revision: 0, paused: false, maxConcurrent: 2 };
      window.__cookies = [];
      window.__storage = JSON.parse(localStorage.getItem("fixture.host.storage") || "{}");
      window.__files = {};
      window.__fileStatus = "present";
      window.__lostSubmit = false;
      window.__hideJobsReads = 0;
      window.__holdList = false;
      window.__listTruncated = localStorage.getItem("fixture.truncated") === "true";
      window.__listWarnings = [];
      window.__startupFault = startupFault;
      window.__startupWaiting = 0;
      const startupWaiters = [];
      window.__releaseStartup = (failure) => {
        window.__startupFault = null;
        for (const { resolve, reject } of startupWaiters.splice(0)) {
          if (failure) reject(Object.assign(new Error(failure.message), { code: failure.code }));
          else resolve();
        }
      };
      async function startupGate(method, args = {}) {
        const fault = window.__startupFault;
        const entry = args.entryHandle || processes.get(args.processId)?.args.entryHandle;
        if (!fault || fault.method !== method || (fault.entry && fault.entry !== entry)) return;
        if (fault.mode === "reject")
          throw Object.assign(new Error(fault.message || "fixture startup failure"), {
            code: fault.code || "OPERATION_FAILED",
          });
        window.__startupWaiting++;
        await new Promise((resolve, reject) => startupWaiters.push({ resolve, reject }));
      }
      const persist = () => {
        localStorage.setItem("fixture.shared.jobs", JSON.stringify(window.__jobs));
        localStorage.setItem("fixture.shared.queue", JSON.stringify(window.__queue));
        localStorage.setItem("fixture.host.jobs", JSON.stringify(window.__hostJobs));
        localStorage.setItem("fixture.host.storage", JSON.stringify(window.__storage));
      };
      window.__chatJob = (overrides = {}) => ({
        id: chatId,
        status: "running",
        attempt: 1,
        source: "chat",
        url: videoUrl,
        title: "Chat fixture video",
        configuration: { format: "1080" },
        outputDirectory: "/fixture/project/downloads",
        createdAt: 100,
        updatedAt: 200,
        progress: { stage: "download", fraction: 0.42, message: "正在下载聊天视频。" },
        files: [],
        ...overrides,
      });
      window.__addChatJob = (overrides) => {
        window.__jobs[chatId] = window.__chatJob(overrides);
        persist();
      };
      window.__emit = (name, payload) => {
        if (name === "context.changed" && payload.visible === true) preloading = false;
        for (const handler of handlers[name] || []) handler(structuredClone(payload));
      };
      const emitProcess = (id, event, payload) => {
        const record = processes.get(id);
        record.events.push({
          sequence: record.events.length + 1,
          event,
          payload: { processId: id, ...payload },
        });
        if (event === "process.exit") {
          record.status = "exited";
          record.code = payload.code;
        }
        window.__emit(event, { processId: id, ...payload });
      };
      const finish = (id, result, code = 0) => {
        emitProcess(id, "process.output", {
          stream: "stdout",
          text: typeof result === "string" ? result : JSON.stringify(result),
        });
        emitProcess(id, "process.exit", { code });
      };
      const envelope = (result) => ({
        format: "mimi-download.service",
        schemaVersion: 1,
        ok: true,
        result,
      });
      const service = (input) => {
        window.__serviceCalls.push(structuredClone(input));
        if (input.action === "list") {
          const jobs = Object.values(window.__jobs).filter((record) => !record.archivedAt);
          const result = {
            jobs: window.__hideJobsReads-- > 0 ? [] : jobs,
            truncated: window.__listTruncated,
            warnings: window.__listWarnings,
            queue: window.__queue,
          };
          return envelope(result);
        }
        if (input.action === "queue" || input.action === "pump") return envelope(window.__queue);
        if (input.action === "configure") {
          if (input.expectedRevision !== window.__queue.revision)
            return {
              ...envelope(null),
              ok: false,
              error: { code: "QUEUE_CONFLICT", message: "其他页面或 CLI 已修改队列，请刷新后再操作。" },
            };
          window.__queue = {
            ...window.__queue,
            revision: input.expectedRevision + 1,
            paused: input.paused,
            maxConcurrent: input.maxConcurrent,
          };
          persist();
          return envelope(window.__queue);
        }
        if (input.action === "submit") {
          const existing = Object.values(window.__jobs).find(
            (record) => record.requestKey === input.requestKey,
          );
          if (existing) return envelope(existing);
          const id = `00000000-0000-4000-8000-${String(++nextJob).padStart(12, "0")}`;
          const record = {
            ...window.__chatJob(),
            id,
            source: input.source,
            title: input.title || "Panel fixture video",
            url: input.request.url,
            configuration: input.request.configuration,
            requestKey: input.requestKey,
            outputDirectory: input.request.outputDirectory || "/fixture/project/downloads",
            status: input.start === false ? "pending" : "queued",
            progress: { fraction: 0, message: "等待后台下载。" },
          };
          window.__jobs[id] = record;
          persist();
          return envelope(record);
        }
        const record = window.__jobs[input.id];
        if (!record) throw new Error("Unknown shared task");
        if (["retry", "start"].includes(input.action) && input.expectedAttempt !== record.attempt)
          throw new Error("Attempt conflict");
        if (input.expectedAttempt !== undefined && input.expectedAttempt !== record.attempt)
          return {
            ...envelope(null),
            ok: false,
            error: { code: "ATTEMPT_CONFLICT", message: "任务轮次已变化，本次操作未执行。" },
          };
        if (input.action === "cancel") record.cancelRequestedAt = Date.now();
        else if (input.action === "retry") {
          record.attempt++;
          record.status = "queued";
          record.progress = { stage: "queued", fraction: 0, message: "等待明确重试。" };
          record.error = null;
          record.files = [];
          delete record.finishedAt;
          delete record.cancelRequestedAt;
        } else if (input.action === "start") record.status = "queued";
        else if (input.action === "check") {
          record.files = record.files.map((file) => ({
            ...file,
            status: "present",
            modifiedAt: 1000,
          }));
          record.checkedAt = Date.now();
        } else if (input.action === "archive") record.archivedAt = Date.now();
        else throw new Error(`Unexpected service action: ${input.action}`);
        record.updatedAt = Date.now();
        persist();
        return envelope(record);
      };
      const projectCase = projectCases[location.search];
      let preloading = initiallyHidden && projectCase?.preloading;
      window.__deniedPreload = [];
      const preloadReads = new Set([
        "storage.get", "storage.getSnapshot", "tasks.get", "tasks.list", "tasks.find", "process.find",
      ]);
      const methods = [
        "process.resolveEntry",
        "process.find",
        ...(projectCase?.browser ? [] : ["storage.get", "storage.set"]),
        ...(projectCase?.snapshots ? ["storage.getSnapshot", "storage.compareAndSet"] : []),
        "tasks.find",
        "credentials.cookies.listForTask",
        "credentials.cookies.list",
        "resources.capture",
        "resources.open",
      ];
      window.codeshellPanel = {
        async getContext() {
          await startupGate("context.get");
          return {
            apiVersion: 14,
            ...(initiallyHidden ? { visible: false } : {}),
            ...(projectCase?.trusted !== undefined ? { trusted: projectCase.trusted } : {}),
            cwd: projectCase?.cwd ?? "/fixture/project",
            host: "fixture",
            appId: "video-download",
            sessionId: "fixture-session",
            theme: "light",
            availableMethods: methods,
            projectScope: projectCase?.legacy ? undefined : {
              version: 1,
              environmentId: "fixture-host",
              projectId: "fixture-project",
              rootId: "fixture-root",
              ...projectCase?.scope,
            },
            capabilities: {
              ...(projectCase?.hasConsole !== undefined
                ? { packageAssets: { hasConsole: projectCase.hasConsole } }
                : {}),
              tasks: {
                directoryBookmarks: true,
                queueControl: true,
                maxConcurrent: 4,
                cookieCredentials: true,
              },
            },
          };
        },
        on(name, handler) {
          (handlers[name] ||= []).push(handler);
          return () => {};
        },
        registerTool(name, handler) {
          window.__tools[name] = handler;
          return () => {};
        },
        async call(method, args = {}) {
          window.__calls.push({ method, args: structuredClone(args) });
          if (preloading && !preloadReads.has(method)) {
            window.__deniedPreload.push(method);
            throw Object.assign(new Error("Open the panel before performing this action"), {
              code: "PERMISSION_DENIED",
            });
          }
          await startupGate(method, args);
          if (projectCase?.snapshots && method === "storage.getSnapshot")
            return { exists: false, value: null, revision: null };
          if (method === "agent.task.models") return { models: [], defaultModel: "" };
          if (method === "agent.task.list") return [];
          if (method === "storage.get") return structuredClone(window.__storage[args.key] || null);
          if (method === "storage.set") {
            window.__storage[args.key] = structuredClone(args.value);
            persist();
            return true;
          }
          if (method === "filesystem.getKnownDirectory") {
            if (args.name !== "project") throw new Error("Unreviewed directory");
            return {
              handle: "project-grant",
              name: "Project",
              path: projectCase?.cwd || "/fixture/project",
              bookmark: "11111111-1111-4111-8111-111111111111",
            };
          }
          if (method === "filesystem.pickDirectory") throw new Error("Unexpected directory picker");
          if (method === "filesystem.openDirectory") return { opened: true };
          if (method.startsWith("credentials.cookies.list"))
            return { accounts: structuredClone(window.__cookies) };
          if (method === "process.find")
            return {
              available: true,
              handle: `executable-${args.name}`,
              path: `/fixture/bin/${args.name}`,
            };
          if (method === "process.resolveEntry") {
            if (
              !["download-service", "download-environment", "download-library"].includes(args.name)
            )
              throw new Error("Unreviewed native entry");
            return { handle: `entry-${args.name}` };
          }
          if (method === "process.spawn") {
            if (window.__denyNode)
              throw Object.assign(new Error("User denied running node"), {
                code: "OPERATION_FAILED",
              });
            if (!args.entryHandle || args.stdin !== "pipe")
              throw new Error("Unexpected direct process execution");
            const processId = `helper-${++nextProcess}`;
            processes.set(processId, {
              input: "",
              args: structuredClone(args),
              events: [],
              status: "running",
              code: null,
            });
            return { processId };
          }
          if (method === "process.write") {
            processes.get(args.processId).input += args.text;
            return { written: args.text.length };
          }
          if (method === "process.end") {
            const record = processes.get(args.processId),
              input = JSON.parse(record.input);
            if (record.args.entryHandle === "entry-download-service") {
              if (input.action === "list" && window.__holdList) {
                window.__holdList = false;
                window.__releaseList = () => {
                  delete window.__releaseList;
                  finish(args.processId, service(input));
                };
                return { ended: true };
              }
              const result = service(input);
              if (input.action === window.__holdAction) {
                window.__holdAction = null;
                await new Promise((resolve) => { window.__releaseAction = resolve; });
              }
              if (input.action === "submit" && window.__lostSubmit) {
                window.__lostSubmit = false;
                finish(args.processId, "lost receipt");
              } else finish(args.processId, result);
            } else if (record.args.entryHandle === "entry-download-environment") {
              window.__environmentCalls.push(input);
              finish(args.processId, {
                format: "mimi-download.environment",
                schemaVersion: 1,
                ok: true,
                result: {
                  cached: true,
                  checkedAt: "2026-10-15T08:00:00.000Z",
                  ready: true,
                  dependencies: {
                    "yt-dlp": window.__environmentFailure
                      ? { available: false, version: null, error: window.__environmentFailure }
                      : {
                          available: true,
                          version: "2026.09.17",
                          path: "/fixture/bin/yt-dlp",
                        },
                    ffmpeg: { available: true, version: "8.1.1", path: "/fixture/bin/ffmpeg" },
                  },
                  ...(input.includeLatest
                    ? { latest: { version: "2026.09.17", cached: true } }
                    : {}),
                },
              });
            } else {
              if (!Array.isArray(input.files)) throw new Error("Invalid library request");
              finish(args.processId, {
                files: input.files.map((file) => ({
                  ...file,
                  bytes: file.bytes || 123,
                  modifiedAt: window.__fileStatus === "changed" ? 1001 : file.modifiedAt || 1000,
                  status: window.__fileStatus,
                })),
              });
            }
            return { ended: true };
          }
          if (method === "process.get") {
            const record = processes.get(args.processId);
            const events = record.events.filter(
              (event) => event.sequence > (args.afterSequence || 0),
            );
            return {
              found: true,
              processId: args.processId,
              status: record.status,
              code: record.code,
              events,
              hasMore: false,
              truncated: false,
              sequence: record.events.length,
            };
          }
          if (method === "process.cancel") {
            if (
              startupFault?.method === "process.get" &&
              processes.get(args.processId)?.args.entryHandle === "entry-download-environment"
            ) return { cancelled: true };
            throw new Error("The view must never cancel shared workers");
          }
          if (method === "tasks.queue.get") return structuredClone(window.__hostQueue);
          if (method === "tasks.queue.set") {
            window.__hostQueue = {
              revision: args.expectedRevision + 1,
              paused: args.paused,
              maxConcurrent: args.maxConcurrent,
            };
            return { saved: true, queue: structuredClone(window.__hostQueue) };
          }
          if (method === "tasks.find")
            return structuredClone(
              Object.values(window.__hostJobs).find(
                (record) => record.requestKey === args.requestKey,
              ) || null,
            );
          if (method === "tasks.list")
            return structuredClone(
              Object.values(window.__hostJobs).slice(args.offset, args.offset + args.limit),
            );
          if (method === "tasks.get") return structuredClone(window.__hostJobs[args.id]);
          if (method === "tasks.start") {
            const record = {
              id: hostId,
              entry: { name: args.entry },
              requestKey: args.requestKey,
              input: structuredClone(args.input),
              status: "queued",
              sequence: 1,
            };
            window.__hostJobs[hostId] = record;
            persist();
            return structuredClone(record);
          }
          if (method === "tasks.cancel") {
            window.__hostJobs[args.id].status = "cancelled";
            window.__hostJobs[args.id].sequence++;
            persist();
            return structuredClone(window.__hostJobs[args.id]);
          }
          if (method === "resources.capture") return { asset: { id: `asset-${"a".repeat(64)}` } };
          if (method === "resources.open") return { opened: true };
          throw new Error(`Unexpected Host call: ${method}`);
        },
      };
    },
    { chatId, hostId, videoUrl, denyNode, startupFault, initiallyHidden, projectCases },
  );
  const host = baseUrl + "/host";
  if (embedded)
    await page.route(host, (route) => route.fulfill({
      contentType: "text/html",
      body: '<input id="host-editor"><iframe name="panel" width="320" height="644" src="/"></iframe>',
    }));
  await page.goto(embedded ? host : baseUrl);
  const view = embedded ? page.frame({ name: "panel" }) : page;
  if (!waitForReady) return view;
  if (denyNode)
    await view.waitForFunction(
      () => document.querySelector("#shared-refresh")?.textContent === "手动重试",
    );
  else await ready(view);
  return view;
}

async function ready(page) {
  await page.waitForFunction(
    () =>
      window.__tools.get_video_download_context &&
      document.querySelector("#installed-ytdlp-version")?.textContent === "2026.09.17" &&
      !document.querySelector("#refresh-versions").disabled &&
      !document.querySelector("#shared-queue-controls").hidden,
  );
}
async function addDownload(page, { saveOnly = false } = {}) {
  await page.locator('[data-tab="download"]').click();
  await page.locator("#url-input").fill(videoUrl);
  if (saveOnly) await openDetails(page, "download-options");
  await page.locator(saveOnly ? "#enqueue-button" : "#download-button").click();
}
const sharedCalls = (page, action) =>
  page.evaluate(
    (action) => window.__serviceCalls.filter((input) => input.action === action),
    action,
  );
const hostCalls = (page, method) =>
  page.evaluate((method) => window.__calls.filter((call) => call.method === method), method);

async function waitForLocalHistory(page) {
  await page.waitForFunction(() => window.__calls.some(({ method, args }) =>
    ["storage.get", "storage.getSnapshot"].includes(method) &&
      args.key === "video-download.search-archive.v1"));
}

async function openHiddenPanel(t, options = {}) {
  const page = await openPanel(t, { initiallyHidden: true, waitForReady: false, ...options });
  await waitForLocalHistory(page);
  await page.waitForTimeout(350); // Longer than one accelerated automatic observation.
  assert.deepEqual(await hostCalls(page, "process.spawn"), []);
  return page;
}

const trustedPreload = {
  initiallyHidden: true,
  waitForReady: false,
  projectCases: { "": { trusted: true, preloading: true } },
};

test("trusted preload in an empty Desktop project stays inside the read-only bridge", async (t) => {
  const page = await openHiddenPanel(t, {
    projectCases: { "": { trusted: true, preloading: true, snapshots: true } },
  });
  await page.evaluate(() => {
    window.__emit("tasks.changed", { id: "new", entry: { name: "download-runtime" } });
    window.__emit("context.changed", { visible: false, trusted: true });
  });
  await page.waitForTimeout(550); // include the 450 ms coordinator call delay
  assert.deepEqual(await page.evaluate(() => window.__deniedPreload), []);
  assert.deepEqual(await page.evaluate(() => window.__calls.map(({ method }) => method).sort()),
    ["process.find", "process.find", "storage.getSnapshot", "storage.getSnapshot"]);
  assert.equal(await page.locator('[role="alert"]:visible').count(), 0);
  await page.evaluate(() => window.__emit("context.changed", { visible: true }));
  await ready(page);
  assert.equal((await hostCalls(page, "tasks.queue.get")).length, 1);
  assert.equal(await page.locator('[role="alert"]:visible').count(), 0);
  assert.doesNotMatch(await page.locator("body").textContent(), /Open the panel before/);
});

test("trusted preload waits for live queue control before enabling restored tasks", async (t) => {
  const page = await openPanel(t, { ...trustedPreload, startupFault: { method: "tasks.queue.get" } });
  await page.evaluate((url) => {
    const scope = "/fixture/project";
    localStorage.setItem("fixture.host.storage", JSON.stringify({
      "video-download.library.v2": {
        version: 2, scope,
        queue: [{ queueId: "fixture", title: "Waiting video", status: "paused", url,
          directory: { path: scope, kind: "project" }, configuration: { format: "best" } }],
      },
    }));
  }, videoUrl);
  await page.reload();
  await waitForLocalHistory(page);
  const resume = page.locator('[data-queue-action="resume"]');
  assert(await resume.isDisabled());
  assert.deepEqual(await page.evaluate(() => window.__deniedPreload), []);
  await page.evaluate(() => window.__emit("context.changed", { visible: true }));
  await page.waitForFunction(() => window.__startupWaiting === 1);
  assert(await resume.isDisabled());
  assert(await page.locator("#queue-restore").isDisabled());
  assert(await page.locator("#queue-concurrency").isDisabled());
  assert.deepEqual(await hostCalls(page, "process.spawn"), []);
  assert.deepEqual(await hostCalls(page, "tasks.start"), []);
  await page.evaluate(() => {
    window.__hostQueue.paused = true;
    window.__releaseStartup();
  });
  await ready(page);
  assert(await resume.isEnabled());
  assert(await page.locator("#queue-concurrency").isEnabled());
  assert.match(await page.locator("#queue-summary").textContent(), /队列已暂停/);
  assert.deepEqual(await hostCalls(page, "tasks.start"), []);
});

test("trusted preload renders local tasks and search history before setup discovery", async (t) => {
  const page = await openPanel(t, { ...trustedPreload, startupFault: { method: "agent.task.list" } });
  await page.evaluate(([url, id]) => {
    const scope = "/fixture/project";
    const record = { url, directory: { path: scope, kind: "project" }, configuration: { format: "best" } };
    localStorage.setItem("fixture.host.storage", JSON.stringify({
      "video-download.library.v2": {
        version: 2, scope,
        directoryPreference: {
          kind: "chosen", path: "/fixture/other", name: "Other",
          bookmark: "11111111-1111-4111-8111-111111111111",
        },
        queue: [{
          ...record, queueId: "fixture-a", title: "Saved local video",
          nativeTaskId: id, status: "running",
        }],
        history: [{ ...record, queueId: "fixture-b", title: "Earlier video", status: "completed" }],
      },
      "video-download.search-archive.v1": {
        version: 1, scope, records: [{ id: "one", query: "Earlier query", platforms: ["youtube"] }],
      },
    }));
    localStorage.setItem("fixture.host.jobs", JSON.stringify({
      [id]: { id, entry: { name: "download-runtime" }, status: "failed", sequence: 2,
        error: { message: "Fixture failed" } },
    }));
  }, [videoUrl, hostId]);
  await page.reload();
  await page.waitForFunction(() =>
    document.querySelector("#history-list").textContent.includes("Saved local video") &&
    document.querySelector("#video-search-root").textContent.includes("Earlier query"),
  );
  assert.match(await page.locator("#history-list").textContent(), /Earlier video/);
  const records = await page.evaluate(() => window.__tools.list_video_search_history());
  assert.equal(records[0].query, "Earlier query");
  assert.equal((await page.evaluate(() => window.__tools.get_video_search_results())).status, "idle");
  const calls = await page.evaluate(() => window.__calls);
  assert.deepEqual(calls.map(({ method }) => method).sort(), [
    "process.find", "process.find", "storage.get", "storage.get", "tasks.get", "tasks.list",
  ]);
  assert.deepEqual(calls.filter(({ method }) => method === "storage.get")
    .map(({ args }) => args.key).sort(), ["video-download.library.v2", "video-download.search-archive.v1"]);
  assert.deepEqual(await page.evaluate(() => window.__deniedPreload), []);
  assert.deepEqual(await hostCalls(page, "filesystem.getKnownDirectory"), []);
  assert.deepEqual(await hostCalls(page, "filesystem.restoreDirectory"), []);
  await page.evaluate(() => {
    window.__emit("context.changed", { visible: true });
    window.__emit("context.changed", { visible: true });
  });
  await page.waitForFunction(() => window.__startupWaiting > 0);
  await page.evaluate(() => window.__releaseStartup());
  await ready(page);
  assert.equal((await hostCalls(page, "filesystem.restoreDirectory")).length, 1);
  const libraryReads = (await hostCalls(page, "storage.get"))
    .filter(({ args }) => args.key === "video-download.library.v2");
  assert.equal(libraryReads.length, 1);
  const tools = (await hostCalls(page, "process.find")).map(({ args }) => args.name);
  for (const name of ["yt-dlp", "ffmpeg"]) assert.equal(tools.filter((n) => n === name).length, 1);
  assert.equal((await sharedCalls(page, "list")).length, 1);
  assert.deepEqual(await hostCalls(page, "tasks.start"), []);
  assert.deepEqual(await sharedCalls(page, "start"), []);
});

test("trusted preload shows only a timestamped shared count before the live list", async (t) => {
  const page = await openHiddenPanel(t, trustedPreload);
  await page.evaluate(() => {
    window.__addChatJob({ status: "pending" });
    window.__emit("context.changed", { visible: true });
  });
  await ready(page);
  const preview = await page.evaluate(() => {
    const key = Object.keys(localStorage).find((name) => name.startsWith("video-download.queue-preview."));
    return JSON.parse(localStorage.getItem(key));
  });
  assert.deepEqual(preview, { at: preview.at, running: 0, waiting: 1, finished: 0 });
  assert(Number.isSafeInteger(preview.at));
  await page.evaluate(() => localStorage.removeItem("fixture.shared.jobs"));
  await page.reload();
  await page.waitForSelector("#startup-preview:not([hidden])");
  assert.match(await page.locator("#startup-preview").textContent(), /上次共享队列.*待处理 1/);
  assert.doesNotMatch(await page.locator("#queue-list").textContent(), /Chat fixture video/);
  assert.deepEqual(await hostCalls(page, "process.spawn"), []);
  await page.evaluate(() => window.__emit("context.changed", { visible: true }));
  await ready(page);
  assert(await page.locator("#startup-preview").isHidden());
  assert.equal(await page.evaluate(() =>
    Object.keys(localStorage).some((name) => name.startsWith("video-download.queue-preview."))), false);
});

test("trusted preload refreshes stale Host tasks and paths on first reveal", async (t) => {
  const page = await openHiddenPanel(t, trustedPreload);
  await page.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 60_000;
    window.__emit("context.changed", { visible: true });
  });
  await ready(page);
  assert.equal((await hostCalls(page, "tasks.queue.get")).length, 1);
  const libraryReads = (await hostCalls(page, "storage.get"))
    .filter(({ args }) => args.key === "video-download.library.v2");
  assert.equal(libraryReads.length, 2);
  for (const name of ["yt-dlp", "ffmpeg"]) {
    const paths = (await hostCalls(page, "process.find")).filter(({ args }) => args.name === name);
    assert.equal(paths.length, 2);
  }
});

test("trusted preload waits for first use when a legacy Host omits the project path", async (t) => {
  const page = await openPanel(t, {
    ...trustedPreload,
    projectCases: { "": { trusted: true, cwd: "", legacy: true } },
  });
  await page.waitForFunction(() => window.__tools.get_video_download_context);
  assert.deepEqual(await page.evaluate(() => window.__calls), []);
  await page.evaluate(() => window.__tools.get_video_download_context());
  const methods = await page.evaluate(() => window.__calls.map(({ method }) => method));
  const grant = methods.indexOf("filesystem.getKnownDirectory");
  assert(grant >= 0 && grant < methods.indexOf("storage.get"));
});

test("trusted preload waits for trust before reading any project records", async (t) => {
  const page = await openPanel(t, { ...trustedPreload, projectCases: { "": { trusted: false } } });
  await page.waitForFunction(() => document.body.textContent.includes("等待项目信任"));
  assert.deepEqual(await page.evaluate(() => window.__calls), []);
  await page.evaluate(() => window.__emit("context.changed", { trusted: true }));
  await waitForLocalHistory(page);
  assert.deepEqual(await hostCalls(page, "process.spawn"), []);
  await page.evaluate(() => window.__emit("context.changed", { visible: true }));
  await ready(page);
});

for (const [scenario, change] of [
  ["project switch", { cwd: "/fixture/next" }],
  ["trust revocation", { trusted: false }],
]) {
  test("trusted preload discards late results after " + scenario, async (t) => {
    const page = await openPanel(t, { ...trustedPreload, startupFault: { method: "storage.get" } });
    await page.waitForFunction(() => window.__startupWaiting === 1);
    await page.evaluate(([change, url]) => {
      window.__storage["video-download.library.v2"] = {
        scope: "/fixture/project", version: 2,
        history: [{ queueId: "previous", title: "Previous video", url, status: "completed" }],
      };
      window.__emit("context.changed", change);
      window.__emit("context.changed", { trusted: true, visible: true, cwd: "/fixture/project" });
      window.__releaseStartup();
    }, [change, videoUrl]);
    await page.waitForSelector("#project-binding-notice:not([hidden])");
    assert.doesNotMatch(await page.locator("#history-list").textContent(), /Previous video/);
    assert(await page.locator("#startup-preview").isHidden());
    for (const method of ["tasks.queue.get", "tasks.start", "process.spawn", "credentials.cookies.list"])
      assert.deepEqual(await hostCalls(page, method), []);
  });
}

test("a panel opened hidden defers native work until its first visible event", async (t) => {
  const page = await openHiddenPanel(t);
  await page.evaluate(() => {
    window.__emit("context.changed", { visible: true });
    window.__emit("context.changed", { visible: true });
  });
  await ready(page);
  await page.waitForFunction(() => window.__environmentCalls.some((call) => call.includeLatest));
  assert.equal((await sharedCalls(page, "list")).length, 1);
  assert.equal(await page.evaluate(() => window.__environmentCalls.length), 2);
  assert.deepEqual(await hostCalls(page, "tasks.start"), []);
});

for (const boundary of ["local probe", "project grant"]) {
  test("hiding during the " + boundary + " defers automatic update discovery until shown", async (t) => {
    const page = await openHiddenPanel(t, {
      startupFault: { method: "process.get", entry: "entry-download-environment" },
    });
    const probes = () => page.evaluate(() => window.__environmentCalls.map((call) => call.includeLatest));
    await page.evaluate(() => window.__emit("context.changed", { visible: true }));
    await page.waitForFunction(() => window.__startupWaiting === 1);
    if (boundary === "project grant") {
      await page.evaluate(() => {
        window.__releaseStartup();
        window.__startupFault = { method: "filesystem.getKnownDirectory" };
      });
      await page.waitForFunction(() => window.__startupWaiting === 2);
    }
    const show = (visible) => page.evaluate(({ visible, byHost }) => {
      if (byHost) window.__emit("context.changed", { visible });
      else {
        Object.defineProperty(document, "hidden", { value: !visible, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      }
    }, { visible, byHost: boundary === "local probe" });
    await show(false);
    await page.evaluate(() => window.__releaseStartup());
    await ready(page);
    await page.waitForTimeout(350);
    assert.deepEqual(await probes(), [false]);
    assert.equal(await page.locator("#environment-status").textContent(), "已就绪");
    await show(true);
    await show(true);
    await page.waitForFunction(() => window.__environmentCalls.some((call) => call.includeLatest));
    assert.deepEqual(await probes(), [false, true]);
    assert.deepEqual(await hostCalls(page, "tasks.start"), []);
    assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter(({ action }) => action !== "list")), []);
  });
}

test("repeated Host snapshots leave a preloaded queue and selected warning untouched", async (t) => {
  const page = await openHiddenPanel(t, {
    width: 320, height: 644, projectCases: { "": { hasConsole: false } },
  });
  const repeat = (visible) => page.evaluate(async (visible) => {
    const next = { ...await window.codeshellPanel.getContext(), visible };
    const observer = new MutationObserver(() => {});
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    const before = window.__calls.length;
    for (let i = 0; i < 12; i++) window.__emit("context.changed", next);
    const writes = observer.takeRecords().length;
    observer.disconnect();
    return { writes, calls: window.__calls.length - before, text: window.getSelection().toString() };
  }, visible);
  const idle = { writes: 0, calls: 0, text: "" };
  const preload = await repeat(false);
  await page.evaluate(() => {
    window.__queue.stalled = 1;
    window.__addChatJob({ status: "pending" });
    window.__emit("context.changed", { visible: true });
  });
  await ready(page);
  await page.locator("#tab-task").click();
  const state = page.locator("#shared-queue-state");
  const selected = await state.evaluate((node) => {
    const text = node.firstChild;
    const start = text.textContent.indexOf("stalled");
    window.getSelection().setBaseAndExtent(text, start, text, start + 7);
    return window.getSelection().toString();
  });
  assert.equal(selected, "stalled");
  assert.deepEqual(await repeat(true), { ...idle, text: selected });
  assert.deepEqual(preload, idle);
  // The same warning must also survive the next scheduled read.
  const reads = await page.evaluate(() => window.__serviceCalls.length);
  await page.waitForFunction((count) => window.__serviceCalls.length > count, reads);
  assert.equal(await page.evaluate(() => window.getSelection().toString()), selected);
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter(({ action }) => action !== "list")), []);
  assert.deepEqual(await hostCalls(page, "tasks.start"), []);
});

test("concurrent hidden Chat reads share the first list without waiting for tool probes", async (t) => {
  const page = await openHiddenPanel(t, {
    startupFault: { method: "process.get", entry: "entry-download-environment" },
  });
  await page.evaluate(() => {
    window.__addChatJob({ source: "cli", status: "pending" });
    void Promise.all([
      window.__tools.get_video_download_context(), window.__tools.get_video_download_context(),
    ]).then((receipts) => { window.__receipts = receipts; });
  });
  await page.waitForFunction(() => window.__receipts && window.__startupWaiting);
  for (const receipt of await page.evaluate(() => window.__receipts)) {
    assert.equal(receipt.sharedObservation.ready, true);
    assert.equal(receipt.queue[0].status, "pending");
  }
  await page.evaluate(() => window.__releaseStartup());
  await ready(page);
  await page.waitForTimeout(350);
  assert.deepEqual(await page.evaluate(() => window.__environmentCalls.map((call) => call.includeLatest)), [false]);
  assert.equal((await sharedCalls(page, "list")).length, 1);
  assert.deepEqual(await hostCalls(page, "tasks.start"), []);
  assert.deepEqual(await sharedCalls(page, "start"), []);
});

test("a trusted click can activate a preloaded page before the visible event arrives", async (t) => {
  const page = await openHiddenPanel(t);
  await page.locator("#tab-task").click();
  await ready(page);
  assert.equal((await sharedCalls(page, "list")).length, 1);
  assert.deepEqual(await hostCalls(page, "tasks.start"), []);
});

test("IME cancellation restores selected text and direction without undoing replacement or deletion", async (t) => {
  const page = await openPanel(t, { width: 390 });
  await page.evaluate(() => window.__addChatJob({
    source: "cli", title: "前旧文本后", status: "failed", finishedAt: 300,
  }));
  await page.waitForFunction(() => document.querySelector(".history-item"));
  const ime = await page.context().newCDPSession(page);
  const compose = (text) => ime.send("Input.imeSetComposition", {
    text, selectionStart: text.length, selectionEnd: text.length,
  });
  for (const [tab, selector] of [
    ["download", "#url-input"], ["task", "#task-search"], ["history", "#history-search"],
    ["search", "[data-search-query]"], ["search", "[data-search-library-query]"],
  ]) {
    await page.locator("#tab-" + tab).click();
    const field = page.locator(selector);
    for (const direction of ["forward", "backward"]) {
      await field.fill("前旧文本后");
      await field.evaluate((el, direction) => el.setSelectionRange(1, 4, direction), direction);
      await compose("pin");
      await compose("pinyin");
      assert.equal(await field.inputValue(), "前pinyin后");
      await compose("");
      assert.deepEqual(await field.evaluate((el) => [
        el.value, el.selectionStart, el.selectionEnd, el.selectionDirection, document.activeElement === el,
      ]), ["前旧文本后", 1, 4, direction, true], selector);
      if (tab === "history") assert.equal(await page.locator(".history-item:visible").count(), 1);
      if (direction === "backward") await compose("pin");
      await ime.send("Input.insertText", { text: "拼音" });
      assert.equal(await field.inputValue(), "前拼音后");
      await field.evaluate((el) => el.setSelectionRange(1, 3));
      await page.keyboard.press("Backspace");
      assert.equal(await field.inputValue(), "前后");
    }
  }
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((call) => call.action !== "list")), []);
  assert.deepEqual(await hostCalls(page, "agent.task.start"), []);
});

test("IME cancellation restores download readiness only for an untouched URL selection", async (t) => {
  const page = await openPanel(t);
  const field = page.locator("#url-input");
  const button = page.locator("#download-button");
  const ime = await page.context().newCDPSession(page);
  await field.fill(videoUrl);
  for (const deleted of [false, true]) {
    await field.selectText();
    await ime.send("Input.imeSetComposition", { text: "pin", selectionStart: 3, selectionEnd: 3 });
    assert.equal(await button.isEnabled(), false);
    if (deleted) await page.keyboard.press("Backspace");
    await ime.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
    assert.equal(await field.inputValue(), deleted ? "" : videoUrl);
    assert.equal(await button.isEnabled(), !deleted);
  }
  assert.deepEqual(await sharedCalls(page, "submit"), []);
});

test("IME cancellation cannot restore a URL after a project change, even on return", async (t) => {
  const page = await openPanel(t);
  const field = page.locator("#url-input");
  const ime = await page.context().newCDPSession(page);
  await field.fill(videoUrl);
  await field.selectText();
  await ime.send("Input.imeSetComposition", { text: "pin", selectionStart: 3, selectionEnd: 3 });
  await page.evaluate(() => {
    window.__emit("context.changed", { cwd: "/fixture/other-project" });
    window.__emit("context.changed", { cwd: "/fixture/project" });
  });
  await page.locator("#project-binding-notice").waitFor();
  await ime.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
  assert.equal(await field.inputValue(), "");
  assert.equal(await page.locator("#download-button").isEnabled(), false);
  assert.deepEqual(await sharedCalls(page, "submit"), []);
});

test("IME confirmation in the URL editor never submits a download", async (t) => {
  const page = await openPanel(t);
  const input = page.locator("#url-input");
  await input.fill(videoUrl + "&q=");
  const ime = await page.context().newCDPSession(page);
  await ime.send("Input.imeSetComposition", { text: "选", selectionStart: 1, selectionEnd: 1 });
  assert.equal(await page.locator("#download-button").isEnabled(), true);
  await page.keyboard.press("Control+Enter");
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(await sharedCalls(page, "submit"), []);
  assert.equal(await input.inputValue(), videoUrl + "&q=选");
  await ime.send("Input.insertText", { text: "选题" });
  await page.keyboard.press("Control+Enter");
  await page.waitForFunction(() => window.__serviceCalls.some((call) => call.action === "submit"));
  const submissions = await sharedCalls(page, "submit");
  assert.equal(submissions.length, 1);
  assert.equal(new URL(submissions[0].request.url).searchParams.get("q"), "选题");
});

test("IME flags, legacy key 229 and unfinished composition cannot trigger shortcuts", async (t) => {
  const page = await openPanel(t);
  const input = page.locator("#url-input");
  await input.fill(videoUrl);
  await page.keyboard.down("Meta");
  for (const flags of [{ isComposing: true }, { keyCode: 229 }]) {
    const key = { key: "Enter", code: "Enter", metaKey: true, ...flags };
    await input.dispatchEvent("keydown", key);
    await input.dispatchEvent("keyup", key);
  }
  await page.keyboard.up("Meta");
  await input.dispatchEvent("compositionstart");
  await page.keyboard.press("Control+Enter");
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(await sharedCalls(page, "submit"), []);
  // A Host hide can interrupt composition before the editor receives compositionend.
  await page.evaluate(() => {
    window.__emit("context.changed", { visible: false });
    window.__emit("context.changed", { visible: true });
  });
  await input.press("Control+Enter");
  await page.waitForFunction(() => window.__serviceCalls.some((call) => call.action === "submit"));
  assert.equal((await sharedCalls(page, "submit")).length, 1);
});

test("IME Escape preserves task and history queries until composition ends", async (t) => {
  const page = await openPanel(t, { width: 390 });
  await page.evaluate(() => window.__addChatJob({ source: "cli", status: "failed", finishedAt: 300 }));
  await page.waitForFunction(() => document.querySelector(".history-item"));
  const ime = await page.context().newCDPSession(page);
  for (const tab of ["task", "history"]) {
    await page.locator("#tab-" + tab).click();
    const search = page.locator("#" + tab + "-search");
    await search.fill("已写");
    await ime.send("Input.imeSetComposition", { text: "选", selectionStart: 1, selectionEnd: 1 });
    for (const key of ["ArrowDown", "Enter", "Escape"]) {
      await page.keyboard.press(key);
      assert.equal(await search.inputValue(), "已写选");
      assert.equal(await search.evaluate((field) => field === document.activeElement), true);
    }
    await ime.send("Input.insertText", { text: "选" });
    await page.keyboard.press("Escape");
    assert.equal(await search.inputValue(), "");
  }
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((call) => call.action !== "list")), []);
});

test("background shortcuts cannot submit a download, and a fresh foreground shortcut works", async (t) => {
  const page = await openPanel(t);
  await page.locator("#url-input").fill(videoUrl);
  await page.evaluate(() => window.__emit("context.changed", { visible: false }));
  assert.equal(await page.evaluate(() => document.visibilityState), "visible");
  await page.keyboard.press("Control+Enter");
  await page.locator("#download-button").press("Enter");
  await page.evaluate(() => {
    window.__emit("context.changed", { visible: true });
    window.dispatchEvent(new Event("blur"));
  });
  await page.keyboard.press("Meta+Enter");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.keyboard.down("Control");
  await page.evaluate(() => {
    window.__emit("context.changed", { visible: false });
    window.__emit("context.changed", { visible: true });
  });
  await page.keyboard.press("Enter");
  await page.keyboard.up("Control");
  assert.deepEqual(await sharedCalls(page, "submit"), []);
  await page.locator("#url-input").press("Control+Enter");
  await page.waitForFunction(() => window.__serviceCalls.some((call) => call.action === "submit"));
  assert.equal((await sharedCalls(page, "submit")).length, 1);
});

for (const [action, mode, gesture, selector] of [
  ["retry", "hidden", "Space", '[data-history-shortcut="retry"]'],
  ["archive", "reopened", "Space", "#clear-history"],
  ["cancel", "refocused", "Space", '[data-task-action="cancel"]'],
  ["retry", "reopened", "pointer", '[data-history-shortcut="retry"]'],
  ["retry", "retrusted", "Space", '[data-history-shortcut="retry"]'],
  ["retry", "retrusted", "pointer", '[data-history-shortcut="retry"]'],
]) test(`a late ${gesture} release cannot ${action} after the panel is ${mode}`, async (t) => {
  const page = await openPanel(t, { width: 390, height: 760 });
  await page.evaluate((running) => window.__addChatJob({
    source: "cli", ...(running ? {} : { status: "failed", finishedAt: 300 }),
  }), action === "cancel");
  await page.locator(action === "cancel" ? "#tab-task" : "#tab-history").click();
  if (action !== "cancel") await page.locator(".history-item").waitFor();
  const button = page.locator(selector);
  await button.focus();
  assert.equal(await button.isEnabled(), true);
  if (gesture === "pointer") {
    await button.hover();
    await page.mouse.down();
  } else await page.keyboard.down(gesture);
  await page.evaluate((mode) => {
    if (mode === "refocused") {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
    } else if (mode === "retrusted") {
      window.__emit("context.changed", { trusted: false });
      window.__emit("context.changed", { trusted: true });
    } else {
      window.__emit("context.changed", { visible: false });
      if (mode === "reopened") window.__emit("context.changed", { visible: true });
    }
  }, mode);
  if (gesture === "pointer") await page.mouse.up();
  else await page.keyboard.up(gesture);
  if (mode === "hidden") await page.evaluate(() => window.__emit("context.changed", { visible: true }));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((call) => call.action !== "list")), []);
  assert.equal(await button.evaluate((node) => node.matches(":active")), false);
  if (gesture === "pointer") await button.click();
  else await button.press(gesture);
  await page.waitForFunction((action) => window.__serviceCalls.some((c) => c.action === action), action);
  assert.deepEqual(await sharedCalls(page, action), [{ action, id: chatId, expectedAttempt: 1 }]);
});

test("a late directory grant cannot retry across trust loss but a fresh retry can finish", async (t) => {
  const page = await openPanel(t, {
    width: 320, height: 644, projectCases: { "": { trusted: true, hasConsole: false } },
  });
  await page.evaluate(() => window.__addChatJob({ source: "cli", status: "failed", finishedAt: 300 }));
  await page.locator("#tab-history").click();
  const retry = page.locator('[data-history-shortcut="retry"]');
  await retry.waitFor();
  await page.evaluate(() => { window.__startupFault = { method: "filesystem.getKnownDirectory" }; });
  await retry.click();
  await page.waitForFunction(() => window.__startupWaiting > 0);
  await page.evaluate(() => {
    window.__emit("context.changed", { trusted: false });
    window.__emit("context.changed", { trusted: true });
    window.__releaseStartup();
  });
  await page.waitForFunction(() => document.querySelector(".history-item")?.getAttribute("aria-busy") !== "true");
  assert.deepEqual(await sharedCalls(page, "retry"), []);
  assert.match(await page.locator("#history-action-status").textContent(), /信任/);
  // This second gesture reaches the service before revocation. Its accepted
  // worker must stay independent, even if its receipt arrives after restoration.
  await page.evaluate(() => { window.__holdAction = "retry"; });
  await retry.click();
  await page.waitForFunction(() => window.__releaseAction);
  await page.evaluate(() => {
    window.__emit("context.changed", { trusted: false });
    window.__emit("context.changed", { trusted: true });
    window.__releaseAction();
  });
  await page.waitForFunction(() => !document.querySelector(".history-item"));
  assert.deepEqual(await sharedCalls(page, "retry"), [{ action: "retry", id: chatId, expectedAttempt: 1 }]);
  assert.deepEqual(await sharedCalls(page, "cancel"), []);
  assert.deepEqual(await hostCalls(page, "process.cancel"), []);
  assert.equal(await page.evaluate((id) => window.__jobs[id].attempt, chatId), 2);
});

test("a trust change during a batch keeps the accepted job and waits for a new gesture", async (t) => {
  const page = await openPanel(t);
  await page.evaluate((id) => {
    window.__addChatJob({ source: "cli", status: "pending" });
    window.__jobs[id] = window.__chatJob({ id, source: "cli", status: "pending" });
    window.__holdAction = "start";
  }, hostId);
  await page.locator("#tab-task").click();
  const button = page.locator("#shared-start-pending");
  await button.click();
  await page.waitForFunction(() => window.__releaseAction);
  await page.evaluate(() => {
    window.__emit("context.changed", { trusted: false });
    window.__emit("context.changed", { trusted: true });
    window.__releaseAction();
  });
  await page.waitForFunction(() => !document.querySelector("#shared-start-pending").disabled);
  assert.equal((await sharedCalls(page, "start")).length, 1);
  await button.click();
  await page.waitForFunction(() => window.__serviceCalls.filter((c) => c.action === "start").length === 2);
  assert.deepEqual((await sharedCalls(page, "start")).map((c) => c.id).sort(), [chatId, hostId]);
  assert.deepEqual(await sharedCalls(page, "cancel"), []);
});

test("a direct Chat cancellation can use a hidden panel before environment probes finish", async (t) => {
  const page = await openHiddenPanel(t, {
    startupFault: { method: "process.get", entry: "entry-download-environment" },
  });
  await page.evaluate((id) => {
    window.__addChatJob({ source: "cli", attempt: 2 });
    void window.__tools.cancel_video_download({ queueId: `cli:${id}` })
      .then((receipt) => { window.__cancelled = receipt; });
  }, chatId);
  await page.waitForFunction(() => window.__cancelled && window.__startupWaiting);
  assert.equal(await page.evaluate(() => window.__cancelled.cancelRequested), true);
  assert.equal((await sharedCalls(page, "list")).length, 1);
  assert.deepEqual(await sharedCalls(page, "cancel"), [{ action: "cancel", id: chatId, expectedAttempt: 2 }]);
  await page.evaluate(() => window.__releaseStartup());
  await ready(page);
  assert.deepEqual(await hostCalls(page, "tasks.start"), []);
});

test("a hidden first-use refresh forces the initial probe only once", async (t) => {
  const page = await openHiddenPanel(t);
  const receipt = await page.evaluate(() => window.__tools.refresh_video_download_dependencies());
  assert.equal(receipt.ready, true);
  await page.waitForFunction(() => window.__environmentCalls.some((call) => call.includeLatest));
  const local = await page.evaluate(() => window.__environmentCalls.filter((input) => !input.includeLatest));
  assert.deepEqual(local.map((call) => call.action), ["refresh"]);
  assert.equal((await sharedCalls(page, "list")).length, 1);
});

test("closing before first display discards the deferred native startup", async (t) => {
  const page = await openHiddenPanel(t);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("pagehide"));
    window.__emit("context.changed", { visible: true });
  });
  await page.waitForTimeout(350);
  assert.deepEqual(await hostCalls(page, "process.spawn"), []);
});

test("mobile startup names pending Host, task and record reads without claiming missing tools", async (t) => {
  for (const [method, label] of [
    ["context.get", "正在连接宿主…"],
    ["agent.task.list", "正在读取任务状态…"],
    ["storage.get", "正在读取下载记录…"],
  ]) {
    const page = await openPanel(t, {
      width: 390,
      height: 844,
      startupFault: { method },
      waitForReady: false,
    });
    await page.waitForFunction(() => window.__startupWaiting > 0);
    await page.waitForFunction(
      (label) => document.querySelector("#refresh-versions").textContent === label,
      label,
    );
    await page.locator('[data-tab="task"]').click();
    assert.equal(await page.locator(".app-shell").getAttribute("data-active-tab"), "task");
    assert.equal(await page.locator("#installed-ytdlp-version").textContent(), "尚未确认");
    assert.equal(await page.locator("#refresh-versions").isDisabled(), true);
    await page.evaluate(() => window.__releaseStartup());
    await ready(page);
    await page.close();
  }
});

test("a pending AI model list does not block the download environment", async (t) => {
  const page = await openPanel(t, {
    width: 390,
    height: 844,
    startupFault: { method: "agent.task.models" },
  });
  assert((await page.evaluate(() => window.__startupWaiting)) > 0);
  assert.equal(await page.locator("#environment-status").textContent(), "已就绪");
  await page.evaluate(() => window.__releaseStartup());
});

test("a failed bootstrap stays unverified and one explicit retry restores initialization", async (t) => {
  const page = await openPanel(t, {
    width: 390,
    height: 844,
    startupFault: { method: "agent.task.list", mode: "reject", message: "任务状态暂不可用" },
    waitForReady: false,
  });
  await page.waitForFunction(() => document.querySelector("#refresh-versions").textContent === "重试检查");
  assert.equal(await page.locator("#environment-status").textContent(), "检查未完成");
  assert.equal(await page.locator("#installed-ytdlp-version").textContent(), "尚未确认");
  assert.match(await page.locator("#download-readiness").textContent(), /任务状态暂不可用/);
  assert.deepEqual(await hostCalls(page, "process.spawn"), []);
  await page.evaluate(() => window.__releaseStartup());
  await page.locator("#environment-details > summary").click();
  await page.locator("#refresh-versions").click();
  await ready(page);
  assert.equal(await page.locator("#form-error").isHidden(), true);
  assert.equal((await page.evaluate(() => window.__environmentCalls)).filter((x) => !x.includeLatest).length, 1);
});

test("pending native startup names the request and rejection requires a visible manual retry", async (t) => {
  for (const entry of ["entry-download-service", "entry-download-environment"]) {
    const page = await openPanel(t, {
      width: 390,
      height: 844,
      startupFault: { method: "process.spawn", entry },
      waitForReady: false,
    });
    await page.waitForFunction(() => window.__startupWaiting > 0);
    assert.equal(await page.locator("#refresh-versions").textContent(), "正在请求运行…");
    assert.match(await page.locator("#download-readiness").textContent(), /如有确认，请在宿主界面完成/);
    assert.equal(await page.locator("#refresh-versions").isDisabled(), true);
    // A spawn still pending after the short grace period is waiting on the Host prompt.
    const notice = page.locator("#execution-consent-notice");
    await notice.waitFor({ state: "visible" });
    assert.equal(await notice.getAttribute("data-state"), "waiting");
    assert.match(await notice.textContent(), /等待确认.*如果 CodeShell 显示了确认框.*确认执行/s);
    assert.equal(await page.locator("#execution-consent-retry").isHidden(), true);
    const before = (await hostCalls(page, "process.spawn")).length;
    await page.evaluate(() => window.__tools.refresh_video_download_dependencies({}));
    assert.equal((await hostCalls(page, "process.spawn")).length, before);
    await page.evaluate(() => window.__releaseStartup({ code: "OPERATION_FAILED", message: "User denied running node" }));
    await page.waitForFunction(() => !document.querySelector("#refresh-versions").disabled);
    // Refused consent is reported as missing permission, never as missing tools.
    assert.equal(await page.locator("#refresh-versions").textContent(), "允许并重新检测");
    assert.equal(await notice.getAttribute("data-state"), "declined");
    assert.equal(await notice.isVisible(), true);
    assert.match(await notice.textContent(), /需要先允许 Mimi Download 在电脑上运行 node/);
    for (const id of ["#installed-ytdlp-version", "#ffmpeg-status"])
      assert.equal(await page.locator(id).textContent(), "未获允许运行");
    assert.equal(await page.locator("#runtime-badge span").textContent(), "需要允许运行");
    assert.equal(await page.locator("#setup-card").isHidden(), true);
    assert.doesNotMatch(await page.locator("body").innerText(), /Unavailable|安装 yt-dlp/);
    await page.waitForTimeout(700);
    assert.equal((await hostCalls(page, "process.spawn")).length, before);
    await page.locator("#execution-consent-retry").click();
    await ready(page);
    assert.equal(await notice.isHidden(), true);
    await page.close();
  }
});

test("initialization retry shares a coordinator refresh already started by a task event", async (t) => {
  const page = await openPanel(t, {
    startupFault: { method: "tasks.queue.get", mode: "reject" },
    waitForReady: false,
  });
  await page.waitForFunction(() => document.querySelector("#refresh-versions").textContent === "重试检查");
  await page.evaluate(() => {
    window.__startupFault = { method: "tasks.queue.get" };
    window.__emit("tasks.changed", {
      id: "observed-task",
      entry: { name: "download-runtime" },
      status: "running",
    });
  });
  await page.waitForFunction(() => window.__startupWaiting === 1);
  await page.locator("#environment-details > summary").click();
  await page.locator("#refresh-versions").click();
  await page.waitForFunction(() => document.querySelector("#refresh-versions").textContent === "正在读取下载记录…");
  await page.waitForTimeout(600); // Beyond the coordinator's normal 450ms call spacing.
  assert.equal(await page.evaluate(() => window.__startupWaiting), 1);
  await page.evaluate(() => window.__releaseStartup());
  await ready(page);
  assert.deepEqual(await hostCalls(page, "tasks.start"), []);
});

test("automatic list reads yield to a stalled environment helper and resume after it exits", async (t) => {
  const page = await openPanel(t, {
    startupFault: { method: "process.end", entry: "entry-download-environment" },
    waitForReady: false,
  });
  await page.waitForFunction(() => window.__startupWaiting > 0);
  const before = (await sharedCalls(page, "list")).length;
  await page.waitForTimeout(750); // More than two observation ticks in this fixture.
  const after = (await sharedCalls(page, "list")).length;
  await page.evaluate(() => window.__releaseStartup());
  await ready(page);
  await page.waitForFunction(
    (reads) => window.__serviceCalls.filter((input) => input.action === "list").length > reads,
    after,
  );
  assert.equal(after, before);
  assert.deepEqual(await hostCalls(page, "process.cancel"), []);
  assert.deepEqual(await hostCalls(page, "tasks.start"), []);
});

test("an accepted environment process shows checking and a Host timeout clears that state", async (t) => {
  const page = await openPanel(t, {
    width: 390,
    height: 844,
    startupFault: { method: "process.get", entry: "entry-download-environment" },
    waitForReady: false,
  });
  await page.waitForFunction(() => window.__startupWaiting > 0);
  assert.equal(await page.locator("#refresh-versions").textContent(), "正在检测 yt-dlp 与 ffmpeg…");
  await page.evaluate(() => window.__releaseStartup({ code: "TIMEOUT", message: "Host request timed out" }));
  await page.waitForFunction(() => !document.querySelector("#refresh-versions").disabled);
  assert.equal(await page.locator("#environment-status").textContent(), "检查未完成");
  assert.equal((await hostCalls(page, "process.cancel")).length, 1);
  if (!(await page.locator("#environment-details").evaluate((node) => node.open)))
    await page.locator("#environment-details > summary").click();
  await page.locator("#refresh-versions").click();
  await ready(page);
});

test("a timed-out version check is distinct from a missing tool and refresh can recover", async (t) => {
  const page = await openPanel(t);
  await page.locator("#environment-details > summary").click();
  for (const [failure, status, setup] of [
    ["timeout", "检查失败", /yt-dlp 检查超时.*刷新环境/],
    ["not-found", "缺少依赖", /缺少 yt-dlp/],
  ]) {
    await page.evaluate((failure) => {
      window.__environmentFailure = failure;
    }, failure);
    await page.locator("#refresh-versions").click();
    await page.waitForFunction(
      (status) => document.querySelector("#environment-status").textContent === status,
      status,
    );
    assert.match(await page.locator("#setup-status").textContent(), setup);
    if (failure === "timeout") {
      assert.equal(await page.locator("#installed-ytdlp-version").textContent(), "检查超时");
      assert.doesNotMatch(await page.locator("#setup-status").textContent(), /缺少|未安装/);
    }
  }
  await page.evaluate(() => {
    window.__environmentFailure = "";
  });
  await page.locator("#refresh-versions").click();
  await ready(page);
  assert.equal(await page.locator("#environment-status").textContent(), "已就绪");
  assert.ok(
    await page.evaluate(() =>
      window.__environmentCalls.some((input) => input.action === "refresh"),
    ),
  );
});

for (const width of [390, 1280])
  test(`Chat tasks appear automatically in the shared task list and history at ${width}px`, async (t) => {
    const page = await openPanel(t, { width });
    await page.evaluate(() => window.__addChatJob());
    await page.locator('[data-tab="task"]').click();
    const row = page.locator(`[data-task-id="cli:${chatId}"]`);
    await row.waitFor();
    assert.equal(await page.locator("#task-tab-indicator").isVisible(), true);
    assert.equal(await page.locator("#task-tab-indicator").textContent(), "1");
    const update = await page.evaluate(() => window.__tools.update_video_download_dependencies({}));
    assert.equal(update.status, "busy", "direct setup waits for the observed Chat worker");
    assert.equal(await page.locator("#task-title").textContent(), "Chat fixture video");
    assert.match(await row.innerText(), /Chat fixture video.*42%/s);
    await mkdir(resolve(root, "artifacts/video-download/unified-runtime"), { recursive: true });
    await page.screenshot({
      path: resolve(root, `artifacts/video-download/unified-runtime/tasks-${width}.png`),
      fullPage: true,
    });
    await row.locator('[data-task-action="open"]').click();
    assert.equal(await page.locator("#task-title").textContent(), "Chat fixture video");
    assert.match(await page.locator("#task-status").textContent(), /下载/);
    await page.evaluate(() =>
      window.__addChatJob({
        status: "completed",
        finishedAt: 300,
        progress: { fraction: 1, message: "下载完成。" },
        files: [{ path: "/fixture/project/downloads/chat.mp4", bytes: 123, status: "present" }],
      }),
    );
    await page.locator('[data-tab="history"]').click();
    const history = page.locator(`.history-item[data-history-id="cli:${chatId}"]`);
    await history.waitFor();
    assert.match(await history.textContent(), /聊天/);
    assert.equal(await page.locator("#task-tab-indicator").isHidden(), true);
    assert.equal(await page.locator("#cli-jobs").count(), 0);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    assert.equal((await hostCalls(page, "tasks.start")).length, 0);
    await page.screenshot({
      path: resolve(root, `artifacts/video-download/unified-runtime/history-${width}.png`),
      fullPage: true,
    });
  });

test("panel public downloads and save-only drafts use the same service store without Host task admission", async (t) => {
  const page = await openPanel(t);
  await addDownload(page, { saveOnly: true });
  await page.waitForFunction(() =>
    Object.values(window.__jobs).some((job) => job.status === "pending"),
  );
  const [submitted] = await sharedCalls(page, "submit");
  assert.equal(submitted.start, false);
  assert.equal(submitted.source, "panel");
  assert.equal((await hostCalls(page, "tasks.start")).length, 0);
  assert.equal(
    await page.evaluate(() => window.__storage["video-download.library.v2"]?.queue.length || 0),
    0,
  );
  await page.locator('[data-tab="task"]').click();
  await page.locator('[data-task-action="start"]').click();
  await page.waitForFunction(() =>
    Object.values(window.__jobs).some((job) => job.status === "queued"),
  );
  const [started] = await sharedCalls(page, "start");
  assert.equal(started.expectedAttempt, 1);
  await page.reload();
  await ready(page);
  assert.equal(await page.locator(".task-overview-item").count(), 1);
  assert.equal(
    (await sharedCalls(page, "submit")).length,
    0,
    "reopen observes existing work without admitting it again",
  );
  assert.equal(
    await page.evaluate(() => window.__environmentCalls.every((input) => input.action === "get")),
    true,
  );
});

test("a stale task button cannot cancel a CLI retry while scheduled observations are paused", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() => window.__addChatJob({ source: "cli" }));
  await page.locator("#tab-task").click();
  const row = page.locator(`[data-task-id="cli:${chatId}"]`);
  await row.waitFor();
  await page.evaluate(() => {
    window.__emit("context.changed", { visible: false });
    window.__addChatJob({ source: "cli", status: "queued", attempt: 2 });
  });
  await row.locator('[data-task-action="cancel"]').click();
  await page.waitForFunction(() => window.__serviceCalls.some((call) => call.action === "cancel"));
  assert.deepEqual(await sharedCalls(page, "cancel"), [{ action: "cancel", id: chatId, expectedAttempt: 1 }]);
  await page.waitForFunction(() => document.querySelector("#shared-queue-feedback").textContent.includes("轮次已变化"));
  assert.equal(await row.getAttribute("data-state"), "queued");
  assert.equal(await page.evaluate((id) => window.__jobs[id].cancelRequestedAt, chatId), undefined);
});

test("cancel waits for worker truth and retry/check/archive target the shared record", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() => window.__addChatJob());
  await page.locator('[data-tab="task"]').click();
  const row = page.locator(`[data-task-id="cli:${chatId}"]`);
  await row.locator('[data-task-action="cancel"]').click();
  await page.waitForFunction(() => window.__jobs[Object.keys(window.__jobs)[0]].cancelRequestedAt);
  assert.equal(await row.getAttribute("data-state"), "running");
  assert.match(
    await row.locator(".task-overview-status").textContent(),
    /正在取消.*等待进程退出/,
    "an acknowledged cancel request must be visible while worker exit is still unconfirmed",
  );
  assert.equal(await row.locator('[data-task-action="cancel"]').isDisabled(), true);
  assert.match(await page.locator("#task-kicker").innerText(), /正在取消/);
  const queuedRow = page.locator(`[data-queue-id="cli:${chatId}"].queue-item`);
  assert.equal(await queuedRow.locator('[data-queue-action="cancel"]').isDisabled(), true);
  assert.equal((await hostCalls(page, "tasks.cancel")).length, 0);
  await page.evaluate(() => window.__addChatJob({ status: "cancelled", cancelRequestedAt: 250, finishedAt: 300 }));
  await page.locator('[data-tab="history"]').click();
  const history = page.locator(`.history-item[data-history-id="cli:${chatId}"]`);
  await history.waitFor();
  assert.equal(
    await row.count(),
    0,
    "cancelled CLI work moves out of active tasks and into history",
  );
  assert.equal(await history.locator(".history-status").innerText(), "已取消");
  assert.doesNotMatch(await page.locator("#task-kicker").textContent(), /正在取消/);
  await history.locator('[data-history-shortcut="retry"]').click();
  await page.waitForFunction(() => window.__jobs[Object.keys(window.__jobs)[0]].attempt === 2);
  await page.locator("#page-task").waitFor({ state: "visible" });
  await row.waitFor();
  assert.equal(await row.getAttribute("data-state"), "queued");
  assert.deepEqual((await sharedCalls(page, "retry"))[0], {
    action: "retry",
    id: chatId,
    expectedAttempt: 1,
  });
  await page.evaluate(() =>
    window.__addChatJob({
      status: "completed",
      attempt: 2,
      finishedAt: 400,
      files: [{ path: "/fixture/project/downloads/chat.mp4", bytes: 123 }],
    }),
  );
  await page.locator('[data-tab="history"]').click();
  await history.waitFor();
  assert.equal(
    await row.count(),
    0,
    "completed CLI work stays in history until explicitly archived",
  );
  await history.locator(".history-menu summary").click();
  await history.locator('[data-history-action="check"]').click();
  await page.waitForFunction(() => window.__serviceCalls.some((input) => input.action === "check"));
  await history.locator(".history-menu summary").click();
  await history.locator('[data-history-action="delete"]').click();
  await history.waitFor({ state: "detached" });
  assert.equal((await sharedCalls(page, "archive"))[0].id, chatId);
  assert.equal((await sharedCalls(page, "archive"))[0].expectedAttempt, 2);
  assert.equal((await sharedCalls(page, "check"))[0].expectedAttempt, 2);
  assert.equal(
    await page.evaluate(() => window.__jobs[Object.keys(window.__jobs)[0]].files.length),
    1,
  );
  await page.reload();
  await ready(page);
  assert.equal(
    await page.locator(".history-item").count(),
    0,
    "archived records do not reappear on scanning or reload",
  );
});

test("Chat context retains shared completion receipts and reads them without resubmitting work", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() => window.__addChatJob());
  await page.locator(`[data-task-id="cli:${chatId}"]`).waitFor({ state: "attached" });
  const running = await page.evaluate(() => window.__tools.get_video_download_context());
  assert.equal(running.queue.find((item) => item.id === `cli:${chatId}`).terminal, false);
  await page.evaluate(() =>
    window.__addChatJob({
      status: "completed",
      finishedAt: 300,
      progress: { fraction: 1, message: "下载完成。" },
      files: [{ path: "/fixture/project/downloads/chat.mp4", bytes: 123, status: "present" }],
      filesComplete: true,
    }),
  );
  const history = page.locator(`.history-item[data-history-id="cli:${chatId}"]`);
  await history.waitFor({ state: "attached" });
  const observation = await page.evaluate(async () => {
    const before = window.__serviceCalls.length;
    const context = await window.__tools.get_video_download_context();
    await window.__tools.get_video_download_context();
    return { context, newCalls: window.__serviceCalls.slice(before) };
  });
  const completed = observation.context.queue.find((item) => item.id === `cli:${chatId}`);
  assert.ok(completed, "completion must remain discoverable after the task moves into history");
  assert.equal(completed.status, "completed");
  assert.equal(completed.terminal, true);
  assert.equal(completed.finishedAt, 300);
  assert.equal(completed.filesComplete, true);
  assert.deepEqual(
    completed.files.map(({ path, bytes, status }) => ({ path, bytes, status })),
    [{ path: "/fixture/project/downloads/chat.mp4", bytes: 123, status: "present" }],
  );
  assert.equal(observation.context.sharedObservation.ready, true);
  assert.equal(observation.context.sharedObservation.error, null);
  assert.ok(observation.context.sharedObservation.updatedAt > 0);
  assert.ok(
    observation.newCalls.every(({ action }) => ["list", "queue"].includes(action)),
    "reading context cannot submit, retry or otherwise mutate a shared task",
  );
  await page.evaluate((id) => {
    window.__jobs[id].archivedAt = Date.now();
  }, chatId);
  await history.waitFor({ state: "detached" });
  const archived = await page.evaluate(() => window.__tools.get_video_download_context());
  assert.equal(
    archived.queue.some((item) => item.id === `cli:${chatId}`),
    false,
  );
});

test("Chat context bounds large playlist receipts and can still select an omitted task by ID", async (t) => {
  const page = await openPanel(t);
  const source = await page.evaluate(() => {
    const ids = [];
    for (let index = 0; index < 210; index++) {
      const id = `23456789-2345-4567-8901-${String(index + 1).padStart(12, "0")}`;
      ids.push(id);
      window.__jobs[id] = window.__chatJob({
        id,
        status: "completed",
        title: `Playlist ${index} ${"long title ".repeat(45)}`,
        outputDirectory: `/fixture/project/downloads/${"long-directory-".repeat(80)}/${index}`,
        finishedAt: 300 + index,
        filesComplete: true,
        files: index < 10
          ? Array.from({ length: 200 }, (_, fileIndex) => ({
              path: `/fixture/project/downloads/${index}/${"片".repeat(500)}-${fileIndex}.mp4`,
              bytes: 123 + fileIndex,
              status: "present",
            }))
          : [],
      });
    }
    window.__listTruncated = true;
    window.__listWarnings = [{ id: "unreadable-record", code: "RECORD_TOO_LARGE" }];
    return {
      ids,
      bytes: new TextEncoder().encode(JSON.stringify(Object.values(window.__jobs))).length,
    };
  });
  assert.ok(source.bytes > 512 * 1024, "the full playlist inventory exceeds an agent tool receipt");
  await page.waitForFunction(() =>
    document.querySelectorAll(".history-item").length === 210 &&
    document.querySelector("#shared-service-status").textContent.includes("列表仅显示当前范围"),
  );
  const context = await page.evaluate(() => window.__tools.get_video_download_context());
  assert.ok(Buffer.byteLength(JSON.stringify(context)) < 512 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(context.queue)) <= 256 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(context.queue.flatMap((item) => item.files))) <= 64 * 1024);
  assert.equal(context.queueTotal, 210);
  assert.equal(context.queueTruncated, true);
  assert.ok(context.queue.length < context.queueTotal);
  assert.ok(context.queue.every((item) => item.files.length <= 5));
  assert.equal(context.sharedObservation.truncated, true);
  assert.deepEqual(context.sharedObservation.warnings, [{ id: "unreadable-record", code: "RECORD_TOO_LARGE" }]);

  const omittedId = source.ids.find((id) => !context.queue.some((item) => item.id === `cli:${id}`));
  assert.ok(omittedId, "the queue byte limit must omit at least one known record");
  const selected = await page.evaluate(async ({ omittedId, playlistId }) => {
    const before = window.__serviceCalls.length;
    const omitted = await window.__tools.get_video_download_context({ queueId: `cli:${omittedId}` });
    const playlist = await window.__tools.get_video_download_context({ queueId: `cli:${playlistId}` });
    return { omitted, playlist, newCalls: window.__serviceCalls.slice(before) };
  }, { omittedId, playlistId: source.ids[0] });
  assert.equal(selected.omitted.queueTotal, 1);
  assert.equal(selected.omitted.queueTruncated, false);
  assert.equal(selected.omitted.queue.length, 1);
  assert.equal(selected.omitted.queue[0].id, `cli:${omittedId}`);
  assert.equal(selected.omitted.queue[0].cliJobId, omittedId);
  const playlist = selected.playlist.queue[0];
  assert.equal(playlist.id, `cli:${source.ids[0]}`);
  assert.equal(playlist.fileCount, 200);
  assert.equal(playlist.files.length, 5);
  assert.equal(playlist.filesTruncated, true);
  assert.ok(selected.newCalls.every(({ action }) => ["list", "queue"].includes(action)));
  assert.equal((await sharedCalls(page, "submit")).length, 0);
});

test("Chat can cancel a shared task by ID without selecting its details", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() => window.__addChatJob());
  await page.locator(`[data-task-id="cli:${chatId}"]`).waitFor({ state: "attached" });
  const result = await page.evaluate(async (id) => {
    try {
      return await window.__tools.cancel_video_download({ queueId: `cli:${id}` });
    } catch (error) {
      return {
        error: error.message,
        context: await window.__tools.get_video_download_context(),
        jobs: window.__jobs,
      };
    }
  }, chatId);
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.equal(result.queueId, `cli:${chatId}`);
  assert.equal((await sharedCalls(page, "cancel"))[0].id, chatId);
  assert.equal((await sharedCalls(page, "cancel"))[0].expectedAttempt, 1);
  assert.equal((await hostCalls(page, "tasks.cancel")).length, 0);
});

test("a lost submission reply retains its correlation key until the caller can confirm the accepted task", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() => {
    window.__lostSubmit = true;
    window.__hideJobsReads = 1000;
  });
  await addDownload(page);
  await page.waitForFunction(() =>
    document.querySelector("#form-error").textContent.includes("核对"),
  );
  assert.equal((await sharedCalls(page, "submit")).length, 1);
  await page.locator("#download-button").click();
  await page.waitForFunction(
    () => window.__serviceCalls.filter((input) => input.action === "submit").length === 2,
  );
  await page.evaluate(() => {
    window.__hideJobsReads = 0;
  });
  const calls = await sharedCalls(page, "submit");
  assert.equal(
    calls[0].requestKey,
    calls[1].requestKey,
    "an uncertain accepted request must not acquire a new admission key",
  );
  assert.equal(await page.evaluate(() => Object.keys(window.__jobs).length), 1);
  assert.equal((await hostCalls(page, "tasks.start")).length, 0);
});

test("shared history opens only a checked project-relative resource and retains its page preview cache", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() =>
    window.__addChatJob({
      status: "completed",
      finishedAt: 300,
      files: [{ path: "/fixture/project/downloads/chat.mp4", bytes: 123, status: "present" }],
    }),
  );
  await page.locator('[data-tab="history"]').click();
  const history = page.locator(`.history-item[data-history-id="cli:${chatId}"]`);
  await history.locator('[data-history-shortcut="play"]').click();
  await page.waitForFunction(() => window.__calls.some((call) => call.method === "resources.open"));
  const [capture] = await hostCalls(page, "resources.capture");
  assert.deepEqual(capture.args, {
    directoryHandle: "project-grant",
    path: "downloads/chat.mp4",
    expectedBytes: 123,
  });
  await new Promise((done) => setTimeout(done, 180));
  await history.locator('[data-history-shortcut="play"]').click();
  await page.waitForFunction(
    () => window.__calls.filter((call) => call.method === "resources.open").length === 2,
  );
  assert.equal((await hostCalls(page, "resources.capture")).length, 1);
  assert.equal(
    (await hostCalls(page, "process.spawn")).every((call) => call.args.entryHandle),
    true,
  );
});

test("a changed CLI file drops its cached preview and cannot open until it passes a fresh check", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() =>
    window.__addChatJob({
      status: "completed",
      finishedAt: 300,
      files: [{ path: "/fixture/project/downloads/chat.mp4", bytes: 123, status: "present" }],
    }),
  );
  await page.locator('[data-tab="history"]').click();
  const history = page.locator(`.history-item[data-history-id="cli:${chatId}"]`);
  await history.locator('[data-history-shortcut="play"]').click();
  await page.waitForFunction(
    () => window.__calls.filter((call) => call.method === "resources.open").length === 1,
  );
  await page.evaluate(() => {
    window.__fileStatus = "changed";
  });
  await history.locator('[data-history-shortcut="play"]').click();
  await page.waitForFunction(() =>
    document.querySelector("#history-action-status").textContent.includes("变化"),
  );
  assert.equal((await hostCalls(page, "resources.open")).length, 1);
  assert.equal((await hostCalls(page, "resources.capture")).length, 1);
  await page.evaluate(() => {
    window.__fileStatus = "present";
  });
  if (!(await history.locator(".history-files").evaluate((node) => node.open)))
    await history.locator(".history-row-heading").click();
  await history.locator('[data-history-action="open"]').click();
  await page.waitForFunction(
    () => window.__calls.filter((call) => call.method === "resources.open").length === 2,
  );
  assert.equal(
    (await hostCalls(page, "resources.capture")).length,
    2,
    "a changed file cannot reuse the earlier asset reference",
  );
});

test("idle reads keep a selected history UUID intact and show external edits with the same timestamp", async (t) => {
  const page = await openPanel(t, { width: 360, height: 760 });
  await page.evaluate(() => window.__addChatJob({
    source: "cli", title: "Original", status: "failed", finishedAt: 300,
  }));
  await page.locator("#tab-history").click();
  const row = page.locator(".history-item");
  await row.locator(".history-row-heading").press("Enter");
  const reads = await row.locator(".shared-identity code").evaluate((code) => {
    window.__selectedId = code;
    const range = document.createRange();
    range.selectNodeContents(code);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return window.__serviceCalls.filter((call) => call.action === "list").length;
  });
  await page.waitForFunction(
    (count) => window.__serviceCalls.filter((call) => call.action === "list").length >= count + 2,
    reads,
  );
  assert.equal(await page.evaluate(() => window.__selectedId.isConnected), true);
  assert.equal(await page.evaluate(() => window.getSelection().toString()), chatId);
  await page.evaluate((id) => { window.__jobs[id].title = "Edited"; }, chatId);
  await row.getByText("Edited", { exact: true }).waitFor();
  assert.equal(await row.locator(".history-files[open]").count(), 1);
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((call) => call.action !== "list")), []);
});

test("the selected UUID follows only its own failed attempt through active refreshes and reordering", async (t) => {
  const page = await openIdlePanel(t, { width: 320, height: 644 });
  const peer = "87654321-1234-4567-8901-123456789abc";
  await page.evaluate(async ({ peer, hostId }) => {
    const job = { source: "cli", status: "failed", title: "Same", finishedAt: 300, attempt: 3 };
    window.__addChatJob(job);
    window.__jobs[peer] = window.__chatJob({ ...job, id: peer, finishedAt: 200 });
    window.__jobs[hostId] = window.__chatJob({ id: hostId, source: "cli" });
    await window.__tickList(1);
  }, { peer, hostId });
  await page.locator("#tab-history").click();
  await page.locator("#history-search").fill("#789abc");
  const row = page.locator(`.history-item[data-history-id="cli:${chatId}"]`);
  const code = row.locator(".shared-identity code");
  const selection = () => page.evaluate(() => window.getSelection().toString());
  await row.locator(".history-row-heading").press("Enter");
  await page.keyboard.press("Tab");
  assert.equal(await selection(), chatId);
  await code.click();
  assert.equal(await selection(), chatId);
  await page.keyboard.press("Enter");
  assert.deepEqual(await sharedCalls(page, "retry"), []);
  await page.evaluate(async (peer) => {
    window.__jobs[peer].finishedAt = 500;
    await window.__tickList(2);
  }, peer);
  assert.equal(await code.evaluate((node) => document.activeElement === node), true);
  assert.equal(await selection(), chatId);
  const box = await code.boundingBox();
  assert.ok(box && box.y >= 0 && box.y + box.height <= 644);
  await page.evaluate(async (id) => {
    window.__jobs[id].attempt++;
    await window.__tickList(1);
  }, chatId);
  assert.equal(await selection(), "");
  assert.equal(await row.locator(".history-row-heading:focus").count(), 1);
  await code.click();
  await page.evaluate(() => window.__tickList(1));
  assert.equal(await selection(), chatId);
  await page.evaluate(async (id) => {
    window.__jobs[id].archivedAt = 600;
    window.__listTruncated = true;
    await window.__tickList(1);
  }, chatId);
  assert.equal(await selection(), "");
  assert.equal(await page.locator("#history-search:focus").inputValue(), "#789abc");
  assert.equal(await page.locator(".history-item").getAttribute("data-history-id"), "cli:" + peer);
  // The CLI filter can still return suffix peers beyond the panel's 100-record window.
  assert.ok((await page.locator(".history-source-label").innerText()).includes(peer));
  assert.ok((await page.locator('[data-history-shortcut="retry"]').getAttribute("aria-label")).includes(peer));
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((c) => c.action !== "list")), []);
});

test("polling preserves an open history menu and its keyboard focus", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() =>
    window.__addChatJob({
      status: "completed",
      finishedAt: 300,
      files: [{ path: "/fixture/project/downloads/chat.mp4", bytes: 123, status: "present" }],
    }),
  );
  await page.locator('[data-tab="history"]').click();
  const history = page.locator(`.history-item[data-history-id="cli:${chatId}"]`);
  await history.locator(".history-menu summary").click();
  await history.locator('[data-history-action="delete"]').focus();
  const reads = (await sharedCalls(page, "list")).length;
  await page.waitForFunction(
    (reads) => window.__serviceCalls.filter((input) => input.action === "list").length >= reads + 2,
    reads,
  );
  assert.equal(await history.locator(".history-menu").evaluate((node) => node.open), true);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.historyAction), "delete");
  await page.keyboard.press("Escape");
  assert.equal(await history.locator(".history-menu").evaluate((node) => node.open), false);
  assert.equal(
    await page.evaluate(() => document.activeElement.matches(".history-menu > summary")),
    true,
  );
});

test("Cookie downloads retain the authorized Host task channel alongside shared public records", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() => {
    window.__cookies = [
      { id: "youtube-account", label: "Fixture YouTube", revision: "a".repeat(64), cookieCount: 4 },
    ];
    window.__addChatJob();
  });
  await page.locator("#url-input").fill(videoUrl);
  await page.locator("#download-options > summary").click();
  await page.locator("#cookie-refresh").click();
  await page.locator("#cookie-select").selectOption("youtube-account");
  await page.locator("#download-button").click();
  await page.waitForFunction(() => window.__calls.some((call) => call.method === "tasks.start"));
  const [start] = await hostCalls(page, "tasks.start");
  assert.equal(start.args.input.request.useSavedLogin, true);
  assert.equal(start.args.input.cookieArgument.credentialId, "youtube-account");
  assert.equal(start.args.input.cookieArgument.revision, "a".repeat(64));
  assert.equal((await sharedCalls(page, "submit")).length, 0);
  await page.locator('[data-tab="task"]').click();
  assert.equal(await page.locator(".task-overview-item").count(), 2);
});

test("restoring a running Host download defers detection without leaving startup loading", async (t) => {
  const page = await openPanel(t, { width: 390, height: 844 });
  await page.evaluate(() => {
    window.__cookies = [
      { id: "youtube-account", label: "Fixture YouTube", revision: "a".repeat(64), cookieCount: 4 },
    ];
  });
  await page.locator("#url-input").fill(videoUrl);
  await page.locator("#download-options > summary").click();
  await page.locator("#cookie-refresh").click();
  await page.locator("#cookie-select").selectOption("youtube-account");
  await page.locator("#download-button").click();
  await page.waitForFunction(
    () => window.__storage["video-download.library.v2"]?.queue.some((item) => item.nativeTaskId),
  );
  await page.evaluate((id) => {
    window.__hostJobs[id].status = "running";
    window.__hostJobs[id].sequence++;
    localStorage.setItem("fixture.host.jobs", JSON.stringify(window.__hostJobs));
  }, hostId);
  await page.reload();
  await page.waitForFunction(() => document.querySelector("#environment-status").textContent === "检查未完成");
  assert.match(await page.locator("#download-readiness").textContent(), /当前有任务正在执行/);
  assert.equal(await page.locator("#refresh-versions").textContent(), "重试检查");
  assert.equal(await page.locator("#refresh-versions").isDisabled(), false);
  assert.deepEqual(await page.evaluate(() => window.__environmentCalls), []);
  assert.deepEqual(await hostCalls(page, "tasks.cancel"), []);
  await page.evaluate((id) => {
    window.__hostJobs[id].status = "failed";
    window.__hostJobs[id].sequence++;
    localStorage.setItem("fixture.host.jobs", JSON.stringify(window.__hostJobs));
  }, hostId);
  await page.reload();
  await ready(page);
});

test("shared queue changes from another caller refresh controls and never alter the Host queue", async (t) => {
  const page = await openPanel(t);
  await page.locator('[data-tab="task"]').click();
  await page.evaluate(() => {
    window.__queue = { revision: 5, paused: true, maxConcurrent: 4, active: 0 };
  });
  await page.waitForFunction(() => document.querySelector("#shared-concurrency").value === "4");
  assert.equal(await page.locator("#shared-queue-toggle").textContent(), "恢复队列");
  await page.locator("#shared-queue-toggle").click();
  await page.waitForFunction(() => window.__queue.paused === false);
  assert.equal((await sharedCalls(page, "configure"))[0].expectedRevision, 5);
  assert.equal((await hostCalls(page, "tasks.queue.set")).length, 0);
});

test("closing the view leaves an observed shared worker running without cancellation", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() => window.__addChatJob());
  await page.waitForFunction(() => document.querySelectorAll(".task-overview-item").length === 1);
  const before = await page.evaluate(() => window.__serviceCalls.length);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await new Promise((done) => setTimeout(done, 180));
  assert.equal(
    await page.evaluate(() => window.__jobs[Object.keys(window.__jobs)[0]].status),
    "running",
  );
  assert.equal((await sharedCalls(page, "cancel")).length, 0);
  assert.equal((await hostCalls(page, "tasks.cancel")).length, 0);
  assert.equal((await hostCalls(page, "process.cancel")).length, 0);
  assert.equal(await page.evaluate(() => window.__serviceCalls.length), before);
});

test("same-name projects and repeated CLI IDs can be verified before download or retry at 320px", async (t) => {
  const projectCases = {
    "?one": { cwd: "/fixture/PRIVATE_A/demo", scope: { rootId: "first-root" } },
    "?two": { cwd: "/fixture/PRIVATE_B/demo", scope: { rootId: "second-root" } },
    "?remote": {
      cwd: "/fixture/PRIVATE_B/demo",
      scope: { environmentId: "other-environment", rootId: "other-root", projectId: "other-project" },
    },
  };
  const page = await openPanel(t, { width: 320, height: 644, projectCases });
  await page.evaluate(() => window.__addChatJob({
    source: "cli", title: "Same", status: "failed", attempt: 3, finishedAt: 300,
    outputDirectory: "/untrusted/other-output",
  }));
  const details = page.locator("#project-details");
  const summary = details.locator("summary");
  for (const [query, { cwd }] of Object.entries(projectCases)) {
    await page.goto(baseUrl + query);
    await ready(page);
    await page.locator("#tab-download").click();
    await page.locator("#url-input").fill(videoUrl);
    assert.equal(await page.locator("#download-button").isEnabled(), true);
    assert.equal(await details.isVisible(), true);
    assert.equal(await summary.locator("bdi").innerText(), "demo");
    assert.doesNotMatch(await page.locator("body").innerText(), /PRIVATE_|first-root|other-environment/);
    await page.locator("#tab-history").click();
    await page.locator("#history-search").fill(chatId);
    const row = page.locator(".history-item");
    assert.equal(await row.locator('[data-history-shortcut="retry"]').isEnabled(), true);
    await summary.press("Enter");
    await details.locator("dd").last().waitFor();
    const { projectScope } = await page.evaluate(() => window.codeshellPanel.getContext());
    assert.deepEqual(await details.locator("dd").allInnerTexts(), [
      cwd, projectScope.environmentId, projectScope.projectId, projectScope.rootId,
    ]);
    await row.locator(".history-row-heading").press("Enter");
    assert.equal(await row.locator(".shared-identity code").innerText(), chatId);
    assert.match(await row.locator(".shared-identity").innerText(), /第 3 次/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.evaluate(() => {
      window.__emit("context.changed", { visible: false });
      window.__emit("context.changed", { visible: true });
    });
    assert.equal(await details.evaluate((node) => node.open), false);
    assert.equal(await page.locator("#history-search").inputValue(), chatId);
    assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((c) => c.action !== "list")), []);
  }
});

test("project path controls copy as the console status JSON string without changing the destination", async (t) => {
  const name = 'Build\u202eLIVE\u2066"项目"\u2069\u009b\u2028\r\n\t\u001b';
  const cwd = "/fixture/" + name;
  const expected = String.raw`"/fixture/Build\u202eLIVE\u2066\"项目\"\u2069\u009b\u2028\r\n\t\u001b"`;
  const page = await openPanel(t, {
    width: 320, height: 644, projectCases: { "": { cwd, scope: { rootId: "root\u200fA" } } },
  });
  const details = page.locator("#project-details");
  assert.equal(await details.locator("bdi").innerText(), expected.replace("/fixture/", ""));
  await details.locator("summary").press("Enter");
  const directory = details.locator("dd").first();
  await directory.waitFor();
  assert.match(await details.locator("dt").first().innerText(), /JSON/);
  assert.equal(await details.locator("#project-cli-example").innerText(), ":status");
  assert.match(await details.locator("#project-cli-usage").innerText(), /控制字符/);
  assert.equal(await details.locator("dd").last().innerText(), '"root\\u200fA"');
  const selected = await directory.evaluate((node) => {
    const selection = window.getSelection();
    selection.selectAllChildren(node);
    return selection.toString();
  });
  assert.equal(selected, expected);
  assert.equal(JSON.parse(selected), cwd);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const context = await page.evaluate(() => window.__tools.get_video_download_context());
  assert.equal(context.destination.path, cwd);
  await page.evaluate(() => window.__emit("context.changed", { trusted: false }));
  assert.equal(await page.evaluate(() => window.getSelection().toString()), "");
});

test("plain project names preserve repeated spaces and literal backslashes", async (t) => {
  const name = "Demo  build\\u202eLIVE  ";
  const cwd = "/fixture/" + name;
  const page = await openPanel(t, { width: 320, height: 644, projectCases: { "": { cwd } } });
  const details = page.locator("#project-details");
  assert.equal(await details.locator("bdi").innerText(), name);
  await details.locator("summary").click();
  await details.locator("dd").first().waitFor();
  assert.equal(await details.locator("dd").first().innerText(), cwd);
  assert.doesNotMatch(await details.locator("dt").first().innerText(), /JSON/);
});

test("a long project path on an older Host stays private and never invents project IDs", async (t) => {
  const cwd = "C:\\PRIVATE_ROOT\\" + "long-project-name".repeat(12);
  const page = await openPanel(t, {
    width: 320, height: 644, projectCases: { "": { cwd, legacy: true } },
  });
  const details = page.locator("#project-details");
  assert.doesNotMatch(await page.locator("body").innerText(), /PRIVATE_ROOT/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await details.locator("summary").click();
  await details.locator("dd").first().waitFor();
  assert.equal(await details.locator("dd").first().innerText(), cwd);
  assert.match(await details.innerText(), /未提供/);
  assert.doesNotMatch(await details.innerText(), /fixture-session|fixture-root/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test("the resident CLI example selects one read-only command without waking the queue at 320px", async (t) => {
  const page = await openIdlePanel(t, { width: 320, height: 644 });
  const details = page.locator("#project-details");
  const summary = details.locator("summary");
  const command = details.locator("#project-cli-example");
  const selection = () => page.evaluate(() => window.getSelection().toString());
  await page.evaluate(() => window.__tickList(12));
  const before = await page.evaluate(() => window.__calls.length);
  assert.equal(await command.isVisible(), false);
  await summary.press("Enter");
  await details.locator("dd").first().waitFor();
  assert.match(await details.innerText(), /常驻 CLI.*只读/);
  await page.keyboard.press("Tab");
  assert.equal(await command.evaluate((node) => node === document.activeElement), true);
  assert.equal(await selection(), "jobs --summary");
  await command.click();
  assert.equal(await selection(), "jobs --summary");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await selection(), "");
  await command.click();
  assert.equal(await selection(), "jobs --summary");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(await page.evaluate((n) => window.__calls.slice(n), before), []);
  await page.locator("#url-input").fill(videoUrl);
  assert.equal(await page.locator("#download-button").isEnabled(), true);
  await command.click();
  for (const key of ["Enter", "Control+Enter", "Meta+Enter"]) await page.keyboard.press(key);
  await summary.click();
  assert.equal(await selection(), "");
  assert.equal(await command.isVisible(), false);
  await summary.click();
  await command.click();
  await page.keyboard.down("Control");
  await page.keyboard.down("Enter");
  await page.evaluate(() => {
    window.__emit("context.changed", { trusted: false });
    window.__emit("context.changed", { trusted: true });
  });
  await page.keyboard.down("Enter"); // A repeated key now targets the page body.
  await page.keyboard.up("Enter");
  await page.keyboard.up("Control");
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await command.isVisible(), false);
  assert.equal(await page.locator("#url-input").inputValue(), videoUrl);
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((c) => c.action !== "list")), []);
  assert.deepEqual(await hostCalls(page, "tasks.start"), []);
});

async function setConsoleCapability(page, hasConsole) {
  await page.evaluate(async (hasConsole) => {
    const { capabilities } = await window.codeshellPanel.getContext();
    window.__emit("context.changed", { capabilities: { ...capabilities, packageAssets: { hasConsole } } });
  }, hasConsole);
}

test("a package without a console keeps project verification and skips even :status at 320px", async (t) => {
  const cwd = "/fixture/项目\n目录";
  const page = await openIdlePanel(t, {
    width: 320, height: 644, projectCases: { "": { cwd, hasConsole: false } },
  });
  const details = page.locator("#project-details");
  await details.locator("summary").press("Enter");
  await details.locator("dd").first().waitFor();
  assert.deepEqual(await details.locator("dd").allInnerTexts(), [
    JSON.stringify(cwd), "fixture-host", "fixture-project", "fixture-root",
  ]);
  assert.doesNotMatch(await details.innerText(), /CLI|:status|只读|选中/);
  assert.equal(await details.locator("#project-cli-example").textContent(), "");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.id), "tab-download");
  const context = await page.evaluate(() => window.__tools.get_video_download_context());
  assert.equal(context.destination.path, cwd);
  await setConsoleCapability(page, true);
  assert.equal(await details.locator("#project-cli-example").innerText(), ":status");
  assert.equal(await page.evaluate(() => document.activeElement.id), "tab-download");
  await details.locator("dd").first().evaluate((node) => window.getSelection().selectAllChildren(node));
  await setConsoleCapability(page, false);
  assert.equal(await page.evaluate(() => window.getSelection().toString()), JSON.stringify(cwd));
  assert.doesNotMatch(await details.innerText(), /CLI|:status|只读|选中/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test("changing console availability clears only the retired command and never runs a task", async (t) => {
  const page = await openIdlePanel(t, {
    width: 320, height: 644, projectCases: { "": { hasConsole: true } },
  });
  await page.locator("#url-input").fill(videoUrl);
  const details = page.locator("#project-details");
  const selection = () => page.evaluate(() => window.getSelection().toString());
  await details.locator("summary").press("Enter");
  await details.locator("dd").first().waitFor();
  await page.keyboard.press("Tab");
  assert.equal(await selection(), "jobs --summary");
  const before = await page.evaluate(() => window.__serviceCalls.length);
  await setConsoleCapability(page, true);
  assert.equal(await selection(), "jobs --summary");
  await page.keyboard.down("Control");
  await page.keyboard.down("Enter");
  await setConsoleCapability(page, false);
  assert.equal(await selection(), "");
  assert.equal(await details.locator("summary:focus").count(), 1);
  assert.equal(await details.locator(".project-cli").isVisible(), false);
  assert.doesNotMatch(await details.innerText(), /CLI|jobs --summary|选中/);
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await page.keyboard.up("Control");
  assert.equal(await details.locator("dd").first().innerText(), "/fixture/project");
  await setConsoleCapability(page, true);
  assert.equal(await selection(), "");
  assert.equal(await details.locator("#project-cli-example").isVisible(), true);
  assert.deepEqual(await page.evaluate((n) => window.__serviceCalls.slice(n), before), []);
  assert.deepEqual(await hostCalls(page, "tasks.start"), []);
  assert.equal(await page.locator("#url-input").inputValue(), videoUrl);
});

test("a console capability change preserves the UUID and updates partial lookup hints in place", async (t) => {
  const page = await openIdlePanel(t, { width: 320, height: 644 });
  await page.evaluate(async () => {
    window.__listWarnings = [{ id: "bad", code: "INVALID_RECORD" }];
    window.__addChatJob({ source: "cli", status: "failed", finishedAt: 300 });
    await window.__tickList(1);
  });
  await page.locator("#tab-task").click();
  await page.locator("#task-search").fill(hostId);
  const status = page.locator("#task-filter-status");
  assert.match(await status.innerText(), /status --summary/);
  await page.locator("#task-history-link").press("Enter");
  const empty = page.locator(".empty-history");
  assert.match(await empty.innerText(), /status --summary/);
  await setConsoleCapability(page, false);
  for (const text of [await status.textContent(), await empty.innerText()]) {
    assert.match(text, /范围.*完整任务 ID/);
    assert.doesNotMatch(text, /status --summary|常驻 CLI/);
  }
  await setConsoleCapability(page, true);
  assert.match(await empty.innerText(), /status --summary/);
  await setConsoleCapability(page, false);
  await page.locator("#history-search").fill(chatId);
  await page.locator(".history-row-heading").press("Enter");
  await page.locator(".shared-identity code").click();
  for (const value of [true, false]) {
    await setConsoleCapability(page, value);
    assert.equal(await page.evaluate(() => window.getSelection().toString()), chatId);
    assert.equal(await page.locator(".shared-identity code:focus").count(), 1);
  }
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((c) => c.action !== "list")), []);
});

test("a package without a console identifies standalone queue diagnostics and their project argument", async (t) => {
  const page = await openIdlePanel(t, {
    width: 320, height: 644, projectCases: { "": { hasConsole: false } },
  });
  const state = page.locator("#shared-queue-state");
  await page.locator("#tab-task").click();
  await page.evaluate(async () => {
    window.__queue.warnings = [
      { code: "OUTPUT_AUTHORIZATION_REQUIRED", message: "请在 CLI 核查后运行 pump --allow-outside-project 明确继续。" },
      { code: "INVALID_SLOT", message: "损坏槽位已隔离；请运行 doctor --slots 核查。" },
      { code: "QUEUE_BUSY", message: "其他进程正在推进队列。" },
    ];
    await window.__tickList(1);
  });
  const notice = await state.innerText();
  assert.doesNotMatch(notice, /在 CLI/);
  assert.match(notice, /项目外.*授权.*独立工具.*--project/);
  assert.match(notice, /损坏槽位.*doctor --slots/);
  assert.match(notice, /其他进程正在推进队列/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await setConsoleCapability(page, true);
  assert.match(await state.innerText(), /在 CLI 核查后运行 pump/);
  await page.evaluate(async () => {
    window.__queue.warnings = [];
    window.__queue.stalled = 1;
    await window.__tickList(1);
  });
  await setConsoleCapability(page, false);
  assert.match(await state.innerText(), /stalled.*独立工具.*doctor --slots.*--project/);
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter(({ action }) => action !== "list")), []);
});

test("a destination grant alone cannot advertise a project CLI example", async (t) => {
  const page = await openPanel(t, { projectCases: { "": { cwd: "" } } });
  assert.equal(await page.locator("#project-details").isVisible(), false);
  assert.equal(await page.locator("#project-cli-example").isVisible(), false);
});

test("project details clear synchronously on trust loss, hiding and invalidation", async (t) => {
  const page = await openPanel(t, {
    width: 320, height: 644, projectCases: { "": { trusted: false } },
  });
  const details = page.locator("#project-details");
  // Read in the same task as the event, before a queued details toggle can run.
  const state = (change) => details.evaluate((node, change) => {
    if (change && "hidden" in change) {
      Object.defineProperty(document, "hidden", { value: change.hidden, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    } else if (change) window.__emit("context.changed", change);
    return [
      node.hidden, node.open, node.querySelector("bdi").textContent,
      node.querySelector("dl").textContent, node.querySelector("#project-cli-example").textContent,
      window.getSelection().toString(),
    ];
  }, change);
  const cleared = [true, false, "", "", "", ""];
  const collapsed = [false, false, "project", "", "jobs --summary", ""];
  assert.deepEqual(await state(), cleared);
  assert.deepEqual(await state({ trusted: true }), collapsed);
  await details.evaluate((node) => {
    node.open = true;
    window.__emit("context.changed", { trusted: false });
    window.__emit("context.changed", { trusted: true });
  });
  assert.deepEqual(await state(), collapsed);
  for (const [block, restore] of [
    [{ trusted: false }, { trusted: true }],
    [{ visible: false }, { visible: true }],
    [{ hidden: true }, { hidden: false }],
    [{ cwd: "/fixture/other" }, { cwd: "/fixture/project" }],
  ]) {
    await details.locator("summary").press("Enter");
    await details.locator("dd").first().waitFor();
    await details.locator("#project-cli-example").click();
    assert.equal(await page.evaluate(() => window.getSelection().toString()), "jobs --summary");
    assert.deepEqual(await state(block), cleared);
    await details.evaluate((node) => new Promise((resolve) => {
      node.addEventListener("toggle", () => resolve(), { once: true });
      node.open = true;
    }));
    assert.deepEqual(await state(), cleared);
    assert.deepEqual(await state(restore), block.cwd ? cleared : collapsed);
  }
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((c) => c.action !== "list")), []);
});

test("a held gesture cannot reveal project details across a trust change", async (t) => {
  const page = await openPanel(t, { projectCases: { "": { trusted: true } } });
  const details = page.locator("#project-details");
  const summary = details.locator("summary");
  for (const gesture of ["Space", "pointer"]) {
    if (gesture === "Space") {
      await summary.focus();
      await page.keyboard.down("Space");
    } else {
      await summary.hover();
      await page.mouse.down();
    }
    await page.evaluate(() => {
      window.__emit("context.changed", { trusted: false });
      window.__emit("context.changed", { trusted: true });
    });
    if (gesture === "Space") await page.keyboard.up("Space");
    else await page.mouse.up();
    assert.equal(await details.evaluate((node) => node.open), false);
  }
  await summary.click();
  await details.locator("dd").first().waitFor();
});

test("project changes retire the identity check and a held retry even after returning", async (t) => {
  const page = await openPanel(t, { width: 320, height: 644 });
  await page.evaluate(() => window.__addChatJob({ source: "cli", status: "failed", finishedAt: 300 }));
  await page.locator("#tab-history").click();
  const retry = page.locator('[data-history-shortcut="retry"]');
  await retry.waitFor();
  const details = page.locator("#project-details");
  assert.equal(await details.isVisible(), true);
  await details.locator("summary").press("Space");
  await details.locator("dd").first().waitFor();
  await retry.focus();
  await page.keyboard.down("Space");
  await page.evaluate(async () => {
    const { projectScope } = await window.codeshellPanel.getContext();
    window.__emit("context.changed", { projectScope: { ...projectScope, rootId: "other" } });
    window.__emit("context.changed", { projectScope });
  });
  await page.keyboard.up("Space");
  assert.equal(await details.isVisible(), false);
  assert.equal(await page.locator("#project-binding-notice").isVisible(), true);
  assert.equal(await retry.isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((c) => c.action !== "list")), []);
});

test("same-path browser recovery keeps queue, history and AI queries within one project identity", async (t) => {
  const page = await openPanel(t, {
    width: 390,
    projectCases: {
      "?A": { browser: true },
      "?host": { browser: true, scope: { environmentId: "other-host" } },
      "?project": { browser: true, scope: { projectId: "other-project" } },
      "?root": { browser: true, scope: { rootId: "other-root" } },
    },
  });
  const open = async (query) => {
    await page.goto(baseUrl + query);
    await ready(page);
    await page.locator("[data-search-query]:enabled").waitFor({ state: "attached" });
  };
  await open("?A");
  await page.evaluate(async () => {
    const { createProjectStorage } = await import("/project-storage.js");
    const panel = window.codeshellPanel;
    const context = await panel.getContext();
    const scope = context.cwd;
    const storage = (key, envelope = false) => createProjectStorage({
      panel, key, envelope, getContext: () => context, getScope: () => scope,
    });
    const pending = {
      queueId: "same-id", url: "https://example.invalid/fixture", status: "pending", title: "Private A task",
    };
    await storage("video-download.library.v2").save({
      version: 2, scope, queue: [pending],
      history: [{ ...pending, status: "completed", title: "Private A history", finishedAt: 500 }],
    });
    const query = { query: "Private A search", platforms: ["youtube"], candidates: [] };
    await storage("video-download.search-archive.v1").save({ scope, version: 1, records: [query] });
    await storage("video-download.search-pending.v2", true).save(query);
  });
  for (const query of ["?A", "?host", "?project", "?root", "?native", "?A"]) {
    await open(query);
    const same = query === "?A";
    assert.equal((await page.locator("#task-overview-list").textContent()).includes("Private A task"), same, query);
    assert.equal((await page.locator("#history-list").textContent()).includes("Private A history"), same, query);
    assert.equal((await page.locator("[data-search-library-list]").textContent()).includes("Private A search"), same, query);
    assert.equal(await page.locator("[data-search-query]").inputValue(), same ? "Private A search" : "", query);
    assert.deepEqual(await hostCalls(page, "agent.task.start"), []);
    assert.deepEqual(await hostCalls(page, "tasks.start"), []);
    assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((item) => item.action !== "list")), []);
  }
});

test("unattributed browser history stays untouched and Host snapshots take precedence", async (t) => {
  const page = await openPanel(t, {
    width: 320,
    projectCases: {
      "?browser": { browser: true },
      "?legacy": { browser: true, legacy: true },
    },
  });
  const old = await page.evaluate(() => {
    const scope = "/fixture/project";
    const row = { title: "Private directory history", url: "https://example.invalid/old", finishedAt: 100 };
    const data = {
      "video-download.history.v1": JSON.stringify([{ ...row, title: "Unscoped global" }]),
      "video-download.search-pending.v1": JSON.stringify({ query: "Unscoped query", platforms: ["youtube"] }),
      ["video-download.library.v2:" + scope]: JSON.stringify({ version: 2, scope, history: [row] }),
      ["video-download.search-pending.v2:" + scope]: JSON.stringify({
        scope, value: { query: "Private query", platforms: ["youtube"] },
      }),
    };
    for (const [key, value] of Object.entries(data)) localStorage.setItem(key, value);
    return data;
  });
  for (const query of ["", "?browser", "?legacy", "?host"]) {
    if (query === "?host") await page.evaluate(() => {
      localStorage.setItem("fixture.host.storage", JSON.stringify({
        "video-download.library.v2": { version: 2, scope: "/fixture/project", history: [
          { queueId: "host-id", title: "Current Host history", url: "https://example.invalid/current", finishedAt: 300 },
        ] },
      }));
    });
    await page.goto(baseUrl + query);
    await ready(page);
    await page.locator("[data-search-query]:enabled").waitFor({ state: "attached" });
    const history = await page.locator("#history-list").textContent();
    assert.doesNotMatch(history, /Unscoped global/);
    assert.equal(history.includes("Private directory history"), query === "?legacy");
    assert.equal(history.includes("Current Host history"), query === "?host");
    assert.equal(await page.locator("[data-search-query]").inputValue(), query === "?legacy" ? "Private query" : "");
    assert.equal(await page.locator("#legacy-storage-notice").isVisible(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(await page.evaluate((old) => Object.fromEntries(
      Object.keys(old).map((key) => [key, localStorage.getItem(key)]),
    ), old), old);
    assert.deepEqual(await hostCalls(page, "storage.set"), []);
  }
});

test("a late service read after project invalidation never publishes another project's tasks", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() => {
    window.__holdList = true;
  });
  await page.locator('[data-tab="task"]').click();
  await page.locator("#shared-refresh").click();
  await page.waitForFunction(() => window.__releaseList);
  await page.evaluate(() => {
    window.__emit("context.changed", { cwd: "/fixture/other-project" });
    window.__addChatJob();
    window.__releaseList();
  });
  await page.locator("#project-binding-notice").waitFor();
  await new Promise((done) => setTimeout(done, 220));
  assert.equal(await page.locator(".task-overview-item").count(), 0);
  assert.equal((await sharedCalls(page, "submit")).length, 0);
  assert.equal((await hostCalls(page, "tasks.start")).length, 0);
});

test("A to B to A during a refresh keeps the selected task and leaves the download form untouched", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() => window.__addChatJob({ title: "Selected in A" }));
  await page.locator("#tab-task").click();
  await page.locator(`[data-task-id="cli:${chatId}"] .task-overview-open`).click();
  const before = await page.locator("#form-error").textContent();
  await page.evaluate(() => {
    window.__startupFault = { method: "process.end", entry: "entry-download-service" };
  });
  await page.locator("#shared-refresh").click();
  await page.waitForFunction(() => window.__startupWaiting > 0);
  const count = await page.evaluate(() => {
    const calls = window.__calls.length;
    window.__emit("context.changed", { cwd: "/fixture/project-b" });
    window.__addChatJob({ title: "Unrelated in B" });
    window.__emit("context.changed", { cwd: "/fixture/project" });
    window.__releaseStartup();
    return calls;
  });
  await page.locator("#project-binding-notice").waitFor();
  assert.equal(await page.locator("#task-title").innerText(), "Selected in A");
  assert.equal(await page.locator("#shared-refresh").isDisabled(), true);
  assert.equal(await page.locator("#form-error").textContent(), before);
  assert.equal(await page.evaluate(() => window.__calls.length), count);
});

test("closing during the initial queue read cannot install a poller after pagehide", async (t) => {
  const page = await openPanel(t, {
    startupFault: { method: "tasks.queue.get" },
    waitForReady: false,
  });
  await page.waitForFunction(() => window.__startupWaiting > 0);
  const result = await page.evaluate(async () => {
    const calls = window.__calls.length;
    const intervals = [];
    const setInterval = window.setInterval;
    window.setInterval = (callback, delay, ...args) => {
      intervals.push(delay);
      return setInterval(callback, delay, ...args);
    };
    window.dispatchEvent(new Event("pagehide"));
    window.__releaseStartup();
    await new Promise(requestAnimationFrame);
    return { intervals, calls: window.__calls.slice(calls).map(({ method }) => method) };
  });
  assert.deepEqual(result, { intervals: [], calls: [] });
});

test("A to B to A while restoring records does not restart polling or misreport a tool failure", async (t) => {
  for (const method of ["storage.get", "tasks.queue.get"]) {
    const page = await openPanel(t, { startupFault: { method }, waitForReady: false });
    await page.waitForFunction(() => window.__startupWaiting > 0);
    const count = await page.evaluate(() => {
      const calls = window.__calls.length;
      window.__emit("context.changed", { cwd: "/fixture/project-b" });
      window.__emit("context.changed", { cwd: "/fixture/project" });
      window.__releaseStartup();
      return calls;
    });
    const notice = page.locator("#project-binding-notice");
    await notice.waitFor();
    assert.equal(await page.locator("#library-status").textContent(), await notice.textContent());
    assert.equal(await page.locator("#installed-ytdlp-version").textContent(), "尚未确认");
    assert.equal(await page.locator("#refresh-versions").isDisabled(), true);
    assert.equal(await page.evaluate(() => window.__calls.length), count);
    await page.close();
  }
});

test("A to B to A during batch start keeps the selection and stops after the accepted task", async (t) => {
  const page = await openPanel(t);
  await page.evaluate((id) => {
    window.__jobs[id] = window.__chatJob({ id, title: "Terminal", source: "cli", status: "pending" });
    window.__addChatJob({ title: "Selected", status: "pending" });
    window.__holdAction = "start";
  }, hostId);
  await page.locator("#tab-task").click();
  await page.locator(`[data-task-id="cli:${chatId}"] .task-overview-open`).click();
  const start = page.locator("#shared-start-pending");
  await start.click();
  await page.waitForFunction(() => window.__releaseAction);
  const pendingDisabled = await start.isDisabled();
  await page.evaluate(() => {
    const scope = { version: 1, environmentId: "fixture-host", projectId: "fixture-project" };
    for (const rootId of ["root-b", "fixture-root"])
      window.__emit("context.changed", { projectScope: { ...scope, rootId } });
    window.__releaseAction();
  });
  await page.locator("#project-binding-notice").waitFor();
  assert.equal((await sharedCalls(page, "start")).length, 1);
  assert.equal(await page.locator("#task-title").innerText(), "Selected");
  assert.equal(await start.isDisabled(), true);
  assert.equal(await page.locator("#shared-queue-pump").isDisabled(), true);
  assert.equal(pendingDisabled, true);
  await page.reload();
  await ready(page);
  assert.equal(await page.locator("#task-title").innerText(), "Selected");
  assert.deepEqual(await sharedCalls(page, "start"), []);
  assert.deepEqual(await page.evaluate(() => Object.values(window.__jobs).map((job) => job.status).sort()), ["pending", "queued"]);
});

test("A to B during a bulk history check keeps the old page locked and its project notice intact", async (t) => {
  const page = await openPanel(t);
  await page.evaluate((id) => {
    const file = { path: "/fixture/project/downloads/test.mp4", bytes: 123, status: "present" };
    const done = { status: "completed", finishedAt: 300, files: [file] };
    window.__jobs[id] = window.__chatJob({ ...done, id, source: "cli", title: "Terminal" });
    window.__addChatJob(done);
    window.__holdAction = "check";
  }, hostId);
  await page.locator("#tab-history").click();
  await page.locator("#history-check").click();
  await page.waitForFunction(() => window.__releaseAction);
  await page.evaluate(() => {
    window.__emit("context.changed", { cwd: "/fixture/project-b" });
    window.__releaseAction();
  });
  const notice = page.locator("#project-binding-notice");
  await notice.waitFor();
  await page.locator("#history-search").fill("Terminal");
  assert.equal((await sharedCalls(page, "check")).length, 1);
  assert.equal(await page.locator(".history-item button:enabled").count(), 0);
  assert.equal(await page.locator("#history-check").isDisabled(), true);
  assert.equal(await page.locator("#library-status").textContent(), await notice.textContent());
});

test("polling preserves a focused active-task action in queue details", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() => window.__addChatJob());
  const row = page.locator(`.queue-item[data-queue-id="cli:${chatId}"]`);
  await openDetails(page, "queue-settings");
  const cancel = row.locator('[data-queue-action="cancel"]');
  await cancel.waitFor();
  await cancel.focus();
  await cancel.evaluate((node) => {
    window.__focusedQueueAction = node;
  });
  const reads = (await sharedCalls(page, "list")).length;
  await page.waitForFunction(
    (reads) => window.__serviceCalls.filter((input) => input.action === "list").length >= reads + 2,
    reads,
  );
  assert.equal(
    await cancel.evaluate((node) => node === window.__focusedQueueAction),
    true,
    "incoming progress must reuse the keyboard target instead of rebuilding the active queue row",
  );
  assert.equal(
    await cancel.evaluate((node) => node === document.activeElement),
    true,
    "polling must leave the user's focused action in place",
  );
  await page.keyboard.press("Enter");
  await page.waitForFunction(() =>
    window.__serviceCalls.some((input) => input.action === "cancel"),
  );
  assert.equal((await sharedCalls(page, "cancel")).length, 1);
});

for (const width of [390, 760, 1280])
  test(`download defaults keep the primary action in the first viewport at ${width}px`, async (t) => {
    const page = await openPanel(t, { width, height: 900 });
    assert.equal(await page.locator("#download-options").evaluate((node) => node.open), false);
    assert.equal(await page.locator("#queue-settings").evaluate((node) => node.open), false);
    assert.match(
      await page.locator("#download-options-summary").innerText(),
      /播放列表.*字幕.*账号/,
    );
    await page.locator("#url-input").fill(videoUrl);
    const primary = page.locator("#download-button");
    assert.equal(await primary.isEnabled(), true);
    const box = await primary.boundingBox();
    assert.ok(
      box && box.y >= 0 && box.y + box.height <= 900,
      "a valid link's main action must fit the initial recording viewport",
    );
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    for (const id of ["destination-name", "enqueue-button", "queue-section", "execution-consent-notice"])
      assert.equal(await page.locator(`#${id}`).isVisible(), false, id);
    await openDetails(page, "download-options");
    assert.equal(await page.locator("#destination-name").isVisible(), true);
    assert.equal(await page.locator("#enqueue-button").isVisible(), true);
    assert.equal(await page.locator("#quality-select").isVisible(), true);
  });

test("enabled optional settings remain visible in their collapsed summary", async (t) => {
  const page = await openPanel(t);
  const options = page.locator("#download-options");
  await options.locator(":scope > summary").click();
  await page.locator("#playlist-toggle").locator("..").click();
  await page.locator("#subtitle-toggle").locator("..").click();
  await options.locator(":scope > summary").click();
  assert.equal(await options.evaluate((node) => node.open), false);
  assert.match(await page.locator("#download-options-summary").innerText(), /播放列表/);
  assert.match(await page.locator("#download-options-summary").innerText(), /字幕/);
  await page.locator("#url-input").fill(videoUrl);
  await page.locator("#download-button").click();
  await page.waitForFunction(() =>
    window.__serviceCalls.some((input) => input.action === "submit"),
  );
  const [submitted] = await sharedCalls(page, "submit");
  assert.equal(submitted.request.configuration.playlist, true);
  assert.equal(submitted.request.configuration.subtitles, true);
});

for (const width of [390, 1280])
  test(`task navigation shows each task once and keeps its Chat source visible at ${width}px`, async (t) => {
    const page = await openPanel(t, { width, height: 900 });
    await page.evaluate(() => window.__addChatJob());
    await page.locator("#tab-task").click();
    await page.locator("#page-task").waitFor({ state: "visible" });
    const row = page.locator(`.task-overview-item[data-task-id="cli:${chatId}"]`);
    await row.waitFor();
    assert.equal(await page.locator("#queue-list").isVisible(), false);
    assert.equal(await page.locator("#shared-queue-controls").isVisible(), true);
    const source = row.locator(".task-overview-source");
    assert.equal(await source.isVisible(), true);
    assert.match(await source.innerText(), /聊天/);
    await page.evaluate(() =>
      window.__addChatJob({
        status: "completed",
        finishedAt: 300,
        files: [{ path: "/fixture/project/downloads/chat.mp4", bytes: 123, status: "present" }],
      }),
    );
    await page.locator('[data-tab="history"]').click();
    const historySource = page.locator(
      `.history-item[data-history-id="cli:${chatId}"] .history-source-label`,
    );
    await historySource.waitFor();
    assert.equal(await historySource.isVisible(), true);
    assert.match(await historySource.innerText(), /聊天/);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
  });

test("an empty Tasks page offers an actionable start without an idle detail panel", async (t) => {
  const page = await openPanel(t);
  await page.locator("#tab-task").click();
  await page.locator("#page-task").waitFor({ state: "visible" });
  assert.equal(await page.locator("#task-card").isVisible(), false);
  assert.equal(await page.locator("#task-overview-empty").isVisible(), true);
  await page.locator("#task-empty-add").click();
  assert.equal(await page.locator("#page-download").isVisible(), true);
  assert.equal(
    await page.locator("#url-input").evaluate((node) => node === document.activeElement),
    true,
  );
});

test("hidden startup can recover a failed initial list on Chat demand without starting a worker", async (t) => {
  const page = await openPanel(t, {
    startupFault: { method: "process.spawn", entry: "entry-download-service" },
    waitForReady: false,
  });
  await page.waitForFunction(() => window.__startupWaiting > 0);
  await page.evaluate(() => {
    window.__emit("context.changed", { visible: false });
    window.__releaseStartup({ code: "OPERATION_FAILED", message: "fixture offline" });
  });
  await page.waitForFunction(() =>
    document.querySelector("#installed-ytdlp-version").textContent === "2026.09.17" &&
    !document.querySelector("#refresh-versions").disabled);
  const context = await page.evaluate(async () => {
    window.__addChatJob({ status: "pending", title: "New CLI task", source: "cli" });
    return window.__tools.get_video_download_context();
  });
  assert.equal(context.sharedObservation.ready, true);
  assert.equal(context.sharedObservation.error, null);
  assert.equal(context.queue[0].cliJobId, chatId);
  assert.equal(context.queue[0].status, "pending");
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.map((call) => call.action)), ["list"]);
});

test("disconnect preserves selected records read-only, and automatic recovery never replays user actions", async (t) => {
  const page = await openPanel(t, { width: 390 });
  await page.locator("#url-input").fill(videoUrl);
  await page.evaluate((id) => {
    window.__jobs[id] = window.__chatJob({ id, status: "pending", source: "cli" });
    const failedId = "00000000-0000-4000-8000-000000000003";
    window.__jobs[failedId] = window.__chatJob({ id: failedId, status: "failed", source: "cli" });
    window.__addChatJob({ title: "Known task" });
  }, hostId);
  await page.locator("#tab-task").click();
  const row = page.locator(`[data-task-id="cli:${chatId}"]`);
  await row.locator(".task-overview-open").click();
  await page.evaluate(() => {
    window.__startupFault = {
      method: "process.spawn", entry: "entry-download-service", mode: "reject",
      code: "OPERATION_FAILED", message: "fixture offline",
    };
  });
  await page.locator("#shared-refresh").click();
  await page.waitForFunction(() =>
    document.querySelector("#shared-service-status").textContent.includes("fixture offline") &&
    !document.querySelector("#shared-refresh").disabled);
  const snapshot = await page.evaluate(() => window.__tools.get_video_download_context());
  assert.equal(snapshot.sharedObservation.ready, false);
  assert.equal(snapshot.sharedObservation.error.code, "OPERATION_FAILED");
  assert.equal(await page.locator("#task-title").innerText(), "Known task");
  assert.match(await page.locator("#shared-queue-state").innerText(), /上次同步/);
  assert.equal(await row.locator('[data-task-action="cancel"]').isDisabled(), true);
  for (const id of ["cancel-button", "shared-queue-pump", "shared-queue-toggle", "shared-start-pending", "download-button"])
    assert.equal(await page.locator(`#${id}`).isDisabled(), true, id);
  assert.equal(await page.locator("#form-error").textContent(), "");
  assert.equal(await page.locator("#url-input").getAttribute("data-invalid"), "false");
  await page.locator("#tab-history").click();
  assert.equal(await page.locator("#history-service-notice").isVisible(), true);
  assert.equal(await page.locator('[data-history-shortcut="retry"]').isDisabled(), true);
  assert.equal(await page.locator("#clear-history").isDisabled(), true);
  await page.locator("#tab-task").click();
  await page.evaluate(() => {
    window.__addChatJob({ title: "Reconnected task", attempt: 2 });
    window.__releaseStartup();
  });
  await page.waitForFunction(() => document.querySelector("#task-title").textContent === "Reconnected task");
  assert.equal(await page.locator("#cancel-button").isEnabled(), true);
  assert.equal(await page.locator('[data-history-shortcut="retry"]').isEnabled(), true);
  assert.equal(await page.locator("#history-service-notice").evaluate((notice) => notice.hidden), true);
  assert.equal(await page.locator("#download-button").isEnabled(), true);
  assert.equal(await page.locator("#url-input").inputValue(), videoUrl);
  assert.equal(await page.locator("#environment-status").textContent(), "已就绪");
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((call) => call.action !== "list")), []);
  assert.deepEqual(await hostCalls(page, "tasks.start"), []);
});

test("a concurrent CLI queue edit stays visible and the panel never replays a rejected change", async (t) => {
  const page = await openPanel(t, { width: 390 });
  await page.evaluate(() => window.__addChatJob({ status: "pending" }));
  await page.locator("#tab-task").click();
  const toggle = page.locator("#shared-queue-toggle");
  await toggle.waitFor();
  await page.evaluate(() => {
    window.__emit("context.changed", { visible: false });
    window.__holdAction = "configure";
    window.__queue = { ...window.__queue, revision: window.__queue.revision + 1, maxConcurrent: 4 };
  });
  await toggle.click();
  await page.waitForFunction(() => window.__releaseAction);
  const locked = await toggle.isDisabled();
  await page.evaluate(() => window.__releaseAction());
  await page.waitForFunction(() => document.querySelector("#shared-concurrency").value === "4");
  assert.equal(locked, true);
  assert.equal(await toggle.isEnabled(), true);
  assert.equal(await toggle.innerText(), "暂停队列");
  assert.equal(await page.locator("#form-error").textContent(), "");
  assert.match(await page.locator("#shared-queue-feedback").innerText(), /其他.*未应用/);
  await page.evaluate(() => window.__emit("context.changed", { visible: true }));
  await page.waitForFunction(() => window.__serviceCalls.at(-1).action === "list");
  assert.match(await page.locator("#shared-queue-feedback").innerText(), /未应用/);
  assert.equal((await sharedCalls(page, "configure")).length, 1);
  assert.equal((await sharedCalls(page, "pump")).length, 0);
  await toggle.click();
  await page.waitForFunction(() => document.querySelector("#shared-queue-toggle").textContent === "恢复队列");
  await page.locator("#shared-queue-feedback").waitFor({ state: "hidden" });
  assert.deepEqual((await sharedCalls(page, "configure")).map((call) => call.maxConcurrent), [2, 4]);
});

test("startup reuses queue state from the initial shared list", async (t) => {
  const page = await openPanel(t);
  assert.ok((await sharedCalls(page, "list")).length >= 1);
  assert.equal(
    (await sharedCalls(page, "queue")).length,
    0,
    "opening the panel must not spawn a redundant queue helper",
  );
});


test("continuing the shared queue is an explicit pump and preserves stalled diagnostics", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() => { window.__addChatJob(); window.__queue.stalled = 1; });
  await page.locator('[data-tab="task"]').click();
  await page.waitForFunction(() => document.querySelector("#shared-queue-state").textContent.includes("stalled"));
  assert.equal((await sharedCalls(page, "pump")).length, 0);
  await page.locator("#shared-queue-pump").click();
  await page.waitForFunction(() => window.__serviceCalls.some((call) => call.action === "pump"));
  assert.equal((await sharedCalls(page, "pump")).length, 1);
  assert.equal((await hostCalls(page, "tasks.start")).length, 0);
});

test("declining startup Node confirmation pauses all automatic shared checks until manual retry", async (t) => {
  const page = await openPanel(t, { width: 390, height: 844, denyNode: true });
  await page.waitForTimeout(1000); // More than three actual polling intervals in this fixture.
  assert.equal((await hostCalls(page, "process.spawn")).length, 1);
  assert.deepEqual(await page.evaluate(() => window.__environmentCalls), []);
  assert.match(await page.locator("#shared-service-status").innerText(), /自动刷新已暂停/);
  await page.locator('[data-tab="task"]').click();
  await page.locator("#shared-refresh").click(); // A second explicit refusal stays paused.
  await page.waitForFunction(
    () =>
      document.querySelector("#shared-refresh").textContent === "手动重试" &&
      !document.querySelector("#shared-refresh").disabled,
  );
  await page.waitForTimeout(700);
  assert.equal((await hostCalls(page, "process.spawn")).length, 2);
  await page.evaluate(() => {
    window.__denyNode = false;
    window.__addChatJob({ status: "pending" });
    window.__queue.paused = true;
  });
  await page.locator("#shared-refresh").click();
  await ready(page);
  const reads = (await sharedCalls(page, "list")).length;
  await page.waitForFunction(
    (count) => window.__serviceCalls.filter((entry) => entry.action === "list").length > count,
    reads,
  );
  assert((await page.evaluate(() => window.__environmentCalls.length)) >= 1);
  assert.equal(await page.evaluate(() => window.__queue.paused), true);
  assert.equal(await page.evaluate((id) => window.__jobs[id].status, chatId), "pending");
  assert.deepEqual(await sharedCalls(page, "start"), []);
  assert.deepEqual(await sharedCalls(page, "configure"), []);
  assert.deepEqual(await sharedCalls(page, "submit"), []);
  assert.deepEqual(await hostCalls(page, "tasks.start"), []);
  assert.deepEqual(await hostCalls(page, "process.cancel"), []);

  // A later refusal preserves already displayed records, even across timer ticks.
  await page.evaluate(() => {
    window.__denyNode = true;
  });
  await page.waitForFunction(
    () => document.querySelector("#shared-refresh").textContent === "手动重试",
  );
  const stopped = (await hostCalls(page, "process.spawn")).length;
  await page.evaluate(async () => {
    window.__emit("context.changed", { visible: false });
    await window.__tools.get_video_download_context();
    window.__emit("context.changed", { visible: true });
  });
  await page.waitForTimeout(700);
  assert.equal((await hostCalls(page, "process.spawn")).length, stopped);
  assert.match(await page.locator("#task-overview-list").innerText(), /Chat fixture video/);
  await page.reload(); // The pause is per panel instance, never a persisted permission.
  await page.waitForFunction(
    () => document.querySelector("#shared-refresh").textContent === "手动重试",
  );
  assert.equal((await hostCalls(page, "process.spawn")).length, 1);
  assert.equal(await page.evaluate((id) => window.__jobs[id].status, chatId), "pending");
});

test("quoted terminal IDs never offer actions on another task quoting them at 320px", async (t) => {
  const page = await openPanel(t, { width: 320, height: 640 });
  await page.evaluate(({ id, other }) => {
    const done = { source: "cli", status: "failed", title: "Task", finishedAt: 300 };
    const title = `Task "${id}" "#789abc"`;
    window.__jobs[other] = window.__chatJob({ ...done, id: other, title });
    const pending = "87654321-1234-4567-8901-123456789def";
    window.__jobs[pending] = window.__chatJob({ id: pending, source: "cli", status: "pending", title });
    window.__addChatJob(done);
  }, { id: chatId, other: hostId });
  await page.locator("#tab-task").click();
  await page.locator(".task-overview-item").waitFor();
  const query = JSON.stringify(chatId);
  await page.locator("#task-search").fill(query);
  assert.equal(await page.locator(".task-overview-item:visible").count(), 0);
  assert.equal(await page.locator("#shared-start-pending").isDisabled(), true);
  await page.locator("#task-history-link").press("Enter");
  const search = page.locator("#history-search");
  assert.equal(await search.inputValue(), query);
  const row = page.locator(".history-item");
  assert.equal(await row.getAttribute("data-history-id"), `cli:${chatId}`);
  await search.fill('终端 "#789abc"');
  assert.equal(await row.getAttribute("data-history-id"), `cli:${chatId}`);
  await page.evaluate((id) => { window.__jobs[id].archivedAt = 400; }, chatId);
  await row.waitFor({ state: "detached" });
  await search.fill(query);
  assert.equal(await row.count(), 0);
  assert.equal(await page.locator("#clear-history").isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((c) => c.action !== "list")), []);
});

test("an unreadable task stays searchable without suggesting a fresh download at 320px", async (t) => {
  const page = await openPanel(t, { width: 320, height: 644 });
  await page.evaluate((id) => {
    window.__listWarnings = [{ id, code: "INVALID_RECORD", message: "PRIVATE_MARKER" }];
  }, chatId);
  await page.locator("#tab-task").click();
  await page.waitForFunction(() => document.querySelector("#shared-service-status").textContent.includes("无法读取"));
  assert.equal(await page.locator("#task-overview-empty").isHidden(), true);
  const search = page.locator("#task-search");
  assert.equal(await search.isVisible(), true);
  await search.fill(JSON.stringify(chatId));
  const status = page.locator("#task-filter-status");
  assert.match(await status.innerText(), /无法读取.*刷新/);
  assert.equal(await page.locator("#task-card").isHidden(), true);
  assert.equal(await page.locator("#shared-start-pending").isDisabled(), true);
  await search.fill(hostId);
  assert.match(await status.innerText(), /范围.*status --summary/);
  await page.locator("#task-reset").press("Enter");
  assert.equal(await page.locator("#task-search:focus").inputValue(), "");
  assert.doesNotMatch(await page.locator("#page-task").innerText(), /PRIVATE_MARKER/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.evaluate(() => { window.__listWarnings = []; });
  await page.locator("#shared-refresh").click();
  await page.locator("#task-overview-empty").waitFor();
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((c) => c.action !== "list")), []);
});

test("a damaged ID still disambiguates its readable suffix peer across Tasks and History", async (t) => {
  const page = await openPanel(t, { width: 320, height: 644 });
  const other = "87654321-1234-4567-8901-123456789abc";
  await page.evaluate(({ id, other }) => {
    // The panel's bounded Chat context shows only the first 20 warnings.
    window.__listWarnings = Array.from({ length: 20 }, (_, i) => ({
      id: "12345678-1234-4567-8901-" + String(i).padStart(12, "0"), code: "INVALID_RECORD",
    }));
    window.__listWarnings.push({ id, code: "INVALID_RECORD" });
    window.__jobs[other] = window.__chatJob({ id: other, source: "cli", title: "Same", status: "pending" });
  }, { id: chatId, other });
  await page.locator("#tab-task").click();
  const source = page.locator(".task-overview-source");
  await source.waitFor();
  assert.ok((await source.innerText()).includes(other));
  await page.locator("#task-search").fill(chatId);
  assert.equal(await page.locator("#shared-start-pending").isDisabled(), true);
  await page.evaluate((id) => Object.assign(window.__jobs[id], { status: "failed", finishedAt: 300 }), other);
  await page.locator("#task-history-link").waitFor();
  await page.locator("#task-search").fill(other);
  assert.match(await page.locator("#task-filter-status").innerText(), /已在下载记录中找到/);
  await page.locator("#task-search").fill(chatId);
  assert.match(await page.locator("#task-filter-status").innerText(), /无法读取/);
  await page.locator("#task-history-link").press("Enter");
  assert.equal(await page.locator("#history-search:focus").inputValue(), chatId);
  assert.match(await page.locator(".empty-history").innerText(), /无法读取/);
  assert.equal(await page.locator("#clear-history").isDisabled(), true);
  await page.locator("#history-search").fill("#789abc");
  assert.ok((await page.locator(".history-source-label").innerText()).includes(other));
  assert.match(await page.locator("#history-service-notice").innerText(), /无法读取.*完整/);
  await page.locator(".history-row-heading").press("Enter");
  assert.equal(await page.locator(".history-item .shared-identity code").innerText(), other);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.locator("#history-reset").press("Enter");
  await page.evaluate(() => {
    window.__listWarnings = [];
    window.__addChatJob({ source: "cli", title: "Same", status: "failed", finishedAt: 400 });
  });
  await page.locator(".history-item").nth(1).waitFor();
  assert.equal(await page.locator("#history-service-notice").isHidden(), true);
  assert.equal(await page.locator("#history-search:focus").inputValue(), "");
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((c) => c.action !== "list")), []);
});

test("same-name CLI tasks with the same suffix stay distinct after an external archive at 320px", async (t) => {
  const page = await openPanel(t, { width: 320, height: 660 });
  const second = "87654321-1234-4567-8901-123456789abc";
  await page.evaluate(({ first, second }) => {
    const failed = {
      source: "cli", status: "failed", title: "Same".repeat(100), finishedAt: 300, attempt: 3,
      error: { code: "NETWORK_ERROR", message: "Failed".repeat(70) },
    };
    window.__jobs[second] = window.__chatJob({
      ...failed, id: second, url: `https://example.invalid/${first}`,
    });
    window.__addChatJob(failed);
  }, { first: chatId, second });
  await page.locator("#tab-history").click();
  const search = page.locator("#history-search");
  await search.fill("#789abc");
  await page.locator(".history-item").nth(1).waitFor();
  for (const id of [chatId, second]) {
    const label = page.locator(`.history-item[data-history-id="cli:${id}"] .history-source-label`);
    assert.ok((await label.innerText()).includes(id));
  }
  await search.fill(chatId);
  const row = page.locator(".history-item");
  assert.equal(await row.count(), 1);
  await row.locator(".history-row-heading").press("Enter");
  assert.equal(await row.locator(".shared-identity code").innerText(), chatId);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.evaluate((id) => { window.__jobs[id].archivedAt = 400; }, chatId);
  await row.waitFor({ state: "detached" });
  assert.equal(await page.locator("#history-search:focus").count(), 1);
  assert.equal(await page.locator("#clear-history").isDisabled(), true);
});

for (const [buttonId, action, gesture] of [
  ["clear-history", "archive", "reopen"],
  ["history-check", "check", "reopen"],
  ["shared-start-pending", "start", "reopen"],
  ["clear-history", "archive", "pointer"],
  ["shared-start-pending", "start", "pointer"],
  ["clear-history", "archive", "attempt"],
]) test(`filtered ${action} requires a new gesture after the targets change (${gesture})`, async (t) => {
  const page = await openPanel(t, { width: 390, height: 760 });
  const tab = action === "start" ? "task" : "history";
  const original = {
    source: "cli", title: "Same",
    ...(tab === "task" ? { status: "pending" } : {
      status: "completed", finishedAt: 300,
      files: [{ path: "/fixture/project/downloads/test.mp4", bytes: 123, status: "present" }],
    }),
  };
  await page.evaluate((job) => window.__addChatJob(job), original);
  await page.locator("#tab-" + tab).click();
  await page.locator(tab === "task" ? ".task-overview-item" : ".history-item").waitFor();
  const search = page.locator("#" + tab + "-search");
  await search.fill("Same");
  const button = page.locator("#" + buttonId);
  if (gesture === "pointer") {
    await button.hover();
    await page.mouse.down();
  } else await button.focus();
  await page.evaluate(({ original, gesture, chatId, hostId }) => {
    if (gesture !== "pointer") window.__emit("context.changed", { visible: false });
    if (gesture === "attempt") window.__jobs[chatId].attempt++;
    else {
      window.__jobs[chatId].archivedAt = 500;
      window.__jobs[hostId] = window.__chatJob({ ...original, id: hostId });
    }
    if (gesture !== "pointer") window.__emit("context.changed", { visible: true });
  }, { original, gesture, chatId, hostId });
  if (gesture === "attempt") {
    await page.waitForFunction(() => document.querySelector(".history-item .shared-identity")?.textContent.includes("第 2 次"));
  } else {
    await page.locator(`[data-${tab}-id="cli:${hostId}"]`).first().waitFor();
  }
  if (gesture === "pointer") await page.mouse.up();
  else await page.keyboard.press("Enter");
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(await sharedCalls(page, action), []);
  assert.equal(await search.evaluate((node) => node === document.activeElement), true);
  await button.click();
  await page.waitForFunction((action) => window.__serviceCalls.some((call) => call.action === action), action);
  assert.deepEqual(await sharedCalls(page, action), [{
    action, id: gesture === "attempt" ? chatId : hostId, expectedAttempt: gesture === "attempt" ? 2 : 1,
  }]);
});

test("an unrelated new task leaves the focused filtered batch ready for Enter", async (t) => {
  const page = await openPanel(t, { width: 390 });
  await page.evaluate(() => window.__addChatJob({ source: "cli", status: "pending", title: "Match" }));
  await page.locator("#tab-task").click();
  await page.locator(".task-overview-item").waitFor();
  await page.locator("#task-search").fill("Match");
  const start = page.locator("#shared-start-pending");
  await start.focus();
  await page.evaluate(({ chatId, hostId }) => {
    window.__emit("context.changed", { visible: false });
    window.__jobs[chatId].updatedAt++;
    window.__jobs[hostId] = window.__chatJob({ id: hostId, source: "cli", status: "pending", title: "Other" });
    window.__emit("context.changed", { visible: true });
  }, { chatId, hostId });
  await page.waitForFunction(() => document.querySelector("#task-overview-count").textContent === "1 / 2 项");
  assert.equal(await start.evaluate((button) => button === document.activeElement), true);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.__serviceCalls.some((call) => call.action === "queue"));
  assert.deepEqual(await sharedCalls(page, "start"), [{ action: "start", id: chatId, expectedAttempt: 1 }]);
});

test("a pointer press on start cannot become a cancellation after an external start", async (t) => {
  const page = await openPanel(t, { width: 390 });
  await page.evaluate(() => window.__addChatJob({ source: "cli", status: "pending" }));
  await page.locator("#tab-task").click();
  await page.locator('[data-task-action="start"]').hover();
  await page.mouse.down();
  await page.evaluate(() => window.__addChatJob({ source: "cli", status: "queued" }));
  await page.locator('[data-task-action="cancel"]').waitFor();
  await page.mouse.up();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(await sharedCalls(page, "cancel"), []);
  await page.locator('[data-task-action="cancel"]').click();
  await page.waitForFunction(() => window.__serviceCalls.some((call) => call.action === "cancel"));
  assert.deepEqual(await sharedCalls(page, "cancel"), [{ action: "cancel", id: chatId, expectedAttempt: 1 }]);
});

test("a focused pause button cannot resume a queue paused externally while hidden", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() => window.__addChatJob({ source: "cli", status: "queued" }));
  await page.locator("#tab-task").click();
  const toggle = page.locator("#shared-queue-toggle");
  await toggle.waitFor();
  await toggle.focus();
  assert.equal(await toggle.evaluate((node) => node === document.activeElement), true);
  await page.evaluate(() => {
    window.__emit("context.changed", { visible: false });
    Object.assign(window.__queue, { paused: true, revision: 1 });
    window.__emit("context.changed", { visible: true });
  });
  await page.waitForFunction(() => document.querySelector("#shared-queue-toggle").textContent === "恢复队列");
  await page.keyboard.press("Enter");
  assert.equal(await page.locator("#queue-section:focus").count(), 1);
  assert.deepEqual(await sharedCalls(page, "configure"), []);
  await toggle.press("Enter");
  await page.waitForFunction(() => window.__serviceCalls.some((call) => call.action === "configure"));
  assert.deepEqual(await sharedCalls(page, "configure"), [{
    action: "configure", expectedRevision: 1, paused: false, maxConcurrent: 2,
  }]);
});

test("an external start cannot turn Enter on a focused start button into a cancellation", async (t) => {
  const page = await openPanel(t, { width: 320, height: 660 });
  await page.evaluate(() => window.__addChatJob({ source: "cli", status: "pending" }));
  await page.locator("#tab-task").click();
  await page.locator('[data-task-action="start"]').focus();
  await page.evaluate(() => window.__addChatJob({ source: "cli", status: "queued" }));
  await page.locator('[data-task-action="cancel"]').waitFor();
  assert.equal(await page.locator(".task-overview-open:focus").count(), 1);
  await page.keyboard.press("Enter");
  assert.deepEqual(await sharedCalls(page, "cancel"), []);
});

test("external attempts never inherit the previous attempt's focused retry or cancel button", async (t) => {
  const page = await openPanel(t, { width: 320, height: 660 });
  await page.evaluate(() => window.__addChatJob({
    source: "cli", status: "failed", attempt: 3, finishedAt: 300,
  }));
  await page.locator("#tab-history").click();
  await page.locator('[data-history-shortcut="retry"]').focus();
  await page.evaluate((id) => { window.__jobs[id].attempt = 4; }, chatId);
  await page.waitForFunction(() =>
    document.querySelector(".history-item .shared-identity")?.textContent.includes("第 4 次"),
  );
  assert.equal(await page.locator(".history-row-heading:focus").count(), 1);
  await page.keyboard.press("Enter");
  assert.equal(await page.locator(".history-files[open]").count(), 1);
  assert.deepEqual(await sharedCalls(page, "retry"), []);

  await page.evaluate(() => window.__addChatJob({ source: "cli", attempt: 5 }));
  await page.locator("#tab-task").click();
  for (const [attempt, button, target] of [
    [6, '[data-task-action="cancel"]', ".task-overview-open"],
    [7, "#cancel-button", "#task-identity"],
    [8, '[data-queue-action="cancel"]', ".queue-open"],
  ]) {
    if (attempt === 8) {
      await page.locator("#tab-download").click();
      await openDetails(page, "queue-settings");
    }
    await page.locator(button).focus();
    await page.evaluate(({ id, attempt }) => { window.__jobs[id].attempt = attempt; }, { id: chatId, attempt });
    await page.waitForFunction((attempt) =>
      document.querySelector("#task-identity").textContent.includes(`第 ${attempt} 次`), attempt);
    assert.equal(await page.locator(`${target}:focus`).count(), 1, button);
    await page.keyboard.press("Enter");
    assert.deepEqual(await sharedCalls(page, "cancel"), []);
  }
});

test("offscreen task details return to the same keyboard target without starting a pending item", async (t) => {
  const page = await openPanel(t, { width: 320, height: 568 });
  await page.evaluate((id) => {
    for (let index = 0; index < 8; index++) {
      const next = id.slice(0, -1) + index;
      window.__jobs[next] = window.__chatJob({ id: next, title: "Same", source: "cli", status: "pending" });
    }
    window.__addChatJob({ title: "Same", source: "cli" });
  }, hostId);
  await page.locator("#tab-search").focus();
  await page.keyboard.press("ArrowRight");
  const open = page.locator(".task-overview-open").first();
  await open.waitFor();
  await open.focus();
  const id = await open.evaluate((node) => node.closest("[data-task-id]").dataset.taskId);
  const inView = (node) => {
    const box = node.getBoundingClientRect();
    const tabs = document.querySelector(".panel-tabs").getBoundingClientRect();
    return box.height > 0 && box.top >= tabs.bottom && box.bottom <= innerHeight;
  };
  const heading = page.locator("#task-title");
  assert.equal(await heading.evaluate(inView), false);
  await page.keyboard.press("Enter");
  assert.equal(await heading.evaluate(inView), true);
  assert.equal(await page.locator("#task-title:focus").count(), 1);
  assert.equal(await page.locator("#task-identity code").innerText(), id.slice(4));
  const reads = (await sharedCalls(page, "list")).length;
  await page.waitForFunction((reads) =>
    window.__serviceCalls.filter((call) => call.action === "list").length > reads, reads);
  await page.keyboard.press("Tab");
  assert.equal(await page.locator("#task-identity code:focus").count(), 1);
  assert.equal(await page.evaluate(() => window.getSelection().toString()), id.slice(4));
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => window.getSelection().toString()), "");
  assert.equal(await page.locator("#task-back:focus").count(), 1);
  await page.keyboard.press("Enter");
  const selected = page.locator(`[data-task-id="${id}"] .task-overview-open:focus`);
  assert.equal(await selected.evaluate(inView), true);

  const queue = page.locator(`.queue-item[data-queue-id="${id}"] .queue-open`);
  await page.setViewportSize({ width: 320, height: 320 });
  await page.locator("#queue-settings > summary").press("Enter");
  await queue.focus();
  await page.keyboard.press("Space");
  assert.equal(await heading.evaluate(inView), true);
  assert.equal(await page.locator("#task-title:focus").count(), 1);
  await page.keyboard.press("Escape");
  assert.equal(await queue.evaluate((node) => node === document.activeElement), true);
  assert.equal(await queue.evaluate(inView), true);
  // The terminal finishes this task while its details are open. Never return
  // to another task's start button, even though all display names match.
  await page.keyboard.press("Enter");
  await page.evaluate((id) => {
    Object.assign(window.__jobs[id], { status: "failed", finishedAt: 300 });
  }, id.slice(4));
  await page.locator("#task-show-history").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#task-search:focus").count(), 1);
  assert.equal(await page.locator("#task-search").evaluate(inView), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((c) => c.action !== "list")), []);
  assert.deepEqual(await hostCalls(page, "tasks.start"), []);
});

for (const target of ["Host", "History"]) {
  test(`a delayed retry leaves the ${target} editor and saved task selection alone`, async (t) => {
    const frame = await openIdlePanel(t, { embedded: true, width: 760, height: 720 });
    const page = frame.page();
    await frame.evaluate(async (id) => {
      window.__emit("context.changed", { visible: true });
      window.__jobs[id] = window.__chatJob({ id, source: "cli", status: "pending" });
      window.__addChatJob({ source: "cli", status: "failed", finishedAt: 300 });
      await window.__tickList(1);
      window.__holdAction = "retry";
    }, hostId);
    await frame.locator("#tab-task").click();
    await frame.locator(".task-overview-open").press("Enter");
    await frame.locator("#task-search").fill(hostId);
    await frame.locator("#tab-history").click();
    const preferences = () => frame.evaluate(() =>
      Object.entries(localStorage).filter(([key]) => key.startsWith("video-download.")).sort(),
    );
    const before = await preferences();
    await frame.locator('[data-history-shortcut="retry"]').press("Enter");
    await frame.waitForFunction(() => window.__releaseAction);
    const host = page.locator("#host-editor");
    await host.fill("draft");
    assert.deepEqual(await frame.evaluate(() => [document.hidden, document.hasFocus()]), [false, false]);
    const editor = target === "Host" ? host : frame.locator("#history-search");
    if (target === "History") await editor.fill("draft");
    await frame.evaluate(() => window.__releaseAction());
    const updated = frame.locator(`[data-task-id="cli:${chatId}"][data-state="queued"]`);
    await updated.waitFor({ state: "attached" });
    await page.keyboard.type("-continued");
    assert.equal(await editor.inputValue(), "draft-continued");
    assert.equal(await frame.locator("#tab-history").getAttribute("aria-selected"), "true");
    assert.equal(await frame.locator("#task-search").inputValue(), hostId);
    assert.deepEqual(await preferences(), before);
    assert.deepEqual(await frame.evaluate(() => window.__serviceCalls.filter((c) => c.action !== "list")), [
      { action: "retry", id: chatId, expectedAttempt: 1 },
    ]);
    assert.deepEqual(await hostCalls(frame, "tasks.start"), []);
  });
}

test("keyboard retry from history brings the exact CLI task and its actions into view at 320px", async (t) => {
  const page = await openPanel(t, { width: 320, height: 640 });
  await page.evaluate((id) => {
    for (let index = 0; index < 4; index++) {
      const other = id.slice(0, -1) + index;
      window.__jobs[other] = window.__chatJob({
        id: other, title: "Same", source: "cli", status: index ? "queued" : "running",
      });
    }
    window.__addChatJob({ title: "Same", source: "cli", status: "failed", finishedAt: 300 });
  }, hostId);
  await page.locator("#tab-history").click();
  await page.locator('[data-history-shortcut="retry"]').focus();
  await page.keyboard.press("Enter");
  const row = page.locator(`[data-task-id="cli:${chatId}"][data-state="queued"]`);
  await row.waitFor();
  assert.deepEqual(await sharedCalls(page, "retry"), [
    { action: "retry", id: chatId, expectedAttempt: 1 },
  ]);
  assert.equal(
    await row.locator(".task-overview-open").evaluate((node) => node === document.activeElement),
    true,
  );
  const box = await row.boundingBox();
  assert.ok(box && box.y >= 0 && box.y + box.height <= 640, "the entire retried card must be visible");
  await page.keyboard.press("Tab");
  assert.equal(
    await row.locator('[data-task-action="cancel"]').evaluate((node) => node === document.activeElement),
    true,
  );
});

test("reopening follows the selected CLI ID into history and retry reveals that attempt despite a stale filter", async (t) => {
  const page = await openPanel(t, { width: 320 });
  await page.evaluate((id) => {
    window.__jobs[id] = window.__chatJob({ id, title: "Same", source: "cli" });
    window.__addChatJob({ title: "Same", source: "cli", attempt: 3 });
  }, hostId);
  await page.locator("#tab-task").click();
  const selected = page.locator(`[data-task-id="cli:${chatId}"]`);
  await selected.locator(".task-overview-open").click();
  await page.evaluate(() => window.__addChatJob({
    title: "Same", source: "cli", attempt: 3, status: "interrupted", cancelRequestedAt: 250,
    error: { code: "HEARTBEAT_EXPIRED", message: "任务心跳已过期" },
  }));
  await page.reload();
  await ready(page);
  assert.match(await page.locator("#task-status").innerText(), /心跳.*确认/);
  assert.equal(await page.locator("#task-identity code").innerText(), chatId);
  assert.match(await page.locator("#task-identity").innerText(), /第 3 次/);
  assert.deepEqual(await sharedCalls(page, "retry"), []);
  await page.locator("#task-show-history").click();
  const history = page.locator(`[data-history-id="cli:${chatId}"].history-item`);
  await history.locator("summary.history-row-heading").click();
  assert.equal(await history.locator(".shared-identity code").innerText(), chatId);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.locator("#tab-task").click();
  await page.locator("#task-search").fill(hostId);
  await page.locator("#tab-history").click();
  await history.locator('[data-history-shortcut="retry"]').click();
  await selected.waitFor();
  assert.deepEqual(await sharedCalls(page, "retry"), [{ action: "retry", id: chatId, expectedAttempt: 3 }]);
  assert.equal(await selected.locator(".task-overview-open").getAttribute("aria-pressed"), "true");
  assert.match(await selected.innerText(), new RegExp(chatId.slice(-6)));
  assert.match(await page.locator("#task-identity").innerText(), /第 4 次/);
  await page.locator("#task-identity code").click();
  assert.equal(await page.evaluate(() => window.getSelection().toString()), chatId);
  await page.evaluate(() => window.__emit("context.changed", { visible: false }));
  assert.equal(await page.evaluate(() => window.getSelection().toString()), "");
  assert.equal(await page.locator("#task-guidance").isHidden(), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test("hidden startup never substitutes a same-title task for an externally archived selection", async (t) => {
  const page = await openHiddenPanel(t, { width: 390 });
  const show = async () => {
    await waitForLocalHistory(page);
    assert.deepEqual(await hostCalls(page, "process.spawn"), []);
    await page.evaluate(() => window.__emit("context.changed", { visible: true }));
    await ready(page);
  };
  await page.evaluate(() => window.__addChatJob({ title: "Same", source: "cli", status: "pending" }));
  await show();
  await page.locator("#tab-task").click();
  await page.locator(".task-overview-open").click();
  await page.evaluate((id) => {
    window.__emit("context.changed", { visible: false });
    window.__jobs[id] = window.__chatJob({ id, title: "Same", source: "cli" });
    window.__addChatJob({ title: "Same", source: "cli", status: "pending", archivedAt: 400 });
  }, hostId);
  await page.reload();
  await show();
  assert.equal(await page.locator("#task-card").isHidden(), true);
  assert.equal(await page.locator('.task-overview-open[aria-pressed="true"]').count(), 0);
  assert.match(await page.locator("#shared-service-status").innerText(), new RegExp(chatId));
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((c) => c.action !== "list")), []);
  await page.locator(".task-overview-open").click();
  assert.equal(await page.locator("#task-identity code").innerText(), hostId);

  // A confirmed local archive removes that saved choice instead of warning on every startup.
  await page.evaluate((id) => Object.assign(window.__jobs[id], { status: "failed", finishedAt: 500 }), hostId);
  await page.locator("#tab-history").click();
  await page.locator(".history-item").waitFor();
  await page.locator("#clear-history").click();
  await page.locator(".empty-history").waitFor();
  assert.deepEqual(await sharedCalls(page, "archive"), [{ action: "archive", id: hostId, expectedAttempt: 1 }]);
  await page.locator("#tab-task").click();
  await page.reload();
  await show();
  assert.doesNotMatch(await page.locator("#shared-service-status").innerText(), /未找到所选任务/);
  assert.equal(await page.locator("#task-overview-empty").isVisible(), true);
});

test("reopening on an incomplete list never substitutes a same-title task for the missing ID", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() => window.__addChatJob({ title: "Same" }));
  await page.locator("#tab-task").click();
  await page.locator(".task-overview-open").click();
  await page.evaluate((id) => {
    localStorage.setItem("fixture.truncated", "true");
    localStorage.setItem("fixture.shared.jobs", JSON.stringify({
      [id]: window.__chatJob({ id, title: "Same" }),
    }));
  }, hostId);
  await page.reload();
  await ready(page);
  assert.equal(await page.locator("#task-card").isHidden(), true);
  assert.match(await page.locator("#shared-service-status").textContent(), /未找到所选任务/);
  assert.match(await page.locator("#shared-service-status").textContent(), new RegExp(chatId));
  await page.locator("#tab-history").click();
  assert.match(await page.locator(".empty-history").innerText(), /列表.*范围/);
  await page.evaluate(() => {
    window.__listTruncated = false;
    window.__addChatJob({ title: "Back" });
  });
  await page.locator("#tab-task").click();
  await page.locator("#task-card").waitFor();
  assert.equal(await page.locator("#task-title").innerText(), "Back");
  assert.equal(await page.locator("#task-identity code").innerText(), chatId);
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((call) => call.action !== "list")), []);
});

test("starting filtered pending tasks never admits a hidden same-title record", async (t) => {
  const page = await openPanel(t, { width: 390 });
  await page.evaluate((id) => {
    const job = { title: "Same", source: "cli", status: "pending" };
    window.__jobs[id] = window.__chatJob({ ...job, id });
    window.__addChatJob(job);
  }, hostId);
  await page.locator("#tab-task").click();
  await page.locator(".task-overview-item").first().waitFor();
  const start = page.locator("#shared-start-pending");
  await page.locator("#task-search").fill(`#${chatId.slice(-6)}`);
  assert.equal(await start.innerText(), "开始匹配的 1 项");
  await start.click();
  await page.waitForFunction(() => window.__serviceCalls.some((call) => call.action === "queue"));
  assert.deepEqual((await sharedCalls(page, "start")).map((call) => call.id), [chatId]);
  assert.equal(await page.evaluate((id) => window.__jobs[id].status, hostId), "pending");
  assert.equal(await start.isDisabled(), true);
  await page.locator("#task-reset").click();
  assert.equal(await start.isEnabled(), true);
});

test("a CLI queued while paused follows the shared queue on reopening without an implicit resume", async (t) => {
  const page = await openPanel(t);
  await page.locator("#tab-task").click();
  await page.evaluate(() => {
    window.__queue.paused = true;
    window.__addChatJob({ source: "cli", status: "queued" });
  });
  await page.reload();
  await ready(page);
  const status = page.locator(".task-overview-status");
  assert.match(await status.innerText(), /队列已暂停/);
  assert.match(await page.locator("#task-status").innerText(), /队列已暂停/);
  assert.equal(await page.locator("#shared-queue-pump").isDisabled(), true);
  await page.evaluate(() => { window.__queue.paused = false; });
  await page.waitForFunction(() => document.querySelector("#task-status").textContent.includes("等待后台队列空位"));
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((call) => call.action !== "list")), []);
});

for (const key of ["Backspace", "Delete"])
  test(`task search keeps edits across an empty refresh with ${key} at 320px`, async (t) => {
    const page = await openPanel(t, { width: 320, height: 568 });
    await page.evaluate(() => window.__addChatJob({ source: "cli", status: "pending", title: "Same" }));
    await page.locator("#tab-task").click();
    const search = page.locator("#task-search");
    await search.fill("Same");
    await page.evaluate(() => {
      window.__emit("context.changed", { visible: false });
      window.__holdList = true;
      window.__emit("context.changed", { visible: true });
    });
    await page.waitForFunction(() => window.__releaseList);
    // The last visible record can disappear just before or after the edit.
    await search.selectText();
    if (key === "Backspace") await page.keyboard.press(key);
    await page.evaluate((id) => {
      window.__jobs[id].archivedAt = 300;
      window.__releaseList();
    }, chatId);
    await page.locator(".task-overview-item").waitFor({ state: "detached" });
    if (key === "Delete") await page.keyboard.press(key);
    assert.equal(await search.isVisible(), true);
    assert.equal(await page.locator("#task-search:focus").count(), 1);
    await page.keyboard.type("Beta");
    assert.equal(await search.inputValue(), "Beta");
    await page.evaluate((id) => {
      window.__jobs[id] = window.__chatJob({ id, title: "Beta", source: "cli", status: "pending" });
      window.__addChatJob({ title: "Other", source: "cli", status: "pending", attempt: 2 });
      window.__emit("context.changed", { visible: false });
      window.__emit("context.changed", { visible: true });
    }, hostId);
    await page.waitForFunction(() => document.querySelectorAll(".task-overview-item").length === 2);
    assert.equal(await page.locator(".task-overview-item:visible").getAttribute("data-task-id"), `cli:${hostId}`);
    assert.match(await page.locator("#shared-start-pending").innerText(), /匹配的 1 项/);
    assert.equal(await page.locator("#task-search:focus").count(), 1);
    await page.keyboard.press("Enter");
    assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((c) => c.action !== "list")), []);
  });

for (const view of ["task", "queue"])
  test(`a missing filtered ${view} action returns focus to search instead of another task`, async (t) => {
    const page = await openPanel(t, { width: 320, height: 568 });
    await page.evaluate((id) => {
      window.__jobs[id] = window.__chatJob({ id, title: "Other", source: "cli", status: "pending" });
      window.__addChatJob({ title: "Match", source: "cli", status: "pending" });
    }, hostId);
    await page.locator("#tab-task").click();
    await page.locator("#task-search").fill("Match");
    if (view === "queue") await openDetails(page, "queue-settings");
    const action = page.locator(`[data-${view}-action="start"]:visible`);
    await action.focus();
    // Also exercise the original DOM API used by older embedded browsers.
    if (view === "queue")
      await page.locator("#queue-list").evaluate((list) => { list.moveBefore = undefined; });
    // Reordering the same records must retain the exact control.
    await page.evaluate(() => {
      window.__jobs = Object.fromEntries(Object.entries(window.__jobs).reverse());
    });
    await page.waitForFunction((id) =>
      document.querySelector(".task-overview-item").dataset.taskId === `cli:${id}`, chatId);
    assert.equal(await action.evaluate((node) => node === document.activeElement), true);
    await page.evaluate(({ id, other, view }) => {
      window.__emit("context.changed", { visible: false });
      if (view === "queue") window.__jobs[id].archivedAt = 300;
      else window.__jobs[id].title = "Other";
      window.__jobs[other].title = "Match";
      window.__emit("context.changed", { visible: true });
    }, { id: chatId, other: hostId, view });
    await page.locator(`.task-overview-item[data-task-id="cli:${hostId}"]`).waitFor();
    assert.equal(await page.locator("#task-search:focus").count(), 1);
    await page.keyboard.press("Enter");
    assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((c) => c.action !== "list")), []);
  });

test("task search filters cards and details without changing admission; reopening restores the project selection", async (t) => {
  const page = await openPanel(t, { width: 390 });
  await page.evaluate((second) => {
    window.__jobs[second] = window.__chatJob({ id: second, title: "Terminal demo", source: "cli" });
    window.__addChatJob({ title: "Chat demo", status: "pending" });
  }, hostId);
  await page.locator("#tab-task").click();
  const chat = page.locator(`[data-task-id="cli:${chatId}"]`);
  await chat.waitFor();
  const search = page.locator("#task-search");
  await search.fill("聊天  DEMO");
  await page.selectOption("#task-filter", "waiting");
  assert.equal(await page.locator(".task-overview-item:visible").count(), 1);
  assert.equal(await page.locator("#task-overview-count").textContent(), "1 / 2 项");
  assert.equal(await page.locator("#task-tab-indicator").textContent(), "1");
  await openDetails(page, "queue-settings");
  assert.equal(await page.locator("#queue-list .queue-item:visible").count(), 1);
  await chat.locator(".task-overview-open").click();
  assert.equal(await page.locator("#task-title").innerText(), "Chat demo");
  await search.fill(hostId);
  assert.equal(await page.locator(".task-overview-item:visible").count(), 0);
  assert.equal(await page.locator("#task-card").isVisible(), false);
  assert.match(await page.locator("#task-filter-status").innerText(), /没有匹配/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.locator("#task-reset").click();
  assert.equal(await page.locator(".task-overview-item:visible").count(), 2);
  assert.equal(await page.locator("#task-filter").inputValue(), "all");
  assert.equal(await search.evaluate((field) => field === document.activeElement), true);
  await page.reload();
  await ready(page);
  await page.locator("#page-task").waitFor();
  assert.equal(await page.locator("#task-title").innerText(), "Chat demo");
  assert.equal(await chat.locator(".task-overview-open").getAttribute("aria-pressed"), "true");
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((call) => call.action !== "list")), []);
});

for (const width of [320, 1280])
  test(`keyboard search follows a finished terminal ID from Tasks into History at ${width}px`, async (t) => {
    const page = await openPanel(t, { width, height: 760 });
    await page.evaluate((second) => {
      const done = { source: "cli", title: "Terminal", status: "cancelled", finishedAt: 300 };
      window.__jobs[second] = window.__chatJob({ ...done, id: second });
      window.__addChatJob(done);
    }, hostId);
    await page.waitForFunction(() => document.querySelectorAll(".history-item").length === 2);
    await page.locator("#tab-download").press("End");
    await page.keyboard.press("ArrowLeft");
    assert.equal(await page.locator("#tab-task:focus").count(), 1);
    const search = page.locator("#task-search");
    assert.equal(await search.isVisible(), true);
    await search.fill(chatId);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    assert.equal(await page.locator("#task-history-link:focus").count(), 1);
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("#history-search:focus").inputValue(), chatId);
    const row = page.locator(".history-item");
    assert.equal(await row.count(), 1);
    assert.equal(await row.getAttribute("data-history-id"), `cli:${chatId}`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await row.locator(".history-row-heading").focus();
    await page.evaluate((id) => { window.__jobs[id].archivedAt = 350; }, chatId);
    await row.waitFor({ state: "detached" });
    assert.equal(await page.locator("#history-search:focus").count(), 1);
    await page.locator("#history-reset").press("Enter");
    assert.equal(await row.getAttribute("data-history-id"), `cli:${hostId}`);
    assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((call) => call.action !== "list")), []);
  });

test("bulk history actions leave newer CLI attempts intact and report the conflict in History", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() => window.__addChatJob({
    source: "cli", status: "completed", finishedAt: 300,
    files: [{ path: "/fixture/project/downloads/test.mp4", bytes: 123, status: "present" }],
  }));
  await page.locator("#tab-history").click();
  await page.locator(".history-item").waitFor();
  await page.evaluate(() => window.__emit("context.changed", { visible: false }));
  for (const [button, action, attempt] of [
    ["#history-check", "check", 1],
    ["#clear-history", "archive", 2],
  ]) {
    await page.evaluate(({ id, attempt }) => {
      Object.assign(window.__jobs[id], { attempt: attempt + 1, title: `Attempt ${attempt + 1}` });
    }, { id: chatId, attempt });
    await page.locator(button).click();
    await page.getByText(`Attempt ${attempt + 1}`, { exact: true }).first().waitFor();
    assert.deepEqual(await sharedCalls(page, action), [{ action, id: chatId, expectedAttempt: attempt }]);
    assert.match(await page.locator("#history-action-status").textContent(), /轮次已变化/);
  }
  const final = await page.evaluate((id) => window.__jobs[id], chatId);
  assert.equal(final.checkedAt, undefined);
  assert.equal(final.archivedAt, undefined);
});

test("history bulk check and archive operate on matches only, with a keyboard-accessible reset", async (t) => {
  const page = await openPanel(t, { width: 320 });
  await page.evaluate((second) => {
    const file = { path: "/fixture/project/downloads/test.mp4", bytes: 123, status: "present" };
    const done = { status: "completed", finishedAt: 300, files: [file] };
    window.__jobs[second] = window.__chatJob({ ...done, id: second, source: "cli", title: "Terminal" });
    window.__addChatJob(done);
  }, hostId);
  await page.locator("#tab-history").click();
  await page.locator(".history-item").first().waitFor();
  const search = page.locator("#history-search");
  await page.selectOption("#history-filter", "completed");
  await search.fill("聊天 TEST.mp4");
  assert.equal(await page.locator(".history-item").count(), 1);
  await page.locator("#history-check").click();
  await page.waitForFunction(() => !document.querySelector("#history-check").disabled);
  assert.deepEqual((await sharedCalls(page, "check")).map(({id}) => id), [chatId]);
  assert.equal(await page.locator("#clear-history").textContent(), "清除结果");
  await page.locator("#clear-history").click();
  await page.locator(".empty-history").waitFor();
  assert.deepEqual((await sharedCalls(page, "archive")).map(({id}) => id), [chatId]);
  assert.equal(await page.locator("#clear-history").isDisabled(), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.locator("#history-reset").press("Enter");
  assert.equal(await page.locator("#history-filter").inputValue(), "all");
  assert.equal(await search.evaluate((field) => field === document.activeElement), true);
  assert.equal(await page.locator(".history-item").count(), 1);
  assert.match(await page.locator(".history-item").innerText(), /Terminal/);
});

async function openIdlePanel(t, options) {
  const page = await openPanel(t, {
    ...options,
    startupFault: { method: "tasks.queue.get" },
    waitForReady: false,
  });
  await page.waitForFunction(() => window.__startupWaiting > 0);
  await page.evaluate(() => {
    const setInterval = window.setInterval;
    window.setInterval = (callback, delay, ...args) => {
      if (delay !== 5000) return setInterval(callback, delay, ...args);
      window.__tickList = async (ticks) => {
        const before = window.__calls.length;
        for (let i = 0; i < ticks; i++) {
          callback(...args);
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        const calls = window.__calls.slice(before);
        return {
          spawns: calls.filter(({ method }) => method === "process.spawn").length,
          writes: calls.filter(({ method }) => method === "process.write").length,
          ends: calls.filter(({ method }) => method === "process.end").length,
        };
      };
      return setInterval(callback, 60000, ...args);
    };
    window.__releaseStartup();
  });
  await ready(page);
  await page.waitForFunction(() => window.__environmentCalls.some((input) => input.includeLatest));
  return page;
}

test("idle panel observations slow down and a keyboard interaction immediately discovers a CLI job", async (t) => {
  const page = await openIdlePanel(t);
  assert.deepEqual(await page.evaluate(() => window.__tickList(12)), { spawns: 5, writes: 5, ends: 5 });
  assert.deepEqual(await page.evaluate(() => window.__tickList(12)), { spawns: 3, writes: 3, ends: 3 });
  assert.equal((await sharedCalls(page, "list")).length, 9);
  await page.evaluate(() => window.__addChatJob({ source: "cli" }));
  await page.locator("#tab-download").press("End");
  await page.keyboard.press("ArrowLeft");
  await page.locator(".task-overview-item").waitFor();
  assert.equal((await sharedCalls(page, "list")).length, 10);
  assert.deepEqual(await page.evaluate(() => window.__tickList(12)), { spawns: 12, writes: 12, ends: 12 });
  const snapshot = await page.evaluate(async () => {
    window.__addChatJob({ source: "cli", status: "cancelled", finishedAt: 300 });
    await window.__tickList(4);
    window.__addChatJob({ source: "cli", attempt: 2 });
    return window.__tools.get_video_download_context();
  });
  assert.equal(snapshot.queue.find((item) => item.id === `cli:${chatId}`).status, "running");
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((call) => call.action !== "list")), []);
});

test("a hidden panel suspends Host queue polling and reads it once when shown again", async (t) => {
  const page = await openPanel(t, {
    startupFault: { method: "tasks.queue.get" },
    waitForReady: false,
  });
  await page.waitForFunction(() => window.__startupWaiting > 0);
  await page.evaluate(() => {
    const setInterval = window.setInterval;
    window.setInterval = (callback, delay, ...args) => {
      if (delay === 10000) window.__durableTick = () => callback(...args);
      return setInterval(callback, delay, ...args);
    };
    window.__releaseStartup();
  });
  await ready(page);
  const count = (await hostCalls(page, "tasks.queue.get")).length;
  await page.evaluate(() => {
    window.__emit("context.changed", { visible: false });
    window.__durableTick();
  });
  await page.waitForTimeout(600); // Beyond the coordinator's normal 450ms call spacing.
  assert.equal((await hostCalls(page, "tasks.queue.get")).length, count);
  await page.evaluate(() => {
    window.__emit("context.changed", { visible: true });
    window.__emit("context.changed", { visible: true });
  });
  await page.waitForFunction(
    (reads) => window.__calls.filter(({ method }) => method === "tasks.queue.get").length > reads,
    count,
  );
  assert.equal((await hostCalls(page, "tasks.queue.get")).length, count + 1);
  assert.deepEqual(await hostCalls(page, "tasks.start"), []);
  assert.deepEqual(await hostCalls(page, "tasks.queue.set"), []);
});

test("hiding and reopening observes the worker without replaying it or inferring archival on a missing list row", async (t) => {
  const page = await openPanel(t);
  await page.evaluate(() => window.__addChatJob());
  await page.locator("#tab-task").click();
  await page.locator(".task-overview-item").waitFor();
  await page.evaluate(() => {
    window.__emit("context.changed", { visible: false });
    window.__addChatJob({ progress: { fraction: 0.68 } });
  });
  const count = (await sharedCalls(page, "list")).length;
  await page.waitForTimeout(650);
  assert.equal((await sharedCalls(page, "list")).length, count);
  const snapshot = await page.evaluate(() => window.__tools.get_video_download_context());
  assert.equal(snapshot.download.percent, 68);
  assert.equal((await sharedCalls(page, "list")).length, count + 1);
  await page.evaluate(() => {
    window.__listTruncated = true;
    window.__hideJobsReads = 1;
    window.__emit("context.changed", { visible: true });
  });
  await page.waitForFunction(() => document.querySelector("#shared-service-status").textContent.includes("未找到所选任务"));
  assert.doesNotMatch(await page.locator("#task-status").textContent(), /归档/);
  await page.locator(".task-overview-item").waitFor();
  assert.equal(await page.locator("#task-title").innerText(), "Chat fixture video");
  assert.deepEqual(await page.evaluate(() => window.__serviceCalls.filter((call) => call.action !== "list")), []);
});

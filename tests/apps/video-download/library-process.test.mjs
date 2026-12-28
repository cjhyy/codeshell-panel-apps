import assert from "node:assert/strict";
import test from "node:test";
import { createLibraryProcess } from "../../../apps/video-download/app/library-process.js";
import { createProjectBinding } from "../../../apps/video-download/app/project-binding.js";

function event(sequence, stream, text) {
  return { sequence, event: "process.output", payload: { processId: "helper-1", stream, text } };
}
function receipt(events, overrides = {}) {
  return {
    found: true,
    processId: "helper-1",
    status: "exited",
    code: 0,
    events,
    truncated: false,
    hasMore: false,
    sequence: events.at(-1)?.sequence || 0,
    nextSequence: events.at(-1)?.sequence || 0,
    ...overrides,
  };
}
function fixture(handlers = {}) {
  const calls = [];
  const busy = [];
  const panel = {
    async call(method, params) {
      calls.push({ method, params });
      if (handlers[method]) return handlers[method](params);
      if (method === "process.spawn") return { processId: "helper-1" };
      if (method === "process.cancel") return { cancelled: true };
      if (method === "process.find") return { available: true, handle: "node-handle" };
      if (method === "process.resolveEntry") return { handle: "entry-handle" };
      if (method === "process.write" || method === "process.end") return { ok: true };
      if (method === "process.get") return receipt([]);
      throw new Error(`Unexpected method ${method}`);
    },
  };
  const process = createLibraryProcess(panel, { onBusy: (value) => busy.push(value) });
  return { process, calls, busy };
}
const args = { executableHandle: "node-handle", directoryHandle: "directory-handle" };

test("a revoked command stops before the next send while an accepted EOF keeps its receipt", async () => {
  for (const boundary of ["process.spawn", "process.write", "process.end"]) {
    let trusted = true;
    const app = fixture({
      [boundary]() {
        trusted = false;
        return boundary === "process.spawn" ? { processId: "helper-1" } : { ok: true };
      },
    });
    const pending = app.process.run({
      ...args, input: { action: "retry" },
      beforeDispatch() {
        if (!trusted) throw new Error("trust changed");
      },
    });
    if (boundary === "process.end") assert.equal((await pending).code, 0);
    else await assert.rejects(pending, /trust changed/);
    const methods = app.calls.map((call) => call.method);
    assert.deepEqual(methods.slice(methods.indexOf(boundary) + 1),
      [boundary === "process.end" ? "process.get" : "process.cancel"]);
  }
});

test("CLI task listing uses the reviewed library entry and accepts only its bounded protocol", async () => {
  const jobs = {
    format: "mimi-download.cli.jobs",
    schemaVersion: 1,
    jobs: [{ id: "job", status: "running" }],
  };
  const app = fixture({ "process.get": () => receipt([event(1, "stdout", JSON.stringify(jobs))]) });
  assert.deepEqual(await app.process.cliJobs({ handle: "project-directory" }), jobs);
  assert(
    app.calls.some(
      ({ method, params }) =>
        method === "process.resolveEntry" && params.name === "download-library",
    ),
  );
  const input = app.calls
    .filter(({ method }) => method === "process.write")
    .map(({ params }) => params.text)
    .join("");
  assert.deepEqual(JSON.parse(input), { action: "cli-list", files: [] });
  assert.equal(
    app.calls.find(({ method }) => method === "process.spawn").params.directoryHandle,
    "project-directory",
  );
  for (const invalid of [
    { jobs: [] },
    { ...jobs, schemaVersion: 2 },
    { ...jobs, jobs: [{ id: "job" }] },
  ]) {
    const bad = fixture({
      "process.get": () => receipt([event(1, "stdout", JSON.stringify(invalid))]),
    });
    await assert.rejects(bad.process.cliJobs({ handle: "project-directory" }), /不完整/);
  }
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const rateLimited = (retryAfterMs) =>
  Object.assign(new Error("Panel App rate limit exceeded"), {
    code: "RATE_LIMITED",
    retryAfterMs,
  });
function windowBudget() {
  let timestamps = [];
  const windowMs = 40;
  return {
    consume() {
      const now = Date.now();
      timestamps = timestamps.filter((time) => now - time < windowMs);
      if (timestamps.length >= 30) throw rateLimited(timestamps[0] + windowMs - now);
      timestamps.push(now);
    },
    fill() {
      for (let i = timestamps.length; i < 30; i++) this.consume();
    },
  };
}

test("a full 30-call Host window delays stdin EOF without spawning or submitting twice", async () => {
  const budget = windowBudget();
  let ended = false;
  const app = fixture({
    "process.spawn": () => {
      budget.consume();
      budget.fill(); // Other startup calls consume the remaining normal budget.
      return { processId: "helper-1" };
    },
    "process.end": () => {
      budget.consume(); // The Host rejects before dispatching EOF when full.
      assert.equal(ended, false);
      ended = true;
      return { ended: true };
    },
    "process.get": () => {
      assert.equal(ended, true, "the helper must receive EOF before its result is read");
      return receipt([]);
    },
  });
  await app.process.run({ ...args, input: { action: "get" } });
  assert.equal(app.calls.filter(({ method }) => method === "process.spawn").length, 1);
  assert.equal(app.calls.filter(({ method }) => method === "process.write").length, 1);
  assert.equal(app.calls.filter(({ method }) => method === "process.end").length, 2);
  assert.equal(app.calls.filter(({ method }) => method === "process.cancel").length, 0);
  assert.equal(app.process.busy, false);
});

test("a structured Host receipt preserves EOF backoff when cloned Errors lose rate details", async () => {
  const calls = [];
  // Ordinary calls cover startup (27), a concurrent read and the project grant.
  // Spawn takes slot 30. Input chunks have a separate budget.
  let ordinary = 29,
    input = "",
    ended = false;
  const host = {
    async callResult(method, params) {
      calls.push(method);
      if (method !== "process.write" && method !== "process.get" && ++ordinary > 30) {
        // An immediate cancellation would be rejected by the same window.
        setTimeout(() => { ordinary = 0; }, 1);
        return {
          ok: false,
          error: { code: "RATE_LIMITED", message: "Panel App rate limit exceeded", retryAfterMs: 1 },
        };
      }
      if (method === "process.spawn") return { ok: true, value: { processId: "helper-1" } };
      if (method === "process.write") input += params.text;
      if (method === "process.end") ended = true;
      if (method === "process.get") return { ok: true, value: receipt([]) };
      return { ok: true, value: {} };
    },
    async call(method, params) {
      const result = await host.callResult(method, params);
      if (!result.ok)
        throw structuredClone(Object.assign(new Error(result.error.message), result.error));
      return result.value;
    },
  };
  const processes = createLibraryProcess(createProjectBinding(host).panel);
  await processes.run({ ...args, input: { action: "list" } });
  assert.equal(ended, true);
  assert.deepEqual(JSON.parse(input), { action: "list" });
  assert.deepEqual(calls, [
    "process.spawn", "process.write", "process.end", "process.end", "process.get",
  ]);
  assert.equal(processes.busy, false);
});

test("a rejected input chunk can be retried without repeating earlier chunks or skipping EOF", async () => {
  let received = "", rejected = false;
  const input = { action: "list", fixture: "中".repeat(5000) };
  const app = fixture({
    "process.write": ({ text }) => {
      if (received && !rejected) {
        rejected = true;
        throw rateLimited(0);
      }
      received += text;
      return { written: text.length };
    },
    "process.end": () => {
      assert.deepEqual(JSON.parse(received), input);
      return { ended: true };
    },
  });
  await app.process.run({ ...args, input });
  assert.deepEqual(app.calls.map(({ method }) => method), [
    "process.spawn", "process.write", "process.write", "process.write", "process.end", "process.get",
  ]);
});

test("a known pre-dispatch rate rejection may retry spawn once without duplicating a helper", async () => {
  const budget = windowBudget();
  budget.fill();
  let helpers = 0;
  const app = fixture({
    "process.spawn": () => {
      budget.consume();
      helpers++;
      return { processId: "helper-1" };
    },
  });
  await app.process.run(args);
  assert.equal(helpers, 1);
  assert.equal(app.calls.filter(({ method }) => method === "process.spawn").length, 2);
});

test("cleanup waits through the full Host window and retains an unknown EOF error without replay", async () => {
  const budget = windowBudget();
  const cleanupStarted = deferred(),
    cleanup = deferred();
  const unknown = Object.assign(new Error("EOF reply was lost"), { code: "TIMEOUT" });
  const app = fixture({
    "process.spawn": () => {
      budget.consume();
      budget.fill();
      return { processId: "helper-1" };
    },
    "process.end": () => {
      throw unknown;
    },
    "process.cancel": () => {
      budget.consume();
      cleanupStarted.resolve();
      return cleanup.promise;
    },
  });
  const run = app.process.run({ ...args, input: { action: "get" } });
  const assertion = assert.rejects(run, (error) => error === unknown);
  await cleanupStarted.promise;
  assert.equal(app.process.busy, true, "cleanup acknowledgement must be awaited");
  cleanup.resolve({ cancelled: true });
  await assertion;
  assert.equal(app.calls.filter(({ method }) => method === "process.end").length, 1);
  assert.equal(app.calls.filter(({ method }) => method === "process.cancel").length, 2);
  assert.equal(app.process.busy, false);
});

test("unknown lifecycle replies are never replayed and cleanup uncertainty preserves both causes", async () => {
  for (const method of ["process.spawn", "process.write", "process.end", "process.get"]) {
    const unknown = Object.assign(new Error(`${method} reply lost`), {
      code: "TIMEOUT",
      retryAfterMs: 0,
    });
    const app = fixture({
      [method]: () => {
        throw unknown;
      },
    });
    await assert.rejects(app.process.run({ ...args, input: {} }), (error) => error === unknown);
    assert.equal(app.calls.filter((call) => call.method === method).length, 1);
    if (method === "process.write") {
      assert.deepEqual(app.calls.map((call) => call.method), [
        "process.spawn", "process.write", "process.cancel",
      ], "unknown input must be cancelled without dispatching a potentially incomplete request");
    }
  }
  const original = new Error("invalid native result"),
    cleanup = new Error("cancel reply lost");
  const app = fixture({
    "process.get": () => {
      throw original;
    },
    "process.cancel": () => {
      throw cleanup;
    },
  });
  await assert.rejects(app.process.run(args), (error) => {
    assert.equal(error.code, "PROCESS_CLEANUP_UNCERTAIN");
    assert.deepEqual(error.errors, [original, cleanup]);
    assert.equal(error.cause, original);
    assert.match(error.message, /invalid native result.*cancel reply lost/);
    return true;
  });
  assert.equal(app.calls.filter(({ method }) => method === "process.cancel").length, 1);
  assert.equal(app.process.busy, false);
});

test("untrusted retry delays and repeated rate rejections remain bounded", async () => {
  for (const value of [undefined, NaN, Infinity, -1, 10_001]) {
    const rejection = rateLimited(value);
    const app = fixture({
      "process.end": () => {
        throw rejection;
      },
    });
    await assert.rejects(app.process.run({ ...args, input: {} }), (error) => error === rejection);
    assert.equal(app.calls.filter(({ method }) => method === "process.end").length, 1);
  }
  const rejection = rateLimited(0);
  const app = fixture({
    "process.end": () => {
      throw rejection;
    },
  });
  await assert.rejects(app.process.run({ ...args, input: {} }), (error) => error === rejection);
  assert.equal(app.calls.filter(({ method }) => method === "process.end").length, 4);
  assert.equal(app.calls.filter(({ method }) => method === "process.cancel").length, 1);
});

test("abort interrupts execution backoff while cleanup retains its independent retry budget", async () => {
  const controller = new AbortController();
  let cancels = 0;
  const app = fixture({
    "process.end": () => {
      setTimeout(() => controller.abort(), 5);
      throw rateLimited(5000);
    },
    "process.cancel": () => {
      if (++cancels === 1) throw rateLimited(40);
      return { cancelled: true };
    },
  });
  const started = Date.now();
  await assert.rejects(
    app.process.run({ ...args, input: {}, signal: controller.signal }),
    /已取消/,
  );
  assert.ok(Date.now() - started < 1000, "aborting must not wait for the execution retry delay");
  assert.equal(app.calls.filter(({ method }) => method === "process.end").length, 1);
  assert.equal(cancels, 2);
  assert.equal(app.process.busy, false);
});

test("retained receipts recover output even when a process exits before spawn resolves", async () => {
  const starting = deferred();
  const app = fixture({
    "process.spawn": () => starting.promise,
    "process.get": () =>
      receipt([
        event(1, "stdout", "first\n"),
        event(2, "stderr", "warning\n"),
        { sequence: 3, event: "process.exit", payload: { code: 0 } },
      ]),
  });
  const run = app.process.run(args);
  assert.equal(app.process.busy, true);
  assert.equal(app.process.ignores({ processId: "helper-1" }), true);
  starting.resolve({ processId: "helper-1" });
  assert.deepEqual(await run, { code: 0, stdout: "first\n", stderr: "warning\n" });
  assert.equal(app.process.ignores({ processId: "helper-1" }), true);
  assert.equal(app.process.ignores({ processId: "unrelated" }), false);
  assert.equal(app.process.busy, false);
  assert.deepEqual(app.busy, [true, false]);
  assert.equal(app.calls.filter(({ method }) => method === "process.cancel").length, 0);
});

test("receipt pages preserve per-stream output order and advance the exact cursor", async () => {
  const app = fixture({
    "process.get": ({ afterSequence }) =>
      afterSequence === 0
        ? receipt([event(1, "stdout", "A"), event(2, "stderr", "1")], {
            hasMore: true,
            sequence: 5,
          })
        : receipt([
            event(3, "stdout", "B"),
            event(4, "stderr", "2"),
            { sequence: 5, event: "process.exit", payload: { code: 0 } },
          ]),
  });
  assert.deepEqual(await app.process.run(args), { code: 0, stdout: "AB", stderr: "12" });
  assert.deepEqual(
    app.calls
      .filter(({ method }) => method === "process.get")
      .map(({ params }) => params.afterSequence),
    [0, 2],
  );
});

test("an abort while spawn is pending cancels the returned process and releases busy state", async () => {
  const starting = deferred();
  const controller = new AbortController();
  const app = fixture({ "process.spawn": () => starting.promise });
  const run = app.process.run({ ...args, signal: controller.signal });
  controller.abort();
  starting.resolve({ processId: "helper-1" });
  await assert.rejects(run, /已取消/);
  assert.equal(app.process.busy, false);
  assert.deepEqual(
    app.calls
      .filter(({ method }) => method === "process.cancel")
      .map(({ params }) => params.processId),
    ["helper-1"],
  );
  assert.equal(
    app.calls.some(({ method }) => method === "process.get"),
    false,
  );
});

test("an already aborted signal does not start a process", async () => {
  const controller = new AbortController();
  controller.abort();
  const app = fixture();
  await assert.rejects(app.process.run({ ...args, signal: controller.signal }), /已取消/);
  assert.equal(app.calls.length, 0);
  assert.equal(app.process.busy, false);
});

test("truncated, missing, mismatched and out-of-order receipts fail closed and cancel the helper", async () => {
  const receipts = [
    receipt([], { truncated: true }),
    { found: false, processId: "helper-1" },
    receipt([], { processId: "other" }),
    receipt([event(2, "stdout", "gap")]),
    receipt([event(1, "stdout", "A"), event(1, "stdout", "duplicate")]),
  ];
  for (const response of receipts) {
    const app = fixture({ "process.get": () => response });
    await assert.rejects(app.process.run(args), /不完整|顺序异常/);
    assert.equal(
      app.calls.some(({ method }) => method === "process.cancel"),
      true,
    );
    assert.equal(app.process.busy, false);
  }
});

test("timeouts and oversized output cancel the helper without leaking busy state", async () => {
  const timeout = fixture();
  await assert.rejects(timeout.process.run({ ...args, timeout: -1 }), /超时/);
  assert.equal(
    timeout.calls.some(({ method }) => method === "process.cancel"),
    true,
  );
  const oversized = fixture({
    "process.get": () => receipt([event(1, "stdout", "x".repeat(4_000_001))]),
  });
  await assert.rejects(oversized.process.run(args), /过大/);
  assert.equal(oversized.process.busy, false);
});

test("stdin is written in ordered Unicode-safe chunks and closed before reading the result", async () => {
  const prefixLength = '{"action":"check","files":[{"path":"'.length;
  const input = { action: "check", files: [{ path: `${"a".repeat(4095 - prefixLength)}😀.mp4` }] };
  const app = fixture();
  await app.process.run({ ...args, input, entryHandle: "reviewed-entry" });
  const writes = app.calls.filter(({ method }) => method === "process.write");
  assert(writes.length >= 2);
  assert.equal(writes.map(({ params }) => params.text).join(""), JSON.stringify(input));
  for (const { params } of writes) {
    assert.doesNotMatch(params.text, /^[\uDC00-\uDFFF]/);
    assert.doesNotMatch(params.text, /[\uD800-\uDBFF]$/);
  }
  assert.equal(app.calls[0].params.stdin, "pipe");
  assert.equal(app.calls[0].params.entryHandle, "reviewed-entry");
  assert(
    app.calls.findIndex(({ method }) => method === "process.end") <
      app.calls.findIndex(({ method }) => method === "process.get"),
  );
});

test("file checks reuse only the reviewed entry handles and parse the native JSON result", async () => {
  const files = [{ path: "video.mp4" }];
  const response = {
    files: [{ path: "video.mp4", status: "present", bytes: 10, modifiedAt: 100 }],
  };
  const app = fixture({
    "process.get": () => receipt([event(1, "stdout", JSON.stringify(response))]),
  });
  assert.deepEqual(await app.process.files({ handle: "dir" }, "check", files), response.files);
  assert.deepEqual(await app.process.files({ handle: "dir" }, "check", files), response.files);
  assert.equal(app.calls.filter(({ method }) => method === "process.find").length, 1);
  assert.equal(app.calls.filter(({ method }) => method === "process.resolveEntry").length, 1);
  assert.equal(
    app.calls.find(({ method }) => method === "process.resolveEntry").params.name,
    "download-library",
  );
});

test("a rejected file helper grant is discarded without repeating the open action", async () => {
  let generation = 1;
  const app = fixture({
    "process.resolveEntry": () => ({ handle: `entry-${generation}` }),
    "process.spawn": ({ entryHandle }) => {
      if (entryHandle !== `entry-${generation}`) throw new Error("expired grant");
      return { processId: "helper-1" };
    },
    "process.get": () => receipt([event(1, "stdout", JSON.stringify({
      files: [{ path: "video.mp4", status: "present", bytes: 10, modifiedAt: 100 }],
    }))]),
  });
  const open = () => app.process.files({ handle: "dir" }, "open", [{ path: "video.mp4" }]);
  await open();
  generation++;
  await assert.rejects(open(), /expired grant/);
  assert.equal(app.calls.filter(({ method }) => method === "process.spawn").length, 2);
  await open();
  assert.equal(app.calls.filter(({ method }) => method === "process.write").length, 2);
});

test("video search runs only the reviewed native entry with bounded query input", async () => {
  const response = {
    candidates: [{ title: "Blender AI", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }],
    source: "platform-search",
  };
  const app = fixture({
    "process.get": () => receipt([event(1, "stdout", JSON.stringify(response))]),
  });
  assert.deepEqual(
    await app.process.search({ handle: "dir" }, "youtube", "Blender AI", 8),
    response,
  );
  assert.equal(
    app.calls.find(({ method }) => method === "process.resolveEntry").params.name,
    "video-search",
  );
  assert.equal(
    app.calls.find(({ method }) => method === "process.spawn").params.entryHandle,
    "entry-handle",
  );
  assert.equal(
    app.calls.find(({ method }) => method === "process.write").params.text,
    JSON.stringify({ platform: "youtube", query: "Blender AI", limit: 8 }),
  );
});

test("Cookie handles go only to the requested spawn and are never inherited by a Node search", async () => {
  const response = { source: "search-index", candidates: [] };
  const app = fixture({
    "process.get": () => receipt([event(1, "stdout", JSON.stringify(response))]),
  });
  const fileArgumentHandles = ["authorized-cookie-handle"];
  await app.process.run({
    executableHandle: "yt-dlp-handle",
    directoryHandle: "directory-handle",
    args: ["--ignore-config", "--", "bilisearch1:owned query"],
    fileArgumentHandles,
  });
  await app.process.search({ handle: "directory-handle" }, "bilibili", "owned query", 1);
  const spawns = app.calls.filter(({ method }) => method === "process.spawn");
  assert.equal(spawns.length, 2);
  assert.deepEqual(spawns[0].params, {
    executableHandle: "yt-dlp-handle",
    directoryHandle: "directory-handle",
    args: ["--ignore-config", "--", "bilisearch1:owned query"],
    fileArgumentHandles: ["authorized-cookie-handle"],
  });
  assert.ok(!spawns[1].params.fileArgumentHandles?.length);
  assert.equal(spawns[1].params.entryHandle, "entry-handle");
  const input = app.calls
    .filter(({ method }) => method === "process.write")
    .map(({ params }) => params.text)
    .join("");
  assert.deepEqual(JSON.parse(input), { platform: "bilibili", query: "owned query", limit: 1 });
  assert.doesNotMatch(input, /authorized-cookie-handle/);
});

test("simultaneous auxiliary processes keep their platform Cookie grants separate", async () => {
  const spawns = [];
  const process = createLibraryProcess({
    async call(method, params) {
      if (method === "process.spawn") {
        spawns.push(params);
        return { processId: `helper-${spawns.length}` };
      }
      assert.equal(method, "process.get");
      return receipt([], { processId: params.processId });
    },
  });
  await Promise.all([
    process.run({ ...args, fileArgumentHandles: ["bilibili-cookie-handle"] }),
    process.run({ ...args, fileArgumentHandles: ["youtube-cookie-handle"] }),
    process.run(args),
  ]);
  assert.deepEqual(
    spawns.map(({ fileArgumentHandles }) => fileArgumentHandles || []),
    [["bilibili-cookie-handle"], ["youtube-cookie-handle"], []],
  );
  assert.equal(process.busy, false);
});

test("a failed native entry lookup can be retried instead of caching its rejection", async () => {
  let finds = 0;
  const app = fixture({
    "process.find": () =>
      ++finds === 1 ? { available: false } : { available: true, handle: "node" },
    "process.get": () =>
      receipt([
        event(1, "stdout", JSON.stringify({ files: [{ path: "video.mp4", status: "missing" }] })),
      ]),
  });
  await assert.rejects(
    app.process.files({ handle: "dir" }, "check", [{ path: "video.mp4" }]),
    /文件检查工具/,
  );
  assert.equal(
    (await app.process.files({ handle: "dir" }, "check", [{ path: "video.mp4" }]))[0].status,
    "missing",
  );
  assert.equal(finds, 2);
});

test("file results reject non-JSON, process errors, wrong counts and mismatched records", async () => {
  const invalid = [
    { stdout: "not-json", code: 0 },
    { stdout: JSON.stringify({ files: [], error: "failed" }), code: 1 },
    { stdout: JSON.stringify({ files: [] }), code: 0 },
    {
      stdout: JSON.stringify({
        files: [{ path: "another.mp4", status: "present", bytes: 20, modifiedAt: 100 }],
      }),
      code: 0,
    },
    { stdout: JSON.stringify({ files: [{ path: "video.mp4", status: "invented" }] }), code: 0 },
  ];
  for (const result of invalid) {
    const app = fixture({
      "process.get": () => receipt([event(1, "stdout", result.stdout)], { code: result.code }),
    });
    await assert.rejects(
      app.process.files({ handle: "dir" }, "check", [{ path: "video.mp4" }]),
      /结果|failed|失败/,
    );
  }
});

test("native stdin contains only path and stable metadata, never cached state or handles", async () => {
  const app = fixture({
    "process.get": () =>
      receipt([
        event(
          1,
          "stdout",
          JSON.stringify({
            files: [{ path: "video.mp4", status: "present", bytes: 10, modifiedAt: 100 }],
          }),
        ),
      ]),
  });
  await app.process.files({ handle: "dir" }, "check", [
    {
      path: "video.mp4",
      status: "present",
      bytes: 10,
      modifiedAt: 100,
      handle: "must-not-cross",
      error: "old error",
    },
  ]);
  const request = JSON.parse(
    app.calls
      .filter(({ method }) => method === "process.write")
      .map(({ params }) => params.text)
      .join(""),
  );
  assert.deepEqual(request, {
    action: "check",
    files: [{ path: "video.mp4", bytes: 10, modifiedAt: 100 }],
  });
});

test("only an exact Node spawn refusal is classified as not confirmed, without retry or cleanup", async () => {
  for (const code of ["OPERATION_FAILED", undefined]) {
    const denied = Object.assign(new Error("User denied running node"), code ? { code } : {});
    const app = fixture({
      "process.spawn": () => {
        throw denied;
      },
    });
    await assert.rejects(
      app.process.run(args),
      (error) =>
        error.code === "EXECUTION_NOT_CONFIRMED" &&
        error.confirmed === true &&
        error.cause === denied,
    );
    assert.deepEqual(
      app.calls.map(({ method }) => method),
      ["process.spawn"],
    );
    assert.equal(app.process.busy, false);
  }
  for (const [code, message, method] of [
    ["OPERATION_FAILED", "Network unavailable", "process.spawn"],
    ["REVOKED", "User denied running node", "process.spawn"],
    ["TIMEOUT", "User denied running node", "process.spawn"],
    ["OPERATION_FAILED", "User denied running ffmpeg", "process.spawn"],
    ["OPERATION_FAILED", "User denied running node", "process.end"],
  ]) {
    const original = Object.assign(new Error(message), { code });
    const app = fixture({
      [method]: () => {
        throw original;
      },
    });
    await assert.rejects(app.process.run({ ...args, input: {} }), (error) => error === original);
  }
});

test("a rate-delayed spawn rechecks a concurrent refusal before retrying", async () => {
  let spawnCalls = 0,
    paused;
  const reachedRateLimit = deferred();
  const process = createLibraryProcess(
    {
      async call(method) {
        assert.equal(method, "process.spawn");
        spawnCalls++;
        if (spawnCalls === 1) {
          reachedRateLimit.resolve();
          throw rateLimited(40);
        }
        throw Object.assign(new Error("User denied running node"), { code: "OPERATION_FAILED" });
      },
    },
    {
      beforeStart() {
        if (paused) throw paused;
      },
      onExecutionNotConfirmed(error) {
        paused = error;
      },
    },
  );
  const first = assert.rejects(process.run(args), { code: "EXECUTION_NOT_CONFIRMED" });
  await reachedRateLimit.promise;
  await assert.rejects(process.run(args), { code: "EXECUTION_NOT_CONFIRMED" });
  await first;
  assert.equal(spawnCalls, 2, "the waiting run cannot open a third confirmation");
  assert.equal(process.busy, false);
});

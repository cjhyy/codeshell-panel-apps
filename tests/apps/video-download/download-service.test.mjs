import assert from "node:assert/strict";
import test from "node:test";
import { createDownloadService } from "../../../apps/video-download/app/download-service.js";

const id = "12345678-1234-4567-8901-123456789abc";
const otherId = "12345678-1234-4567-8901-123456789def";
const job = (overrides = {}) => ({
  id,
  status: "running",
  url: "https://example.com/video",
  attempt: 1,
  ...overrides,
});
const queue = (overrides = {}) => ({
  revision: 1,
  paused: false,
  maxConcurrent: 2,
  active: 0,
  ...overrides,
});
const response = (result, overrides = {}) => ({
  code: 0,
  stdout: JSON.stringify({
    format: "mimi-download.service",
    schemaVersion: 1,
    ok: true,
    result,
    ...overrides,
  }),
});
const failure = (code = "JOB_BUSY") =>
  response(undefined, { ok: false, error: { code, message: "任务仍在运行。" } });
function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
async function until(predicate) {
  for (let index = 0; index < 100; index++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.fail("Fixture condition was not reached");
}
function fixture({ run, call, changed } = {}) {
  const calls = [],
    runs = [],
    changes = [],
    errors = [];
  let context = { cwd: "/project", host: "fixture", appId: "video-download" },
    invalidated = false;
  const service = createDownloadService({
    panel: {
      async call(method, input) {
        calls.push({ method, input });
        if (call) {
          const result = await call(method, input);
          if (result !== undefined) return result;
        }
        if (method === "process.find") return { available: true, handle: "node-handle" };
        if (method === "process.resolveEntry") return { handle: "service-entry" };
        if (method === "filesystem.getKnownDirectory")
          return { handle: "project-grant", path: "/project" };
        throw new Error(`Unexpected Host method: ${method}`);
      },
    },
    processes: {
      async run(input) {
        runs.push(input);
        if (run) return run(input, runs.length);
        return response(input.input.action === "list" ? { jobs: [], queue: queue() } : job());
      },
    },
    getContext: () => context,
    assertCurrent() {
      if (invalidated)
        throw Object.assign(new Error("project changed"), { code: "PROJECT_CHANGED" });
    },
    onChanged(records, result, details) {
      changes.push({ records, result });
      changed?.(records, result, details);
    },
    onError(value) {
      errors.push(value);
    },
  });
  return {
    service,
    calls,
    runs,
    changes,
    errors,
    setContext(next) {
      context = next;
    },
    invalidate() {
      invalidated = true;
    },
  };
}

test("opening a client has no side effects; observing immediately reads the reviewed service in the authorized project", async (t) => {
  const app = fixture();
  t.after(() => app.service.destroy());
  assert.deepEqual(app.calls, []);
  assert.deepEqual(app.runs, []);
  await app.service.startObserving({ intervalMs: 60_000 });
  assert.deepEqual(app.calls, [
    { method: "process.find", input: { name: "node" } },
    {
      method: "process.resolveEntry",
      input: { name: "download-service", executableHandle: "node-handle" },
    },
    { method: "filesystem.getKnownDirectory", input: { name: "project" } },
  ]);
  assert.deepEqual(app.runs[0], {
    executableHandle: "node-handle",
    entryHandle: "service-entry",
    directoryHandle: "project-grant",
    input: { action: "list" },
    timeout: 30_000,
  });
  assert.deepEqual(app.service.records, []);
  assert.deepEqual(app.service.queue, queue());
  assert.equal(app.changes.length, 1);
});

test("an empty project keeps discovering tasks submitted by Chat without panel-created work", async (t) => {
  let reads = 0;
  const app = fixture({
    run: () => response({ jobs: ++reads === 1 ? [] : [job()], queue: queue() }),
  });
  t.after(() => app.service.destroy());
  await app.service.startObserving({ intervalMs: 5 });
  await until(() => app.service.records.length === 1);
  assert(app.runs.length >= 2);
  assert(app.runs.every(({ input }) => input.action === "list"));
});

function observationClock(t) {
  let tick;
  t.mock.method(globalThis, "setInterval", (callback, interval) => {
    assert.equal(interval, 5000);
    tick = callback;
    return {};
  });
  return async (ticks = 1) => {
    for (let i = 0; i < ticks; i++) {
      tick();
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
}

test("confirmed idle snapshots back off in steps and a newly discovered CLI job restores every tick", async (t) => {
  const tick = observationClock(t);
  let snapshot = { jobs: [], queue: queue() };
  const app = fixture({ run: () => response(snapshot) });
  t.after(() => app.service.destroy());
  await app.service.startObserving();
  const observed = [];
  for (let i = 1; i <= 24; i++) {
    const before = app.runs.length;
    await tick();
    if (app.runs.length > before) observed.push(i * 5);
  }
  assert.deepEqual(observed, [5, 10, 20, 40, 60, 80, 100, 120]);
  snapshot = { jobs: [job()], queue: queue({ active: 1 }) };
  await tick(4);
  assert.deepEqual(app.service.records, [job()]);
  const before = app.runs.length;
  await tick(12);
  assert.equal(app.runs.length - before, 12);
  assert(app.runs.every(({ input }) => input.action === "list"));
});

test("only complete, idle and unchanged history can reduce automatic list reads", async (t) => {
  const tick = observationClock(t);
  const done = job({ status: "completed", updatedAt: 240 });
  let snapshot = { jobs: [done], queue: queue() };
  const app = fixture({ run: () => response(snapshot) });
  t.after(() => app.service.destroy());
  await app.service.startObserving();
  await tick(4);
  assert.equal(app.runs.length, 4);
  snapshot = { jobs: [done], queue: queue({ revision: 2 }) };
  await tick(5);
  assert.equal(app.runs.length, 6, "new queue revisions restore the 5 s cadence");
  for (const change of [
    { jobs: [], truncated: true },
    { jobs: [], warnings: [{ code: "RECORD_UNREADABLE" }] },
    { jobs: [], queue: queue({ active: 1 }) },
    { jobs: [], queue: queue({ warnings: [{ code: "INVALID_SLOT" }] }) },
    ...["pending", "queued", "running", "cancelling", "paused", "restored"].map(
      (status) => ({ jobs: [job({ status })] }),
    ),
  ]) {
    snapshot = { queue: queue(), ...change };
    const before = app.runs.length;
    await tick(6);
    assert.equal(app.runs.length - before, 6, JSON.stringify(change));
  }
});

test("only identical idle data can reuse history, and a failed read forces a fresh display", async (t) => {
  const done = job({ status: "completed", files: [{ path: "video.mp4", bytes: 9 }] });
  let snapshot = { jobs: [done], queue: queue() };
  const identical = [];
  const app = fixture({
    run() {
      if (!snapshot) throw new Error("offline");
      return response(snapshot);
    },
    changed(_records, _result, details) { identical.push(details.sameIdleList); },
  });
  t.after(() => app.service.destroy());
  const read = async (expected) => {
    await app.service.refresh();
    assert.equal(identical.at(-1), expected);
  };
  await read(false);
  await read(true);
  done.files[0].bytes++;
  await read(false);
  snapshot = null;
  await assert.rejects(app.service.refresh(), /offline/);
  snapshot = { jobs: [done], queue: queue() };
  await read(false);
  await read(true);
  snapshot.truncated = true;
  await read(false);
  snapshot = { jobs: [job()], queue: queue({ active: 1 }) };
  await read(false);
  await read(false);
  assert.equal(app.runs.length, 9, "each explicit refresh must still read the project");
});

test("explicit reads, visibility, and user activity wake idle polling without repeating work", async (t) => {
  const tick = observationClock(t);
  const app = fixture();
  t.after(() => app.service.destroy());
  await app.service.startObserving();
  for (const wake of [
    () => app.service.refresh(),
    () => { app.service.setVisible(false); app.service.setVisible(true); },
    () => { app.service.wake(); app.service.wake(); },
  ]) {
    await tick(4);
    const count = app.runs.length;
    await wake();
    await new Promise((resolve) => setImmediate(resolve));
    await tick(1);
    assert.equal(app.runs.length - count, 2);
  }
  app.service.pauseObserving();
  const count = app.runs.length;
  app.service.wake();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(app.runs.length, count);
  assert(app.runs.every(({ input }) => input.action === "list"));
});

test("a failed discovery or a user command ends idle backoff immediately", async (t) => {
  const tick = observationClock(t);
  let unavailable = false;
  const app = fixture({
    run: ({ input }) => {
      if (unavailable) throw new Error("offline");
      return response(input.action === "list" ? { jobs: [], queue: queue() } : job());
    },
  });
  t.after(() => app.service.destroy());
  await app.service.startObserving();
  await tick(4);
  unavailable = true;
  await tick(4);
  assert.equal(app.service.stale, true);
  unavailable = false;
  await tick();
  assert.equal(app.service.stale, false);
  await tick(4);
  const count = app.runs.length;
  await app.service.start(id, 1);
  await tick();
  assert.deepEqual(app.runs.slice(count).map(({ input }) => input.action), ["start", "list"]);
});

test("a disconnected list drops waiting commands and the next read reacquires service handles", async (t) => {
  const lost = deferred();
  let generation = 1;
  const app = fixture({
    call(method) {
      if (method === "process.find") return { available: true, handle: `node-${generation}` };
      if (method === "process.resolveEntry") return { handle: `service-${generation}` };
    },
    run({ executableHandle, entryHandle, input }, count) {
      if (count === 2) return lost.promise;
      if (executableHandle !== `node-${generation}` || entryHandle !== `service-${generation}`)
        throw new Error("expired grant");
      if (input.action !== "list") return response(job());
      return response({ jobs: [job({ attempt: generation })], queue: queue() });
    },
  });
  t.after(() => app.service.destroy());
  await app.service.refresh();
  const reading = app.service.refresh();
  await until(() => app.runs.length === 2);
  const cancelling = app.service.cancel(id);
  generation++;
  lost.reject(Object.assign(new Error("disconnected"), { code: "OPERATION_FAILED" }));
  await assert.rejects(reading, /disconnected/);
  await assert.rejects(cancelling, { code: "SERVICE_STALE" });
  assert.equal(app.service.records[0].attempt, 1);
  await app.service.refresh();
  assert.equal(app.service.records[0].attempt, 2);
  assert.deepEqual(app.runs.map(({ input }) => input.action), ["list", "list", "list"]);
  assert.equal(app.calls.filter(({ method }) => method === "process.resolveEntry").length, 2);
});

test("a missed queue update blocks actions until the full list and queue are fresh together", async (t) => {
  const app = fixture({
    run({ input }, count) {
      if (count === 2) throw new Error("lost the queue read");
      return response(input.action === "list" ? { jobs: [job()], queue: queue() } : queue());
    },
  });
  t.after(() => app.service.destroy());
  await app.service.refresh();
  await assert.rejects(app.service.getQueue(), /lost the queue read/);
  await app.service.getQueue();
  await assert.rejects(app.service.pump(), { code: "SERVICE_STALE" });
  await app.service.refresh();
  assert.equal(app.service.stale, false);
  assert.deepEqual(app.runs.map(({ input }) => input.action), ["list", "queue", "queue", "list"]);
});

test("concurrent refresh requests coalesce and never overlap service calls", async (t) => {
  const read = deferred();
  const app = fixture({ run: () => read.promise });
  t.after(() => app.service.destroy());
  const first = app.service.refresh(),
    second = app.service.refresh();
  assert.equal(first, second);
  await until(() => app.runs.length === 1);
  read.resolve(response({ jobs: [job()], queue: queue() }));
  await Promise.all([first, second]);
  assert.equal(app.runs.length, 1);
  assert.equal(app.changes.length, 1);
});

test("queue state falls back to one serialized read and configure sends the expected revision", async (t) => {
  const app = fixture({
    run: ({ input }) =>
      response(
        input.action === "list"
          ? { jobs: [] }
          : queue(
              input.action === "configure" ? { revision: 2, paused: true, maxConcurrent: 3 } : {},
            ),
      ),
  });
  t.after(() => app.service.destroy());
  await app.service.refresh();
  assert.deepEqual(
    app.runs.map(({ input }) => input.action),
    ["list", "queue"],
  );
  await app.service.configure({ expectedRevision: 1, paused: true, maxConcurrent: 3 });
  assert.deepEqual(app.runs.at(-1).input, {
    action: "configure",
    expectedRevision: 1,
    paused: true,
    maxConcurrent: 3,
  });
  assert.deepEqual(app.service.queue, queue({ revision: 2, paused: true, maxConcurrent: 3 }));
  await app.service.getQueue();
  assert.equal(app.runs.at(-1).input.action, "queue");
});

test("task mutations route IDs and attempts without inferring worker completion", async (t) => {
  const app = fixture({
    run: ({ input }) =>
      response(
        job({
          status: input.action === "archive" ? "completed" : "running",
          ...(input.action === "cancel" ? { cancelRequestedAt: 10 } : {}),
          ...(input.action === "archive" ? { archivedAt: 20 } : {}),
        }),
      ),
  });
  t.after(() => app.service.destroy());
  const cancelled = await app.service.cancel(id);
  assert.equal(cancelled.status, "running", "a cancellation request is not a worker exit receipt");
  assert.equal(app.service.records[0].status, "running");
  await app.service.retry(id, 2);
  await app.service.start(id, 3);
  await app.service.check(id);
  await app.service.archive(id);
  assert.deepEqual(
    app.runs.map(({ input }) => input),
    [
      { action: "cancel", id },
      { action: "retry", id, expectedAttempt: 2 },
      { action: "start", id, expectedAttempt: 3 },
      { action: "check", id },
      { action: "archive", id },
    ],
  );
  assert.deepEqual(app.service.records, []);
  assert.equal(app.calls.filter(({ method }) => method === "process.find").length, 1);
});

test("an attempt conflict refreshes once without applying the stale command to the new attempt", async (t) => {
  const app = fixture({
    run: ({ input }) => input.action === "list"
      ? response({ jobs: [job({ attempt: 2 })], queue: queue({ active: 1 }) })
      : { ...failure("ATTEMPT_CONFLICT"), code: 1 },
  });
  t.after(() => app.service.destroy());
  for (const action of ["cancel", "archive", "check"]) {
    const before = app.runs.length;
    await assert.rejects(app.service[action](id, 0), { code: "INVALID_ARGUMENT" });
    await assert.rejects(app.service[action](id, 1), { code: "ATTEMPT_CONFLICT" });
    assert.deepEqual(app.runs.slice(before).map(({ input }) => input), [
      { action, id, expectedAttempt: 1 },
      { action: "list" },
    ]);
    assert.equal(app.service.records[0].attempt, 2);
  }
});

test("panel submission snapshots media fields and retains save-only and copy settings", async (t) => {
  const gate = deferred();
  const app = fixture({
    run: ({ input }) =>
      input.action === "list" ? gate.promise : response(job({ status: "pending" })),
  });
  t.after(() => app.service.destroy());
  const refresh = app.service.refresh();
  await until(() => app.runs.length === 1);
  const configuration = {
    format: "720",
    subtitles: true,
    cookieAccount: "must-not-cross",
    handle: "grant",
  };
  const submitted = app.service.submit({
    requestKey: "panel:request",
    source: "panel",
    start: false,
    title: "Saved title",
    request: {
      url: "https://example.com/video",
      configuration,
      outputDirectory: "/project/downloads",
      copySuffix: "1234abcd",
      nativeTaskId: "must-not-cross",
      fileArgumentHandles: ["secret"],
    },
  });
  configuration.format = "audio";
  gate.resolve(response({ jobs: [], queue: queue() }));
  await Promise.all([refresh, submitted]);
  assert.deepEqual(app.runs[1].input, {
    action: "submit",
    requestKey: "panel:request",
    source: "panel",
    start: false,
    title: "Saved title",
    request: {
      url: "https://example.com/video",
      configuration: { format: "720", subtitles: true },
      outputDirectory: "/project/downloads",
      copySuffix: "1234abcd",
    },
  });
});

test("a lost mutation receipt reads once and never replays the mutation", async (t) => {
  const app = fixture({
    run: ({ input }) => {
      if (input.action === "cancel") throw new Error("receipt lost");
      return response({ jobs: [job({ cancelRequestedAt: 10 })], queue: queue() });
    },
  });
  t.after(() => app.service.destroy());
  await assert.rejects(app.service.cancel(id), { code: "SERVICE_UNCERTAIN" });
  assert.deepEqual(
    app.runs.map(({ input }) => input.action),
    ["cancel", "list"],
  );
  assert.equal(app.service.records[0].cancelRequestedAt, 10);
  assert.equal(app.errors.length, 1);
});

test("an explicitly uncertain backend receipt is read back without being treated as rejected", async (t) => {
  const app = fixture({
    run: ({ input }) =>
      input.action === "cancel"
        ? { ...failure("SUBMISSION_UNCERTAIN"), code: 1 }
        : response({ jobs: [job({ cancelRequestedAt: 10 })], queue: queue() }),
  });
  t.after(() => app.service.destroy());
  await assert.rejects(app.service.cancel(id), { code: "SERVICE_UNCERTAIN" });
  assert.deepEqual(
    app.runs.map(({ input }) => input.action),
    ["cancel", "list"],
  );
  assert.equal(app.service.records[0].cancelRequestedAt, 10);
});

test("an explicit backend rejection is surfaced without resubmission or an unrelated recovery read", async (t) => {
  for (const code of ["QUEUE_CONFLICT", "INPUT_TIMEOUT"]) {
    const app = fixture({ run: () => ({ ...failure(code), code: 1 }) });
    t.after(() => app.service.destroy());
    await assert.rejects(
      app.service.configure({ expectedRevision: 0, paused: false, maxConcurrent: 2 }),
      { code },
    );
    assert.equal(app.runs.length, 1);
    assert.equal(app.service.queue, null);
  }
});

test("mismatched mutation results are uncertain and a recovery list owns the visible truth", async (t) => {
  const app = fixture({
    run: ({ input }) =>
      response(
        input.action === "retry"
          ? job({ id: otherId })
          : { jobs: [job({ status: "queued", attempt: 2 })], queue: queue() },
      ),
  });
  t.after(() => app.service.destroy());
  await assert.rejects(app.service.retry(id, 1), { code: "SERVICE_UNCERTAIN" });
  assert.deepEqual(
    app.service.records.map((record) => [record.id, record.attempt]),
    [[id, 2]],
  );
});

test("a context change after a read blocks late records and every later mutation", async (t) => {
  const read = deferred();
  const app = fixture({ run: () => read.promise });
  t.after(() => app.service.destroy());
  const refreshing = app.service.refresh();
  await until(() => app.runs.length === 1);
  app.setContext({ cwd: "/other-project", host: "fixture", appId: "video-download" });
  read.resolve(response({ jobs: [job()], queue: queue() }));
  await assert.rejects(refreshing, { code: "PROJECT_CHANGED" });
  app.setContext({ cwd: "/project", host: "fixture", appId: "video-download" });
  await assert.rejects(app.service.cancel(id), { code: "PROJECT_CHANGED" });
  assert.deepEqual(app.service.records, []);
  assert.equal(app.changes.length, 0);
  assert.equal(app.runs.length, 1);
});

test("project invalidation during entry discovery prevents a native request", async (t) => {
  const resolveEntry = deferred();
  const app = fixture({
    call: (method) => (method === "process.resolveEntry" ? resolveEntry.promise : undefined),
  });
  t.after(() => app.service.destroy());
  const submitting = app.service.cancel(id);
  await until(() => app.calls.some(({ method }) => method === "process.resolveEntry"));
  app.invalidate();
  resolveEntry.resolve({ handle: "late-entry" });
  await assert.rejects(submitting, { code: "PROJECT_CHANGED" });
  assert.equal(app.runs.length, 0);
  assert.equal(
    app.calls.some(({ method }) => method === "filesystem.getKnownDirectory"),
    false,
  );
});

test("destroy discards late results and never calls process or task cancellation", async () => {
  const read = deferred();
  const app = fixture({ run: () => read.promise });
  const refreshing = app.service.refresh();
  await until(() => app.runs.length === 1);
  app.service.destroy();
  read.resolve(response({ jobs: [job()], queue: queue() }));
  await assert.rejects(refreshing, { code: "SERVICE_CLOSED" });
  assert.deepEqual(app.service.records, []);
  assert.deepEqual(app.changes, []);
  assert.deepEqual(app.errors, []);
  assert.equal(
    app.calls.some(({ method }) => /cancel/.test(method)),
    false,
  );
  await assert.rejects(app.service.startObserving(), { code: "SERVICE_CLOSED" });
});

test("queued mutations stay serialized and a destroyed client does not dispatch the next one", async () => {
  const first = deferred();
  const app = fixture({ run: () => first.promise });
  const cancelling = app.service.cancel(id),
    retrying = app.service.retry(id, 1);
  await until(() => app.runs.length === 1);
  app.service.destroy();
  first.resolve(response(job()));
  await assert.rejects(cancelling, { code: "SERVICE_CLOSED" });
  await assert.rejects(retrying, { code: "SERVICE_CLOSED" });
  assert.equal(app.runs.length, 1);
});

test("malformed service protocols and queue snapshots never replace cached records", async (t) => {
  const app = fixture({
    run: (_input, count) =>
      count === 1
        ? response({ jobs: [job()], queue: queue() })
        : response({ jobs: [], queue: queue({ maxConcurrent: 99 }) }),
  });
  t.after(() => app.service.destroy());
  await app.service.refresh();
  await assert.rejects(app.service.refresh(), { code: "SERVICE_INVALID_RECEIPT" });
  assert.equal(app.service.records.length, 1);
  assert.equal(app.service.queue.maxConcurrent, 2);
  for (const result of [
    { code: 0, stdout: "invalid-json" },
    response({ jobs: [{ id, status: "invented" }], queue: queue() }),
    { code: 1, stdout: response({ jobs: [], queue: queue() }).stdout },
    response({ jobs: [], queue: queue() }, { schemaVersion: 2 }),
  ]) {
    const invalid = fixture({ run: () => result });
    await assert.rejects(invalid.service.refresh(), { code: "SERVICE_INVALID_RECEIPT" });
    assert.deepEqual(invalid.service.records, []);
    invalid.service.destroy();
  }
});

test("missing Node can be repaired and invalid actions never reach a native process", async (t) => {
  let finds = 0;
  const app = fixture({
    call: (method) =>
      method === "process.find" && ++finds === 1 ? { available: false } : undefined,
  });
  t.after(() => app.service.destroy());
  await assert.rejects(app.service.refresh(), { code: "NODE_MISSING" });
  await app.service.refresh();
  assert.equal(app.runs.length, 1);
  for (const action of [
    () => app.service.cancel("../escape"),
    () => app.service.retry(id, 0),
    () => app.service.start(id),
    () => app.service.configure({ expectedRevision: 0, paused: true, maxConcurrent: 5 }),
    () => app.service.submit({ requestKey: "", request: {} }),
    () => app.service.startObserving({ intervalMs: 0 }),
  ])
    await assert.rejects(action(), { code: "INVALID_ARGUMENT" });
  assert.equal(app.runs.length, 1);
});


test("only an explicit pump mutation continues the queue and keeps the stalled count", async (t) => {
  const app = fixture({ run: ({ input }) => response(input.action === "list"
    ? { jobs: [job()], queue: queue({ stalled: 1 }) } : queue({ stalled: 1 })) });
  t.after(() => app.service.destroy());
  await app.service.refresh();
  await app.service.getQueue();
  assert.equal(app.runs.some(({ input }) => input.action === "pump"), false);
  const result = await app.service.pump();
  assert.equal(result.stalled, 1);
  assert.equal(app.runs.filter(({ input }) => input.action === "pump").length, 1);
});

test("unconfirmed execution pauses polling, preserves known records and resumes only explicitly", async (t) => {
  let denied = false;
  const app = fixture({
    run: () => {
      if (denied)
        throw Object.assign(new Error("not confirmed"), {
          code: "EXECUTION_NOT_CONFIRMED",
          confirmed: true,
        });
      return response({ jobs: [job()], queue: queue({ paused: true }) });
    },
  });
  t.after(() => app.service.destroy());
  await app.service.startObserving({ intervalMs: 5 });
  denied = true;
  await until(() => app.errors.length === 1);
  const count = app.runs.length;
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(app.runs.length, count, "multiple polling intervals must not spawn again");
  assert.deepEqual(app.service.records, [job()]);
  assert.deepEqual(app.service.queue, queue({ paused: true }));
  denied = false;
  await app.service.startObserving({ intervalMs: 5 });
  await until(() => app.runs.length > count + 1);
  assert(app.runs.every(({ input }) => input.action === "list"));
});

test("network failures remain retryable and unconfirmed mutations never trigger a second helper", async (t) => {
  let unavailable = true;
  const app = fixture({
    run: () => {
      if (unavailable)
        throw Object.assign(new Error("network unavailable"), { code: "OPERATION_FAILED" });
      return response({ jobs: [], queue: queue() });
    },
  });
  t.after(() => app.service.destroy());
  await assert.rejects(app.service.startObserving({ intervalMs: 5 }), /network/);
  unavailable = false;
  await until(() => app.changes.length === 1);
  const denied = fixture({
    run: () => {
      throw Object.assign(new Error("not confirmed"), {
        code: "EXECUTION_NOT_CONFIRMED",
        confirmed: true,
      });
    },
  });
  t.after(() => denied.service.destroy());
  await assert.rejects(denied.service.start(id, 1), { code: "EXECUTION_NOT_CONFIRMED" });
  assert.deepEqual(
    denied.runs.map(({ input }) => input.action),
    ["start"],
  );
});

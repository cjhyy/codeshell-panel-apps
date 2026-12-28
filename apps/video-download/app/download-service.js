import { FINISHED_DOWNLOAD_STATUSES } from "./download-records.js";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const statuses = new Set([
  "pending",
  "queued",
  "running",
  "cancelling",
  "paused",
  "restored",
  "interrupted",
  "completed",
  "failed",
  "cancelled",
]);
const error = (code, message) => Object.assign(new Error(message), { code });
const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);
const validJob = (job) => isObject(job) && UUID.test(job.id) && statuses.has(job.status);
const validQueue = (queue) =>
  isObject(queue) &&
  Number.isSafeInteger(queue.revision) &&
  queue.revision >= 0 &&
  typeof queue.paused === "boolean" &&
  Number.isInteger(queue.maxConcurrent) &&
  queue.maxConcurrent >= 1 &&
  queue.maxConcurrent <= 4 &&
  Number.isSafeInteger(queue.active) &&
  queue.active >= 0;

function projectIdentity(context) {
  const scope = context?.projectScope;
  return JSON.stringify([
    context?.cwd || context?.projectPath || context?.workspace?.root || "",
    context?.host || "",
    context?.appId || "",
    scope?.version,
    scope?.environmentId,
    scope?.projectId,
    scope?.rootId,
  ]);
}

// The service helper owns only a short request. Detached download workers belong
// to the project, so destroying this client never aborts or cancels them.
export function createDownloadService({
  panel,
  processes,
  getContext = () => ({}),
  assertCurrent = () => {},
  captureMutationGuard,
  onChanged = () => {},
  onError = () => {},
}) {
  let closed = false,
    invalidated = false,
    stale = false,
    boundIdentity,
    entryPromise,
    records = [],
    queue = null;
  let tail = Promise.resolve(),
    refreshPromise = null,
    observingInterval = null,
    visible = true,
    observingTimer;
  let idleSnapshot = null,
    idleReads = 0,
    skipTicks = 0;

  function resetIdle() {
    idleSnapshot = null;
    idleReads = 0;
    skipTicks = 0;
  }

  function observeIdle(result) {
    if (
      queue.active ||
      queue.stalled ||
      queue.warnings?.length ||
      result.truncated ||
      result.warnings?.length ||
      records.some((job) => !FINISHED_DOWNLOAD_STATUSES.has(job.status))
    )
      return resetIdle();
    const snapshot = JSON.stringify([
      queue.revision,
      queue.paused,
      queue.maxConcurrent,
      records.map(({ id, status, attempt, updatedAt }) => [id, status, attempt, updatedAt]),
    ]);
    idleReads = idleSnapshot === snapshot ? Math.min(idleReads + 1, 4) : 1;
    idleSnapshot = snapshot;
    // Keep the regular clock. Three matching reads allow one skipped tick,
    // then at most three (20 seconds between automatic discoveries).
    skipTicks = idleReads < 3 ? 0 : idleReads === 3 ? 1 : 3;
  }

  async function current() {
    if (closed) throw error("SERVICE_CLOSED", "下载面板已关闭。");
    if (invalidated)
      throw error("PROJECT_CHANGED", "项目或执行位置已变化，请重新打开面板查看下载任务。");
    assertCurrent();
    const context = await getContext();
    if (closed) throw error("SERVICE_CLOSED", "下载面板已关闭。");
    assertCurrent();
    const identity = projectIdentity(context);
    if (boundIdentity === undefined) boundIdentity = identity;
    if (boundIdentity !== identity) {
      invalidated = true;
      throw error("PROJECT_CHANGED", "项目或执行位置已变化，请重新打开面板查看下载任务。");
    }
  }

  function serialize(operation) {
    const pending = tail.then(operation);
    tail = pending.catch(() => {});
    return pending;
  }

  async function handles() {
    if (!entryPromise)
      entryPromise = (async () => {
        await current();
        if (!panel) throw error("SERVICE_UNAVAILABLE", "下载任务需要在 CodeShell 中管理。");
        const executable = await panel.call("process.find", { name: "node" });
        await current();
        if (!executable?.available || !executable.handle)
          throw error("NODE_MISSING", "未找到 Node，请准备运行环境后重试。");
        const entry = await panel.call("process.resolveEntry", {
          name: "download-service",
          executableHandle: executable.handle,
        });
        await current();
        if (!entry?.handle) throw error("SERVICE_UNAVAILABLE", "无法校验下载服务，请更新面板。");
        return { executableHandle: executable.handle, entryHandle: entry.handle };
      })().catch((failure) => {
        entryPromise = undefined;
        throw failure;
      });
    return entryPromise;
  }

  async function request(input, { beforeDispatch, onDispatch } = {}) {
    beforeDispatch?.();
    await current();
    const entry = await handles();
    await current();
    const directory = await panel.call("filesystem.getKnownDirectory", { name: "project" });
    await current();
    if (!directory?.handle) throw error("PROJECT_UNAVAILABLE", "当前项目目录尚未授权。");
    beforeDispatch?.();
    onDispatch?.();
    const receipt = await processes.run({
      ...entry,
      directoryHandle: directory.handle,
      input,
      ...(beforeDispatch ? { beforeDispatch } : {}),
      timeout: 30_000,
    }).catch((failure) => {
      // A restarted Host may no longer own these handles. Re-resolve on the
      // next request, without repeating a possibly accepted command.
      entryPromise = undefined;
      throw failure;
    });
    await current();
    let response;
    try {
      response = JSON.parse(receipt.stdout);
    } catch {
      throw error("SERVICE_INVALID_RECEIPT", "下载服务未返回有效结果。");
    }
    if (
      !isObject(response) ||
      response.format !== "mimi-download.service" ||
      response.schemaVersion !== 1 ||
      typeof response.ok !== "boolean"
    )
      throw error("SERVICE_INVALID_RECEIPT", "下载服务结果不完整。");
    if (!response.ok) {
      const failure = error(
        response.error?.code || "SERVICE_FAILED",
        response.error?.message || "下载服务操作失败。",
      );
      // Only explicit pre-admission rejections prove no new mutation occurred.
      // SUBMISSION_UNCERTAIN and I/O failures can follow an accepted launch.
      failure.confirmed = new Set([
        "INVALID_ARGUMENT",
        "INVALID_REQUEST",
        "INVALID_INPUT",
        "INPUT_TIMEOUT",
        "OUTSIDE_PROJECT",
        "QUEUE_CONFLICT",
        "ATTEMPT_CONFLICT",
        "REQUEST_CONFLICT",
        "JOB_BUSY",
        "JOB_ARCHIVED",
      ]).has(failure.code);
      if (UUID.test(response.error?.jobId || "")) failure.jobId = response.error.jobId;
      throw failure;
    }
    if (receipt.code !== 0)
      throw error("SERVICE_INVALID_RECEIPT", "下载服务退出状态与结果不一致。");
    return response.result;
  }

  function publish(result, sameIdleList = false) {
    if (closed) return;
    onChanged(records.slice(), result, { sameIdleList });
  }

  async function readQueue() {
    const result = await request({ action: "queue" });
    if (!validQueue(result)) throw error("SERVICE_INVALID_RECEIPT", "下载队列结果不完整。");
    queue = result;
    return result;
  }

  async function readSnapshot() {
    const result = await request({ action: "list" });
    if (
      !isObject(result) ||
      !Array.isArray(result.jobs) ||
      result.jobs.length > 1000 ||
      result.jobs.some((job) => !validJob(job))
    )
      throw error("SERVICE_INVALID_RECEIPT", "下载任务列表不完整。");
    let nextQueue = result.queue;
    if (nextQueue === undefined) nextQueue = await readQueue();
    else if (!validQueue(nextQueue)) throw error("SERVICE_INVALID_RECEIPT", "下载队列结果不完整。");
    await current();
    return { ...result, queue: nextQueue };
  }

  function failedRead(failure) {
    // Invalidate before the serialized command behind this read can start.
    stale = true;
    resetIdle();
    throw failure;
  }

  async function readList() {
    const previousRecords = records;
    const previousQueue = queue;
    const result = await readSnapshot().catch(failedRead);
    const recovering = stale;
    stale = false;
    records = result.jobs.slice();
    queue = result.queue;
    observeIdle(result);
    // A matching polling signature alone cannot rule out edits to titles or file metadata.
    // Compare one record at a time without retaining a second serialized history.
    const sameIdleList =
      !recovering &&
      idleReads > 0 &&
      previousRecords.length === records.length &&
      JSON.stringify(previousQueue) === JSON.stringify(queue) &&
      records.every((job, i) => JSON.stringify(job) === JSON.stringify(previousRecords[i]));
    publish(result, sameIdleList);
    return result;
  }

  function report(failure) {
    if (failure.code === "EXECUTION_NOT_CONFIRMED") pauseObserving();
    if (failure.code === "PROJECT_CHANGED") {
      invalidated = true;
      pauseObserving();
    }
    if (!closed && failure.code !== "SERVICE_STALE") onError(failure);
    return failure;
  }

  function updateTimer() {
    clearInterval(observingTimer);
    observingTimer = undefined;
    if (!observingInterval || !visible || closed || invalidated) return;
    observingTimer = setInterval(() => {
      if (skipTicks > 0) {
        skipTicks--;
        return;
      }
      // Yield idle checks to the environment probe on this runner. Known
      // work and incomplete snapshots must still be checked every tick.
      if (processes.busy && (!queue || idleReads)) return;
      void refresh({ automatic: true }).catch(() => {});
    }, observingInterval);
    observingTimer.unref?.();
  }

  function pauseObserving() {
    observingInterval = null;
    updateTimer();
  }

  function refresh({ automatic = false } = {}) {
    if (!automatic) resetIdle();
    if (refreshPromise) return refreshPromise;
    const pending = serialize(readList).catch((failure) => {
      throw report(failure);
    });
    refreshPromise = pending;
    pending.then(
      () => {
        if (refreshPromise === pending) refreshPromise = null;
      },
      () => {
        if (refreshPromise === pending) refreshPromise = null;
      },
    );
    return pending;
  }

  function validId(id) {
    if (typeof id !== "string" || !UUID.test(id)) throw error("INVALID_ARGUMENT", "任务 ID 无效。");
    return id;
  }

  function mutate(input, { queueResult = false } = {}) {
    resetIdle();
    // A click made against stale data must not wait for a refresh and then
    // mutate the newer attempt. Also check after earlier reads have settled.
    const staleError = () => error("SERVICE_STALE", "任务同步已中断，请先刷新核对最新状态。");
    if (stale && !closed && !invalidated) return Promise.reject(staleError());
    // Capture at the gesture, before this command waits behind any slow read.
    const beforeDispatch = captureMutationGuard?.();
    return serialize(async () => {
      if (stale && !closed && !invalidated) throw staleError();
      let dispatched = false,
        validated = false;
      try {
        const result = await request(input, {
          beforeDispatch,
          onDispatch() { dispatched = true; },
        });
        if (queueResult) {
          if (!validQueue(result)) throw error("SERVICE_INVALID_RECEIPT", "下载队列结果不完整。");
          queue = result;
        } else {
          if (!validJob(result) || (input.id && result.id !== input.id))
            throw error("SERVICE_INVALID_RECEIPT", "下载任务结果与请求不匹配。");
          records = records.filter((job) => job.id !== result.id);
          if (result.archived !== true && !(result.archivedAt > 0)) records.push(result);
        }
        validated = true;
        publish(result);
        return result;
      } catch (failure) {
        if (failure.code === "ATTEMPT_CONFLICT" && !closed && !invalidated) {
          // A different client retried this ID. Show the new attempt without
          // ever replaying the old action against it.
          await readList();
          throw failure;
        }
        if (
          dispatched &&
          !validated &&
          !failure.confirmed &&
          !closed &&
          failure.code !== "PROJECT_CHANGED"
        ) {
          // A request can be accepted before its reply is lost. Only read back;
          // never resubmit a potentially accepted mutation automatically.
          let recoveryError;
          try {
            await readList();
          } catch (readFailure) {
            recoveryError = readFailure;
          }
          if (closed || recoveryError?.code === "PROJECT_CHANGED") throw recoveryError || failure;
          const uncertain = error(
            "SERVICE_UNCERTAIN",
            "操作可能已被后台接收，请核对任务状态后再操作。",
          );
          uncertain.cause = failure;
          if (recoveryError) uncertain.recoveryError = recoveryError;
          throw uncertain;
        }
        throw failure;
      }
    }).catch((failure) => {
      throw report(failure);
    });
  }

  function mutateTask(action, id, expectedAttempt) {
    try {
      validId(id);
      if (expectedAttempt === undefined && !["retry", "start"].includes(action))
        return mutate({ action, id });
      if (!Number.isSafeInteger(expectedAttempt) || expectedAttempt < 1)
        throw error("INVALID_ARGUMENT", "请先刷新并核对任务轮次。");
      return mutate({ action, id, expectedAttempt });
    } catch (failure) {
      return Promise.reject(failure);
    }
  }

  return {
    get stale() {
      return stale;
    },
    get records() {
      return records.slice();
    },
    get queue() {
      return queue ? { ...queue } : null;
    },
    refresh,
    pauseObserving,
    wake() {
      if (closed || invalidated || !observingInterval || !visible) return;
      const sleeping = idleReads >= 3;
      resetIdle();
      if (sleeping && (!processes.busy || refreshPromise)) return refresh().catch(() => {});
    },
    setVisible(next) {
      if (closed || invalidated || visible === next) return;
      visible = next;
      updateTimer();
      // A hidden view owns no recurring helper. Reopening only reads the
      // project, and must not undo an explicit execution refusal.
      if (visible && observingInterval) void refresh().catch(() => {});
    },
    startObserving({ intervalMs = 5000 } = {}) {
      if (!Number.isFinite(intervalMs) || intervalMs < 1)
        return Promise.reject(error("INVALID_ARGUMENT", "刷新间隔无效。"));
      if (closed) return Promise.reject(error("SERVICE_CLOSED", "下载面板已关闭。"));
      observingInterval = intervalMs;
      updateTimer();
      return refresh();
    },
    pump() {
      return mutate({ action: "pump" }, { queueResult: true });
    },
    getQueue() {
      resetIdle();
      return serialize(async () => {
        const result = await readQueue().catch(failedRead);
        publish(result);
        return result;
      }).catch((failure) => {
        throw report(failure);
      });
    },
    configure({ expectedRevision, paused, maxConcurrent } = {}) {
      if (
        !Number.isSafeInteger(expectedRevision) ||
        expectedRevision < 0 ||
        typeof paused !== "boolean" ||
        !Number.isInteger(maxConcurrent) ||
        maxConcurrent < 1 ||
        maxConcurrent > 4
      )
        return Promise.reject(error("INVALID_ARGUMENT", "下载队列设置无效。"));
      return mutate(
        { action: "configure", expectedRevision, paused, maxConcurrent },
        { queueResult: true },
      );
    },
    submit({ requestKey, request: download, source = "panel", start = true, title } = {}) {
      if (
        typeof requestKey !== "string" ||
        !requestKey ||
        requestKey.length > 160 ||
        /[\u0000-\u001f\u007f]/.test(requestKey) ||
        !isObject(download) ||
        source !== "panel" ||
        typeof start !== "boolean" ||
        (title !== undefined && (typeof title !== "string" || title.length > 500))
      )
        return Promise.reject(error("INVALID_ARGUMENT", "下载请求无效。"));
      // Only media fields cross the boundary; Host grants and Cookie material do
      // not become CLI input through a view model or a copied form object.
      const { url, configuration, outputDirectory, copySuffix } = download;
      const mediaConfiguration = {};
      if (isObject(configuration))
        for (const key of [
          "format",
          "playlist",
          "playlistItems",
          "playlistEnd",
          "subtitles",
          "subtitleMode",
          "subtitleLanguagePreset",
          "subtitleLanguages",
          "embedSubtitles",
        ])
          if (Object.hasOwn(configuration, key)) mediaConfiguration[key] = configuration[key];
      return mutate({
        action: "submit",
        requestKey,
        source,
        start,
        ...(title === undefined ? {} : { title }),
        request: {
          url,
          configuration: mediaConfiguration,
          ...(outputDirectory === undefined ? {} : { outputDirectory }),
          ...(copySuffix === undefined ? {} : { copySuffix }),
        },
      });
    },
    cancel(id, expectedAttempt) {
      return mutateTask("cancel", id, expectedAttempt);
    },
    retry(id, expectedAttempt) {
      return mutateTask("retry", id, expectedAttempt);
    },
    start(id, expectedAttempt) {
      return mutateTask("start", id, expectedAttempt);
    },
    check(id, expectedAttempt) {
      return mutateTask("check", id, expectedAttempt);
    },
    archive(id, expectedAttempt) {
      return mutateTask("archive", id, expectedAttempt);
    },
    destroy() {
      closed = true;
      pauseObserving();
    },
  };
}

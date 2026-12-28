// Shown wherever a refused or expired Host consent stops a node helper. The
// helper tools may be installed; only permission to run them is missing.
export const EXECUTION_NOT_CONFIRMED_MESSAGE =
  "需要先允许 Mimi Download 在电脑上运行 node。请重试，并在 CodeShell 弹出的确认框中点击「确认执行」。";
// The download tools are verified by a node helper. Without consent they are
// unverified, not missing.
export const ENVIRONMENT_NOT_CONFIRMED_MESSAGE =
  "需要先允许 Mimi Download 在电脑上运行 node 来检测下载工具（yt-dlp、ffmpeg）。请在下载页点击「允许并重新检测」，并在确认框中点击「确认执行」。";

// Auxiliary read-only processes use retained receipts so output emitted before
// spawn resolves can never be mistaken for a download's progress.
export function createLibraryProcess(
  panel,
  {
    onBusy = () => {},
    beforeStart = () => {},
    onExecutionNotConfirmed = () => {},
    onPhase = () => {},
  } = {},
) {
  const ids = new Set();
  let active = 0,
    pendingStarts = 0;
  const entryPromises = new Map();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const rateRetryBudgetMs = 12_000;
  async function rateWait(ms, signal) {
    if (signal?.aborted) throw new Error("已取消");
    await new Promise((resolve, reject) => {
      const finish = () => {
        signal?.removeEventListener("abort", aborted);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      const aborted = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", aborted);
        reject(new Error("已取消"));
      };
      signal?.addEventListener("abort", aborted, { once: true });
      if (signal?.aborted) aborted();
    });
  }
  function changed(delta) {
    active += delta;
    onBusy(active > 0);
  }
  async function run({
    executableHandle,
    entryHandle,
    directoryHandle,
    fileArgumentHandles,
    args = [],
    input,
    signal,
    beforeDispatch,
    timeout = 90_000,
    onPhase: reportPhase = onPhase,
  }) {
    beforeStart();
    changed(1);
    let id,
      done = false,
      cursor = 0,
      stdout = "",
      stderr = "",
      failure,
      cancellation;
    // Only a structured Host rate rejection proves that a lifecycle call was
    // not dispatched. Never replay an unknown receipt or another error. Reserve
    // cleanup its own budget even after an abort; total retry waiting per run is
    // bounded to 24s and each operation can retry at most three times.
    const rateBudgets = { execution: {}, cleanup: {} };
    async function lifecycle(method, params, cleanup = false) {
      const budget = rateBudgets[cleanup ? "cleanup" : "execution"];
      for (let attempt = 0; ; attempt++) {
        if (!cleanup && signal?.aborted) throw new Error("已取消");
        try {
          // A concurrent helper may have been refused while this spawn waited
          // for rate capacity. Recheck the panel's local pause before retrying.
          if (method === "process.spawn") beforeStart();
          // Recheck before each send, including a rate retry. After EOF the
          // command is owned by the service. Keep reading its receipt normally.
          if (!cleanup) beforeDispatch?.();
          return await panel.call(method, params);
        } catch (error) {
          const retryAfter = error?.retryAfterMs;
          if (
            error?.code !== "RATE_LIMITED" ||
            !Number.isFinite(retryAfter) ||
            retryAfter < 0 ||
            retryAfter > 10_000 ||
            attempt >= 3
          )
            throw error;
          budget.deadline ??= Date.now() + rateRetryBudgetMs;
          const wait = Math.max(25, Math.ceil(retryAfter) + 25);
          if (Date.now() + wait > budget.deadline) throw error;
          await rateWait(wait, cleanup ? undefined : signal);
        }
      }
    }
    const cancel = () => {
      if (!id) return Promise.resolve();
      cancellation ??= lifecycle("process.cancel", { processId: id }, true);
      return cancellation;
    };
    const aborted = () => {
      void cancel().catch(() => {});
    };
    signal?.addEventListener("abort", aborted, { once: true });
    try {
      if (signal?.aborted) throw new Error("已取消");
      pendingStarts++;
      let started;
      try {
        reportPhase("starting");
        started = await lifecycle("process.spawn", {
          executableHandle,
          directoryHandle,
          ...(entryHandle ? { entryHandle } : {}),
          ...(fileArgumentHandles === undefined ? {} : { fileArgumentHandles }),
          args,
          ...(input === undefined ? {} : { stdin: "pipe" }),
        });
        if (!started?.processId) throw new Error("无法启动本地检查");
        id = started.processId;
        ids.add(id);
        if (ids.size > 500) ids.delete(ids.values().next().value);
        reportPhase("running");
      } catch (cause) {
        // A failed spawn can be the first sign that the Host replaced its
        // grants. Only the next explicit operation may resolve a new entry.
        if (entryHandle) entryPromises.clear();
        // Current Hosts share this exact pre-spawn rejection for refusal and
        // confirmation expiry. Other operation/network errors are not consent.
        if (
          cause?.message === "User denied running node" &&
          (cause.code === "OPERATION_FAILED" || cause.code === undefined)
        ) {
          const error = Object.assign(new Error(EXECUTION_NOT_CONFIRMED_MESSAGE, { cause }), {
            code: "EXECUTION_NOT_CONFIRMED",
            confirmed: true,
          });
          onExecutionNotConfirmed(error);
          throw error;
        }
        throw cause;
      } finally {
        pendingStarts--;
      }
      if (signal?.aborted) throw new Error("已取消");
      if (input !== undefined) {
        const json = JSON.stringify(input);
        for (let offset = 0; offset < json.length; ) {
          let end = Math.min(json.length, offset + 4096);
          if (end < json.length && /[\uD800-\uDBFF]/.test(json[end - 1])) end--;
          if (signal?.aborted) throw new Error("已取消");
          // Only an explicit pre-dispatch rate rejection can retry this chunk.
          // For unknown write results, cancel without sending EOF.
          await lifecycle("process.write", { processId: id, text: json.slice(offset, end) });
          offset = end;
        }
        await lifecycle("process.end", { processId: id });
      }
      const deadline = Date.now() + timeout;
      for (;;) {
        if (signal?.aborted) throw new Error("已取消");
        if (Date.now() > deadline) throw new Error("本地检查超时，请稍后重试");
        const receipt = await panel.call("process.get", {
          processId: id,
          afterSequence: cursor,
          limit: 128,
        });
        if (
          !receipt?.found ||
          receipt.processId !== id ||
          receipt.truncated ||
          !Array.isArray(receipt.events)
        )
          throw new Error("检查结果不完整，请重试");
        for (const event of receipt.events) {
          if (event.sequence !== cursor + 1) throw new Error("检查结果顺序异常，请重试");
          cursor = event.sequence;
          if (event.event === "process.output") {
            if (event.payload?.stream === "stdout") stdout += String(event.payload.text || "");
            else stderr += String(event.payload?.text || "");
            if (stdout.length + stderr.length > 4_000_000)
              throw new Error("检索结果过大，请缩小范围");
          }
        }
        if (receipt.status === "exited" && !receipt.hasMore) {
          done = true;
          return { code: receipt.code, stdout, stderr };
        }
        if (!receipt.hasMore) await sleep(180);
      }
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        if (!done) await cancel();
      } catch (cleanupError) {
        throw Object.assign(
          new AggregateError(
            [failure, cleanupError].filter(Boolean),
            `${failure?.message || "本地检查失败"}；无法确认停止请求：${cleanupError?.message || "请关闭面板后核查任务"}`,
            { cause: failure || cleanupError },
          ),
          { code: "PROCESS_CLEANUP_UNCERTAIN" },
        );
      } finally {
        signal?.removeEventListener("abort", aborted);
        changed(-1);
      }
    }
  }
  async function entry(name) {
    if (!entryPromises.has(name))
      entryPromises.set(
        name,
        (async () => {
          const executable = await panel.call("process.find", { name: "node" });
          if (!executable?.available || !executable.handle)
            throw new Error("无法使用文件检查工具，请更新 CodeShell 后重试");
          const result = await panel.call("process.resolveEntry", {
            name,
            executableHandle: executable.handle,
          });
          if (!result?.handle) throw new Error("无法校验下载记录工具，请更新面板");
          return { executableHandle: executable.handle, entryHandle: result.handle };
        })().catch((error) => {
          entryPromises.delete(name);
          throw error;
        }),
      );
    return entryPromises.get(name);
  }
  return {
    run,
    assertAvailable: beforeStart,
    get busy() {
      return active > 0;
    },
    ignores(payload) {
      return pendingStarts > 0 || ids.has(payload?.processId);
    },
    async files(directory, action, files, signal) {
      const handles = await entry("download-library");
      const result = await run({
        ...handles,
        directoryHandle: directory.handle,
        input: {
          action,
          files: files.map(({ path, bytes, modifiedAt }) => ({
            path,
            ...(Number.isSafeInteger(bytes) ? { bytes } : {}),
            ...(Number.isSafeInteger(modifiedAt) ? { modifiedAt } : {}),
          })),
        },
        signal,
        timeout: 30_000,
      });
      let response;
      try {
        response = JSON.parse(result.stdout);
      } catch {
        throw new Error("文件检查未返回有效结果");
      }
      if (result.code !== 0 || response.error) throw new Error(response.error || "文件检查失败");
      if (!Array.isArray(response.files) || response.files.length !== files.length)
        throw new Error("文件检查结果不完整");
      for (const [index, file] of response.files.entries()) {
        if (
          file?.path !== files[index].path ||
          !["present", "missing", "empty", "changed", "unavailable"].includes(file.status) ||
          (file.status === "present" &&
            (!Number.isSafeInteger(file.bytes) ||
              file.bytes <= 0 ||
              !Number.isSafeInteger(file.modifiedAt)))
        ) {
          throw new Error("文件检查结果与请求不匹配");
        }
      }
      return response.files;
    },
    async cliJobs(directory, signal) {
      const handles = await entry("download-library");
      const result = await run({
        ...handles,
        directoryHandle: directory.handle,
        input: { action: "cli-list", files: [] },
        signal,
        timeout: 30_000,
      });
      let response;
      try {
        response = JSON.parse(result.stdout);
      } catch {
        throw new Error("CLI 任务未返回有效结果");
      }
      if (
        result.code !== 0 ||
        response?.error ||
        response?.format !== "mimi-download.cli.jobs" ||
        response.schemaVersion !== 1 ||
        !Array.isArray(response.jobs) ||
        response.jobs.length > 100 ||
        response.jobs.some((job) => typeof job?.id !== "string" || typeof job.status !== "string")
      )
        throw new Error(response?.error || "CLI 任务结果不完整");
      return response;
    },
    async prepareSearch() {
      return entry("video-search");
    },
    async search(directory, platform, query, limit, signal) {
      const handles = await entry("video-search");
      const result = await run({
        ...handles,
        directoryHandle: directory.handle,
        input: { platform, query, limit },
        signal,
        timeout: 38_000,
      });
      let response;
      try {
        response = JSON.parse(result.stdout);
      } catch {
        throw new Error("备用检索未返回有效结果");
      }
      if (result.code !== 0 || response?.error) throw new Error(response?.error || "备用检索失败");
      if (
        !Array.isArray(response?.candidates) ||
        !["platform-search", "search-index"].includes(response.source)
      )
        throw new Error("备用检索结果不完整");
      return response;
    },
  };
}

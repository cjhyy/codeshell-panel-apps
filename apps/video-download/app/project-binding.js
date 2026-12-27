import { projectStorageMode } from "./project-storage.js";

// A reviewed Host projectScope identifies project data independently of the
// selected chat. Older Hosts keep their conservative session binding.
const projectKeys = ["cwd", "host", "appId"];
const changedMessage =
  "项目或执行位置已变化，请先复制未保存内容，再重新打开面板。已接收的后台任务请回原项目核对。";
const sessionMessage = "当前会话已变化，请重新打开面板后再提交会话任务或修改自动化。";
// Host REVOKED means project trust, Panel binding or the reviewed package no
// longer authorizes this call. Keep the code; replace the Host's English text.
export const REVOKED_MESSAGE =
  "这个项目还没有在桌面端获得信任，或面板未绑定到该项目。请在电脑上信任该项目（若刚更新面板，请重新打开面板）后重试。";
const sessionMethod = (method) =>
  method === "agent.submitPrompt" || method.startsWith("automations.");

const processLifecycle = new Set(["process.spawn", "process.write", "process.end", "process.cancel"]);
async function callProcess(host, method, params) {
  // Error cloning across the preload boundary can drop code and retryAfterMs.
  // Preserve the structured refusal so the runner can retry an undispatched
  // EOF or cancellation. Never fall back to another call after dispatch.
  const result = await host.callResult(method, params);
  if (result?.ok === true) return result.value;
  const error = result?.error;
  if (result?.ok !== false || typeof error?.code !== "string" || typeof error.message !== "string")
    throw Object.assign(new Error("本地进程未返回有效回执，请刷新后核对。"), {
      code: "INVALID_PROCESS_RECEIPT",
    });
  throw Object.assign(new Error(error.message), {
    code: error.code,
    ...(Number.isFinite(error.retryAfterMs) ? { retryAfterMs: error.retryAfterMs } : {}),
  });
}

export function projectIdentity(scope) {
  if (!scope || typeof scope !== "object" || Array.isArray(scope) || scope.version !== 1)
    return undefined;
  const fields = [scope.environmentId, scope.projectId, scope.rootId];
  if (
    fields.some(
      (value) =>
        typeof value !== "string" ||
        !value.trim() ||
        value.length > 256 ||
        /[\u0000-\u001f\u007f]/u.test(value),
    )
  )
    return undefined;
  return JSON.stringify([1, ...fields]);
}

export function createProjectBinding(host, { onInvalidated = () => {} } = {}) {
  let context = {};
  let contextVersion = 0;
  const fieldVersions = new Map();
  let invalidated = false;
  let closed = false;
  let identityMode, identity, storageMode;
  let sessionInvalidated = false;

  function assertCurrent(method = "") {
    if (closed) throw Object.assign(new Error("项目页面已关闭，请重新打开。"), { code: "PROJECT_CLOSED" });
    if (invalidated) throw Object.assign(new Error(changedMessage), { code: "PROJECT_CHANGED" });
    if (sessionInvalidated && sessionMethod(method))
      throw Object.assign(new Error(sessionMessage), { code: "SESSION_CHANGED" });
  }

  function observe(next, complete = false) {
    if (!next || typeof next !== "object" || Array.isArray(next)) return context;
    const previous = context;
    const merged = complete ? { ...next } : { ...context, ...next };
    const nextIdentity = projectIdentity(merged.projectScope);
    if (!identityMode && (nextIdentity || complete)) {
      identityMode = nextIdentity ? "project" : "legacy";
      identity = nextIdentity;
    }
    const keys = identityMode === "project" ? projectKeys : [...projectKeys, "sessionId"];
    const nextStorageMode = projectStorageMode(merged);
    if (!storageMode && complete) storageMode = nextStorageMode;
    const changed =
      keys.some(
        (key) =>
          typeof previous[key] === "string" &&
          (complete || Object.hasOwn(next, key)) &&
          merged[key] !== previous[key],
      ) ||
      (identityMode === "project" &&
        (complete || Object.hasOwn(next, "projectScope")) &&
        nextIdentity !== identity) ||
      (storageMode &&
        (complete ||
          Object.hasOwn(next, "availableMethods") ||
          Object.hasOwn(next, "apiVersion")) &&
        nextStorageMode !== storageMode);
    if (
      typeof previous.sessionId === "string" &&
      (complete || Object.hasOwn(next, "sessionId")) &&
      merged.sessionId !== previous.sessionId
    )
      sessionInvalidated = true;
    context = merged;
    contextVersion++;
    for (const key of Object.keys(next)) fieldVersions.set(key, contextVersion);
    if (changed && !invalidated) {
      // Irreversible for this page, including A -> B -> A. Late receipts cannot
      // authorize their old follow-up against another project or execution root.
      invalidated = true;
      onInvalidated(changedMessage);
    }
    return context;
  }

  async function readContext() {
    assertCurrent();
    const version = contextVersion;
    const initial = await host.getContext();
    assertCurrent();
    // Only fields actually published during discovery override its snapshot.
    // Old fields must not hide a complete context losing its project proof.
    const latest = { ...initial };
    for (const [key, changedAt] of fieldVersions)
      if (changedAt > version && Object.hasOwn(context, key)) latest[key] = context[key];
    const value = observe(latest, true);
    assertCurrent();
    return value;
  }

  return {
    get invalidated() {
      return closed || invalidated;
    },
    close() {
      closed = true;
    },
    assertCurrent,
    panel: {
      getContext: readContext,
      async call(method, params) {
        assertCurrent(method);
        if (sessionMethod(method)) await readContext();
        assertCurrent(method);
        try {
          const result =
            processLifecycle.has(method) && typeof host.callResult === "function"
              ? await callProcess(host, method, params)
              : await host.call(method, params);
          assertCurrent(method);
          return result;
        } catch (error) {
          assertCurrent(method);
          if (error?.code === "REVOKED")
            throw Object.assign(new Error(REVOKED_MESSAGE, { cause: error }), {
              code: "REVOKED",
              hostMessage: typeof error.message === "string" ? error.message : "",
            });
          throw error;
        }
      },
      on(name, handler) {
        return host.on(name, (payload) => {
          if (closed) return;
          if (name === "context.changed") handler(observe(payload));
          else if (!invalidated) handler(payload);
        });
      },
      registerTool(name, handler) {
        return host.registerTool(name, (...args) => {
          assertCurrent();
          let result;
          try {
            result = handler(...args);
          } catch (error) {
            assertCurrent();
            throw error;
          }
          if (result && typeof result.then === "function")
            return Promise.resolve(result).then(
              (value) => {
                assertCurrent();
                return value;
              },
              (error) => {
                assertCurrent();
                throw error;
              },
            );
          assertCurrent();
          return result;
        });
      },
    },
  };
}

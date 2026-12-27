import { supportsMarketService } from "./market-service-client.mjs";

const modes = {
  off: "保留最近一次行情，重新打开面板也保持关闭。",
  "on-demand": "面板连接时联网更新，关闭本项目的所有投资面板约 1 分钟后停止。",
  always: "CodeShell 启动时自动恢复联网更新，关闭面板后继续使用上次同步的订阅。",
};

const phases = {
  running: "运行中",
  starting: "正在启动",
  stopped: "已停止",
  paused: "已暂停",
  draining: "正在停止",
  backoff: "等待自动重试",
  failed: "启动失败",
  revoked: "授权已撤销，请检查面板权限",
  "needs-consent": "需要重新确认面板权限",
  "stop-unconfirmed": "尚未确认旧进程退出，请稍后刷新",
};

function controlError(error) {
  const messages = {
    SERVICE_REVISION_CONFLICT: "其他窗口已修改启动方式，请核对后再操作。",
    SERVICE_CONFIG_CONFLICT: "其他窗口已修改行情订阅。已保留最新订阅，请重新打开面板以同步项目数据。",
    SERVICE_UNAVAILABLE: "暂时无法连接后台服务，请稍后刷新。",
    SERVICE_CAPACITY: "后台服务已达上限，请关闭不需要的服务后重试。",
    PERMISSION_DENIED: "没有后台服务权限，请检查面板授权。",
  };
  const code = error?.code ?? error?.message;
  return Object.hasOwn(messages, code) ? messages[code] : error?.message || "操作未确认，请刷新状态。";
}

function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

// Rendering never changes the Host's desired mode. The view remains useful even
// without a ledger, e.g. when a user wants to stop a previous subscription.
export function bindMarketServiceControls({ controller, getContext, root = document }) {
  const mode = root.querySelector("#portfolio-background-updates");
  const action = root.querySelector("#portfolio-quote-stop");
  const refresh = root.querySelector("#portfolio-service-refresh");
  const status = root.querySelector("#portfolio-service-state");
  const hint = root.querySelector("#portfolio-service-hint");
  let view = {};
  let busy = false;
  let epoch = 0;
  let error = "";
  let inspectionFailed = false;

  function render() {
    if (!mode || !action || !refresh || !status || !hint) return;
    const context = getContext();
    const untrusted = context.trusted === false;
    const supported = !untrusted && supportsMarketService(context);
    const paused = view.phase === "paused";
    const failed = view.phase === "failed";
    const known = supported && Object.hasOwn(modes, view.desired);
    const restricted = ["revoked", "needs-consent", "stop-unconfirmed", "draining"].includes(view.phase);
    setText(mode.options[0], supported ? "等待确认" : "当前不可用");
    mode.value = known ? view.desired : "";
    mode.disabled = busy || !known || restricted;
    setText(action, failed ? "重试启动" : paused ? "继续行情" : "暂停行情");
    action.disabled = busy || untrusted || (supported
      ? !known || view.desired === "off" || restricted
      : !view.fallbackControl);
    refresh.disabled = busy;
    refresh.hidden = !supported;
    setText(status, untrusted ? "工作区未信任" : busy ? "正在确认…" : supported
      ? phases[view.phase] ?? "状态待确认"
      : paused ? "已暂停" : view.fallbackControl ? "仅页面内更新" : "后台服务不可用");
    status.dataset.tone = failed || restricted || error || view.failed ? "warning"
      : view.phase === "running" ? "running" : "";
    let detail = known ? modes[view.desired] : "请刷新状态，确认当前项目的启动方式。";
    if (untrusted) detail = "请先信任当前工作区，再查看或调整行情服务。";
    else if (view.blocked === "unavailable") detail = "后台服务暂不可用，恢复连接后将重新读取启动方式。";
    else if (!supported) detail = "当前 CodeShell 不支持后台服务，关闭面板后无法继续更新。";
    else if (paused) detail = "暂停期间保留上次行情和启动方式。继续行情或切换启动方式可解除暂停。";
    else if (failed) detail = "服务已停止重试。检查后台服务权限和运行环境后，可手动重试启动。";
    else if (known && view.desired !== "off" && !restricted) {
      if (view.subscriptionsPending) detail += "持仓或关注记录尚未确认，保留上次订阅。";
      else if (view.subscriptionCount === 0) detail += "暂无订阅，可到「关注」添加标的。";
      else if (view.subscriptionCount > 0) detail += `当前订阅 ${view.subscriptionCount} 个标的。`;
    }
    setText(hint, error || (view.failed && controlError(view)) || detail);
  }

  async function operate(fn, inspecting = false) {
    if (busy) return;
    const captured = epoch;
    error = "";
    inspectionFailed = false;
    busy = true;
    render();
    try {
      await fn();
    } catch (cause) {
      if (captured === epoch) {
        error = controlError(cause);
        inspectionFailed = inspecting;
      }
    } finally {
      if (captured === epoch) {
        busy = false;
        render();
      }
    }
  }

  mode?.addEventListener("change", () => {
    const desired = mode.value;
    if (!mode.disabled && Object.hasOwn(modes, desired) && desired !== view.desired) {
      void operate(() => controller.setDesired(desired));
    }
  });
  action?.addEventListener("click", () => {
    if (!action.disabled) void operate(() => controller.pause(!["paused", "failed"].includes(view.phase)));
  });
  refresh?.addEventListener("click", () => void operate(() => controller.inspect(), true));
  render();
  return {
    update(state) {
      if (state.rebind) {
        epoch++;
        busy = false;
        error = "";
        inspectionFailed = false;
      }
      if (inspectionFailed && !state.failed && Object.hasOwn(modes, state.desired)) {
        error = "";
        inspectionFailed = false;
      }
      view = state;
      render();
    },
    reset() {
      epoch++;
      busy = false;
      error = "";
      view = {};
      inspectionFailed = false;
      render();
    },
  };
}

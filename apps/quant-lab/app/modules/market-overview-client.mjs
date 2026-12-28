import { supportsMarketService } from "./market-service-client.mjs";
import { createProjectSetting } from "./project-setting.mjs";

const name = "market-feed";
const channel = "overview";
const format = "quant.background-overview/1";

// The dashboard is one more channel on the project's existing quote process.
// A saved preference only takes effect after the Host accepts the combined config.
export function createOverviewClient({
  hostCall, subscribe, getContext, currentEpoch, storageKey, syncSubscriptions, show, elements,
}) {
  let session;
  const { root, mode, status } = elements;
  const current = s => s === session && s.epoch === currentEpoch() && getContext().trusted === true;
  function render(s) {
    if (!current(s)) return;
    mode.disabled = s.writing || s.enabled === undefined;
    mode.checked = s.enabled === true;
    const state = s.state;
    status.textContent = s.error || (s.writing ? "正在保存…" : s.enabled === undefined ? "正在读取盘面设置…"
      : state?.desired === "off" ? "行情服务已关闭，可在持仓行情设置中开启。"
      : state?.phase === "paused" ? "行情服务已暂停"
      : s.pending ? "等待持仓与自选同步设置…"
      : !s.enabled ? "只在面板内按设置刷新盘面。"
      : state?.phase !== "running" ? "等待行情服务启动…"
      : (state.desired === "always" ? "随 CodeShell 启动" : "打开面板时更新") +
        (s.time ? " · 快照 " + s.time : " · 等待首份盘面快照"));
  }
  async function read(s) {
    if (s.reading) { s.again = true; return; }
    s.reading = true;
    try {
      do {
        s.again = false;
        const result = await hostCall("services.read", { name, channel, ...(s.seq ? { afterSeq: s.seq } : {}) });
        if (!current(s) || !s.visible || !result?.value || !Number.isSafeInteger(result.seq) || result.seq <= s.seq) continue;
        const time = show(result.value);
        s.seq = result.seq;
        if (time) s.time = time;
        render(s);
      } while (s.again && current(s) && s.visible);
    } catch {
      // Foreground collection remains available if no service snapshot exists.
    } finally { s.reading = false; }
  }
  async function restore(s) {
    if (s.writing) return;
    const request = ++s.request;
    try {
      const value = await s.store.load();
      if (!current(s) || request !== s.request) return;
      if (value != null && (value.format !== format || typeof value.enabled !== "boolean"))
        throw Error("Invalid overview setting");
      const changed = s.enabled !== (value?.enabled === true);
      s.enabled = value?.enabled === true;
      s.error = "";
      render(s);
      if (changed) syncSubscriptions();
    } catch {
      if (current(s) && request === s.request) {
        s.enabled = undefined;
        s.error = "盘面设置未读取，保留后台原有订阅。请重新打开面板。";
        render(s);
      }
    }
  }
  mode.addEventListener("change", async () => {
    const s = session;
    if (!s || mode.disabled || !current(s) || !s.visible) return;
    const enabled = mode.checked;
    s.request++;
    s.writing = true;
    render(s);
    try {
      await s.store.save({ format, enabled });
      if (!current(s)) return;
      s.enabled = enabled;
      s.error = "";
      s.pending = true;
      syncSubscriptions();
    } catch {
      if (current(s)) s.error = "未确认保存，请重新打开面板核对。";
    } finally {
      s.writing = false;
      render(s);
    }
  });
  return {
    get enabled() { return session && current(session) ? session.enabled : undefined; },
    update(state) {
      const s = session;
      if (!s || !current(s) || !state.desired) return;
      s.state = state;
      if (state.overviewConfirmed === s.enabled && s.enabled !== undefined) s.pending = false;
      render(s);
    },
    sync(visible) {
      const context = getContext();
      const available = context.trusted === true && supportsMarketService(context);
      if (session && (!available || !current(session))) {
        session.unsubscribe?.();
        session = null;
        status.textContent = "";
        mode.disabled = true;
      }
      root.hidden = !available;
      if (!available) return;
      if (!session) {
        const s = session = { epoch: currentEpoch(), request: 0, visible: false, seq: 0,
          store: createProjectSetting({ hostCall, currentEpoch, getContext, key: storageKey(), label: "后台盘面", compareLegacyValue: true }) };
        s.unsubscribe = subscribe?.("services.changed", event => {
          if (!current(s) || !s.visible || event?.name !== name) return;
          if (event.channel === channel) void read(s);
          if (!event.channel && event.state?.configRevision !== s.configRevision) {
            s.configRevision = event.state?.configRevision;
            void restore(s);
          }
        });
      }
      if (visible === session.visible) return;
      session.visible = visible;
      if (visible) {
        void read(session);
        void restore(session);
      }
    },
  };
}

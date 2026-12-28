import { supportsMarketService } from "./market-service-client.mjs";

const name = "market-overview";
const channel = "overview";
const modes = ["off", "on-demand", "always"];

// Read the Host's committed snapshot independently of the project files,
// history processes and the first network round. Never enable a service on read.
export function createOverviewClient({ hostCall, subscribe, getContext, currentEpoch, show, elements }) {
  let session;
  const { root, mode, status } = elements;
  const current = s => s === session && s.epoch === currentEpoch() && getContext().trusted === true;
  function render(s) {
    if (!current(s)) return;
    mode.disabled = s.writing || !s.state;
    mode.value = s.state?.desired ?? "off";
    const phase = s.state?.phase;
    status.textContent = s.error || (!s.state ? "读取启动设置中…"
      : s.state.desired === "off" ? "后台已关闭，面板内刷新单独设置。"
      : phase === "running" ? (s.time ? "已备好盘面 · " + s.time : "正在后台准备公开盘面…")
      : phase === "starting" ? "正在启动…"
      : phase === "paused" ? "后台已暂停"
      : phase === "backoff" ? "后台稍后重试，保留已有快照。"
      : phase === "stopped" && s.state.desired === "on-demand" ? "等待面板连接"
      : "后台暂不可用，请检查启动设置。");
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
      // The foreground collector remains available on older Hosts and failed reads.
    } finally { s.reading = false; }
  }
  async function check(s, desired) {
    if (s.writing || !current(s)) return;
    const request = ++s.request;
    s.writing = desired !== undefined;
    s.error = "";
    render(s);
    try {
      const next = await (desired === undefined ? hostCall("services.get", { name })
        : hostCall("services.setDesired", { name, desired, expectedRevision: s.state.desiredRevision,
          requestKey: "overview:" + (globalThis.crypto?.randomUUID?.() ?? (Date.now() + "-" + Math.random())) }));
      if (!current(s) || request !== s.request) return;
      if (!modes.includes(next?.desired) || !Number.isSafeInteger(next.desiredRevision)) throw Error("invalid status");
      s.state = next;
      if (next.desired === "on-demand" && !s.attached && s.visible) {
        s.attached = true;
        try { await hostCall("services.attach", { name }); }
        catch (error) { s.attached = false; throw error; }
      }
    } catch {
      if (!current(s) || request !== s.request) return;
      s.error = desired === undefined ? "未读取到盘面服务状态，请在启动设置中核对。" : "未确认更改，正在核对后台状态。";
    } finally {
      if (current(s) && request === s.request) {
        s.writing = false;
        render(s);
        if (desired !== undefined && s.error) void check(s);
        else if (desired !== undefined && s.visible) void read(s);
      }
    }
  }
  mode.addEventListener("change", () => {
    if (!mode.disabled && session?.state && modes.includes(mode.value)) void check(session, mode.value);
  });
  return {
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
        const s = session = { epoch: currentEpoch(), request: 0, visible: false, seq: 0 };
        s.unsubscribe = subscribe?.("services.changed", event => {
          if (!current(s) || !s.visible || event?.name !== name) return;
          if (event.channel === channel) void read(s);
          else if (!event.channel) void check(s);
        });
      }
      if (visible === session.visible) return;
      session.visible = visible;
      if (visible) {
        void read(session);
        void check(session);
      }
    },
  };
}

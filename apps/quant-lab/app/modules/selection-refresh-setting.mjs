import { createProjectSetting } from "./project-setting.mjs";

const FORMAT = "quant.selection-refresh/1";

// An absent preference follows the original default. An unreadable one may
// represent an opt-out and must never authorize an automatic collection.
export function createSelectionRefreshSetting({
  hostCall, getContext, currentEpoch, storageKey, onChange, elements,
}) {
  const { toggle, status, reload } = elements;
  let session = null;
  let enabled = false;

  function apply(next, resumed = false) {
    if (enabled === next && !resumed) return;
    enabled = next;
    onChange(next, resumed);
  }

  function render() {
    const pending = !session || session.loading || session.saving;
    toggle.disabled = Boolean(pending || session.error);
    toggle.checked = enabled;
    toggle.indeterminate = Boolean(!session || session.loading || session.error);
    reload.hidden = !session?.error;
    status.dataset.tone = session?.error ? "warning" : "";
    status.textContent = !session && !getContext().trusted ? "信任项目后可读取设置，当前不自动联网。"
      : !session || session.loading ? "正在读取本项目设置，暂不联网刷新。"
      : session.saving ? "正在保存，暂不联网刷新。"
      : session.error ? session.error
      : enabled ? "自动刷新盘面、选股和长期关注，空项目也会联网。"
      : "只读本地盘面和选股快照，手动刷新一批后停止。";
  }

  const current = target => session === target && target.epoch === currentEpoch();

  async function restore({ resumed = false } = {}) {
    if (session && current(session)) {
      if (session.saving) {
        if (resumed) session.recheck = true;
        return;
      }
      if (session.loading && !resumed) return;
    }
    const target = {
      epoch: currentEpoch(), loading: true, saving: false, error: "",
      store: createProjectSetting({
        hostCall, getContext, currentEpoch, key: storageKey(), label: "选股自动刷新设置",
      }),
    };
    session = target;
    // A new foreground read supersedes older pending reads. While loading,
    // block *new* automatic work but let a bounded batch finish normally.
    if (!resumed) apply(false);
    render();
    try {
      const value = await target.store.load();
      if (!current(target)) return;
      if (value != null && (value.format !== FORMAT || typeof value.enabled !== "boolean"))
        throw new Error("设置格式无法识别");
      target.record = value ?? { format: FORMAT, enabled: true };
      target.loading = false;
      apply(target.record.enabled, resumed);
    } catch (error) {
      if (current(target)) {
        target.error = `设置读取失败，暂不自动联网。请重读设置。${error?.message ?? ""}`;
        apply(false);
      }
    } finally {
      if (current(target)) { target.loading = false; render(); }
    }
  }

  async function change() {
    const target = session;
    if (toggle.disabled || !target || !current(target)) return;
    const record = { ...target.record, enabled: toggle.checked };
    target.saving = true;
    // Stop immediately, but only start after the Host confirms persistence.
    apply(false);
    render();
    try {
      await target.store.save(record);
      if (!current(target)) return;
      if (target.recheck) {
        target.saving = false;
        return restore({ resumed: true });
      }
      target.record = record;
      apply(record.enabled);
    } catch {
      if (current(target)) target.error = "未确认保存，本页已停止自动联网。请重读设置再试。";
    } finally {
      if (current(target)) { target.saving = false; render(); }
    }
  }

  toggle.addEventListener("change", () => void change());
  reload.addEventListener("click", () => void restore());
  render();
  return {
    get enabled() { return enabled && !session?.loading; },
    restore,
    resume() { if (session && !session.error) return restore({ resumed: true }); },
    reset() { session = null; apply(false); render(); },
  };
}

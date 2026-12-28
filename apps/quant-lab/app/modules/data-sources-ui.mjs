import { createProjectSetting } from "./project-setting.mjs";
import {
  DATA_SOURCE_CATALOG,
  DATA_SOURCE_CAPABILITIES,
  parseDataSourceConfig,
  STANDARD_INDUSTRY_EXAMPLE,
} from "../data-source-config.mjs";

function displayProjectDirectory(directory) {
  // Preserve copyable paths. When escaping is necessary, match :status so a
  // direction control and a literal backslash sequence stay distinguishable.
  const quoted = JSON.stringify(directory).replace(
    /[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
    ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  return quoted.slice(1, -1) === directory ? directory : quoted;
}

export function createDataSourcesController({
  hostCall,
  storageKey,
  currentEpoch,
  getContext = () => ({}),
  getProjectDirectory = () => null,
  onApply,
  onHistory,
}) {
  const el = (id) => document.getElementById(id);
  let config = parseDataSourceConfig(),
    ready = false;
  let store,
    busy = false,
    generation = 0;
  const dialog = el("data-sources-dialog");
  const projectCheck = el("sources-project-check");
  const toggle = projectCheck.querySelector("summary");
  const projectPath = el("sources-project-path");
  const notesCommand = el("sources-notes-command");
  notesCommand.addEventListener("focus", () => notesCommand.select());
  // A primary release over an existing selection can collapse it after click.
  notesCommand.addEventListener("mouseup", event => { if (event.button === 0) event.preventDefault(); });
  notesCommand.addEventListener("click", () => {
    if (document.activeElement === notesCommand) notesCommand.select();
  });
  notesCommand.addEventListener("blur", () => notesCommand.setSelectionRange(0, 0));
  function releaseCommandSelection() {
    if (document.activeElement !== notesCommand) return;
    // Chromium can restore the document selection when a hidden input is shown
    // again if its text was still selected at the moment it lost focus.
    notesCommand.setSelectionRange(0, 0);
    notesCommand.blur();
  }
  function syncConsoleHints() {
    // Older Hosts omit this capability. The directory remains useful on its own.
    const unavailable = getContext()?.capabilities?.packageAssets?.hasConsole === false;
    if (unavailable) releaseCommandSelection();
    el("notes-console-hint").hidden = unavailable;
    el("sources-console-hint").hidden = unavailable;
    el("sources-notes-example").hidden = unavailable || projectCheck.hidden || el("module-notes").hidden;
  }
  let pendingPress = null;
  function resetProjectCheck() {
    pendingPress = null;
    releaseCommandSelection();
    projectCheck.open = false;
    projectPath.textContent = "";
    projectCheck.hidden = !getProjectDirectory();
    el("notes-project-hint").hidden = projectCheck.hidden;
    syncConsoleHints();
  }
  // A native summary activates on Space or pointer release. It can stay
  // focused after the Host has switched projects or revoked trust.
  toggle.addEventListener("keydown", event => {
    if (event.key === " " && !event.repeat && event.isTrusted) pendingPress = "space";
  });
  toggle.addEventListener("keyup", event => {
    if (event.key !== " ") return;
    if (pendingPress !== "space") event.preventDefault();
    pendingPress = null;
  });
  toggle.addEventListener("pointerdown", event => {
    pendingPress = event.isTrusted && event.isPrimary && event.button === 0 ? "pointer" : null;
  });
  toggle.addEventListener("pointercancel", () => { pendingPress = null; });
  toggle.addEventListener("blur", () => { pendingPress = null; });
  toggle.addEventListener("click", event => {
    const directory = getProjectDirectory();
    const stalePointer = event.detail > 0 && pendingPress !== "pointer";
    pendingPress = null;
    if (!event.isTrusted || stalePointer || !dialog.open || !directory) {
      event.preventDefault();
      resetProjectCheck();
      return;
    }
    projectPath.textContent = projectCheck.open ? "" : displayProjectDirectory(directory);
  });
  // The dialog's close event is queued. Clear the directory synchronously
  // on current webviews and retain close as a fallback for older ones.
  dialog.addEventListener("beforetoggle", event => {
    if (event.newState === "closed") resetProjectCheck();
  });
  dialog.addEventListener("close", () => { if (!dialog.open) resetProjectCheck(); });
  function render() {
    el("sources-industry").value = config.industry;
    el("sources-label").value = config.label;
    el("sources-endpoint").value = config.endpoint;
    el("sources-custom").hidden = config.industry !== "standard-json";
    el("sources-catalog").replaceChildren(
      ...DATA_SOURCE_CATALOG.map((source) => {
        const card = document.createElement("article");
        const title = document.createElement("h3");
        title.textContent = source.label;
        const capabilities = document.createElement("p");
        capabilities.textContent = source.capabilities
          .map((key) => DATA_SOURCE_CAPABILITIES[key] ?? key)
          .join(" · ");
        const note = document.createElement("small");
        note.textContent = [source.access, source.taxonomy].filter(Boolean).join(" · ");
        card.append(title, capabilities, note);
        return card;
      }),
    );
    syncControls();
  }
  function syncControls() {
    el("sources-save").disabled = !ready || busy;
    el("sources-reload").disabled = busy;
    // Do not let later edits disappear when the submitted snapshot completes.
    for (const id of ["sources-industry", "sources-label", "sources-endpoint"])
      el(id).disabled = busy;
  }
  function showRecovery() {
    el("sources-recovery").hidden = false;
  }
  async function load() {
    const epoch = currentEpoch();
    const ownGeneration = ++generation;
    const current = () => epoch === currentEpoch() && ownGeneration === generation;
    ready = false;
    busy = true;
    syncControls();
    store = createProjectSetting({ hostCall, key: storageKey(), currentEpoch, getContext });
    const operationStore = store;
    el("sources-storage-warning").hidden = operationStore.versioned;
    try {
      const value = await operationStore.load();
      if (!current()) return;
      config = parseDataSourceConfig(value ?? {});
      ready = true;
      el("sources-recovery").hidden = true;
      el("sources-state").textContent =
        "自动模式优先新浪，受限时尝试东方财富。行业分类、成分和重试记录按来源隔离。";
      render();
    } catch (error) {
      if (!current()) return;
      el("sources-state").textContent =
        `配置读取失败：${error.message}。已保留当前填写内容，未覆盖已保存配置。`;
      showRecovery();
    } finally {
      if (current()) {
        busy = false;
        syncControls();
      }
    }
  }
  el("sources-reload").addEventListener("click", () => {
    if (!busy) void load();
  });
  el("sources-backup").addEventListener("click", () => {
    const draft = {
      industry: el("sources-industry").value,
      label: el("sources-label").value,
      endpoint: el("sources-endpoint").value,
    };
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(draft, null, 2)], { type: "application/json" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "quant-data-sources-draft.json";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  });
  el("data-sources-open").addEventListener("click", () => {
    resetProjectCheck();
    dialog.showModal();
  });
  el("sources-close").addEventListener("click", () => dialog.close());
  el("sources-history").addEventListener("click", () => {
    dialog.close();
    onHistory();
  });
  el("sources-industry").addEventListener("change", () => {
    el("sources-custom").hidden = el("sources-industry").value !== "standard-json";
  });
  el("sources-example").textContent = JSON.stringify(STANDARD_INDUSTRY_EXAMPLE, null, 2);
  el("sources-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!ready || busy) return;
    const epoch = currentEpoch();
    const ownGeneration = generation;
    const operationStore = store;
    const current = () => epoch === currentEpoch() && ownGeneration === generation;
    try {
      const next = parseDataSourceConfig({
        industry: el("sources-industry").value,
        label: el("sources-label").value,
        endpoint: el("sources-endpoint").value,
      });
      busy = true;
      syncControls();
      await operationStore.save(next);
      if (!current()) return;
      config = next;
      el("sources-state").textContent =
        "配置已保存。正在读取该来源的选股数据，连接结果会显示在下方。";
      const snapshot = await onApply();
      if (current())
        el("sources-state").textContent = snapshot?.deferred
          ? "配置已保存；回到可见的今日或关注页时再读取选股数据。"
          : snapshot
          ? "配置已应用。以下显示本次取得的数据和仍未恢复的来源。"
          : "配置已保存；本次选股读取未完成，请查看选股页的具体错误后重试。";
    } catch (error) {
      if (current()) {
        el("sources-state").textContent =
          error instanceof Error ? error.message : "保存失败，请重试";
        if (operationStore.blocked) {
          ready = false;
          showRecovery();
        }
      }
    } finally {
      if (current()) {
        busy = false;
        syncControls();
      }
    }
  });
  render();
  return {
    resetProjectCheck,
    syncConsoleHints,
    get config() {
      return config;
    },
    load() {
      // Called on project changes: do not show the former project's form or use
      // its applied source if the next project's read fails.
      config = parseDataSourceConfig();
      render();
      return load();
    },
    update(snapshot) {
      if (!snapshot) {
        el("sources-health").textContent = "尚未取得连接结果";
        return;
      }
      const provider = snapshot.industryProvider;
      const errors = snapshot.sourceErrors ?? [];
      el("sources-health").textContent = [
        `当前行业口径：${provider?.label ?? "新浪行业"}${provider?.fallback ? " · 已切换备用源" : ""}`,
        `行情时点 ${snapshot.asOf} · 行业 ${snapshot.sectorDirectory?.length ?? 0} 个`,
        snapshot.sourceStatus.industries
          ? "行业目录已取得"
          : "行业目录尚未完整取得，保留已核验数据",
        snapshot.scanProgress
          ? `行业分析进度：${snapshot.scanProgress.completedSectors}/${snapshot.scanProgress.totalSectors}；待处理 ${snapshot.scanProgress.pendingSectors}；失败 ${snapshot.scanProgress.failedSectors}`
          : "成分与分析进度请查看选股页",
        ...errors
          .filter((error) => /industr|sector/.test(error.source))
          .slice(0, 5)
          .map((error) => `${error.source}：${error.errorCode} · ${error.message}`),
      ].join("\n");
    },
  };
}

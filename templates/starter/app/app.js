import { incrementCount } from "./counter.mjs";

const workspace = document.querySelector("#workspace");
const status = document.querySelector("#status");
const togglePath = document.querySelector("#toggle-path");
const retry = document.querySelector("#retry");
const count = document.querySelector("#count");
const increment = document.querySelector("#increment");
const reset = document.querySelector("#reset");

let clicks = 0;

function updateCount(value) {
  clicks = value;
  count.textContent = `${clicks} 次点击`;
  reset.disabled = clicks === 0;
}

increment.addEventListener("click", () => updateCount(incrementCount(clicks)));
reset.addEventListener("click", () => {
  updateCount(0);
  increment.focus();
});

function updatePath(expanded) {
  workspace.classList.toggle("expanded", expanded);
  togglePath.setAttribute("aria-expanded", String(expanded));
  togglePath.textContent = expanded ? "收起路径" : "展开路径";
  togglePath.hidden =
    !expanded && (!workspace.title || workspace.scrollWidth <= workspace.clientWidth);
}

togglePath.addEventListener("click", () => updatePath(!workspace.classList.contains("expanded")));
new ResizeObserver(() => {
  if (!workspace.classList.contains("expanded")) updatePath(false);
}).observe(workspace);

function showWorkspace(text, label, { path = "", trusted = false, canRetry = false } = {}) {
  if (workspace.textContent !== text || workspace.title !== path) {
    workspace.textContent = text;
    workspace.title = path;
    updatePath(false);
  }
  status.textContent = label;
  status.dataset.ready = String(trusted);
  retry.hidden = !canRetry;
}

function renderContext(context) {
  const path = typeof context?.cwd === "string" ? context.cwd : "";
  const trusted = Boolean(path) && context?.trusted === true;
  showWorkspace(path || "未绑定项目", trusted ? "可信工作区" : "只读上下文", { path, trusted });
}

// Retire both pending reads and queued callbacks when the page or connection changes.
let generation = 0;
let unsubscribe;
let slowTimer;

function disconnect() {
  generation++;
  clearTimeout(slowTimer);
  unsubscribe?.();
  unsubscribe = undefined;
}

async function connect() {
  disconnect();
  const bridge = window.codeshellPanel;
  if (!bridge) {
    showWorkspace("浏览器预览", "未连接 CodeShell");
    return;
  }

  const current = generation;
  let changed = false;
  showWorkspace("正在读取项目…", "连接中");
  slowTimer = setTimeout(() => {
    showWorkspace("仍在等待工作区信息", "连接较慢", { canRetry: true });
  }, 10000);
  try {
    unsubscribe = bridge.on("context.changed", (context) => {
      if (current !== generation) return;
      changed = true;
      clearTimeout(slowTimer);
      renderContext(context);
    });
    const context = await bridge.getContext();
    // A newer event is authoritative even if the original read later succeeds or fails.
    if (current === generation && !changed) renderContext(context);
  } catch {
    if (current === generation && !changed) {
      showWorkspace("无法读取当前项目", "连接失败", { canRetry: true });
    }
  } finally {
    if (current === generation) clearTimeout(slowTimer);
  }
}

retry.addEventListener("click", connect);
window.addEventListener("pagehide", disconnect);
window.addEventListener("pageshow", (event) => {
  if (event.persisted) void connect();
});
void connect();

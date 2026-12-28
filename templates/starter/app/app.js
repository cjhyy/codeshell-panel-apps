import { incrementCount } from "./counter.mjs";

const workspace = document.querySelector("#workspace");
const workspaceText = workspace.querySelector("bdi");
const contextTitle = document.querySelector("#context-title");
const status = document.querySelector("#status");
const togglePath = document.querySelector("#toggle-path");
const retry = document.querySelector("#retry");
const terminal = document.querySelector("#terminal");
const command = terminal.querySelector("code");
const initialTitle = document.title;
const countTitle = document.querySelector("#count-title");
const initialCountTitle = countTitle.textContent;
const count = document.querySelector("#count");
const increment = document.querySelector("#increment");
const reset = document.querySelector("#reset");

let clicks = 0;
let panelVisible = true;
let pageActive = true;
let awaitingContext = false;
let spaceButton;
let pointerButton;
let restoreContextFocus = false;
const isImeKey = (event) => event.isComposing || event.keyCode === 229;

function acceptsInput(event) {
  // A restored, previously hidden guest can still need a manual reconnect.
  const reconnect = awaitingContext && event?.isTrusted && event.currentTarget === retry;
  return pageActive && !document.hidden && (panelVisible || reconnect);
}

function focusWorkspaceStatus() {
  // A visible guest can remember a focused control while the host owns input.
  if (!document.hasFocus()) return;
  contextTitle.focus({ preventScroll: true });
  contextTitle.scrollIntoView({ block: "nearest" });
}

function clearSelectionIn(...controls) {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return;
  for (const control of controls) {
    if (control.contains(selection.anchorNode) && control.contains(selection.focusNode))
      return selection.removeAllRanges();
  }
}

function cancelPress() {
  spaceButton = null;
  pointerButton = null;
}

function updateInput() {
  if (!acceptsInput()) {
    cancelPress();
    clearSelectionIn(workspace, command);
  } else if (restoreContextFocus) {
    restoreContextFocus = false;
    if (document.activeElement === document.body) focusWorkspaceStatus();
  }
}
document.addEventListener("visibilitychange", updateInput);

function onButton(button, action) {
  // Space activates on release, which can land on either side of a tab switch.
  button.addEventListener("keydown", (event) => {
    if (event.target !== button || button.isContentEditable) return;
    // A candidate confirmation may arrive as "Process" after focus leaves an editor.
    if (isImeKey(event)) {
      spaceButton = null;
      if (event.key === "Enter" || event.code === "Enter" || event.code === "NumpadEnter")
        event.preventDefault();
      return;
    }
    if (event.key === " " && !event.repeat) spaceButton = acceptsInput(event) ? button : null;
  });
  button.addEventListener("keyup", (event) => {
    if (event.target !== button || button.isContentEditable) return;
    if (event.key !== " " && event.code !== "Space") return;
    if (spaceButton !== button || isImeKey(event)) event.preventDefault();
    spaceButton = null;
  });
  button.addEventListener("pointerdown", (event) => {
    pointerButton = acceptsInput(event) ? button : null;
  });
  button.addEventListener("click", (event) => {
    // Keyboard and assistive clicks have no preceding pointer press.
    if (event.detail > 0 && pointerButton !== button) return;
    pointerButton = null;
    if (acceptsInput(event)) action(event);
  });
}

function updateCount(value) {
  clicks = value;
  count.textContent = `${clicks} 次点击`;
  reset.disabled = clicks === 0;
}

onButton(increment, () => updateCount(incrementCount(clicks)));
onButton(reset, () => {
  updateCount(0);
  increment.focus();
});

// Keep shortcuts local to the two buttons so typing in a new control stays native.
document.querySelector(".actions").addEventListener("keydown", (event) => {
  if (
    !acceptsInput() ||
    (event.target !== increment && event.target !== reset) ||
    event.target !== document.activeElement ||
    event.target.isContentEditable ||
    event.defaultPrevented ||
    event.repeat ||
    isImeKey(event) ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.shiftKey
  )
    return;
  const action = event.key === "ArrowUp" ? increment : event.key === "0" ? reset : null;
  if (!action || action.disabled) return;
  event.preventDefault();
  action.click();
});

command.addEventListener("focus", () => {
  if (acceptsInput()) window.getSelection()?.selectAllChildren(command);
});
// A primary click on selected text can clear the selection after click handlers run.
command.addEventListener("mouseup", (event) => {
  if (event.button === 0 && acceptsInput() && document.activeElement === command)
    event.preventDefault();
});
command.addEventListener("blur", () => clearSelectionIn(command));

function showContextControl(control, visible) {
  if (control.hidden === !visible) return;
  if (!visible && control.contains(document.activeElement)) {
    if (acceptsInput()) focusWorkspaceStatus();
    else restoreContextFocus = true;
  }
  control.hidden = !visible;
}

function updatePath(expanded) {
  workspace.classList.toggle("expanded", expanded);
  togglePath.setAttribute("aria-expanded", String(expanded));
  togglePath.textContent = expanded ? "收起路径" : "展开路径";
  showContextControl(
    togglePath,
    expanded ||
      (workspace.title !== "" &&
        (workspace.scrollWidth > workspace.clientWidth ||
          workspace.scrollHeight > workspace.clientHeight)),
  );
}

onButton(togglePath, (event) => {
  const expanded = !workspace.classList.contains("expanded");
  if (!expanded) clearSelectionIn(workspace);
  updatePath(expanded);
  if (expanded && event.detail === 0) workspace.focus();
});
const pathObserver = new ResizeObserver(() => {
  if (!workspace.classList.contains("expanded")) updatePath(false);
});

function displayPath(path) {
  // Keep visible line breaks. Expose hidden controls as the :status JSON string.
  const controls = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;
  if (!controls.test(path)) return path;
  return JSON.stringify(path).replace(
    controls,
    (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

function showWorkspace(text, label, options = {}) {
  const { path = "", trusted = false, action = "", appId = "", hasConsole } = options;
  const active = acceptsInput() ? document.querySelector(".actions button:focus-visible") : null;
  const before = active?.getBoundingClientRect();
  const shown = displayPath(path);
  const content = shown || text;
  if (workspaceText.textContent !== content || workspace.title !== shown) {
    if (workspace.title && workspace.title !== shown) cancelPress();
    clearSelectionIn(workspace, command);
    contextTitle.textContent = shown === path ? "当前工作区" : "当前工作区 · JSON 转义";
    workspaceText.textContent = content;
    workspace.title = shown;
    updatePath(false);
  }
  // Visibility and theme events can repeat unchanged workspace information.
  if (status.textContent !== label) {
    status.textContent = label;
    status.dataset.ready = String(trusted);
  }
  if (action && retry.textContent !== action) retry.textContent = action;
  showContextControl(retry, Boolean(action));
  const title = appId || initialTitle;
  if (document.title !== title) document.title = title;
  const countLabel = hasConsole ? "本页计数 · 独立于 CLI" : initialCountTitle;
  if (countTitle.textContent !== countLabel) countTitle.textContent = countLabel;
  const launch = appId && hasConsole ? `code-shell panel console ${appId}` : "";
  if (command.textContent !== launch) {
    clearSelectionIn(command);
    command.textContent = launch;
    showContextControl(terminal, Boolean(launch));
  }
  // Late workspace details can push a focused button out of a shallow dock.
  if (before && before.top >= 0 && before.bottom <= innerHeight)
    active.scrollIntoView({ block: "nearest" });
}

function renderContext(context) {
  awaitingContext = false;
  panelVisible = context?.visible !== false;
  updateInput();
  const cwd = context?.cwd;
  const path = typeof cwd === "string" && cwd.trim() ? cwd : "";
  const trusted = Boolean(path) && context?.trusted === true;
  // Use only a validated desktop ID. Workspace paths are not shell arguments.
  const id = context?.appId;
  const local =
    trusted &&
    context.host === "desktop" &&
    typeof id === "string" &&
    /^[a-z][a-z0-9-]{0,63}$/.test(id);
  showWorkspace(path || "未绑定项目", trusted ? "可信工作区" : "只读上下文", {
    path,
    trusted,
    appId: local ? id : "",
    // Older Hosts omit package console metadata.
    hasConsole: context?.capabilities?.packageAssets?.hasConsole !== false,
    action: trusted ? "" : "刷新工作区",
  });
}

// Retire both pending reads and queued callbacks when the page or connection changes.
let generation = 0;
let unsubscribe;
let slowTimer;
let hadBridge = false;

function showConnectionFailure() {
  showWorkspace("无法读取当前项目", "连接失败", { action: "重新连接" });
}

function disconnect() {
  pageActive = false;
  updateInput();
  generation++;
  clearTimeout(slowTimer);
  pathObserver.disconnect();
  try {
    unsubscribe?.();
  } catch {
    // The Host may already be gone. The retired generation ignores late events.
  }
  unsubscribe = undefined;
}

async function connect() {
  disconnect();
  pageActive = true;
  awaitingContext = true;
  const bridge = window.codeshellPanel;
  if (!bridge) {
    if (hadBridge) showConnectionFailure();
    else showWorkspace("浏览器预览", "未连接 CodeShell");
    return;
  }
  hadBridge = true;

  const current = generation;
  let changed = false;
  pathObserver.observe(workspace);
  showWorkspace("正在读取项目…", "连接中");
  slowTimer = setTimeout(() => {
    showWorkspace("仍在等待工作区信息", "连接较慢", { action: "重新连接" });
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
    if (current === generation && !changed) showConnectionFailure();
  } finally {
    if (current === generation) clearTimeout(slowTimer);
  }
}

onButton(retry, connect);
window.addEventListener("pagehide", disconnect);
window.addEventListener("pageshow", (event) => {
  if (event.persisted) void connect();
});
document.querySelector("#startup").remove();
document.querySelector("main").hidden = false;
void connect();

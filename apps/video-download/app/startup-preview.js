// Shared task files belong to the native worker. The webview can only read
// them through an approved helper, so remember a small, non-actionable count
// while waiting for a fresh list. Never store URLs, titles, IDs or grants.
import { projectIdentity } from "./project-storage.js";

function key(context) {
  const scope = context.trusted === true && projectIdentity(context.projectScope);
  return scope ? `video-download.queue-preview.v1:${scope}` : null;
}

export function rememberQueuePreview(context, records, result) {
  const name = key(context);
  if (!name || !Array.isArray(result?.jobs)) return;
  try {
    if (result.truncated || result.warnings?.length || result.queue?.warnings?.length || !records.length) {
      localStorage.removeItem(name);
      return;
    }
    let running = 0, waiting = 0, finished = 0;
    for (const job of records) {
      if (job.archived || job.archivedAt) continue;
      if (["running", "cancelling"].includes(job.status)) running++;
      else if (["pending", "queued", "paused"].includes(job.status)) waiting++;
      else finished++;
    }
    localStorage.setItem(name, JSON.stringify({ at: Date.now(), running, waiting, finished }));
  } catch { /* Storage is optional. Live observation is authoritative. */ }
}

export function readQueuePreview(context) {
  const name = key(context);
  if (!name) return "";
  try {
    const raw = localStorage.getItem(name);
    if (!raw || raw.length > 256) return "";
    const { at, running, waiting, finished } = JSON.parse(raw);
    const age = Date.now() - at;
    if (!Number.isSafeInteger(at) || age < 0 || age > 86_400_000 ||
        ![running, waiting, finished].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 1000) ||
        (!running && !waiting && !finished) || running + waiting + finished > 1000) return "";
    const time = new Date(at).toLocaleString("zh-CN", { hour12: false });
    return `上次共享队列（${time}）· 下载中 ${running} · 待处理 ${waiting} · 已结束 ${finished}`;
  } catch {
    return "";
  }
}

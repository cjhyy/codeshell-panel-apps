import { isMissingDesignSidecar } from "./design-sidecar.mjs";
import { isSafeDesignPath } from "./document.mjs";

export const DEFAULT_DESIGN_PATH = "designs/design.codesign.json";

// The terminal and the file picker share one breadth-first discovery budget.
// A missing designs/ is a normal empty project. Other root errors must surface.
export async function discoverRepoDesignFiles(list, check = () => {}) {
  const queue = ["designs"];
  const files = [];
  const maxDirectories = 16;
  const maxFiles = 200;
  let truncated = false;
  for (let index = 0; index < queue.length; index++) {
    if (files.length >= maxFiles) {
      truncated = true;
      break;
    }
    let listing;
    try {
      listing = await list(queue[index]);
    } catch (error) {
      check();
      if (index === 0) {
        if (!isMissingDesignSidecar(error)) throw error;
        return { files: [], truncated: false };
      }
      truncated = true;
      continue;
    }
    check();
    if (listing?.truncated) truncated = true;
    for (const entry of listing?.entries ?? []) {
      if (entry.kind === "file" && isSafeDesignPath(entry.path)) {
        if (files.length < maxFiles) files.push(entry);
        else truncated = true;
      } else if (
        entry.kind === "directory" &&
        entry.path !== "designs/codesign-data" &&
        !queue.includes(entry.path)
      ) {
        if (queue.length < maxDirectories) queue.push(entry.path);
        else truncated = true;
      }
    }
  }
  return { files: files.sort((left, right) => left.path.localeCompare(right.path)), truncated };
}

export function chooseRepoDesignFile(files, defaultPath = DEFAULT_DESIGN_PATH) {
  if (!Array.isArray(files) || files.length === 0) return undefined;
  const explicitDefault = files.find((file) => file?.path === defaultPath);
  if (explicitDefault) return explicitDefault;
  return [...files].sort(
    (left, right) =>
      (Number(right?.modifiedAt) || 0) - (Number(left?.modifiedAt) || 0) ||
      String(left?.path ?? "").localeCompare(String(right?.path ?? "")),
  )[0];
}

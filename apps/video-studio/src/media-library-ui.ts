import type { Asset, Project } from "./model";

export type MediaView = "large" | "small" | "list";
export type MediaFilter = "all" | Asset["kind"];
export type MediaSort = "original" | "name" | "duration";
export interface MediaLibraryPreferences {
  view: MediaView;
  filter: MediaFilter;
  sort: MediaSort;
}
const key = "video-studio-media-library-view-v1";
export const defaultMediaLibraryPreferences: Readonly<MediaLibraryPreferences> = {
  view: "large",
  filter: "all",
  sort: "original",
};
export function readMediaLibraryPreferences(
  project: Pick<Project, "id" | "assets">,
): MediaLibraryPreferences {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null");
    return {
      view: ["large", "small", "list"].includes(value?.view) ? value.view : "large",
      // A saved type must never hide a different project or leave a restored library empty.
      filter:
        value?.filterProjectId === project.id &&
        project.assets.some((asset) => asset.kind === value.filter)
          ? value.filter
          : "all",
      sort: ["original", "name", "duration"].includes(value?.sort) ? value.sort : "original",
    };
  } catch {
    return { ...defaultMediaLibraryPreferences };
  }
}
export function saveMediaLibraryPreferences(value: MediaLibraryPreferences, projectId: string): void {
  try {
    localStorage.setItem(key, JSON.stringify({ ...value, filterProjectId: projectId }));
  } catch {
    /* This view remains usable when preference storage is unavailable. */
  }
}
export const mediaKindLabel = (kind: Asset["kind"]) =>
  ({ video: "视频", audio: "音频", image: "图片", demo: "示例" })[kind];

const searchKey = (value: string) => value.normalize("NFKC").toLocaleLowerCase();

export function mediaSearch(search: string) {
  const terms = searchKey(search).split(/\s+/u).filter(Boolean);
  return (asset: Pick<Asset, "name" | "kind" | "sourcePath">) => {
    if (!terms.length) return true;
    const text = searchKey(
      `${asset.name}\n${asset.sourcePath ?? ""}\n${asset.kind} ${mediaKindLabel(asset.kind)}`,
    );
    return terms.every((term) => text.includes(term));
  };
}

export function visibleMedia(
  assets: readonly Asset[],
  search: string,
  preferences: MediaLibraryPreferences,
): Asset[] {
  const matches = mediaSearch(search);
  const result = assets.filter(
    (asset) => (preferences.filter === "all" || asset.kind === preferences.filter) && matches(asset),
  );
  if (preferences.sort === "name")
    result.sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true }));
  if (preferences.sort === "duration") result.sort((a, b) => b.durationFrames - a.durationFrames);
  return result;
}

/** Only card surfaces own these keys. Nested buttons and checkboxes keep their native actions. */
export function handleMediaNavigation(event: KeyboardEvent, search: HTMLInputElement): boolean {
  const target = event.target;
  const panel = search.closest<HTMLElement>(".library-panel");
  if (!panel || !(target instanceof HTMLElement)) return false;
  if (target === search) {
    if (event.key !== "ArrowDown") return false;
    const first = panel.querySelector<HTMLElement>(".asset-list [data-asset]");
    if (!first) return false;
    event.preventDefault();
    first.focus();
    return true;
  }
  if (!target.matches(".asset-list [data-asset]") || !panel.contains(target)) return false;
  if (event.key === "Escape" || event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    if (event.repeat) return true;
    if (event.key === "Escape") search.focus();
    else if (event.key === "Enter") target.click();
    else {
      target.querySelector<HTMLInputElement>("[data-select-media]")?.click();
      // Selection can add a bar above the list and remount the focused card.
      if (document.activeElement?.matches(".asset-list [data-asset]"))
        document.activeElement.scrollIntoView({ block: "nearest" });
    }
    return true;
  }
  const key = event.key;
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(key))
    return false;
  const list = target.closest<HTMLElement>(".asset-list")!;
  let next = target;
  if (key === "Home") next = list.firstElementChild as HTMLElement;
  else if (key === "End") next = list.lastElementChild as HTMLElement;
  else {
    // Walk only the next row or viewport, even for projects with thousands of cards.
    const backwards = key === "ArrowLeft" || key === "ArrowUp" || key === "PageUp";
    let steps = 1;
    if (key !== "ArrowLeft" && key !== "ArrowRight") {
      const layout = getComputedStyle(list);
      if (layout.display === "grid") steps = layout.gridTemplateColumns.split(" ").length;
      if (key === "PageUp" || key === "PageDown") {
        const height = target.offsetHeight + (parseFloat(layout.rowGap) || 0);
        steps *= Math.max(1, Math.floor(panel.clientHeight / Math.max(1, height)));
      }
    }
    for (let i = 0; i < steps; i++) {
      const sibling = backwards ? next.previousElementSibling : next.nextElementSibling;
      if (!(sibling instanceof HTMLElement)) break;
      next = sibling;
    }
  }
  event.preventDefault();
  next.focus({ preventScroll: true });
  next.scrollIntoView({ block: "nearest" });
  return true;
}

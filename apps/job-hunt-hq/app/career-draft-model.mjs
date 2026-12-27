import { careerValueFingerprint } from "./career-library-model.mjs";

const FIELDS = {
  sources: ["id", "title", "provider", "externalId", "url", "author", "occurredAt", "fetchedAt", "excerpt", "contentHash", "localRef"],
  episodes: ["id", "title", "project", "repoId", "experienceId", "background", "problem", "myRole", "actions", "alternatives", "decision", "reason", "tradeoffs", "results", "retrospective", "tags", "sourceIds"],
  qa: ["id", "episodeId", "category", "question", "answer", "draftAnswer", "sourceIds"],
};

// Avoid a second copy of long source excerpts in the bounded local draft store.
export function careerDraftBase(kind, record) {
  if (!record?.id) return null;
  const base = {
    guard: careerValueFingerprint([kind, record.id, record.createdAt, record.connectionId, record.identityKey,
      record.status, record.confirmedAt, record.pendingRevision]),
  };
  for (const field of FIELDS[kind]) base[field] = careerValueFingerprint(record[field]);
  return base;
}

// Reconcile only editable fields against the exact record opened for editing.
// Changes to review state, a replaced ID or a missing baseline need manual review.
export function reconcileCareerDraft(draft, current) {
  const base = draft.base;
  const latest = careerDraftBase(draft.kind, current);
  if (!latest || draft.id !== current.id || draft.record.id !== current.id ||
      (base ? base.guard !== latest.guard : current.pendingRevision || current.status !== "draft"))
    return { blocked: true };
  const record = structuredClone(current);
  const conflicts = [];
  for (const field of FIELDS[draft.kind]) {
    if (field === "id" || field === "contentHash") continue;
    const local = careerValueFingerprint(draft.record[field]);
    if (local === base?.[field] || local === latest[field]) continue;
    // Older drafts have no comparison markers. Never infer which side changed.
    if (!base || base[field] !== latest[field]) conflicts.push(field);
    record[field] = draft.record[field];
    if (field === "excerpt") delete record.contentHash;
  }
  return { record, conflicts, base: latest };
}

// A project-local editing buffer, never a source of confirmed facts. Preserve
// complete text within the editor's limits rather than compacting prose.
export function normalizeCareerDraft(value) {
  if (!value || typeof value !== "object" || !Object.hasOwn(FIELDS, value.kind) || !value.record || typeof value.record !== "object") return null;
  const record = {};
  for (const field of FIELDS[value.kind]) {
    const item = value.record[field];
    if (typeof item === "string") record[field] = item.slice(0, 16000);
    else if (Array.isArray(item)) record[field] = item.filter(entry => typeof entry === "string").slice(0, 40).map(entry => entry.slice(0, 1000));
  }
  record.status = "draft";
  const id = String(value.id || "").slice(0, 100);
  const keys = ["guard", ...FIELDS[value.kind]];
  const base = id && keys.every(key => typeof value.base?.[key] === "string" && /^[0-9a-f]{16}$/.test(value.base[key]))
    ? Object.fromEntries(keys.map(key => [key, value.base[key]])) : null;
  return { kind: value.kind, id, record, dirty: value.dirty === true, updatedAt: String(value.updatedAt || "").slice(0, 80), ...(base ? { base } : {}) };
}

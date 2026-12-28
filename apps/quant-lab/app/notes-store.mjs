import {
  NOTES_PATH,
  createEmptyNotes,
  createNote,
  parseNotes,
  serializeNotes,
} from "./notes.mjs";

function checkEpoch(expectedEpoch, currentEpoch) {
  if (typeof currentEpoch === "function" && currentEpoch() !== expectedEpoch) {
    throw new Error("workspace epoch changed; operation cancelled");
  }
}

export class NotesStoreConflictError extends Error {
  constructor(message, draft, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = "NotesStoreConflictError";
    this.frozen = true;
    this.draft = structuredClone(draft ?? null);
  }
}

async function readRaw(hostCall, epoch, previousFile) {
  checkEpoch(epoch.expectedEpoch, epoch.currentEpoch);
  const listing = await hostCall("workspace.list", { path: "portfolio" });
  checkEpoch(epoch.expectedEpoch, epoch.currentEpoch);
  if (!listing || !Array.isArray(listing.entries) || listing.truncated) {
    throw new Error("portfolio listing is invalid or truncated");
  }
  const entry = listing.entries.find((item) => item?.path === NOTES_PATH || item?.name === "journal.json");
  if (!entry) return { exists: false, content: null, modifiedAt: null, revision: null };
  if (entry.kind !== "file") throw Object.assign(new Error("A regular journal file is required"), { code: "INVALID_PATH" });
  // Only a visibility check supplies a verified file. Manual reloads and
  // pre-write conflict checks always read the file, regardless of revision.
  if (entry.revision != null && entry.revision === previousFile?.revision) return previousFile;
  const result = await hostCall("workspace.readText", { path: NOTES_PATH });
  checkEpoch(epoch.expectedEpoch, epoch.currentEpoch);
  if (!result || typeof result.content !== "string") throw new Error("workspace.readText returned invalid notes content");
  return { exists: true, content: result.content, modifiedAt: result.modifiedAt ?? null, revision: result.revision ?? null };
}

export async function loadNotes(hostCall, { expectedEpoch, currentEpoch, previous } = {}) {
  const file = await readRaw(hostCall, { expectedEpoch, currentEpoch }, previous?.file);
  if (previous?.document && file.content === previous.file?.content) return { file, document: previous.document };
  return { file, document: file.exists ? parseNotes(file.content) : null };
}

function sameFile(base, current) {
  if (!base || base.exists !== current.exists) return false;
  if (!base.exists) return true;
  if (base.revision != null && current.revision != null && base.revision !== current.revision) return false;
  if (base.modifiedAt != null && current.modifiedAt != null && base.modifiedAt !== current.modifiedAt) return false;
  return base.content === current.content;
}

function nextId(document, now, copiedFrom) {
  const stem = `note-${new Date(now).toISOString().replace(/[-:.TZ]/gu, "").slice(0, 14)}`;
  // The original can disappear within the same second a draft is saved as a copy.
  const taken = new Set(document.entries.map(entry => entry.id));
  if (copiedFrom) taken.add(copiedFrom);
  if (!taken.has(stem)) return stem;
  let suffix = 2;
  while (taken.has(`${stem}-${suffix}`)) suffix += 1;
  return `${stem}-${suffix}`;
}

function applyChange(document, change, now) {
  const next = structuredClone(document);
  let note = null;
  if (change.type === "create") {
    note = createNote(change.draft, { id: nextId(next, now, change.copiedFrom), now });
    if (next.entries.some((entry) => entry.id === note.id)) throw new Error("duplicate note id");
    next.entries.push(note);
  } else {
    const index = next.entries.findIndex((entry) => entry.id === change.id);
    if (index < 0) throw new NotesStoreConflictError("note disappeared; draft frozen", change.draft ?? change);
    const existing = next.entries[index];
    if (existing.revision !== change.expectedRevision) throw new NotesStoreConflictError("note revision changed; draft frozen", change.draft ?? change);
    if (change.type === "update") {
      note = createNote(change.draft, { id: existing.id, createdAt: existing.createdAt, now, revision: existing.revision + 1 });
      next.entries[index] = note;
    } else if (change.type === "delete") {
      next.entries.splice(index, 1);
    } else {
      throw new Error("unsupported note operation");
    }
  }
  next.updatedAt = new Date(now).toISOString();
  return { document: parseNotes(serializeNotes(next)), note };
}

export async function commitNoteChange(
  hostCall,
  change,
  { baseFile, expectedEpoch, currentEpoch, now = new Date().toISOString() } = {},
) {
  if (!change || typeof change !== "object") throw new Error("note change is required");
  const epoch = { expectedEpoch, currentEpoch };
  const current = await readRaw(hostCall, epoch);
  if (!sameFile(baseFile, current)) {
    throw new NotesStoreConflictError("portfolio/journal.json changed; draft frozen", change.draft ?? change);
  }
  let prior;
  try {
    prior = current.exists ? parseNotes(current.content) : createEmptyNotes(now);
  } catch (error) {
    throw new NotesStoreConflictError("portfolio/journal.json is invalid; draft frozen", change.draft ?? change, error);
  }
  const applied = applyChange(prior, change, now);
  const content = serializeNotes(applied.document);
  checkEpoch(expectedEpoch, currentEpoch);
  let result;
  try {
    result = await hostCall("workspace.writeText", {
      path: NOTES_PATH,
      content,
      expectedModifiedAt: current.exists ? current.modifiedAt : null,
      ...(current.exists && current.revision != null ? { expectedRevision: current.revision } : {}),
    });
  } catch (error) {
    throw new NotesStoreConflictError(error instanceof Error ? error.message : "notes write conflict", change.draft ?? change, error);
  }
  checkEpoch(expectedEpoch, currentEpoch);
  const reread = await hostCall("workspace.readText", { path: NOTES_PATH });
  checkEpoch(expectedEpoch, currentEpoch);
  if (!reread || reread.content !== content) {
    throw new NotesStoreConflictError("notes write verification failed; draft frozen", change.draft ?? change);
  }
  const document = parseNotes(reread.content);
  return {
    document,
    note: applied.note,
    file: {
      exists: true,
      content: reread.content,
      modifiedAt: reread.modifiedAt ?? result?.modifiedAt ?? null,
      revision: reread.revision ?? result?.revision ?? null,
    },
  };
}

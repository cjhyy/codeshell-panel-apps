import { NotesValidationError, buildDecisionFacts, buildReviewTimeline, isNoteId, resolveNoteLinks } from "../notes.mjs";
import { NotesStoreConflictError, commitNoteChange, loadNotes } from "../notes-store.mjs";
import { readNoteReferences } from "./notes-references.mjs";

function appendText(parent, tag, text, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = String(text ?? "");
  parent.append(node);
  return node;
}

function linkLabel(link) {
  if (link.type === "instrument") return `标的 ${link.symbol} · ${link.market === "cn" ? "A 股" : "美股"}`;
  if (link.type === "transaction") return `交易 ${link.transactionId}`;
  if (link.type === "news") return `资讯 ${link.newsItemId}`;
  return `规则 ${link.ruleId} · 数据时点 ${link.evidenceAsOf}`;
}

const LINK_STATUS_LABELS = {
  current: "关联有效",
  changed: "关联内容有更新",
  orphan: "原关联已不存在",
  unavailable: "关联暂不可核对",
};

const TIMELINE_TYPE_LABELS = {
  note: "笔记",
  transaction: "交易",
  news: "资讯",
  rule: "规则",
  holding: "持仓快照",
};

function sourceLabel(source) {
  const value = String(source ?? "");
  if (value.includes("journal.json")) return "本地笔记";
  if (value.includes("transactions.json")) return "交易记录";
  if (value.includes("holdings.json")) return "持仓快照";
  if (value.includes("news/feed.json")) return "资讯信息流";
  if (value.includes("portfolio-rules")) return "持仓规则";
  return value || "未知";
}

function noteReadFailure(error) {
  if (error instanceof NotesValidationError) return error.message;
  // Host diagnostics can include absolute paths or fragments of the file.
  if (error?.code === "EACCES" || error?.code === "EPERM") return "请检查项目读取权限后重新读取。";
  if (error?.code === "INVALID_PATH") return "请确认笔记路径指向普通文件后重新读取。";
  return "请检查项目目录和笔记文件后重新读取。";
}

function recordSummary(item, ctx) {
  if (item.type === "note") return `${item.record.title} · ${item.record.body}`.slice(0, 300);
  if (item.type === "transaction") {
    const instrument = (ctx.ledger?.instruments ?? []).find((entry) => entry.id === item.record.instrumentId);
    const type = item.record.type === "buy" ? "买入" : item.record.type === "sell" ? "卖出" : "交易";
    return `${type} · ${instrument?.symbol ?? item.record.instrumentId ?? item.record.currency ?? "—"} · ${item.record.id}`;
  }
  if (item.type === "news") return `外部资讯标题 · ${item.record.title ?? "—"}`;
  if (item.type === "rule") return `${item.record.condition ?? item.record.name ?? item.record.id} · 当前结果 ${JSON.stringify(item.record.actual ?? null)}`;
  return `持仓快照 · ${(item.record.positionsByAccount ?? []).length} 个持仓`;
}

export function createNotesController({
  hostCall,
  root,
  commandStatus,
  currentEpoch,
  context,
  now = () => new Date(),
  onChange = () => {},
  resolveAShare = () => ({ ok: false }),
}) {
  const byId = (id) => root.querySelector(`#${id}`);
  const elements = {
    live: byId("notes-live"), newButton: byId("notes-new"), form: byId("notes-form"), editId: byId("notes-edit-id"),
    reload: byId("notes-reload"), editStatus: byId("notes-edit-status"), filterId: byId("notes-filter-id"),
    title: byId("notes-title"), body: byId("notes-body"), tags: byId("notes-tags"), draftLinks: byId("notes-draft-links"),
    error: byId("notes-form-error"), save: byId("notes-save"), cancel: byId("notes-cancel"), count: byId("notes-count"),
    empty: byId("notes-empty"), list: byId("notes-list"), timeline: byId("notes-timeline"),
    filterInstrument: byId("notes-filter-instrument"), filterTag: byId("notes-filter-tag"), filterLink: byId("notes-filter-link"),
  };
  const state = { file: null, document: null, draftLinks: [], saving: false, loading: false, readError: null };
  let active = false, resumePending = false;
  let originalNote = null;
  let originalDraft = "";
  let composition = null;
  const composingDraft = () => composition?.control.form === elements.form;
  const compositionHint = "请先确认或取消输入法候选字，再保存笔记。";
  let referenceAbort = new AbortController();
  let referenceRead = null, referenceBase = {};
  const sourceContext = () => {
    const live = context?.() ?? {};
    const references = referenceRead?.context ?? {};
    const result = { ...live, unavailableSources: { ...live.unavailableSources, ...references.unavailableSources } };
    for (const key of ["ledger", "news"]) {
      // A later loaded/edited module may supply a newer local value. Until
      // then, the Notes read is authoritative, including a confirmed absence.
      const available = live.unavailableSources?.[key] === false ||
        (live.unavailableSources?.[key] !== true && live[key] != null);
      if (live[key] !== referenceBase[key] && available) delete result.unavailableSources[key];
      else if (references.unavailableSources?.[key]) result[key] = null;
      else if (Object.hasOwn(references, key)) { result[key] = references[key]; delete result.unavailableSources[key]; }
    }
    return result;
  };
  const setLive = (text, tone = "idle") => { elements.live.textContent = text; elements.live.dataset.tone = tone; };
  const setError = (text = "") => { elements.error.textContent = text; };

  function facts() {
    if (state.readError || !state.document) return { status: "unavailable", reason: state.readError ? "notes-read-failed" : "notes-not-created", source: "portfolio/journal.json" };
    const ctx = sourceContext();
    if (ctx.unavailableSources?.ledger) return { status: "unavailable", reason: "ledger-not-available", source: "portfolio/transactions.json" };
    return buildDecisionFacts(state.document.entries, ctx.ledger?.transactions ?? [], now());
  }

  function renderDraftLinks() {
    elements.draftLinks.replaceChildren();
    if (!state.draftLinks.length) appendText(elements.draftLinks, "span", "无关联；可从持仓、交易、资讯或规则卡预填。", "notes-link-empty");
    for (const link of state.draftLinks) {
      const chip = document.createElement("span");
      chip.className = "notes-link-chip";
      if (link.type === "news") chip.title = `资讯指纹 ${link.fingerprint}`;
      appendText(chip, "span", linkLabel(link));
      const remove = appendText(chip, "button", "移除");
      remove.type = "button";
      remove.setAttribute("aria-label", `移除关联 ${linkLabel(link)}`);
      remove.addEventListener("click", () => {
        if (state.saving) return;
        const target = JSON.stringify(link);
        state.draftLinks = state.draftLinks.filter((item) => JSON.stringify(item) !== target);
        renderDraftLinks();
      });
      elements.draftLinks.append(chip);
    }
  }

  function editTarget() {
    if (!originalNote) return null;
    return state.document?.entries.find(note => note.id === originalNote.id);
  }

  function renderEditor() {
    const current = editTarget();
    const changed = originalNote && originalNote.fingerprint !== current?.fingerprint;
    elements.editStatus.hidden = !originalNote;
    elements.editStatus.dataset.tone = changed ? "warning" : "idle";
    elements.editStatus.textContent = !originalNote ? ""
      : !current ? `原笔记 ID ${originalNote.id} 已不存在。草稿已保留，可另存为新笔记。`
      : changed ? `笔记 ID ${current.id} 已于 ${current.updatedAt} 更改。项目中的标题为「${current.title}」。当前草稿已保留。`
      : `编辑笔记 ID ${current.id} · 更新于 ${current.updatedAt}`;
    elements.save.textContent = !changed ? "确认保存" : current ? "用草稿覆盖" : "另存为新笔记";
  }

  function renderBusy() {
    elements.reload.disabled = state.loading || state.saving;
    elements.save.disabled = state.loading || state.saving || Boolean(state.readError);
    for (const control of [elements.title, elements.body, elements.tags, elements.cancel, elements.newButton])
      control.disabled = state.saving;
    if (commandStatus) {
      const hint = state.loading || state.saving ? ""
        : state.readError ? "面板读取失败，条数未知。请检查文件格式和读取权限后重新读取。"
        : state.file?.exists === false ? "缺少笔记文件时返回 FILE_NOT_FOUND，查询不会创建文件。新项目可在「笔记」保存第一条后再查。"
        : state.document?.entries.length === 0 ? "面板上次读取的是空笔记本。此时查询成功，返回 total=0。"
        : "";
      commandStatus.textContent = hint;
      commandStatus.hidden = !hint;
    }
  }

  function canDiscardDraft() {
    return elements.form.hidden || originalDraft === JSON.stringify(draft()) ||
      window.confirm("当前草稿尚未保存，确认放弃？");
  }

  function openForm(link = null, note = null) {
    if (state.saving || !canDiscardDraft()) return;
    originalNote = note;
    elements.form.hidden = false;
    elements.editId.value = note?.id ?? "";
    elements.title.value = note?.title ?? "";
    elements.body.value = note?.body ?? "";
    elements.tags.value = note?.tags.join(", ") ?? "";
    state.draftLinks = note ? structuredClone(note.links) : link ? [structuredClone(link)] : [];
    originalDraft = JSON.stringify(draft());
    renderEditor();
    setError();
    renderDraftLinks();
    queueMicrotask(() => elements.title.focus());
  }

  function closeForm() {
    if (composingDraft()) composition = null;
    originalNote = null;
    originalDraft = "";
    elements.form.hidden = true;
    elements.editId.value = elements.title.value = elements.body.value = elements.tags.value = "";
    state.draftLinks = [];
    elements.draftLinks.replaceChildren();
    renderEditor();
    setError();
  }

  function filterText(control) {
    return (composition?.control === control ? composition.value : control.value).trim();
  }

  function noteIdFilter() {
    // Validate the entire paste. A maxlength would truncate a longer value to a real ID.
    let value = filterText(elements.filterId);
    if (!value) return "";
    if (value.startsWith('"')) {
      try { value = JSON.parse(value); }
      catch { return null; }
    }
    return isNoteId(value) ? value : null;
  }

  function filteredEntries(id) {
    if (id === null) return [];
    const instrumentInput = filterText(elements.filterInstrument);
    const instrument = instrumentInput.toLocaleUpperCase("zh-CN");
    const resolved = resolveAShare(instrumentInput);
    const resolvedSymbol = resolved?.ok ? resolved.symbol : "";
    const ledgerInstruments = sourceContext().ledger?.instruments ?? [];
    const matchesInstrument = (note) => note.links.some((link) => {
      if (link.type !== "instrument") return false;
      const current = ledgerInstruments.find((item) => item.symbol === link.symbol);
      return [link.symbol, current?.name, current?.id]
        .filter(Boolean)
        .some((value) => {
          const normalized = String(value).toLocaleUpperCase("zh-CN");
          return normalized.includes(instrument) || (resolvedSymbol && normalized === resolvedSymbol);
        });
    });
    const tag = filterText(elements.filterTag);
    const type = elements.filterLink.value;
    return (state.document?.entries ?? []).filter((note) =>
      (!id || note.id === id) &&
      (!instrument || matchesInstrument(note)) &&
      (!tag || note.tags.includes(tag)) &&
      (type === "all" || note.links.some((link) => link.type === type)));
  }

  function renderList() {
    const focused = document.activeElement;
    const focusedId = focused?.closest?.("#notes-list .note-card")?.dataset.noteId;
    let restoreFocus;
    elements.list.replaceChildren();
    if (!state.document && state.readError) {
      elements.count.textContent = "暂不可用";
      elements.empty.hidden = false;
      elements.empty.textContent = "未能读取当前项目的笔记。请点「重新读取」后再查找。";
      return;
    }
    const id = noteIdFilter();
    const entries = filteredEntries(id).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.id.localeCompare(b.id));
    const completeness = state.document ? facts() : null;
    elements.count.textContent = completeness?.status === "available"
      ? `${entries.length} 条 · ${completeness.linkedTransactions} 笔交易有笔记 / ${completeness.unlinkedTransactions} 笔无关联笔记`
      : `${entries.length} 条${completeness ? " · 交易关联待核对" : ""}`;
    elements.empty.hidden = entries.length > 0;
    elements.empty.textContent = id === null
      ? "笔记 ID 格式无效。请粘贴完整 ID 或 JSON 中带双引号的 ID，不含标题或其他字段。"
      : state.document?.entries.length
        ? "没有匹配的笔记。请核对完整 ID 和其他筛选条件，或重新读取项目笔记。"
        : "尚无笔记。点击「新建笔记」开始记录。";
    for (const note of entries) {
      const resolved = resolveNoteLinks(note, sourceContext());
      const card = document.createElement("article");
      card.className = "note-card";
      card.dataset.noteId = note.id;
      card.dataset.linkState = resolved.status;
      const header = document.createElement("header");
      const identity = document.createElement("div");
      appendText(identity, "h3", note.title);
      appendText(identity, "small", `ID ${note.id}`, "note-id");
      const updated = appendText(identity, "small", `更新于 ${note.updatedAt}`);
      updated.title = `笔记标识 ${note.id} · 版本 ${note.revision}`;
      header.append(identity);
      appendText(header, "span", LINK_STATUS_LABELS[resolved.status] ?? resolved.status, "note-link-state");
      card.append(header);
      appendText(card, "pre", note.body, "note-body");
      const tags = document.createElement("div");
      for (const tag of note.tags) appendText(tags, "span", `#${tag}`, "note-tag");
      card.append(tags);
      const linkList = document.createElement("div");
      linkList.className = "notes-link-list";
      for (const item of resolved.links) {
        let comparison = "";
        if (item.link.type === "news") comparison = item.status === "changed" ? " · 已保存内容与当前内容不同" : "";
        else if (item.link.type === "rule") comparison = ` · 当前数据时点 ${item.current?.asOf ?? "未找到"}`;
        else if (item.link.type === "instrument") comparison = ` · 当前 ${item.current ? `${item.current.symbol} / ${item.current.name ?? item.current.id}` : "未找到"}`;
        else comparison = ` · 当前 ${item.current ? `${item.current.type ?? "交易"} / ${item.current.id}` : "未找到"}`;
        const resolvedLink = appendText(
          linkList,
          "span",
          `${LINK_STATUS_LABELS[item.status] ?? item.status} · ${linkLabel(item.link)}${comparison}`,
          "notes-resolved-link",
        );
        if (item.link.type === "news") {
          resolvedLink.title = `保存指纹 ${item.link.fingerprint} · 当前指纹 ${item.current?.fingerprint ?? "missing"}`;
        }
      }
      card.append(linkList);
      const actions = document.createElement("div");
      actions.className = "note-actions";
      const edit = appendText(actions, "button", "编辑", "ghost-button");
      edit.type = "button";
      edit.dataset.noteAction = "edit";
      edit.addEventListener("click", () => openForm(null, note));
      const remove = appendText(actions, "button", "删除", "ghost-button");
      remove.type = "button";
      remove.dataset.noteAction = "delete";
      if (focusedId === note.id)
        restoreFocus = [edit, remove].find(button => button.dataset.noteAction === focused.dataset.noteAction);
      remove.addEventListener("click", () => void removeNote(note));
      card.append(actions);
      elements.list.append(card);
    }
    // Restore the action by note ID, never by the row's old position.
    if (active && focusedId && focused.dataset.noteAction) (restoreFocus ?? elements.filterId).focus();
  }

  function renderTimeline() {
    elements.timeline.replaceChildren();
    const ctx = sourceContext();
    const timeline = buildReviewTimeline({ notes: state.document?.entries ?? [], ...ctx });
    if (!timeline.length) {
      appendText(elements.timeline, "p", "暂无可陈列的时间线记录。", "portfolio-empty-line");
      return;
    }
    for (const item of timeline) {
      const row = document.createElement("article");
      row.className = "notes-timeline-item";
      row.dataset.type = item.type;
      row.dataset.linkState = item.currentStatus;
      appendText(row, "b", `${TIMELINE_TYPE_LABELS[item.type] ?? item.type} · ${item.id}`);
      appendText(row, "p", `当时记录 · ${recordSummary(item, ctx)}`);
      const source = appendText(
        row,
        "span",
        `时间 ${item.occurredAt ?? "未知"} · 来源 ${sourceLabel(item.source)}`,
      );
      source.title = String(item.source ?? "");
      appendText(row, "span", `当前状态 ${LINK_STATUS_LABELS[item.currentStatus] ?? item.currentStatus} · 关联笔记 ${item.noteIds.length}`);
      elements.timeline.append(row);
    }
  }

  function render() { renderList(); renderTimeline(); renderEditor(); }

  function draft() {
    const tags = elements.tags.value.split(/[,，]/u).map((item) => item.trim()).filter(Boolean);
    return { title: elements.title.value, body: elements.body.value, tags: [...new Set(tags)], links: structuredClone(state.draftLinks) };
  }

  async function save(event) {
    event.preventDefault();
    if (state.saving || state.loading || state.readError || composingDraft()) return;
    const existing = editTarget();
    if (originalNote && !existing && !window.confirm(`原笔记 ${originalNote.id} 已不存在。要将草稿另存为新 ID 的笔记吗？`)) return;
    if (existing && existing.fingerprint !== originalNote.fingerprint &&
        !window.confirm(`确认覆盖笔记 ${existing.id}「${existing.title}」的最新标题、正文、标签和关联？`)) return;
    state.saving = true;
    renderBusy();
    const expectedEpoch = currentEpoch();
    const value = draft();
    try {
      const change = existing
        ? { type: "update", id: existing.id, expectedRevision: existing.revision, draft: value }
        : { type: "create", copiedFrom: originalNote?.id, draft: value };
      const result = await commitNoteChange(hostCall, change, { baseFile: state.file, expectedEpoch, currentEpoch, now: now().toISOString() });
      if (currentEpoch() !== expectedEpoch) return;
      state.file = result.file;
      state.document = result.document;
      state.readError = null;
      if (!existing && elements.filterId.value.trim()) elements.filterId.value = result.note.id;
      closeForm();
      render();
      setLive(`笔记已保存并重新读取核对。ID ${result.note.id}`, "success");
      onChange(facts());
    } catch (error) {
      if (currentEpoch() !== expectedEpoch) return;
      if (error instanceof NotesStoreConflictError) {
        // Re-sync the file baseline so the user's next explicit confirmation can succeed;
        // the form and draft links stay untouched, nothing is written here.
        const resynced = await load(expectedEpoch, { refresh: true });
        if (currentEpoch() !== expectedEpoch) return;
        setError(
          `冲突：草稿已冻结并保留。${error.message}${
            resynced ? " 已重新读取最新文件并刷新列表，请核对后再保存。" : " 重新读取失败，请稍后点击「重新读取」。"
          }`,
        );
      } else {
        setError(`保存失败：${error instanceof Error ? error.message : "未知错误"}`);
      }
      elements.error.focus();
    } finally {
      if (currentEpoch() === expectedEpoch) {
        state.saving = false;
        renderBusy();
        if (elements.form.hidden) elements.newButton.focus();
        resumeIfIdle();
      }
    }
  }

  async function removeNote(note) {
    if (state.saving || state.loading || state.readError) return;
    if (!window.confirm(`确认删除笔记 ${note.id}「${note.title}」？关联对象不会被删除。`)) return;
    state.saving = true;
    renderBusy();
    const expectedEpoch = currentEpoch();
    try {
      const result = await commitNoteChange(hostCall, { type: "delete", id: note.id, expectedRevision: note.revision }, { baseFile: state.file, expectedEpoch, currentEpoch, now: now().toISOString() });
      if (currentEpoch() !== expectedEpoch) return;
      state.file = result.file;
      state.document = result.document;
      render();
      setLive("笔记已删除；关联对象未级联删除。", "success");
      onChange(facts());
    } catch (error) {
      if (currentEpoch() === expectedEpoch)
        setLive(error instanceof NotesStoreConflictError ? "删除冲突，请重新读取后核对。" : error.message, "error");
    } finally {
      if (currentEpoch() === expectedEpoch) {
        state.saving = false;
        renderBusy();
        resumeIfIdle();
      }
    }
  }

  function resumeIfIdle() {
    if (!active || !resumePending || state.loading || state.saving) return;
    resumePending = false;
    void load(currentEpoch(), { refresh: true, resumed: true });
  }

  function setActive(next) {
    if (active === next) return;
    active = next;
    // Bootstrap owns the first read. A visible edge during a read or save
    // requests a single follow-up without racing that operation.
    if (active && (state.file || state.readError || state.loading)) {
      resumePending = true;
      resumeIfIdle();
    }
  }

  async function load(expectedEpoch = currentEpoch(), { refresh = false, resumed = false } = {}) {
    if (!refresh) reset();
    // Disabling a focused control removes focus in Chromium. Restore only
    // the same action if the user has not moved elsewhere during this read.
    const action = resumed && [elements.reload, elements.save].includes(document.activeElement)
      ? document.activeElement : null;
    const caption = action?.textContent;
    state.loading = true;
    renderBusy();
    const signal = referenceAbort.signal;
    const stale = () => expectedEpoch !== currentEpoch() || signal.aborted || (resumed && (!active || resumePending));
    const base = context?.() ?? {};
    if (!resumed) setLive("正在读取本地笔记…");
    try {
      const previous = resumed && !state.readError ? { file: state.file, document: state.document } : null;
      const result = await loadNotes(hostCall, { expectedEpoch, currentEpoch, previous });
      if (stale()) return;
      const unchanged = previous && result.file.content === previous.file?.content;
      const linked = await readNoteReferences(result.document?.entries ?? [], {
        hostCall, expectedEpoch, currentEpoch, signal, previous: unchanged ? referenceRead : null,
      });
      if (stale()) return;
      state.file = result.file;
      referenceRead = linked;
      if (unchanged && !linked.changed) return true;
      referenceBase = base;
      state.document = result.document;
      state.readError = null;
      setError();
      setLive(
        result.document
          ? `已读取 ${result.document.entries.length} 条笔记。${linked.errors.length ? `部分关联暂不可核对：${linked.errors.map(sourceLabel).join("、")}` : ""}`
          : "还没有笔记；保存第一条后会在当前项目建立本地笔记文件。",
        linked.errors.length ? "warning" : "idle",
      );
      render();
      onChange(facts());
      return true;
    } catch (error) {
      if (stale()) return;
      state.readError = noteReadFailure(error);
      if (!state.document) renderList();
      setLive(`笔记读取失败，已暂停保存。${state.document ? "列表仍显示上次读取的内容。" : ""}${state.readError}`, "error");
      onChange(facts());
      return false;
    } finally {
      if (expectedEpoch === currentEpoch() && !signal.aborted) {
        state.loading = false;
        renderBusy();
        if (active && action && !action.disabled && action.textContent === caption && document.activeElement === document.body)
          action.focus({ preventScroll: true });
        resumeIfIdle();
      }
    }
  }

  function reset() {
    resumePending = false;
    composition = null;
    referenceAbort.abort(); referenceAbort = new AbortController();
    referenceRead = null; referenceBase = {};
    state.file = null;
    state.document = null;
    state.draftLinks = [];
    state.saving = false;
    state.loading = false;
    state.readError = null;
    closeForm();
    renderBusy();
    elements.filterId.value = "";
    elements.filterTag.value = "";
    elements.filterInstrument.value = "";
    elements.filterLink.value = "all";
    elements.list.replaceChildren();
    elements.timeline.replaceChildren();
    elements.count.textContent = "";
    elements.empty.hidden = true;
    setLive("");
  }

  elements.newButton.addEventListener("click", () => openForm());
  elements.reload.addEventListener("click", () => void load(currentEpoch(), { refresh: true }));
  elements.cancel.addEventListener("click", () => {
    if (!canDiscardDraft()) return;
    const id = originalNote?.id;
    closeForm();
    if (!active) return;
    // The original button may have moved or disappeared during a visible check.
    const target = id
      ? elements.list.querySelector(`[data-note-id="${CSS.escape(id)}"] [data-note-action="edit"]`)
      : elements.newButton;
    (target ?? elements.filterId).focus();
  });
  // A pointer press otherwise blurs the editor and commits unfinished pinyin
  // before the submit handler can see that the candidate is still pending.
  elements.save.addEventListener("pointerdown", event => {
    if (!composingDraft()) return;
    event.preventDefault();
    if (!elements.error.textContent) setError(compositionHint);
  });
  elements.form.addEventListener("submit", (event) => void save(event));
  const textFilters = [elements.filterId, elements.filterInstrument, elements.filterTag];
  for (const control of [elements.title, elements.body, elements.tags, ...textFilters]) {
    control.addEventListener("compositionstart", () => {
      composition = {
        control, value: control.value,
        start: control.selectionStart, end: control.selectionEnd, direction: control.selectionDirection,
      };
    });
    control.addEventListener("keydown", event => {
      // IME confirmation can arrive as Process/229 just after compositionend.
      if (composition?.control !== control && !event.isComposing && event.keyCode !== 229) return;
      if (event.key === "Enter" || event.key === "Escape" || ["Enter", "NumpadEnter", "Escape"].includes(event.code))
        event.preventDefault();
    });
    control.addEventListener("compositionend", event => {
      if (composition?.control !== control) return;
      const { value, start, end, direction } = composition;
      composition = null;
      if (elements.error.textContent === compositionHint) setError();
      // Chromium may delete the selected text on cancellation. Restore only
      // that exact deletion, never overwrite an unrelated change to the draft.
      if (!event.data && start !== end && control.value === value.slice(0, start) + value.slice(end)) {
        control.value = value;
        control.setSelectionRange(start, end, direction);
      }
      if (textFilters.includes(control) && control.value !== value) renderList();
    });
  }
  for (const control of [...textFilters, elements.filterLink]) {
    control.addEventListener("input", event => {
      if (!event.isComposing && composition?.control !== control) renderList();
    });
  }
  return { load, reset, render, facts, setActive, prefill(link) { openForm(link); }, state };
}

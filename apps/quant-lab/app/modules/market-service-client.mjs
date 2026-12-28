import { isQuoteV2 } from "../quote-contract.mjs";

export const QUOTE_READ_FORMATS = new Set(["quant.quotes/2"]);
export const QUOTE_WRITE_FORMATS = new Set(["quant.quotes/2"]);
const NAME = "market-feed";
const KEY = "quant.quotes.v2";
const REQUIRED = ["get", "read", "attach", "detach", "configure", "setDesired", "control"];
const id = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
export function supportsMarketService(context) {
  return context?.capabilities?.services?.version === 1 && Array.isArray(context.availableMethods) &&
    REQUIRED.every(name => context.availableMethods.includes(`services.${name}`));
}
function documentValue(value) {
  if (!value || !QUOTE_READ_FORMATS.has(value.format) || !value.items || typeof value.items !== "object" || Array.isArray(value.items))
    throw new Error("行情快照格式不受支持，请更新面板；已停止写入");
  return value;
}
export function quoteDisplayValue(quote) {
  if (!quote) return quote;
  const { fetchedAt, ...display } = quote;
  return display;
}
function quotesFrom(value, symbols) {
  const expected = new Set(symbols.map(item => `${item.market}:${item.symbol}`));
  return new Map(Object.entries(documentValue(value).items)
    .filter(([key, quote]) => expected.has(key) && isQuoteV2(quote) && key === `${quote.market}:${quote.symbol}`)
    .map(([, quote]) => [quote.symbol, quote]));
}
function casValue(value) {
  documentValue(value);
  if (![value.generation, value.commit, value.seq].every(number => Number.isSafeInteger(number) && number >= 0) ||
    !["active", "stopped", "migrated"].includes(value.control?.state) ||
    (value.control.stopRequestKey !== null && (typeof value.control.stopRequestKey !== "string" || value.control.stopRequestKey.length > 256)) ||
    (value.control.migratedTo !== null && (typeof value.control.migratedTo !== "string" || value.control.migratedTo.length > 256)) ||
    Object.keys(value.control).some(key => !["state", "stopRequestKey", "migratedTo"].includes(key)) ||
    Object.keys(value).some(key => !["format", "generation", "commit", "seq", "control", "holder", "round", "items"].includes(key)) ||
    (value.holder !== null && (!value.holder || typeof value.holder.instanceId !== "string" || !value.holder.instanceId.length || value.holder.instanceId.length > 128 || !Number.isSafeInteger(value.holder.leaseUntil) || value.holder.leaseUntil < 0 || Object.keys(value.holder).some(key => !["instanceId", "leaseUntil"].includes(key)))))
    throw new Error("共享行情控制记录无效；已保留记录并停止写入");
  return value;
}
const empty = () => ({ format: "quant.quotes/2", generation: 0, commit: 0, seq: 0,
  control: { state: "active", stopRequestKey: null, migratedTo: null }, holder: null,
  round: null, items: {} });

// Ownership, stop tombstones, sequence and payload share ONE CAS record. Every
// publish uses the exact revision returned by acquisition, never a fresh read.
export function createQuoteCasStore({ hostCall, instanceId = id(), now = Date.now, leaseMs = 70_000, hooks = {} }) {
  let owned = null;
  async function read() {
    const snapshot = await hostCall("storage.getSnapshot", { key: KEY });
    if (!snapshot || typeof snapshot.exists !== "boolean" || (snapshot.exists ? typeof snapshot.revision !== "string" : snapshot.revision !== null || snapshot.value !== null)) throw new Error("共享行情存储回执无效");
    if (snapshot.exists) casValue(snapshot.value);
    return snapshot;
  }
  async function commit(previous, value) {
    casValue(value);
    if (!QUOTE_WRITE_FORMATS.has(value.format)) throw new Error("行情格式只读");
    if (new TextEncoder().encode(JSON.stringify(value)).length > 65_536) throw new Error("共享行情快照超过 64KB 配额；请减少过渡模式订阅或更新 CodeShell");
    let result;
    try { result = await hostCall("storage.compareAndSet", { key: KEY, expectedRevision: previous.revision, value }); }
    catch (error) {
      const actual = await read();
      if (JSON.stringify(actual?.value) === JSON.stringify(value)) return actual;
      throw error;
    }
    if (result?.updated !== true) { owned = null; return null; }
    return result.snapshot;
  }
  return {
    read,
    async acquire() {
      const previous = await read();
      const value = previous.exists ? previous.value : empty();
      if (value.control.state !== "active" || (value.holder && value.holder.instanceId !== instanceId && value.holder.leaseUntil > now())) return null;
      const next = { ...value, commit: value.commit + 1,
        generation: value.generation + (value.holder?.instanceId === instanceId ? 0 : 1),
        holder: { instanceId, leaseUntil: now() + leaseMs } };
      owned = await commit(previous, next);
      return owned;
    },
    async publish(packet) {
      if (!owned) return null;
      const previous = owned;
      await hooks.beforePublish?.();
      const value = previous.value;
      if (value.control.state !== "active" || value.holder?.instanceId !== instanceId || value.holder.leaseUntil <= now()) { owned = null; return null; }
      const retained = packet.subscriptions ? new Set(packet.subscriptions.map(item => `${item.market}:${item.symbol}`)) : null;
      const items = Object.fromEntries(Object.entries(value.items).filter(([key]) => !retained || retained.has(key)));
      for (const quote of packet.quotes ?? []) {
        if (!isQuoteV2(quote)) continue;
        const key = `${quote.market}:${quote.symbol}`;
        const prior = items[key];
        if (isQuoteV2(prior) && key === `${prior.market}:${prior.symbol}` && Date.parse(quote.asOf) < Date.parse(prior.asOf)) continue;
        items[key] = quote;
      }
      const next = { ...value, commit: value.commit + 1, seq: value.seq + 1, items,
        round: packet.round ?? null, holder: { instanceId, leaseUntil: now() + leaseMs } };
      owned = await commit(previous, next);
      return owned;
    },
    async stop(requestKey = id()) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const previous = await read();
        const value = previous.exists ? previous.value : empty();
        if (value.control.state === "migrated") throw new Error("行情协议已迁移，请更新面板；旧墓碑保持只读");
        if (value.control.stopRequestKey === requestKey && value.control.state === "stopped") return previous;
        const next = { ...value, generation: value.generation + 1, commit: value.commit + 1,
          holder: null, control: { ...value.control, state: "stopped", stopRequestKey: requestKey } };
        const stopped = await commit(previous, next);
        owned = null;
        if (stopped) return stopped;
        // A concurrent publish/control may have won. Query and retry the SAME
        // stop identity; never manufacture another operation after a lost reply.
      }
      const actual = await read();
      if (actual.value?.control.state === "stopped" && actual.value.control.stopRequestKey === requestKey) return actual;
      throw new Error("其他页面持续修改行情控制状态，请读取最新状态后重试");
    },
    async resume() {
      const previous = await read(); const value = previous.exists ? previous.value : empty();
      if (value.control.state === "migrated") throw new Error("行情协议已迁移，请更新面板");
      if (value.control.state === "active") return previous;
      return commit(previous, { ...value, commit: value.commit + 1, generation: value.generation + 1,
        holder: null, control: { ...value.control, state: "active" } });
    },
    async release() {
      if (!owned) return;
      const previous = owned; owned = null;
      await commit(previous, { ...previous.value, commit: previous.value.commit + 1, holder: null });
    },
  };
}

export function createSharedMarketController({ hostCall, getContext, overviewClient, onHostEvent, request, symbols, subscriptionsReady = () => true, onUpdate,
  now = () => new Date(), schedule = setTimeout, unschedule = clearTimeout }) {
  let active = false, connected = false, activity = 0, timer = null, flight = null, token = 0, attachId = null, seq = -1;
  let serviceState = null, configSignature = null, fingerprint = null;
  let pendingRead = null;
  let confirmedSubscriptions = null, syncQueued = false;
  let requests = new AbortController(), unsubscribe = null, disposed = false;
  let access = null, usedService = false, startupAttempted = false, conflictingConfig = null;
  function currentAccess() {
    const context = getContext();
    if (context?.trusted === false) return "untrusted";
    if (supportsMarketService(context)) return "service";
    // Transient loss of a previously advertised Host service must not start a
    // second collector or bypass an explicit off/paused setting via legacy CAS.
    if (usedService) return "unavailable";
    const methods = context?.availableMethods;
    return ["storage.getSnapshot", "storage.compareAndSet", "process.resolveEntry"]
      .every(name => methods?.includes(name)) ? "legacy" : "cache";
  }
  function blocked() {
    const mode = currentAccess();
    return mode === "untrusted" || mode === "unavailable";
  }
  const check = generation => { if (generation !== token) throw new Error("行情连接已切换，旧回执未应用"); };
  async function call(generation, method, params, onDiscard) {
    check(generation);
    if (blocked()) throw new Error("行情服务暂不可用，请检查工作区信任和服务授权");
    // Keep the first local quote read in the reserved first-paint budget.
    const firstQuote = method === "services.read" && seq < 0 && !attachId && active && symbols().length > 0;
    const value = await hostCall(method, params, { signal: requests.signal, onDiscard,
      ...(firstQuote ? { priority: "critical" } : {}) });
    if (generation !== token) onDiscard?.(value);
    check(generation);
    return value;
  }
  const makeCas = generation => createQuoteCasStore({ hostCall: (method, params) => call(generation, method, params), now: () => now().getTime() });
  let cas = makeCas(token);
  const service = () => currentAccess() === "service";
  function clear() {
    const previous = timer;
    timer = null;
    if (previous) unschedule(previous.handle);
  }
  function schedulePoll(delay) {
    clear();
    // A callback already queued before pagehide must not poll the restored
    // page (or another project), even if its native timer ID was recycled.
    const pending = {};
    timer = pending;
    pending.handle = schedule(() => {
      if (timer !== pending) return;
      timer = null;
      void refresh();
    }, delay);
  }
  let fallbackPhase = null;
  function status() {
    if (blocked()) return { blocked: currentAccess() };
    if (service()) return {
      background: serviceState?.desired === "always",
      desired: serviceState?.desired,
      phase: serviceState?.phase,
      subscriptionsPending: !subscriptionsReady(),
      overviewConfirmed: confirmedSubscriptions && confirmedSubscriptions.revision === serviceState?.configRevision
        ? confirmedSubscriptions.overview : undefined,
      subscriptionCount: confirmedSubscriptions?.revision === serviceState?.configRevision
        ? confirmedSubscriptions?.count : undefined,
    };
    return {
      fallbackControl: fallbackPhase !== null && currentAccess() === "legacy",
      phase: fallbackPhase,
    };
  }
  function publishStatus(extra = {}) {
    onUpdate(new Map(), { preserve: true, ...status(), ...extra });
  }
  function acceptState(next) {
    if (!next || next.desiredRevision < serviceState?.desiredRevision ||
      next.generation < serviceState?.generation) return false;
    const changed = next.phase !== serviceState?.phase || next.desired !== serviceState?.desired ||
      next.configRevision !== serviceState?.configRevision;
    serviceState = next;
    return changed;
  }
  function acceptReply(previous, next) {
    // A newer Host event can arrive while the bridge is delivering a get or
    // control receipt. Pause/resume need not change the desired revision.
    if (previous === serviceState || next.desiredRevision > serviceState?.desiredRevision ||
      next.generation > serviceState?.generation) acceptState(next);
  }
  async function readState(generation) {
    const previous = serviceState;
    try {
      const next = await call(generation, "services.get", { name: NAME });
      check(generation);
      acceptReply(previous, next);
      return next;
    } catch (error) {
      check(generation);
      if (previous === serviceState) serviceState = null;
      throw error;
    }
  }
  async function inspect(generation) {
    try {
      return await readState(generation);
    } finally {
      if (generation === token) publishStatus({ inspection: true });
    }
  }
  async function controlService(generation, method, params) {
    const requestKey = `control:${id()}`;
    const previous = serviceState;
    let receipt;
    try {
      receipt = await call(generation, method, { name: NAME, ...params, requestKey });
    } catch (error) {
      // An acknowledgement may have been lost. Never repeat the operation
      // automatically or infer a successful stop from a missing response.
      check(generation);
      const current = await inspect(generation);
      if (!current.controls?.some(control => control.requestKey === requestKey)) throw error;
      return;
    }
    check(generation);
    acceptReply(previous, receipt);
    if (serviceState?.phase !== receipt.phase || serviceState?.desired !== receipt.desired) {
      // Distinguish a newer control from an intermediate draining event.
      await inspect(generation);
    } else publishStatus();
  }
  function update(value, state = {}) {
    const quotes = quotesFrom(value, symbols());
    const next = JSON.stringify([...quotes].map(([symbol, quote]) => [symbol, quoteDisplayValue(quote)]));
    if (next === fingerprint && !state.message) return;
    fingerprint = next;
    onUpdate(quotes, { ...status(), ...state });
  }
  async function readService(generation) {
    check(generation);
    // An explicit restore may supersede a slow read. Only the current read
    // can drain notifications, including when its own bridge reply failed.
    const pending = { changed: false };
    pendingRead = pending;
    try {
      const snapshot = await call(generation, "services.read", { name: NAME, channel: "quotes", ...(seq >= 0 ? { afterSeq: seq } : {}) });
      check(generation);
      if (snapshot?.unchanged || !snapshot?.value || snapshot.seq < seq) return;
      seq = snapshot.seq;
      update(snapshot.value);
    } finally {
      if (pendingRead === pending) {
        pendingRead = null;
        if (pending.changed && active && generation === token && service()) void readService(generation).catch(() => {});
      }
    }
  }
  async function configure(generation) {
    const subscriptions = [...new Map(symbols().map(item => [`${item.market}:${item.symbol}`, item])).values()]
      .sort((a, b) => `${a.market}:${a.symbol}`.localeCompare(`${b.market}:${b.symbol}`));
    const overview = overviewClient?.enabled === true;
    const config = { format: "quant.market-feed.config/1", subscriptions, ...(overview ? { overview } : {}),
      cadence: { open: 15000, closed: 300000 }, budgets: { batch: 4, batchDeadlineMs: 8000, perSourceMs: 6000, roundBudgetMs: 30000 } };
    const signature = JSON.stringify(config);
    if (signature === configSignature) return false;
    if (signature === conflictingConfig) throw new Error("SERVICE_CONFIG_CONFLICT");
    const requestKey = `config:${id()}`;
    const expectedConfigRevision = serviceState.configRevision;
    let revision;
    try {
      const receipt = await call(generation, "services.configure", { name: NAME, config, expectedConfigRevision, requestKey });
      revision = receipt.configRevision;
    } catch (error) {
      const state = await readState(generation);
      check(generation);
      const receipt = state.controls?.find(control => control.requestKey === requestKey);
      if (!receipt) {
        // A newer writer won. Retrying its revision with our stale subscription
        // list would overwrite the other window's changes on every refresh.
        if (state.configRevision !== expectedConfigRevision) {
          conflictingConfig = signature;
          configSignature = null;
          throw new Error("SERVICE_CONFIG_CONFLICT");
        }
        throw error;
      }
      revision = Number(receipt.result);
    }
    await readState(generation);
    check(generation);
    configSignature = signature;
    confirmedSubscriptions = Number.isSafeInteger(revision) ? { revision, count: subscriptions.length, overview } : null;
    conflictingConfig = null;
    return true;
  }
  function detach(handle) {
    if (service() && handle) void hostCall("services.detach", { attachId: handle }).catch(() => {});
  }
  async function connect(generation) {
    // A cold view with a ledger can paint a committed quote before status,
    // attach or subscription changes have finished waiting on the Host.
    if (seq < 0 && !attachId && active && symbols().length) {
      await readService(generation);
      await readState(generation);
    } else {
      await readState(generation);
      await readService(generation);
    }
    const attaching = !attachId;
    if (attaching) {
      const previous = serviceState;
      // pagehide may precede the Host reply. A restored guest can reuse the
      // same ID, so the old request may only clean up its own closed lifetime.
      const releaseIfClosed = result => {
        if (disposed && token === generation + 1) detach(result?.attachId);
      };
      const attachment = await call(generation, "services.attach", { name: NAME }, releaseIfClosed);
      releaseIfClosed(attachment);
      check(generation);
      attachId = attachment.attachId;
      if (attachment.state) acceptReply(previous, attachment.state);
    }
    // Holdings and Watch are restored independently. While either source is
    // incomplete the durable Host subscription list remains authoritative.
    syncQueued = false;
    if (!subscriptionsReady() || (overviewClient && overviewClient.enabled === undefined)) {
      publishStatus();
      return;
    }
    const configured = await configure(generation);
    check(generation);
    const starting = !startupAttempted && serviceState.desired === "off" && serviceState.desiredRevision === 0 && serviceState.phase === "stopped";
    if (starting) {
      startupAttempted = true;
      await controlService(generation, "services.setDesired", { desired: "on-demand", expectedRevision: 0 });
    }
    if (attaching || configured || starting) await readService(generation);
    check(generation);
    publishStatus();
  }
  async function refresh({ poke = false } = {}) {
    if (disposed || blocked()) return;
    if (flight) return flight;
    clear(); const generation = token, activityAtStart = activity;
    flight = (async () => {
      try {
        if (service()) {
          usedService = true;
          listen(generation);
          await connect(generation);
          if (poke && serviceState?.phase === "running" && subscriptionsReady() && status().subscriptionCount > 0)
            await call(generation,"services.control", { name: NAME, action: "poke", requestKey: `poke:${id()}` });
        } else {
          const methods = getContext().availableMethods;
          if (!Array.isArray(methods) || !methods.includes("storage.getSnapshot"))
            throw new Error("当前 CodeShell 无法读取共享行情；仅显示本地数据，请更新 CodeShell");
          const cached = await cas.read();
          check(generation);
          const control = cached.value?.control?.state;
          fallbackPhase = control === "migrated" ? null : control === "stopped" ? "paused" : "active";
          publishStatus();
          if (cached.exists) update(cached.value);
          if (control === "migrated") throw new Error("行情协议已迁移，请更新面板");
          if (!["storage.compareAndSet", "process.resolveEntry"].every(name => methods.includes(name)))
            throw new Error("当前 CodeShell 不支持已授权共享采集；仅显示已验证缓存，请更新 CodeShell");
          if (control === "stopped" || !connected || generation !== token || !symbols().length) return;
          if (await cas.acquire()) {
            check(generation);
            if (activityAtStart !== activity) return;
            const packet = await request.fetch(symbols());
            if (generation !== token || activityAtStart !== activity) return;
            if (packet.contract !== 2) throw new Error("报价契约不兼容，请更新面板");
            const published = await cas.publish({ ...packet, subscriptions: symbols() });
            check(generation);
            if (published) update(published.value); else request.cancel();
          }
        }
      } catch (error) {
        if (generation === token) publishStatus({ failed: true, message: error.message });
      } finally {
        if (generation === token) {
          flight = null;
          if (connected && syncQueued) {
            syncQueued = false;
            void refresh();
          } else if (connected) schedulePoll(service() ? 60_000 : active ? 15_000 : 60_000);
        }
      }
    })();
    return flight;
  }
  function listen(generation) {
    if (unsubscribe || !onHostEvent) return;
    unsubscribe = onHostEvent("services.changed", event => {
      if (generation !== token || event.name !== NAME || !service()) return;
      if (event.state) {
        const next = typeof event.state === "object" ? event.state : { ...serviceState, phase: event.state };
        if (acceptState(next)) publishStatus();
      }
      if (active && (!event.channel || event.channel === "quotes")) {
        if (pendingRead) pendingRead.changed = true;
        else void readService(generation).catch(() => {});
      }
    }) ?? (() => {});
  }
  function reset({ accessChanged = false } = {}) {
    token++; activity++; connected = false; clear(); flight = null; request.cancel();
    pendingRead = null;
    requests.abort();
    requests = new AbortController();
    unsubscribe?.();
    unsubscribe = null;
    if (!accessChanged) {
      access = null;
      usedService = false;
      startupAttempted = false;
      conflictingConfig = null;
    }
    attachId = null; seq = -1; configSignature = null; fingerprint = null; serviceState = null; fallbackPhase = null;
    confirmedSubscriptions = null;
    syncQueued = false;
    // Reset may follow a project switch: never release via the new project's
    // bridge. The old bounded lease expires; any late CAS publish is rejected.
    cas = makeCas(token);
  }
  return {
    async inspect() {
      if (disposed || !service()) throw new Error("当前 CodeShell 不支持后台服务");
      await inspect(token);
    },
    refresh: () => { if (active) connected = true; return refresh({ poke: true }); },
    syncSubscriptions() {
      if (!connected || disposed || !service()) return;
      if (!subscriptionsReady()) return publishStatus();
      if (flight) syncQueued = true;
      else void refresh();
    },
    setActive(value) {
      if (disposed) return;
      const nextAccess = currentAccess();
      if (nextAccess !== access) {
        if (access !== null) reset({ accessChanged: true });
        access = nextAccess;
        if (blocked()) active = false;
        publishStatus({ rebind: true });
      }
      if (blocked()) return;
      const changed = active !== value; active = value;
      if (value) connected = true;
      if (!changed && (timer || flight || !connected)) return;
      activity++;
      clear();
      if (!value) {
        request.cancel();
        const generation = token, prior = cas;
        void Promise.resolve(flight).then(async () => {
          if (generation !== token) return;
          if (!service()) await prior.release();
          if (generation === token && connected && !active) schedulePoll(60_000);
        }).catch(() => {});
      } else if (!flight) {
        void refresh();
      } else if (pendingRead) {
        // A fast hide/show can reuse a refresh whose snapshot predates the
        // hidden interval. Recheck once after that snapshot settles.
        pendingRead.changed = true;
      }
    },
    async pause(paused) {
      const generation = token;
      if (disposed || blocked() || currentAccess() === "cache")
        throw new Error("行情服务暂不可用，请检查工作区信任和服务授权");
      if (service()) {
        if (!serviceState || serviceState.desired === "off") throw new Error("请先选择行情启动方式");
        await controlService(generation, "services.control", { action: paused ? "pause" : "resume" });
        return;
      }
      request.cancel();
      const result = paused ? await cas.stop(`stop:${id()}`) : await cas.resume();
      check(generation);
      if (!result) throw new Error("其他页面已修改行情状态，请刷新后重试");
      fallbackPhase = paused ? "paused" : "active";
      publishStatus();
      if (!paused && active) await refresh();
    },
    async setDesired(desired) {
      const generation = token;
      if (disposed || !service()) throw new Error("需要更新 CodeShell 才能关闭面板后继续");
      if (!["always", "on-demand", "off"].includes(desired)) throw new Error("无效的行情启动方式");
      if (!Number.isSafeInteger(serviceState?.desiredRevision)) throw new Error("请先刷新行情服务状态");
      if (serviceState.desired === desired) return;
      await controlService(generation, "services.setDesired", { desired, expectedRevision: serviceState.desiredRevision });
    },
    reset,
    restoreFromCache() {
      if (!disposed) return;
      reset({ accessChanged: true });
      disposed = false;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      const generation = token, prior = cas;
      active = false; connected = false; activity++; clear(); unsubscribe?.(); request.cancel();
      unsubscribe = null;
      if (service() || blocked()) {
        token++;
        requests.abort();
        detach(attachId);
      } else {
        // Let an already-issued acquire receipt settle before releasing its
        // exact revision. activity prevents that pending round from fetching or
        // publishing after closure; reset still fences a changed workspace.
        void Promise.resolve(flight).then(() => { if (generation === token) return prior.release(); })
          .catch(() => {}).finally(() => { if (generation === token) token++; });
      }
    },
  };
}

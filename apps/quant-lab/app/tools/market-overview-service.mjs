#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chinaMarketClock } from "../modules/a-share-session.mjs";
import { parseLiveMarketSnapshot } from "../modules/live-market-ui.mjs";
import { collectMarketOverview } from "./build-market-pulse.mjs";
import { withMarketSignal } from "./market-fetch.mjs";
import { runService } from "./market-service.mjs";

function interval(instant) {
  const clock = chinaMarketClock(instant);
  return (clock.open || clock.settling ? 3 : 15) * 60_000;
}

function validate(value, instant) {
  const parsed = parseLiveMarketSnapshot(JSON.stringify(value));
  if (Math.max(Date.parse(parsed.asOf), Date.parse(parsed.generatedAt)) > instant.getTime() + 60_000)
    throw Error("MARKET_OVERVIEW_DATE");
  return parsed;
}

// Each project gets one Host-owned publisher. Never replace a good retained
// snapshot with a failed round, an older trading session or an error message.
export function createOverviewService({
  send, collect = collectMarketOverview, now = () => new Date(),
  schedule = setTimeout, unschedule = clearTimeout,
}) {
  let started = false, closed = false, timer, active, previous;
  const stop = new AbortController();
  function refresh() {
    if (closed || active) return;
    unschedule(timer);
    const instant = now();
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(45_000)]);
    active = (async () => {
      try {
        const value = await withMarketSignal(signal, () => collect(instant, signal));
        if (closed || signal.aborted) return;
        const next = validate(value, now());
        if (previous && Date.parse(next.asOf) < Date.parse(previous.asOf)) return;
        await send({ t: "publish", channel: "overview", value });
        previous = next;
      } catch {
        if (!closed) await send({ t: "progress", message: "公开盘面暂未更新，保留上次快照。" });
      } finally {
        active = null;
        if (!closed) timer = schedule(refresh, interval(now()));
      }
    })();
  }
  async function close() {
    if (closed) return;
    closed = true;
    unschedule(timer);
    stop.abort();
    await active;
    await send({ t: "drained" });
  }
  return {
    async receive(message) {
      if (closed) return;
      if (message.t === "hello" && !started && message.protocol === 1) {
        started = true;
        if (message.last?.overview) {
          try { previous = validate(message.last.overview, now()); } catch { /* replace a damaged snapshot */ }
        }
        await send({ t: "ready" });
        const instant = now();
        const age = previous ? instant.getTime() - Date.parse(previous.generatedAt) : Infinity;
        if (age >= 0 && age < interval(instant)) timer = schedule(refresh, interval(instant) - age);
        else refresh();
      } else if (started && message.t === "poke") refresh();
      else if (started && message.t === "drain") await close();
      else if (!started || message.t !== "config") throw Error("MARKET_OVERVIEW_PROTOCOL");
    },
    close,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runService(process.stdin, process.stdout, createOverviewService).catch(() => { process.exitCode = 1; });
}

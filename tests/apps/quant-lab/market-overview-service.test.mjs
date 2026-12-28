import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { createMarketService } from "../../../apps/quant-lab/app/tools/market-service.mjs";
import { createOverviewClient } from "../../../apps/quant-lab/app/modules/market-overview-client.mjs";
import { intradayCache } from "./market-overview-fixture.mjs";

const good = intradayCache("2026-10-28");
const config = { format: "quant.market-feed.config/1", subscriptions: [], overview: true };
const hello = { t: "hello", protocol: 1, config };
function fixture(collect) {
  const messages = [], timers = [];
  const service = createMarketService({
    send: async message => messages.push(message), collectOverview: collect,
    collect: async (subscriptions, { onBatch }) => onBatch({ quotes: [], round: { cursor: 0 } }),
    now: () => new Date("2026-10-28T10:02:00+08:00"),
    schedule: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    unschedule: t => { if (t && timers.includes(t)) timers.splice(timers.indexOf(t), 1); },
  });
  return { service, messages, timers };
}

test("a configured Host prepares the market before a panel, CLI or holding exists", async () => {
  const { service, messages, timers } = fixture(async () => good);
  assert.deepEqual(messages, []);
  await service.receive(hello);
  await settle();
  assert.equal(messages[0].t, "ready");
  assert.ok(messages.some(m => m.channel === "quotes"));
  assert.deepEqual(messages.find(m => m.channel === "overview"), { t: "publish", channel: "overview", value: good });
  assert.ok(timers.some(t => t.ms === 180_000));
  await service.receive({ t: "drain" });
  assert.deepEqual(timers, []);
  assert.equal(messages.at(-1).t, "drained");
});

test("restart reuses a fresh receipt and failures cannot regress or clear it", async () => {
  const responses = [intradayCache("2026-10-27"), intradayCache("2026-10-29"), {}, null];
  const { service, messages, timers } = fixture(async () => {
    const value = responses.shift();
    if (!value) throw Error("offline");
    return value;
  });
  await service.receive({ ...hello, last: { overview: good } });
  assert.ok(timers.some(t => t.ms === 120_000));
  assert.equal(responses.length, 4);
  for (let i = 0; i < 4; i++) {
    const slot = timers.findIndex(t => t.ms < 300_000);
    assert.ok(slot >= 0);
    timers.splice(slot, 1)[0].fn();
    await settle();
  }
  assert.equal(responses.length, 0);
  assert.equal(messages.some(m => m.channel === "overview"), false);
  assert.equal(timers.length, 2);
  await service.close();
});

test("overlapping pokes do not start another fetch and draining aborts the active one", async () => {
  let requests = 0;
  const { service, messages, timers } = fixture((now, signal) => new Promise(resolve => {
    requests++;
    signal.addEventListener("abort", () => resolve(good), { once: true });
  }));
  await service.receive(hello);
  await service.receive({ t: "poke" });
  await service.close();
  assert.equal(requests, 1);
  assert.deepEqual(messages.filter(m => m.channel !== "quotes"), [{ t: "ready" }, { t: "drained" }]);
  assert.equal(timers.length, 0);
});

test("a pending overview is scoped to the original trusted project, including a same-path switch", async () => {
  let epoch = 1;
  const context = { trusted: true, capabilities: { services: { version: 1 } },
    availableMethods: ["get", "read", "attach", "detach", "configure", "setDesired", "control"].map(k => "services." + k) };
  const elements = { mode: new EventTarget(), root: {}, status: {} };
  const pending = [], shown = [];
  const client = createOverviewClient({
    elements, currentEpoch: () => epoch, getContext: () => context, storageKey: () => "test", syncSubscriptions() {},
    show: value => shown.push(value),
    hostCall: async method => {
      if (method === "storage.get") return null;
      if (method === "services.read") return new Promise(resolve => pending.push(resolve));
      throw Error("unexpected write");
    },
  });
  client.sync(true);
  epoch++;
  client.sync(true);
  pending[0]({ seq: 2, value: good });
  await settle();
  assert.deepEqual(shown, []);
  context.trusted = false;
  client.sync(true);
  pending[1]({ seq: 1, value: good });
  await settle();
  assert.deepEqual(shown, []);
  assert.equal(elements.root.hidden, true);
});

test("legacy quote subscriptions stay quote-only until opt-in, and opting out leaves quotes running", async () => {
  let calls = 0;
  const { service, messages } = fixture(async () => { calls++; return good; });
  await service.receive({ t: "hello", protocol: 1, config: { format: config.format, subscriptions: [] } });
  await settle();
  assert.equal(calls, 0);
  await service.receive({ t: "config", config });
  await settle();
  assert.equal(calls, 1);
  const n = messages.length;
  await service.receive({ t: "config", config: { ...config, overview: false } });
  await settle();
  assert.deepEqual(messages.slice(n).map(m => m.channel), ["quotes"]);
  await service.close();
});

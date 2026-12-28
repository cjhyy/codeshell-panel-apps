import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { createOverviewService } from "../../../apps/quant-lab/app/tools/market-overview-service.mjs";
import { createOverviewClient } from "../../../apps/quant-lab/app/modules/market-overview-client.mjs";
import { intradayCache } from "./market-overview-fixture.mjs";

const good = intradayCache("2026-10-28");
const hello = { t: "hello", protocol: 1 };
function fixture(collect) {
  const messages = [], timers = [];
  const service = createOverviewService({
    send: async message => messages.push(message), collect,
    now: () => new Date("2026-10-28T10:02:00+08:00"),
    schedule: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    unschedule: t => { if (t) timers.splice(timers.indexOf(t), 1); },
  });
  return { service, messages, timers };
}

test("a configured Host prepares the market before a panel, CLI or holding exists", async () => {
  const { service, messages, timers } = fixture(async () => good);
  assert.deepEqual(messages, []);
  await service.receive(hello);
  await settle();
  assert.deepEqual(messages, [{ t: "ready" }, { t: "publish", channel: "overview", value: good }]);
  assert.equal(timers[0].ms, 180_000);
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
  assert.equal(timers[0].ms, 120_000);
  assert.equal(responses.length, 4);
  for (let i = 0; i < 4; i++) {
    await service.receive({ t: "poke" });
    await settle();
  }
  assert.equal(responses.length, 0);
  assert.equal(messages.some(m => m.t === "publish"), false);
  assert.equal(timers.length, 1);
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
  assert.deepEqual(messages, [{ t: "ready" }, { t: "drained" }]);
  assert.equal(timers.length, 0);
});

test("a pending overview is scoped to the original trusted project, including a same-path switch", async () => {
  let epoch = 1;
  const context = { trusted: true, capabilities: { services: { version: 1 } },
    availableMethods: ["get", "read", "attach", "detach", "configure", "setDesired", "control"].map(k => "services." + k) };
  const elements = { mode: new EventTarget(), root: {}, status: {} };
  const pending = [], shown = [];
  const client = createOverviewClient({
    elements, currentEpoch: () => epoch, getContext: () => context,
    show: value => shown.push(value),
    hostCall: async method => {
      if (method === "services.get") return { desired: "off", desiredRevision: 1 };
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

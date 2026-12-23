import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createStore } from "../src/store.mjs";

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

const noTimer = () => 0;

describe("createStore", () => {
  it("keeps the version stable when data is unchanged and bumps it on change", async () => {
    let value = { a: 1 };
    const store = createStore({ fetchData: async () => value, setTimer: noTimer });
    await store.refresh();
    const v1 = store.state.version;
    await store.refresh();
    assert.equal(store.state.version, v1);
    value = { a: 2 };
    await store.refresh();
    assert.notEqual(store.state.version, v1);
  });

  it("shares one in-flight fetch between concurrent refreshes", async () => {
    let calls = 0;
    const d = deferred();
    const store = createStore({ fetchData: () => (calls++, d.promise), setTimer: noTimer });
    const a = store.refresh();
    const b = store.refresh();
    assert.equal(store.state.refreshing, true);
    d.resolve({ x: 1 });
    await Promise.all([a, b]);
    assert.equal(calls, 1);
    assert.equal(store.state.refreshing, false);
  });

  it("keeps the last good data on error and clears the error after recovery", async () => {
    let fail = false;
    const store = createStore({
      fetchData: async () => {
        if (fail) throw new Error("boom");
        return { ok: true };
      },
      setTimer: noTimer,
    });
    await store.refresh();
    const { version, fetchedAt } = store.state;
    fail = true;
    await store.refresh();
    assert.equal(store.state.error, "boom");
    assert.deepEqual(store.state.data, { ok: true });
    assert.equal(store.state.version, version);
    assert.equal(store.state.fetchedAt, fetchedAt);
    fail = false;
    await store.refresh();
    assert.equal(store.state.error, null);
  });

  it("notifies on start and end of each refresh", async () => {
    const seen = [];
    const store = createStore({ fetchData: async () => 1, onChange: (s) => seen.push(s.refreshing), setTimer: noTimer });
    await store.refresh();
    assert.deepEqual(seen, [true, false]);
  });

  it("passes refresh options to the fetch", async () => {
    const seen = [];
    const store = createStore({ fetchData: async (opts) => (seen.push(opts), 1), setTimer: noTimer });
    await store.refresh({ full: true });
    await store.refresh();
    assert.deepEqual(seen, [{ full: true }, undefined]);
  });

  it("ready() waits for the first fetch", async () => {
    const d = deferred();
    const store = createStore({ fetchData: () => d.promise, setTimer: noTimer });
    store.start();
    const ready = store.ready();
    d.resolve({ first: true });
    assert.deepEqual(await ready, { first: true });
  });

  it("polls on the interval after each refresh", async () => {
    const timers = [];
    let calls = 0;
    const store = createStore({
      fetchData: async () => ++calls,
      intervalMs: 1234,
      setTimer: (fn, ms) => timers.push({ fn, ms }),
      now: () => 0,
    });
    await store.start();
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 1234);
    await timers[0].fn();
    assert.equal(calls, 2);
    assert.equal(timers.length, 2);
    store.stop();
  });

  function clocked(opts = {}) {
    const timers = [];
    const seen = [];
    let t = 0;
    const store = createStore({
      fetchData: async (o) => (seen.push(o?.pulse ? "pulse" : "poll"), t),
      intervalMs: 60,
      pulseMs: 15,
      setTimer: (fn, ms) => timers.push({ fn, ms }),
      now: () => t,
      ...opts,
    });
    const fire = async (ms) => {
      t += ms;
      await timers.at(-1).fn();
    };
    return { store, timers, seen, fire, advance: (ms) => (t += ms) };
  }

  it("pulses between polls and polls once the interval is up", async () => {
    const { store, timers, seen, fire } = clocked();
    await store.start();
    assert.deepEqual(timers.map((x) => x.ms), [15]);
    await fire(15);
    await fire(15);
    await fire(15);
    assert.deepEqual(timers.at(-1).ms, 15);
    await fire(15);
    assert.deepEqual(seen, ["poll", "pulse", "pulse", "pulse", "poll"]);
  });

  it("waits only until the next poll when that comes before the next pulse", async () => {
    const { store, timers, fire } = clocked({ pulseMs: 25 });
    await store.start();
    await fire(25);
    await fire(25);
    assert.deepEqual(timers.map((x) => x.ms), [25, 25, 10]);
  });

  it("skips pulses it may not send and never pulses when they are off", async () => {
    let allowed = false;
    const { store, seen, fire } = clocked({ canPulse: () => allowed });
    await store.start();
    await fire(15);
    allowed = true;
    await fire(15);
    assert.deepEqual(seen, ["poll", "pulse"]);

    const off = clocked({ pulseMs: 0 });
    await off.store.start();
    assert.deepEqual(off.timers.map((x) => x.ms), [60]);
  });

  it("waits a whole interval after a failed poll", async () => {
    const timers = [];
    const store = createStore({
      fetchData: async () => {
        throw new Error("boom");
      },
      intervalMs: 60,
      setTimer: (fn, ms) => timers.push({ fn, ms }),
      now: () => 0,
    });
    await store.start();
    assert.deepEqual(timers.map((x) => x.ms), [60]);
  });

  it("keeps showing a failed poll's error after a pulse works, until a poll works", async () => {
    let failPoll = true;
    const store = createStore({
      fetchData: async (o) => {
        if (!o?.pulse && failPoll) throw new Error("search down");
        return 1;
      },
      setTimer: noTimer,
    });
    await store.refresh();
    await store.refresh({ pulse: true });
    assert.equal(store.state.error, "search down");
    failPoll = false;
    await store.refresh();
    assert.equal(store.state.error, null);
  });

  it("shows a pulse's error until a pulse or a poll works", async () => {
    let failPulse = true;
    const store = createStore({
      fetchData: async (o) => {
        if (o?.pulse && failPulse) throw new Error("nodes down");
        return 1;
      },
      setTimer: noTimer,
    });
    await store.refresh({ pulse: true });
    assert.equal(store.state.error, "nodes down");
    await store.refresh();
    assert.equal(store.state.error, null);
    await store.refresh({ pulse: true });
    assert.equal(store.state.error, "nodes down");
    failPulse = false;
    await store.refresh({ pulse: true });
    assert.equal(store.state.error, null);
  });

  it("keeps pulses quiet: no updating state, and tells listeners it was a pulse", async () => {
    const seen = [];
    const store = createStore({ fetchData: async () => 1, onChange: (s, meta) => seen.push([s.refreshing, meta.pulse]), setTimer: noTimer });
    await store.refresh({ pulse: true });
    await store.refresh();
    assert.deepEqual(seen, [[false, true], [true, false], [false, false]]);
  });

  it("joins a refresh that covers the one asked for and queues one that does more", async () => {
    const calls = [];
    const gates = [];
    const store = createStore({
      fetchData: (o) => {
        calls.push(o);
        const d = deferred();
        gates.push(d);
        return d.promise;
      },
      setTimer: noTimer,
    });
    const pulse = store.refresh({ pulse: true });
    assert.equal(store.refresh({ pulse: true }), pulse);
    const poll = store.refresh();
    const full = store.refresh({ full: true });
    assert.equal(full, poll);
    gates[0].resolve(1);
    await pulse;
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls, [{ pulse: true }, { full: true }]);
    store.refresh();
    assert.equal(calls.length, 2);
    gates[1].resolve(2);
    await full;
    assert.equal(store.state.data, 2);
  });
});

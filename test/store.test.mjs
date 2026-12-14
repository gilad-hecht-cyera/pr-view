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
    });
    await store.start();
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 1234);
    await timers[0].fn();
    assert.equal(calls, 2);
    assert.equal(timers.length, 2);
    store.stop();
  });
});

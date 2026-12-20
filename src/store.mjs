import { createHash } from "node:crypto";

export function createStore({ fetchData, intervalMs = 60_000, onChange = () => {}, setTimer = setTimeout }) {
  const state = { data: null, version: null, fetchedAt: null, refreshing: false, error: null };
  let inflight = null;
  let timer = null;
  let stopped = false;

  function snapshot() {
    return {
      version: state.version,
      fetchedAt: state.fetchedAt,
      refreshing: state.refreshing,
      error: state.error,
    };
  }

  async function refresh(opts) {
    if (inflight) return inflight;
    state.refreshing = true;
    onChange(snapshot());
    inflight = (async () => {
      try {
        const data = await fetchData(opts);
        const version = createHash("sha1").update(JSON.stringify(data)).digest("hex").slice(0, 12);
        state.data = data;
        state.version = version;
        state.fetchedAt = new Date().toISOString();
        state.error = null;
      } catch (err) {
        state.error = String(err?.message ?? err);
      } finally {
        state.refreshing = false;
        inflight = null;
        onChange(snapshot());
      }
    })();
    return inflight;
  }

  function schedule() {
    if (stopped) return;
    timer = setTimer(async () => {
      await refresh();
      schedule();
    }, intervalMs);
  }

  return {
    state,
    snapshot,
    refresh,
    async start() {
      await refresh();
      schedule();
    },
    async ready() {
      if (!state.data && inflight) await inflight;
      if (!state.data) await refresh();
      return state.data;
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    setIntervalMs(ms) {
      intervalMs = ms;
    },
  };
}

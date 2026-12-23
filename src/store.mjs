import { createHash } from "node:crypto";

const rank = (opts) => (opts?.full ? 2 : opts?.pulse ? 0 : 1);

export function createStore({
  fetchData,
  intervalMs = 60_000,
  pulseMs = 0,
  canPulse = () => true,
  onChange = () => {},
  setTimer = setTimeout,
  now = Date.now,
}) {
  const state = { data: null, version: null, fetchedAt: null, refreshing: false, error: null };
  let inflight = null;
  let inflightRank = -1;
  let queued = null;
  let queuedOpts;
  let lastPoll = -Infinity;
  const errors = { poll: null, pulse: null };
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

  function run(opts) {
    const pulse = rank(opts) === 0;
    if (!pulse) {
      state.refreshing = true;
      onChange(snapshot(), { pulse });
    }
    inflightRank = rank(opts);
    inflight = (async () => {
      try {
        const data = await fetchData(opts);
        const version = createHash("sha1").update(JSON.stringify(data)).digest("hex").slice(0, 12);
        state.data = data;
        state.version = version;
        state.fetchedAt = new Date(now()).toISOString();
        errors.pulse = null;
        if (!pulse) errors.poll = null;
      } catch (err) {
        errors[pulse ? "pulse" : "poll"] = String(err?.message ?? err);
      } finally {
        state.error = errors.poll ?? errors.pulse;
        if (!pulse) lastPoll = now();
        state.refreshing = false;
        inflight = null;
        onChange(snapshot(), { pulse });
      }
    })();
    return inflight;
  }

  function refresh(opts) {
    if (!inflight) return run(opts);
    if (rank(opts) <= inflightRank) return inflight;
    if (!queued || rank(opts) > rank(queuedOpts)) queuedOpts = opts;
    queued ??= inflight.then(() => {
      const next = queuedOpts;
      queued = null;
      return refresh(next);
    });
    return queued;
  }

  async function tick() {
    if (now() - lastPoll >= intervalMs) await refresh();
    else if (canPulse()) await refresh({ pulse: true });
    schedule();
  }

  function schedule() {
    if (stopped) return;
    const untilPoll = Math.max(0, lastPoll + intervalMs - now());
    timer = setTimer(tick, pulseMs > 0 ? Math.min(pulseMs, untilPoll) : untilPoll);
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
    setPulseMs(ms) {
      pulseMs = ms;
    },
  };
}

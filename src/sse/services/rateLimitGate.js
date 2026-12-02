// Holds requests while an upstream account is rate limited (429), then releases them
// one at a time, fairly across API keys, instead of failing every client at once.
// Opt-in through CODEX_QUEUE_MAX_WAIT_SECONDS; unset or 0 = off.

const PAUSE_BASE_MS = 8_000;
const PAUSE_MAX_MS = 20_000;
// Spacing between released requests. A 429 normally arrives well within it, so each
// release also probes whether the account has recovered.
const RELEASE_GAP_MS = 3_000;
// Quiet time after which the next 429 counts as a new episode.
const EPISODE_RESET_MS = 60_000;

// Route bundles can each get their own module instance; the gate must be shared.
const gates = (globalThis.__9rRateLimitGates ??= new Map());

export function getQueueMaxWaitMs(provider) {
  if (provider !== "codex") return 0;
  const seconds = Number(process.env.CODEX_QUEUE_MAX_WAIT_SECONDS);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

// Plan quota exhaustion lasts hours: waiting cannot help, so it keeps the account lock.
export function isWaitableRateLimit(result) {
  return result.status === 429 && !result.resetsAtMs && !/usage_limit/i.test(String(result.error || ""));
}

function getGate(connectionId) {
  let gate = gates.get(connectionId);
  if (!gate) {
    gate = { pausedAt: 0, pausedUntil: 0, pauseMs: 0, nextReleaseAt: 0, waiting: [], served: new Map(), timer: null };
    gates.set(connectionId, gate);
  }
  return gate;
}

// Next waiter: the key served least recently, oldest request first within that key.
function takeNext(gate) {
  let best = 0;
  const servedAt = (w) => gate.served.get(w.key) ?? 0;
  for (let i = 1; i < gate.waiting.length; i++) {
    if (servedAt(gate.waiting[i]) < servedAt(gate.waiting[best])) best = i;
  }
  return gate.waiting.splice(best, 1)[0];
}

function schedule(gate) {
  clearTimeout(gate.timer);
  gate.timer = null;
  if (gate.waiting.length === 0) {
    gate.served.clear();
    return;
  }
  const releaseAt = Math.max(gate.pausedUntil, gate.nextReleaseAt);
  gate.timer = setTimeout(() => {
    const waiter = takeNext(gate);
    gate.served.set(waiter.key, Date.now());
    gate.nextReleaseAt = Date.now() + RELEASE_GAP_MS;
    waiter.settle("ready");
  }, Math.max(0, releaseAt - Date.now()));
}

// Records an upstream 429. `startedAt` is when that request was sent: requests already in
// flight when the pause began report the same episode and must not lengthen it.
export function pauseGate(connectionId, startedAt) {
  const gate = getGate(connectionId);
  const now = Date.now();
  if (startedAt <= gate.pausedAt) return;
  const sameEpisode = now - gate.pausedUntil < EPISODE_RESET_MS;
  gate.pauseMs = sameEpisode ? Math.min(gate.pauseMs * 2, PAUSE_MAX_MS) : PAUSE_BASE_MS;
  gate.pausedAt = now;
  gate.pausedUntil = now + gate.pauseMs;
  schedule(gate);
}

// Resolves "ready" when the request may be sent, "timeout" at the deadline, or "aborted".
// Returns "ready" synchronously while the account is healthy.
export function waitForGate(connectionId, { key, deadline, signal }) {
  const gate = gates.get(connectionId);
  if (signal?.aborted) return "aborted";
  if (!gate || (gate.waiting.length === 0 && Date.now() >= Math.max(gate.pausedUntil, gate.nextReleaseAt))) return "ready";
  if (Date.now() >= deadline) return "timeout";

  return new Promise((resolve) => {
    const waiter = { key };
    const onAbort = () => waiter.settle("aborted");
    const expiry = setTimeout(() => waiter.settle("timeout"), deadline - Date.now());
    waiter.settle = (outcome) => {
      clearTimeout(expiry);
      signal?.removeEventListener("abort", onAbort);
      const index = gate.waiting.indexOf(waiter);
      if (index >= 0) gate.waiting.splice(index, 1);
      schedule(gate);
      resolve(outcome);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    gate.waiting.push(waiter);
    schedule(gate);
  });
}

export const gateDepth = (connectionId) => gates.get(connectionId)?.waiting.length ?? 0;

// Holds requests while an upstream account is rate limited (429), then releases them
// fairly across API keys instead of failing every client at once.
// Opt-in through CODEX_QUEUE_MAX_WAIT_SECONDS; unset or 0 = off.
//
// After a 429 the account rests for a short fixed pause, then one request probes it.
// A rejected probe starts another pause of the same length; an accepted one ends the
// episode and the backlog drains at the release gap.

import * as log from "../utils/logger.js";

const DEFAULT_PAUSE_MS = 2_000;
const DEFAULT_GAP_MS = 500;
// Longest upstream Retry-After worth honouring; anything above is treated as the default.
const MAX_RETRY_AFTER_MS = 30_000;
// A probe with no verdict after this long counts as accepted (most 429s answer in under a second).
const PROBE_TIMEOUT_MS = 1_500;

// Route bundles can each get their own module instance; the gate must be shared.
const gates = (globalThis.__9rRateLimitGates ??= new Map());

function setting(name, fallback) {
  const raw = process.env[name];
  const value = raw ? Number(raw) : NaN;
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function getQueueMaxWaitMs(provider) {
  return provider === "codex" ? setting("CODEX_QUEUE_MAX_WAIT_SECONDS", 0) * 1000 : 0;
}

// Plan quota exhaustion lasts hours: waiting cannot help, so it keeps the account lock.
export function isWaitableRateLimit(result) {
  return result.status === 429 && !result.resetsAtMs && !/usage_limit/i.test(String(result.error || ""));
}

function getGate(connectionId) {
  let gate = gates.get(connectionId);
  if (!gate) {
    gate = { pausedAt: 0, blockedUntil: 0, episode: null, waiting: [], served: new Map(), timer: null };
    gates.set(connectionId, gate);
  }
  return gate;
}

// Marks one request as sent. During an episode it is the probe: hold the rest for its verdict.
function markSent(gate) {
  if (gate.episode) gate.episode.probes++;
  gate.blockedUntil = Date.now() + (gate.episode ? PROBE_TIMEOUT_MS : setting("CODEX_QUEUE_GAP_MS", DEFAULT_GAP_MS));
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
  gate.timer = setTimeout(() => {
    const waiter = takeNext(gate);
    gate.served.set(waiter.key, Date.now());
    markSent(gate);
    waiter.settle("ready");
  }, Math.max(0, gate.blockedUntil - Date.now()));
}

// Records an upstream 429 for a request sent at `sentAt`. Requests already in flight when
// the pause began belong to the same rejection and must not restart it.
export function pauseGate(connectionId, sentAt, retryAfterMs = 0) {
  const gate = getGate(connectionId);
  if (sentAt <= gate.pausedAt) return;
  const now = Date.now();
  const pauseMs = retryAfterMs > 0 && retryAfterMs <= MAX_RETRY_AFTER_MS ? retryAfterMs : setting("CODEX_QUEUE_PAUSE_MS", DEFAULT_PAUSE_MS);
  gate.episode ??= { startedAt: now, probes: 0 };
  gate.pausedAt = now;
  gate.blockedUntil = now + pauseMs;
  schedule(gate);
}

// Records that upstream accepted a request sent at `sentAt`: the episode is over.
export function resumeGate(connectionId, sentAt) {
  const gate = gates.get(connectionId);
  if (!gate?.episode || sentAt <= gate.pausedAt) return;
  const { startedAt, probes } = gate.episode;
  log.info("QUEUE", `rate limit cleared after ${((Date.now() - startedAt) / 1000).toFixed(1)}s | ${probes} probes | ${gate.waiting.length} waiting`);
  gate.episode = null;
  gate.blockedUntil = Date.now() + setting("CODEX_QUEUE_GAP_MS", DEFAULT_GAP_MS);
  schedule(gate);
}

// Resolves "ready" when the request may be sent, "timeout" at the deadline, or "aborted".
// Returns "ready" synchronously while the account is healthy.
export function waitForGate(connectionId, { key, deadline, signal }) {
  const gate = gates.get(connectionId);
  if (signal?.aborted) return "aborted";
  if (!gate) return "ready";
  if (gate.waiting.length === 0 && Date.now() >= gate.blockedUntil) {
    if (gate.episode) markSent(gate);
    return "ready";
  }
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

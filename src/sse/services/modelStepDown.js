// Per-API-key model step-down while a Codex model is overloaded (503).
// Opt-in through CODEX_MODEL_FALLBACKS, e.g. "gpt-6.2-sol:gpt-6.1-sol,gpt-6.1-sol:gpt-6-sol".
// Repeat a model to list several targets for it, in order of preference.
// A key that was stepped down stays on the lower model for a while, so a conversation does
// not flip between models (and prompt caches) on every turn. Other keys are unaffected.

const MAX_STEPS = 2;
const REMEMBER_MS = 5 * 60 * 1000;

// Route bundles can each get their own module instance; the memory must be shared.
const remembered = (globalThis.__9rModelStepDown ??= new Map());

function getFallbackMap() {
  const fallbacks = new Map();
  for (const pair of (process.env.CODEX_MODEL_FALLBACKS || "").split(",")) {
    const [from, to] = pair.split(":").map((id) => id.trim());
    if (from && to) fallbacks.set(from, [...(fallbacks.get(from) || []), to]);
  }
  return fallbacks;
}

export const isStepDownEnabled = (provider) => provider === "codex" && getFallbackMap().size > 0;

// Returns [model, first, second]: the model's own targets, then those of its targets.
// Just [model] when nothing is configured for it.
export function getStepDownChain(provider, model) {
  if (provider !== "codex") return [model];
  const fallbacks = getFallbackMap();
  const [, base, suffix] = model.match(/^(.*?)(?:\[[^\]]+\])?(\([^()]+\))?$/);
  const ids = new Set([base]);
  // A Set visits entries added while iterating, so this walks targets breadth-first.
  for (const id of ids) {
    for (const target of fallbacks.get(id) || []) ids.add(target);
  }
  return [model, ...[...ids].slice(1, MAX_STEPS + 1).map((id) => id + (suffix || ""))];
}

const memoryKey = (apiKey, model) => `${apiKey || "local"}|${model}`;

export function recallStepDown(apiKey, model) {
  const key = memoryKey(apiKey, model);
  const entry = remembered.get(key);
  if (entry && entry.until <= Date.now()) remembered.delete(key);
  return entry && entry.until > Date.now() ? entry.model : null;
}

export function rememberStepDown(apiKey, model, lowerModel) {
  remembered.set(memoryKey(apiKey, model), { model: lowerModel, until: Date.now() + REMEMBER_MS });
}

export function forgetStepDown(apiKey, model) {
  remembered.delete(memoryKey(apiKey, model));
}

// Reasoning items are encrypted by the model that produced them. Returns a body without
// them, or null when there is nothing to drop.
export function withoutReasoningItems(body) {
  if (!Array.isArray(body.input)) return null;
  const input = body.input.filter((item) => item?.type !== "reasoning");
  return input.length < body.input.length ? { ...body, input } : null;
}

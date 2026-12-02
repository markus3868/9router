// Per-API-key model step-down while a Codex model is overloaded (503).
// Opt-in through CODEX_MODEL_FALLBACKS, e.g. "gpt-6.2-sol:gpt-6.1-sol,gpt-6.1-sol:gpt-6-sol".
// A key that was stepped down stays on the lower model for a while, so a conversation does
// not flip between models (and prompt caches) on every turn. Other keys are unaffected.

const MAX_STEPS = 2;
const REMEMBER_MS = 5 * 60 * 1000;

// Route bundles can each get their own module instance; the memory must be shared.
const remembered = (globalThis.__9rModelStepDown ??= new Map());

function getFallbackMap() {
  const pairs = (process.env.CODEX_MODEL_FALLBACKS || "").split(",").map((pair) => pair.split(":").map((id) => id.trim()));
  return new Map(pairs.filter(([from, to]) => from && to));
}

export const isStepDownEnabled = (provider) => provider === "codex" && getFallbackMap().size > 0;

// Returns [model, lower, lowerStill]; just [model] when nothing is configured for it.
export function getStepDownChain(provider, model) {
  if (provider !== "codex") return [model];
  const fallbacks = getFallbackMap();
  const [, base, suffix] = model.match(/^(.*?)(?:\[[^\]]+\])?(\([^()]+\))?$/);
  const ids = [base];
  while (ids.length <= MAX_STEPS) {
    const next = fallbacks.get(ids.at(-1));
    if (!next || ids.includes(next)) break;
    ids.push(next);
  }
  return [model, ...ids.slice(1).map((id) => id + (suffix || ""))];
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

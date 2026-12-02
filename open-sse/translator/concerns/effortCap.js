// Concern: per-instance ceiling on the reasoning effort a client may request.
// Opt-in through MAX_REASONING_EFFORT (e.g. "high"); unset or unknown = no ceiling.
// Only discrete levels are lowered. Token budgets and none/auto pass through.

import { EFFORT_LEVELS } from "./thinking.js";

// "ultra" is a Codex-only level above max, absent from the shared budget map.
const RANKED_LEVELS = [...EFFORT_LEVELS, "ultra"];

const rankOf = (level) => RANKED_LEVELS.indexOf(String(level ?? "").trim().toLowerCase());

// Returns the level to use: the ceiling when `level` exceeds it, else `level` unchanged.
export function capEffort(level) {
  const ceiling = rankOf(process.env.MAX_REASONING_EFFORT);
  if (ceiling < 0 || rankOf(level) <= ceiling) return level;
  return RANKED_LEVELS[ceiling];
}

// Returns body with every effort field capped; same reference when nothing changed.
export function capBodyEffort(body) {
  if (!body || typeof body !== "object") return body;
  const patch = {};
  const topLevel = capEffort(body.reasoning_effort);
  if (topLevel !== body.reasoning_effort) patch.reasoning_effort = topLevel;
  for (const key of ["reasoning", "output_config"]) {
    const effort = body[key]?.effort;
    const capped = capEffort(effort);
    if (capped !== effort) patch[key] = { ...body[key], effort: capped };
  }
  return Object.keys(patch).length > 0 ? { ...body, ...patch } : body;
}

// Caps a "model(level)" thinking suffix: "gpt-6.2-sol(xhigh)" → "gpt-6.2-sol(high)".
export function capModelSuffix(model) {
  if (typeof model !== "string") return model;
  return model.replace(/\(([^()]+)\)\s*$/, (suffix, level) => {
    const capped = capEffort(level);
    return capped === level ? suffix : `(${capped})`;
  });
}

// Codex overload (503): step down to a lower model, remembered per API key.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  keys: {},
  handleChatCore: vi.fn(),
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: true })),
  getProviderCredentials: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false }),
  getModelAliases: async () => ({}),
  getComboByName: async () => null,
  getProviderNodes: async () => [],
  getCombos: async () => [],
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async (k) => mocks.keys[k] || null }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/sse/services/auth.js", async (importOriginal) => ({
  ...await importOriginal(),
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: mocks.markAccountUnavailable,
  clearAccountError: vi.fn(),
  extractApiKey: (request) => request.headers.get("Authorization")?.slice(7) || null,
  getValidatedApiKeyRecord: async () => null,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_p, c) => c,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));

const { handleChat } = await import("../../src/sse/handlers/chat.js");

const ok = () => ({ success: true, response: new Response("ok") });
const fail = (status, error, extra = {}) => ({ success: false, status, error, response: new Response(error, { status }), ...extra });
const LIMITED = () => fail(429, '{"error":{"code":"route_rate_limit_exceeded","message":"Rate limit exceeded"}}');

const send = (key = "key-a", model = "cx/gpt-6.1-terra", signal) => handleChat(new Request("http://localhost/v1/responses", {
  method: "POST",
  headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
  body: JSON.stringify({ model, input: [{ type: "message", role: "user", content: "hi" }] }),
  signal,
}));


const OVERLOADED = () => fail(503, '{"error":{"code":"service_unavailable"}}');
const modelsTried = () => mocks.handleChatCore.mock.calls.map(([args]) => args.modelInfo.model);
// Upstream double: only the listed models are overloaded.
const overload = (...models) => mocks.handleChatCore.mockImplementation(async ({ modelInfo }) => (models.includes(modelInfo.model) ? OVERLOADED() : ok()));

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.handleChatCore.mockReset();
  mocks.keys = {};
  globalThis.__9rModelStepDown.clear();
  vi.stubEnv("CODEX_MODEL_FALLBACKS", "gpt-6.2-sol:gpt-6.1-sol,gpt-6.1-sol:gpt-6-sol,gpt-6.1-terra:gpt-6-sol,gpt-6-sol:gpt-6-luna");
  mocks.getProviderCredentials.mockImplementation(async (_p, excluded) => (excluded.has("c1") ? null : { connectionId: "c1", connectionName: "acc" }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("steps down within the same request, one in-place retry, no account lock", async () => {
  overload("gpt-6.2-sol");
  expect((await send("a", "cx/gpt-6.2-sol")).status).toBe(200);
  expect(modelsTried()).toEqual(["gpt-6.2-sol", "gpt-6.1-sol"]);
  expect(mocks.handleChatCore.mock.calls[0][0].overloadRetries).toBe(1);
  expect(mocks.markAccountUnavailable).not.toHaveBeenCalled();
});

it("remembers only for that key, then returns to the requested model", async () => {
  overload("gpt-6.1-terra");
  await send("a");
  mocks.handleChatCore.mockClear();
  await send("a");
  expect(modelsTried()).toEqual(["gpt-6-sol"]);
  mocks.handleChatCore.mockClear();
  await send("b");
  expect(modelsTried()).toEqual(["gpt-6.1-terra", "gpt-6-sol"]);
  await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
  mocks.handleChatCore.mockClear();
  overload();
  await send("a");
  expect(modelsTried()).toEqual(["gpt-6.1-terra"]);
});

it("drops the memory when the lower model fails and tries the rest, then the original", async () => {
  overload("gpt-6.1-terra");
  await send("a");
  mocks.handleChatCore.mockClear();
  overload("gpt-6-sol", "gpt-6-luna");
  expect((await send("a")).status).toBe(200);
  expect(modelsTried()).toEqual(["gpt-6-sol", "gpt-6-luna", "gpt-6.1-terra"]);
  mocks.handleChatCore.mockClear();
  await send("a");
  expect(modelsTried()).toEqual(["gpt-6.1-terra"]);
});

it("stops after two steps and returns the overload", async () => {
  overload("gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol");
  expect((await send("a", "cx/gpt-6.2-sol")).status).toBe(503);
  expect(modelsTried()).toEqual(["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol"]);
});

it("does not step down or remember on a 429", async () => {
  mocks.handleChatCore.mockImplementation(async () => LIMITED());
  expect((await send("a")).status).toBe(429);
  expect(modelsTried()).toEqual(["gpt-6.1-terra"]);
  expect(mocks.markAccountUnavailable).toHaveBeenCalledTimes(1);
  // An account already locked by that 429 surfaces as 503, which is not an overload.
  mocks.handleChatCore.mockClear();
  mocks.getProviderCredentials.mockResolvedValue({ allRateLimited: true, retryAfter: new Date().toISOString(), retryAfterHuman: "soon", lastError: "429" });
  expect((await send("a")).status).toBe(503);
  expect(mocks.getProviderCredentials.mock.calls.map((c) => c[2])).toEqual(["gpt-6.1-terra", "gpt-6.1-terra", "gpt-6.1-terra"]);
  expect(globalThis.__9rModelStepDown.size).toBe(0);
});

it("never sends a restricted key to a model it may not call", async () => {
  mocks.keys.a = { id: "k", name: "a", access: { restricted: true, allow: ["cx/gpt-6.1-terra"] } };
  overload("gpt-6.1-terra");
  expect((await send("a")).status).toBe(503);
  expect(modelsTried()).toEqual(["gpt-6.1-terra"]);
});

it("resends without reasoning items when a model rejects another model's", async () => {
  const inputs = [];
  mocks.handleChatCore.mockImplementation(async ({ body, modelInfo }) => {
    inputs.push([modelInfo.model, body.input.map((item) => item.type)]);
    if (modelInfo.model === "gpt-6.1-terra") return OVERLOADED();
    return body.input.some((item) => item.type === "reasoning") ? fail(400, "invalid_encrypted_content: encrypted_content could not be verified") : ok();
  });
  mocks.markAccountUnavailable.mockResolvedValueOnce({ shouldFallback: false });
  const response = await handleChat(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { Authorization: "Bearer a", "content-type": "application/json" },
    body: JSON.stringify({ model: "cx/gpt-6.1-terra", input: [{ type: "reasoning", encrypted_content: "x" }, { type: "message", role: "user", content: "hi" }] }),
  }));
  expect(response.status).toBe(200);
  expect(inputs.at(-1)).toEqual(["gpt-6-sol", ["message"]]);
});

it("behaves as before when unset", async () => {
  vi.stubEnv("CODEX_MODEL_FALLBACKS", "");
  overload("gpt-6.1-terra");
  expect((await send("a")).status).toBe(503);
  expect(modelsTried()).toEqual(["gpt-6.1-terra"]);
  expect(mocks.handleChatCore.mock.calls[0][0].overloadRetries).toBeNull();
  expect(mocks.markAccountUnavailable).toHaveBeenCalledTimes(1);
});

it("tries several targets of one model in order, then those of its targets", async () => {
  const { getStepDownChain } = await import("../../src/sse/services/modelStepDown.js");
  vi.stubEnv("CODEX_MODEL_FALLBACKS", "gpt-6-sol:gpt-6.1-terra,gpt-6.1-terra:gpt-6.2-sol,gpt-6.1-terra:gpt-6.1-sol,gpt-6.2-sol:gpt-6.1-terra,gpt-6.2-sol:gpt-6.1-sol");
  expect(getStepDownChain("codex", "gpt-6.1-terra")).toEqual(["gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.1-sol"]);
  expect(getStepDownChain("codex", "gpt-6.2-sol(high)")).toEqual(["gpt-6.2-sol(high)", "gpt-6.1-terra(high)", "gpt-6.1-sol(high)"]);
  expect(getStepDownChain("codex", "gpt-6-sol")).toEqual(["gpt-6-sol", "gpt-6.1-terra", "gpt-6.2-sol"]);
  expect(getStepDownChain("codex", "gpt-6.2-astra")).toEqual(["gpt-6.2-astra"]);
  overload("gpt-6.1-terra", "gpt-6.2-sol");
  expect((await send("a")).status).toBe(200);
  expect(modelsTried()).toEqual(["gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.1-sol"]);
});

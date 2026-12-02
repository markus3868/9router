// Codex 429 queue: holds and retries requests while the account is rate limited.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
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
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async () => null }));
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
const { pauseGate, resumeGate, waitForGate } = await import("../../src/sse/services/rateLimitGate.js");

const ok = () => ({ success: true, response: new Response("ok") });
const fail = (status, error, extra = {}) => ({ success: false, status, error, response: new Response(error, { status }), ...extra });
const LIMITED = () => fail(429, '{"error":{"code":"route_rate_limit_exceeded","message":"Rate limit exceeded"}}');

const send = (key = "key-a", model = "cx/gpt-6.1-terra", signal) => handleChat(new Request("http://localhost/v1/responses", {
  method: "POST",
  headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
  body: JSON.stringify({ model, input: [{ type: "message", role: "user", content: "hi" }] }),
  signal,
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.handleChatCore.mockReset();
  globalThis.__9rRateLimitGates.clear();
  vi.stubEnv("CODEX_QUEUE_MAX_WAIT_SECONDS", "60");
  vi.stubEnv("CODEX_QUEUE_PAUSE_MS", "8000");
  vi.stubEnv("CODEX_QUEUE_GAP_MS", "3000");
  mocks.getProviderCredentials.mockImplementation(async (_p, excluded) => (excluded.has("c1") ? null : { connectionId: "c1", connectionName: "acc" }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("handler", () => {
  it("retries a transient 429 from the client's original body, without locking the account", async () => {
    mocks.handleChatCore.mockImplementationOnce(async ({ body }) => { body.input.unshift("mutated"); return LIMITED(); });
    mocks.handleChatCore.mockImplementationOnce(async ({ body }) => { expect(body.input).toHaveLength(1); return ok(); });
    const pending = send();
    await vi.advanceTimersByTimeAsync(7_900);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect((await pending).status).toBe(200);
    expect(mocks.markAccountUnavailable).not.toHaveBeenCalled();
  });

  it("holds other keys and models during the pause", async () => {
    mocks.handleChatCore.mockResolvedValueOnce(LIMITED()).mockResolvedValue(ok());
    const a = send("key-a");
    await vi.advanceTimersByTimeAsync(100);
    const b = send("key-b", "cx/gpt-6.2-sol");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect([(await a).status, (await b).status]).toEqual([200, 200]);
  });

  it("gives up at the deadline with the upstream 429", async () => {
    mocks.handleChatCore.mockImplementation(async () => LIMITED());
    const pending = send();
    await vi.advanceTimersByTimeAsync(61_000);
    expect((await pending).status).toBe(429);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(8);
    expect(mocks.markAccountUnavailable).not.toHaveBeenCalled();
  });

  it.each([
    ["plan quota with a reset time", () => fail(429, "usage_limit_reached", { resetsAtMs: Date.now() + 3.6e6 })],
    ["plan quota without a reset time", () => fail(429, '{"error":{"type":"usage_limit_reached"}}')],
    ["503", () => fail(503, "overloaded")],
  ])("keeps the existing lock path for %s", async (_name, result) => {
    mocks.handleChatCore.mockImplementation(async () => result());
    const status = (await send()).status;
    expect(status).toBe(result().status);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
    expect(mocks.markAccountUnavailable).toHaveBeenCalledTimes(1);
  });

  it.each(["", "0"])("is off when the wait is %j", async (value) => {
    vi.stubEnv("CODEX_QUEUE_MAX_WAIT_SECONDS", value);
    mocks.handleChatCore.mockImplementation(async () => LIMITED());
    expect((await send()).status).toBe(429);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
    expect(mocks.markAccountUnavailable).toHaveBeenCalledTimes(1);
  });

  it("stops when the client disconnects while queued", async () => {
    mocks.handleChatCore.mockImplementation(async () => LIMITED());
    const client = new AbortController();
    const pending = send("key-a", undefined, client.signal);
    await vi.advanceTimersByTimeAsync(1_000);
    client.abort();
    expect((await pending).status).toBe(499);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
  });
});

describe("gate", () => {
  const wait = (key, order) => Promise.resolve(waitForGate("c", { key, deadline: Date.now() + 60_000 })).then(() => order.push(key));

  it("alternates between keys instead of draining one key's backlog", async () => {
    pauseGate("c", Date.now());
    const order = [];
    for (const key of ["a", "a", "a", "b"]) wait(key, order);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(order).toEqual(["a", "b", "a", "a"]);
  });

  it("keeps the same pause after a rejected probe, then drains quickly once one is accepted", async () => {
    pauseGate("c", Date.now());
    const order = [];
    for (const key of ["a", "b", "c", "d"]) wait(key, order);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(order).toEqual(["a"]);
    pauseGate("c", Date.now());
    await vi.advanceTimersByTimeAsync(8_000);
    expect(order).toEqual(["a", "b"]);
    resumeGate("c", Date.now());
    await vi.advanceTimersByTimeAsync(6_000);
    expect(order).toEqual(["a", "b", "c", "d"]);
  });

  it("honours a short upstream Retry-After and ignores an absurd one", async () => {
    const order = [];
    pauseGate("c", Date.now(), 1_000);
    wait("a", order);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(order).toEqual(["a"]);
    pauseGate("c", Date.now(), 3_600_000);
    wait("b", order);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(order).toEqual(["a", "b"]);
  });

  it("does not lengthen the pause for requests already in flight", async () => {
    const sentAt = Date.now() - 1;
    pauseGate("c", sentAt);
    for (let i = 0; i < 5; i++) pauseGate("c", sentAt);
    const order = [];
    wait("a", order);
    await vi.advanceTimersByTimeAsync(8_100);
    expect(order).toEqual(["a"]);
  });
});

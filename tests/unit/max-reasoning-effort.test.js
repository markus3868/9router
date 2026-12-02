import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { fmtThink } from "../../src/sse/utils/logger.js";

const { executeMock, forcedSSEToJsonMock, lineMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  forcedSSEToJsonMock: vi.fn(),
  lineMock: vi.fn(),
}));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({
    noAuth: true,
    execute: executeMock,
  }),
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  }),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));

vi.mock("../../open-sse/handlers/chatCore/sseToJsonHandler.js", () => ({
  handleForcedSSEToJson: forcedSSEToJsonMock,
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

async function outboundEffort(model, fields = {}, { format = "openai-responses", userAgent = "codex-cli/0.144.1", providerThinking = null } = {}) {
  const body = {
    model,
    ...(format === "openai-responses" ? { input: "hello" } : { messages: [{ role: "user", content: "hello" }] }),
    stream: false,
    ...fields,
  };

  await handleChatCore({
    body,
    modelInfo: { provider: "codex", model },
    credentials: { accessToken: "test-token", providerSpecificData: {} },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), line: lineMock, fmtThink },
    connectionId: "test-connection",
    rtkEnabled: false,
    headroomEnabled: false,
    cavemanEnabled: false,
    ponytailEnabled: false,
    pxpipeEnabled: false,
    sourceFormatOverride: format,
    providerThinking,
    clientRawRequest: {
      endpoint: "/v1/responses",
      body,
      headers: {
        accept: "application/json",
        "user-agent": userAgent,
      },
    },
  });

  const sent = executeMock.mock.calls.at(-1)[0].body;
  return new CodexExecutor().transformRequest(sent.model, sent, true, {}).reasoning.effort;
}

describe("MAX_REASONING_EFFORT", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("MAX_REASONING_EFFORT", "high");
    executeMock.mockResolvedValue({
      response: new Response("", { status: 200 }),
      url: "https://chatgpt.com/backend-api/codex/responses",
      headers: {},
      transformedBody: null,
    });
    forcedSSEToJsonMock.mockResolvedValue({ success: true, response: new Response("{}", { status: 200 }) });
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each(["xhigh", "max", "ultra", "XHIGH"])("lowers Codex passthrough %s to high", async (effort) => {
    expect(await outboundEffort("gpt-6.2-sol", { reasoning: { effort, summary: "detailed" } })).toBe("high");
    expect(lineMock.mock.calls[0][2]).toContain("THINK:high");
  });

  it.each(["low", "medium", "high"])("keeps %s", async (effort) => {
    expect(await outboundEffort("gpt-6.2-sol", { reasoning: { effort } })).toBe(effort);
  });

  it.each(["xhigh", "max"])("lowers translated chat completions %s", async (effort) => {
    expect(await outboundEffort("gpt-6.2-sol", { reasoning_effort: effort }, { format: "openai", userAgent: "curl" })).toBe("high");
  });

  it("lowers Claude output_config.effort", async () => {
    const fields = { max_tokens: 1000, output_config: { effort: "max" } };
    expect(await outboundEffort("gpt-6.2-sol", fields, { format: "claude", userAgent: "curl" })).toBe("high");
  });

  it("lowers model suffixes and provider defaults", async () => {
    expect(await outboundEffort("gpt-6.2-sol(ultra)")).toBe("high");
    expect(await outboundEffort("gpt-5.3-codex-xhigh")).toBe("high");
    expect(await outboundEffort("gpt-6.2-sol", {}, { providerThinking: { mode: "max" } })).toBe("high");
  });

  it.each(["", "bogus"])("does not limit when set to %j", async (value) => {
    vi.stubEnv("MAX_REASONING_EFFORT", value);
    expect(await outboundEffort("gpt-6.2-sol", { reasoning: { effort: "xhigh" } })).toBe("xhigh");
    expect(await outboundEffort("gpt-6.2-sol(max)")).toBe("max");
  });
});

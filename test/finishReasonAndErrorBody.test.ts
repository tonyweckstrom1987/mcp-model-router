import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from "undici";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server/createServer.js";
import { AppConfigSchema } from "../src/config/schema.js";
import { Db } from "../src/lib/db.js";
import { budgetFor } from "../src/lib/budget.js";
import { callChatCompletion } from "../src/lib/openaiClient.js";
import { routeAndComplete } from "../src/router/routeAndComplete.js";
import { budgetDay } from "../src/lib/limits.js";

const BASE = "http://litellm.local:4000";

function makeConfig(fallbackModel?: string) {
  return AppConfigSchema.parse({
    provider: { baseUrl: BASE, apiKey: "test-key-not-real" },
    tasks: { general: { model: "primary", ...(fallbackModel ? { fallbackModel } : {}) } },
    usage: { baseUrl: BASE },
  });
}

describe("truncated answers and HTTP 200 error bodies", () => {
  let mockAgent: MockAgent;
  const originalDispatcher = getGlobalDispatcher();
  let db: Db;

  beforeEach(() => {
    mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    setGlobalDispatcher(mockAgent);
    db = new Db(":memory:");
  });

  afterEach(async () => {
    setGlobalDispatcher(originalDispatcher);
    await mockAgent.close();
    db.close();
  });

  const reply = (body: unknown, status = 200) =>
    mockAgent.get(BASE).intercept({ path: "/chat/completions", method: "POST" }).reply(status, body as object);

  const call = () =>
    callChatCompletion({ baseUrl: BASE, model: "m", messages: [{ role: "user", content: "hi" }], budget: budgetFor(db) });

  async function callTool(args: Record<string, unknown>) {
    const server = createServer(makeConfig(), db);
    const client = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const res = await client.callTool({ name: "route_and_complete", arguments: args });
    await client.close();
    const text = (res.content as Array<{ type: string; text: string }>).map((c) => c.text).join("");
    return { isError: res.isError === true, text };
  }

  describe("finish_reason", () => {
    it("exposes finishReason 'length' from callChatCompletion", async () => {
      reply({ choices: [{ message: { content: "The answer is" }, finish_reason: "length" }] });
      const result = await call();
      expect(result.text).toBe("The answer is");
      expect(result.finishReason).toBe("length");
    });

    it("passes finishReason through routeAndComplete", async () => {
      reply({ choices: [{ message: { content: "The answer is" }, finish_reason: "length" }] });
      const result = await routeAndComplete(makeConfig(), { taskType: "general", prompt: "hi", maxTokens: 16 }, db);
      expect(result.usedFallback).toBe(false);
      expect(result.finishReason).toBe("length");
    });

    it("leaves finishReason undefined when the provider sends none or a non-string", async () => {
      reply({ choices: [{ message: { content: "ok" }, finish_reason: 42 }] });
      expect((await call()).finishReason).toBeUndefined();
      reply({ choices: [{ message: { content: "ok" } }] });
      expect((await call()).finishReason).toBeUndefined();
    });

    it("route_and_complete tool marks a length-truncated answer", async () => {
      reply({ choices: [{ message: { content: "The answer is" }, finish_reason: "length" }] });
      const { isError, text } = await callTool({ taskType: "general", prompt: "hi", maxTokens: 16 });
      expect(isError).toBe(false);
      expect(text).toContain("The answer is");
      expect(text).toContain("truncated (max_tokens reached)");
    });

    it("route_and_complete tool does not mark a normally finished answer", async () => {
      reply({ choices: [{ message: { content: "Done." }, finish_reason: "stop" }] });
      const { text } = await callTool({ taskType: "general", prompt: "hi" });
      expect(text).not.toContain("truncated");
    });
  });

  describe("HTTP 200 with an error body", () => {
    it("reports the provider error message instead of an empty response", async () => {
      reply({ error: { message: "Upstream provider overloaded", type: "server_error", code: 503 } });
      const err = (await call().catch((e: unknown) => e)) as Error & { code?: string };
      expect(err).toBeInstanceOf(Error);
      expect(err.code).toBe("provider_error");
      expect(err.message).toContain("Upstream provider overloaded");
      expect(err.message).not.toContain("empty response");
    });

    it("accepts a plain string error", async () => {
      reply({ error: "rate limited upstream" });
      const err = (await call().catch((e: unknown) => e)) as Error;
      expect(err.message).toContain("rate limited upstream");
    });

    it("cleans and bounds the provider message", async () => {
      const noisy = "line one\n\tline\u0000two\u001b[31m " + "x".repeat(2000);
      reply({ error: { message: noisy } });
      const err = (await call().catch((e: unknown) => e)) as Error;
      expect(err.message).not.toMatch(/[\u0000-\u001f\u007f]/);
      expect(err.message).toContain("line one line two");
      expect(err.message.length).toBeLessThan(400);
    });

    it("keeps the budget reservation even if the error body carries usage", async () => {
      // Reservation = input estimate + max_tokens: "Hei" => ceil(3/3) + 4 = 5, max_tokens 100 => 105.
      reply({ error: { message: "boom" }, usage: { total_tokens: 5 } });
      await callChatCompletion({
        baseUrl: BASE,
        model: "m",
        maxTokens: 100,
        messages: [{ role: "user", content: "Hei" }],
        budget: budgetFor(db),
      }).catch(() => undefined);
      expect(db.getReservedTokens(budgetDay(new Date()))).toBe(105);
    });

    it("route_and_complete tool shows the provider error", async () => {
      reply({ error: { message: "Upstream provider overloaded" } });
      const { isError, text } = await callTool({ taskType: "general", prompt: "hi" });
      expect(isError).toBe(true);
      expect(text).toContain("Upstream provider overloaded");
      expect(text).not.toContain("empty response");
    });
  });
});

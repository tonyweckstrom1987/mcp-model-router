import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createServer } from "../src/server/createServer.js";
import { startHttpTransport } from "../src/transport/http.js";
import { InFlightRequests } from "../src/transport/inFlight.js";
import { AppConfigSchema, type AppConfig } from "../src/config/schema.js";
import { Db } from "../src/lib/db.js";
import { DAILY_TOKEN_BUDGET, budgetDay } from "../src/lib/limits.js";

/**
 * End to end with the official MCP client over the real Streamable HTTP transport (the way a remote
 * client reaches the router), against a fake OpenAI-compatible provider on localhost. The other tests
 * use the in-memory transport; this one goes through HTTP, bearer auth and JSON-RPC framing.
 * No network outside 127.0.0.1 and no real model.
 */
const TOKEN = "e".repeat(32) + "-official-client-e2e";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PACKAGE_VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

interface ProviderCall {
  model: string;
  prompt: string;
}

interface FakeProvider {
  baseUrl: string;
  calls: ProviderCall[];
  aborted: string[];
  peak: number;
  reset(): void;
  close(): Promise<void>;
}

/** Models: "fail" answers 500, "slow" answers after 3 s, anything else answers at once and echoes the prompt. */
async function startProvider(): Promise<FakeProvider> {
  const state = { calls: [] as ProviderCall[], aborted: [] as string[], peak: 0, open: 0 };
  const server: Server = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body) as { model: string; messages: Array<{ role: string; content: string }> };
      const prompt = parsed.messages.filter((m) => m.role === "user").map((m) => m.content).join("\n");
      state.calls.push({ model: parsed.model, prompt });
      state.open++;
      state.peak = Math.max(state.peak, state.open);
      let finished = false;
      const finish = () => {
        if (!finished) {
          finished = true;
          state.open--;
        }
      };
      res.on("close", () => {
        if (!res.writableEnded) state.aborted.push(parsed.model);
        finish();
      });
      if (parsed.model === "fail") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "boom" } }));
        return;
      }
      const answer = () => {
        if (res.destroyed) return;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: parsed.model,
            choices: [{ message: { content: `answer from ${parsed.model} to: ${prompt}` }, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
          }),
        );
      };
      // A short delay on normal answers lets parallel calls overlap, so the peak is meaningful.
      setTimeout(answer, parsed.model === "slow" ? 3000 : 60);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    get calls() {
      return state.calls;
    },
    get aborted() {
      return state.aborted;
    },
    get peak() {
      return state.peak;
    },
    reset() {
      state.calls.length = 0;
      state.aborted.length = 0;
      state.peak = 0;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function config(baseUrl: string): AppConfig {
  return AppConfigSchema.parse({
    provider: { baseUrl: `${baseUrl}/v1`, timeoutMs: 10_000 },
    tasks: {
      general: { model: "model-a" },
      code: { model: "model-b" },
      withFallback: { model: "fail", fallbackModel: "model-c" },
      noFallback: { model: "fail" },
      slow: { model: "slow", fallbackModel: "model-c" },
    },
    usage: { baseUrl: `${baseUrl}/v1` },
  });
}

async function startRouter(cfg: AppConfig, db: Db, inFlight?: InFlightRequests): Promise<{ server: Server; url: URL }> {
  const server = startHttpTransport(() => createServer(cfg, db), { host: "127.0.0.1", port: 0, authToken: TOKEN, inFlight });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: new URL(`http://127.0.0.1:${port}/mcp`) };
}

async function connect(url: URL, token: string = TOKEN): Promise<Client> {
  const client = new Client({ name: "official-client-e2e", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

function texts(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content.map((c) => c.text ?? "").join("");
}

describe("official MCP client over Streamable HTTP, fake provider", () => {
  let provider: FakeProvider;
  let router: { server: Server; url: URL };
  let db: Db;
  let client: Client;
  const inFlight = new InFlightRequests();

  beforeAll(async () => {
    provider = await startProvider();
    db = new Db(":memory:");
    router = await startRouter(config(provider.baseUrl), db, inFlight);
    client = await connect(router.url);
  });

  afterAll(async () => {
    await client.close();
    await new Promise<void>((r) => router.server.close(() => r()));
    await provider.close();
  });

  beforeEach(() => provider.reset());

  it("connects with the bearer token and reports the server name and version", () => {
    // The version comes from package.json, so the test does not break at the next version bump.
    expect(client.getServerVersion()).toMatchObject({ name: "mcp-model-router", version: PACKAGE_VERSION });
  });

  it("refuses a client with a wrong token before any MCP message is handled", async () => {
    await expect(connect(router.url, "w".repeat(40))).rejects.toThrow();
    expect(provider.calls).toHaveLength(0);
  });

  it("lists the four tools with the schema a client needs", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["get_usage", "list_models", "route_and_complete", "run_eval"]);
    const route = tools.find((t) => t.name === "route_and_complete")!;
    expect(route.inputSchema.required).toEqual(expect.arrayContaining(["taskType", "prompt"]));
  });

  it("routes each task type to its own model", async () => {
    const a = await client.callTool({ name: "route_and_complete", arguments: { taskType: "general", prompt: "one" } });
    const b = await client.callTool({ name: "route_and_complete", arguments: { taskType: "code", prompt: "two" } });
    expect(a.isError).toBeFalsy();
    expect(texts(a)).toContain("answer from model-a to: one");
    expect(texts(a)).toContain("model: model-a");
    expect(texts(b)).toContain("answer from model-b to: two");
    expect(provider.calls).toEqual([
      { model: "model-a", prompt: "one" },
      { model: "model-b", prompt: "two" },
    ]);
  });

  it("uses the fallback model once when the primary fails and says so in the answer", async () => {
    const r = await client.callTool({ name: "route_and_complete", arguments: { taskType: "withFallback", prompt: "hi" } });
    expect(r.isError).toBeFalsy();
    expect(texts(r)).toContain("answer from model-c");
    expect(texts(r)).toContain("(fallback used)");
    expect(texts(r)).toContain("primary model error:");
    expect(provider.calls.map((c) => c.model)).toEqual(["fail", "model-c"]);
  });

  it("returns a tool error, not a transport error, when the primary fails and no fallback is set", async () => {
    const r = await client.callTool({ name: "route_and_complete", arguments: { taskType: "noFallback", prompt: "hi" } });
    expect(r.isError).toBe(true);
    expect(texts(r)).toContain("route_and_complete failed:");
    expect(provider.calls.map((c) => c.model)).toEqual(["fail"]);
  });

  it("rejects an unknown task type and an inherited key without calling the provider", async () => {
    for (const taskType of ["nope", "constructor"]) {
      const r = await client.callTool({ name: "route_and_complete", arguments: { taskType, prompt: "hi" } });
      expect(r.isError).toBe(true);
      expect(texts(r)).toContain(`Unknown task type '${taskType}'`);
    }
    expect(provider.calls).toHaveLength(0);
  });

  it("keeps eight parallel calls apart: every answer belongs to its own prompt", async () => {
    const prompts = Array.from({ length: 8 }, (_, i) => `parallel-${i}`);
    const results = await Promise.all(
      prompts.map((prompt, i) =>
        client.callTool({ name: "route_and_complete", arguments: { taskType: i % 2 === 0 ? "general" : "code", prompt } }),
      ),
    );
    results.forEach((r, i) => {
      expect(r.isError).toBeFalsy();
      expect(texts(r)).toContain(`answer from ${i % 2 === 0 ? "model-a" : "model-b"} to: parallel-${i}\n`);
    });
    expect(provider.calls).toHaveLength(8);
    expect(provider.calls.map((c) => c.prompt).sort()).toEqual([...prompts].sort());
    expect(provider.peak).toBeGreaterThan(1);
  });

  it("cancelling a call rejects it on the client at once and never starts the fallback", async () => {
    const ac = new AbortController();
    const call = client.callTool({ name: "route_and_complete", arguments: { taskType: "slow", prompt: "hi" } }, undefined, {
      signal: ac.signal,
    });
    const deadline = Date.now() + 5000;
    while (provider.calls.length < 1 && Date.now() < deadline) await sleep(20);
    expect(provider.calls.map((c) => c.model)).toEqual(["slow"]);
    const cancelledAt = Date.now();
    ac.abort();
    await expect(call).rejects.toThrow();
    expect(Date.now() - cancelledAt).toBeLessThan(1000);
    await sleep(300);
    expect(provider.calls.map((c) => c.model)).toEqual(["slow"]);
  });

  // Found by this test on 23 Dec 2026: in the stateless HTTP transport every POST gets a new server
  // instance, and the client sends `notifications/cancelled` as its own POST, so it used to reach a
  // server that had never seen the request and the provider call ran to the end (and was billed).
  // The transport now keeps a registry of in-flight requests (src/transport/inFlight.ts).
  it("cancelling over stateless HTTP also aborts the provider request", async () => {
    const ac = new AbortController();
    const call = client.callTool({ name: "route_and_complete", arguments: { taskType: "slow", prompt: "hi" } }, undefined, {
      signal: ac.signal,
    });
    const deadline = Date.now() + 5000;
    while (provider.calls.length < 1 && Date.now() < deadline) await sleep(20);
    ac.abort();
    await expect(call).rejects.toThrow();
    // The provider should see the hang-up well before its own 3 s answer delay.
    const abortDeadline = Date.now() + 1500;
    while (provider.aborted.length < 1 && Date.now() < abortDeadline) await sleep(20);
    expect(provider.aborted).toEqual(["slow"]);
  });

  it("a client-side timeout also stops the provider request", async () => {
    const call = client.callTool({ name: "route_and_complete", arguments: { taskType: "slow", prompt: "hi" } }, undefined, {
      timeout: 400,
    });
    await expect(call).rejects.toThrow();
    const abortDeadline = Date.now() + 1500;
    while (provider.aborted.length < 1 && Date.now() < abortDeadline) await sleep(20);
    expect(provider.aborted).toEqual(["slow"]);
    // The fallback model is not started for a cancelled call.
    expect(provider.calls.map((c) => c.model)).toEqual(["slow"]);
  });

  it("two requests with the same id from the same address: a cancellation stops neither", async () => {
    const post = (body: unknown, signal?: AbortSignal) =>
      fetch(router.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(body),
        signal,
      });
    const callBody = {
      jsonrpc: "2.0",
      id: 41,
      method: "tools/call",
      params: { name: "route_and_complete", arguments: { taskType: "slow", prompt: "hi" } },
    };
    const hangUp = new AbortController();
    const first = post(callBody, hangUp.signal).catch(() => undefined);
    const second = post(callBody, hangUp.signal).catch(() => undefined);
    const deadline = Date.now() + 5000;
    while (provider.calls.length < 2 && Date.now() < deadline) await sleep(20);
    expect(provider.calls.map((c) => c.model)).toEqual(["slow", "slow"]);

    const cancel = await post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 41 } });
    expect(cancel.status).toBe(202);
    await sleep(400);
    expect(provider.aborted).toEqual([]);

    // A cancellation for an id nobody uses is accepted and changes nothing.
    const unknown = await post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 999999 } });
    expect(unknown.status).toBe(202);
    await sleep(100);
    expect(provider.aborted).toEqual([]);

    // Hanging up still stops both calls (the path that worked before).
    hangUp.abort();
    await Promise.all([first, second]);
    const abortDeadline = Date.now() + 1500;
    while (provider.aborted.length < 2 && Date.now() < abortDeadline) await sleep(20);
    expect(provider.aborted).toEqual(["slow", "slow"]);
  });

  it("one raw request: a cancellation from the same address stops it", async () => {
    const headers = {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const pending = fetch(router.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "raw-1",
        method: "tools/call",
        params: { name: "route_and_complete", arguments: { taskType: "slow", prompt: "hi" } },
      }),
    })
      .then((r) => r.text())
      .catch(() => "");
    const deadline = Date.now() + 5000;
    while (provider.calls.length < 1 && Date.now() < deadline) await sleep(20);
    const cancel = await fetch(router.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "raw-1" } }),
    });
    expect(cancel.status).toBe(202);
    const abortDeadline = Date.now() + 1500;
    while (provider.aborted.length < 1 && Date.now() < abortDeadline) await sleep(20);
    expect(provider.aborted).toEqual(["slow"]);
    // The original POST ends without an answer, and the fallback model is not called.
    expect(await pending).not.toContain("answer from");
    expect(provider.calls.map((c) => c.model)).toEqual(["slow"]);
  });

  it("a cancellation with a wrong token is refused and stops nothing", async () => {
    // Bearer auth runs before the cancellation is looked at (reviewer finding on #114).
    const headers = (token: string) => ({
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    });
    const hangUp = new AbortController();
    const pending = fetch(router.url, {
      method: "POST",
      headers: headers(TOKEN),
      signal: hangUp.signal,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "auth-1",
        method: "tools/call",
        params: { name: "route_and_complete", arguments: { taskType: "slow", prompt: "hi" } },
      }),
    }).catch(() => undefined);
    const deadline = Date.now() + 5000;
    while (provider.calls.length < 1 && Date.now() < deadline) await sleep(20);
    expect(provider.calls.map((c) => c.model)).toEqual(["slow"]);
    const cancelBody = JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "auth-1" } });
    for (const init of [{ headers: headers("w".repeat(40)) }, { headers: { "content-type": "application/json" } }]) {
      const refused = await fetch(router.url, { method: "POST", body: cancelBody, ...init });
      expect(refused.status).toBe(401);
    }
    await sleep(400);
    expect(provider.aborted).toEqual([]);
    // The same cancellation with the right token does stop the call, so the test would notice a registry that never matches.
    const accepted = await fetch(router.url, { method: "POST", headers: headers(TOKEN), body: cancelBody });
    expect(accepted.status).toBe(202);
    const abortDeadline = Date.now() + 1500;
    while (provider.aborted.length < 1 && Date.now() < abortDeadline) await sleep(20);
    expect(provider.aborted).toEqual(["slow"]);
    hangUp.abort();
    await pending;
  });

  it("a batch shares one transport: cancelling one request of the POST stops both", async () => {
    const headers = {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const call = (id: string) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "route_and_complete", arguments: { taskType: "slow", prompt: "hi" } },
    });
    const pending = fetch(router.url, { method: "POST", headers, body: JSON.stringify([call("b1"), call("b2")]) })
      .then((r) => r.text())
      .catch(() => "");
    const deadline = Date.now() + 5000;
    while (provider.calls.length < 2 && Date.now() < deadline) await sleep(20);
    expect(inFlight.size).toBe(2);
    const cancel = await fetch(router.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "b1" } }),
    });
    expect(cancel.status).toBe(202);
    const abortDeadline = Date.now() + 1500;
    while (provider.aborted.length < 2 && Date.now() < abortDeadline) await sleep(20);
    expect(provider.aborted).toEqual(["slow", "slow"]);
    expect(await pending).not.toContain("answer from");
  });

  it("the registry of in-flight requests is empty when nothing is running", async () => {
    const r = await client.callTool({ name: "route_and_complete", arguments: { taskType: "general", prompt: "x" } });
    expect(r.isError).toBeFalsy();
    const deadline = Date.now() + 2000;
    while (inFlight.size > 0 && Date.now() < deadline) await sleep(20);
    expect(inFlight.size).toBe(0);
  });

  it("the client still works after a cancelled call", async () => {
    const r = await client.callTool({ name: "route_and_complete", arguments: { taskType: "general", prompt: "after" } });
    expect(texts(r)).toContain("answer from model-a to: after");
  });
});

describe("official MCP client over Streamable HTTP, daily token budget", () => {
  it("refuses the call before the provider is reached, and does not use the fallback to get around the limit", async () => {
    const provider = await startProvider();
    const db = new Db(":memory:");
    // Leave less room than one call reserves (input estimate + max_tokens).
    // The router reads the real clock. If the run crosses midnight, its budget day differs from the one
    // computed here, so the next day is reserved as well when it is less than two minutes away.
    for (const day of new Set([budgetDay(new Date()), budgetDay(new Date(Date.now() + 120_000))])) {
      db.reserveTokens(day, DAILY_TOKEN_BUDGET - 100, DAILY_TOKEN_BUDGET);
    }
    const router = await startRouter(config(provider.baseUrl), db);
    const client = await connect(router.url);
    try {
      for (const taskType of ["general", "withFallback"]) {
        const r = await client.callTool({ name: "route_and_complete", arguments: { taskType, prompt: "hi" } });
        expect(r.isError).toBe(true);
        expect(texts(r)).toContain("Daily token budget would be exceeded; no call made");
      }
      expect(provider.calls).toHaveLength(0);
      // The limit is per database: a call that fits is still served (a small max_tokens fits into the 100 left).
      const small = await client.callTool({ name: "route_and_complete", arguments: { taskType: "general", prompt: "hi", maxTokens: 10 } });
      expect(small.isError).toBeFalsy();
      expect(provider.calls.map((c) => c.model)).toEqual(["model-a"]);
    } finally {
      await client.close();
      await new Promise<void>((r) => router.server.close(() => r()));
      await provider.close();
    }
  });
});

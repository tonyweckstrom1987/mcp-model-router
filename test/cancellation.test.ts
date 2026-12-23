import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server/createServer.js";
import { AppConfigSchema, type AppConfig } from "../src/config/schema.js";
import { callChatCompletion } from "../src/lib/openaiClient.js";
import { routeAndComplete } from "../src/router/routeAndComplete.js";
import { runEval } from "../src/eval/runEval.js";
import { CancelledError } from "../src/lib/limits.js";
import type { TokenBudget } from "../src/lib/budget.js";

/**
 * A real local HTTP provider that answers after `delayMs`. It records every
 * request and whether the client hung up before the answer was sent, so the
 * tests can count how many model calls really reached the provider and
 * whether a cancelled call kept running in the background.
 */
interface FakeProvider {
  baseUrl: string;
  received: number;
  completed: number;
  aborted: number;
  /** Resolves when every received request has either completed or been aborted. */
  settled(): Promise<void>;
  close(): Promise<void>;
}

async function startProvider(delayMs: number): Promise<FakeProvider> {
  const pending = new Set<Promise<void>>();
  const state = { received: 0, completed: 0, aborted: 0 };
  const server: Server = createHttpServer((req, res) => {
    state.received++;
    let done!: () => void;
    pending.add(new Promise<void>((r) => (done = r)));
    req.resume();
    const timer = setTimeout(() => {
      if (res.destroyed) return;
      state.completed++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "m", choices: [{ message: { content: "answer" } }], usage: { total_tokens: 10 } }));
      done();
    }, delayMs);
    res.on("close", () => {
      if (!res.writableEnded) {
        clearTimeout(timer);
        state.aborted++;
        done();
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    get received() {
      return state.received;
    },
    get completed() {
      return state.completed;
    },
    get aborted() {
      return state.aborted;
    },
    async settled() {
      // Give an aborted fetch a moment to close its socket, then wait for open requests.
      await new Promise((r) => setTimeout(r, 50));
      await Promise.all([...pending]);
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

function countingBudget() {
  const calls = { reserved: 0, settled: [] as Array<number | undefined> };
  const budget: TokenBudget = {
    reserve() {
      calls.reserved++;
      return { settle: (n: number | undefined) => void calls.settled.push(n) };
    },
  };
  return { budget, calls };
}

function config(baseUrl: string, extra: Record<string, unknown> = {}): AppConfig {
  return AppConfigSchema.parse({
    provider: { baseUrl, apiKey: "test-key-not-real", timeoutMs: 10_000 },
    tasks: { general: { model: "primary-model", fallbackModel: "fallback-model" } },
    usage: { baseUrl },
    ...extra,
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("client cancellation stops model calls", () => {
  let provider: FakeProvider;
  let evalDir: string;
  const originalEvalDir = process.env.EVAL_DIR;

  beforeEach(async () => {
    provider = await startProvider(1500);
    evalDir = mkdtempSync(join(tmpdir(), "mcp-model-router-cancel-"));
    process.env.EVAL_DIR = evalDir;
  });

  afterEach(async () => {
    await provider.close();
    rmSync(evalDir, { recursive: true, force: true });
    if (originalEvalDir === undefined) delete process.env.EVAL_DIR;
    else process.env.EVAL_DIR = originalEvalDir;
  });

  async function connect(cfg: AppConfig) {
    const server = createServer(cfg);
    const client = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  }

  it("route_and_complete: cancelling the MCP request aborts the provider call and skips the fallback", async () => {
    const client = await connect(config(provider.baseUrl));
    const ac = new AbortController();
    const call = client.callTool({ name: "route_and_complete", arguments: { taskType: "general", prompt: "hi" } }, undefined, {
      signal: ac.signal,
    });
    await sleep(300);
    ac.abort();
    await expect(call).rejects.toThrow();
    await provider.settled();
    await sleep(100);
    await provider.settled();
    await client.close();

    expect(provider.received).toBe(1);
    expect(provider.aborted).toBe(1);
    expect(provider.completed).toBe(0);
  });

  it("run_eval: cancelling the MCP request stops starting new calls", async () => {
    const cases = Array.from({ length: 5 }, (_, i) => ({ id: `general-0${i + 1}`, prompt: `question ${i}` }));
    writeFileSync(join(evalDir, "set.json"), JSON.stringify(cases), "utf8");
    const client = await connect(config(provider.baseUrl, { eval: { concurrency: 1 } }));
    const ac = new AbortController();
    const call = client.callTool(
      { name: "run_eval", arguments: { promptSetPath: "set.json", models: ["primary-model"] } },
      undefined,
      { signal: ac.signal },
    );
    await sleep(300);
    ac.abort();
    await expect(call).rejects.toThrow();
    // Without cancellation the remaining four calls would start one after another.
    await sleep(1800);
    await provider.settled();
    await client.close();

    expect(provider.received).toBe(1);
    expect(provider.aborted).toBe(1);
    expect(provider.completed).toBe(0);
  });

  it("callChatCompletion: an already cancelled signal makes no call and reserves nothing", async () => {
    const { budget, calls } = countingBudget();
    const ac = new AbortController();
    ac.abort();
    await expect(
      callChatCompletion({ baseUrl: provider.baseUrl, model: "m", messages: [{ role: "user", content: "hi" }], budget, signal: ac.signal }),
    ).rejects.toBeInstanceOf(CancelledError);
    expect(provider.received).toBe(0);
    expect(calls.reserved).toBe(0);
  });

  it("callChatCompletion: cancelling during the call keeps the reservation and says cancelled, not timed out", async () => {
    const { budget, calls } = countingBudget();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const err = await callChatCompletion({
      baseUrl: provider.baseUrl,
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      budget,
      timeoutMs: 10_000,
      signal: ac.signal,
    }).catch((e: unknown) => e);
    await provider.settled();

    expect(err).toBeInstanceOf(CancelledError);
    expect((err as Error).message).toMatch(/cancelled/);
    expect((err as Error).message).not.toMatch(/timed out/);
    expect(calls.reserved).toBe(1);
    expect(calls.settled).toEqual([]);
    expect(provider.aborted).toBe(1);
    expect(provider.completed).toBe(0);
  });

  it("callChatCompletion: a timeout still reports a timeout when a signal is given", async () => {
    const { budget } = countingBudget();
    const ac = new AbortController();
    const err = await callChatCompletion({
      baseUrl: provider.baseUrl,
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      budget,
      timeoutMs: 200,
      signal: ac.signal,
    }).catch((e: unknown) => e);
    await provider.settled();

    expect(err).not.toBeInstanceOf(CancelledError);
    expect((err as Error).message).toMatch(/timed out \(200 ms\)/);
  });

  it("routeAndComplete: cancellation before the call makes no call and does not try the fallback", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      routeAndComplete(config(provider.baseUrl), { taskType: "general", prompt: "hi" }, undefined, { signal: ac.signal }),
    ).rejects.toBeInstanceOf(CancelledError);
    expect(provider.received).toBe(0);
  });

  it("routeAndComplete: cancellation during the primary call does not start the fallback", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    await expect(
      routeAndComplete(config(provider.baseUrl), { taskType: "general", prompt: "hi" }, undefined, { signal: ac.signal }),
    ).rejects.toBeInstanceOf(CancelledError);
    await provider.settled();
    expect(provider.received).toBe(1);
    expect(provider.aborted).toBe(1);
  });

  it("runEval: cancellation mid-run stops new calls and rejects with CancelledError", async () => {
    const cases = Array.from({ length: 4 }, (_, i) => ({ id: `general-0${i + 1}`, prompt: `question ${i}` }));
    writeFileSync(join(evalDir, "set.json"), JSON.stringify(cases), "utf8");
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const cfg = config(provider.baseUrl, { eval: { concurrency: 2 } });
    await expect(
      runEval(cfg, { promptSetPath: "set.json", models: ["primary-model"] }, undefined, { evalDir, signal: ac.signal }),
    ).rejects.toBeInstanceOf(CancelledError);
    await provider.settled();
    expect(provider.received).toBe(2);
    expect(provider.aborted).toBe(2);
    expect(provider.completed).toBe(0);
  });
});

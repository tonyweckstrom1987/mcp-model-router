import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from "undici";
import { routeAndComplete } from "../src/router/routeAndComplete.js";
import { callChatCompletion } from "../src/lib/openaiClient.js";
import { budgetFor } from "../src/lib/budget.js";
import { budgetDay } from "../src/lib/limits.js";
import { Db } from "../src/lib/db.js";
import type { AppConfig } from "../src/config/schema.js";

function baseConfig(): AppConfig {
  return {
    server: { name: "test", version: "0.0.0" },
    provider: { baseUrl: "http://litellm.local:4000", apiKey: "", timeoutMs: 5000, kind: "litellm" },
    tasks: {
      general: { model: "primary-model", fallbackModel: "fallback-model" },
    },
    usage: { provider: "litellm", baseUrl: "http://litellm.local:4000", apiKey: "" },
    eval: { judge: { enabled: false }, pricing: {}, concurrency: 4 },
    database: { path: ":memory:" },
  };
}

const OK_BODY = {
  model: "primary-model",
  choices: [{ message: { content: "vastaus" } }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
};

/** Kanta, jonka varauksen korjaus kaatuu (esim. SQLITE_BUSY tai vain luku -kanta). */
function dbJonkaKorjausKaatuu(): Db {
  const db = new Db(":memory:");
  db.adjustReservedTokens = () => {
    throw new Error("SQLITE_BUSY: database is locked");
  };
  return db;
}

describe("budjettivarauksen korjauksen virhe onnistuneen kutsun jälkeen", () => {
  let mockAgent: MockAgent;
  const originalDispatcher = getGlobalDispatcher();

  beforeEach(() => {
    mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    setGlobalDispatcher(mockAgent);
  });

  afterEach(async () => {
    setGlobalDispatcher(originalDispatcher);
    await mockAgent.close();
    vi.restoreAllMocks();
  });

  it("callChatCompletion palauttaa jo maksetun vastauksen, vaikka korjaus kaatuu", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    mockAgent
      .get("http://litellm.local:4000")
      .intercept({ path: "/chat/completions", method: "POST" })
      .reply(200, OK_BODY);

    const result = await callChatCompletion({
      baseUrl: "http://litellm.local:4000",
      budget: budgetFor(dbJonkaKorjausKaatuu()),
      model: "primary-model",
      messages: [{ role: "user", content: "Hei" }],
    });
    expect(result.text).toBe("vastaus");
  });

  it("korjauksen virhe ei laukaise maksullista varamallikutsua", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const pool = mockAgent.get("http://litellm.local:4000");
    let kutsuja = 0;
    pool
      .intercept({ path: "/chat/completions", method: "POST" })
      .reply(200, () => {
        kutsuja += 1;
        return OK_BODY;
      })
      .times(2);

    const result = await routeAndComplete(baseConfig(), { taskType: "general", prompt: "moi" }, dbJonkaKorjausKaatuu());

    expect(kutsuja).toBe(1);
    expect(result.usedFallback).toBe(false);
    expect(result.modelUsed).toBe("primary-model");
    expect(result.text).toBe("vastaus");
  });

  it("varaus jää voimaan (fail closed) ja virhe kirjataan stderriin, ei stdoutiin", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write");
    mockAgent
      .get("http://litellm.local:4000")
      .intercept({ path: "/chat/completions", method: "POST" })
      .reply(200, OK_BODY);

    const db = dbJonkaKorjausKaatuu();
    await callChatCompletion({
      baseUrl: "http://litellm.local:4000",
      budget: budgetFor(db),
      model: "primary-model",
      maxTokens: 100,
      messages: [{ role: "user", content: "Hei" }],
    });

    expect(db.getReservedTokens(budgetDay(new Date()))).toBeGreaterThanOrEqual(100);
    const kirjoitettu = stderr.mock.calls.map((c) => String(c[0])).join("");
    expect(kirjoitettu).toMatch(/budget settle failed/);
    expect(kirjoitettu).toMatch(/SQLITE_BUSY/);
    expect(stdout.mock.calls.map((c) => String(c[0])).join("")).not.toMatch(/settle/);
  });
});

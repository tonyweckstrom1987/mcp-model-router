import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from "undici";
import { callChatCompletion, knownTotalTokens } from "../src/lib/openaiClient.js";
import { createTokenBudget } from "../src/lib/budget.js";
import { Db } from "../src/lib/db.js";
import { budgetDay } from "../src/lib/limits.js";

// Varaus = syötteen arvio + max_tokens. Viesti "Hei" (3 merkkiä) => ceil(3/3) + 4 = 5, max_tokens 100 => 105.
const RESERVED = 105;
const BASE = "http://litellm.local:4000";

describe("vajaa usage ei vapauta päivärajan varausta (fail closed)", () => {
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

  async function callWithUsage(usage: unknown): Promise<number> {
    mockAgent
      .get(BASE)
      .intercept({ path: "/chat/completions", method: "POST" })
      .reply(200, { model: "m", choices: [{ message: { content: "ok" } }], ...(usage === undefined ? {} : { usage }) });
    await callChatCompletion({
      baseUrl: BASE,
      budget: createTokenBudget(db),
      model: "m",
      maxTokens: 100,
      messages: [{ role: "user", content: "Hei" }],
    });
    return db.getReservedTokens(budgetDay(new Date()));
  }

  it("tyhjä usage-olio jättää varauksen voimaan", async () => {
    expect(await callWithUsage({})).toBe(RESERVED);
  });

  it("pelkkä completion_tokens jättää varauksen voimaan", async () => {
    expect(await callWithUsage({ completion_tokens: 3 })).toBe(RESERVED);
  });

  it("null- ja merkkijonoarvot eivät kelpaa käytöksi", async () => {
    expect(await callWithUsage({ total_tokens: null, prompt_tokens: "10", completion_tokens: 5 })).toBe(RESERVED);
  });

  it("usage puuttuu kokonaan: varaus voimaan (ennallaan)", async () => {
    expect(await callWithUsage(undefined)).toBe(RESERVED);
  });

  it("total_tokens korjaa varauksen toteutuneeseen (ennallaan)", async () => {
    expect(await callWithUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 })).toBe(15);
  });

  it("prompt + completion ilman totalia korjaa varauksen summaan (ennallaan)", async () => {
    expect(await callWithUsage({ prompt_tokens: 10, completion_tokens: 5 })).toBe(15);
  });
});

describe("knownTotalTokens", () => {
  it("palauttaa totalin, kun se on positiivinen äärellinen luku", () => {
    // Nolla ei ole tunnettu käyttö: ks. test/budgetZeroUsageAndUnprocessed.test.ts.
    expect(knownTotalTokens({ totalTokens: 0 })).toBeUndefined();
    expect(knownTotalTokens({ totalTokens: 42, promptTokens: 1 })).toBe(42);
  });

  it("laskee summan vain, kun molemmat osat tunnetaan", () => {
    expect(knownTotalTokens({ promptTokens: 7, completionTokens: 2 })).toBe(9);
    expect(knownTotalTokens({ promptTokens: 7 })).toBeUndefined();
    expect(knownTotalTokens({ completionTokens: 2 })).toBeUndefined();
  });

  it("hylkää negatiiviset, NaN- ja ei-numeroarvot", () => {
    expect(knownTotalTokens({ totalTokens: -1 })).toBeUndefined();
    expect(knownTotalTokens({ totalTokens: Number.NaN })).toBeUndefined();
    expect(knownTotalTokens({ totalTokens: "15" as unknown as number })).toBeUndefined();
    expect(knownTotalTokens(undefined)).toBeUndefined();
  });
});

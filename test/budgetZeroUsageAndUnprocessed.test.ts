import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from "undici";
import { callChatCompletion, knownTotalTokens } from "../src/lib/openaiClient.js";
import { createTokenBudget } from "../src/lib/budget.js";
import { routeAndComplete } from "../src/router/routeAndComplete.js";
import { Db } from "../src/lib/db.js";
import { DAILY_TOKEN_BUDGET, LimitExceededError, budgetDay } from "../src/lib/limits.js";
import type { AppConfig } from "../src/config/schema.js";

// Varaus = syötteen arvio + max_tokens. Viesti "Hei" => ceil(3/3) + 4 = 5, max_tokens 100 => 105.
const RESERVED = 105;
const BASE = "http://litellm.local:4000";

describe("päiväraja: nollakäyttö ja käsittelemättömät pyynnöt", () => {
  let mockAgent: MockAgent;
  const originalDispatcher = getGlobalDispatcher();
  let db: Db;
  const reserved = () => db.getReservedTokens(budgetDay(new Date()));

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

  const chat = () => mockAgent.get(BASE).intercept({ path: "/chat/completions", method: "POST" });
  const call = () =>
    callChatCompletion({
      baseUrl: BASE,
      budget: createTokenBudget(db),
      model: "m",
      maxTokens: 100,
      messages: [{ role: "user", content: "Hei" }],
    });

  describe("tarjoaja raportoi nollakäytön", () => {
    it("usage, jossa kaikki kentät ovat 0, jättää varauksen voimaan", async () => {
      chat().reply(200, {
        model: "m",
        choices: [{ message: { content: "pitkä vastaus" } }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
      await call();
      expect(reserved()).toBe(RESERVED);
    });

    it("pelkkä total_tokens: 0 jättää varauksen voimaan", async () => {
      chat().reply(200, { model: "m", choices: [{ message: { content: "ok" } }], usage: { total_tokens: 0 } });
      await call();
      expect(reserved()).toBe(RESERVED);
    });

    it("toistuvat nollakäytön vastaukset pysäyttävät kutsut päivärajaan", async () => {
      // Ennen korjausta varaus vapautui joka kerta kokonaan, eikä raja täyttynyt koskaan.
      createTokenBudget(db).reserve(DAILY_TOKEN_BUDGET - 2 * RESERVED);
      chat().reply(200, { model: "m", choices: [{ message: { content: "ok" } }], usage: { total_tokens: 0 } }).times(2);
      await call();
      await call();
      await expect(call()).rejects.toBeInstanceOf(LimitExceededError);
    });

    it("ristiriitainen usage: käytetään suurempaa (total pienempi kuin osien summa)", () => {
      expect(knownTotalTokens({ totalTokens: 1, promptTokens: 500, completionTokens: 500 })).toBe(1000);
      expect(knownTotalTokens({ totalTokens: 1200, promptTokens: 500, completionTokens: 500 })).toBe(1200);
    });

    it("nolla ei ole tunnettu käyttö, positiivinen on", () => {
      expect(knownTotalTokens({ totalTokens: 0 })).toBeUndefined();
      expect(knownTotalTokens({ promptTokens: 0, completionTokens: 0 })).toBeUndefined();
      expect(knownTotalTokens({ totalTokens: 0, promptTokens: 4, completionTokens: 2 })).toBe(6);
      expect(knownTotalTokens({ totalTokens: 1 })).toBe(1);
    });
  });

  describe("pyyntö, jota tarjoaja ei käsitellyt, ei kuluta päivärajaa", () => {
    for (const status of [400, 401, 402, 403, 404, 413, 422, 429]) {
      it(`HTTP ${status} vapauttaa varauksen`, async () => {
        chat().reply(status, { error: { message: "hylätty" } });
        await expect(call()).rejects.toThrow(new RegExp(String(status)));
        expect(reserved()).toBe(0);
      });
    }

    for (const status of [408, 409, 500, 502, 503, 504]) {
      it(`HTTP ${status} pitää varauksen (ei tiedetä, ehtikö malli työskennellä)`, async () => {
        chat().reply(status, "virhe");
        await expect(call()).rejects.toThrow(new RegExp(String(status)));
        expect(reserved()).toBe(RESERVED);
      });
    }

    for (const code of ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]) {
      it(`yhteysvirhe ${code} vapauttaa varauksen`, async () => {
        chat().replyWithError(Object.assign(new Error("yhteys ei auennut"), { code }));
        await expect(call()).rejects.toThrow();
        expect(reserved()).toBe(0);
      });
    }

    it("kesken katkennut yhteys (ECONNRESET) pitää varauksen", async () => {
      chat().replyWithError(Object.assign(new Error("katkesi"), { code: "ECONNRESET" }));
      await expect(call()).rejects.toThrow();
      expect(reserved()).toBe(RESERVED);
    });

    it("väärä API-avain ei lukitse reititintä loppupäiväksi", async () => {
      // Ennen korjausta 121 epäonnistunutta reitityskutsua (päämalli + varamalli) täytti
      // 1 000 000 tokenin päivärajan, ja toimivakin kutsu hylättiin puoleenyöhön asti.
      const config = {
        provider: { baseUrl: BASE, apiKey: "", timeoutMs: 5000, kind: "litellm" },
        tasks: { t: { model: "a", fallbackModel: "b" } },
      } as unknown as AppConfig;
      chat().reply(401, { error: { message: "invalid api key" } }).times(400);
      for (let i = 0; i < 200; i++) {
        await expect(routeAndComplete(config, { taskType: "t", prompt: "hei" }, db)).rejects.not.toBeInstanceOf(LimitExceededError);
      }
      expect(reserved()).toBe(0);
      chat().reply(200, { model: "a", choices: [{ message: { content: "ok" } }], usage: { total_tokens: 7 } });
      const result = await routeAndComplete(config, { taskType: "t", prompt: "hei" }, db);
      expect(result.text).toBe("ok");
      expect(reserved()).toBe(7);
    });
  });
});

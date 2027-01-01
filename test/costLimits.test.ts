// Cost limits are tighten-only: config.yaml and environment variables may lower a
// limit, never raise it above the ceiling in src/lib/limits.ts.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/load.js";
import type { AppConfig } from "../src/config/schema.js";
import { StartupConfigError } from "../src/config/startup.js";
import { runEval } from "../src/eval/runEval.js";
import { budgetFor } from "../src/lib/budget.js";
import { COST_LIMIT_CEILINGS, COST_LIMIT_ENV, COST_LIMIT_NAMES, effectiveCostLimits } from "../src/lib/costLimits.js";
import { Db } from "../src/lib/db.js";
import { LimitExceededError, budgetDay } from "../src/lib/limits.js";
import { callChatCompletion } from "../src/lib/openaiClient.js";
import { routeAndComplete } from "../src/router/routeAndComplete.js";

const BASE = "http://litellm.local:4000";
const workDir = mkdtempSync(join(tmpdir(), "mcp-cost-limits-"));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

const configPath = join(workDir, "config.yaml");

function writeConfig(extra = ""): void {
  writeFileSync(
    configPath,
    `provider:\n  baseUrl: ${BASE}\ntasks:\n  general:\n    model: a\n    fallbackModel: b\nusage:\n  baseUrl: ${BASE}\n${extra}`,
  );
}

function load(extra = "", env: NodeJS.ProcessEnv = {}): AppConfig {
  writeConfig(extra);
  return loadConfig({ configPath, env });
}

const yaml = (name: string, value: unknown) => `limits:\n  ${name}: ${value}\n`;

describe("reading the limits", () => {
  it("the ceilings are the documented values", () => {
    expect(COST_LIMIT_CEILINGS).toEqual({ maxTokensPerCall: 4096, maxCallsPerEvalRun: 200, dailyTokenBudget: 1_000_000 });
  });

  it("(a) without settings the defaults are unchanged", () => {
    expect(load().limits).toEqual(COST_LIMIT_CEILINGS);
    const blank = Object.fromEntries(COST_LIMIT_NAMES.map((n) => [COST_LIMIT_ENV[n], ""]));
    expect(load("", blank).limits).toEqual(COST_LIMIT_CEILINGS);
  });

  describe.each(COST_LIMIT_NAMES)("%s", (name) => {
    const ceiling = COST_LIMIT_CEILINGS[name];
    const variable = COST_LIMIT_ENV[name];

    it("(b) a lower value tightens only this limit, from config.yaml and from the environment", () => {
      const expected = { ...COST_LIMIT_CEILINGS, [name]: ceiling - 1 };
      expect(load(yaml(name, ceiling - 1)).limits).toEqual(expected);
      expect(load("", { [variable]: String(ceiling - 1) }).limits).toEqual(expected);
      expect(load(yaml(name, "${X}"), { X: String(ceiling - 1) }).limits).toEqual(expected);
      expect(load(yaml(name, 1)).limits?.[name]).toBe(1);
    });

    it("(b) when both are set, the lower one wins in both directions", () => {
      expect(load(yaml(name, 10), { [variable]: "20" }).limits?.[name]).toBe(10);
      expect(load(yaml(name, 20), { [variable]: "10" }).limits?.[name]).toBe(10);
    });

    it("(c) the ceiling itself is accepted, one more is rejected", () => {
      expect(load(yaml(name, ceiling)).limits?.[name]).toBe(ceiling);
      expect(load("", { [variable]: String(ceiling) }).limits?.[name]).toBe(ceiling);
      const message = new RegExp(`${name}: must be at most ${ceiling}: configuration can only tighten`);
      expect(() => load(yaml(name, ceiling + 1))).toThrow(message);
      expect(() => load(yaml(name, "${X}"), { X: String(ceiling + 1) })).toThrow(message);
      expect(() => load("", { [variable]: String(ceiling + 1) })).toThrow(new RegExp(`^${variable} must be at most ${ceiling}:`));
    });

    it("(c) a too high value is rejected even when the other source is low", () => {
      expect(() => load(yaml(name, ceiling + 1), { [variable]: "1" })).toThrow(StartupConfigError);
      expect(() => load(yaml(name, 1), { [variable]: String(ceiling + 1) })).toThrow(StartupConfigError);
    });

    it("(d) invalid values are rejected with a clear error", () => {
      for (const bad of ["0", "-1", "1.5", "abc", "10abc", "0x10", "1e2", "Infinity", "NaN"]) {
        expect(() => load("", { [variable]: bad }), `env ${bad}`).toThrow(`${variable} must be a positive integer`);
      }
      for (const bad of ["0", "-1", "1.5", "abc", ".inf", ".nan", "true", "null", "[5]", '""']) {
        expect(() => load(yaml(name, bad)), `yaml ${bad}`).toThrow(`limits.${name}: must be a positive integer`);
      }
    });

    it("(c, d) a limit object built in code cannot bypass the ceiling either", () => {
      for (const bad of [ceiling + 1, Number.NaN, Infinity, 0, -1]) {
        expect(() => effectiveCostLimits({ [name]: bad }), String(bad)).toThrow(LimitExceededError);
      }
    });
  });

  it("an empty limits header sets nothing, but an empty value under it is an error", () => {
    expect(load("limits:\n").limits).toEqual(COST_LIMIT_CEILINGS);
    expect(load("limits:\n#   maxTokensPerCall: 4096\n").limits).toEqual(COST_LIMIT_CEILINGS);
    expect(load("limits:\n", { ROUTER_DAILY_TOKEN_BUDGET: "10" }).limits?.dailyTokenBudget).toBe(10);
    for (const name of COST_LIMIT_NAMES) {
      expect(() => load(`limits:\n  ${name}:\n`), name).toThrow(`limits.${name}: must be a positive integer`);
    }
    expect(() => load("limits: []\n")).toThrow(StartupConfigError);
    expect(() => load("limits: 0\n")).toThrow(StartupConfigError);
  });

  it("(d) an unknown key under limits is rejected", () => {
    expect(() => load("limits:\n  dailyTokenBuget: 10\n")).toThrow(/dailyTokenBuget/);
  });

  it("eval.judge.maxTokens above the limit in force is rejected", () => {
    const judge = "eval:\n  judge:\n    maxTokens: 500\n";
    expect(load(judge).eval.judge.maxTokens).toBe(500);
    expect(() => load(judge, { ROUTER_MAX_TOKENS_PER_CALL: "499" })).toThrow(/eval\.judge\.maxTokens must not exceed .*499/);
  });

  it("the commented limits block of config.example.yaml is valid when uncommented", () => {
    const text = readFileSync("config.example.yaml", "utf8");
    const uncommented = text.replace(/^# (limits:)$/m, "$1").replace(/^# ( {2}(?:maxTokensPerCall|maxCallsPerEvalRun|dailyTokenBudget):)/gm, "$1");
    expect(uncommented.match(/^limits:$/m)).not.toBeNull();
    writeFileSync(configPath, uncommented.replace("maxTokensPerCall: 4096", "maxTokensPerCall: 1000"));
    expect(loadConfig({ configPath, env: {} }).limits).toEqual({ ...COST_LIMIT_CEILINGS, maxTokensPerCall: 1000 });
  });
});

describe("the limits in force apply to the calls", () => {
  const originalDispatcher = getGlobalDispatcher();
  let mockAgent: MockAgent;
  let db: Db;
  let sent: number[];

  beforeEach(() => {
    mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    setGlobalDispatcher(mockAgent);
    db = new Db(":memory:");
    sent = [];
  });

  afterEach(async () => {
    setGlobalDispatcher(originalDispatcher);
    await mockAgent.close();
    db.close();
  });

  function answer(times: number, content = "ok"): void {
    mockAgent
      .get(BASE)
      .intercept({ path: "/chat/completions", method: "POST" })
      .reply(200, (opts) => {
        sent.push(JSON.parse(String(opts.body)).max_tokens);
        return { model: "m", choices: [{ message: { content } }], usage: { total_tokens: 50 } };
      })
      .times(times);
  }

  const complete = (config: AppConfig, maxTokens?: number) =>
    routeAndComplete(config, { taskType: "general", prompt: "hi", maxTokens }, db);

  it("(a) without settings the ceiling is sent as max_tokens", async () => {
    answer(1);
    await complete(load());
    expect(sent).toEqual([4096]);
  });

  it("(b) maxTokensPerCall is the default and the upper bound of a call", async () => {
    const config = load(yaml("maxTokensPerCall", 100));
    answer(2);
    await complete(config);
    await complete(config, 100);
    expect(sent).toEqual([100, 100]);
    await expect(complete(config, 101)).rejects.toThrow("maxTokens must be an integer between 1 and 100; no call made");
    expect(sent).toHaveLength(2);
  });

  it("(b) dailyTokenBudget stops the calls, without the fallback model", async () => {
    const config = load("limits:\n  maxTokensPerCall: 100\n  dailyTokenBudget: 160\n");
    answer(1);
    await complete(config);
    expect(db.getReservedTokens(budgetDay(new Date()))).toBe(50);
    const reserve = vi.spyOn(db, "reserveTokens");
    // 50 + 6 used, input estimate 5, max_tokens 100: 161, one token over the limit.
    db.adjustReservedTokens(budgetDay(new Date()), 6);
    await expect(complete(config, 100)).rejects.toBeInstanceOf(LimitExceededError);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
  });

  it("(b) the daily budget also holds without a database file", () => {
    expect(() => budgetFor(undefined, { dailyTokenBudget: 5 }).reserve(6)).toThrow(LimitExceededError);
  });

  it("(b) maxCallsPerEvalRun limits run_eval, judge calls included", async () => {
    writeFileSync(join(workDir, "p.json"), JSON.stringify([{ id: "1", prompt: "x" }, { id: "2", prompt: "y" }]));
    const config = load(`${yaml("maxCallsPerEvalRun", 4)}eval:\n  judge:\n    model: j\n`);
    const run = (models: string[], judge: boolean) =>
      runEval(config, { promptSetPath: "p.json", models, judge }, db, { evalDir: workDir });
    await expect(run(["a", "b"], true)).rejects.toThrow("would make 8 model calls; at most 4 are allowed");
    expect(sent).toEqual([]);
    answer(4);
    expect((await run(["a", "b"], false)).cases).toHaveLength(4);
  });

  it("(b) dailyTokenBudget also stops run_eval calls", async () => {
    writeFileSync(join(workDir, "one.json"), JSON.stringify([{ id: "1", prompt: "x" }]));
    const config = load("limits:\n  maxTokensPerCall: 100\n  dailyTokenBudget: 50\n");
    const report = await runEval(config, { promptSetPath: "one.json", models: ["a"] }, db, { evalDir: workDir });
    expect(report.cases[0].error).toBe("Daily token budget would be exceeded; no call made");
    expect(sent).toEqual([]);
  });

  it("(b) the default max_tokens of the judge follows a limit below 64", async () => {
    writeFileSync(join(workDir, "one.json"), JSON.stringify([{ id: "1", prompt: "x" }]));
    const config = load(`${yaml("maxTokensPerCall", 20)}eval:\n  judge:\n    model: j\n`);
    answer(2, "4");
    const report = await runEval(config, { promptSetPath: "one.json", models: ["a"], judge: true }, db, { evalDir: workDir });
    expect(report.cases[0]).toMatchObject({ judgeScore: 4, judgeError: null });
    expect(sent).toEqual([20, 20]);
  });

  it("(c) limits above the ceiling in a config object built in code: no call is made", async () => {
    const config = load();
    for (const name of COST_LIMIT_NAMES) {
      const raised = { ...config, limits: { [name]: COST_LIMIT_CEILINGS[name] + 1 } };
      await expect(complete(raised, 1), name).rejects.toBeInstanceOf(LimitExceededError);
    }
    const budget = { ...budgetFor(db), maxTokensPerCall: 5000 };
    await expect(
      callChatCompletion({ baseUrl: BASE, model: "m", messages: [{ role: "user", content: "hi" }], maxTokens: 4097, budget }),
    ).rejects.toBeInstanceOf(LimitExceededError);
    expect(sent).toEqual([]);
    expect(db.getReservedTokens(budgetDay(new Date()))).toBe(0);
  });
});

describe("CLI", () => {
  function runCli(extra: string, env: Record<string, string>) {
    writeConfig(extra);
    return spawnSync(process.execPath, ["--import", "tsx", join("src", "index.ts")], {
      env: { PATH: process.env.PATH ?? "", CONFIG_PATH: configPath, DB_PATH: ":memory:", ...env },
      input: "",
      encoding: "utf8",
      timeout: 20_000,
    });
  }

  it("(c, d) a too high or invalid limit exits 1 with the error and no stack trace", () => {
    const cases: Array<[string, Record<string, string>, string]> = [
      ["", { ROUTER_DAILY_TOKEN_BUDGET: "1000001" }, "ROUTER_DAILY_TOKEN_BUDGET must be at most 1000000"],
      ["", { ROUTER_MAX_TOKENS_PER_CALL: "abc" }, "ROUTER_MAX_TOKENS_PER_CALL must be a positive integer"],
      [yaml("maxCallsPerEvalRun", 201), {}, "limits.maxCallsPerEvalRun: must be at most 200"],
    ];
    for (const [extra, env, message] of cases) {
      const run = runCli(extra, env);
      expect(run.status, message).toBe(1);
      expect(run.stderr).toContain(message);
      expect(run.stderr).not.toMatch(/^\s+at\s/m);
    }
  }, 60_000);

  it("(b) a lower limit starts normally", () => {
    const run = runCli(yaml("dailyTokenBudget", 1000), { ROUTER_MAX_TOKENS_PER_CALL: "100" });
    expect(run.status).toBe(0);
  }, 30_000);
});

// Starts the real CLI (src/index.ts via tsx) in HTTP mode with a bad setting
// and checks that it exits with code 1 and a single-line message, no stack trace.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_HTTP_PORT, StartupConfigError, parseHttpPort } from "../src/config/startup.js";
import { MAX_REQUEST_BODY_BYTES } from "../src/transport/http.js";

const workDir = mkdtempSync(join(tmpdir(), "mcp-router-startup-errors-"));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

const GOOD_TOKEN = "s".repeat(40);
const STACK_LINE = /^\s+at\s/m;

interface Run {
  code: number | null;
  stderr: string;
  listened: boolean;
}

function runCli(overrides: Record<string, string>): Promise<Run> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    CONFIG_PATH: join("examples", "routing-demo", "demo-config.yaml"),
    DB_PATH: join(workDir, `ok-${Math.random().toString(36).slice(2)}.sqlite`),
    MCP_TRANSPORT: "http",
    MCP_HTTP_HOST: "127.0.0.1",
    MCP_HTTP_PORT: "0",
    MCP_AUTH_TOKEN: GOOD_TOKEN,
    ...overrides,
  };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", join("src", "index.ts")], { env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let listened = false;
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (!listened && stderr.includes("listening on")) {
        listened = true;
        child.kill("SIGTERM");
      }
    });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr, listened });
    });
  });
}

function expectOneLineFailure(run: Run, pattern: RegExp): void {
  expect(run.listened).toBe(false);
  expect(run.code).toBe(1);
  expect(run.stderr).toMatch(pattern);
  expect(run.stderr).not.toMatch(STACK_LINE);
  expect(run.stderr.trim().split("\n")).toHaveLength(1);
}

describe("parseHttpPort", () => {
  it("unset or empty uses the default port", () => {
    expect(parseHttpPort(undefined)).toBe(DEFAULT_HTTP_PORT);
    expect(parseHttpPort("")).toBe(DEFAULT_HTTP_PORT);
  });

  it("accepts 0 to 65535", () => {
    expect(parseHttpPort("0")).toBe(0);
    expect(parseHttpPort("3100")).toBe(3100);
    expect(parseHttpPort("65535")).toBe(65535);
  });

  it("rejects non-numbers, partial numbers and out-of-range values", () => {
    for (const bad of ["abc", "3100abc", "-1", "65536", "99999", "1.5", "0x10"]) {
      expect(() => parseHttpPort(bad), bad).toThrow(StartupConfigError);
    }
  });
});

describe("request body limit", () => {
  it("is 100 KB (the Express default, now explicit)", () => {
    expect(MAX_REQUEST_BODY_BYTES).toBe(102_400);
  });
});

describe("CLI startup errors in HTTP mode", () => {
  it("valid settings still start", async () => {
    const run = await runCli({});
    expect(run.listened).toBe(true);
  }, 30_000);

  it("MCP_HTTP_PORT=abc exits 1 with one line and no stack trace", async () => {
    const run = await runCli({ MCP_HTTP_PORT: "abc" });
    expectOneLineFailure(run, /^mcp-model-router: MCP_HTTP_PORT must be an integer from 0 to 65535$/m);
  }, 30_000);

  it("a DB_PATH that cannot be created exits 1 with one line and no stack trace", async () => {
    const blocker = join(workDir, "not-a-directory");
    writeFileSync(blocker, "");
    const run = await runCli({ DB_PATH: join(blocker, "router.sqlite") });
    expectOneLineFailure(run, /^mcp-model-router: cannot open the database at DB_PATH \(.+\): E[A-Z]+$/m);
  }, 30_000);

  it("a token with whitespace or control characters is rejected without printing the token", async () => {
    for (const token of [`${"a".repeat(20)} ${"b".repeat(20)}`, `${"c".repeat(40)}\n`, `${"d".repeat(20)}\u0007${"e".repeat(20)}`]) {
      const run = await runCli({ MCP_AUTH_TOKEN: token });
      expectOneLineFailure(run, /^mcp-model-router: MCP_AUTH_TOKEN contains whitespace or control characters/m);
      expect(run.stderr).not.toContain(token.trim().slice(0, 20));
    }
  }, 60_000);

  it("a too short token exits 1 with one line and no stack trace", async () => {
    const run = await runCli({ MCP_AUTH_TOKEN: "short" });
    expectOneLineFailure(run, /^mcp-model-router: MCP_AUTH_TOKEN is missing or shorter than 32 characters/m);
  }, 30_000);
});

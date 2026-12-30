// End-to-end test for examples/routing-demo: spawns the real MCP server over
// stdio, talks to it with the MCP SDK client and checks the routing against a
// local fake provider. No network beyond 127.0.0.1 and no API key.
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

// CI builds before `npm test`, so the example runs exactly as a user runs it
// (dist/index.js). Without a build, or when dist is older than the newest file
// under src/ (a stale build would test old code), fall back to the TypeScript
// source via tsx so the test always exercises the current code.
function newestMtimeMs(dir: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const mtime = entry.isDirectory() ? newestMtimeMs(path) : statSync(path).mtimeMs;
    if (mtime > newest) newest = mtime;
  }
  return newest;
}

const distEntry = "dist/index.js";
const distMissing = !existsSync(distEntry);
const distStale = !distMissing && statSync(distEntry).mtimeMs < newestMtimeMs("src");
const fromSource = distMissing || distStale;
if (distStale) {
  console.warn("dist is stale (older than src/), running the e2e test from source via tsx. Run `npm run build` to refresh dist.");
}

describe("examples/routing-demo (e2e over MCP stdio)", () => {
  it("routes each task type to its configured model and falls back on failure", async () => {
    const { runDemo } = await import("../examples/routing-demo/run.mjs");
    const summary = await runDemo({ fromSource });

    expect(summary.tools).toEqual(expect.arrayContaining(["route_and_complete", "list_models", "get_usage", "run_eval"]));
    // list_models reads the fake provider's /models endpoint.
    expect(summary.listModels).toContain("demo/coder");
    expect(summary.listModels).toContain("(litellm /models, 3)");

    const byTask = Object.fromEntries(summary.calls.map((c: { taskType: string }) => [c.taskType, c]));
    expect(byTask.general).toMatchObject({ isError: false, modelsTried: ["demo/fast-cheap"], usedFallback: false });
    expect(byTask.code).toMatchObject({ isError: false, modelsTried: ["demo/coder"], modelUsed: "demo/coder" });
    expect(byTask.writing).toMatchObject({ isError: false, modelsTried: ["demo/writer"] });
    expect(byTask.orchestration).toMatchObject({
      isError: false,
      modelsTried: ["demo/planner-unavailable", "demo/fast-cheap"],
      modelUsed: "demo/fast-cheap",
      usedFallback: true,
    });
    expect(byTask.code.answer).toBe("[demo/coder] fake answer to: Write a function that reverses a string.");
  }, 30_000);

  it("stops at the daily token budget without calling any model", async () => {
    const { runDemo, budgetStopShown } = await import("../examples/routing-demo/run.mjs");
    const { budget } = await runDemo({ fromSource });

    expect(budget).toHaveLength(2);
    // Call 1 is answered; the fake provider reports 999,000 tokens of usage for it.
    expect(budget[0]).toMatchObject({ isError: false, modelsTried: ["demo/bulk-summariser"] });
    // Call 2 is refused before the primary model, and the fallback is not tried either.
    expect(budget[1]).toMatchObject({ isError: true, modelsTried: [] });
    expect(budget[1].answer).toContain("Daily token budget would be exceeded; no call made");
    expect(budgetStopShown(budget)).toBe(true);
  }, 30_000);

  it("budgetStopShown is false when the second call went through", async () => {
    const { budgetStopShown } = await import("../examples/routing-demo/run.mjs");
    const answered = { taskType: "bulk", isError: false, modelsTried: ["demo/bulk-summariser"], answer: "x" };
    expect(budgetStopShown([answered, answered])).toBe(false);
    expect(budgetStopShown([answered, { ...answered, isError: true }])).toBe(false);
    expect(budgetStopShown([answered])).toBe(false);
  });

  it("prints a readable report and exits 0 when run as a script", async () => {
    const args = ["examples/routing-demo/run.mjs", ...(fromSource ? ["--from-source"] : [])];
    const { stdout } = await promisify(execFile)(process.execPath, args, { timeout: 30_000 });
    expect(stdout).toContain("orchestration  demo/planner-unavailable -> demo/fast-cheap  (primary failed, fallback used)");
    expect(stdout).toContain("call 2  no model called");
    expect(stdout).toContain("REFUSED: route_and_complete failed: Daily token budget would be exceeded; no call made");
    expect(stdout).toContain("no API key, no cost");
  }, 30_000);
});

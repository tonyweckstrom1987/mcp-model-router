import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../config/schema.js";
import { callChatCompletion, type ChatMessage } from "../lib/openaiClient.js";
import { resolveModelId } from "../lib/modelId.js";
import type { Db } from "../lib/db.js";
import { budgetFor, type TokenBudget } from "../lib/budget.js";
import { CancelledError, EmptyResponseError, LimitExceededError, MAX_CALLS_PER_EVAL_RUN } from "../lib/limits.js";
import { getEvalDirFromEnv, resolveEvalPromptPath } from "../lib/evalPath.js";
import { logEvalResultSafely } from "../lib/safeLog.js";

const EvalPromptCaseSchema = z.object({
  id: z.string().min(1),
  prompt: z.string().min(1),
  systemPrompt: z.string().optional(),
  expectedContains: z.string().optional(),
});
export type EvalPromptCase = z.infer<typeof EvalPromptCaseSchema>;

const EvalPromptSetSchema = z
  .array(EvalPromptCaseSchema)
  .min(1, "the prompt file must contain at least one task")
  .superRefine((cases, ctx) => {
    // Yhteenvedot ja expectedContains-haku tunnistavat tapauksen id:n perusteella,
    // joten toistuva id sekoittaisi läpäisyprosentit hiljaa.
    const seen = new Set<string>();
    cases.forEach((c, index) => {
      if (seen.has(c.id)) {
        ctx.addIssue({ code: "custom", path: [index, "id"], message: "id is duplicated; each task id must be unique" });
      }
      seen.add(c.id);
    });
  });

/**
 * Error messages name the file by base name only. They never include the
 * resolved path, the system error text or any value from the file: schema
 * issues name only the position (task index and field name) and a fixed
 * message, because run_eval returns the message to the caller.
 */
export function loadPromptSet(path: string): EvalPromptCase[] {
  const name = basename(path);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new Error(`Prompt file '${name}' could not be read`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Prompt file '${name}' is not valid JSON`);
  }
  const result = EvalPromptSetSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new Error(`Prompt file '${name}' is invalid:\n${issues}`);
  }
  return result.data;
}

export interface EvalCaseResult {
  promptId: string;
  model: string;
  latencyMs: number;
  response: string;
  passed: boolean | null;
  judgeScore: number | null;
  /** Miksi tuomaripiste puuttuu (kutsu epäonnistui tai vastaus ei ollut 1-5). null, jos piste saatiin tai tuomaria ei käytetty. */
  judgeError: string | null;
  priceUsd: number | null;
  error: string | null;
}

export interface EvalModelSummary {
  model: string;
  avgLatencyMs: number;
  passRate: number | null;
  avgJudgeScore: number | null;
  /** Tapaukset, joissa tuomaria pyydettiin mutta pistettä ei saatu. */
  judgeErrorCount: number;
  avgPriceUsd: number | null;
  errorCount: number;
  caseCount: number;
}

/**
 * Yhteenveto yhdelle (malli, tehtävätyyppi) -parille. Tehtävätyyppi
 * pääteltään promptId:n etuliitteestä (ks. taskTypeFromPromptId), esim.
 * 'yleinen-01' -> 'yleinen'.
 *
 * Läpäisyprosentti lasketaan kahdella tavalla, koska virheet (esim.
 * aikakatkaisu) ja epäonnistunut avainsanatarkistus ovat eri asioita:
 * - passRateIncludingErrors: virheelliset kutsut lasketaan
 *   läpäisemättömiksi (nimittäjässä mukana) - kertoo tehtävätyypin
 *   kokonaisluotettavuuden.
 * - passRateExcludingErrors: virheelliset kutsut jätetään kokonaan pois
 *   sekä osoittajasta että nimittäjästä - kertoo vastauksen laadun niiden
 *   kutsujen joukossa, jotka ylipäätään saivat vastauksen.
 */
export interface EvalTaskTypeSummary {
  taskType: string;
  model: string;
  caseCount: number;
  errorCount: number;
  avgLatencyMs: number;
  avgPriceUsd: number | null;
  // Läpäisseiden tapausten määrä
  passedCount: number;
  // Tapaukset, joissa expectedContains oli annettu (= läpäisyn "n")
  expectedCount: number;
  passRateIncludingErrors: number | null;
  passRateExcludingErrors: number | null;
}

export interface EvalReport {
  runId: string;
  promptSetPath: string;
  models: string[];
  judgeUsed: boolean;
  cases: EvalCaseResult[];
  perModel: EvalModelSummary[];
  perTaskType: EvalTaskTypeSummary[];
}

/**
 * Päättelee tehtävätyypin promptId:n etuliitteestä pudottamalla lopusta
 * '-<numero>'-pääte, esim. 'yleinen-01' -> 'yleinen'. Jos promptId:ssä ei
 * ole numeropäätettä, koko id toimii omana tehtävätyyppinään.
 */
export function taskTypeFromPromptId(promptId: string): string {
  return promptId.replace(/-\d+$/, "");
}

export interface RunEvalInput {
  promptSetPath: string;
  models: string[];
  judge?: boolean;
  runId?: string;
}

/**
 * Ajaa `items`-listan läpi enintään `concurrency` kutsua kerrallaan, ilman
 * ulkoisia riippuvuuksia. Kukin "worker" nostaa jonosta seuraavan
 * käsittelemättömän indeksin (`nextIndex`) ja kirjoittaa tuloksensa suoraan
 * omaan paikkaansa `results`-taulukossa - näin lopputulos säilyttää saman
 * järjestyksen kuin `items`, vaikka kutsut valmistuisivat eri järjestyksessä.
 * Yhden kutsun virhe (esim. aikakatkaisu) ei saa katkaista muita - se on
 * `worker`-funktion vastuulla (ks. runEval: try/catch jokaisen kutsun
 * ympärillä).
 *
 * Once `signal` is aborted, no new items are started. Calls already running
 * are aborted by their own signal; slots never started stay empty, so the
 * caller must check the signal before using the results.
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      if (signal?.aborted) return;
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), items.length) || 1;
  await Promise.all(Array.from({ length: workerCount }, runWorker));
  return results;
}

/** Tuomarikutsun oletus-maxTokens: vastaus on yksi numero, joten 4096 tokenin varaus olisi turha. */
export const DEFAULT_JUDGE_MAX_TOKENS = 64;

/**
 * Poimii tuomarin vastauksesta pisteet 1-5. Hyväksyy pelkän numeron
 * ("4", "4.5", "4,5") tai muodon "4/5". Hylkää (null) luvut, jotka eivät ole
 * asteikolla (esim. "10/10", "2024"), sekä vastaukset, joissa on useita
 * keskenään ristiriitaisia ehdokkaita - väärä piste on pahempi kuin puuttuva.
 */
export function parseJudgeScore(text: string): number | null {
  const candidates = new Set<number>();
  const tokenRe = /\d+(?:[.,]\d+)?(?:\s*\/\s*\d+)?/g;
  for (const match of text.matchAll(tokenRe)) {
    const token = match[0];
    const [valuePart, scalePart] = token.split("/").map((t) => t.trim());
    if (scalePart !== undefined && scalePart !== "5") continue;
    const value = Number(valuePart.replace(",", "."));
    if (!Number.isFinite(value) || value < 1 || value > 5) continue;
    candidates.add(value);
  }
  if (candidates.size !== 1) return null;
  return [...candidates][0];
}

export interface JudgeOutcome {
  score: number | null;
  error: string | null;
}

async function judgeResponse(
  config: AppConfig,
  testCase: EvalPromptCase,
  responseText: string,
  budget: TokenBudget,
  signal?: AbortSignal,
): Promise<JudgeOutcome> {
  const judgeModel = config.eval.judge.model;
  if (!judgeModel) return { score: null, error: "eval.judge.model is missing from the configuration" };
  const system =
    config.eval.judge.systemPrompt ??
    "Olet tiukka arvioija. Arvioi vastauksen laatu asteikolla 1-5 ja vastaa PELKÄLLÄ numerolla.";
  const userPrompt = [
    `Tehtävänanto:\n${testCase.prompt}`,
    testCase.expectedContains ? `Odotettu sisältö: ${testCase.expectedContains}` : null,
    `Mallin vastaus:\n${responseText}`,
    "Anna laatuarvio asteikolla 1-5 (pelkkä numero, ei muuta tekstiä).",
  ]
    .filter(Boolean)
    .join("\n\n");

  try {
    const result = await callChatCompletion({
      baseUrl: config.provider.baseUrl,
      apiKey: config.provider.apiKey,
      model: resolveModelId(config.provider, judgeModel),
      timeoutMs: config.provider.timeoutMs,
      budget,
      signal,
      maxTokens: config.eval.judge.maxTokens ?? DEFAULT_JUDGE_MAX_TOKENS,
      messages: [
        { role: "system", content: system },
        { role: "user", content: userPrompt },
      ],
    });
    const score = parseJudgeScore(result.text);
    if (score === null) {
      return { score: null, error: `judge response did not contain an unambiguous score from 1 to 5: ${JSON.stringify(result.text.slice(0, 80))}` };
    }
    return { score, error: null };
  } catch (err) {
    // Ei nielaista hiljaa: virhe (myös LimitExceededError) näkyy raportissa.
    return { score: null, error: err instanceof Error ? err.message : String(err) };
  }
}

function estimatePriceUsd(
  config: AppConfig,
  model: string,
  usage: { promptTokens?: number; completionTokens?: number } | undefined,
): number | null {
  const pricing = config.eval.pricing[model];
  if (!pricing || !usage) return null;
  const promptTokens = usage.promptTokens ?? 0;
  const completionTokens = usage.completionTokens ?? 0;
  return (promptTokens / 1_000_000) * pricing.inputPerMillionUsd + (completionTokens / 1_000_000) * pricing.outputPerMillionUsd;
}

function summarizePerModel(models: string[], results: EvalCaseResult[]): EvalModelSummary[] {
  return models.map((model) => {
    const modelResults = results.filter((r) => r.model === model);
    const latencies = modelResults.map((r) => r.latencyMs);
    const avgLatencyMs = latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : 0;

    const withExpectation = modelResults.filter((r) => r.passed !== null);
    const passRate = withExpectation.length
      ? withExpectation.filter((r) => r.passed === true).length / withExpectation.length
      : null;

    const withJudge = modelResults.filter((r) => r.judgeScore !== null) as Array<EvalCaseResult & { judgeScore: number }>;
    const avgJudgeScore = withJudge.length ? withJudge.reduce((a, b) => a + b.judgeScore, 0) / withJudge.length : null;

    const withPrice = modelResults.filter((r) => r.priceUsd !== null) as Array<EvalCaseResult & { priceUsd: number }>;
    const avgPriceUsd = withPrice.length ? withPrice.reduce((a, b) => a + b.priceUsd, 0) / withPrice.length : null;

    return {
      model,
      avgLatencyMs,
      passRate,
      avgJudgeScore,
      judgeErrorCount: modelResults.filter((r) => r.judgeError !== null).length,
      avgPriceUsd,
      errorCount: modelResults.filter((r) => r.error !== null).length,
      caseCount: modelResults.length,
    };
  });
}

function summarizePerTaskType(models: string[], cases: EvalPromptCase[], results: EvalCaseResult[]): EvalTaskTypeSummary[] {
  const expectedByPromptId = new Map(cases.map((c) => [c.id, c.expectedContains !== undefined]));
  const taskTypes = Array.from(new Set(cases.map((c) => taskTypeFromPromptId(c.id))));

  const summaries: EvalTaskTypeSummary[] = [];
  for (const model of models) {
    for (const taskType of taskTypes) {
      const rows = results.filter((r) => r.model === model && taskTypeFromPromptId(r.promptId) === taskType);
      if (rows.length === 0) continue;

      const latencies = rows.map((r) => r.latencyMs);
      const avgLatencyMs = latencies.reduce((a, b) => a + b, 0) / latencies.length;

      const withPrice = rows.filter((r) => r.priceUsd !== null) as Array<EvalCaseResult & { priceUsd: number }>;
      const avgPriceUsd = withPrice.length ? withPrice.reduce((a, b) => a + b.priceUsd, 0) / withPrice.length : null;

      const errorCount = rows.filter((r) => r.error !== null).length;
      const expectedRows = rows.filter((r) => expectedByPromptId.get(r.promptId));
      const passedCount = expectedRows.filter((r) => r.passed === true).length;

      const nonErroredExpectedCount = expectedRows.filter((r) => r.error === null).length;
      const passRateExcludingErrors = nonErroredExpectedCount ? passedCount / nonErroredExpectedCount : null;
      const passRateIncludingErrors = expectedRows.length ? passedCount / expectedRows.length : null;

      summaries.push({
        taskType,
        model,
        caseCount: rows.length,
        errorCount,
        avgLatencyMs,
        avgPriceUsd,
        passedCount,
        expectedCount: expectedRows.length,
        passRateIncludingErrors,
        passRateExcludingErrors,
      });
    }
  }
  return summaries;
}

/**
 * Ajaa saman prompt-sarjan usealla mallilla ja raportoi hinnan, viiveen ja
 * vastauksen rinnakkain. Laatu arvioidaan yksinkertaisella
 * sisältää-tarkistuksella ja valinnaisella LLM-tuomarilla.
 */
/** run_evalissa sallitut mallit: tasks-osion model/fallbackModel + eval.allowedModels. */
export function allowedEvalModels(config: AppConfig): Set<string> {
  const sallitut = new Set<string>(config.eval.allowedModels ?? []);
  for (const route of Object.values(config.tasks)) {
    sallitut.add(route.model);
    if (route.fallbackModel) sallitut.add(route.fallbackModel);
  }
  return sallitut;
}

export async function runEval(
  config: AppConfig,
  input: RunEvalInput,
  db?: Db,
  options: { evalDir?: string; signal?: AbortSignal } = { evalDir: getEvalDirFromEnv() },
): Promise<EvalReport> {
  const signal = options.signal;
  // Mallit tarkistetaan ensimmäisenä: ei tiedostojen lukua, ei kirjauksia, ei kutsuja.
  // Sama malli kahdesti tuplaisi kutsut (ja kulut) sekä yhteenvetorivit.
  const toistuvat = input.models.filter((m, i) => input.models.indexOf(m) !== i);
  if (toistuvat.length > 0) {
    throw new Error(`run_eval: the same model appears more than once in the list: ${[...new Set(toistuvat)].join(", ")}. Run not started`);
  }
  const sallitut = allowedEvalModels(config);
  const kielletyt = input.models.filter((m) => !sallitut.has(m));
  if (kielletyt.length > 0) {
    throw new LimitExceededError(
      `run_eval: models not allowed: ${kielletyt.join(", ")}. Allowed: models in the tasks section and eval.allowedModels (config.yaml). Run not started`,
    );
  }

  // Polku tarkistetaan ennen kuin mitään luetaan tai kutsutaan.
  const resolvedPath = resolveEvalPromptPath(input.promptSetPath, options.evalDir);
  const cases = loadPromptSet(resolvedPath);
  const runId = input.runId ?? randomUUID();
  const judgeUsed = input.judge ?? config.eval.judge.enabled;

  // Kutsuraja tarkistetaan ENNEN kuin mitään kirjataan tai kutsutaan. Judge-kutsut lasketaan mukaan.
  const plannedCalls = input.models.length * cases.length * (judgeUsed ? 2 : 1);
  if (plannedCalls > MAX_CALLS_PER_EVAL_RUN) {
    throw new LimitExceededError(
      `run_eval would make ${plannedCalls} model calls; at most ${MAX_CALLS_PER_EVAL_RUN} are allowed per run. Run not started`,
    );
  }
  const budget = budgetFor(db);
  if (signal?.aborted) throw new CancelledError("run_eval was cancelled by the client. Run not started");

  // eval_run täytyy olla tallessa ennen eval_result-rivejä, koska
  // jälkimmäisillä on FOREIGN KEY -viittaus run_id:hin.
  db?.insertEvalRun({ runId, promptSetPath: input.promptSetPath, models: input.models, judgeUsed });

  // Litistetään (malli, tehtävä) -parit samaan järjestykseen kuin aiempi
  // sisäkkäinen for-silmukka (malli ulompana, tehtävä sisempänä), jotta
  // mapWithConcurrency palauttaa tulokset täsmälleen samassa järjestyksessä
  // kuin peräkkäinen ajo olisi tuottanut - riippumatta siitä, missä
  // järjestyksessä yksittäiset kutsut oikeasti valmistuvat rinnakkain.
  const jobs = input.models.flatMap((model) => cases.map((testCase) => ({ model, testCase })));

  const results = await mapWithConcurrency(jobs, config.eval.concurrency, async ({ model, testCase }) => {
    const messages: ChatMessage[] = [];
    if (testCase.systemPrompt) messages.push({ role: "system", content: testCase.systemPrompt });
    messages.push({ role: "user", content: testCase.prompt });

    const start = Date.now();
    try {
      const result = await callChatCompletion({
        baseUrl: config.provider.baseUrl,
        apiKey: config.provider.apiKey,
        model: resolveModelId(config.provider, model),
        messages,
        timeoutMs: config.provider.timeoutMs,
        budget,
        signal,
      });
      const latencyMs = Date.now() - start;
      const passed = testCase.expectedContains
        ? result.text.toLowerCase().includes(testCase.expectedContains.toLowerCase())
        : null;
      const judge = judgeUsed ? await judgeResponse(config, testCase, result.text, budget, signal) : { score: null, error: null };
      const judgeScore = judge.score;
      const priceUsd = estimatePriceUsd(config, model, result.usage);

      const row: EvalCaseResult = {
        promptId: testCase.id,
        model,
        latencyMs,
        response: result.text,
        passed,
        judgeScore,
        judgeError: judge.error,
        priceUsd,
        error: null,
      };
      logEvalResultSafely(db, { runId, promptId: row.promptId, model, latencyMs, response: row.response, passed, judgeScore, priceUsd, errorMessage: null });
      return row;
    } catch (err) {
      const latencyMs = Date.now() - start;
      const message = err instanceof Error ? err.message : String(err);
      // Tyhjä vastaus on aina epäonnistuminen (passed=false), ei "ei arvioitu" (null).
      const passed = err instanceof EmptyResponseError ? false : null;
      const row: EvalCaseResult = {
        promptId: testCase.id,
        model,
        latencyMs,
        response: "",
        passed,
        judgeScore: null,
        judgeError: null,
        priceUsd: null,
        error: message,
      };
      logEvalResultSafely(db, { runId, promptId: row.promptId, model, latencyMs, response: "", passed, judgeScore: null, priceUsd: null, errorMessage: message });
      return row;
    }
  }, signal);

  // Cancelled run: no new calls were started and rows already logged stay in the database.
  // No report is returned: it would be incomplete and nobody is waiting for it.
  if (signal?.aborted) {
    const done = results.filter((r) => r !== undefined).length;
    throw new CancelledError(`run_eval was cancelled by the client after ${done}/${jobs.length} calls; no new calls were started`);
  }

  return {
    runId,
    promptSetPath: input.promptSetPath,
    models: input.models,
    judgeUsed,
    cases: results,
    perModel: summarizePerModel(input.models, results),
    perTaskType: summarizePerTaskType(input.models, cases, results),
  };
}

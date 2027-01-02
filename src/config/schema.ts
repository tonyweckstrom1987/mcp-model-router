import { z } from "zod";
import { parseCostLimit, type CostLimitName } from "../lib/costLimits.js";
import { MAX_TIMEOUT_MS, MAX_TOKENS_PER_CALL } from "../lib/limits.js";

/**
 * Yhden tehtävätyypin reititys: ensisijainen malli ja valinnainen varamalli.
 */
/**
 * An empty optional header in YAML (`pricing:` with every entry deleted, or
 * `judge:` with every line commented out) parses as null. It sets nothing, so
 * it means the same as a missing section: the default applies. Required
 * sections (provider, tasks, usage) still fail on null.
 */
const nullAsAbsent = <T extends z.ZodType>(schema: T) =>
  z.preprocess((raw) => (raw === null ? undefined : raw), schema);

export const ModelRouteSchema = z.object({
  model: z.string().min(1, "malli on pakollinen"),
  fallbackModel: z.string().min(1).optional(),
  systemPrompt: z.string().optional(),
  // Valinnainen tehtävätyyppikohtainen aikakatkaisu, joka ohittaa
  // provider.timeoutMs:n tälle tehtävätyypille. Hyödyllinen esim.
  // päättelymalleille, jotka voivat kestää kauemmin pilkkomis- tai
  // orkestrointitehtävissä kuin provider-tason oletusaikakatkaisu sallii.
  // Yläraja: setTimeout ei hyväksy suurempaa arvoa (ks. MAX_TIMEOUT_MS).
  timeoutMs: z.number().int().positive().max(MAX_TIMEOUT_MS).optional(),
});
export type ModelRoute = z.infer<typeof ModelRouteSchema>;

export const ProviderConfigSchema = z.object({
  // OpenAI-yhteensopiva base URL, esim. LiteLLM-proxy tai OpenRouterin /api/v1
  baseUrl: z.string().url("provider.baseUrl must be a valid URL"),
  apiKey: z.string().optional().default(""),
  timeoutMs: z.number().int().positive().max(MAX_TIMEOUT_MS).default(60_000),
  // Vaikuttaa siihen, karsitaanko "openrouter/"-etuliite mallitunnisteesta
  // ennen rajapintakutsua - ks. src/lib/modelId.ts.
  kind: z.enum(["litellm", "openrouter"]).default("litellm"),
  // list_models: mallilistan (/models) välimuistin kesto ja haun aikakatkaisu (ms).
  modelsCacheTtlMs: z.number().int().min(0).max(3_600_000).optional(),
  modelsTimeoutMs: z.number().int().positive().max(120_000).optional(),
});
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export const UsageConfigSchema = z.object({
  // Kumman rajapintamuotoa /get_usage lukee
  provider: z.enum(["litellm", "openrouter"]).default("litellm"),
  baseUrl: z.string().url("usage.baseUrl must be a valid URL"),
  apiKey: z.string().optional().default(""),
  // Kulutusrajapinnan aikakatkaisu (ms). Ilman sitä roikkuva rajapinta piti get_usage-kutsun auki rajattomasti.
  timeoutMs: z.number().int().positive().max(120_000).optional(),
});
export type UsageConfig = z.infer<typeof UsageConfigSchema>;

export const EvalJudgeConfigSchema = z.object({
  enabled: z.boolean().default(false),
  // Suositus: valitse tuomarimalliksi eri malli kuin ne, joita run_eval
  // arvioi. Malli suosii tyypillisesti omaa vastaustyyliään, jolloin
  // sama malli tuomarina vinouttaisi pisteytystä sitä itseään kohti.
  model: z.string().optional(),
  systemPrompt: z.string().optional(),
  // Tuomarikutsun max_tokens. Vastaus on yksi numero, joten oletus (64) on
  // pieni; nosta, jos tuomarimalli käyttää päättelytokeneita.
  maxTokens: z.number().int().min(1).max(MAX_TOKENS_PER_CALL).optional(),
});

export const ModelPricingSchema = z.object({
  inputPerMillionUsd: z.number().nonnegative(),
  outputPerMillionUsd: z.number().nonnegative(),
});
export type ModelPricing = z.infer<typeof ModelPricingSchema>;

export const EvalConfigSchema = z.object({
  judge: nullAsAbsent(EvalJudgeConfigSchema.default({ enabled: false })),
  // Valinnainen hinnasto $/miljoona tokenia eval-raportin hinta-arviota varten
  pricing: nullAsAbsent(z.record(z.string(), ModelPricingSchema).default({})),
  // Montako (malli, prompt) -kutsua ajetaan samanaikaisesti run_eval-ajossa.
  // Nostaa läpimenoa merkittävästi isoilla prompt-sarjoilla, koska kutsut
  // odottavat pääosin verkkovastausta. Oletus 4 tasapainottaa nopeutta ja
  // sitä, että liian suuri rinnakkaisuus voi ylikuormittaa LiteLLM-proxyn
  // tai OpenRouterin rate limitit.
  concurrency: z.number().int().min(1).default(4),
  // run_eval sallii oletuksena vain tasks-osion mallit (model ja fallbackModel). Tähän voi lisätä
  // vertailuun muita malleja. Ilman listaa kuka tahansa tokenin haltija voisi ohjata kutsut
  // proxyn kalleimpaan malliin (katselmointi 28.10.2026, löydös 3).
  allowedModels: nullAsAbsent(z.array(z.string().min(1)).default([])),
});
export type EvalConfig = z.infer<typeof EvalConfigSchema>;

export const DatabaseConfigSchema = z.object({
  path: z.string().min(1).default("./data/mcp-model-router.sqlite"),
});

const costLimit = (name: CostLimitName) =>
  z
    .unknown()
    .transform((raw, ctx): number => {
      const parsed = parseCostLimit(name, raw);
      if ("value" in parsed) return parsed.value;
      ctx.addIssue({ code: "custom", message: parsed.error });
      return z.NEVER;
    })
    .optional();

/**
 * Optional, tighten-only cost limits. Strict: a misspelled key must not leave
 * the user believing that a lower limit is in force.
 */
export const CostLimitsConfigSchema = z.strictObject({
  maxTokensPerCall: costLimit("maxTokensPerCall"),
  maxCallsPerEvalRun: costLimit("maxCallsPerEvalRun"),
  dailyTokenBudget: costLimit("dailyTokenBudget"),
});

export const AppConfigSchema = z.object({
  server: nullAsAbsent(
    z
      .object({
        name: z.string().default("mcp-model-router"),
        version: z.string().default("0.2.0"),
      })
      .default({ name: "mcp-model-router", version: "0.2.0" }),
  ),
  provider: ProviderConfigSchema,
  tasks: z
    .record(z.string(), ModelRouteSchema)
    .refine((tasks) => Object.keys(tasks).length > 0, {
      message: "config.yaml: 'tasks' must contain at least one task type",
    }),
  usage: UsageConfigSchema,
  eval: nullAsAbsent(EvalConfigSchema.prefault({ judge: { enabled: false }, pricing: {} })),
  // An empty `limits:` header (e.g. the example block uncommented without its
  // children) sets nothing. An empty value under it is still an error: see costLimit.
  limits: nullAsAbsent(CostLimitsConfigSchema.optional()),
  database: nullAsAbsent(DatabaseConfigSchema.default({ path: "./data/mcp-model-router.sqlite" })),
});
export type AppConfig = z.infer<typeof AppConfigSchema>;
